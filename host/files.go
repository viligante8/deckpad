package main

// Files: folders on the gaming PC a pack may read, like Path of Building's builds. pack.json
// names each one:
//
//	"files": {"pob": {"dirs": ["%HOME%/Documents/Path of Building/Builds"], "ext": [".xml"]}}
//
// The first folder that exists is used. The page lists it (recursively, newest first) and reads
// files from it; nothing outside it, nothing but those extensions, never a write. Unlike the
// clipboard and keys, files work while the game isn't running: you pick a build before playing.

import (
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

type FileRoot struct {
	Dirs []string `json:"dirs"`          // candidates, first existing wins; %HOME%, %EXE_DIR%-free, %ENV% and ~/ like tail
	Ext  []string `json:"ext,omitempty"` // allowed extensions, lowercase with the dot (".xml"); empty: any
}

type FileInfo struct {
	Path  string    `json:"path"` // relative to the root, forward slashes
	Size  int64     `json:"size"`
	MTime time.Time `json:"mtime"`
	Host  string    `json:"host,omitempty"` // filled in by the hub
}

const (
	maxListed    = 2000
	maxFileBytes = 8 << 20
)

var rootName = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)

func (r FileRoot) validate(name string) error {
	if !rootName.MatchString(name) {
		return fmt.Errorf("files: %q: use 1-32 lowercase letters, digits, - or _", name)
	}
	if len(r.Dirs) == 0 {
		return fmt.Errorf("files: %q needs dirs", name)
	}
	for _, d := range r.Dirs {
		if strings.Contains(d, "%EXE_DIR%") {
			return fmt.Errorf("files: %q: %%EXE_DIR%% isn't available (files work without the game)", name)
		}
	}
	for _, e := range r.Ext {
		if !strings.HasPrefix(e, ".") || strings.ContainsAny(e, "/\\*") {
			return fmt.Errorf("files: %q: extensions look like \".xml\", got %q", name, e)
		}
	}
	return nil
}

// ---- agent side ----------------------------------------------------------------------------------

func (r FileRoot) dir() string {
	for _, c := range r.Dirs {
		p, ok := expandPath(c, "")
		if !ok {
			continue
		}
		if st, err := os.Stat(p); err == nil && st.IsDir() {
			return p
		}
	}
	return ""
}

func (r FileRoot) allows(name string) bool {
	if len(r.Ext) == 0 {
		return true
	}
	return slices.Contains(r.Ext, strings.ToLower(filepath.Ext(name)))
}

// cleanRel checks a path from the hub: relative, forward slashes, nothing that leaves the root.
func cleanRel(p string) (string, error) {
	if p == "" || strings.Contains(p, "\\") || strings.Contains(p, "\x00") || strings.Contains(p, ":") || path.IsAbs(p) {
		return "", errors.New("bad path")
	}
	c := path.Clean(p)
	if c == "." || c == ".." || strings.HasPrefix(c, "../") {
		return "", errors.New("bad path")
	}
	return c, nil
}

// filesFor answers a files request from the hub.
func filesFor(m Msg, specs []WatchSpec) Msg {
	reply := Msg{T: "files", Pack: m.Pack, ID: m.ID}
	var root *FileRoot
	for _, s := range specs {
		if s.Pack == m.Pack {
			if r, ok := s.Files[m.Root]; ok {
				root = &r
			}
		}
	}
	if root == nil {
		reply.Error = "the pack didn't declare these files"
		return reply
	}
	dir := root.dir()
	if dir == "" {
		reply.Error = "not here"
		return reply
	}
	switch m.Op {
	case "list":
		files := []FileInfo{}
		filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
			if err != nil || len(files) >= maxListed {
				return nil
			}
			if d.IsDir() || !d.Type().IsRegular() || !root.allows(d.Name()) {
				return nil
			}
			info, err := d.Info()
			if err != nil {
				return nil
			}
			rel, _ := filepath.Rel(dir, p)
			files = append(files, FileInfo{Path: filepath.ToSlash(rel), Size: info.Size(), MTime: info.ModTime()})
			return nil
		})
		sort.Slice(files, func(i, j int) bool { return files[i].MTime.After(files[j].MTime) })
		reply.Files = files
	case "read":
		rel, err := cleanRel(m.File)
		if err != nil || !root.allows(rel) {
			reply.Error = "bad path"
			return reply
		}
		p := filepath.Join(dir, filepath.FromSlash(rel))
		// No following links out of the folder.
		if real, err := filepath.EvalSymlinks(p); err != nil {
			reply.Error = "no such file"
			return reply
		} else if realDir, _ := filepath.EvalSymlinks(dir); !strings.HasPrefix(real, realDir+string(filepath.Separator)) {
			reply.Error = "bad path"
			return reply
		}
		st, err := os.Stat(p)
		if err != nil || !st.Mode().IsRegular() {
			reply.Error = "no such file"
			return reply
		}
		if st.Size() > maxFileBytes {
			reply.Error = "too big"
			return reply
		}
		data, err := os.ReadFile(p)
		if err != nil {
			reply.Error = err.Error()
			return reply
		}
		reply.Text = string(data)
	default:
		reply.Error = "unknown op"
	}
	return reply
}

// ---- hub side --------------------------------------------------------------------------------------

// askAgents sends a request to every connected agent and collects the answers (or times out).
func (h *Hub) askAgents(m Msg, timeout time.Duration) []struct {
	host string
	msg  Msg
} {
	h.mu.Lock()
	type pending struct {
		a  *agentConn
		id int64
		ch chan Msg
	}
	var ps []pending
	for a := range h.agents {
		h.pressID++
		ch := make(chan Msg, 1)
		h.pressed[h.pressID] = ch
		ps = append(ps, pending{a, h.pressID, ch})
	}
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		for _, p := range ps {
			delete(h.pressed, p.id)
		}
		h.mu.Unlock()
	}()
	var out []struct {
		host string
		msg  Msg
	}
	var mu sync.Mutex
	var wg sync.WaitGroup
	for _, p := range ps {
		mm := m
		mm.ID = p.id
		select {
		case p.a.out <- mm:
		default:
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			select {
			case r := <-p.ch:
				mu.Lock()
				out = append(out, struct {
					host string
					msg  Msg
				}{p.a.host, r})
				mu.Unlock()
			case <-time.After(timeout):
			}
		}()
	}
	wg.Wait()
	return out
}

// GET /api/packs/{id}/files/{root}            → {files: [{path, size, mtime, host}]}, newest first
// GET /api/packs/{id}/files/{root}/{path...}  → the file (text), ?host= picks the computer
func (h *Hub) files(w http.ResponseWriter, r *http.Request) {
	p := h.pack(w, r)
	if p == nil {
		return
	}
	root := r.PathValue("root")
	if _, ok := p.Files[root]; !ok {
		writeJSON(w, 403, map[string]string{"error": fmt.Sprintf("the pack didn't declare files %q", root)})
		return
	}
	rel := r.PathValue("path")
	if rel == "" {
		answers := h.askAgents(Msg{T: "files", Pack: p.ID, Root: root, Op: "list"}, 5*time.Second)
		files := []FileInfo{}
		for _, a := range answers {
			for _, f := range a.msg.Files {
				f.Host = a.host
				files = append(files, f)
			}
		}
		sort.SliceStable(files, func(i, j int) bool { return files[i].MTime.After(files[j].MTime) })
		writeJSON(w, 200, map[string]any{"files": files})
		return
	}
	if _, err := cleanRel(rel); err != nil {
		writeJSON(w, 400, map[string]string{"error": "bad path"})
		return
	}
	host := r.URL.Query().Get("host")
	answers := h.askAgents(Msg{T: "files", Pack: p.ID, Root: root, Op: "read", File: rel}, 10*time.Second)
	last := "no computer has it"
	for _, a := range answers {
		if host != "" && a.host != host {
			continue
		}
		if a.msg.Error != "" {
			if a.msg.Error != "not here" {
				last = a.msg.Error
			}
			continue
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Write([]byte(a.msg.Text))
		return
	}
	writeJSON(w, 404, map[string]string{"error": last})
}
