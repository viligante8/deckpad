package main

// The hub runs on the Mac, the computer the Deck is plugged into. It
//   - accepts agents (the gaming PC's, and its own for games on the Mac) and sends them what to watch
//   - serves each pack's page to the Deck over the cable, with a live event stream (SSE)
//   - fetches the web sites a pack declares, for the Deck, which has no internet of its own
//   - keeps a little storage per pack, and forwards macro keys to the Deck's USB keyboard
//   - shows the running game's pack on the Deck's screen

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	_ "embed"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"io/fs"
	"log"
	"maps"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

//go:embed sdk/deckpad.js
var sdkJS []byte

const (
	maxLogLines  = 20000
	maxStoreSize = 2 << 20
	maxFetchBody = 16 << 20
	cableNet     = "192.168.77.0/24"
)

type HubOptions struct {
	PackDirs   []string
	DataDir    string
	DeckURL    string // the Deck's daemon, over the cable
	SelfURL    string // how the Deck reaches this hub
	ForcePack  string // always show this pack (development)
	SimLogs    map[string]string
	LocalAgent bool
	PoBDir     string // Path of Building for PoE 1 (a checkout); empty: look in the usual places (pob.go)
	PoB2Dir    string // Path of Building for PoE 2
}

type agentConn struct {
	host, os string
	running  []Running
	out      chan Msg
}

type sseClient struct {
	ch   chan []byte
	done chan struct{}
	once sync.Once
}

func (c *sseClient) close() { c.once.Do(func() { close(c.done) }) }

type clipEvent struct {
	Text string    `json:"text"`
	At   time.Time `json:"at"`
}

type Hub struct {
	opt HubOptions

	mu         sync.Mutex
	packs      map[string]*Pack
	agents     map[*agentConn]bool
	games      map[string]Running
	logs       map[string][]string
	logFile    map[string]string
	clients    map[string]map[*sseClient]bool
	clip       map[string]clipEvent
	active     string
	deckKick   chan struct{}
	pressID    int64
	pressed    map[int64]chan Msg      // press and files answers the HTTP handlers wait for
	pobs       map[string]*PoB         // the pob service, per game
	ggg        *GGG                    // the ggg service: Path of Exile's API with your sign-in (ggg.go)
	poeLim     *gggLimiter             // the gate's limiter: every request to *.pathofexile.com (poegate.go)
	wealth     map[string]*wealthState // the wealth service, per pack (wealth.go)
	wealthProc *wealthWorker
	ninjaCache *ninjaCache // poe.ninja, cached (ninjacache.go)
}

func newHub(opt HubOptions) *Hub {
	h := &Hub{opt: opt, agents: map[*agentConn]bool{}, games: map[string]Running{}, logs: map[string][]string{},
		logFile: map[string]string{}, clients: map[string]map[*sseClient]bool{}, clip: map[string]clipEvent{},
		deckKick: make(chan struct{}, 1), pressed: map[int64]chan Msg{}}
	h.reload()
	h.active = opt.ForcePack
	return h
}

func (h *Hub) reload() {
	packs, errs := loadPacks(h.opt.PackDirs)
	for _, err := range errs {
		log.Printf("hub: skipping a pack: %v", err)
	}
	h.mu.Lock()
	h.packs = packs
	agents := make([]*agentConn, 0, len(h.agents))
	for a := range h.agents {
		agents = append(agents, a)
	}
	h.mu.Unlock()
	log.Printf("hub: packs: %s", strings.Join(sortedIDs(packs), ", "))
	for _, a := range agents {
		h.sendWatch(a)
	}
}

func (h *Hub) watchSpecs() []WatchSpec {
	h.mu.Lock()
	defer h.mu.Unlock()
	var specs []WatchSpec
	for _, id := range sortedIDs(h.packs) {
		p := h.packs[id]
		specs = append(specs, WatchSpec{Pack: p.ID, Detect: p.Detect, Tail: p.Tail, Clipboard: p.Clipboard, Press: p.Press, Paste: p.Paste, Files: p.Files})
	}
	return specs
}

func (h *Hub) sendWatch(a *agentConn) {
	select {
	case a.out <- Msg{T: "watch", Watch: h.watchSpecs()}:
	default:
	}
}

func (h *Hub) Run(ctx context.Context) error {
	if _, created, err := hubPairing(); err != nil {
		return fmt.Errorf("pairing code: %w", err)
	} else if created {
		log.Printf("hub: made a pairing code for agents (%s): `deckhost pair` shows it", pairingPath())
	}
	tlsConf, err := hubTLS()
	if err != nil {
		return err
	}
	ln, err := net.Listen("tcp", fmt.Sprintf(":%d", AgentPort))
	if err != nil {
		return fmt.Errorf("agents port %d: %w", AgentPort, err)
	}
	ln = tls.NewListener(ln, tlsConf)
	go func() { <-ctx.Done(); ln.Close() }()
	go h.acceptAgents(ln)
	go h.announce(ctx)
	go h.deckLoop(ctx)
	go h.runProxy(ctx)
	go h.wealthLoop(ctx)
	for pack, file := range h.opt.SimLogs {
		go h.simulate(ctx, pack, file)
	}
	if h.opt.LocalAgent {
		deckKeysURL = h.opt.DeckURL + "/api/keys" // its presses can go through the Deck's keyboard
		go runAgent(ctx, fmt.Sprintf("127.0.0.1:%d", AgentPort))
	}
	h.warmServices(ctx)
	srv := &http.Server{Addr: fmt.Sprintf(":%d", HTTPPort), Handler: h.routes(), ReadHeaderTimeout: 10 * time.Second}
	go func() { <-ctx.Done(); srv.Close() }()
	log.Printf("hub: DeckPad host %s: packs on http://127.0.0.1:%d (the Deck uses %s), agents on :%d", Version, HTTPPort, h.opt.SelfURL, AgentPort)
	if err := srv.ListenAndServe(); err != http.ErrServerClosed {
		return err
	}
	return nil
}

// ---- agents ----------------------------------------------------------------------------------

func (h *Hub) acceptAgents(ln net.Listener) {
	for {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		go h.serveAgent(conn)
	}
}

func (h *Hub) serveAgent(conn net.Conn) {
	defer conn.Close()
	tc, ok := conn.(*tls.Conn)
	if !ok {
		return
	}
	sc := bufio.NewScanner(conn)
	sc.Buffer(make([]byte, 64<<10), 16<<20)
	code, err := readPairing() // read each time, so a new code (deckhost pair --new) needs no restart
	if err != nil {
		log.Printf("hub: agent from %s: pairing code: %v", conn.RemoteAddr(), err)
		return
	}
	hello, err := hubAuth(tc, sc, code)
	if err != nil {
		log.Printf("hub: agent from %s refused: %v", conn.RemoteAddr(), err)
		return
	}
	a := &agentConn{host: hello.Host, os: hello.OS, out: make(chan Msg, 8)}
	done := make(chan struct{})
	defer close(done)
	go func() {
		enc := json.NewEncoder(conn)
		for {
			select {
			case <-done:
				return
			case m := <-a.out:
				conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
				if enc.Encode(m) != nil {
					conn.Close()
					return
				}
			}
		}
	}()
	h.mu.Lock()
	h.agents[a] = true
	h.mu.Unlock()
	log.Printf("hub: agent %s (%s, %s) connected from %s", a.host, a.os, hello.Version, conn.RemoteAddr())
	h.sendWatch(a)
	for sc.Scan() {
		var m Msg
		if json.Unmarshal(sc.Bytes(), &m) != nil {
			continue
		}
		h.ingest(a, m)
	}
	log.Printf("hub: agent %s disconnected", a.host)
	h.mu.Lock()
	delete(h.agents, a)
	h.mu.Unlock()
	h.updateGames()
}

func (h *Hub) ingest(a *agentConn, m Msg) {
	switch m.T {
	case "games":
		for i := range m.Running {
			m.Running[i].Host = a.host
		}
		h.mu.Lock()
		a.running = m.Running
		h.mu.Unlock()
		h.updateGames()
	case "log":
		h.mu.Lock()
		if _, ok := h.packs[m.Pack]; !ok {
			h.mu.Unlock()
			return
		}
		if m.Backlog {
			h.logs[m.Pack] = nil
		}
		buf := append(h.logs[m.Pack], m.Lines...)
		if len(buf) > maxLogLines {
			buf = append([]string(nil), buf[len(buf)-maxLogLines:]...)
		}
		h.logs[m.Pack] = buf
		h.logFile[m.Pack] = m.File
		h.mu.Unlock()
		h.broadcast(m.Pack, "log", map[string]any{"file": m.File, "lines": nonNil(m.Lines), "backlog": m.Backlog})
	case "press", "files":
		h.mu.Lock()
		ch := h.pressed[m.ID]
		h.mu.Unlock()
		if ch != nil {
			select {
			case ch <- m:
			default:
			}
		}
	case "clipboard":
		ev := clipEvent{Text: m.Text, At: time.Now()}
		h.mu.Lock()
		h.clip[m.Pack] = ev
		h.mu.Unlock()
		h.broadcast(m.Pack, "clipboard", ev)
	}
}

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// updateGames merges every agent's view, tells the packs, and picks the pack to show.
func (h *Hub) updateGames() {
	h.mu.Lock()
	games := map[string]Running{}
	for a := range h.agents {
		for _, r := range a.running {
			if prev, ok := games[r.Pack]; !ok || (r.Foreground && !prev.Foreground) {
				games[r.Pack] = r
			}
		}
	}
	changed := map[string]bool{}
	for id := range h.packs {
		old, wasOK := h.games[id]
		cur, isOK := games[id]
		if wasOK != isOK || old != cur {
			changed[id] = true
		}
	}
	h.games = games
	active := h.active
	if h.opt.ForcePack == "" {
		var fg, any []string
		for id, r := range games {
			any = append(any, id)
			if r.Foreground {
				fg = append(fg, id)
			}
		}
		sort.Strings(fg)
		sort.Strings(any)
		switch {
		case len(fg) > 0:
			active = fg[0]
		case len(any) > 0 && (active == "" || games[active].Pack == ""):
			active = any[0]
		} // nothing running: keep showing the last pack
	}
	switched := active != h.active
	h.active = active
	h.mu.Unlock()

	for id := range changed {
		h.broadcast(id, "game", h.gameState(id))
	}
	if switched {
		log.Printf("hub: showing the %s pack on the Deck", active)
		h.kickDeck()
	}
}

func (h *Hub) gameState(id string) map[string]any {
	h.mu.Lock()
	defer h.mu.Unlock()
	r, ok := h.games[id]
	if !ok {
		return map[string]any{"running": false}
	}
	return map[string]any{"running": true, "variant": r.Variant, "foreground": r.Foreground, "host": r.Host, "exe": r.Exe}
}

// simulate pretends a game is running in front and tails a local file as its log (development).
func (h *Hub) simulate(ctx context.Context, pack, file string) {
	a := &agentConn{host: "simulated", os: "sim", out: make(chan Msg, 8)}
	h.mu.Lock()
	h.agents[a] = true
	h.mu.Unlock()
	h.ingest(a, Msg{T: "games", Running: []Running{{Pack: pack, Variant: os.Getenv("DECKPAD_SIM_VARIANT"), Exe: file, Foreground: true}}})
	err := tailFile(ctx, file, func(lines []string, backlog bool) {
		h.ingest(a, Msg{T: "log", Pack: pack, File: filepath.Base(file), Lines: lines, Backlog: backlog})
	})
	if err != nil {
		log.Printf("hub: simulating %s: %v", pack, err)
	}
}

// announce broadcasts the agent port on every LAN, so the agent on the gaming PC finds the hub.
func (h *Hub) announce(ctx context.Context) {
	conn, err := net.ListenUDP("udp4", nil)
	if err != nil {
		log.Printf("hub: no discovery broadcasts: %v", err)
		return
	}
	defer conn.Close()
	msg, _ := json.Marshal(map[string]any{"deckpad": "hub", "port": AgentPort, "version": Version})
	_, cable, _ := net.ParseCIDR(cableNet)
	for ctx.Err() == nil {
		ifaces, _ := net.Interfaces()
		for _, ifc := range ifaces {
			if ifc.Flags&net.FlagUp == 0 || ifc.Flags&net.FlagBroadcast == 0 || ifc.Flags&net.FlagLoopback != 0 {
				continue
			}
			addrs, _ := ifc.Addrs()
			for _, ad := range addrs {
				ipn, ok := ad.(*net.IPNet)
				if !ok || ipn.IP.To4() == nil || cable.Contains(ipn.IP) {
					continue
				}
				ip, mask := ipn.IP.To4(), ipn.Mask
				if len(mask) == 16 {
					mask = mask[12:]
				}
				bcast := make(net.IP, 4)
				for i := range bcast {
					bcast[i] = ip[i] | ^mask[i]
				}
				conn.WriteToUDP(msg, &net.UDPAddr{IP: bcast, Port: DiscoverUDP})
			}
		}
		sleep(ctx, 2*time.Second)
	}
}

// ---- the Deck --------------------------------------------------------------------------------

func (h *Hub) kickDeck() {
	select {
	case h.deckKick <- struct{}{}:
	default:
	}
}

// deckLoop keeps the Deck's screen on the active pack, also after the Deck's daemon restarts.
func (h *Hub) deckLoop(ctx context.Context) {
	client := &http.Client{Timeout: 2 * time.Second}
	lastErr := "-"
	for ctx.Err() == nil {
		h.mu.Lock()
		active := h.active
		h.mu.Unlock()
		if active != "" {
			h.mu.Lock()
			var buttons map[string]string
			dir := ""
			if p := h.packs[active]; p != nil {
				buttons, dir = p.Buttons, p.Dir
			}
			h.mu.Unlock()
			// The pack's newest file time is in the URL: edit a pack and the Deck reloads it.
			want := h.opt.SelfURL + "/packs/" + active + "/?v=" + packStamp(dir)
			err := h.ensureDeckShows(client, want, buttons)
			msg := ""
			if err != nil {
				msg = err.Error()
			}
			if msg != lastErr {
				if msg != "" {
					log.Printf("hub: the Deck: %s", msg)
				} else {
					log.Printf("hub: the Deck shows %s", want)
				}
				lastErr = msg
			}
		}
		select {
		case <-ctx.Done():
		case <-h.deckKick:
		case <-time.After(3 * time.Second):
		}
	}
}

// packStamp: the newest modification time among a pack's files, short.
func packStamp(dir string) string {
	var newest int64
	filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			if info, err := d.Info(); err == nil && info.ModTime().UnixMilli() > newest {
				newest = info.ModTime().UnixMilli()
			}
		}
		return nil
	})
	return strconv.FormatInt(newest/1000, 36)
}

// ensureDeckShows puts the pack on the Deck's screen, and lends it the buttons it asks for.
func (h *Hub) ensureDeckShows(client *http.Client, want string, buttons map[string]string) error {
	resp, err := client.Get(h.opt.DeckURL + "/api/info")
	if err != nil {
		return fmt.Errorf("not reachable (%v)", err)
	}
	var info struct {
		Screen struct {
			Companion struct {
				URL     *string           `json:"url"`
				Buttons map[string]string `json:"buttons"`
			} `json:"companion"`
		} `json:"screen"`
	}
	err = json.NewDecoder(resp.Body).Decode(&info)
	resp.Body.Close()
	if err != nil {
		return err
	}
	if buttons == nil {
		buttons = map[string]string{}
	}
	c := info.Screen.Companion
	if c.URL != nil && *c.URL == want && maps.Equal(c.Buttons, buttons) {
		return nil
	}
	body, _ := json.Marshal(map[string]any{"url": want, "title": nil, "cards": []any{}, "text": nil, "buttons": buttons})
	resp, err = client.Post(h.opt.DeckURL+"/api/screen", "application/json", bytes.NewReader(body))
	if err != nil {
		return err
	}
	resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("screen push: %s", resp.Status)
	}
	return nil
}

// ---- HTTP: pages, events, fetch, store, keys ------------------------------------------------

func (h *Hub) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", h.index)
	mux.HandleFunc("GET /sdk/deckpad.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Write(sdkJS)
	})
	mux.HandleFunc("GET /packs/{id}", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/packs/"+r.PathValue("id")+"/", http.StatusFound)
	})
	mux.HandleFunc("GET /packs/{id}/{path...}", h.packFile)
	mux.HandleFunc("GET /sites", h.sites)
	mux.HandleFunc("GET /ninja/{path...}", h.ninjaRoute)
	mux.HandleFunc("GET /poere-data/{path...}", h.poereData)
	mux.HandleFunc("GET /internal/poe", h.poeInternal)
	mux.HandleFunc("POST /internal/poe", h.poeInternal)
	mux.HandleFunc("POST /deck/clipboard", h.deckClipboard)
	mux.HandleFunc("GET /ggg/signin", h.gggSignin)
	mux.HandleFunc("GET /ggg/callback", h.gggCallback)
	mux.HandleFunc("GET /api/packs/{id}/ggg/status", h.gggStatus)
	mux.HandleFunc("GET /api/packs/{id}/ggg/api/{path...}", h.gggAPI)
	mux.HandleFunc("GET /api/packs/{id}/wealth/status", h.wealthStatus)
	mux.HandleFunc("POST /api/packs/{id}/wealth/snapshot", h.wealthSnapshotNow)
	mux.HandleFunc("GET /api/packs/{id}/wealth/tabs", h.wealthTabs)
	mux.HandleFunc("GET /api/packs/{id}/wealth/leagues", h.wealthLeagues)
	mux.HandleFunc("GET /api/packs", h.listPacks)
	mux.HandleFunc("GET /api/packs/{id}/events", h.events)
	mux.HandleFunc("POST /api/packs/{id}/fetch", h.fetch)
	mux.HandleFunc("POST /api/packs/{id}/keys", h.keys)
	mux.HandleFunc("POST /api/packs/{id}/press", h.press)
	mux.HandleFunc("POST /api/packs/{id}/paste", h.press)
	mux.HandleFunc("POST /api/packs/{id}/show", h.show)
	mux.HandleFunc("GET /api/packs/{id}/files/{root}", h.files)
	mux.HandleFunc("GET /api/packs/{id}/files/{root}/{path...}", h.files)
	mux.HandleFunc("POST /api/packs/{id}/pob/{cmd}", h.pob)
	mux.HandleFunc("GET /api/packs/{id}/store/{key}", h.storeGet)
	mux.HandleFunc("PUT /api/packs/{id}/store/{key}", h.storePut)
	mux.HandleFunc("POST /api/packs/{id}/clipboard", func(w http.ResponseWriter, r *http.Request) {
		// Development: hand the pack text as if it were copied in the game.
		p := h.pack(w, r)
		if p == nil {
			return
		}
		text, _ := io.ReadAll(io.LimitReader(r.Body, 64<<10))
		h.ingest(&agentConn{host: "dev"}, Msg{T: "clipboard", Pack: p.ID, Text: string(text)})
		writeJSON(w, 200, map[string]bool{"ok": true})
	})
	mux.HandleFunc("POST /api/reload", func(w http.ResponseWriter, r *http.Request) {
		h.reload()
		h.listPacks(w, r)
	})
	return onlyLocal(mux)
}

// onlyLocal: the pages and the fetch proxy are for this Mac and the Deck on the cable, not the LAN.
func onlyLocal(next http.Handler) http.Handler {
	_, cable, _ := net.ParseCIDR(cableNet)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, _ := net.SplitHostPort(r.RemoteAddr)
		ip := net.ParseIP(host)
		if ip == nil || !(ip.IsLoopback() || cable.Contains(ip)) {
			http.Error(w, "DeckPad hub: only this Mac and the Deck on the cable", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (h *Hub) pack(w http.ResponseWriter, r *http.Request) *Pack {
	h.mu.Lock()
	p := h.packs[r.PathValue("id")]
	h.mu.Unlock()
	if p == nil {
		http.Error(w, "no such pack", http.StatusNotFound)
	}
	return p
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func (h *Hub) index(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	ids := sortedIDs(h.packs)
	var b strings.Builder
	b.WriteString("<!doctype html><meta charset=utf-8><title>DeckPad packs</title><body style='font:16px system-ui;background:#111;color:#ddd;padding:24px'><h1>DeckPad packs</h1><ul>")
	for _, id := range ids {
		p := h.packs[id]
		state := ""
		if _, ok := h.games[id]; ok {
			state = " · running"
		}
		if id == h.active {
			state += " · on the Deck"
		}
		fmt.Fprintf(&b, "<li><a style='color:#6af' href='/packs/%s/'>%s</a> <small>%s%s</small></li>", id, html.EscapeString(p.Name), html.EscapeString(p.Version), state)
	}
	h.mu.Unlock()
	b.WriteString("</ul>")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Write([]byte(b.String()))
}

func (h *Hub) packFile(w http.ResponseWriter, r *http.Request) {
	p := h.pack(w, r)
	if p == nil {
		return
	}
	rel := r.PathValue("path")
	if rel == "" {
		rel = "index.html"
	}
	clean := filepath.Clean("/" + rel)
	full := filepath.Join(p.Dir, filepath.FromSlash(clean))
	if !strings.HasPrefix(full, filepath.Clean(p.Dir)+string(filepath.Separator)) {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	http.ServeFile(w, r, appFallback(filepath.Clean(p.Dir), full))
}

// appFallback: a page address inside a single-page app in a pack's subfolder (poe.re's /poere/maps) is
// no file, or a folder of its data named like the page: the app's index.html answers it, nearest first.
// Files (anything with an extension) and the pack's own root are served as they are.
func appFallback(root, full string) string {
	if filepath.Ext(full) != "" {
		return full
	}
	if st, err := os.Stat(full); err == nil && !st.IsDir() {
		return full
	} else if err == nil && fileExists(filepath.Join(full, "index.html")) {
		return full
	}
	for d := filepath.Dir(full); strings.HasPrefix(d, root+string(filepath.Separator)); d = filepath.Dir(d) {
		if fileExists(filepath.Join(d, "index.html")) {
			return filepath.Join(d, "index.html")
		}
	}
	return full
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func (h *Hub) listPacks(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	type entry struct {
		Manifest
		Running *Running `json:"running,omitempty"`
	}
	var list []entry
	for _, id := range sortedIDs(h.packs) {
		e := entry{Manifest: h.packs[id].Manifest}
		if g, ok := h.games[id]; ok {
			g := g
			e.Running = &g
		}
		list = append(list, e)
	}
	var agents []map[string]string
	for a := range h.agents {
		agents = append(agents, map[string]string{"host": a.host, "os": a.os})
	}
	active := h.active
	h.mu.Unlock()
	writeJSON(w, 200, map[string]any{"version": Version, "packs": list, "active": active, "agents": agents})
}

func (h *Hub) show(w http.ResponseWriter, r *http.Request) {
	p := h.pack(w, r)
	if p == nil {
		return
	}
	h.mu.Lock()
	h.active = p.ID
	h.mu.Unlock()
	h.kickDeck()
	writeJSON(w, 200, map[string]string{"active": p.ID})
}

// events: Server-Sent Events. First "hello" (the pack, the game, the last copied item), then
// the log history as one "log" with backlog, then "log", "clipboard" and "game" as they happen.
func (h *Hub) events(w http.ResponseWriter, r *http.Request) {
	p := h.pack(w, r)
	if p == nil {
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", 500)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	c := &sseClient{ch: make(chan []byte, 1024), done: make(chan struct{})}

	h.mu.Lock()
	if h.clients[p.ID] == nil {
		h.clients[p.ID] = map[*sseClient]bool{}
	}
	h.clients[p.ID][c] = true
	lines := append([]string(nil), h.logs[p.ID]...)
	file := h.logFile[p.ID]
	clip, hasClip := h.clip[p.ID]
	active := h.active == p.ID
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		delete(h.clients[p.ID], c)
		h.mu.Unlock()
	}()

	hello := map[string]any{"pack": p.Manifest, "game": h.gameState(p.ID), "active": active, "hub": Version}
	if hasClip {
		hello["clipboard"] = clip
	}
	writeEvent(w, "hello", hello)
	writeEvent(w, "log", map[string]any{"file": file, "lines": nonNil(lines), "backlog": true})
	flusher.Flush()

	ping := time.NewTicker(15 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-c.done:
			return // fell behind: the page reconnects and gets the whole history again
		case data := <-c.ch:
			w.Write(data)
			flusher.Flush()
		case <-ping.C:
			io.WriteString(w, ": ping\n\n")
			flusher.Flush()
		}
	}
}

func eventBytes(name string, v any) []byte {
	data, _ := json.Marshal(v)
	return []byte("event: " + name + "\ndata: " + string(data) + "\n\n")
}

func writeEvent(w io.Writer, name string, v any) { w.Write(eventBytes(name, v)) }

func (h *Hub) broadcast(pack, name string, v any) {
	data := eventBytes(name, v)
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.clients[pack] {
		select {
		case c.ch <- data:
		default:
			c.close()
		}
	}
}

var fetchClient = &http.Client{Timeout: 30 * time.Second}

type fetchRequest struct {
	URL     string            `json:"url"`
	Method  string            `json:"method"`
	Headers map[string]string `json:"headers"`
	Body    *string           `json:"body"`
}

var passHeaders = map[string]bool{"content-type": true, "accept": true, "accept-language": true}

// fetch performs a request for the pack, to a host it declared, and returns the response as is.
func (h *Hub) fetch(w http.ResponseWriter, r *http.Request) {
	p := h.pack(w, r)
	if p == nil {
		return
	}
	var req fetchRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		writeJSON(w, 400, map[string]string{"error": "expected {url, method, headers, body}"})
		return
	}
	u, err := url.Parse(req.URL)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") {
		writeJSON(w, 400, map[string]string{"error": "url must be http(s)"})
		return
	}
	if !p.allowedHost(u.Hostname()) {
		writeJSON(w, 403, map[string]string{"error": fmt.Sprintf("%s isn't in the pack's network list", u.Hostname())})
		return
	}
	method := strings.ToUpper(req.Method)
	if method == "" {
		method = "GET"
	}
	if method != "GET" && method != "POST" && method != "HEAD" {
		writeJSON(w, 400, map[string]string{"error": "method must be GET, POST or HEAD"})
		return
	}
	if isNinja(u, method) { // poe.ninja: cached on the Mac, as poe.ninja's headers allow (ninjacache.go)
		c := h.ninja()
		u.Scheme, u.Host = "https", "poe.ninja"
		a, err := c.get(r.Context(), c.base+u.RequestURI(), fmt.Sprintf("DeckPad/%s (pack %s)", Version, p.ID))
		if err != nil {
			writeJSON(w, 502, map[string]string{"error": err.Error()})
			return
		}
		a.write(w)
		return
	}
	var body io.Reader
	if req.Body != nil {
		body = strings.NewReader(*req.Body)
	}
	out, err := http.NewRequestWithContext(r.Context(), method, u.String(), body)
	if err != nil {
		writeJSON(w, 400, map[string]string{"error": err.Error()})
		return
	}
	for k, v := range req.Headers {
		if passHeaders[strings.ToLower(k)] {
			out.Header.Set(k, v)
		}
	}
	out.Header.Set("User-Agent", fmt.Sprintf("DeckPad/%s (pack %s)", Version, p.ID))
	if isPoEHost(u.Hostname()) { // Path of Exile's sites: through the gate (poegate.go)
		background := false // the pack says a request is one nobody tapped for
		for k, v := range req.Headers {
			if strings.EqualFold(k, "X-DeckPad-Background") && v == "1" {
				background = true
			}
		}
		h.fetchPoE(w, out, background)
		return
	}
	client := *fetchClient
	client.CheckRedirect = func(next *http.Request, via []*http.Request) error {
		if len(via) > 5 || !p.allowedHost(next.URL.Hostname()) {
			return http.ErrUseLastResponse
		}
		return nil
	}
	resp, err := client.Do(out)
	if err != nil {
		writeJSON(w, 502, map[string]string{"error": err.Error()})
		return
	}
	defer resp.Body.Close()
	for k, vs := range resp.Header {
		lk := strings.ToLower(k)
		if lk == "content-type" || lk == "retry-after" || strings.HasPrefix(lk, "x-rate-limit") {
			for _, v := range vs {
				w.Header().Add(k, v)
			}
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(resp.StatusCode)
	io.Copy(w, io.LimitReader(resp.Body, maxFetchBody))
}

// fetchPoE: a pack's request to Path of Exile's sites, through the gate; the answer as fetch gives it.
func (h *Hub) fetchPoE(w http.ResponseWriter, out *http.Request, background bool) {
	maxWait := 15 * time.Second
	if background {
		maxWait = 0
	}
	resp, err := h.poeDo(out.Context(), out, background, maxWait)
	if err != nil {
		if !writeRateWait(w, err) {
			writeJSON(w, 502, map[string]string{"error": err.Error()})
		}
		return
	}
	defer resp.Body.Close()
	for k, vs := range resp.Header {
		lk := strings.ToLower(k)
		if lk == "content-type" || lk == "retry-after" || strings.HasPrefix(lk, "x-rate-limit") {
			for _, v := range vs {
				w.Header().Add(k, v)
			}
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(resp.StatusCode)
	io.Copy(w, io.LimitReader(resp.Body, maxFetchBody))
}

func (h *Hub) keys(w http.ResponseWriter, r *http.Request) {
	if h.pack(w, r) == nil {
		return
	}
	var req struct {
		Keys string `json:"keys"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 8<<10)).Decode(&req); err != nil || req.Keys == "" {
		writeJSON(w, 400, map[string]string{"error": "expected {keys}"})
		return
	}
	body, _ := json.Marshal(map[string]string{"keys": req.Keys})
	resp, err := (&http.Client{Timeout: 3 * time.Second}).Post(h.opt.DeckURL+"/api/keys", "application/json", bytes.NewReader(body))
	if err != nil {
		writeJSON(w, 502, map[string]string{"error": "the Deck isn't reachable"})
		return
	}
	defer resp.Body.Close()
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(resp.StatusCode)
	io.Copy(w, resp.Body)
}

// press has the agent where the pack's game runs press a key chord there, one the pack declared, while
// the game is in front. It answers once the agent did (or why it didn't).
func (h *Hub) press(w http.ResponseWriter, r *http.Request) {
	p := h.pack(w, r)
	if p == nil {
		return
	}
	paste := strings.HasSuffix(r.URL.Path, "/paste")
	var req struct {
		Keys   string   `json:"keys"`
		Text   string   `json:"text"`
		Chords []string `json:"chords"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); err != nil || (!paste && req.Keys == "") || (paste && len(req.Chords) == 0) {
		writeJSON(w, 400, map[string]string{"error": "expected {keys}, or for paste {text, chords}"})
		return
	}
	msg := Msg{T: "press", Pack: p.ID, Keys: normChord(req.Keys)}
	if paste {
		if !p.Paste {
			writeJSON(w, 403, map[string]string{"error": "the pack didn't declare \"paste\""})
			return
		}
		msg = Msg{T: "paste", Pack: p.ID, Text: req.Text}
		for _, c := range req.Chords {
			msg.Chords = append(msg.Chords, normChord(c))
		}
	}
	for _, c := range append(msg.Chords, msg.Keys) {
		if c != "" && !slices.Contains(p.Press, c) {
			writeJSON(w, 403, map[string]string{"error": fmt.Sprintf("%q isn't in the pack's press list", c)})
			return
		}
	}
	h.mu.Lock()
	var agent *agentConn
	for a := range h.agents {
		for _, run := range a.running {
			if run.Pack == p.ID && (agent == nil || run.Foreground) {
				agent = a
			}
		}
	}
	h.pressID++
	id := h.pressID
	answer := make(chan Msg, 1)
	h.pressed[id] = answer
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		delete(h.pressed, id)
		h.mu.Unlock()
	}()
	if agent == nil {
		writeJSON(w, 409, map[string]string{"error": "the game isn't running"})
		return
	}
	msg.ID = id
	select {
	case agent.out <- msg:
	default:
		writeJSON(w, 503, map[string]string{"error": "the agent is busy"})
		return
	}
	select {
	case m := <-answer:
		if m.Error != "" {
			writeJSON(w, 409, map[string]string{"error": m.Error})
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true, "host": agent.host})
	case <-time.After(3 * time.Second):
		writeJSON(w, 504, map[string]string{"error": "the agent didn't answer"})
	case <-r.Context().Done():
	}
}

var storeKey = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)

func (h *Hub) storePath(w http.ResponseWriter, r *http.Request) string {
	p := h.pack(w, r)
	if p == nil {
		return ""
	}
	key := r.PathValue("key")
	if !storeKey.MatchString(key) {
		writeJSON(w, 400, map[string]string{"error": "keys are 1-64 lowercase letters, digits, - or _"})
		return ""
	}
	return filepath.Join(h.opt.DataDir, p.ID, key+".json")
}

func (h *Hub) storeGet(w http.ResponseWriter, r *http.Request) {
	path := h.storePath(w, r)
	if path == "" {
		return
	}
	data, err := os.ReadFile(path)
	if err != nil {
		writeJSON(w, 404, nil)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.Write(data)
}

func (h *Hub) storePut(w http.ResponseWriter, r *http.Request) {
	path := h.storePath(w, r)
	if path == "" {
		return
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, maxStoreSize+1))
	if err != nil || len(data) > maxStoreSize || !json.Valid(data) {
		writeJSON(w, 400, map[string]string{"error": fmt.Sprintf("expected JSON up to %d bytes", maxStoreSize)})
		return
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	// A temp file per write: two quick writes to one key (a page saving twice) mustn't share it.
	f, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".*.new")
	if err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	_, werr := f.Write(data)
	cerr := f.Close()
	os.Chmod(f.Name(), 0o644)
	if werr != nil || cerr != nil || os.Rename(f.Name(), path) != nil {
		os.Remove(f.Name())
		writeJSON(w, 500, map[string]string{"error": "could not save"})
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}
