package main

// Packs: one folder per game. pack.json says how to recognise the game and what the pack
// needs (log files to tail, clipboard text, web sites); index.html and its scripts are the
// screen the Deck shows while the game runs. See packs/README.md.

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
)

type DetectRule struct {
	Process string `json:"process,omitempty"` // glob on the executable's file name, any case
	Path    string `json:"path,omitempty"`    // glob on its full path (forward slashes), any case
	OS      string `json:"os,omitempty"`      // only on this OS: windows, darwin, linux
	Variant string `json:"variant,omitempty"` // handed to the pack, e.g. "poe2"
}

type ClipSpec struct {
	Match string `json:"match"` // only clipboard text matching this regexp is sent, only while the game is in front
	// Anywhere: text matching this is sent whatever is in front, game running or not (build links
	// copied in a browser). Keep it narrow: it sees everything you copy.
	Anywhere string `json:"anywhere,omitempty"`
}

type Manifest struct {
	ID          string              `json:"id"`
	Name        string              `json:"name"`
	Version     string              `json:"version,omitempty"`
	Author      string              `json:"author,omitempty"`
	Description string              `json:"description,omitempty"`
	Detect      []DetectRule        `json:"detect"`
	Tail        []string            `json:"tail,omitempty"`      // candidate log paths; the first that exists is tailed
	Clipboard   *ClipSpec           `json:"clipboard,omitempty"` // nil: the pack never sees the clipboard
	Network     []string            `json:"network,omitempty"`   // hosts the pack may fetch (and their subdomains)
	Buttons     map[string]string   `json:"buttons,omitempty"`   // Deck button → action name, taken from the game while the pack shows
	Press       []string            `json:"press,omitempty"`     // key chords the pack may press on the gaming PC
	Paste       bool                `json:"paste,omitempty"`     // may put text on the PC's clipboard to paste it (then restored)
	Bookmarks   []Bookmark          `json:"bookmarks,omitempty"` // sites the Deck's browser view lists on its Sites page (sites.go)
	Files       map[string]FileRoot `json:"files,omitempty"`     // folders on the gaming PC the pack may list and read (files.go)
	Services    []string            `json:"services,omitempty"`  // hub services the pack uses: "pob" (Path of Building, pob.go)
}

// deckButtons: the Deck's buttons a pack may take. Not STEAM and QAM, which belong to SteamOS.
var deckButtons = []string{"A", "B", "X", "Y", "L1", "R1", "L2", "R2", "VIEW", "MENU", "L3", "R3",
	"DPAD_UP", "DPAD_DOWN", "DPAD_LEFT", "DPAD_RIGHT", "L4", "R4", "L5", "R5", "LPAD_CLICK", "RPAD_CLICK"}

var actionName = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)

type Pack struct {
	Manifest
	Dir string `json:"-"`
}

var packID = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)

func (m *Manifest) validate() error {
	if !packID.MatchString(m.ID) {
		return fmt.Errorf("id %q: use 1-32 lowercase letters, digits, - or _", m.ID)
	}
	if m.Name == "" {
		return fmt.Errorf("name is required")
	}
	if len(m.Detect) == 0 {
		return fmt.Errorf("detect needs at least one rule")
	}
	for i, r := range m.Detect {
		if r.Process == "" && r.Path == "" {
			return fmt.Errorf("detect[%d] needs process or path", i)
		}
	}
	if m.Clipboard != nil {
		if _, err := regexp.Compile(m.Clipboard.Match); err != nil || m.Clipboard.Match == "" {
			return fmt.Errorf("clipboard.match must be a regexp: %v", err)
		}
		if a := m.Clipboard.Anywhere; a != "" {
			if _, err := regexp.Compile(a); err != nil || !strings.HasPrefix(a, "^") {
				return fmt.Errorf("clipboard.anywhere must be a regexp anchored with ^: %v", err)
			}
		}
	}
	for _, h := range m.Network {
		if h == "" || strings.ContainsAny(h, "/:*") {
			return fmt.Errorf("network entries are host names, got %q", h)
		}
	}
	for i, b := range m.Bookmarks {
		if err := b.validate(); err != nil {
			return fmt.Errorf("bookmarks[%d]: %w", i, err)
		}
	}
	for b, action := range m.Buttons {
		if !slices.Contains(deckButtons, b) {
			return fmt.Errorf("buttons: %q isn't a Deck button a pack can take (%s)", b, strings.Join(deckButtons, ", "))
		}
		if !actionName.MatchString(action) {
			return fmt.Errorf("buttons: action %q: use 1-32 lowercase letters, digits, - or _", action)
		}
	}
	for name, r := range m.Files {
		if err := r.validate(name); err != nil {
			return err
		}
	}
	for _, s := range m.Services {
		if !slices.Contains(hubServices, s) {
			return fmt.Errorf("services: %q isn't a hub service (%s)", s, strings.Join(hubServices, ", "))
		}
	}
	for i, c := range m.Press {
		if _, err := parseChord(c); err != nil {
			return fmt.Errorf("press: %w", err)
		}
		m.Press[i] = normChord(c)
	}
	return nil
}

func loadPack(dir string) (*Pack, error) {
	raw, err := os.ReadFile(filepath.Join(dir, "pack.json"))
	if err != nil {
		return nil, err
	}
	var m Manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("%s: %w", dir, err)
	}
	if err := m.validate(); err != nil {
		return nil, fmt.Errorf("%s/pack.json: %w", dir, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "index.html")); err != nil {
		return nil, fmt.Errorf("%s: no index.html", dir)
	}
	return &Pack{Manifest: m, Dir: dir}, nil
}

// loadPacks reads every pack in the given folders. A later folder overrides an earlier one
// with the same id, so a pack in ~/.deckpad/packs replaces the bundled one.
func loadPacks(roots []string) (map[string]*Pack, []error) {
	packs := map[string]*Pack{}
	var errs []error
	for _, root := range roots {
		entries, err := os.ReadDir(root)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if !e.IsDir() {
				continue
			}
			dir := filepath.Join(root, e.Name())
			if _, err := os.Stat(filepath.Join(dir, "pack.json")); err != nil {
				continue
			}
			p, err := loadPack(dir)
			if err != nil {
				errs = append(errs, err)
				continue
			}
			packs[p.ID] = p
		}
	}
	return packs, errs
}

func sortedIDs(packs map[string]*Pack) []string {
	ids := make([]string, 0, len(packs))
	for id := range packs {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

// allowedHost: the pack declared this host in "network", or a parent domain of it.
func (m *Manifest) allowedHost(host string) bool {
	return allowedHost(m.Network, host)
}

func allowedHost(list []string, host string) bool {
	host = strings.ToLower(host)
	for _, h := range list {
		h = strings.ToLower(h)
		if host == h || strings.HasSuffix(host, "."+h) {
			return true
		}
	}
	return false
}

var globs sync.Map // pattern -> *regexp.Regexp

// glob: * matches anything (slashes too), ? one character; case-insensitive, whole string.
func glob(pattern string) *regexp.Regexp {
	if re, ok := globs.Load(pattern); ok {
		return re.(*regexp.Regexp)
	}
	var b strings.Builder
	b.WriteString("(?i)^")
	for _, r := range pattern {
		switch r {
		case '*':
			b.WriteString(".*")
		case '?':
			b.WriteString(".")
		default:
			b.WriteString(regexp.QuoteMeta(string(r)))
		}
	}
	b.WriteString("$")
	re := regexp.MustCompile(b.String())
	globs.Store(pattern, re)
	return re
}

// match: does this rule recognise the process? Paths use forward slashes.
func (r DetectRule) match(goos, name, path string) bool {
	if r.OS != "" && r.OS != goos {
		return false
	}
	if r.Process != "" && !glob(r.Process).MatchString(name) {
		return false
	}
	if r.Path != "" && !glob(r.Path).MatchString(filepath.ToSlash(path)) {
		return false
	}
	return true
}
