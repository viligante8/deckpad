package main

// The agent runs on the computer that runs the game (the gaming PC, or the Mac for native
// games). It knows nothing about games by itself: the hub sends it every pack's detect rules,
// log paths and clipboard filter, and it reports what it sees. No pack code ever runs here.

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"
)

type Proc struct {
	PID  int
	Name string
}

const scanEvery = 2 * time.Second

// runAgent connects to the hub (found by its broadcast unless hubAddr is given) and keeps
// reporting until ctx ends, reconnecting whenever the link drops.
func runAgent(ctx context.Context, hubAddr string) {
	host, _ := os.Hostname()
	lastErr := ""
	say := func(e string) { // retrying every few seconds: say each problem once
		if e != lastErr {
			log.Print(e)
			lastErr = e
		}
	}
	for ctx.Err() == nil {
		code, err := readPairing() // read each time: pairing while the agent runs works without a restart
		if err != nil {
			if err.Error() == errNotPairedYet {
				say("agent: not paired yet: run `deckhost pair` on the hub's computer, then `deckhost pair <code>` here")
			} else {
				say("agent: " + err.Error())
			}
			sleep(ctx, 5*time.Second)
			continue
		}
		addr := hubAddr
		if addr == "" {
			if lastErr == "" {
				log.Printf("agent: looking for the DeckPad hub on the network (UDP %d)…", DiscoverUDP)
			}
			addr = discoverHub(ctx)
			if addr == "" {
				return
			}
		}
		d := tls.Dialer{NetDialer: &net.Dialer{Timeout: 5 * time.Second}, Config: agentTLS()}
		conn, err := d.DialContext(ctx, "tcp", addr)
		if err != nil {
			say(fmt.Sprintf("agent: hub %s: %v (retrying)", addr, err))
			sleep(ctx, 3*time.Second)
			continue
		}
		if err := agentSession(ctx, conn.(*tls.Conn), host, code); err != nil {
			say(fmt.Sprintf("agent: hub %s: %v (retrying)", addr, err))
			sleep(ctx, 10*time.Second)
			continue
		}
		lastErr = ""
		log.Printf("agent: lost the hub")
		sleep(ctx, 2*time.Second)
	}
}

func sleep(ctx context.Context, d time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(d):
	}
}

// agentSession pairs with the hub and serves it until the link drops. It returns an error only if pairing failed.
func agentSession(parent context.Context, conn *tls.Conn, host, code string) error {
	defer conn.Close()
	r := bufio.NewReader(conn)
	if err := agentAuth(conn, r, code, Msg{T: "hello", Host: host, OS: runtime.GOOS, Version: Version}); err != nil {
		return err
	}
	log.Printf("agent: connected to the hub at %s", conn.RemoteAddr())
	ctx, cancel := context.WithCancel(parent)
	defer cancel()

	out := make(chan Msg, 64)
	send := func(m Msg) {
		select {
		case out <- m:
		case <-ctx.Done():
		}
	}
	go func() {
		enc := json.NewEncoder(conn)
		for {
			select {
			case <-ctx.Done():
				return
			case m := <-out:
				conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
				if err := enc.Encode(m); err != nil {
					cancel()
					return
				}
			}
		}
	}()

	watch := make(chan []WatchSpec, 1)
	press := make(chan Msg, 4)
	files := make(chan Msg, 8)
	go func() {
		defer cancel()
		sc := bufio.NewScanner(r) // r may hold what the hub sent right after its welcome
		sc.Buffer(make([]byte, 64<<10), 4<<20)
		for sc.Scan() {
			var m Msg
			if json.Unmarshal(sc.Bytes(), &m) != nil {
				continue
			}
			if m.T == "watch" {
				select { // keep only the newest
				case <-watch:
				default:
				}
				watch <- m.Watch
			}
			if m.T == "files" {
				select {
				case files <- m:
				default:
					send(Msg{T: "files", Pack: m.Pack, ID: m.ID, Error: "busy"})
				}
			}
			if m.T == "press" || m.T == "paste" {
				select {
				case press <- m:
				default:
					send(Msg{T: m.T, Pack: m.Pack, ID: m.ID, Error: "busy"})
				}
			}
		}
	}()
	monitor(ctx, watch, press, files, send)
	return nil
}

type tailer struct {
	path   string
	cancel context.CancelFunc
}

// monitor scans for the watched games, tails their logs and watches the clipboard.
func monitor(ctx context.Context, watch <-chan []WatchSpec, press, files <-chan Msg, send func(Msg)) {
	var specs []WatchSpec
	var lastRunning string
	tailers := map[string]*tailer{}
	running := map[string]Running{}
	clip := &clipWatcher{}
	clipRes := map[string]*regexp.Regexp{}
	clipAny := map[string]*regexp.Regexp{} // clipboard.anywhere: whatever is in front
	defer func() {
		for _, t := range tailers {
			t.cancel()
		}
	}()

	scan := time.NewTicker(scanEvery)
	defer scan.Stop()
	clipTick := time.NewTicker(300 * time.Millisecond)
	defer clipTick.Stop()

	rescan := func() {
		running = detect(specs)
		list := make([]Running, 0, len(running))
		for _, s := range specs {
			if r, ok := running[s.Pack]; ok {
				list = append(list, r)
			}
		}
		if key, _ := json.Marshal(list); string(key) != lastRunning {
			lastRunning = string(key)
			send(Msg{T: "games", Running: list})
		}
		// Tail each running game's log; stop when it quits.
		for _, s := range specs {
			r, ok := running[s.Pack]
			path := ""
			if ok {
				path = resolveTail(s.Tail, r.Exe)
			}
			t := tailers[s.Pack]
			if t != nil && t.path == path {
				continue
			}
			if t != nil {
				t.cancel()
				delete(tailers, s.Pack)
			}
			if path == "" {
				continue
			}
			tctx, tcancel := context.WithCancel(ctx)
			tailers[s.Pack] = &tailer{path: path, cancel: tcancel}
			pack, file := s.Pack, filepath.Base(path)
			log.Printf("agent: %s: tailing %s", pack, path)
			go func() {
				err := tailFile(tctx, path, func(lines []string, backlog bool) {
					send(Msg{T: "log", Pack: pack, File: file, Lines: lines, Backlog: backlog})
				})
				if err != nil {
					log.Printf("agent: %s: %v", pack, err)
				}
			}()
		}
	}

	// pollClip sends the clipboard to the packs that want it: only while such a game is in front, and
	// only text that matches. It says whether there was something new.
	pollClip := func() bool {
		var want []string
		for pack, re := range clipRes {
			if r, ok := running[pack]; ok && r.Foreground && re != nil {
				want = append(want, pack)
			}
		}
		if len(want) == 0 && len(clipAny) == 0 {
			return false
		}
		text, changed := clip.poll()
		if !changed {
			return false
		}
		for _, s := range specs {
			pack := s.Pack
			if (slices.Contains(want, pack) && clipRes[pack].MatchString(text)) || (clipAny[pack] != nil && clipAny[pack].MatchString(text)) {
				send(Msg{T: "clipboard", Pack: pack, Text: text})
			}
		}
		return true
	}

	for {
		select {
		case <-ctx.Done():
			return
		case specs = <-watch:
			clipRes = map[string]*regexp.Regexp{}
			clipAny = map[string]*regexp.Regexp{}
			for _, s := range specs {
				if s.Clipboard != nil {
					if re, err := regexp.Compile(s.Clipboard.Match); err == nil {
						clipRes[s.Pack] = re
					}
					if s.Clipboard.Anywhere != "" {
						if re, err := regexp.Compile(s.Clipboard.Anywhere); err == nil {
							clipAny[s.Pack] = re
						}
					}
				}
			}
			lastRunning = "-"
			rescan()
		case <-scan.C:
			rescan()
		case m := <-press:
			if m.T == "paste" {
				err := pasteFor(m, specs, running, clip)
				send(Msg{T: "press", Pack: m.Pack, ID: m.ID, Error: errText(err)})
				continue
			}
			m.Error = ""
			if err := pressFor(m, specs, running); err != nil {
				m.Error = err.Error()
				log.Printf("agent: %s: not pressing %s: %v", m.Pack, m.Keys, err)
			}
			send(m)
			if m.Error == "" {
				// A copy lands on the clipboard within a few frames: look sooner than the next tick.
				for end := time.Now().Add(time.Second); time.Now().Before(end) && !pollClip(); {
					sleep(ctx, 25*time.Millisecond)
				}
			}
		case m := <-files:
			go func(specs []WatchSpec) { send(filesFor(m, specs)) }(specs)
		case <-clipTick.C:
			pollClip()
		}
	}
}

func errText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

// pasteFor does what Awakened PoE Trade's stash search does: the text onto the clipboard, the chords
// (say ctrl+f, ctrl+v, enter), then the clipboard back as it was. Neither change counts as a copy.
func pasteFor(m Msg, specs []WatchSpec, running map[string]Running, clip *clipWatcher) error {
	var spec *WatchSpec
	for i := range specs {
		if specs[i].Pack == m.Pack {
			spec = &specs[i]
		}
	}
	if spec == nil || !spec.Paste {
		return errors.New("the pack didn't declare paste")
	}
	var codes [][]uint16
	for _, c := range m.Chords {
		if !slices.Contains(spec.Press, c) {
			return fmt.Errorf("the pack didn't declare %q", c)
		}
		k, err := parseChord(c)
		if err != nil {
			return err
		}
		codes = append(codes, k)
	}
	r, ok := running[m.Pack]
	if !ok {
		return errors.New("the game isn't running")
	}
	if fg := foregroundPID(); fg != r.PID {
		return errors.New("the game isn't in front")
	}
	prev, hadPrev := readClipboard()
	if err := writeClipboard(m.Text); err != nil {
		return err
	}
	clip.skip()
	defer func() {
		time.Sleep(150 * time.Millisecond) // the game reads the clipboard when it handles the paste
		if hadPrev {
			writeClipboard(prev)
		}
		clip.skip()
	}()
	for _, k := range codes {
		if err := pressChord(k); err != nil {
			return err
		}
	}
	log.Printf("agent: %s: pasted %d characters", m.Pack, len([]rune(m.Text)))
	return nil
}

// pressFor presses a chord for a pack: one it declared, while its game is in front (checked again now,
// not only at the last scan).
func pressFor(m Msg, specs []WatchSpec, running map[string]Running) error {
	var spec *WatchSpec
	for i := range specs {
		if specs[i].Pack == m.Pack {
			spec = &specs[i]
		}
	}
	if spec == nil || !slices.Contains(spec.Press, normChord(m.Keys)) {
		return fmt.Errorf("the pack didn't declare %q", m.Keys)
	}
	r, ok := running[m.Pack]
	if !ok {
		return errors.New("the game isn't running")
	}
	if fg := foregroundPID(); fg != r.PID {
		return errors.New("the game isn't in front")
	}
	codes, err := parseChord(m.Keys)
	if err != nil {
		return err
	}
	return pressChord(codes)
}

// detect finds each watched game among the running processes. With several matches, the one
// in front wins.
func detect(specs []WatchSpec) map[string]Running {
	found := map[string]Running{}
	if len(specs) == 0 {
		return found
	}
	procs, err := listProcesses()
	if err != nil {
		log.Printf("agent: listing processes: %v", err)
		return found
	}
	fg := foregroundPID()
	paths := map[int]string{}
	pathOf := func(pid int) string {
		if p, ok := paths[pid]; ok {
			return p
		}
		p := processPath(pid)
		paths[pid] = p
		return p
	}
	for _, s := range specs {
		for _, p := range procs {
			for _, rule := range s.Detect {
				if (rule.OS != "" && rule.OS != runtime.GOOS) || (rule.Process != "" && !glob(rule.Process).MatchString(p.Name)) {
					continue // cheap checks first: the path costs a system call per process
				}
				exe := pathOf(p.PID)
				if !rule.match(runtime.GOOS, p.Name, exe) {
					continue
				}
				r := Running{Pack: s.Pack, Variant: rule.Variant, PID: p.PID, Exe: filepath.ToSlash(exe), Foreground: p.PID == fg}
				if prev, ok := found[s.Pack]; !ok || (r.Foreground && !prev.Foreground) {
					found[s.Pack] = r
				}
				break
			}
		}
	}
	return found
}

var envVar = regexp.MustCompile(`%([A-Za-z_]+)%`)

// resolveTail picks, of the candidate paths that exist, the one written most recently: the running
// game's own log, not an old one another build of the game left (the Mac's Steam build and standalone
// write to different places). Ties go to the earlier candidate. %EXE_DIR% is the game's folder,
// %HOME% the user's home; any other %NAME% is an environment variable. ~/ is home too.
func resolveTail(candidates []string, exe string) string {
	best := ""
	var bestTime time.Time
	for _, c := range candidates {
		p, ok := expandPath(c, exe)
		if !ok {
			continue
		}
		p = filepath.Clean(p)
		if st, err := os.Stat(p); err == nil && !st.IsDir() && (best == "" || st.ModTime().After(bestTime)) {
			best, bestTime = p, st.ModTime()
		}
	}
	return best
}

// expandPath fills in %EXE_DIR%, %HOME%, ~/ and %ENV% variables; ok is false when one is missing.
func expandPath(c, exe string) (string, bool) {
	home, _ := os.UserHomeDir()
	ok := true
	{
		p := envVar.ReplaceAllStringFunc(c, func(m string) string {
			name := strings.Trim(m, "%")
			switch strings.ToUpper(name) {
			case "EXE_DIR":
				if exe == "" {
					ok = false
				}
				return filepath.ToSlash(filepath.Dir(filepath.FromSlash(exe)))
			case "HOME":
				return filepath.ToSlash(home)
			}
			v := os.Getenv(name)
			if v == "" {
				ok = false
			}
			return filepath.ToSlash(v)
		})
		if strings.HasPrefix(p, "~/") {
			p = filepath.ToSlash(home) + p[1:]
		}
		return filepath.FromSlash(p), ok
	}
}

// discoverHub waits for the hub's broadcast and returns its agent address.
func discoverHub(ctx context.Context) string {
	for ctx.Err() == nil {
		pc, err := net.ListenPacket("udp4", fmt.Sprintf(":%d", DiscoverUDP))
		if err != nil {
			log.Printf("agent: can't listen for the hub (%v); pass --hub <mac-ip>", err)
			sleep(ctx, 5*time.Second)
			continue
		}
		addr := readAnnounce(ctx, pc)
		pc.Close()
		if addr != "" {
			return addr
		}
	}
	return ""
}

var announceMu sync.Mutex

func readAnnounce(ctx context.Context, pc net.PacketConn) string {
	announceMu.Lock()
	defer announceMu.Unlock()
	buf := make([]byte, 512)
	for ctx.Err() == nil {
		pc.SetReadDeadline(time.Now().Add(time.Second))
		n, from, err := pc.ReadFrom(buf)
		if err != nil {
			continue
		}
		var a struct {
			Deckpad string `json:"deckpad"`
			Port    int    `json:"port"`
		}
		if json.Unmarshal(buf[:n], &a) != nil || a.Deckpad != "hub" || a.Port == 0 {
			continue
		}
		if ua, ok := from.(*net.UDPAddr); ok {
			return net.JoinHostPort(ua.IP.String(), fmt.Sprint(a.Port))
		}
	}
	return ""
}
