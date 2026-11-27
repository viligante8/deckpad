package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestGGGSignInAndAPI(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "ggg.json"), []byte(`{"client_id":"myapp","client_secret":"s3cret","redirect_uri":"https://example.org/poe/oauth","contact":"me@example.org"}`), 0o600)

	var challenge string
	gggSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth/token":
			r.ParseForm()
			sum := sha256.Sum256([]byte(r.PostForm.Get("code_verifier")))
			if r.PostForm.Get("client_secret") != "s3cret" || r.PostForm.Get("code") != "C0DE" ||
				base64.RawURLEncoding.EncodeToString(sum[:]) != challenge || !strings.HasPrefix(r.UserAgent(), "OAuth myapp/") {
				http.Error(w, `{"error":"invalid_grant"}`, 400)
				return
			}
			io.WriteString(w, `{"access_token":"T0K","expires_in":2419200,"scope":"account:profile account:stashes","username":"Someone#1234"}`)
		case "/stash/Standard":
			if r.Header.Get("Authorization") != "Bearer T0K" {
				http.Error(w, `{"error":{"code":8}}`, 401)
				return
			}
			w.Header().Set("X-Rate-Limit-Policy", "stash-list")
			w.Header().Set("X-Rate-Limit-Rules", "Account")
			w.Header().Set("X-Rate-Limit-Account", "3:60:60")
			io.WriteString(w, `{"stashes":[]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer gggSrv.Close()

	h := &Hub{packs: map[string]*Pack{
		"p":    {Manifest: Manifest{ID: "p", Services: []string{"ggg"}}},
		"nope": {Manifest: Manifest{ID: "nope"}},
	}}
	g := newGGG(dir)
	g.authURL, g.tokenURL, g.apiURL = gggSrv.URL+"/oauth/authorize", gggSrv.URL+"/oauth/token", gggSrv.URL
	h.ggg = g
	srv := httptest.NewServer(h.routes())
	defer srv.Close()
	noRedirect := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

	// Sign in: the hub sends the browser to GGG with a PKCE challenge and our state.
	resp, err := noRedirect.Get(srv.URL + "/ggg/signin")
	if err != nil {
		t.Fatal(err)
	}
	loc, _ := url.Parse(resp.Header.Get("Location"))
	q := loc.Query()
	challenge = q.Get("code_challenge")
	if resp.StatusCode != 302 || q.Get("client_id") != "myapp" || q.Get("redirect_uri") != "https://example.org/poe/oauth" ||
		q.Get("code_challenge_method") != "S256" || !strings.HasPrefix(q.Get("state"), gggStatePfx) || q.Get("client_secret") != "" {
		t.Fatalf("authorize redirect: %d %s", resp.StatusCode, loc)
	}
	// A made-up state is refused; the real one trades the code for a token.
	if r, _ := http.Get(srv.URL + "/ggg/callback?code=C0DE&state=" + gggStatePfx + "forged"); r.StatusCode != 400 {
		t.Errorf("forged state: %d", r.StatusCode)
	}
	r, _ := http.Get(srv.URL + "/ggg/callback?code=C0DE&state=" + url.QueryEscape(q.Get("state")))
	page, _ := io.ReadAll(r.Body)
	if r.StatusCode != 200 || !strings.Contains(string(page), "Someone#1234") {
		t.Fatalf("callback: %d %s", r.StatusCode, page)
	}
	if fi, err := os.Stat(filepath.Join(dir, "ggg-token.json")); err != nil || fi.Mode().Perm() != 0o600 {
		t.Errorf("token file: %v %v", fi, err)
	}
	if r, _ := http.Get(srv.URL + "/ggg/callback?code=C0DE&state=" + url.QueryEscape(q.Get("state"))); r.StatusCode != 400 {
		t.Error("a state works once")
	}

	// The API, for a pack that declared the service, on the allowed paths only.
	var st map[string]any
	r, _ = http.Get(srv.URL + "/api/packs/p/ggg/status")
	json.NewDecoder(r.Body).Decode(&st)
	if st["signedIn"] != true || st["account"] != "Someone#1234" {
		t.Errorf("status: %v", st)
	}
	if r, _ := http.Get(srv.URL + "/api/packs/p/ggg/api/stash/Standard"); r.StatusCode != 200 {
		t.Errorf("stash list: %d", r.StatusCode)
	}
	for _, path := range []string{"/api/packs/nope/ggg/api/stash/Standard", "/api/packs/p/ggg/api/item-filter", "/api/packs/p/ggg/api/stash/../item-filter"} {
		if r, _ := http.Get(srv.URL + path); r.StatusCode != 403 && r.StatusCode != 404 {
			t.Errorf("%s: %d, want refused", path, r.StatusCode)
		}
	}
}

// The rate limiter, ported with CraftOfExileAPI's TradeRateLimiter tests.

func gggHeaders(kv ...string) http.Header {
	h := http.Header{}
	for i := 0; i+1 < len(kv); i += 2 {
		h.Set(kv[i], kv[i+1])
	}
	return h
}

func TestParseRateRules(t *testing.T) {
	r := parseRateRules("5:10:60,15:60:300,30:300:1800")
	if len(r) != 3 || r[2] != (rateRule{30, 300, 1800}) {
		t.Errorf("%v", r)
	}
	for _, bad := range []string{"", "garbage", "1:2", "a:b:c", "5:0:60"} {
		if len(parseRateRules(bad)) != 0 {
			t.Errorf("%q parsed", bad)
		}
	}
}

func TestLimiterBlocksWhenAWindowIsFull(t *testing.T) {
	l := newGGGLimiter("")
	l.rules["p"] = []rateRule{{1, 1, 0}}
	ctx := context.Background()
	l.acquire(ctx, "p", time.Minute, nil)
	start := time.Now()
	l.acquire(ctx, "p", time.Minute, nil)
	if d := time.Since(start); d < 800*time.Millisecond {
		t.Errorf("waited only %s for a 1 s window", d)
	}
	// Over the caller's limit: an error, not a wait.
	if err := l.acquire(ctx, "p", 10*time.Millisecond, nil); err == nil {
		t.Error("a wait over maxWait must fail")
	}
}

func TestLimiterMergesFamiliesAndLearnsThePolicy(t *testing.T) {
	l := newGGGLimiter("")
	ctx := context.Background()
	asked := l.policyFor("stash-tab")
	l.acquire(ctx, asked, time.Minute, nil)
	l.update("stash-tab", asked, gggHeaders("X-Rate-Limit-Policy", "stash-request-limit", "X-Rate-Limit-Rules", "Account,Ip",
		"X-Rate-Limit-Account", "2:60:60", "X-Rate-Limit-Account-State", "1:60:0", "X-Rate-Limit-Ip", "30:60:60", "X-Rate-Limit-Ip-State", "1:60:0"))
	if p := l.policyFor("stash-tab"); p != "stash-request-limit" {
		t.Fatalf("learned %q", p)
	}
	if len(l.rules["stash-request-limit"]) != 2 {
		t.Errorf("families merged: %v", l.rules)
	}
	// The tight Account rule (2 per 60 s) holds with the provisional slot moved over: one more fits, not two.
	if err := l.acquire(ctx, "stash-request-limit", 0, nil); err != nil {
		t.Errorf("second request: %v", err)
	}
	if err := l.acquire(ctx, "stash-request-limit", 50*time.Millisecond, nil); err == nil {
		t.Error("the Account rule must block a third")
	}
}

func TestLimiterAdoptsGGGsCount(t *testing.T) {
	// GGG says the window is full (the website spent it): an empty local ledger mustn't matter.
	l := newGGGLimiter("")
	l.update("g", "group:g", gggHeaders("X-Rate-Limit-Policy", "p", "X-Rate-Limit-Rules", "Account",
		"X-Rate-Limit-Account", "5:2:1800,20:300:1800", "X-Rate-Limit-Account-State", "5:2:0,7:300:0"))
	if err := l.acquire(context.Background(), "p", 50*time.Millisecond, nil); err == nil {
		t.Error("GGG's count must block")
	}
	if n := len(l.hits["p"]); n != 7 {
		t.Errorf("adopted %d hits, want 7 (the fullest window)", n)
	}
}

func TestLimiterRestrictionAndRetryAfter(t *testing.T) {
	l := newGGGLimiter("")
	l.update("g", "group:g", gggHeaders("X-Rate-Limit-Policy", "p", "X-Rate-Limit-Rules", "Ip",
		"X-Rate-Limit-Ip", "45:60:120", "X-Rate-Limit-Ip-State", "46:60:120"))
	l.mu.Lock()
	w := l.waitFor("p", time.Now())
	l.mu.Unlock()
	if w < 119*time.Second {
		t.Errorf("an active restriction: wait %s", w)
	}
	if d := l.retryAfter("q", 1, 3); d != 8*time.Second {
		t.Errorf("Retry-After 1 at attempt 3: %s, want the 8 s backoff", d)
	}
	if d := l.retryAfter("q", 90, 1); d != 90*time.Second {
		t.Errorf("Retry-After 90: %s", d)
	}
}

func TestLimiterSurvivesARestart(t *testing.T) {
	file := filepath.Join(t.TempDir(), "rl.json")
	l := newGGGLimiter(file)
	l.update("g", "group:g", gggHeaders("X-Rate-Limit-Policy", "p", "X-Rate-Limit-Rules", "Account",
		"X-Rate-Limit-Account", "3:300:600", "X-Rate-Limit-Account-State", "3:300:0"))
	again := newGGGLimiter(file)
	if again.policyFor("g") != "p" || again.acquire(context.Background(), "p", 50*time.Millisecond, nil) == nil {
		t.Error("a restarted hub must remember the full window")
	}
}

func TestLimiterConcurrent(t *testing.T) {
	l := newGGGLimiter("")
	l.rules["a"] = []rateRule{{100000, 1, 0}}
	l.rules["b"] = []rateRule{{100000, 1, 0}}
	hd := gggHeaders("X-Rate-Limit-Policy", "a", "X-Rate-Limit-Rules", "Ip", "X-Rate-Limit-Ip", "100000:1:60", "X-Rate-Limit-Ip-State", "0:1:0")
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(3)
		go func() {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				l.acquire(context.Background(), "a", time.Minute, nil)
			}
		}()
		go func() {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				l.update("g", "b", hd)
			}
		}()
		go func() {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				l.retryAfter("b", 0, 0)
			}
		}()
	}
	wg.Wait()
}

func TestEndpointGroups(t *testing.T) {
	for path, want := range map[string]string{"stash/Covens": "stash-list", "stash/Covens/abc": "stash-tab", "stash/Covens/abc/def": "stash-tab",
		"character": "character-list", "character/poe2": "character-list", "character/Someone": "character", "profile": "profile", "account/leagues": "account-leagues"} {
		if got := endpointGroup(path); got != want {
			t.Errorf("%s: %s, want %s", path, got, want)
		}
	}
}
