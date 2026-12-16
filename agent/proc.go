package main

import (
	"context"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"
)

// proc is one long-running child (openconnect, openvpn, microsocks, nginx).
type proc struct {
	cmd  *exec.Cmd
	done chan struct{}
	err  error
}

type procSpec struct {
	name  string
	args  []string
	stdin string
	env   []string
	dir   string
	out   io.Writer
	// run as this uid/gid instead of root (0 = root)
	uid uint32
}

func startProc(s procSpec) (*proc, error) {
	cmd := exec.Command(s.name, s.args...)
	cmd.Dir = s.dir
	if len(s.env) > 0 {
		cmd.Env = append(os.Environ(), s.env...)
	}
	cmd.Stdout = s.out
	cmd.Stderr = s.out
	if s.stdin != "" {
		cmd.Stdin = strings.NewReader(s.stdin)
	}
	// its own process group, so stopping it takes whatever it spawned too
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if s.uid != 0 {
		cmd.SysProcAttr.Credential = &syscall.Credential{Uid: s.uid, Gid: s.uid}
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	p := &proc{cmd: cmd, done: make(chan struct{})}
	go func() {
		p.err = cmd.Wait()
		close(p.done)
	}()
	return p, nil
}

func (p *proc) alive() bool {
	if p == nil {
		return false
	}
	select {
	case <-p.done:
		return false
	default:
		return true
	}
}

// stop sends sig to the group, then SIGKILL after grace.
func (p *proc) stop(sig syscall.Signal, grace time.Duration) {
	if !p.alive() {
		return
	}
	_ = syscall.Kill(-p.cmd.Process.Pid, sig)
	select {
	case <-p.done:
	case <-time.After(grace):
		_ = syscall.Kill(-p.cmd.Process.Pid, syscall.SIGKILL)
		<-p.done
	}
}

// run runs a short command to completion; output goes to out, and ctx cancels it.
func run(ctx context.Context, s procSpec) error {
	cmd := commandContext(ctx, s)
	cmd.Stdout = s.out
	cmd.Stderr = s.out
	return cmd.Run()
}

func commandContext(ctx context.Context, s procSpec) *exec.Cmd {
	cmd := exec.CommandContext(ctx, s.name, s.args...)
	cmd.Dir = s.dir
	if len(s.env) > 0 {
		cmd.Env = append(os.Environ(), s.env...)
	}
	if s.stdin != "" {
		cmd.Stdin = strings.NewReader(s.stdin)
	}
	cmd.WaitDelay = 5 * time.Second
	return cmd
}

// supervisor keeps a child running, restarting it with backoff when it exits.
type supervisor struct {
	name string
	spec func() (procSpec, bool) // false = do not start (e.g. bad config)
	log  *LogBuf

	mu      sync.Mutex
	p       *proc
	stopped bool
	kick    chan struct{}
}

func newSupervisor(name string, log *LogBuf, spec func() (procSpec, bool)) *supervisor {
	return &supervisor{name: name, spec: spec, log: log, kick: make(chan struct{}, 1)}
}

func (s *supervisor) running() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.p.alive()
}

func (s *supervisor) loop(ctx context.Context) {
	backoff := time.Second
	for {
		spec, ok := s.spec()
		if ok {
			p, err := startProc(spec)
			if err != nil {
				s.log.Printf("%s: start failed: %v", s.name, err)
			} else {
				began := time.Now()
				s.mu.Lock()
				s.p = p
				s.mu.Unlock()
				select {
				case <-p.done:
				case <-ctx.Done():
					p.stop(syscall.SIGTERM, 5*time.Second)
					return
				}
				if time.Since(began) > time.Minute {
					backoff = time.Second
				}
				s.log.Printf("%s exited (%v), restarting in %s", s.name, p.err, backoff)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-s.kick:
			backoff = time.Second
		case <-time.After(backoff):
		}
		if backoff < 30*time.Second {
			backoff *= 2
		}
	}
}
