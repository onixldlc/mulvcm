// mulvcm-agent runs inside every MulVCM connector container (under tini). It keeps
// microsocks and nginx running, drives the VPN client of the connection's type
// (openconnect, openvpn or wireguard) and answers MulVCM over a small HTTP API.
//
//	mulvcm-agent                      run (the container's command)
//	mulvcm-agent ctl status|up|down   talk to the running agent
//	mulvcm-agent ctl otp <code>
//	mulvcm-agent ctl logs [-f]
//	mulvcm-agent ctl reload           nginx -t, then reload
//	mulvcm-agent ctl <METHOD> <path>  any API route; a body is read from stdin
//
// The connection is described by /etc/mulvcm/connection.json (creds/<name>.json,
// mounted read-only) and its .ovpn / wg .conf by /etc/mulvcm/conf/.
package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "ctl" {
		os.Exit(ctl(pathsFromEnv(), os.Args[2:], os.Stdin, os.Stdout, os.Stderr))
	}
	if len(os.Args) > 1 && os.Args[1] != "run" {
		fmt.Fprintln(os.Stderr, "usage: mulvcm-agent [run] | mulvcm-agent ctl <status|up|down|otp CODE|logs [-f]|reload|METHOD PATH>")
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	if err := runAgent(ctx, pathsFromEnv(), os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "mulvcm-agent:", err)
		os.Exit(1)
	}
}

// runAgent is the container's life: children up, API up, tunnel up when nobody has to
// type anything, and everything down again on SIGTERM.
func runAgent(ctx context.Context, paths Paths, stdout io.Writer) error {
	log := NewLogBuf(1<<20, stdout)
	s := NewSession(paths, log)

	cfg, err := loadConfig(paths.Config)
	if err != nil {
		// still serve: MulVCM can hand the config in with /up
		log.Printf("%v", err)
	} else {
		name := orDefault(cfg.Name, cfg.Container)
		log.Printf("%s: %s connector", name, cfg.Type)
	}
	token := func() string {
		if c, err := loadConfig(paths.Config); err == nil {
			return c.Agent.Token
		}
		return ""
	}

	childCtx, stopChildren := context.WithCancel(context.Background())
	defer stopChildren()
	if cfg != nil && cfg.ProxyTun {
		log.Printf("microsocks: DANGEROUS_PROXY_TUN_DISABLE_VPN_NETWORK_ISOLATION is on: SOCKS5 into this VPN on :1080")
		s.socks = newSupervisor("microsocks", log, func() (procSpec, bool) {
			return procSpec{name: "microsocks", args: []string{"-p", "1080"}, out: log}, true
		})
		go s.socks.loop(childCtx)
	}
	// one self-signed certificate per server_name, fresh on every start (certs.go)
	syncCerts(paths, true, log)
	// a bad config is retried with the supervisor's backoff, but reported only once
	// until it changes
	lastTest := ""
	s.nginx = newSupervisor("nginx", log, func() (procSpec, bool) {
		// a server_name added since start gets its certificate before the test
		syncCerts(paths, false, log)
		var out bytes.Buffer
		if err := run(childCtx, procSpec{name: "nginx", args: []string{"-t", "-q"}, out: &out}); err != nil {
			if msg := out.String() + err.Error(); msg != lastTest {
				lastTest = msg
				_, _ = log.Write(out.Bytes())
				log.Printf("nginx: config test failed, not started (fix connector/<name>/nginx/, then ctl reload or restart)")
			}
			return procSpec{}, false
		}
		lastTest = ""
		return procSpec{name: "nginx", args: []string{"-g", "daemon off;"}, out: log}, true
	})
	go s.nginx.loop(childCtx)
	if t := terminalSpec(cfg, log); t != nil {
		log.Printf("node-terminal: DANGEROUS_TERMINAL_BRIDGES_ALL_VPN_NETWORKS is on: shells inside this VPN on :%d", terminalPort)
		term := newSupervisor("node-terminal", log, func() (procSpec, bool) { return *t, true })
		go term.loop(childCtx)
	}
	go s.watch(childCtx, 3*time.Second)
	go s.keepalive(childCtx)
	go watchNginxConf(childCtx, paths, log, 2*time.Second)

	addr := listenAddr(paths, cfg)
	srv := &http.Server{Addr: addr, Handler: (&API{s: s, log: log, token: token}).Handler(), ReadHeaderTimeout: 10 * time.Second}
	errc := make(chan error, 1)
	go func() { errc <- srv.ListenAndServe() }()
	log.Printf("API on %s", addr)

	if cfg != nil {
		if cfg.unattended() {
			go func() { _, _ = s.Up(cfg, "") }()
		} else {
			log.Printf("waiting for a one-time code (MulVCM Start, or mulvcm-agent ctl otp <code>)")
		}
	}

	var exitErr error
	select {
	case <-ctx.Done():
	case err := <-errc:
		if !errors.Is(err, http.ErrServerClosed) {
			log.Printf("API: %v", err)
		}
	case <-s.Dead():
		// exit non-zero: the container stops, its restart policy takes it from here
		exitErr = fmt.Errorf("tunnel lost (%s); stopping the container", s.DeadWhy())
		log.Printf("%v", exitErr)
	}
	log.Printf("shutting down")
	s.Down()
	sctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_ = srv.Shutdown(sctx)
	stopChildren()
	time.Sleep(200 * time.Millisecond) // let the supervisors stop their children
	return exitErr
}

const terminalPort = 7022

// terminalSpec is node-terminal as the unprivileged "terminal" user (uid 1000), or nil
// when the connection has no terminal section (the module is off) or the image has no
// binary. The token goes in through the environment, never the command line.
func terminalSpec(cfg *Config, log *LogBuf) *procSpec {
	if cfg == nil || cfg.Terminal == nil {
		return nil
	}
	if _, err := exec.LookPath("node-terminal"); err != nil {
		log.Printf("node-terminal: on in the connection, but not in this image; rebuild the container")
		return nil
	}
	if cfg.Terminal.Token == "" {
		log.Printf("node-terminal: no token in the connection, not started")
		return nil
	}
	args := []string{"--listen", fmt.Sprintf("0.0.0.0:%d", terminalPort), "--name", orDefault(cfg.Name, cfg.Container), "--tls-name", "localhost"}
	if cfg.Terminal.AllowOrigin != "" {
		args = append(args, "--allow-origin", cfg.Terminal.AllowOrigin)
	}
	return &procSpec{
		name: "node-terminal",
		args: args,
		env:  []string{"NODE_TERMINAL_TOKEN=" + cfg.Terminal.Token, "HOME=/home/terminal", "USER=terminal", "LOGNAME=terminal", "SHELL=/bin/bash"},
		dir:  "/home/terminal",
		out:  log,
		uid:  1000,
	}
}

// syncCerts makes the certificates (all of them, or the missing ones) and rewrites the
// SNI map that hands them to server blocks without ssl_certificate lines.
func syncCerts(paths Paths, all bool, log *LogBuf) {
	made, err := issueSiteCerts(paths.NginxDir, paths.CertDir, !all)
	if err != nil {
		log.Printf("certs: %v", err)
	}
	if len(made) > 0 {
		log.Printf("certs: self-signed for %s in %s/", strings.Join(made, ", "), paths.CertDir)
	}
	if err := writeCertMap(paths.CertMap, paths.CertDir, siteDomains(paths.NginxDir)); err != nil {
		log.Printf("certs: map: %v", err)
	}
}

// watchNginxConf reloads nginx (certificates first) whenever a *.conf in the mounted
// nginx/ is added, removed or saved, so a new site needs no ctl reload.
func watchNginxConf(ctx context.Context, paths Paths, log *LogBuf, every time.Duration) {
	last := confSignature(paths.NginxDir)
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		sig := confSignature(paths.NginxDir)
		if sig == last {
			continue
		}
		last = sig
		log.Printf("nginx: %s changed, reloading", paths.NginxDir)
		if err := reloadNginx(ctx, paths, log); err != nil {
			log.Printf("nginx: %v (fix the config; it reloads on the next save)", err)
		}
	}
}

func reloadNginx(ctx context.Context, paths Paths, log *LogBuf) error {
	syncCerts(paths, false, log)
	if err := run(ctx, procSpec{name: "nginx", args: []string{"-t"}, out: log}); err != nil {
		return fmt.Errorf("nginx -t failed: %v", err)
	}
	if err := run(ctx, procSpec{name: "nginx", args: []string{"-s", "reload"}, out: log}); err != nil {
		return fmt.Errorf("nginx -s reload: %v", err)
	}
	log.Printf("nginx reloaded")
	return nil
}

// ctl talks to the agent running in this container, with the token from the config.
// Exit 0 on a 2xx answer, 1 otherwise. MulVCM uses "ctl <METHOD> <path>" through
// docker exec when it cannot reach the agent over the network.
func ctl(paths Paths, args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, "usage: mulvcm-agent ctl <status|up|down|otp CODE|logs [-f]|reload|METHOD PATH>")
		return 2
	}
	method, path, body := "", "", ""
	switch args[0] {
	case "status":
		method, path = "GET", "/status"
	case "up":
		method, path = "POST", "/up"
	case "down":
		method, path = "POST", "/down"
	case "reload":
		method, path = "POST", "/nginx/reload"
	case "otp":
		if len(args) < 2 {
			fmt.Fprintln(stderr, "usage: mulvcm-agent ctl otp <code>")
			return 2
		}
		method, path, body = "POST", "/otp", fmt.Sprintf(`{"code":%q}`, args[1])
	case "logs":
		method, path = "GET", "/logs?from=0"
		if len(args) > 1 && args[1] == "-f" {
			path += "&follow=1"
		}
	default:
		if len(args) < 2 {
			fmt.Fprintln(stderr, "usage: mulvcm-agent ctl <METHOD> <path>")
			return 2
		}
		method, path = strings.ToUpper(args[0]), args[1]
		if method != "GET" {
			b, _ := io.ReadAll(io.LimitReader(stdin, 1<<20))
			body = string(b)
		}
	}
	cfg, err := loadConfig(paths.Config)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	host := listenAddr(paths, cfg)
	if strings.HasPrefix(host, ":") {
		host = "127.0.0.1" + host
	}
	req, _ := http.NewRequest(method, "http://"+host+path, strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+cfg.Agent.Token)
	req.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer res.Body.Close()
	_, _ = io.Copy(stdout, res.Body)
	if res.StatusCode/100 != 2 {
		return 1
	}
	return 0
}
