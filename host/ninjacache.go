package main

// poe.ninja, cached on the Mac. Everything that asks poe.ninja goes through here: the wealth worker
// (Exilence CE's price table: ~40 overviews per league), the packs' fetches (the Economy tab, Awakened
// PoE Trade's prices). poe.ninja publishes no rate limits but answers 429 when asked too much, and says
// how to cache it: "Cache-Control: public, max-age=300, stale-if-error=86400". So:
//
//   - an answer is reused for its max-age (on disk: hub restarts don't fetch it again)
//   - after that it's revalidated with its ETag (a 304 costs poe.ninja nothing)
//   - on a 429 or a server error the last answer is used, for up to stale-if-error, and poe.ninja is
//     left alone for its Retry-After (or a minute)
//   - one request at a time, at most a few a second; requests for the same URL share one fetch
//
//	GET /ninja/{path...}   poe.ninja's https://poe.ninja/{path}, cached (for the wealth worker)

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"sync"
	"time"
)

const (
	ninjaBase     = "https://poe.ninja"
	ninjaGap      = 250 * time.Millisecond // between two requests to poe.ninja
	ninjaMaxBody  = 32 << 20
	ninjaDefAge   = 300   // seconds, when poe.ninja doesn't say
	ninjaDefStale = 86400 // seconds
	ninjaBackOff  = 60 * time.Second
)

type ninjaMeta struct {
	URL    string    `json:"url"`
	At     time.Time `json:"at"`     // fetched or last revalidated
	MaxAge int       `json:"maxAge"` // seconds
	Stale  int       `json:"stale"`  // stale-if-error, seconds
	ETag   string    `json:"etag,omitempty"`
	Type   string    `json:"type,omitempty"`
	Status int       `json:"status"` // 200, or a 404 poe.ninja gave (an overview a league doesn't have)
}

type ninjaCache struct {
	dir    string
	base   string // poe.ninja (a test server in tests)
	client *http.Client

	mu      sync.Mutex
	flights map[string]*sync.Mutex
	gate    sync.Mutex // one upstream request at a time
	last    time.Time
	until   time.Time // poe.ninja asked us to wait (429) until then
	now     func() time.Time
}

func newNinjaCache(dir string) *ninjaCache {
	return &ninjaCache{dir: dir, base: ninjaBase, client: &http.Client{Timeout: 30 * time.Second}, flights: map[string]*sync.Mutex{}, now: time.Now}
}

var maxAgeRe = regexp.MustCompile(`max-age=(\d+)`)
var staleRe = regexp.MustCompile(`stale-if-error=(\d+)`)

func cacheSeconds(cc string, re *regexp.Regexp, def int) int {
	if m := re.FindStringSubmatch(cc); m != nil {
		if n, err := strconv.Atoi(m[1]); err == nil {
			return n
		}
	}
	return def
}

func (c *ninjaCache) paths(u string) (meta, body string) {
	sum := sha1.Sum([]byte(u))
	k := hex.EncodeToString(sum[:])
	return filepath.Join(c.dir, k+".json"), filepath.Join(c.dir, k+".body")
}

func (c *ninjaCache) load(u string) (*ninjaMeta, []byte) {
	mp, bp := c.paths(u)
	raw, err := os.ReadFile(mp)
	if err != nil {
		return nil, nil
	}
	var m ninjaMeta
	if json.Unmarshal(raw, &m) != nil || m.URL != u {
		return nil, nil
	}
	body, err := os.ReadFile(bp)
	if err != nil {
		return nil, nil
	}
	return &m, body
}

func (c *ninjaCache) save(m *ninjaMeta, body []byte) {
	os.MkdirAll(c.dir, 0o755)
	mp, bp := c.paths(m.URL)
	if body != nil {
		if os.WriteFile(bp+".tmp", body, 0o644) == nil {
			os.Rename(bp+".tmp", bp)
		}
	}
	raw, _ := json.Marshal(m)
	if os.WriteFile(mp+".tmp", raw, 0o644) == nil {
		os.Rename(mp+".tmp", mp)
	}
}

// ninjaAnswer: what to hand back. Stale: an older copy, because poe.ninja refused or failed.
type ninjaAnswer struct {
	Body   []byte
	Type   string
	Status int
	Stale  bool
	Retry  time.Duration // with a 429 and nothing cached: how long poe.ninja asked us to wait
}

// get answers u (a https://poe.ninja/… URL) from the cache or from poe.ninja.
func (c *ninjaCache) get(ctx context.Context, u, agent string) (ninjaAnswer, error) {
	c.mu.Lock()
	f := c.flights[u]
	if f == nil {
		f = &sync.Mutex{}
		c.flights[u] = f
	}
	c.mu.Unlock()
	f.Lock() // the same URL asked twice at once: the second gets the first's answer from the cache
	defer f.Unlock()

	m, body := c.load(u)
	now := c.now()
	if m != nil && now.Sub(m.At) < time.Duration(m.MaxAge)*time.Second {
		return ninjaAnswer{Body: body, Type: m.Type, Status: m.Status}, nil
	}
	stale := func(why string) (ninjaAnswer, bool) {
		if m != nil && now.Sub(m.At) < time.Duration(m.MaxAge+m.Stale)*time.Second {
			return ninjaAnswer{Body: body, Type: m.Type, Status: m.Status, Stale: true}, true
		}
		return ninjaAnswer{}, false
	}

	c.gate.Lock()
	defer c.gate.Unlock()
	if wait := c.until.Sub(c.now()); wait > 0 { // poe.ninja asked for a pause
		if a, ok := stale("backing off"); ok {
			return a, nil
		}
		return ninjaAnswer{Status: 429, Retry: wait}, nil
	}
	if gap := ninjaGap - c.now().Sub(c.last); gap > 0 {
		select {
		case <-time.After(gap):
		case <-ctx.Done():
			return ninjaAnswer{}, ctx.Err()
		}
	}
	c.last = c.now()
	req, err := http.NewRequestWithContext(ctx, "GET", u, nil)
	if err != nil {
		return ninjaAnswer{}, err
	}
	req.Header.Set("User-Agent", agent)
	req.Header.Set("Accept", "application/json")
	if m != nil && m.ETag != "" {
		req.Header.Set("If-None-Match", m.ETag)
	}
	resp, err := c.client.Do(req)
	if err != nil {
		if a, ok := stale("unreachable"); ok {
			return a, nil
		}
		return ninjaAnswer{}, err
	}
	defer resp.Body.Close()
	cc := resp.Header.Get("Cache-Control")
	switch {
	case resp.StatusCode == http.StatusNotModified && m != nil:
		m.At, m.MaxAge = c.now(), cacheSeconds(cc, maxAgeRe, m.MaxAge)
		c.save(m, nil)
		return ninjaAnswer{Body: body, Type: m.Type, Status: m.Status}, nil
	case resp.StatusCode == 200 || resp.StatusCode == 404:
		b, err := io.ReadAll(io.LimitReader(resp.Body, ninjaMaxBody))
		if err != nil {
			return ninjaAnswer{}, err
		}
		nm := &ninjaMeta{URL: u, At: c.now(), MaxAge: max(cacheSeconds(cc, maxAgeRe, ninjaDefAge), 60), Stale: cacheSeconds(cc, staleRe, ninjaDefStale),
			ETag: resp.Header.Get("ETag"), Type: resp.Header.Get("Content-Type"), Status: resp.StatusCode}
		c.save(nm, b)
		return ninjaAnswer{Body: b, Type: nm.Type, Status: nm.Status}, nil
	default: // 429, 5xx…: leave poe.ninja alone for a while, use what we have
		if resp.StatusCode == 429 {
			secs, _ := strconv.Atoi(resp.Header.Get("Retry-After"))
			c.until = c.now().Add(max(time.Duration(secs)*time.Second, ninjaBackOff))
			log.Printf("ninja: 429 on %s: pausing poe.ninja until %s", u, c.until.Format("15:04:05"))
		}
		if a, ok := stale(resp.Status); ok {
			return a, nil
		}
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
		return ninjaAnswer{Body: b, Type: resp.Header.Get("Content-Type"), Status: resp.StatusCode, Retry: c.until.Sub(c.now())}, nil
	}
}

func (a ninjaAnswer) write(w http.ResponseWriter) {
	if a.Type != "" {
		w.Header().Set("Content-Type", a.Type)
	}
	if a.Stale {
		w.Header().Set("X-DeckPad-Stale", "1") // poe.ninja refused or failed: this is the last answer it gave
	}
	if a.Retry > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(int(a.Retry.Seconds())+1))
	}
	w.Header().Set("Cache-Control", "no-store")
	status := a.Status
	if status == 0 {
		status = 502
	}
	w.WriteHeader(status)
	w.Write(a.Body)
}

func (h *Hub) ninja() *ninjaCache {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.ninjaCache == nil {
		h.ninjaCache = newNinjaCache(filepath.Join(h.opt.DataDir, "_ninja"))
	}
	return h.ninjaCache
}

// ninjaRoute: GET /ninja/{path...} for the wealth worker (its poe.ninja base URL is this hub).
func (h *Hub) ninjaRoute(w http.ResponseWriter, r *http.Request) {
	c := h.ninja()
	u := c.base + "/" + r.PathValue("path")
	if r.URL.RawQuery != "" {
		u += "?" + r.URL.RawQuery
	}
	a, err := c.get(r.Context(), u, fmt.Sprintf("DeckPad/%s (stash tracker; Exilence CE pricing)", Version))
	if err != nil {
		writeJSON(w, 502, map[string]string{"error": err.Error()})
		return
	}
	a.write(w)
}

// isNinja: a pack's fetch that the cache answers.
func isNinja(u *url.URL, method string) bool {
	return method == "GET" && (u.Hostname() == "poe.ninja" || u.Hostname() == "www.poe.ninja")
}
