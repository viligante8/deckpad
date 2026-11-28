package main

// The "wealth" hub service: your stash's worth over time, like Exilence CE and Wealthy Exile, for a
// pack's screen. The hub takes the snapshots, so they keep coming while the Deck shows something else:
//
//  1. your stash tabs from Path of Exile's API (the ggg service, your own sign-in: ggg.go)
//  2. priced by Exilence CE's own code (wealth/, a Rust worker: poe.ninja's prices, its item matching)
//  3. kept in the pack's store: wealth-latest (the last snapshot, item rows and tab values) and
//     wealth-history-<league> (time, total, divine price, per-tab values), then a "wealth" event
//
// Automatic snapshots run while the pack's game runs, every "minutes" of the pack's wealth-settings
// (Exilence's default 20; never under 5, which is Exilence's floor too). The page can ask for one.
// Stash tabs are PoE 1 only in GGG's API.
//
//	GET  /api/packs/{id}/wealth/status         → {busy, progress, error, last, next, signedIn}
//	POST /api/packs/{id}/wealth/snapshot       → starts one now (at most once a minute)
//	GET  /api/packs/{id}/wealth/tabs?league=   → the stash tabs to choose from (folders opened up)
//	GET  /api/packs/{id}/wealth/leagues        → the leagues poe.ninja prices

import (
	"bufio"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	wealthMinMinutes     = 5
	wealthDefaultMinutes = 20
	wealthHistoryMax     = 4000
	wealthHeavyMinutes   = 60 // a tab of several reads (Unique, map stash) is read at most hourly by default
	uniqueStashReads     = 24 // Wealthy Exile's figure for a Unique stash, until we've read it ourselves
)

// wealthCached: what a tab cost to read, and a heavy tab's items, kept between snapshots so a heavy tab
// can be priced again (with the newest prices) without reading it again.
type wealthCached struct {
	At    time.Time         `json:"at"`
	Reads int               `json:"reads"`
	Items []json.RawMessage `json:"items,omitempty"`
}

// tabCost: the requests one read of a tab takes: what it took last time, else an estimate (a Unique stash
// as Wealthy Exile counts it; a map stash is one read, its sub-tabs counted, not read).
func tabCost(t gggStash, cache map[string]wealthCached) (reads int, guess bool) {
	if c, ok := cache[t.ID]; ok && c.Reads > 0 {
		return c.Reads, false
	}
	switch t.Type {
	case "UniqueStash":
		return uniqueStashReads, true
	case "MapStash":
		return 1, true // its sub-tabs' map counts come with the one read (stashItems)
	}
	return 1, true
}

func (h *Hub) wealthCache(pack, league string) map[string]wealthCached {
	cache := map[string]wealthCached{}
	h.storeRead(pack, "wealth-cache-"+storeSafe(league), &cache)
	return cache
}

// chosenTabs: the tabs a snapshot covers: the ones picked, or by default every tab that costs one read.
func chosenTabs(tabs []gggStash, set wealthSettings, cache map[string]wealthCached) []gggStash {
	var out []gggStash
	for _, t := range tabs {
		reads, _ := tabCost(t, cache)
		if (set.Tabs == nil && reads == 1) || slices.Contains(set.Tabs, t.ID) {
			out = append(out, t)
		}
	}
	return out
}

type wealthSettings struct {
	League  string          `json:"league"`
	Tabs    []string        `json:"tabs"`                   // tab ids; nil: the tabs that cost one read (see tabCost)
	Heavy   int             `json:"heavyMinutes,omitempty"` // how often a tab of several reads is read again; 0: hourly
	Minutes int             `json:"minutes"`                // between automatic snapshots; 0: Exilence's default
	Auto    *bool           `json:"auto"`                   // nil: on
	Options json.RawMessage `json:"options,omitempty"`
	Ignore  []string        `json:"ignore,omitempty"` // row keys left out of the totals (Wealthy Exile's unticked items)
}

type wealthTab struct {
	ID       string     `json:"id"`
	Name     string     `json:"name"`
	Type     string     `json:"type"`
	Colour   string     `json:"colour,omitempty"`
	Folder   string     `json:"folder,omitempty"` // the folder it's in
	Reads    int        `json:"reads"`            // requests one read of it takes (a Unique or map stash: its sub-tabs too)
	Guess    bool       `json:"guess,omitempty"`  // Reads is an estimate: it hasn't been read yet
	ReadAt   *time.Time `json:"readAt,omitempty"` // when its items were read (a heavy tab's can be older than the snapshot)
	Index    int        `json:"index"`
	Selected bool       `json:"selected"`
}

type wealthState struct {
	mu       sync.Mutex
	busy     bool
	progress string
	waitTill time.Time // waiting for GGG's rate limit until then (zero: not waiting)
	err      string
	last     time.Time // the last snapshot started (manual or automatic)
}

// ---- the worker --------------------------------------------------------------------------------

type wealthWorker struct {
	mu   sync.Mutex
	cmd  *exec.Cmd
	in   io.WriteCloser
	out  *bufio.Reader
	path string
}

func findWealthWorker() string {
	var cands []string
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		cands = append(cands, filepath.Join(dir, "deckpad-wealth"), filepath.Join(dir, "..", "host", "wealth", "target", "release", "deckpad-wealth"))
	}
	home, _ := os.UserHomeDir()
	cands = append(cands, filepath.Join(home, ".deckpad", "deckpad-wealth"), filepath.Join("wealth", "target", "release", "deckpad-wealth"))
	for _, c := range cands {
		if fi, err := os.Stat(c); err == nil && !fi.IsDir() {
			return c
		}
	}
	return ""
}

func (w *wealthWorker) call(ctx context.Context, req any, timeout time.Duration) (json.RawMessage, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.cmd == nil {
		if w.path == "" {
			w.path = findWealthWorker()
		}
		if w.path == "" {
			return nil, errors.New("the wealth worker isn't built (cd host/wealth && cargo build --release)")
		}
		cmd := exec.Command(w.path)
		// poe.ninja through the hub's cache (ninjacache.go), so a restarted worker or hub doesn't fetch it all again.
		cmd.Env = append(os.Environ(), fmt.Sprintf("DECKPAD_NINJA_URL=http://127.0.0.1:%d/ninja", HTTPPort))
		in, _ := cmd.StdinPipe()
		out, _ := cmd.StdoutPipe()
		cmd.Stderr = log.Writer()
		if err := cmd.Start(); err != nil {
			return nil, err
		}
		w.cmd, w.in, w.out = cmd, in, bufio.NewReaderSize(out, 1<<20)
		if _, err := w.out.ReadBytes('\n'); err != nil { // {"ready":true}
			w.stop()
			return nil, fmt.Errorf("the wealth worker didn't start: %w", err)
		}
	}
	line, _ := json.Marshal(req)
	if _, err := w.in.Write(append(line, '\n')); err != nil {
		w.stop()
		return nil, err
	}
	type answer struct {
		b   []byte
		err error
	}
	done := make(chan answer, 1)
	go func() { b, err := w.out.ReadBytes('\n'); done <- answer{b, err} }()
	select {
	case a := <-done:
		if a.err != nil {
			w.stop()
			return nil, a.err
		}
		var e struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(a.b, &e) == nil && e.Error != "" {
			return nil, errors.New(e.Error)
		}
		return a.b, nil
	case <-time.After(timeout):
		w.stop()
		return nil, errors.New("the wealth worker took too long")
	case <-ctx.Done():
		w.stop()
		return nil, ctx.Err()
	}
}

func (w *wealthWorker) stop() {
	if w.cmd != nil {
		w.in.Close()
		w.cmd.Process.Kill()
		w.cmd.Wait()
		w.cmd = nil
	}
}

// ---- state and settings ------------------------------------------------------------------------

func (h *Hub) wealthOf(pack string) *wealthState {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.wealth == nil {
		h.wealth = map[string]*wealthState{}
	}
	if h.wealth[pack] == nil {
		// The last snapshot's time survives a restart, so the interval does too.
		st := &wealthState{}
		var last struct {
			At time.Time `json:"at"`
		}
		if raw, err := os.ReadFile(h.storeFile(pack, "wealth-latest")); err == nil && json.Unmarshal(raw, &last) == nil {
			st.last = last.At
		}
		h.wealth[pack] = st
	}
	return h.wealth[pack]
}

func (h *Hub) wealthWorker() *wealthWorker {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.wealthProc == nil {
		h.wealthProc = &wealthWorker{}
	}
	return h.wealthProc
}

func (h *Hub) storeFile(pack, key string) string {
	return filepath.Join(h.opt.DataDir, pack, key+".json")
}

func (h *Hub) storeRead(pack, key string, v any) bool {
	raw, err := os.ReadFile(h.storeFile(pack, key))
	return err == nil && json.Unmarshal(raw, v) == nil
}

func (h *Hub) storeWrite(pack, key string, v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	path := h.storeFile(pack, key)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".*.new")
	if err != nil {
		return err
	}
	_, werr := f.Write(raw)
	if cerr := f.Close(); werr == nil {
		werr = cerr
	}
	if werr == nil {
		werr = os.Rename(f.Name(), path)
	}
	if werr != nil {
		os.Remove(f.Name())
	}
	return werr
}

func (h *Hub) wealthSettings(pack string) wealthSettings {
	var s wealthSettings
	h.storeRead(pack, "wealth-settings", &s)
	if s.Minutes == 0 {
		s.Minutes = wealthDefaultMinutes
	}
	s.Minutes = max(s.Minutes, wealthMinMinutes)
	return s
}

// ---- GGG's stash ---------------------------------------------------------------------------------

type gggStash struct {
	ID       string `json:"id"`
	Parent   string `json:"parent"`
	Name     string `json:"name"`
	Type     string `json:"type"`
	Index    int    `json:"index"`
	Metadata struct {
		Colour string `json:"colour"`
		Folder bool   `json:"folder"`
		Items  int    `json:"items"` // a map stash's sub-tab: how many maps it holds (not in GGG's docs; seen 2026-11-26)
		Map    struct {
			Section string `json:"section"` // "tier16", "unique"…
			Name    string `json:"name"`    // "Map (Tier 16)", a unique map's name
		} `json:"map"`
	} `json:"metadata"`
	Children []gggStash        `json:"children"`
	Items    []json.RawMessage `json:"items"`
	Folder   string            `json:"-"` // the folder it's in, for showing
}

// gggGet: one API read. A snapshot (onWait set) waits out GGG's rate limits however long they say,
// reporting the wait for the progress shown on the Deck.
func (h *Hub) gggGet(ctx context.Context, path string, onWait func(time.Duration)) ([]byte, error) {
	g := h.gggService()
	t := g.token()
	if t == nil {
		return nil, errNotSignedIn
	}
	maxWait := 3 * time.Hour // a snapshot waits; a page asking (no onWait) gets an answer within 20 s
	if onWait == nil {
		maxWait = 20 * time.Second
	}
	body, status, err := g.get(ctx, t, path, nil, maxWait, onWait)
	if err != nil {
		return nil, err
	}
	if status == 401 {
		return nil, errNotSignedIn
	}
	if status != 200 {
		var e struct {
			Error struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		json.Unmarshal(body, &e)
		return nil, fmt.Errorf("Path of Exile: %d %s", status, e.Error.Message)
	}
	return body, nil
}

var errNotSignedIn = errors.New("not signed in to Path of Exile")

// stashTabs: the league's tabs as the tab picker shows them: a folder or a tab with children (map,
// unique tabs) is replaced by its children, as in Exilence CE.
func (h *Hub) stashTabs(ctx context.Context, league string, onWait func(time.Duration)) ([]gggStash, error) {
	body, err := h.gggGet(ctx, "stash/"+url.PathEscape(league), onWait)
	if err != nil {
		return nil, err
	}
	var list struct {
		Stashes []gggStash `json:"stashes"`
	}
	if err := json.Unmarshal(body, &list); err != nil {
		return nil, err
	}
	var tabs []gggStash
	for _, s := range list.Stashes {
		if len(s.Children) == 0 {
			tabs = append(tabs, s)
			continue
		}
		for _, c := range s.Children {
			// A tab in a folder is a tab of its own, read by its own id, as Exilence does (the
			// parent/child path is only for a tab's sub-tabs, like a map stash's: stashItems).
			c.Folder = s.Name
			if c.Metadata.Colour == "" {
				c.Metadata.Colour = s.Metadata.Colour
			}
			tabs = append(tabs, c)
		}
	}
	return tabs, nil
}

type mapCount struct {
	Section string `json:"section"`
	Name    string `json:"name"`
	Count   int    `json:"count"`
}

// stashItems reads a tab: its items, and its sub-tabs' (a Unique stash's: read one by one, as Exilence does).
// A map stash's sub-tabs aren't read: the one read lists how many maps of each tier they hold, which is how
// Wealthy Exile values a map stash too (each tier at a typical map's price).
func (h *Hub) stashItems(ctx context.Context, league string, tab gggStash, onWait func(time.Duration)) ([]json.RawMessage, []mapCount, int, error) {
	reads := 1
	body, err := h.gggGet(ctx, "stash/"+url.PathEscape(league)+"/"+url.PathEscape(tab.ID), onWait)
	if err != nil {
		return nil, nil, reads, err
	}
	var got struct {
		Stash gggStash `json:"stash"`
	}
	if err := json.Unmarshal(body, &got); err != nil {
		return nil, nil, reads, err
	}
	s := got.Stash
	items := s.Items
	if s.Type == "MapStash" || tab.Type == "MapStash" {
		var maps []mapCount
		for _, c := range s.Children {
			if c.Metadata.Items > 0 && c.Metadata.Map.Name != "" {
				maps = append(maps, mapCount{c.Metadata.Map.Section, c.Metadata.Map.Name, c.Metadata.Items})
			}
		}
		return items, maps, reads, nil
	}
	for _, c := range s.Children { // children Exilence fetches one by one
		if len(c.Items) > 0 {
			items = append(items, c.Items...)
			continue
		}
		reads++
		body, err := h.gggGet(ctx, "stash/"+url.PathEscape(league)+"/"+url.PathEscape(tab.ID)+"/"+url.PathEscape(c.ID), onWait)
		if err != nil {
			return nil, nil, reads, err
		}
		var child struct {
			Stash gggStash `json:"stash"`
		}
		json.Unmarshal(body, &child)
		for _, cc := range append([]gggStash{child.Stash}, child.Stash.Children...) {
			items = append(items, cc.Items...)
		}
	}
	return items, nil, reads, nil
}

// ---- snapshots ---------------------------------------------------------------------------------

type wealthRow struct {
	Name      string   `json:"name"`
	TypeLine  string   `json:"typeLine"`
	Icon      string   `json:"icon"`
	FrameType int      `json:"frameType"`
	Tier      int      `json:"tier"`
	Links     int      `json:"links"`
	Level     int      `json:"level"`
	Quality   int      `json:"quality"`
	Corrupted bool     `json:"corrupted"`
	Variant   string   `json:"variant"`
	Stack     int      `json:"stack"`
	Unit      float64  `json:"unit"`
	Total     float64  `json:"total"`
	Trend     *float64 `json:"trend"`
	Listings  *int     `json:"listings"`
	Category  string   `json:"category,omitempty"` // poe.ninja's: currency, fragments, divination-cards…
	Tab       string   `json:"tab,omitempty"`
	Key       string   `json:"key"` // the same item (base, tier, links, level, quality…) across tabs and snapshots
}

type wealthSnapshot struct {
	At     time.Time          `json:"at"`
	League string             `json:"league"`
	Total  float64            `json:"total"`  // chaos
	Divine float64            `json:"divine"` // chaos per Divine Orb
	Tabs   []wealthTab        `json:"tabs"`
	Values map[string]float64 `json:"values"`         // tab id → chaos
	Rows   []wealthRow        `json:"rows"`           // every priced stack, all tabs merged, most valuable first
	Left   float64            `json:"left,omitempty"` // chaos left out: the items you took out of the totals
	Items  int                `json:"items"`
}

type wealthPoint struct {
	T int64              `json:"t"` // unix seconds
	C float64            `json:"c"` // chaos
	D float64            `json:"d"` // chaos per divine
	V map[string]float64 `json:"v,omitempty"`
}

func (h *Hub) takeSnapshot(ctx context.Context, pack string) error {
	st := h.wealthOf(pack)
	st.mu.Lock()
	if st.busy {
		st.mu.Unlock()
		return errors.New("a snapshot is already running")
	}
	st.busy, st.err, st.progress, st.last = true, "", "Reading your stash tabs", time.Now()
	st.mu.Unlock()
	h.broadcast(pack, "wealth", map[string]any{"busy": true, "progress": st.progress})
	err := h.snapshot(ctx, pack, func(p string, till time.Time) {
		st.mu.Lock()
		st.progress, st.waitTill = p, till
		st.mu.Unlock()
		ev := map[string]any{"busy": true, "progress": p}
		if !till.IsZero() {
			ev["waitUntil"] = till
		}
		h.broadcast(pack, "wealth", ev)
	})
	st.mu.Lock()
	st.busy, st.progress, st.waitTill = false, "", time.Time{}
	if err != nil {
		st.err = err.Error()
	}
	st.mu.Unlock()
	if err != nil {
		log.Printf("wealth %s: %v", pack, err)
		h.broadcast(pack, "wealth", map[string]any{"busy": false, "error": err.Error(), "signedIn": !errors.Is(err, errNotSignedIn)})
	} else {
		h.broadcast(pack, "wealth", map[string]any{"busy": false, "updated": true})
	}
	return err
}

func (h *Hub) snapshot(ctx context.Context, pack string, progress func(string, time.Time)) error {
	set := h.wealthSettings(pack)
	if set.League == "" {
		return errors.New("choose a league first")
	}
	step := "Reading your stash tabs"
	waiting := func(d time.Duration) {
		progress(step, time.Now().Add(d))
	}
	tabs, err := h.stashTabs(ctx, set.League, waiting)
	if err != nil {
		return err
	}
	cache := h.wealthCache(pack, set.League)
	chosen := chosenTabs(tabs, set, cache)
	if len(chosen) == 0 {
		return errors.New("no stash tabs chosen")
	}
	heavyFor := time.Duration(cmp.Or(set.Heavy, wealthHeavyMinutes)) * time.Minute
	type tabReq struct {
		ID    string            `json:"id"`
		Items []json.RawMessage `json:"items"`
		Maps  []mapCount        `json:"maps,omitempty"`
	}
	req := struct {
		Cmd     string          `json:"cmd"`
		League  string          `json:"league"`
		Tabs    []tabReq        `json:"tabs"`
		Options json.RawMessage `json:"options,omitempty"`
	}{Cmd: "price", League: set.League, Options: set.Options}
	items, reads, carried := 0, 0, 0
	readAt := map[string]time.Time{}
	for i, t := range chosen {
		cost, _ := tabCost(t, cache)
		// A heavy tab read lately: its items again, priced afresh, without reading it.
		if c, ok := cache[t.ID]; ok && cost > 1 && c.Items != nil && time.Since(c.At) < heavyFor {
			items += len(c.Items)
			carried++
			readAt[t.ID] = c.At
			req.Tabs = append(req.Tabs, tabReq{ID: t.ID, Items: c.Items})
			continue
		}
		step = fmt.Sprintf("Tab %d of %d: %s", i+1, len(chosen), t.Name)
		progress(step, time.Time{})
		its, maps, n, err := h.stashItems(ctx, set.League, t, waiting)
		reads += n
		if err != nil {
			return fmt.Errorf("tab %s: %w", t.Name, err)
		}
		now := time.Now()
		c := wealthCached{At: now, Reads: n}
		if n > 1 {
			c.Items = its
		}
		cache[t.ID] = c
		readAt[t.ID] = now
		items += len(its)
		for _, m := range maps {
			items += m.Count
		}
		req.Tabs = append(req.Tabs, tabReq{ID: t.ID, Items: its, Maps: maps})
	}
	if err := h.storeWrite(pack, "wealth-cache-"+storeSafe(set.League), cache); err != nil {
		return err
	}
	progress("Pricing with poe.ninja", time.Time{})
	raw, err := h.wealthWorker().call(ctx, req, 3*time.Minute)
	if err != nil {
		return err
	}
	var priced struct {
		Total  float64 `json:"total"`
		Divine float64 `json:"divine"`
		Tabs   []struct {
			ID    string      `json:"id"`
			Value float64     `json:"value"`
			Rows  []wealthRow `json:"rows"`
		} `json:"tabs"`
	}
	if err := json.Unmarshal(raw, &priced); err != nil {
		return err
	}
	snap := wealthSnapshot{At: time.Now(), League: set.League, Divine: priced.Divine, Values: map[string]float64{}, Items: items}
	merged := map[string]*wealthRow{}
	for _, pt := range priced.Tabs {
		value := pt.Value
		for _, r := range pt.Rows {
			key := fmt.Sprintf("%s|%s|%d|%d|%d|%d|%v|%s", r.Name, r.TypeLine, r.Tier, r.Links, r.Level, r.Quality, r.Corrupted, r.Variant)
			if slices.Contains(set.Ignore, key) {
				value -= r.Total
				snap.Left += r.Total
			}
			if m := merged[key]; m != nil {
				m.Stack += r.Stack
				m.Total += r.Total
				continue
			}
			row := r
			row.Tab, row.Key = pt.ID, key
			merged[key] = &row
		}
		snap.Values[pt.ID] = value
		snap.Total += value
	}
	for _, r := range merged {
		snap.Rows = append(snap.Rows, *r)
	}
	sort.Slice(snap.Rows, func(i, j int) bool { return snap.Rows[i].Total > snap.Rows[j].Total })
	for _, t := range chosen {
		at := readAt[t.ID]
		cost, guess := tabCost(t, cache)
		snap.Tabs = append(snap.Tabs, wealthTab{ID: t.ID, Name: t.Name, Type: t.Type, Colour: t.Metadata.Colour, Folder: t.Folder, Index: t.Index,
			Selected: true, Reads: cost, Guess: guess, ReadAt: &at})
	}
	if err := h.storeWrite(pack, "wealth-latest", snap); err != nil {
		return err
	}
	key := "wealth-history-" + storeSafe(set.League)
	var hist []wealthPoint
	h.storeRead(pack, key, &hist)
	hist = append(hist, wealthPoint{T: snap.At.Unix(), C: snap.Total, D: snap.Divine, V: snap.Values})
	if len(hist) > wealthHistoryMax {
		hist = hist[len(hist)-wealthHistoryMax:]
	}
	log.Printf("wealth %s: %s %.0fc (%.1f div) in %d tabs (%d reads, %d kept from earlier), %d items", pack, set.League, snap.Total, snap.Total/max(snap.Divine, 1), len(chosen), reads, carried, items)
	return h.storeWrite(pack, key, hist)
}

// storeSafe: a league name as a store key's tail ("Hardcore Covens" → "hardcore-covens").
func storeSafe(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(s) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
		case b.Len() > 0 && !strings.HasSuffix(b.String(), "-"):
			b.WriteByte('-')
		}
	}
	out := strings.Trim(b.String(), "-")
	if len(out) > 40 {
		out = out[:40]
	}
	if out == "" {
		out = "league"
	}
	return out
}

// wealthLoop: automatic snapshots while a pack's game runs.
func (h *Hub) wealthLoop(ctx context.Context) {
	tick := time.NewTicker(30 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		if h.gggService().token() == nil {
			continue
		}
		h.mu.Lock()
		var due []string
		for id, p := range h.packs {
			if _, running := h.games[id]; running && slices.Contains(p.Services, "wealth") {
				due = append(due, id)
			}
		}
		h.mu.Unlock()
		for _, id := range due {
			set := h.wealthSettings(id)
			st := h.wealthOf(id)
			st.mu.Lock()
			wait := st.busy || time.Since(st.last) < time.Duration(set.Minutes)*time.Minute
			st.mu.Unlock()
			if wait || set.League == "" || (set.Auto != nil && !*set.Auto) {
				continue
			}
			go h.takeSnapshot(ctx, id)
		}
	}
}

// ---- HTTP ----------------------------------------------------------------------------------------

func (h *Hub) wealthPack(w http.ResponseWriter, r *http.Request) *Pack {
	p := h.pack(w, r)
	if p != nil && !(slices.Contains(p.Services, "wealth") && slices.Contains(p.Services, "ggg")) {
		writeJSON(w, 403, map[string]string{"error": "the pack didn't declare the wealth and ggg services"})
		return nil
	}
	return p
}

func (h *Hub) wealthStatus(w http.ResponseWriter, r *http.Request) {
	p := h.wealthPack(w, r)
	if p == nil {
		return
	}
	st := h.wealthOf(p.ID)
	set := h.wealthSettings(p.ID)
	st.mu.Lock()
	out := map[string]any{"busy": st.busy, "progress": st.progress, "error": st.err, "minutes": set.Minutes,
		"waitUntil": nilIfZero(st.waitTill),
		"signedIn":  h.gggService().token() != nil, "worker": findWealthWorker() != ""}
	if !st.last.IsZero() {
		out["last"] = st.last
		out["next"] = st.last.Add(time.Duration(set.Minutes) * time.Minute)
	}
	st.mu.Unlock()
	writeJSON(w, 200, out)
}

func (h *Hub) wealthSnapshotNow(w http.ResponseWriter, r *http.Request) {
	p := h.wealthPack(w, r)
	if p == nil {
		return
	}
	st := h.wealthOf(p.ID)
	st.mu.Lock()
	busy, recent := st.busy, time.Since(st.last) < time.Minute
	st.mu.Unlock()
	switch {
	case busy:
		writeJSON(w, 409, map[string]string{"error": "a snapshot is already running"})
	case recent:
		writeJSON(w, 429, map[string]string{"error": "one a minute at most: Path of Exile's limits are shared with the website"})
	default:
		go h.takeSnapshot(context.Background(), p.ID)
		writeJSON(w, 202, map[string]bool{"started": true})
	}
}

func (h *Hub) wealthTabs(w http.ResponseWriter, r *http.Request) {
	p := h.wealthPack(w, r)
	if p == nil {
		return
	}
	set := h.wealthSettings(p.ID)
	league := r.URL.Query().Get("league")
	if league == "" {
		league = set.League
	}
	tabs, err := h.stashTabs(r.Context(), league, nil)
	if err != nil {
		status := 502
		if errors.Is(err, errNotSignedIn) {
			status = 401
		}
		writeJSON(w, status, map[string]string{"error": err.Error()})
		return
	}
	cache := h.wealthCache(p.ID, league)
	chosen := chosenTabs(tabs, set, cache)
	out := []wealthTab{}
	for _, t := range tabs {
		reads, guess := tabCost(t, cache)
		out = append(out, wealthTab{ID: t.ID, Name: t.Name, Type: t.Type, Colour: t.Metadata.Colour, Folder: t.Folder, Index: t.Index,
			Selected: slices.ContainsFunc(chosen, func(c gggStash) bool { return c.ID == t.ID }), Reads: reads, Guess: guess})
	}
	writeJSON(w, 200, out)
}

func (h *Hub) wealthLeagues(w http.ResponseWriter, r *http.Request) {
	if p := h.wealthPack(w, r); p == nil {
		return
	}
	raw, err := h.wealthWorker().call(r.Context(), map[string]string{"cmd": "leagues"}, time.Minute)
	if err != nil {
		writeJSON(w, 502, map[string]string{"error": err.Error()})
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Write(raw)
}

func nilIfZero(t time.Time) any {
	if t.IsZero() {
		return nil
	}
	return t
}
