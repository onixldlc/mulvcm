package main

import (
	"bytes"
	"fmt"
	"io"
	"sync"
	"time"
)

// LogBuf keeps the last max bytes of everything the agent and its children print,
// addressed by absolute offset so a follower can resume where it stopped. Every write
// is also copied to out (the container's stdout, i.e. `docker logs`).
type LogBuf struct {
	mu     sync.Mutex
	buf    []byte
	base   int64 // offset of buf[0]
	max    int
	out    io.Writer
	notify chan struct{}
}

func NewLogBuf(max int, out io.Writer) *LogBuf {
	return &LogBuf{max: max, out: out, notify: make(chan struct{})}
}

func (l *LogBuf) Write(p []byte) (int, error) {
	l.mu.Lock()
	l.buf = append(l.buf, p...)
	if over := len(l.buf) - l.max; over > 0 {
		l.buf = append([]byte(nil), l.buf[over:]...)
		l.base += int64(over)
	}
	close(l.notify)
	l.notify = make(chan struct{})
	l.mu.Unlock()
	if l.out != nil {
		_, _ = l.out.Write(p)
	}
	return len(p), nil
}

// Printf writes one "agent HH:MM:SS: ..." line.
func (l *LogBuf) Printf(format string, a ...any) {
	msg := fmt.Sprintf(format, a...)
	_, _ = l.Write([]byte(fmt.Sprintf("agent %s: %s\n", time.Now().Format("15:04:05"), msg)))
}

// From returns what was written at or after off (clamped to what is still kept), the
// offset that data starts at, the offset after it, and a channel closed on the next write.
// off < 0 means "from the end".
func (l *LogBuf) From(off int64) (data []byte, start, next int64, wait <-chan struct{}) {
	l.mu.Lock()
	defer l.mu.Unlock()
	end := l.base + int64(len(l.buf))
	if off < 0 || off > end {
		off = end
	}
	if off < l.base {
		off = l.base
	}
	data = append([]byte(nil), l.buf[off-l.base:]...)
	return data, off, end, l.notify
}

// lineWriter calls fn for every complete line written to it.
type lineWriter struct {
	mu   sync.Mutex
	part []byte
	fn   func(string)
}

func (w *lineWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.part = append(w.part, p...)
	for {
		i := bytes.IndexByte(w.part, '\n')
		if i < 0 {
			break
		}
		line := string(bytes.TrimRight(w.part[:i], "\r"))
		w.part = w.part[i+1:]
		w.fn(line)
	}
	return len(p), nil
}

// tail keeps the last n lines written to it, for "why did it fail" messages.
type tail struct {
	mu    sync.Mutex
	lines []string
	n     int
}

func newTail(n int) *tail { return &tail{n: n} }

func (t *tail) add(line string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if line = string(bytes.TrimSpace([]byte(line))); line == "" {
		return
	}
	t.lines = append(t.lines, line)
	if len(t.lines) > t.n {
		t.lines = t.lines[len(t.lines)-t.n:]
	}
}

func (t *tail) last() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(t.lines) == 0 {
		return ""
	}
	return t.lines[len(t.lines)-1]
}

func (t *tail) all() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return string(bytes.Join(toBytes(t.lines), []byte("\n")))
}

func toBytes(ss []string) [][]byte {
	out := make([][]byte, len(ss))
	for i, s := range ss {
		out[i] = []byte(s)
	}
	return out
}
