package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
)

// ------------------------------------------------------------------------ ipsec

// ipsecDriver: strongSwan. The connection's config is a swanctl.conf pasted like an
// .ovpn or a wg .conf (connections { } and, usually, secrets { } with the PSK). The
// agent runs charon itself (no ipsec starter, no systemd), loads that file with
// swanctl and initiates every child it declares. Username / password in the
// connection, when set, become one more EAP secret (password + one-time code with OTP
// on), so they never have to be written into the pasted file.
type ipsecDriver struct {
	s      *Session
	cfg    *Config
	charon *proc
	// conn -> children, in file order: what Up initiated and Alive checks
	children [][2]string
}

// IPsec is the connection file's ipsec section.
type IPsec struct {
	// a path inside the container; empty = swanctl.conf in the conf folder
	Config string `json:"config,omitempty"`
}

var (
	// list-sas: "local  'id' @ 192.168.1.2[4500] [10.10.0.5]" — the bracket after the port is the virtual IP
	ipsecVipRE = regexp.MustCompile(`local\s+.*@\s+\S+\[\d+\]\s+\[([0-9A-Fa-f.:]+)\]`)
)

// charonBin finds the IKE daemon: on PATH, else where distributions put it.
func charonBin() string {
	if p, err := exec.LookPath("charon"); err == nil {
		return p
	}
	for _, p := range []string{"/usr/lib/ipsec/charon", "/usr/libexec/ipsec/charon", "/usr/libexec/strongswan/charon"} {
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	return "charon"
}

func (d *ipsecDriver) swanctl(ctx context.Context, out io.Writer, args ...string) error {
	return run(ctx, procSpec{name: "swanctl", args: args, out: out})
}

func (d *ipsecDriver) staged() string { return filepath.Join(d.s.paths.StateDir, "swanctl.conf") }

func (d *ipsecDriver) Alive() bool {
	if d.charon == nil || !d.charon.alive() || len(d.children) == 0 {
		return false
	}
	for _, c := range d.children {
		if !d.installed(context.Background(), c) {
			return false
		}
	}
	return true
}

func (d *ipsecDriver) Down() {
	if d.charon == nil {
		return
	}
	if d.charon.alive() {
		d.s.log.Printf("ipsec: terminating")
		seen := map[string]bool{}
		for _, c := range d.children {
			if !seen[c[0]] {
				seen[c[0]] = true
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				_ = d.swanctl(ctx, d.s.log, "--terminate", "--ike", c[0], "--timeout", "8")
				cancel()
			}
		}
	}
	d.charon.stop(syscall.SIGTERM, 5*time.Second)
	d.charon = nil
	_ = os.Remove(d.staged())
}

func (d *ipsecDriver) Up(ctx context.Context, code string) Outcome {
	if d.Alive() {
		return Outcome{State: StateUp, IP: d.vip()}
	}
	d.Down() // a half-up charon from an earlier try
	src := d.cfg.IPsec.Config
	if src == "" {
		src = filepath.Join(d.s.paths.ConfDir, swanctlName)
	}
	if _, err := os.Stat(src); err != nil {
		return failed("ipsec: no %s (paste it in the connection, or put it in connector/<name>/conf/): %v", filepath.Base(src), err)
	}
	b, err := os.ReadFile(src)
	if err != nil {
		return failed("%v", err)
	}
	children := swanctlChildren(string(b))
	if len(children) == 0 {
		return failed("ipsec: %s declares no connections { <name> { children { <name> { } } } }", filepath.Base(src))
	}
	if code == "" {
		c, need, err := d.s.otpCode(ctx, d.cfg)
		if err != nil {
			return failed("%v", err)
		}
		if need {
			return Outcome{State: StateNeedsOTP}
		}
		code = c
	}
	_ = os.MkdirAll(d.s.paths.StateDir, 0o700)
	// the pasted file stays as it is (read-only mount); the staged one includes it and
	// adds the connection's username / password as an EAP secret
	if err := writeSecret(d.staged(), stageSwanctl(src, d.cfg.Auth, code)); err != nil {
		return failed("%v", err)
	}

	writeCharonLog(d.cfg.Verbose)
	t := newTail(5)
	out := io.MultiWriter(d.s.log, &lineWriter{fn: t.add})
	p, err := startProc(procSpec{name: charonBin(), out: out})
	if err != nil {
		return failed("ipsec: charon: %v", err)
	}
	d.charon = p
	// charon is ready when swanctl reaches it over vici
	ready := false
	for end := time.Now().Add(15 * time.Second); time.Now().Before(end) && !ready; {
		if !p.alive() {
			d.Down()
			return failed("ipsec: charon exited: %s", orDefault(t.last(), "no output"))
		}
		ready = d.swanctl(ctx, io.Discard, "--stats") == nil
		if !ready {
			select {
			case <-ctx.Done():
				d.Down()
				return failed("cancelled")
			case <-time.After(300 * time.Millisecond):
			}
		}
	}
	if !ready {
		d.Down()
		return failed("ipsec: charon did not answer on vici within 15s: %s", orDefault(t.last(), "no output"))
	}
	d.s.log.Printf("ipsec: loading %s", filepath.Base(src))
	if err := d.swanctl(ctx, out, "--load-all", "--file", d.staged()); err != nil {
		d.Down()
		return failed("ipsec: swanctl --load-all: %s", orDefault(t.last(), err.Error()))
	}
	// a one-time code is good once: out of the file as soon as charon has it
	if code != "" {
		_ = writeSecret(d.staged(), stageSwanctl(src, d.cfg.Auth, ""))
	}
	d.children = children
	for _, c := range children {
		// start_action = start in the file may have brought it up on load already
		if d.installed(ctx, c) {
			continue
		}
		d.s.log.Printf("ipsec: initiating %s/%s", c[0], c[1])
		args := []string{"--initiate", "--ike", c[0], "--child", c[1], "--timeout", "40"}
		if d.cfg.Verbose {
			args = append(args, "--loglevel", "2")
		}
		if err := d.swanctl(ctx, out, args...); err != nil {
			if ctx.Err() != nil {
				d.Down()
				return failed("cancelled")
			}
			last := orDefault(t.last(), err.Error())
			d.Down()
			// charon says why a line or two before swanctl gives up
			if recent := t.all(); strings.Contains(recent, "AUTHENTICATION_FAILED") || strings.Contains(strings.ToLower(recent), "authentication of") && strings.Contains(recent, "failed") {
				return failed("ipsec: authentication failed — check the PSK in the config, the username / password, the one-time code (%s)", last)
			}
			return failed("ipsec: %s/%s did not come up: %s", c[0], c[1], last)
		}
	}
	ip := d.vip()
	return Outcome{State: StateUp, IP: ip}
}

// installed: the child SA conn/child is up. list-sas prints, under its IKE_SA,
// "  <child>: #1, reqid 1, INSTALLED, TUNNEL..." for every child.
func (d *ipsecDriver) installed(ctx context.Context, c [2]string) bool {
	var out bytes.Buffer
	if d.swanctl(ctx, &out, "--list-sas", "--ike", c[0]) != nil {
		return false
	}
	return childInstalled(out.String(), c[1])
}

func childInstalled(listSas, child string) bool {
	re := regexp.MustCompile(`(?m)^\s+` + regexp.QuoteMeta(child) + `: #\d+,.*\bINSTALLED\b`)
	return re.MatchString(listSas)
}

// charonLogDir is where strongswan.conf includes drop-ins from (Debian, Alpine, Fedora).
var charonLogDir = "/etc/strongswan.d"

// writeCharonLog sends charon's log to stderr, which the agent collects; without it
// charon logs to syslog, which a container does not have. Level 1 (2 with verbose).
func writeCharonLog(verbose bool) {
	if st, err := os.Stat(charonLogDir); err != nil || !st.IsDir() {
		return
	}
	lvl := 1
	if verbose {
		lvl = 2
	}
	conf := fmt.Sprintf("# written by mulvcm-agent: charon's log on stderr (the agent's log)\ncharon {\n  filelog {\n    stderr {\n      default = %d\n      time_format = %%H:%%M:%%S\n    }\n  }\n  syslog {\n    daemon {\n      default = -1\n    }\n  }\n}\n", lvl)
	_ = os.WriteFile(filepath.Join(charonLogDir, "zz-mulvcm-log.conf"), []byte(conf), 0o644)
}

// vip is the virtual IP the gateway assigned (mode config), else "ipsec".
func (d *ipsecDriver) vip() string {
	var out bytes.Buffer
	_ = d.swanctl(context.Background(), &out, "--list-sas")
	if m := ipsecVipRE.FindStringSubmatch(out.String()); m != nil {
		return m[1]
	}
	return "ipsec"
}

// stageSwanctl is the file swanctl loads: the pasted config included as it is, plus an
// EAP secret from the connection's username / password (password + code with OTP).
func stageSwanctl(src string, a *Auth, code string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "# written by mulvcm-agent: %s + the connection's credentials\ninclude %s\n", filepath.Base(src), src)
	if a != nil && a.User != "" {
		fmt.Fprintf(&b, "\nsecrets {\n  eap-mulvcm {\n    id = %s\n    secret = %s\n  }\n}\n", swanQuote(a.User), swanQuote(a.Password+code))
	}
	return b.String()
}

// swanQuote is a strongSwan settings string: double quotes, \ and " escaped, one line.
func swanQuote(s string) string {
	s = strings.NewReplacer(`\`, `\\`, `"`, `\"`, "\n", "", "\r", "").Replace(s)
	return `"` + s + `"`
}

var (
	swanCommentRE = regexp.MustCompile(`(?m)#.*$`)
	swanTokenRE   = regexp.MustCompile(`([A-Za-z0-9_.\-]+)\s*\{|\}`)
)

// swanctlChildren lists connections.<conn>.children.<child> in file order. It only
// follows braces (values are skipped), which is all swanctl.conf's layout needs.
func swanctlChildren(text string) [][2]string {
	text = swanCommentRE.ReplaceAllString(text, "")
	var stack []string
	var out [][2]string
	for _, m := range swanTokenRE.FindAllStringSubmatch(text, -1) {
		if m[0] == "}" {
			if len(stack) > 0 {
				stack = stack[:len(stack)-1]
			}
			continue
		}
		stack = append(stack, m[1])
		if len(stack) == 4 && stack[0] == "connections" && stack[2] == "children" {
			out = append(out, [2]string{stack[1], stack[3]})
		}
	}
	return out
}
