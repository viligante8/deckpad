package main

// GGG's rate limits, kept the way ~/dev/CraftOfExileAPI's TradeRateLimiter keeps them (itself from
// poe-trade-mcp's ratelimit.ts), because GGG's limits are punitive: breaching a rule locks every client of
// the account or IP out for its restriction time, and too many 4xx answers get an application cut off.
//
//   - Each policy (X-Rate-Limit-Policy) is paced on its own, against every rule family it names
//     (X-Rate-Limit-Rules: Account, Ip, Client), merged, never replaced.
//   - The -State headers are GGG's own count, which includes what the website and other tools spent on
//     the same account: a window GGG says is fuller than ours is taken as GGG's.
//   - A restriction in -State, or a 429's Retry-After (with exponential backoff as a floor), blocks the
//     policy until it ends.
//   - A slot is taken before the request goes out and kept whatever the answer: GGG counts failures too.
//   - Callers wait their turn (with a progress callback) rather than fail; the state is saved to disk, so
//     a restarted hub doesn't burst into a lockout.
//
// A request's policy is only known from its answer, so requests are grouped by endpoint (stash list, a
// stash tab, characters…) and each group learns its policy from the first answer.

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type rateRule struct {
	Max      int `json:"max"`      // hits allowed (in -State: hits used)
	Period   int `json:"period"`   // window, seconds
	Restrict int `json:"restrict"` // lockout on breach (in -State: the restriction running now)
}

// parseRateRules reads "max:period:restrict,…"; anything malformed is skipped.
func parseRateRules(h string) []rateRule {
	var out []rateRule
	for _, chunk := range strings.Split(h, ",") {
		f := strings.Split(strings.TrimSpace(chunk), ":")
		if len(f) != 3 {
			continue
		}
		hits, err1 := strconv.Atoi(f[0])
		period, err2 := strconv.Atoi(f[1])
		restrict, err3 := strconv.Atoi(f[2])
		if err1 != nil || err2 != nil || err3 != nil || period <= 0 {
			continue
		}
		out = append(out, rateRule{hits, period, restrict})
	}
	return out
}

// errRateWait: the wait is longer than the caller was willing to wait.
type errRateWait struct{ wait time.Duration }

func (e errRateWait) Error() string {
	return fmt.Sprintf("Path of Exile's rate limit: try again in %s", e.wait.Round(time.Second))
}

type gggLimiter struct {
	mu      sync.Mutex
	gates   map[string]*sync.Mutex
	hits    map[string][]time.Time
	rules   map[string][]rateRule
	blocked map[string]time.Time
	learned map[string]string // endpoint group → policy
	file    string            // where the state is kept ("" in tests)
	now     func() time.Time
}

func newGGGLimiter(file string) *gggLimiter {
	l := &gggLimiter{gates: map[string]*sync.Mutex{}, hits: map[string][]time.Time{}, rules: map[string][]rateRule{},
		blocked: map[string]time.Time{}, learned: map[string]string{}, file: file, now: time.Now}
	l.load()
	return l
}

// endpointGroup: which requests share a policy, before GGG says which one.
func endpointGroup(path string) string {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	switch {
	case parts[0] == "stash" && len(parts) <= 2:
		return "stash-list"
	case parts[0] == "stash":
		return "stash-tab"
	case parts[0] == "character" && len(parts) <= 1:
		return "character-list"
	case parts[0] == "character" && len(parts) == 2 && (parts[1] == "poe2" || parts[1] == "xbox" || parts[1] == "sony"):
		return "character-list"
	case parts[0] == "account":
		return "account-" + strings.Join(parts[1:], "-")
	}
	return parts[0]
}

func (l *gggLimiter) policyFor(group string) string {
	l.mu.Lock()
	defer l.mu.Unlock()
	if p := l.learned[group]; p != "" {
		return p
	}
	return "group:" + group
}

func (l *gggLimiter) gate(policy string) *sync.Mutex {
	l.mu.Lock()
	defer l.mu.Unlock()
	g := l.gates[policy]
	if g == nil {
		g = &sync.Mutex{}
		l.gates[policy] = g
	}
	return g
}

// waitFor: how long until one more request breaks no rule. Caller holds l.mu.
func (l *gggLimiter) waitFor(policy string, now time.Time) time.Duration {
	return l.waitShare(policy, now, 1)
}

// waitShare: the same, using only share (0..1] of each rule's allowance (background requests).
func (l *gggLimiter) waitShare(policy string, now time.Time, share float64) time.Duration {
	wait := l.blocked[policy].Sub(now)
	horizon := 60
	for _, r := range l.rules[policy] {
		horizon = max(horizon, r.Period)
	}
	var kept []time.Time
	for _, t := range l.hits[policy] {
		if now.Sub(t) < time.Duration(horizon)*time.Second {
			kept = append(kept, t)
		}
	}
	sort.Slice(kept, func(i, j int) bool { return kept[i].Before(kept[j]) })
	l.hits[policy] = kept
	for _, r := range l.rules[policy] {
		window := time.Duration(r.Period) * time.Second
		var in []time.Time
		for _, t := range kept {
			if now.Sub(t) < window {
				in = append(in, t)
			}
		}
		limit := r.Max
		if share < 1 {
			limit = max(1, int(float64(r.Max)*share))
		}
		if r.Max > 0 && len(in) >= limit {
			oldest := in[len(in)-limit] // the hit that has to leave the window for one more to fit
			wait = max(wait, oldest.Add(window).Sub(now))
		}
	}
	return max(wait, 0)
}

// acquire waits until policy allows one more request and takes the slot. A wait longer than maxWait
// fails with errRateWait instead; onWait hears about waits over a second.
func (l *gggLimiter) acquire(ctx context.Context, policy string, maxWait time.Duration, onWait func(time.Duration)) error {
	return l.acquireShare(ctx, policy, 1, maxWait, onWait)
}

// acquireShare: acquire within share of each rule (poegate.go's background requests).
func (l *gggLimiter) acquireShare(ctx context.Context, policy string, share float64, maxWait time.Duration, onWait func(time.Duration)) error {
	g := l.gate(policy)
	g.Lock()
	defer g.Unlock()
	for {
		l.mu.Lock()
		wait := l.waitShare(policy, l.now(), share)
		l.mu.Unlock()
		if wait <= 0 {
			break
		}
		if wait > maxWait {
			return errRateWait{wait}
		}
		if wait > time.Second && onWait != nil {
			onWait(wait)
		}
		select {
		case <-time.After(wait):
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	l.mu.Lock()
	l.hits[policy] = append(l.hits[policy], l.now())
	l.mu.Unlock()
	return nil
}

// update takes in an answer's headers: the policy it belongs to (learned for the endpoint group, with
// the slot just taken moved over), its rules, GGG's counts and any restriction.
func (l *gggLimiter) update(group, asked string, hd http.Header) {
	policy := hd.Get("X-Rate-Limit-Policy")
	if policy == "" {
		return
	}
	now := l.now()
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.learned[group] != policy {
		l.learned[group] = policy
		if asked != policy { // the provisional group's slots count for the real policy
			l.hits[policy] = append(l.hits[policy], l.hits[asked]...)
			delete(l.hits, asked)
		}
	}
	var merged []rateRule
	for _, fam := range strings.Split(hd.Get("X-Rate-Limit-Rules"), ",") {
		fam = strings.TrimSpace(fam)
		if fam == "" {
			continue
		}
		merged = append(merged, parseRateRules(hd.Get("X-Rate-Limit-"+fam))...)
		for _, st := range parseRateRules(hd.Get("X-Rate-Limit-" + fam + "-State")) {
			if st.Restrict > 0 {
				until := now.Add(time.Duration(st.Restrict) * time.Second)
				if until.After(l.blocked[policy]) {
					l.blocked[policy] = until
					log.Printf("ggg: %s is restricted for %ds (%s)", policy, st.Restrict, fam)
				}
			}
			// GGG's count for this window, if it's more than ours: the website and other tools count too.
			window := time.Duration(st.Period) * time.Second
			mine := 0
			for _, t := range l.hits[policy] {
				if now.Sub(t) < window {
					mine++
				}
			}
			for i := mine; i < st.Max; i++ {
				l.hits[policy] = append(l.hits[policy], now)
			}
		}
	}
	if len(merged) > 0 {
		if fmt.Sprint(l.rules[policy]) != fmt.Sprint(merged) {
			log.Printf("ggg: %s limits %s (%s)", policy, hd.Get("X-Rate-Limit-Rules"), fmtRules(merged))
		}
		l.rules[policy] = merged
	}
	l.saveLocked()
}

func fmtRules(rs []rateRule) string {
	var s []string
	for _, r := range rs {
		s = append(s, fmt.Sprintf("%d per %ds", r.Max, r.Period))
	}
	return strings.Join(s, ", ")
}

// retryAfter blocks policy after a 429: the server's Retry-After or 2^attempt seconds (at most 60),
// whichever is longer. Returns the wait.
func (l *gggLimiter) retryAfter(policy string, retryAfter, attempt int) time.Duration {
	wait := max(retryAfter, int(math.Min(math.Pow(2, float64(attempt)), 60)))
	l.mu.Lock()
	defer l.mu.Unlock()
	until := l.now().Add(time.Duration(wait) * time.Second)
	if until.After(l.blocked[policy]) {
		l.blocked[policy] = until
	}
	l.saveLocked()
	return time.Duration(wait) * time.Second
}

type limiterFile struct {
	Hits    map[string][]time.Time `json:"hits"`
	Rules   map[string][]rateRule  `json:"rules"`
	Blocked map[string]time.Time   `json:"blocked"`
	Learned map[string]string      `json:"learned"`
}

func (l *gggLimiter) saveLocked() {
	if l.file == "" {
		return
	}
	raw, _ := json.Marshal(limiterFile{l.hits, l.rules, l.blocked, l.learned})
	tmp := l.file + ".tmp"
	if os.WriteFile(tmp, raw, 0o600) == nil {
		os.Rename(tmp, l.file)
	}
}

func (l *gggLimiter) load() {
	if l.file == "" {
		return
	}
	raw, err := os.ReadFile(l.file)
	if err != nil {
		return
	}
	var f limiterFile
	if json.Unmarshal(raw, &f) != nil {
		return
	}
	for k, v := range f.Hits {
		l.hits[k] = v
	}
	for k, v := range f.Rules {
		l.rules[k] = v
	}
	for k, v := range f.Blocked {
		l.blocked[k] = v
	}
	for k, v := range f.Learned {
		l.learned[k] = v
	}
}
