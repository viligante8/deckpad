package main

// The gate: every request DeckPad's programs make to Path of Exile's sites (*.pathofexile.com) goes
// through here, whoever makes it: the PoB workers' character imports and gear refreshes (their curl calls
// /internal/poe), the packs' fetches (Awakened PoE Trade's trade searches), the GGG API (ggg.go). One
// limiter (ggglimit.go) paces them all by GGG's own rules, learned from the answers' headers and kept on
// disk, so a restarted hub or a reloaded page can't send what a lockout forbids: during one the gate
// answers 429 itself, with the time left, and nothing goes out.
//
// Background requests (refreshes nobody tapped for) get at most half of each window, so they never use
// up what a tap needs; a tap gets the rest. The browser views (the Web tab, the trade site, the lab and
// trade agents) aren't here: they're a browser's own traffic, tunnelled through the proxy unread.
//
// 2026-11-28: before this, the PoB worker replayed its last character import on every start, and each
// page reload re-imported a character older than 30 minutes, the 429 included: hub restarts and test
// reloads during a lockout stretched pathofexile.com's restriction to most of an hour.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const backgroundShare = 0.5

// poeHost, poeAllowHTTP: which hosts the gate accepts, and plain http (tests point both at a local server).
var (
	poeHost      = isPoEHost
	poeAllowHTTP = false
)

// isPoEHost: a host whose requests go through the gate.
func isPoEHost(host string) bool {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	return host == "pathofexile.com" || strings.HasSuffix(host, ".pathofexile.com")
}

// poeGroup: which requests share a policy before GGG says (see endpointGroup), per host.
func poeGroup(u *url.URL) string {
	host := strings.TrimPrefix(strings.ToLower(u.Hostname()), "www.")
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	key := parts[0]
	switch {
	case key == "character-window" && len(parts) > 1: // get-characters, get-items, get-passive-skills
		key += "/" + parts[1]
	case key == "api" && len(parts) > 2 && (parts[1] == "trade" || parts[1] == "trade2"): // search, fetch, exchange, data
		key += "/" + parts[1] + "/" + parts[2]
	case key == "api" && len(parts) > 1: // leagues, profile…
		key += "/" + parts[1]
	}
	return host + ":" + key
}

// poeLimits: the one limiter for Path of Exile's sites, the GGG API included.
func (h *Hub) poeLimits() *gggLimiter {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.poeLimitsLocked()
}

func (h *Hub) poeLimitsLocked() *gggLimiter {
	if h.poeLim == nil {
		dir := h.opt.DataDir
		if dir == "" {
			home, _ := os.UserHomeDir()
			dir = filepath.Join(home, ".deckpad")
		} else {
			dir = filepath.Dir(dir) // DataDir is ~/.deckpad/data
		}
		file := filepath.Join(dir, "poe-ratelimit.json")
		// The GGG API's state from before there was one limiter (ggg-ratelimit.json) carries over.
		if _, err := os.Stat(file); os.IsNotExist(err) {
			if old, err := os.ReadFile(filepath.Join(dir, "ggg-ratelimit.json")); err == nil {
				os.WriteFile(file, old, 0o600)
			}
		}
		h.poeLim = newGGGLimiter(file)
	}
	return h.poeLim
}

// poeDo sends one request through the gate. background: half of each window at most. maxWait: how long
// the caller can wait for a slot (an errRateWait past it, sent nowhere).
func (h *Hub) poeDo(ctx context.Context, req *http.Request, background bool, maxWait time.Duration) (*http.Response, error) {
	if !poeHost(req.URL.Hostname()) {
		return nil, fmt.Errorf("%s isn't a Path of Exile host", req.URL.Hostname())
	}
	l := h.poeLimits()
	group := poeGroup(req.URL)
	policy := l.policyFor(group)
	share := 1.0
	if background {
		share = backgroundShare
	}
	if err := l.acquireShare(ctx, policy, share, maxWait, nil); err != nil {
		return nil, err
	}
	client := *fetchClient
	client.CheckRedirect = func(next *http.Request, via []*http.Request) error {
		if len(via) > 5 || !poeHost(next.URL.Hostname()) {
			return http.ErrUseLastResponse // a redirect elsewhere isn't followed (and isn't counted)
		}
		return nil
	}
	resp, err := client.Do(req.WithContext(ctx))
	if err != nil {
		return nil, err
	}
	l.update(group, policy, resp.Header)
	if resp.StatusCode == 429 {
		p := resp.Header.Get("X-Rate-Limit-Policy")
		if p == "" {
			p = policy
		}
		secs, _ := strconv.Atoi(resp.Header.Get("Retry-After"))
		wait := l.retryAfter(p, secs, 1)
		log.Printf("poe: 429 from %s (%s): nothing more until %s", req.URL.Host+req.URL.Path, p, time.Now().Add(wait).Format("15:04:05"))
	}
	return resp, nil
}

// writeRateWait answers for the gate when it sent nothing: 429 with the wait, as GGG would.
func writeRateWait(w http.ResponseWriter, err error) bool {
	var wait errRateWait
	if !errors.As(err, &wait) {
		return false
	}
	secs := int(wait.wait.Seconds()) + 1
	w.Header().Set("Retry-After", strconv.Itoa(secs))
	w.Header().Set("X-DeckPad-Gate", "1")
	writeJSON(w, 429, map[string]any{"error": err.Error(), "retryAfter": secs})
	return true
}

// ---- the PoB workers' door -----------------------------------------------------------------------------

// gateToken: what the workers' requests to /internal/poe carry (given them in DECKPAD_POE_GATE).
var gateToken = func() string {
	b := make([]byte, 16)
	rand.Read(b)
	return hex.EncodeToString(b)
}()

func gateURL() string {
	return fmt.Sprintf("http://127.0.0.1:%d/internal/poe?token=%s", HTTPPort, gateToken)
}

// poeInternal: GET/POST /internal/poe?token=…&url=…&background=1, from this Mac only. The worker's own
// headers and body go along (PoB's import sends the profile's cookie for private characters); the answer
// comes back as is, headers included, so PoB reads it as if it had asked pathofexile.com itself.
func (h *Hub) poeInternal(w http.ResponseWriter, r *http.Request) {
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	if ip := net.ParseIP(host); ip == nil || !ip.IsLoopback() || r.URL.Query().Get("token") != gateToken {
		http.Error(w, "forbidden", 403)
		return
	}
	u, err := url.Parse(r.URL.Query().Get("url"))
	if err != nil || (u.Scheme != "https" && !(poeAllowHTTP && u.Scheme == "http")) || !poeHost(u.Hostname()) {
		http.Error(w, "url must be https on pathofexile.com", 400)
		return
	}
	out, err := http.NewRequest(r.Method, u.String(), io.LimitReader(r.Body, 1<<20))
	if err != nil {
		http.Error(w, err.Error(), 400)
		return
	}
	for k, vs := range r.Header {
		switch strings.ToLower(k) {
		case "user-agent", "accept", "content-type", "cookie", "x-requested-with", "referer":
			for _, v := range vs {
				out.Header.Add(k, v)
			}
		}
	}
	background := r.URL.Query().Get("background") == "1"
	maxWait := 20 * time.Second
	if background {
		maxWait = 0
	}
	resp, err := h.poeDo(r.Context(), out, background, maxWait)
	if err != nil {
		if !writeRateWait(w, err) {
			http.Error(w, err.Error(), 502)
		}
		return
	}
	defer resp.Body.Close()
	for k, vs := range resp.Header {
		for _, v := range vs {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(resp.StatusCode)
	io.Copy(w, io.LimitReader(resp.Body, maxFetchBody))
}
