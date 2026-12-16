package main

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Fake clients: shell scripts on PATH that act like openconnect, openvpn, wg, wg-quick,
// quick-gotp and microsocks just enough for the agent's flows. $FAKE is a scratch dir
// they record into.
var fakes = map[string]string{
	"openconnect": `#!/bin/sh
case "$*" in
  *--non-inter*)
    echo "Server certificate verify failed: signer not found"
    echo "Add --servercert pin-sha256:AAAA= to your command line"
    exit 1 ;;
  *--passwd-on-stdin*)
    read -r pw; read -r code
    echo "$pw/$code" > "$FAKE/login"
    if [ -f "$FAKE/mismatch" ]; then
      echo "Server SSL certificate didn't match: pin-sha256:NEW=" >&2; exit 1
    fi
    echo "POST https://vpn.example/" >&2
    echo "COOKIE='ck-$code'"
    exit 0 ;;
  *--cookie-on-stdin*)
    read -r ck; echo "$ck" > "$FAKE/cookie_used"
    echo "Connected as 10.9.8.7, using SSL"
    trap 'exit 0' INT TERM
    while :; do sleep 0.1; done ;;
esac
exit 2
`,
	"openvpn": `#!/bin/sh
while [ $# -gt 0 ]; do
  [ "$1" = "--auth-user-pass" ] && cp "$2" "$FAKE/auth_seen"
  shift
done
echo "TUN/TAP device tun7 opened"
echo "Initialization Sequence Completed"
sleep 1
echo "connection reset, exiting"
exit 1
`,
	"wg-quick": `#!/bin/sh
if [ "$1" = up ]; then echo "OTP_CODE=$OTP_CODE VPN_USER=$VPN_USER" > "$FAKE/wg_env"; touch "$FAKE/wgup"; echo "[#] ip link add wg0 type wireguard"; fi
if [ "$1" = down ]; then rm -f "$FAKE/wgup"; fi
exit 0
`,
	"wg": `#!/bin/sh
[ -f "$FAKE/wgup" ] || exit 1
[ "$3" = latest-handshakes ] && echo "peerkey= 1700000000"
exit 0
`,
	"quick-gotp": `#!/bin/sh
n=$(cat "$FAKE/gotp_n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$FAKE/gotp_n"
if [ $n = 1 ]; then echo "111111:1"; else echo "222222:29"; fi
`,
	"microsocks": `#!/bin/sh
echo start >> "$FAKE/socks_starts"
exit 1
`,
}

const token = "test-token"

type harness struct {
	t     *testing.T
	fake  string
	paths Paths
	s     *Session
	srv   *httptest.Server
	log   *LogBuf
}

func newHarness(t *testing.T, cfg map[string]any) *harness {
	t.Helper()
	root := t.TempDir()
	bin := filepath.Join(root, "bin")
	fake := filepath.Join(root, "fake")
	for _, d := range []string{bin, fake, filepath.Join(root, "conf")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for name, body := range fakes {
		if err := os.WriteFile(filepath.Join(bin, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	t.Setenv("FAKE", fake)
	cfg["agent"] = map[string]string{"token": token}
	b, _ := json.Marshal(cfg)
	paths := Paths{
		Config:   filepath.Join(root, "connection.json"),
		ConfDir:  filepath.Join(root, "conf"),
		StateDir: filepath.Join(root, "state"),
	}
	if err := os.WriteFile(paths.Config, b, 0o600); err != nil {
		t.Fatal(err)
	}
	log := NewLogBuf(1<<20, io.Discard)
	s := NewSession(paths, log)
	ctx, cancel := context.WithCancel(context.Background())
	go s.watch(ctx, 200*time.Millisecond)
	api := &API{s: s, log: log, token: func() string { return token }}
	srv := httptest.NewServer(api.Handler())
	h := &harness{t: t, fake: fake, paths: paths, s: s, srv: srv, log: log}
	t.Cleanup(func() {
		s.Down()
		cancel()
		srv.Close()
		if t.Failed() {
			data, _, _, _ := log.From(0)
			t.Logf("agent log:\n%s", data)
		}
	})
	return h
}

func (h *harness) call(method, path, body string) (int, Status) {
	h.t.Helper()
	req, _ := http.NewRequest(method, h.srv.URL+path, strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	defer res.Body.Close()
	var st Status
	_ = json.NewDecoder(res.Body).Decode(&st)
	return res.StatusCode, st
}

func (h *harness) read(name string) string {
	b, _ := os.ReadFile(filepath.Join(h.fake, name))
	return strings.TrimSpace(string(b))
}

func TestAuth(t *testing.T) {
	h := newHarness(t, map[string]any{"type": "wireguard"})
	res, err := http.Get(h.srv.URL + "/status")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 401 {
		t.Fatalf("no token: got %d, want 401", res.StatusCode)
	}
	if code, st := h.call("GET", "/status", ""); code != 200 || st.State != StateDown {
		t.Fatalf("with token: %d %+v", code, st)
	}
}

func TestOpenConnectOTPFlow(t *testing.T) {
	h := newHarness(t, map[string]any{
		"type":        "openconnect",
		"auth":        map[string]string{"user": "alice", "password": "pw"},
		"otp":         map[string]any{"enabled": true},
		"openconnect": map[string]string{"server": "vpn.example"},
	})
	_, st := h.call("POST", "/up", "")
	if st.State != StateNeedsOTP || st.Pin != "pin-sha256:AAAA=" {
		t.Fatalf("first up: %+v", st)
	}
	_, st = h.call("POST", "/otp", `{"code":"123456"}`)
	if st.State != StateUp || st.IP != "10.9.8.7" {
		t.Fatalf("otp: %+v", st)
	}
	if got := h.read("login"); got != "pw/123456" {
		t.Fatalf("login stdin = %q", got)
	}
	if got := h.read("cookie_used"); got != "ck-123456" {
		t.Fatalf("cookie = %q", got)
	}
	// the cookie never reaches the log
	if data, _, _, _ := h.log.From(0); bytes.Contains(data, []byte("ck-123456")) {
		t.Fatal("cookie leaked into the log")
	}
	_, st = h.call("POST", "/down", "")
	if st.State != StateDown || h.s.drv.Alive() {
		t.Fatalf("down: %+v", st)
	}
	// the saved cookie brings it back without a code
	_, st = h.call("POST", "/up", "")
	if st.State != StateUp {
		t.Fatalf("cookie reconnect: %+v", st)
	}
}

func TestOpenConnectCertMismatch(t *testing.T) {
	h := newHarness(t, map[string]any{
		"type":        "openconnect",
		"otp":         map[string]any{"enabled": false},
		"openconnect": map[string]string{"server": "vpn.example", "servercert": "pin-sha256:OLD="},
	})
	_ = os.WriteFile(filepath.Join(h.fake, "mismatch"), nil, 0o644)
	_, st := h.call("POST", "/up", "")
	if st.State != StateCertMismatch || st.MismatchPin != "pin-sha256:NEW=" {
		t.Fatalf("mismatch: %+v", st)
	}
}

func TestWireGuardOTPFromSecret(t *testing.T) {
	h := newHarness(t, map[string]any{
		"type": "wireguard",
		"auth": map[string]string{"user": "bob"},
		"otp":  map[string]any{"enabled": true, "secret": "JBSWY3DPEHPK3PXPJBSWY3DP"},
	})
	conf := "[Interface]\nPrivateKey = x=\n[Peer]\n"
	_ = os.WriteFile(filepath.Join(h.paths.ConfDir, "connect.conf"), []byte(conf), 0o600)
	began := time.Now()
	_, st := h.call("POST", "/up", "")
	if st.State != StateUp || st.IP != "wg0" {
		t.Fatalf("up: %+v", st)
	}
	// the first code had 1s left: the agent waited for the next one
	if el := time.Since(began); el < 2*time.Second {
		t.Fatalf("did not wait for a fresh code (%s)", el)
	}
	if got := h.read("wg_env"); got != "OTP_CODE=222222 VPN_USER=bob" {
		t.Fatalf("hook env = %q", got)
	}
	fi, err := os.Stat(filepath.Join(h.paths.StateDir, "wg0.conf"))
	if err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("wg0.conf: %v %v", fi, err)
	}
	_, st = h.call("POST", "/down", "")
	if st.State != StateDown || h.read("wgup") != "" {
		t.Fatalf("down: %+v", st)
	}
}

func TestOpenVPNManualOTPAndDrop(t *testing.T) {
	h := newHarness(t, map[string]any{
		"type": "openvpn",
		"auth": map[string]string{"user": "u", "password": "pw"},
		"otp":  map[string]any{"enabled": true},
	})
	_ = os.WriteFile(filepath.Join(h.paths.ConfDir, "connect.ovpn"), []byte("client\nremote x 1194\n"), 0o600)
	_, st := h.call("POST", "/up", "")
	if st.State != StateNeedsOTP {
		t.Fatalf("up: %+v", st)
	}
	_, st = h.call("POST", "/otp", `{"code":"654321"}`)
	if st.State != StateUp || st.IP != "tun7" {
		t.Fatalf("otp: %+v", st)
	}
	if got := h.read("auth_seen"); got != "u\npw654321" {
		t.Fatalf("manual OTP auth file = %q", got)
	}
	if _, err := os.Stat(filepath.Join(h.paths.StateDir, "auth")); !os.IsNotExist(err) {
		t.Fatal("auth file with a one-time code was left behind")
	}
	// the fake exits after a second: the watcher has to notice
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for st.State == StateUp && ctx.Err() == nil {
		st = h.s.Wait(ctx, st.Seq)
	}
	if st.State != StateFailed {
		t.Fatalf("drop not noticed: %+v", st)
	}
}

func TestOpenVPNNoConfig(t *testing.T) {
	h := newHarness(t, map[string]any{"type": "openvpn", "otp": map[string]any{"enabled": false}})
	_, st := h.call("POST", "/up", "")
	if st.State != StateFailed || !strings.Contains(st.Error, "no *.ovpn") {
		t.Fatalf("%+v", st)
	}
}

func TestConfigFromBody(t *testing.T) {
	h := newHarness(t, map[string]any{"type": "openvpn"})
	_ = os.WriteFile(filepath.Join(h.paths.ConfDir, "connect.conf"), []byte("[Interface]\n"), 0o600)
	// the file says openvpn; the body (what MulVCM has now) says wireguard
	_, st := h.call("POST", "/up", `{"config":{"type":"wireguard","otp":{"enabled":false}}}`)
	if st.Type != "wireguard" || st.State != StateUp {
		t.Fatalf("%+v", st)
	}
}

func TestMicrosocksRestart(t *testing.T) {
	h := newHarness(t, map[string]any{"type": "wireguard"})
	sup := newSupervisor("microsocks", h.log, func() (procSpec, bool) {
		return procSpec{name: "microsocks", args: []string{"-p", "1080"}, out: h.log}, true
	})
	ctx, cancel := context.WithTimeout(context.Background(), 3500*time.Millisecond)
	defer cancel()
	sup.loop(ctx)
	if n := strings.Count(h.read("socks_starts"), "start"); n < 2 {
		t.Fatalf("microsocks started %d times, want a restart", n)
	}
}

func TestLogsFollow(t *testing.T) {
	h := newHarness(t, map[string]any{"type": "wireguard"})
	h.log.Printf("before")
	_, _, end, _ := h.log.From(-1)
	req, _ := http.NewRequest("GET", h.srv.URL+"/logs?follow=1&from=-1", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.Header.Get("X-Log-Start") != strconv.FormatInt(end, 10) {
		t.Fatalf("X-Log-Start = %s, want %d", res.Header.Get("X-Log-Start"), end)
	}
	go func() {
		time.Sleep(100 * time.Millisecond)
		h.log.Printf("after")
	}()
	buf := make([]byte, 256)
	n, _ := res.Body.Read(buf)
	if got := string(buf[:n]); !strings.Contains(got, "after") || strings.Contains(got, "before") {
		t.Fatalf("followed %q", got)
	}
}

func TestTerminalSpec(t *testing.T) {
	log := NewLogBuf(1<<16, io.Discard)
	if terminalSpec(&Config{Name: "x"}, log) != nil {
		t.Fatal("no terminal section must mean no node-terminal")
	}
	dir := t.TempDir()
	if err := os.WriteFile(dir+"/node-terminal", []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	sp := terminalSpec(&Config{Name: "corp", Terminal: &Terminal{Token: "s3cret", AllowOrigin: "https://localhost:8443"}}, log)
	if sp == nil || sp.uid != 1000 {
		t.Fatalf("want a spec as uid 1000, got %+v", sp)
	}
	args := strings.Join(sp.args, " ")
	if strings.Contains(args, "s3cret") {
		t.Fatal("token must not be on the command line")
	}
	if !strings.Contains(args, "--allow-origin https://localhost:8443") || !strings.Contains(strings.Join(sp.env, " "), "NODE_TERMINAL_TOKEN=s3cret") {
		t.Fatalf("args %q env %q", args, sp.env)
	}
}

func TestListenAddr(t *testing.T) {
	for _, c := range []struct {
		env  string
		cfg  *Config
		want string
	}{
		{"", nil, "127.0.0.1:7070"},
		{"", &Config{}, "127.0.0.1:7070"},
		{"", &Config{ProxyTun: true}, ":7070"},
		{"127.0.0.1:9", &Config{ProxyTun: true}, "127.0.0.1:9"},
	} {
		if got := listenAddr(Paths{Listen: c.env}, c.cfg); got != c.want {
			t.Errorf("listenAddr(%q, %+v) = %q, want %q", c.env, c.cfg, got, c.want)
		}
	}
}

func TestSiteCerts(t *testing.T) {
	conf, live := t.TempDir(), t.TempDir()
	os.WriteFile(filepath.Join(conf, "default.conf"), []byte("server { listen 443 ssl default_server; server_name _; }\n"), 0o644)
	os.WriteFile(filepath.Join(conf, "proxmox.conf"), []byte(`
server {
    listen 443 ssl;
    # server_name commented.example.com;
    server_name proxmox.vcm.example.com;
    location / { proxy_pass https://10.0.0.2:8006; }
}
server { listen [::]:443 ssl http2; server_name kibana.example.com *.example.com ~^re\.x$ .suffix.com; }
# plain http: no certificate
server { listen 80; server_name plain.example.org; location / { return 200; } }
server {
    listen 8080;
    # listen 443 ssl;
    server_name commented-ssl.example.org;
}
`), 0o644)
	made, err := issueSiteCerts(conf, live, false)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(made, ","); got != "example.com,kibana.example.com,proxmox.vcm.example.com,suffix.com" {
		t.Fatalf("made %q", got)
	}
	b, err := os.ReadFile(filepath.Join(live, "example.com", "fullchain.pem"))
	if err != nil {
		t.Fatal(err)
	}
	blk, _ := pem.Decode(b)
	c, err := x509.ParseCertificate(blk.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.VerifyHostname("anything.example.com"); err != nil {
		t.Fatalf("wildcard: %v", err)
	}
	b, _ = os.ReadFile(filepath.Join(live, "suffix.com", "fullchain.pem"))
	blk, _ = pem.Decode(b)
	c, _ = x509.ParseCertificate(blk.Bytes)
	for _, h := range []string{"suffix.com", "a.suffix.com"} {
		if err := c.VerifyHostname(h); err != nil {
			t.Fatalf("%s not covered: %v", h, err)
		}
	}
	b, _ = os.ReadFile(filepath.Join(live, "proxmox.vcm.example.com", "fullchain.pem"))
	blk, _ = pem.Decode(b)
	c, _ = x509.ParseCertificate(blk.Bytes)
	for _, h := range []string{"proxmox.vcm.example.com", "node1.proxmox.vcm.example.com"} {
		if err := c.VerifyHostname(h); err != nil {
			t.Fatalf("%s not covered: %v", h, err)
		}
	}
	if st, _ := os.Stat(filepath.Join(live, "example.com", "privkey.pem")); st.Mode().Perm() != 0o600 {
		t.Fatalf("privkey mode %v", st.Mode().Perm())
	}
	// the SNI map hands every site its folder, the rest _default
	mapFile := filepath.Join(conf, "out", "mulvcm-certs.conf")
	if err := writeCertMap(mapFile, live, siteDomains(conf)); err != nil {
		t.Fatal(err)
	}
	m, _ := os.ReadFile(mapFile)
	for _, want := range []string{
		"    .proxmox.vcm.example.com " + filepath.Join(live, "proxmox.vcm.example.com", "privkey.pem") + ";",
		"    default " + filepath.Join(live, "_default", "fullchain.pem") + ";",
		"ssl_certificate_key $mulvcm_key;",
	} {
		if !strings.Contains(string(m), want) {
			t.Fatalf("map lacks %q:\n%s", want, m)
		}
	}
	if _, err := os.Stat(filepath.Join(live, "_default", "privkey.pem")); err != nil {
		t.Fatal(err)
	}
	// a reload only adds what is missing
	os.WriteFile(filepath.Join(conf, "new.conf"), []byte("server { ssl on; server_name new.example.org; }"), 0o644)
	if made, _ := issueSiteCerts(conf, live, true); strings.Join(made, ",") != "new.example.org" {
		t.Fatalf("reload made %v", made)
	}
}

func TestKeepAliveProbeIsFixed(t *testing.T) {
	ok := []struct {
		k    KeepAlive
		want []string
	}{
		{KeepAlive{Method: "ping", Target: "10.0.0.1"}, []string{"ping", "-n", "-c", "1", "-W", "6", "10.0.0.1"}},
		{KeepAlive{Method: "ping", Target: "gw.corp.example"}, []string{"ping", "-n", "-c", "1", "-W", "6", "gw.corp.example"}},
		{KeepAlive{Method: "curl", Target: "https://intra.example:8443/health"}, []string{"curl", "-q", "-sS", "-o", "/dev/null", "-k", "--max-time", "8", "--max-redirs", "0", "--proto", "=http,https", "--noproxy", "*", "https://intra.example:8443/health"}},
		{KeepAlive{Method: "curl", Target: "http://[fd00::1]/"}, nil},
	}
	for _, c := range ok {
		p, err := newProbe(&c.k)
		if err != nil || p == nil {
			t.Fatalf("%+v refused: %v", c.k, err)
		}
		got := append([]string{p.spec.name}, p.spec.args...)
		if c.want != nil && strings.Join(got, " ") != strings.Join(c.want, " ") {
			t.Fatalf("%+v -> %q", c.k, got)
		}
	}
	bad := []KeepAlive{
		{Method: "sh", Target: "10.0.0.1"},
		{Method: "ping", Target: "-f 10.0.0.1"},
		{Method: "ping", Target: "10.0.0.1; reboot"},
		{Method: "ping", Target: "$(id)"},
		{Method: "ping", Target: "a b"},
		{Method: "ping", Target: "http://x"},
		{Method: "curl", Target: "-o/etc/passwd http://x"},
		{Method: "curl", Target: "file:///etc/passwd"},
		{Method: "curl", Target: "ftp://x/"},
		{Method: "curl", Target: "http://user:pw@x/"},
		{Method: "curl", Target: "http://x/?a=1"},
		{Method: "curl", Target: "http://x/#f"},
		{Method: "curl", Target: "http://x:99999/"},
		{Method: "curl", Target: "http://-x/"},
		{Method: "curl", Target: "x.example"},
	}
	for _, k := range bad {
		if p, err := newProbe(&k); err == nil {
			t.Fatalf("%+v accepted: %q", k, p.spec.args)
		}
	}
	if p, _ := newProbe(&KeepAlive{Method: "ping", Target: "h", Every: 1, Fails: 99}); p.every != 10*time.Second || p.fails != 10 {
		t.Fatalf("limits not applied: %v %d", p.every, p.fails)
	}
	if p, err := newProbe(nil); p != nil || err != nil {
		t.Fatal("no section must mean no probe")
	}
}

// up, then the probe stops answering: failed + Dead closed (the agent exits).
// A deliberate down never counts as lost.
func TestKeepAliveLostKillsAgent(t *testing.T) {
	h := newHarness(t, map[string]any{"type": "openconnect", "otp": map[string]any{"enabled": false},
		"openconnect": map[string]any{"server": "vpn.example", "servercert": "pin-sha256:AAAA="}})
	bin := filepath.Dir(must(exec.LookPath("openconnect")))
	_ = os.WriteFile(filepath.Join(bin, "ping"), []byte("#!/bin/sh\n[ -f \"$FAKE/pingok\" ] || { echo 'no answer from '\"$*\"; exit 1; }\necho \"$*\" > \"$FAKE/ping_args\"\n"), 0o755)
	_ = os.WriteFile(filepath.Join(h.fake, "pingok"), nil, 0o644)

	// a deliberate down is no loss
	if _, st := h.call("POST", "/up", ""); st.State != StateUp {
		t.Fatalf("up: %+v", st)
	}
	h.call("POST", "/down", "")
	time.Sleep(500 * time.Millisecond)
	select {
	case <-h.s.Dead():
		t.Fatal("a requested down counted as a lost tunnel")
	default:
	}

	if _, st := h.call("POST", "/up", ""); st.State != StateUp {
		t.Fatalf("up again: %+v", st)
	}
	// added to the mounted file while up: picked up without a reconnect
	ka := &KeepAlive{Method: "ping", Target: "10.0.0.1", Fails: 2}
	var raw map[string]any
	_ = json.Unmarshal([]byte(must(os.ReadFile(h.paths.Config))), &raw)
	raw["keepalive"] = ka
	_ = os.WriteFile(h.paths.Config, must(json.Marshal(raw)), 0o600)
	pr, _ := newProbe(ka)
	pr.every = 100 * time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go h.s.keepaliveWith(ctx, func(k *KeepAlive) (*probe, error) {
		if k == nil || *k != *ka {
			return nil, nil
		}
		return pr, nil
	}, 100*time.Millisecond)

	time.Sleep(400 * time.Millisecond)
	if got := h.read("ping_args"); got != "-n -c 1 -W 6 10.0.0.1" {
		t.Fatalf("ping ran with %q", got)
	}
	select {
	case <-h.s.Dead():
		t.Fatal("dead while the probe answers")
	default:
	}
	_ = os.Remove(filepath.Join(h.fake, "pingok"))
	select {
	case <-h.s.Dead():
	case <-time.After(3 * time.Second):
		t.Fatal("probe misses did not end the agent")
	}
	if st := h.s.Status(); st.State != StateFailed || !strings.Contains(st.Error, "keepalive") {
		t.Fatalf("after loss: %+v", st)
	}
}

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

const fakeCharon = `#!/bin/sh
touch "$FAKE/charon_up"
trap 'rm -f "$FAKE/charon_up"; exit 0' TERM INT
echo "charon: 00[DMN] Starting IKE charon daemon (strongSwan 5.9.x)"
while :; do sleep 0.1; done
`

const fakeSwanctl = `#!/bin/sh
[ -f "$FAKE/charon_up" ] || { echo "connecting to 'unix:///var/run/charon.vici' failed"; exit 1; }
case "$1" in
  --stats) exit 0 ;;
  --load-all) cp "$3" "$FAKE/staged_at_load"; echo "loaded connection 'forti'"; exit 0 ;;
  --initiate)
    if [ -f "$FAKE/authfail" ]; then echo "[IKE] received AUTHENTICATION_FAILED notify error"; echo "initiate failed: establishing CHILD_SA 'forti' failed"; exit 1; fi
    touch "$FAKE/sa_$5"; echo "[IKE] IKE_SA forti[1] established"; echo "initiate completed successfully"; exit 0 ;;
  --list-sas)
    for f in "$FAKE"/sa_*; do
      [ -f "$f" ] || continue
      echo "forti: #1, ESTABLISHED, IKEv2, 0123_i* 4567_r, rekeying in 23 hours"
      echo "  local  'STT-02' @ 192.168.1.2[4500] [10.212.134.7]"
      echo "  remote '203.0.113.9' @ 203.0.113.9[4500]"
      echo "  $(basename "$f" | cut -c4-): #1, reqid 1, INSTALLED, TUNNEL-in-UDP, ESP:AES_CBC-128/HMAC_SHA2_256_128/ECP_256"
    done ;;
  --terminate) rm -f "$FAKE"/sa_*; echo "terminate completed successfully" ;;
esac
exit 0
`

const swanConf = `# FortiGate dial-up, IKEv2
connections {
  forti {
    version = 2
    remote_addrs = 203.0.113.9
    proposals = aes128-sha256-ecp256, aes256-sha256-ecp256
    vips = 0.0.0.0
    local-1 { auth = psk
      id = STT-02 }
    remote { auth = psk }
    children {
      forti { esp_proposals = aes128-sha256-ecp256 }   # phase 2
      # off { }
    }
  }
}
secrets { ike-1 { secret = "psk" } }
`

func TestSwanctlParse(t *testing.T) {
	got := swanctlChildren(swanConf + "\nconnections { b { children { c1 { } c2 { } } } }\n")
	if want := [][2]string{{"forti", "forti"}, {"b", "c1"}, {"b", "c2"}}; len(got) != len(want) || got[0] != want[0] || got[1] != want[1] || got[2] != want[2] {
		t.Fatalf("children = %v", got)
	}
	st := stageSwanctl("/etc/mulvcm/conf/swanctl.conf", &Auth{User: `al"ice`, Password: `p\w`}, "123456")
	if !strings.Contains(st, "include /etc/mulvcm/conf/swanctl.conf\n") || !strings.Contains(st, `id = "al\"ice"`) || !strings.Contains(st, `secret = "p\\w123456"`) {
		t.Fatalf("staged:\n%s", st)
	}
	if st := stageSwanctl("/x.conf", &Auth{}, ""); strings.Contains(st, "secrets") {
		t.Fatalf("no user must add no secret:\n%s", st)
	}
	if !childInstalled("  forti: #1, reqid 1, INSTALLED, TUNNEL", "forti") || childInstalled("  forti: #1, reqid 1, REKEYING", "forti") {
		t.Fatal("childInstalled")
	}
}

func TestIPsecOTPFlowAndDrop(t *testing.T) {
	h := newHarness(t, map[string]any{
		"type": "ipsec",
		"auth": map[string]string{"user": "alice", "password": "pw"},
		"otp":  map[string]any{"enabled": true},
	})
	bin := filepath.Dir(must(exec.LookPath("openconnect")))
	_ = os.WriteFile(filepath.Join(bin, "charon"), []byte(fakeCharon), 0o755)
	_ = os.WriteFile(filepath.Join(bin, "swanctl"), []byte(fakeSwanctl), 0o755)
	_ = os.WriteFile(filepath.Join(h.paths.ConfDir, "swanctl.conf"), []byte(swanConf), 0o600)

	if _, st := h.call("POST", "/up", ""); st.State != StateNeedsOTP {
		t.Fatalf("up: %+v", st)
	}
	_, st := h.call("POST", "/otp", `{"code":"654321"}`)
	if st.State != StateUp || st.IP != "10.212.134.7" {
		t.Fatalf("otp: %+v", st)
	}
	loaded := h.read("staged_at_load")
	if !strings.Contains(loaded, "include "+filepath.Join(h.paths.ConfDir, "swanctl.conf")) || !strings.Contains(loaded, `secret = "pw654321"`) {
		t.Fatalf("loaded:\n%s", loaded)
	}
	if b, _ := os.ReadFile(filepath.Join(h.paths.StateDir, "swanctl.conf")); strings.Contains(string(b), "654321") {
		t.Fatal("the one-time code stayed on disk after loading")
	}
	// the SA goes away by itself: lost
	_ = os.Remove(filepath.Join(h.fake, "sa_forti"))
	select {
	case <-h.s.Dead():
	case <-time.After(3 * time.Second):
		t.Fatalf("drop not noticed: %+v", h.s.Status())
	}

	// a rejected login is reported as such, and charon does not stay behind
	h2 := newHarness(t, map[string]any{"type": "ipsec", "otp": map[string]any{"enabled": false}})
	_ = os.WriteFile(filepath.Join(h2.paths.ConfDir, "swanctl.conf"), []byte(swanConf), 0o600)
	_ = os.WriteFile(filepath.Join(h2.fake, "authfail"), nil, 0o644)
	if _, st := h2.call("POST", "/up", ""); st.State != StateFailed || !strings.Contains(st.Error, "authentication failed") {
		t.Fatalf("auth fail: %+v", st)
	}
	if _, err := os.Stat(filepath.Join(h2.fake, "charon_up")); err == nil {
		t.Fatal("charon left running after a failed connect")
	}
}

func TestWireGuardSkipsSwanctl(t *testing.T) {
	dir := t.TempDir()
	_ = os.WriteFile(filepath.Join(dir, "swanctl.conf"), []byte(swanConf), 0o600)
	if f, err := findConf("", dir, ".conf"); err == nil {
		t.Fatalf("wireguard picked %s", f)
	}
	_ = os.WriteFile(filepath.Join(dir, "connect.conf"), []byte("[Interface]\n"), 0o600)
	if f, _ := findConf("", dir, ".conf"); filepath.Base(f) != "connect.conf" {
		t.Fatalf("wireguard picked %s", f)
	}
}
