package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// API is what MulVCM talks to. Every route needs "Authorization: Bearer <agent.token>".
//
//	GET  /status                   current Status
//	GET  /events?after=<seq>       blocks (up to 25s) until the status changes past seq
//	POST /up      {config?}        connect; returns when it is up or has stopped trying
//	POST /otp     {code, config?}  a one-time code typed by a human: reconnect with it
//	POST /down                     disconnect
//	GET  /logs?from=<off>&follow=1 the agent's log from an offset (-1 = the end); with
//	                               follow it stays open. X-Log-Start = where it began.
//	POST /nginx/reload             nginx -t, then reload
type API struct {
	s     *Session
	log   *LogBuf
	token func() string
}

type upBody struct {
	Code   string          `json:"code"`
	Config json.RawMessage `json:"config"`
}

func (a *API) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /status", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, a.s.Status())
	})
	mux.HandleFunc("GET /events", func(w http.ResponseWriter, r *http.Request) {
		after, _ := strconv.Atoi(r.URL.Query().Get("after"))
		ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
		defer cancel()
		writeJSON(w, 200, a.s.Wait(ctx, after))
	})
	mux.HandleFunc("POST /up", func(w http.ResponseWriter, r *http.Request) {
		a.connect(w, r, false)
	})
	mux.HandleFunc("POST /otp", func(w http.ResponseWriter, r *http.Request) {
		a.connect(w, r, true)
	})
	mux.HandleFunc("POST /down", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, a.s.Down())
	})
	mux.HandleFunc("GET /logs", a.logs)
	mux.HandleFunc("POST /nginx/reload", func(w http.ResponseWriter, r *http.Request) {
		if err := reloadNginx(r.Context(), a.s.paths, a.log); err != nil {
			writeJSON(w, 400, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, 200, map[string]bool{"ok": true})
	})
	return a.auth(mux)
}

func (a *API) auth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		want := a.token()
		got := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		if want == "" || subtle.ConstantTimeCompare([]byte(got), []byte(want)) != 1 {
			writeJSON(w, 401, map[string]string{"error": "missing or wrong agent token"})
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (a *API) connect(w http.ResponseWriter, r *http.Request, otp bool) {
	var b upBody
	raw, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if len(strings.TrimSpace(string(raw))) > 0 {
		if err := json.Unmarshal(raw, &b); err != nil {
			writeJSON(w, 400, map[string]string{"error": "bad body: " + err.Error()})
			return
		}
	}
	cfg, err := a.s.config(b.Config)
	if err != nil {
		writeJSON(w, 400, map[string]string{"error": err.Error()})
		return
	}
	code := strings.TrimSpace(b.Code)
	if otp && code == "" {
		writeJSON(w, 400, map[string]string{"error": "code required"})
		return
	}
	var st Status
	if otp {
		st, err = a.s.OTP(cfg, code)
	} else {
		st, err = a.s.Up(cfg, "")
	}
	if errors.Is(err, errBusy) {
		writeJSON(w, 409, map[string]any{"error": err.Error(), "status": st})
		return
	}
	writeJSON(w, 200, st)
}

func (a *API) logs(w http.ResponseWriter, r *http.Request) {
	from, err := strconv.ParseInt(r.URL.Query().Get("from"), 10, 64)
	if err != nil {
		from = 0
	}
	follow := r.URL.Query().Get("follow") == "1"
	data, start, next, wait := a.log.From(from)
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("X-Log-Start", strconv.FormatInt(start, 10))
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(data)
	if !follow {
		return
	}
	fl, _ := w.(http.Flusher)
	if fl != nil {
		fl.Flush()
	}
	for {
		select {
		case <-r.Context().Done():
			return
		case <-wait:
		case <-time.After(15 * time.Second):
			// nothing new; loop so a dead client is noticed by the write below
		}
		data, _, next2, wait2 := a.log.From(next)
		if len(data) > 0 {
			if _, err := w.Write(data); err != nil {
				return
			}
			if fl != nil {
				fl.Flush()
			}
		}
		next, wait = next2, wait2
	}
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
