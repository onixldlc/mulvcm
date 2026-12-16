package main

import (
	"bytes"
	"context"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// KeepAlive keeps a tunnel busy and checks it is still carrying traffic. There are
// exactly two probes, ping and curl, and the agent builds their whole command line
// itself: the connection only picks which one and a target. The target must be a bare
// host name or IP (ping) or a plain http(s) URL (curl); anything else is refused before
// a process starts. Nothing goes through a shell, so no flag, pipe or substitution can
// ride in on it.
type KeepAlive struct {
	Method string `json:"method"`          // "ping" | "curl"
	Target string `json:"target"`          // ping: host or IP; curl: http(s)://host[:port][/path]
	Every  int    `json:"every,omitempty"` // seconds between probes (10..300, default 30)
	Fails  int    `json:"fails,omitempty"` // misses in a row that count as a lost tunnel (1..10, default 3)
}

const (
	kaEvery, kaMinEvery, kaMaxEvery = 30, 10, 300
	kaFails, kaMaxFails             = 3, 10
	kaTimeout                       = 8 // seconds one probe may take
)

var hostLabelRe = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$`)

// validHost: an IP literal or an RFC 1123 host name. Never starts with "-", has no
// spaces, quotes or shell characters.
func validHost(h string) bool {
	if net.ParseIP(h) != nil {
		return true
	}
	h = strings.TrimSuffix(h, ".")
	if h == "" || len(h) > 253 {
		return false
	}
	for _, l := range strings.Split(h, ".") {
		if !hostLabelRe.MatchString(l) {
			return false
		}
	}
	return true
}

// probe is one checked keepalive: the command, how often, how many misses.
type probe struct {
	spec  procSpec
	every time.Duration
	fails int
}

// newProbe checks the section and builds the only command it can turn into.
func newProbe(k *KeepAlive) (*probe, error) {
	if k == nil || k.Method == "" {
		return nil, nil
	}
	every := k.Every
	switch {
	case every == 0:
		every = kaEvery
	case every < kaMinEvery:
		every = kaMinEvery
	case every > kaMaxEvery:
		every = kaMaxEvery
	}
	fails := k.Fails
	switch {
	case fails <= 0:
		fails = kaFails
	case fails > kaMaxFails:
		fails = kaMaxFails
	}
	target := strings.TrimSpace(k.Target)
	var spec procSpec
	switch k.Method {
	case "ping":
		if !validHost(target) {
			return nil, fmt.Errorf("keepalive: ping target %q is not a host name or IP", k.Target)
		}
		spec = procSpec{name: "ping", args: []string{"-n", "-c", "1", "-W", strconv.Itoa(kaTimeout - 2), target}}
	case "curl":
		u, err := cleanURL(target)
		if err != nil {
			return nil, fmt.Errorf("keepalive: curl target %q: %v", k.Target, err)
		}
		// any HTTP answer counts (no -f): the probe asks "is it reachable", not "is it
		// healthy"; -k for the same reason, internal hosts tend to be self-signed.
		// -q first: no ~/.curlrc. No proxy, no redirects, http(s) only.
		spec = procSpec{name: "curl", args: []string{
			"-q", "-sS", "-o", "/dev/null", "-k",
			"--max-time", strconv.Itoa(kaTimeout), "--max-redirs", "0",
			"--proto", "=http,https", "--noproxy", "*",
			u,
		}}
	default:
		return nil, fmt.Errorf("keepalive: method %q: only ping or curl", k.Method)
	}
	return &probe{spec: spec, every: time.Duration(every) * time.Second, fails: fails}, nil
}

// cleanURL accepts http(s)://host[:port][/path] only — no user:password@, no query, no
// fragment — and returns it rebuilt, so what curl gets is what was checked.
func cleanURL(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", err
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", fmt.Errorf("only http:// or https://")
	}
	if u.Opaque != "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return "", fmt.Errorf("only scheme, host, port and path")
	}
	if !validHost(u.Hostname()) {
		return "", fmt.Errorf("%q is not a host name or IP", u.Hostname())
	}
	if p := u.Port(); p != "" {
		if n, err := strconv.Atoi(p); err != nil || n < 1 || n > 65535 {
			return "", fmt.Errorf("bad port %q", p)
		}
	}
	clean := url.URL{Scheme: u.Scheme, Host: u.Host, Path: u.Path}
	return clean.String(), nil
}

// keepalive probes while the tunnel is up. fails misses in a row mean the tunnel is
// gone even if the client still runs: the agent then dies (Session.die), and the
// container's restart policy decides what happens next.
func (s *Session) keepalive(ctx context.Context) {
	s.keepaliveWith(ctx, newProbe, time.Duration(kaEvery)*time.Second)
}

// keepaliveWith: tests hand in a faster probe and idle tick.
func (s *Session) keepaliveWith(ctx context.Context, build func(*KeepAlive) (*probe, error), idle time.Duration) {
	misses := 0
	// compared by value: the file is read again on every tick, so an edit to keepalive
	// in creds/<name>.json takes effect without reconnecting (no new one-time code)
	var last KeepAlive
	var pr *probe
	for {
		wait := idle
		if pr != nil {
			wait = pr.every
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
		s.mu.Lock()
		cfg, up := s.cfg, s.st.State == StateUp && s.busy == nil
		s.mu.Unlock()
		if !up || cfg == nil {
			misses = 0
			continue
		}
		if fresh, err := loadConfig(s.paths.Config); err == nil {
			cfg = fresh
		}
		var now KeepAlive
		if cfg.KeepAlive != nil {
			now = *cfg.KeepAlive
		}
		if now != last {
			last = now
			var ka *KeepAlive
			if now.Method != "" {
				ka = &now
			}
			p, err := build(ka)
			if err != nil {
				s.log.Printf("%v — keepalive off", err)
			} else if p != nil {
				s.log.Printf("keepalive: %s %s every %s, %d misses = tunnel lost", p.spec.name, p.spec.args[len(p.spec.args)-1], p.every, p.fails)
			}
			pr, misses = p, 0
		}
		if pr == nil {
			continue
		}
		pctx, cancel := context.WithTimeout(ctx, (kaTimeout+2)*time.Second)
		spec := pr.spec
		var out bytes.Buffer
		spec.out = &out
		err := run(pctx, spec)
		cancel()
		if ctx.Err() != nil {
			return
		}
		if err == nil {
			if misses > 0 {
				s.log.Printf("keepalive: %s answers again", spec.args[len(spec.args)-1])
			}
			misses = 0
			continue
		}
		misses++
		why := err.Error()
		if lines := strings.Split(strings.TrimSpace(out.String()), "\n"); lines[len(lines)-1] != "" {
			why = lines[len(lines)-1]
		}
		s.log.Printf("keepalive: %s %s failed (%d/%d): %s", spec.name, spec.args[len(spec.args)-1], misses, pr.fails, why)
		if misses >= pr.fails {
			s.lost(fmt.Sprintf("keepalive: %d %s probes in a row got no answer", misses, spec.name))
			return
		}
	}
}
