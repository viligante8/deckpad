package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// A fake pathofexile.com: policy "char", 4 per 60 s per IP; answers 429 (Retry-After 100) when told to.
func fakePoE(t *testing.T, sent *atomic.Int32, limited *atomic.Bool) *httptest.Server {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sent.Add(1)
		w.Header().Set("X-Rate-Limit-Policy", "char")
		w.Header().Set("X-Rate-Limit-Rules", "Ip")
		w.Header().Set("X-Rate-Limit-Ip", "4:60:300")
		w.Header().Set("X-Rate-Limit-Ip-State", "0:60:0")
		if limited.Load() {
			w.Header().Set("Retry-After", "100")
			w.WriteHeader(429)
			return
		}
		w.Write([]byte(`{}`))
	}))
	t.Cleanup(srv.Close)
	poeHost = func(string) bool { return true }
	poeAllowHTTP = true
	t.Cleanup(func() { poeHost = isPoEHost; poeAllowHTTP = false })
	return srv
}

func get(t *testing.T, h *Hub, u string, background bool) error {
	req, _ := http.NewRequest("GET", u, nil)
	resp, err := h.poeDo(context.Background(), req, background, 0)
	if err == nil {
		resp.Body.Close()
	}
	return err
}

func TestGateLockoutSendsNothingAndSurvivesRestart(t *testing.T) {
	var sent atomic.Int32
	var limited atomic.Bool
	srv := fakePoE(t, &sent, &limited)
	dir := t.TempDir()
	h := &Hub{opt: HubOptions{DataDir: filepath.Join(dir, "data")}}
	if err := get(t, h, srv.URL+"/character-window/get-items", false); err != nil {
		t.Fatal(err)
	}
	limited.Store(true)
	get(t, h, srv.URL+"/character-window/get-items", false) // the 429
	limited.Store(false)
	before := sent.Load()
	var wait errRateWait
	if err := get(t, h, srv.URL+"/character-window/get-items", false); !errors.As(err, &wait) || wait.wait < 90*time.Second {
		t.Fatalf("during the lockout: %v, want a wait of ~100 s", err)
	}
	// A restarted hub (a new limiter from the same file) still knows.
	h2 := &Hub{opt: HubOptions{DataDir: filepath.Join(dir, "data")}}
	if err := get(t, h2, srv.URL+"/character-window/get-items", false); !errors.As(err, &wait) {
		t.Fatalf("after a restart: %v, want the lockout", err)
	}
	if sent.Load() != before {
		t.Errorf("%d requests went out during the lockout", sent.Load()-before)
	}
}

func TestGateBackgroundGetsHalf(t *testing.T) {
	var sent atomic.Int32
	var limited atomic.Bool
	srv := fakePoE(t, &sent, &limited)
	h := &Hub{opt: HubOptions{DataDir: filepath.Join(t.TempDir(), "data")}}
	u := srv.URL + "/character-window/get-items"
	get(t, h, u, true) // learns the rules: 4 per 60 s
	if err := get(t, h, u, true); err != nil {
		t.Fatalf("second background request: %v", err)
	}
	if err := get(t, h, u, true); err == nil {
		t.Fatal("a third background request in the window went out (half of 4 is 2)")
	}
	for i := 0; i < 2; i++ {
		if err := get(t, h, u, false); err != nil {
			t.Fatalf("a tap's request %d: %v", i, err)
		}
	}
	if err := get(t, h, u, false); err == nil {
		t.Fatal("a fifth request in the window went out")
	}
	if sent.Load() != 4 {
		t.Errorf("sent %d, want 4", sent.Load())
	}
}

func TestGateInternalNeedsTheToken(t *testing.T) {
	h := &Hub{opt: HubOptions{DataDir: filepath.Join(t.TempDir(), "data")}}
	r := httptest.NewRequest("GET", "/internal/poe?url="+url.QueryEscape("https://www.pathofexile.com/x"), nil)
	r.RemoteAddr = "127.0.0.1:5000"
	w := httptest.NewRecorder()
	h.poeInternal(w, r)
	if w.Code != 403 {
		t.Errorf("without the token: %d, want 403", w.Code)
	}
	r = httptest.NewRequest("GET", "/internal/poe?token="+gateToken+"&url="+url.QueryEscape("https://www.pathofexile.com/x"), nil)
	r.RemoteAddr = "192.168.77.1:5000"
	w = httptest.NewRecorder()
	h.poeInternal(w, r)
	if w.Code != 403 {
		t.Errorf("from the Deck: %d, want 403", w.Code)
	}
}

func TestPoEHosts(t *testing.T) {
	for host, want := range map[string]bool{"www.pathofexile.com": true, "api.pathofexile.com": true, "pathofexile.com": true,
		"evilpathofexile.com": false, "poe.ninja": false, "pathofexile.com.evil.io": false} {
		if isPoEHost(host) != want {
			t.Errorf("%s: %v", host, !want)
		}
	}
}
