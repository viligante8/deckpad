package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestNinjaCache(t *testing.T) {
	var hits, notModified atomic.Int32
	var refuse atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if refuse.Load() {
			w.Header().Set("Retry-After", "120")
			http.Error(w, "slow down", 429)
			return
		}
		w.Header().Set("Cache-Control", "public, max-age=300, stale-if-error=86400")
		w.Header().Set("ETag", `W/"v1"`)
		if r.Header.Get("If-None-Match") == `W/"v1"` {
			notModified.Add(1)
			w.WriteHeader(304)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"lines":[]}`))
	}))
	defer srv.Close()
	dir := t.TempDir()
	clock := time.Now()
	c := newNinjaCache(dir)
	c.base, c.now = srv.URL, func() time.Time { return clock }
	ctx := context.Background()
	u := srv.URL + "/poe1/api/economy/stash/current/currency/overview?league=L&type=Currency"

	// Ten at once: one request to poe.ninja.
	var wg sync.WaitGroup
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); c.get(ctx, u, "test") }()
	}
	wg.Wait()
	if hits.Load() != 1 {
		t.Fatalf("10 simultaneous gets: %d upstream requests", hits.Load())
	}
	// Within max-age: from the cache, even after a restart (on disk).
	c2 := newNinjaCache(dir)
	c2.base, c2.now = srv.URL, func() time.Time { return clock }
	if a, _ := c2.get(ctx, u, "test"); a.Status != 200 || string(a.Body) != `{"lines":[]}` || hits.Load() != 1 {
		t.Errorf("fresh copy after a restart: status %d, upstream %d", a.Status, hits.Load())
	}
	// Past max-age: revalidated with the ETag.
	clock = clock.Add(6 * time.Minute)
	if a, _ := c2.get(ctx, u, "test"); a.Status != 200 || notModified.Load() != 1 {
		t.Errorf("revalidation: status %d, 304s %d", a.Status, notModified.Load())
	}
	// poe.ninja says 429: the last answer, marked stale, and poe.ninja is left alone for its Retry-After.
	refuse.Store(true)
	clock = clock.Add(6 * time.Minute)
	a, _ := c2.get(ctx, u, "test")
	if a.Status != 200 || !a.Stale {
		t.Errorf("429 with a cached copy: status %d stale %v", a.Status, a.Stale)
	}
	before := hits.Load()
	clock = clock.Add(30 * time.Second) // inside its 120 s Retry-After
	if a, _ := c2.get(ctx, u, "test"); hits.Load() != before || !a.Stale {
		t.Error("asked poe.ninja again during its Retry-After")
	}
	// Nothing cached and refused: the 429 goes through, with how long to wait.
	if a, _ := c2.get(ctx, srv.URL+"/other", "test"); a.Status != 429 || a.Retry <= 0 {
		t.Errorf("uncached during a pause: %d retry %s", a.Status, a.Retry)
	}
}
