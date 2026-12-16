package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// States a connection moves through. MulVCM maps them onto its own session states.
const (
	StateDown         = "down"
	StateConnecting   = "connecting"
	StateNeedsOTP     = "needs_otp"
	StateUp           = "up"
	StateCertMismatch = "cert_mismatch"
	StateFailed       = "failed"
)

type Status struct {
	Seq   int    `json:"seq"`
	Type  string `json:"type"`
	State string `json:"state"`
	IP    string `json:"ip,omitempty"`
	Since string `json:"since,omitempty"`
	Error string `json:"error,omitempty"`
	// openconnect: the certificate pinned on first contact; MulVCM saves it into
	// creds/<name>.json so the next start does not have to ask the server again
	Pin string `json:"pin,omitempty"`
	// openconnect: the pin the server presents now, when it no longer matches
	MismatchPin string `json:"mismatchPin,omitempty"`
	Socks       bool   `json:"socks"`
	Nginx       bool   `json:"nginx"`
}

// Outcome is what one Up attempt of a driver ended in.
type Outcome struct {
	State string
	IP    string
	Err   string
	Pin   string // cert_mismatch: what the server presents now
}

func failed(format string, a ...any) Outcome {
	return Outcome{State: StateFailed, Err: fmt.Sprintf(format, a...)}
}

// Driver is one VPN client. Up gets the code handed in by a human (may be empty) and
// asks the session for a generated one when it needs it.
type Driver interface {
	Up(ctx context.Context, code string) Outcome
	Down()
	Alive() bool
}

type Session struct {
	paths Paths
	log   *LogBuf
	gotp  string // quick-gotp binary

	mu      sync.Mutex
	st      Status
	changed chan struct{}
	cfg     *Config
	drv     Driver
	drvType string
	cancel  context.CancelFunc
	busy    chan struct{} // closed when the running Up ends

	socks, nginx *supervisor

	// closed once the tunnel was up and is gone (lost): runAgent exits and the container
	// stops; its restart policy decides what comes next
	dead     chan struct{}
	deadWhy  string
	deadOnce sync.Once
}

func NewSession(paths Paths, log *LogBuf) *Session {
	return &Session{paths: paths, log: log, gotp: "quick-gotp", st: Status{State: StateDown}, changed: make(chan struct{}), dead: make(chan struct{})}
}

func (s *Session) Status() Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.st
	st.Socks = s.socks != nil && s.socks.running()
	st.Nginx = s.nginx != nil && s.nginx.running()
	return st
}

// Wait returns the status once its seq passes after, or when ctx ends.
func (s *Session) Wait(ctx context.Context, after int) Status {
	for {
		s.mu.Lock()
		if s.st.Seq > after {
			s.mu.Unlock()
			return s.Status()
		}
		ch := s.changed
		s.mu.Unlock()
		select {
		case <-ch:
		case <-ctx.Done():
			return s.Status()
		}
	}
}

func (s *Session) setLocked(fn func(*Status)) {
	prev := s.st.State
	fn(&s.st)
	s.st.Seq++
	if s.st.State != prev {
		s.log.Printf("state %s -> %s%s", prev, s.st.State, detail(s.st))
	}
	close(s.changed)
	s.changed = make(chan struct{})
}

func (s *Session) set(fn func(*Status)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.setLocked(fn)
}

func detail(st Status) string {
	switch {
	case st.State == StateUp && st.IP != "":
		return " (" + st.IP + ")"
	case st.Error != "":
		return ": " + st.Error
	}
	return ""
}

// config is the one handed in with the request, else the mounted file.
func (s *Session) config(body []byte) (*Config, error) {
	if len(bytes.TrimSpace(body)) > 0 {
		return parseConfig(body)
	}
	return loadConfig(s.paths.Config)
}

var errBusy = errors.New("a connect is already running")

// Up brings the tunnel up and returns when it is up or has stopped trying. code is a
// one-time code typed by a human; empty = use a cookie or the stored secret.
func (s *Session) Up(cfg *Config, code string) (Status, error) {
	s.mu.Lock()
	if s.busy != nil {
		s.mu.Unlock()
		return s.Status(), errBusy
	}
	// a changed type means a different client: take the old one down first
	if s.drv != nil && s.drvType != cfg.Type {
		old := s.drv
		s.drv = nil
		s.mu.Unlock()
		old.Down()
		s.mu.Lock()
	}
	s.cfg = cfg
	if s.drv == nil {
		s.drv = s.newDriver(cfg)
		s.drvType = cfg.Type
	} else {
		setDriverConfig(s.drv, cfg)
	}
	ctx, cancel := context.WithCancel(context.Background())
	s.cancel = cancel
	done := make(chan struct{})
	s.busy = done
	drv := s.drv
	s.setLocked(func(st *Status) {
		*st = Status{Seq: st.Seq, Type: cfg.Type, State: StateConnecting, Pin: st.Pin}
	})
	s.mu.Unlock()

	out := drv.Up(ctx, code)

	s.mu.Lock()
	// a Down while this ran cancelled ctx and sets the state itself: keep its answer
	interrupted := ctx.Err() != nil
	cancel()
	s.busy = nil
	s.cancel = nil
	close(done)
	if !interrupted {
		s.setLocked(func(st *Status) {
			st.State = out.State
			st.IP = out.IP
			st.Error = out.Err
			st.MismatchPin = out.Pin
			st.Since = ""
			if out.State == StateUp {
				st.Since = time.Now().UTC().Format(time.RFC3339)
			}
		})
	}
	s.mu.Unlock()
	return s.Status(), nil
}

// Down stops a connect in progress and takes the tunnel down.
func (s *Session) Down() Status {
	s.mu.Lock()
	cancel, busy, drv := s.cancel, s.busy, s.drv
	// asked for: not "up" any more before the client goes, so it is no loss
	s.setLocked(func(st *Status) {
		st.State = StateDown
		st.IP, st.Since, st.Error, st.MismatchPin = "", "", "", ""
	})
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if drv != nil {
		drv.Down()
	}
	if busy != nil {
		<-busy
	}
	s.set(func(st *Status) {
		st.State = StateDown
		st.IP, st.Since, st.Error, st.MismatchPin = "", "", "", ""
	})
	return s.Status()
}

// OTP: a code typed by a human. Whatever is up or half up goes first, then a fresh
// login with the code, like set-otp.sh did.
func (s *Session) OTP(cfg *Config, code string) (Status, error) {
	s.mu.Lock()
	busy, drv := s.busy != nil, s.drv
	if !busy && s.st.State == StateUp {
		// a deliberate re-login: not "up" while the old tunnel goes, so it is no loss
		s.setLocked(func(st *Status) { st.State = StateConnecting; st.IP, st.Since = "", "" })
	}
	s.mu.Unlock()
	if busy {
		return s.Status(), errBusy
	}
	if drv != nil {
		drv.Down()
	}
	return s.Up(cfg, code)
}

// watch notices a tunnel that went away by itself.
func (s *Session) watch(ctx context.Context, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		s.mu.Lock()
		drv, up, busy := s.drv, s.st.State == StateUp, s.busy != nil
		s.mu.Unlock()
		if !up || busy || drv == nil || drv.Alive() {
			continue
		}
		s.lost("the tunnel is no longer running")
	}
}

// lost: a tunnel that was up went away by itself (the client exited, or keepalive got
// no answer). The agent does not retry: it reports failed and exits, which stops the
// container. Compose restarts it when nobody has to type anything (unless-stopped,
// and the agent brings the tunnel up again at start); with a typed one-time code the
// policy is "no", so it stays down until someone starts it with a new code.
func (s *Session) lost(why string) {
	s.mu.Lock()
	if s.st.State != StateUp || s.busy != nil {
		s.mu.Unlock() // went down on purpose meanwhile
		return
	}
	s.setLocked(func(st *Status) {
		st.State = StateFailed
		st.IP, st.Since = "", ""
		st.Error = why
	})
	s.mu.Unlock()
	s.deadOnce.Do(func() {
		s.deadWhy = why
		close(s.dead)
	})
}

// Dead is closed once the tunnel is lost; DeadWhy says why.
func (s *Session) Dead() <-chan struct{} { return s.dead }
func (s *Session) DeadWhy() string       { return s.deadWhy }

// setPin records a pin fetched on first contact.
func (s *Session) setPin(pin string) {
	s.set(func(st *Status) { st.Pin = pin })
}

// otpCode: the code to log in with when nobody typed one. need = a human has to.
func (s *Session) otpCode(ctx context.Context, cfg *Config) (code string, need bool, err error) {
	if !cfg.OTP.Enabled {
		return "", false, nil
	}
	if cfg.OTP.Secret == "" {
		return "", true, nil
	}
	gen := func() (string, int, error) {
		var out bytes.Buffer
		if err := run(ctx, procSpec{name: s.gotp, args: []string{"--temp", "--secret", cfg.OTP.Secret, "--one-time"}, out: &out}); err != nil {
			return "", 0, fmt.Errorf("quick-gotp failed — check the OTP secret: %v", err)
		}
		// <code>:<seconds left>
		line := strings.TrimSpace(out.String())
		c, left, ok := strings.Cut(line, ":")
		n, convErr := strconv.Atoi(left)
		if !ok || convErr != nil || c == "" {
			return "", 0, fmt.Errorf("quick-gotp printed %q, expected <code>:<seconds>", line)
		}
		return c, n, nil
	}
	c, left, err := gen()
	if err != nil {
		return "", false, err
	}
	// a code about to expire is not worth sending
	if left < 3 {
		select {
		case <-time.After(time.Duration(left+1) * time.Second):
		case <-ctx.Done():
			return "", false, ctx.Err()
		}
		if c, _, err = gen(); err != nil {
			return "", false, err
		}
	}
	s.log.Printf("one-time code generated from the OTP secret (quick-gotp)")
	return c, false, nil
}

func (s *Session) newDriver(cfg *Config) Driver {
	switch cfg.Type {
	case "openvpn":
		return &ovpnDriver{s: s, cfg: cfg}
	case "wireguard":
		return &wgDriver{s: s, cfg: cfg}
	case "ipsec":
		return &ipsecDriver{s: s, cfg: cfg}
	default:
		return &ocDriver{s: s, cfg: cfg}
	}
}

func setDriverConfig(d Driver, cfg *Config) {
	switch d := d.(type) {
	case *ocDriver:
		d.cfg = cfg
	case *ovpnDriver:
		d.cfg = cfg
	case *wgDriver:
		d.cfg = cfg
	case *ipsecDriver:
		d.cfg = cfg
	}
}

// ifaceIP is the first IPv4 address on an interface, "" when it has none.
func ifaceIP(name string) string {
	ifc, err := net.InterfaceByName(name)
	if err != nil {
		return ""
	}
	addrs, _ := ifc.Addrs()
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok && n.IP.To4() != nil {
			return n.IP.String()
		}
	}
	return ""
}

func writeSecret(path, text string) error {
	return os.WriteFile(path, []byte(text), 0o600)
}
