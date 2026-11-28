package main

// The "ggg" hub service: Path of Exile's official API (api.pathofexile.com) for packs, signed in with
// your own OAuth application. The hub on the Mac holds the client secret and the token; the Deck and
// the pack pages never see either.
//
// Setup: ~/.deckpad/ggg.json (mode 0600), {client_id, client_secret, redirect_uri, contact}: a
// confidential client registered with GGG (https://www.pathofexile.com/developer/docs/authorization).
//
// Signing in happens on the Deck: a pack opens /ggg/signin in the browser view, which sends it to
// GGG's consent page; GGG redirects to the registered redirect_uri, and the browser view (screen.qml)
// catches that redirect before it leaves the Deck, by its state ("dp1." + random), and hands the code
// to /ggg/callback here. The code never reaches the redirect_uri's site.
//
//	GET  /ggg/signin                        → GGG's consent page (302)
//	GET  /ggg/callback?code&state           ← from the browser view; trades the code for a token
//	GET  /api/packs/{id}/ggg/status         → {configured, signedIn, account, expires, scopes}
//	GET  /api/packs/{id}/ggg/api/{path...}  → api.pathofexile.com/{path}, GET only, a few paths
//
// Requests are paced by GGG's rate limits, per policy, from its headers and its own counts (ggglimit.go).

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	gggAuthorize = "https://www.pathofexile.com/oauth/authorize"
	gggToken     = "https://www.pathofexile.com/oauth/token"
	gggAPI       = "https://api.pathofexile.com"
	gggScopes    = "account:profile account:leagues account:characters account:stashes"
	gggStatePfx  = "dp1."
)

// The API paths a pack may read (GET), by prefix.
var gggPaths = []string{"profile", "account/leagues", "character", "stash/", "league-account/"}

type gggConfig struct {
	ClientID     string `json:"client_id"`
	ClientSecret string `json:"client_secret"`
	RedirectURI  string `json:"redirect_uri"`
	Contact      string `json:"contact"`
}

type gggTokenFile struct {
	AccessToken string    `json:"access_token"`
	Scope       string    `json:"scope"`
	Expires     time.Time `json:"expires"`
	Account     string    `json:"account,omitempty"` // from /profile
}

type GGG struct {
	dir      string // ~/.deckpad
	authURL  string // overridable in tests
	tokenURL string
	apiURL   string
	client   *http.Client

	mu      sync.Mutex
	cfg     *gggConfig
	tok     *gggTokenFile
	pending map[string]pendingAuth // state → PKCE verifier

	limits *gggLimiter // GGG's rate limits (ggglimit.go)
}

type pendingAuth struct {
	verifier string
	at       time.Time
}

func newGGG(dir string) *GGG {
	return &GGG{dir: dir, authURL: gggAuthorize, tokenURL: gggToken, apiURL: gggAPI,
		client:  &http.Client{Timeout: 30 * time.Second},
		pending: map[string]pendingAuth{}, limits: newGGGLimiter(filepath.Join(dir, "ggg-ratelimit.json"))}
}

func (g *GGG) config() (*gggConfig, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.cfg != nil {
		return g.cfg, nil
	}
	raw, err := os.ReadFile(filepath.Join(g.dir, "ggg.json"))
	if err != nil {
		return nil, fmt.Errorf("no GGG application set up (~/.deckpad/ggg.json): %w", err)
	}
	var c gggConfig
	if err := json.Unmarshal(raw, &c); err != nil {
		return nil, fmt.Errorf("~/.deckpad/ggg.json: %w", err)
	}
	if c.ClientID == "" || c.RedirectURI == "" || c.Contact == "" {
		return nil, errors.New("~/.deckpad/ggg.json needs client_id, redirect_uri and contact")
	}
	g.cfg = &c
	return g.cfg, nil
}

// userAgent: GGG's required form, "OAuth {clientId}/{version} (contact: {contact})".
func (g *GGG) userAgent(c *gggConfig) string {
	return fmt.Sprintf("OAuth %s/%s (contact: %s) DeckPad", c.ClientID, Version, c.Contact)
}

func (g *GGG) token() *gggTokenFile {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.tok == nil {
		if raw, err := os.ReadFile(filepath.Join(g.dir, "ggg-token.json")); err == nil {
			var t gggTokenFile
			if json.Unmarshal(raw, &t) == nil {
				g.tok = &t
			}
		}
	}
	if g.tok == nil || g.tok.AccessToken == "" || time.Now().After(g.tok.Expires) {
		return nil
	}
	t := *g.tok
	return &t
}

// signedOut: GGG refused the token (it expired, or GGG revoked it early: seen 2026-11-28, two days
// into a 28-day sign-in). Forget it, so every page shows the sign-in again instead of an error.
func (g *GGG) signedOut(t *gggTokenFile) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.tok == nil || g.tok.AccessToken != t.AccessToken {
		return // already gone, or a new sign-in replaced it meanwhile
	}
	log.Printf("ggg: Path of Exile refused the sign-in of %s (401): sign in again", t.Account)
	g.tok = &gggTokenFile{}
	os.Remove(filepath.Join(g.dir, "ggg-token.json"))
}

func (g *GGG) saveToken(t *gggTokenFile) error {
	g.mu.Lock()
	g.tok = t
	g.mu.Unlock()
	raw, _ := json.MarshalIndent(t, "", "  ")
	path := filepath.Join(g.dir, "ggg-token.json")
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func randomToken(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

// ---- signing in ------------------------------------------------------------------------------

func (h *Hub) gggSignin(w http.ResponseWriter, r *http.Request) {
	g := h.gggService()
	c, err := g.config()
	if err != nil {
		gggPage(w, 500, "Path of Exile sign-in isn't set up", err.Error())
		return
	}
	state := gggStatePfx + randomToken(18)
	verifier := randomToken(48) // 64 characters, 384 bits
	sum := sha256.Sum256([]byte(verifier))
	g.mu.Lock()
	for s, p := range g.pending {
		if time.Since(p.at) > 15*time.Minute {
			delete(g.pending, s)
		}
	}
	g.pending[state] = pendingAuth{verifier: verifier, at: time.Now()}
	g.mu.Unlock()
	q := url.Values{
		"client_id":             {c.ClientID},
		"response_type":         {"code"},
		"scope":                 {gggScopes},
		"state":                 {state},
		"redirect_uri":          {c.RedirectURI},
		"code_challenge":        {base64.RawURLEncoding.EncodeToString(sum[:])},
		"code_challenge_method": {"S256"},
	}
	http.Redirect(w, r, g.authURL+"?"+q.Encode(), http.StatusFound)
}

func (h *Hub) gggCallback(w http.ResponseWriter, r *http.Request) {
	g := h.gggService()
	q := r.URL.Query()
	g.mu.Lock()
	p, ok := g.pending[q.Get("state")]
	delete(g.pending, q.Get("state"))
	g.mu.Unlock()
	if !ok {
		gggPage(w, 400, "That sign-in expired", "Start it again from the pack.")
		return
	}
	if e := q.Get("error"); e != "" {
		gggPage(w, 400, "Path of Exile didn't sign you in", e+": "+q.Get("error_description"))
		return
	}
	c, err := g.config()
	if err != nil {
		gggPage(w, 500, "Path of Exile sign-in isn't set up", err.Error())
		return
	}
	form := url.Values{
		"client_id":     {c.ClientID},
		"client_secret": {c.ClientSecret},
		"grant_type":    {"authorization_code"},
		"code":          {q.Get("code")},
		"redirect_uri":  {c.RedirectURI},
		"scope":         {gggScopes},
		"code_verifier": {p.verifier},
	}
	req, _ := http.NewRequestWithContext(r.Context(), "POST", g.tokenURL, strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("User-Agent", g.userAgent(c))
	resp, err := g.client.Do(req)
	if err != nil {
		gggPage(w, 502, "Couldn't reach Path of Exile", err.Error())
		return
	}
	defer resp.Body.Close()
	var t struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   *int64 `json:"expires_in"`
		Scope       string `json:"scope"`
		Username    string `json:"username"`
		Error       string `json:"error"`
		Description string `json:"error_description"`
	}
	json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&t)
	if resp.StatusCode != 200 || t.AccessToken == "" {
		gggPage(w, 502, "Path of Exile refused the sign-in", fmt.Sprintf("%s %s %s", resp.Status, t.Error, t.Description))
		return
	}
	life := int64(28 * 24 * 3600)
	if t.ExpiresIn != nil && *t.ExpiresIn > 0 {
		life = *t.ExpiresIn
	}
	tok := &gggTokenFile{AccessToken: t.AccessToken, Scope: t.Scope, Expires: time.Now().Add(time.Duration(life) * time.Second), Account: t.Username}
	if tok.Account == "" {
		if body, _, err := g.get(r.Context(), tok, "profile", nil, 20*time.Second, nil); err == nil {
			var prof struct {
				Name string `json:"name"`
			}
			json.Unmarshal(body, &prof)
			tok.Account = prof.Name
		}
	}
	if err := g.saveToken(tok); err != nil {
		gggPage(w, 500, "Couldn't keep the sign-in", err.Error())
		return
	}
	log.Printf("ggg: signed in as %s until %s (%s)", tok.Account, tok.Expires.Format("2006-01-02"), tok.Scope)
	gggPage(w, 200, "Signed in"+map[bool]string{true: " as " + tok.Account, false: ""}[tok.Account != ""],
		fmt.Sprintf("DeckPad can read your stash and characters until %s. Back to the Wealth tab…", tok.Expires.Format("2 January")))
}

func gggPage(w http.ResponseWriter, status int, title, text string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	fmt.Fprintf(w, `<!doctype html><meta charset=utf-8><title>%s</title><body style="margin:0;display:grid;place-items:center;height:100vh;background:#101114;color:#e8e6e3;font:20px system-ui">
<div style="max-width:760px;text-align:center"><h1 style="color:#c8a96a;font-size:34px">%s</h1><p>%s</p></div>`, html.EscapeString(title), html.EscapeString(title), html.EscapeString(text))
}

// ---- the API ---------------------------------------------------------------------------------

func (h *Hub) gggStatus(w http.ResponseWriter, r *http.Request) {
	if p := h.gggPack(w, r); p == nil {
		return
	}
	g := h.gggService()
	_, cerr := g.config()
	st := map[string]any{"configured": cerr == nil, "signedIn": false}
	if cerr != nil {
		st["error"] = cerr.Error()
	}
	if t := g.token(); t != nil {
		st["signedIn"] = true
		st["account"] = t.Account
		st["expires"] = t.Expires
		st["scopes"] = strings.Fields(t.Scope)
	}
	writeJSON(w, 200, st)
}

func (h *Hub) gggAPI(w http.ResponseWriter, r *http.Request) {
	if p := h.gggPack(w, r); p == nil {
		return
	}
	path := r.PathValue("path")
	if strings.Contains(path, "..") || !slices.ContainsFunc(gggPaths, func(p string) bool { return path == strings.TrimSuffix(p, "/") || strings.HasPrefix(path, p) }) {
		writeJSON(w, 403, map[string]string{"error": "not an API path packs may read: " + path})
		return
	}
	g := h.gggService()
	t := g.token()
	if t == nil {
		writeJSON(w, 401, map[string]any{"error": "not signed in to Path of Exile", "signin": "/ggg/signin"})
		return
	}
	body, status, err := g.get(r.Context(), t, path, r.URL.Query(), 15*time.Second, nil)
	var wait errRateWait
	if errors.As(err, &wait) {
		w.Header().Set("Retry-After", strconv.Itoa(int(wait.wait.Seconds())+1))
		writeJSON(w, 429, map[string]any{"error": err.Error(), "retryAfter": int(wait.wait.Seconds()) + 1})
		return
	}
	if err != nil {
		writeJSON(w, 502, map[string]string{"error": err.Error()})
		return
	}
	if status == 401 { // expired or revoked: get dropped the token
		writeJSON(w, 401, map[string]any{"error": "the Path of Exile sign-in ended: sign in again", "signin": "/ggg/signin"})
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	w.Write(body)
}

func (h *Hub) gggPack(w http.ResponseWriter, r *http.Request) *Pack {
	p := h.pack(w, r)
	if p != nil && !slices.Contains(p.Services, "ggg") {
		writeJSON(w, 403, map[string]string{"error": "the pack didn't declare the ggg service"})
		return nil
	}
	return p
}

func (h *Hub) gggService() *GGG {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.ggg == nil {
		home, _ := os.UserHomeDir()
		h.ggg = newGGG(filepath.Join(home, ".deckpad"))
		h.ggg.limits = h.poeLimitsLocked() // one limiter for everything on pathofexile.com (poegate.go)
	}
	return h.ggg
}

// get: one GET to the API, paced by GGG's rate limits (ggglimit.go). It waits its turn up to maxWait
// (onWait hears how long), and retries a 429 after its Retry-After, up to 4 times. The status is GGG's;
// err is for not reaching it, or a wait over maxWait (errRateWait).
func (g *GGG) get(ctx context.Context, t *gggTokenFile, path string, query url.Values, maxWait time.Duration, onWait func(time.Duration)) ([]byte, int, error) {
	c, err := g.config()
	if err != nil {
		return nil, 0, err
	}
	u := g.apiURL + "/" + path
	if len(query) > 0 {
		u += "?" + query.Encode()
	}
	group := endpointGroup(path)
	for attempt := 0; ; attempt++ {
		policy := g.limits.policyFor(group)
		if err := g.limits.acquire(ctx, policy, maxWait, onWait); err != nil {
			return nil, 0, err
		}
		req, _ := http.NewRequestWithContext(ctx, "GET", u, nil)
		req.Header.Set("Authorization", "Bearer "+t.AccessToken)
		req.Header.Set("User-Agent", g.userAgent(c))
		req.Header.Set("Accept", "application/json")
		resp, err := g.client.Do(req)
		if err != nil {
			return nil, 0, err
		}
		body, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
		resp.Body.Close()
		g.limits.update(group, policy, resp.Header)
		if resp.StatusCode == 401 {
			g.signedOut(t)
		}
		if resp.StatusCode != 429 {
			return body, resp.StatusCode, err
		}
		if p := resp.Header.Get("X-Rate-Limit-Policy"); p != "" {
			policy = p
		}
		secs, _ := strconv.Atoi(resp.Header.Get("Retry-After"))
		wait := g.limits.retryAfter(policy, secs, attempt+1)
		log.Printf("ggg: 429 on %s (%s): waiting %s, attempt %d", path, policy, wait, attempt+1)
		if attempt >= 3 {
			return body, 429, nil
		}
	}
}
