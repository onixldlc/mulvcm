package main

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var (
	pinRE       = regexp.MustCompile(`pin-sha256:[A-Za-z0-9+/=]+`)
	mismatchRE  = regexp.MustCompile(`(?i)certificate didn'?t match|certificate verify failed`)
	cookieRE    = regexp.MustCompile(`^COOKIE='(.*)'$`)
	connectedRE = regexp.MustCompile(`(?:Connected as|Configured as) ([0-9A-Fa-f.:]+)`)
	ovpnDoneRE  = regexp.MustCompile(`Initialization Sequence Completed`)
	ovpnDevRE   = regexp.MustCompile(`TUN/TAP device (\S+) opened`)
	ovpnAuthRE  = regexp.MustCompile(`AUTH_FAILED`)
)

// ensureTun makes /dev/net/tun when the compose service did not map it in.
func ensureTun() {
	if _, err := os.Stat("/dev/net/tun"); err == nil {
		return
	}
	_ = os.MkdirAll("/dev/net", 0o755)
	_ = syscall.Mknod("/dev/net/tun", syscall.S_IFCHR|0o666, 10<<8|200)
}

// waitLines starts p's watcher: it returns the first line matching one of res (index,
// match), or -1 when the process exits, ctx ends or the timeout passes.
type lineEvent struct {
	idx int
	m   []string
}

func watchLines(res ...*regexp.Regexp) (*lineWriter, chan lineEvent) {
	ch := make(chan lineEvent, 8)
	w := &lineWriter{fn: func(line string) {
		for i, re := range res {
			if m := re.FindStringSubmatch(line); m != nil {
				select {
				case ch <- lineEvent{i, m}:
				default:
				}
			}
		}
	}}
	return w, ch
}

// ----------------------------------------------------------------- openconnect

type ocDriver struct {
	s   *Session
	cfg *Config
	p   *proc
	ip  string
}

func (d *ocDriver) stateFile(n string) string { return filepath.Join(d.s.paths.StateDir, n) }

func (d *ocDriver) Alive() bool { return d.p.alive() }

func (d *ocDriver) Down() {
	if d.p.alive() {
		d.s.log.Printf("openconnect: disconnecting")
		d.p.stop(syscall.SIGINT, 8*time.Second)
	}
}

func (d *ocDriver) common(pin string) []string {
	oc := d.cfg.OpenConnect
	args := []string{"--protocol=" + oc.Protocol, "--servercert=" + pin}
	if d.cfg.Verbose {
		args = append(args, "-v")
	}
	return append(args, strings.Fields(oc.ExtraArgs)...)
}

func (d *ocDriver) Up(ctx context.Context, code string) Outcome {
	oc := d.cfg.OpenConnect
	if oc.Server == "" {
		return failed("no server set (openconnect.server)")
	}
	if d.p.alive() {
		return Outcome{State: StateUp, IP: d.ip}
	}
	_ = os.MkdirAll(d.s.paths.StateDir, 0o700)

	pin := oc.Servercert
	if pin == "" {
		b, _ := os.ReadFile(d.stateFile("servercert"))
		pin = strings.TrimSpace(string(b))
	}
	if pin == "" {
		// --non-inter makes openconnect refuse the unknown cert and print the
		// --servercert it wants: that fingerprint is the pin
		d.s.log.Printf("openconnect: reading %s's certificate", oc.Server)
		var out bytes.Buffer
		_ = run(ctx, procSpec{name: "openconnect", args: []string{"--authenticate", "--non-inter", "--protocol=" + oc.Protocol, oc.Server}, out: io.MultiWriter(&out, d.s.log)})
		if ctx.Err() != nil {
			return failed("cancelled")
		}
		pin = pinRE.FindString(out.String())
		if pin == "" {
			return failed("no certificate fingerprint from %s", oc.Server)
		}
		_ = writeSecret(d.stateFile("servercert"), pin+"\n")
		d.s.log.Printf("openconnect: pinned %s", pin)
		d.s.setPin(pin)
	}

	cookieFile := d.stateFile("cookie")
	if code == "" {
		if b, err := os.ReadFile(cookieFile); err == nil && len(bytes.TrimSpace(b)) > 0 {
			d.s.log.Printf("openconnect: reconnecting with the saved cookie")
			if out := d.tunnel(ctx, strings.TrimSpace(string(b)), pin); out.State == StateUp {
				return out
			}
			_ = os.Remove(cookieFile)
		}
		c, need, err := d.s.otpCode(ctx, d.cfg)
		if err != nil {
			return failed("%v", err)
		}
		if need {
			return Outcome{State: StateNeedsOTP}
		}
		code = c
	}

	// password on the first line, code on the second: openconnect reads its prompts
	// from stdin when that is not a terminal
	user := d.cfg.Auth.User
	if user == "" {
		user = "<no user>"
	}
	d.s.log.Printf("openconnect: logging in as %s", user)
	args := append([]string{"--authenticate", "--passwd-on-stdin"}, d.common(pin)...)
	if d.cfg.Auth.User != "" {
		args = append(args, "--user="+d.cfg.Auth.User)
	}
	if oc.Authgroup != "" {
		args = append(args, "--authgroup="+oc.Authgroup)
	}
	args = append(args, oc.Server)
	var stdout bytes.Buffer // holds the cookie: never logged
	errTail := newTail(20)
	stderr := io.MultiWriter(d.s.log, &lineWriter{fn: errTail.add})
	cmd := procSpec{name: "openconnect", args: args, stdin: d.cfg.Auth.Password + "\n" + code + "\n"}
	_ = runSplit(ctx, cmd, &stdout, stderr)
	if ctx.Err() != nil {
		return failed("cancelled")
	}
	cookie := ""
	for _, l := range strings.Split(stdout.String(), "\n") {
		if m := cookieRE.FindStringSubmatch(strings.TrimRight(l, "\r")); m != nil {
			cookie = m[1]
		}
	}
	if cookie == "" {
		if all := errTail.all(); mismatchRE.MatchString(all) {
			return Outcome{State: StateCertMismatch, Err: "pinned server certificate does not match", Pin: pinRE.FindString(all)}
		}
		if l := errTail.last(); l != "" {
			return failed("%s", l)
		}
		return failed("login failed (no cookie)")
	}
	_ = writeSecret(cookieFile, cookie+"\n")
	return d.tunnel(ctx, cookie, pin)
}

// tunnel starts openconnect with a cookie and waits for its "Connected as" line.
func (d *ocDriver) tunnel(ctx context.Context, cookie, pin string) Outcome {
	w, ch := watchLines(connectedRE)
	t := newTail(5)
	args := append([]string{"--cookie-on-stdin"}, d.common(pin)...)
	args = append(args, d.cfg.OpenConnect.Server)
	p, err := startProc(procSpec{name: "openconnect", args: args, stdin: cookie + "\n", out: io.MultiWriter(d.s.log, w, &lineWriter{fn: t.add})})
	if err != nil {
		return failed("openconnect: %v", err)
	}
	select {
	case ev := <-ch:
		d.p, d.ip = p, ev.m[1]
		return Outcome{State: StateUp, IP: ev.m[1]}
	case <-p.done:
		return failed("openconnect exited: %s", orDefault(t.last(), "no output"))
	case <-ctx.Done():
		p.stop(syscall.SIGINT, 5*time.Second)
		return failed("cancelled")
	case <-time.After(30 * time.Second):
		p.stop(syscall.SIGINT, 5*time.Second)
		return failed("openconnect did not connect within 30s: %s", orDefault(t.last(), "no output"))
	}
}

// ---------------------------------------------------------------------- openvpn

type ovpnDriver struct {
	s   *Session
	cfg *Config
	p   *proc
	ip  string
}

func (d *ovpnDriver) Alive() bool { return d.p.alive() }

func (d *ovpnDriver) Down() {
	if d.p.alive() {
		d.s.log.Printf("openvpn: disconnecting")
		d.p.stop(syscall.SIGTERM, 8*time.Second)
	}
}

func (d *ovpnDriver) Up(ctx context.Context, code string) Outcome {
	if d.p.alive() {
		return Outcome{State: StateUp, IP: d.ip}
	}
	conf, err := findConf(d.cfg.OpenVPN.Config, d.s.paths.ConfDir, ".ovpn")
	if err != nil {
		return failed("%v", err)
	}
	ensureTun()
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
	// the credentials go in a file, so they never show up in a process list
	args := []string{"--config", conf, "--auth-nocache"}
	authFile := filepath.Join(d.s.paths.StateDir, "auth")
	a := d.cfg.Auth
	if a.User != "" || a.Password != "" || code != "" {
		text := a.User + "\n" + a.Password + code + "\n"
		if code != "" && !d.cfg.manualOTP() {
			text = a.User + "\n" + a.Password + "\n" + code + "\n"
		}
		if err := writeSecret(authFile, text); err != nil {
			return failed("%v", err)
		}
		args = append(args, "--auth-user-pass", authFile)
	}
	if d.cfg.Verbose {
		args = append(args, "--verb", "4")
	}
	args = append(args, strings.Fields(d.cfg.OpenVPN.ExtraArgs)...)
	d.s.log.Printf("openvpn: connecting with %s", filepath.Base(conf))

	w, ch := watchLines(ovpnDoneRE, ovpnDevRE, ovpnAuthRE)
	t := newTail(5)
	// relative paths in the .ovpn (ca, cert, key) are relative to its folder
	p, err := startProc(procSpec{name: "openvpn", args: args, dir: filepath.Dir(conf), out: io.MultiWriter(d.s.log, w, &lineWriter{fn: t.add})})
	if err != nil {
		return failed("openvpn: %v", err)
	}
	// a one-time code is good once, so the file goes away with it
	defer func() {
		if code != "" {
			_ = os.Remove(authFile)
		}
	}()
	dev := "tun0"
	deadline := time.After(45 * time.Second)
	for {
		select {
		case ev := <-ch:
			switch ev.idx {
			case 0:
				ip := orDefault(ifaceIP(dev), dev)
				d.p, d.ip = p, ip
				return Outcome{State: StateUp, IP: ip}
			case 1:
				dev = ev.m[1]
			case 2:
				p.stop(syscall.SIGTERM, 5*time.Second)
				return failed("openvpn: authentication failed")
			}
		case <-p.done:
			return failed("openvpn exited: %s", orDefault(t.last(), "no output"))
		case <-ctx.Done():
			p.stop(syscall.SIGTERM, 5*time.Second)
			return failed("cancelled")
		case <-deadline:
			p.stop(syscall.SIGTERM, 5*time.Second)
			return failed("openvpn did not connect within 45s: %s", orDefault(t.last(), "no output"))
		}
	}
}

// -------------------------------------------------------------------- wireguard

// wgDriver: wg-quick has no login and no process to watch; the tunnel is the wg0
// interface. The config is copied to wg0.conf because wg-quick names the interface
// after the file. With OTP on, the code reaches PreUp/PostUp hooks as $OTP_CODE.
type wgDriver struct {
	s   *Session
	cfg *Config
}

func (d *wgDriver) conf() string { return filepath.Join(d.s.paths.StateDir, "wg0.conf") }

func (d *wgDriver) Alive() bool {
	return run(context.Background(), procSpec{name: "wg", args: []string{"show", "wg0"}, out: io.Discard}) == nil
}

func (d *wgDriver) Down() {
	if d.Alive() {
		d.s.log.Printf("wireguard: wg-quick down")
		_ = run(context.Background(), procSpec{name: "wg-quick", args: []string{"down", d.conf()}, out: d.s.log})
	}
}

func (d *wgDriver) Up(ctx context.Context, code string) Outcome {
	if d.Alive() {
		return Outcome{State: StateUp, IP: orDefault(ifaceIP("wg0"), "wg0")}
	}
	src, err := findConf(d.cfg.WireGuard.Config, d.s.paths.ConfDir, ".conf")
	if err != nil {
		return failed("%v", err)
	}
	b, err := os.ReadFile(src)
	if err != nil {
		return failed("%v", err)
	}
	_ = os.MkdirAll(d.s.paths.StateDir, 0o700)
	if err := writeSecret(d.conf(), string(b)); err != nil {
		return failed("%v", err)
	}
	ensureTun() // only wireguard-go needs it; the kernel module does not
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
	d.s.log.Printf("wireguard: wg-quick up (%s)", filepath.Base(src))
	t := newTail(5)
	env := []string{"OTP_CODE=" + code, "VPN_USER=" + d.cfg.Auth.User, "VPN_PASSWORD=" + d.cfg.Auth.Password}
	if err := run(ctx, procSpec{name: "wg-quick", args: []string{"up", d.conf()}, env: env, out: io.MultiWriter(d.s.log, &lineWriter{fn: t.add})}); err != nil {
		if ctx.Err() != nil {
			return failed("cancelled")
		}
		return failed("wg-quick up: %s", orDefault(t.last(), err.Error()))
	}
	// no connect step: the first handshake happens with the first packet. Wait a little
	// so a dead peer shows up in the log.
	if !d.handshake(ctx, 10*time.Second) {
		d.s.log.Printf("wireguard: no handshake yet — fine until traffic flows; if it never comes, check the keys and Endpoint")
	}
	return Outcome{State: StateUp, IP: orDefault(ifaceIP("wg0"), "wg0")}
}

func (d *wgDriver) handshake(ctx context.Context, within time.Duration) bool {
	end := time.Now().Add(within)
	for time.Now().Before(end) {
		var out bytes.Buffer
		_ = run(ctx, procSpec{name: "wg", args: []string{"show", "wg0", "latest-handshakes"}, out: &out})
		for _, l := range strings.Split(out.String(), "\n") {
			f := strings.Fields(l)
			if len(f) == 2 {
				if n, _ := strconv.ParseInt(f[1], 10, 64); n > 0 {
					return true
				}
			}
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(time.Second):
		}
	}
	return false
}

// ------------------------------------------------------------------------ util

func orDefault(s, def string) string {
	if s == "" {
		return def
	}
	return s
}

// runSplit is run with separate stdout and stderr.
func runSplit(ctx context.Context, s procSpec, stdout, stderr io.Writer) error {
	cmd := commandContext(ctx, s)
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	return cmd.Run()
}
