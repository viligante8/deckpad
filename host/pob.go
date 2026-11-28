package main

// The "pob" hub service: Path of Building's own calculations for packs, headless on the Mac.
//
// A LuaJIT process runs pob/worker.lua inside a Path of Building checkout (PoB 1 for poe1, PoB 2
// for poe2), stays up, and answers JSON requests: import a character (PoB's account import),
// load a build (XML, a code or a link), switch sets, give the sheet, compare an item. Nothing of
// PoB is changed or ported; the worker only fills in what a headless PoB lacks.
//
//	POST /api/packs/{id}/pob/{cmd}?game=poe1   body: the request's fields   → the result, or {error}
//
// Two workers per game (?slot=): "me" (the default) holds your character, "guide" the build you follow,
// so both stay calculated at once: copied items compare against you while the Deck shows the guide, and
// the guide's tree can be compared with yours. Each remembers its last build (also on disk), so a
// restarted worker or hub has it back.

import (
	"bufio"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

//go:embed pob/worker.lua
var pobWorker []byte

var hubServices = []string{"pob", "ggg", "wealth"}

var pobCommands = []string{"import", "load", "select", "sheet", "compare", "decode", "refresh", "config"}

const pobReply = "\x1e"

// pobDirs: where to look for Path of Building, per game. --pob / --pob2 come first.
func pobDirs(game, flagDir string) []string {
	home, _ := os.UserHomeDir()
	name := "PathOfBuilding"
	if game == "poe2" {
		name = "PathOfBuilding-PoE2"
	}
	var dirs []string
	if flagDir != "" {
		dirs = append(dirs, flagDir)
	}
	return append(dirs, filepath.Join(home, ".deckpad", name), filepath.Join(home, "dev", name), filepath.Join(home, name))
}

func findLuaJIT() string {
	if p, err := exec.LookPath("luajit"); err == nil {
		return p
	}
	for _, p := range []string{"/opt/homebrew/bin/luajit", "/usr/local/bin/luajit"} {
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	return ""
}

type pobWorkerProc struct {
	cmd   *exec.Cmd
	in    io.WriteCloser
	lines chan string
	dead  chan struct{}
}

type PoB struct {
	game    string
	name    string // game, or game/slot for the guide worker (logs)
	dirs    []string
	dataDir string

	mu     sync.Mutex // one request at a time
	proc   *pobWorkerProc
	nextID int64
	last   json.RawMessage // the last import/load request, replayed after a restart
	lastAt time.Time
}

func newPoB(game, slot, flagDir, dataDir string) *PoB {
	name, dir := game, game
	if slot == "guide" {
		name, dir = game+"/guide", game+"-guide"
	}
	p := &PoB{game: game, name: name, dirs: pobDirs(game, flagDir), dataDir: filepath.Join(dataDir, "pob", dir)}
	if data, err := os.ReadFile(filepath.Join(p.dataDir, "last.json")); err == nil {
		p.last = data
	}
	return p
}

func (p *PoB) srcDir() string {
	for _, d := range p.dirs {
		if st, err := os.Stat(filepath.Join(d, "src", "HeadlessWrapper.lua")); err == nil && !st.IsDir() {
			return filepath.Join(d, "src")
		}
	}
	return ""
}

func (p *PoB) start() (*pobWorkerProc, error) {
	src := p.srcDir()
	if src == "" {
		return nil, fmt.Errorf("Path of Building isn't on this Mac (looked in %s)", strings.Join(p.dirs, ", "))
	}
	lj := findLuaJIT()
	if lj == "" {
		return nil, errors.New("LuaJIT isn't installed (brew install luajit)")
	}
	if err := os.MkdirAll(filepath.Join(p.dataDir, "user"), 0o755); err != nil {
		return nil, err
	}
	script := filepath.Join(p.dataDir, "worker.lua")
	if err := os.WriteFile(script, pobWorker, 0o644); err != nil {
		return nil, err
	}
	cmd := exec.Command(lj, script)
	cmd.Dir = src
	cmd.Env = append(os.Environ(), "DECKPAD_POB_USER="+filepath.Join(p.dataDir, "user")+"/",
		"DECKPAD_POE_GATE="+gateURL()) // pathofexile.com only through the gate (poegate.go)
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	cmd.Stderr = cmd.Stdout
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	w := &pobWorkerProc{cmd: cmd, in: in, lines: make(chan string, 4), dead: make(chan struct{})}
	go func() {
		defer close(w.dead)
		sc := bufio.NewScanner(out)
		sc.Buffer(make([]byte, 1<<20), 64<<20)
		for sc.Scan() {
			line := sc.Text()
			if strings.HasPrefix(line, pobReply) {
				w.lines <- line[len(pobReply):]
			} else if line != "" && !strings.HasPrefix(line, "Loading ") && !strings.HasPrefix(line, "Downloading page") {
				log.Printf("pob %s: %s", p.name, line)
			}
		}
		cmd.Wait()
	}()
	// The worker says it's ready once PoB has started (~7 s).
	select {
	case line := <-w.lines:
		var hello struct {
			Ready   bool   `json:"ready"`
			Version string `json:"version"`
			Error   string `json:"error"`
		}
		json.Unmarshal([]byte(line), &hello)
		if !hello.Ready {
			cmd.Process.Kill()
			return nil, fmt.Errorf("Path of Building didn't start: %s", hello.Error)
		}
		log.Printf("pob %s: Path of Building %s ready (%s)", p.name, hello.Version, src)
	case <-w.dead:
		return nil, errors.New("Path of Building quit while starting (see the hub log)")
	case <-time.After(90 * time.Second):
		cmd.Process.Kill()
		return nil, errors.New("Path of Building took too long to start")
	}
	return w, nil
}

// call sends one request and waits for its reply. Callers hold p.mu.
func (p *PoB) call(ctx context.Context, req map[string]any, timeout time.Duration) (json.RawMessage, error) {
	if p.proc == nil {
		w, err := p.start()
		if err != nil {
			return nil, err
		}
		p.proc = w
		// A new worker has no build: give it the last one back first, as a PoB file. Never by importing
		// again: that's requests to pathofexile.com nobody asked for, and restarts are many.
		if p.last != nil && req["cmd"] != "import" && req["cmd"] != "load" {
			var last map[string]any
			if json.Unmarshal(p.last, &last) == nil && last["cmd"] == "load" {
				if _, err := p.send(ctx, last, 2*time.Minute); err != nil {
					log.Printf("pob %s: reloading the last build: %v", p.name, err)
				}
			}
		}
	}
	return p.send(ctx, req, timeout)
}

func (p *PoB) send(ctx context.Context, req map[string]any, timeout time.Duration) (json.RawMessage, error) {
	p.nextID++
	req["id"] = p.nextID
	data, _ := json.Marshal(req)
	w := p.proc
	if _, err := w.in.Write(append(data, '\n')); err != nil {
		p.proc = nil
		return nil, errors.New("Path of Building stopped; try again")
	}
	for {
		select {
		case line := <-w.lines:
			var reply struct {
				ID     int64           `json:"id"`
				Result json.RawMessage `json:"result"`
				Error  string          `json:"error"`
				Trace  string          `json:"trace"`
			}
			if err := json.Unmarshal([]byte(line), &reply); err != nil || reply.ID != p.nextID {
				continue // a late reply to a request that timed out
			}
			if reply.Error != "" {
				if reply.Trace != "" {
					log.Printf("pob %s: %s\n%s", p.name, reply.Error, reply.Trace)
				}
				return nil, errors.New(reply.Error)
			}
			return reply.Result, nil
		case <-w.dead:
			p.proc = nil
			return nil, errors.New("Path of Building crashed (see the hub log); try again")
		case <-time.After(timeout):
			// It may be stuck in a long calculation: start over next time.
			w.cmd.Process.Kill()
			p.proc = nil
			return nil, errors.New("Path of Building took too long")
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func (p *PoB) do(ctx context.Context, cmd string, fields map[string]any) (json.RawMessage, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	req := map[string]any{}
	for k, v := range fields {
		req[k] = v
	}
	req["cmd"] = cmd
	res, err := p.call(ctx, req, 2*time.Minute)
	if err == nil && (cmd == "import" || cmd == "refresh") {
		// Kept as the PoB file it made, not as the import (see call).
		if x, xerr := p.call(ctx, map[string]any{"cmd": "xml"}, 30*time.Second); xerr == nil {
			var got struct {
				XML  string `json:"xml"`
				Name string `json:"name"`
			}
			if json.Unmarshal(x, &got) == nil && got.XML != "" {
				req = map[string]any{"cmd": "load", "xml": got.XML, "name": got.Name}
				cmd = "load"
			}
		}
	}
	if err == nil && cmd == "load" {
		delete(req, "id")
		p.last, _ = json.Marshal(req)
		p.lastAt = time.Now()
		os.MkdirAll(p.dataDir, 0o755)
		os.WriteFile(filepath.Join(p.dataDir, "last.json"), p.last, 0o600)
	}
	return res, err
}

// warm starts the worker in the background, so the first sheet doesn't wait for PoB to start.
func (p *PoB) warm() {
	go func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		if p.proc != nil || p.srcDir() == "" {
			return
		}
		if _, err := p.call(context.Background(), map[string]any{"cmd": "sheet"}, 2*time.Minute); err != nil {
			log.Printf("pob %s: %v", p.name, err)
		}
	}()
}

func (p *PoB) stop() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.proc != nil {
		p.proc.in.Close()
		p.proc.cmd.Process.Kill()
		p.proc = nil
	}
}

// warmServices starts Path of Building for PoE 1 if a pack uses it (PoE 2's starts when asked),
// and stops the workers when the hub stops.
func (h *Hub) warmServices(ctx context.Context) {
	h.mu.Lock()
	uses := false
	for _, p := range h.packs {
		uses = uses || slices.Contains(p.Services, "pob")
	}
	h.mu.Unlock()
	if uses {
		h.pobFor("poe1", "me").warm()
		h.pobFor("poe1", "guide").warm()
	}
	go func() {
		<-ctx.Done()
		h.mu.Lock()
		pobs := h.pobs
		h.mu.Unlock()
		for _, p := range pobs {
			p.stop()
		}
	}()
}

func (h *Hub) pobFor(game, slot string) *PoB {
	h.mu.Lock()
	defer h.mu.Unlock()
	if game != "poe2" {
		game = "poe1"
	}
	if slot != "guide" {
		slot = "me"
	}
	if h.pobs == nil {
		h.pobs = map[string]*PoB{}
	}
	key := game + "/" + slot
	if h.pobs[key] == nil {
		flag := h.opt.PoBDir
		if game == "poe2" {
			flag = h.opt.PoB2Dir
		}
		h.pobs[key] = newPoB(game, slot, flag, h.opt.DataDir)
	}
	return h.pobs[key]
}

func (h *Hub) pob(w http.ResponseWriter, r *http.Request) {
	p := h.pack(w, r)
	if p == nil {
		return
	}
	if !slices.Contains(p.Services, "pob") {
		writeJSON(w, 403, map[string]string{"error": "the pack didn't declare the pob service"})
		return
	}
	cmd := r.PathValue("cmd")
	if !slices.Contains(pobCommands, cmd) {
		writeJSON(w, 404, map[string]string{"error": "unknown command"})
		return
	}
	fields := map[string]any{}
	if err := json.NewDecoder(io.LimitReader(r.Body, 16<<20)).Decode(&fields); err != nil && err != io.EOF {
		writeJSON(w, 400, map[string]string{"error": "expected a JSON object"})
		return
	}
	delete(fields, "cmd")
	res, err := h.pobFor(r.URL.Query().Get("game"), r.URL.Query().Get("slot")).do(r.Context(), cmd, fields)
	if err != nil {
		writeJSON(w, 502, map[string]string{"error": err.Error()})
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.Write(res)
}
