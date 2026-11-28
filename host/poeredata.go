package main

// poe.re's game data (https://data.poe.re: mods, maps, items, published by poe.re's author for poe.re), for
// the copy of poe.re built on this Mac (packs/poe/poere-engine). data.poe.re only lets poe.re's own sites
// read it from a browser, and asks every other client to name itself, so the hub fetches it, with
// DeckPad's name, and keeps it on disk: a data file's address carries its version (?v=<commit>), so it's
// fetched once; current.json, which names the newest data, is asked again after 10 minutes, and the copy
// on disk answers while data.poe.re can't.
//
//   GET /poere-data/current.json
//   GET /poere-data/generated/<game>/<patch>/<file>?v=<commit>

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sync"
	"time"
)

const poereDataHost = "https://data.poe.re"

var (
	poereDataPath = regexp.MustCompile(`^(current\.json|generated/(poe1|poe2)/[A-Za-z0-9._-]+/[A-Za-z0-9._/-]+\.json)$`)
	poereDataMu   sync.Mutex // one fetch at a time: the files are big, and data.poe.re is someone's own service
	poereDataBase = poereDataHost
)

func (h *Hub) poereData(w http.ResponseWriter, r *http.Request) {
	rel := r.PathValue("path")
	if !poereDataPath.MatchString(rel) || filepath.Clean(rel) != rel {
		http.NotFound(w, r)
		return
	}
	url := poereDataBase + "/" + rel
	if v := r.URL.Query().Get("v"); v != "" {
		url += "?v=" + v
	}
	sum := sha256.Sum256([]byte(url))
	dir := filepath.Join(filepath.Dir(h.opt.DataDir), "cache", "poere")
	file := filepath.Join(dir, hex.EncodeToString(sum[:12])+".json")
	fresh := 365 * 24 * time.Hour // versioned files don't change
	if rel == "current.json" || r.URL.Query().Get("v") == "" {
		fresh = 10 * time.Minute
	}
	poereDataMu.Lock()
	defer poereDataMu.Unlock()
	if st, err := os.Stat(file); err == nil && time.Since(st.ModTime()) < fresh {
		serveJSONFile(w, r, file)
		return
	}
	req, _ := http.NewRequestWithContext(r.Context(), "GET", url, nil)
	req.Header.Set("User-Agent", fmt.Sprintf("DeckPad/%s (local app)", Version)) // as data.poe.re asks: name, version, where it runs
	resp, err := fetchClient.Do(req)
	if err == nil && resp.StatusCode == 200 {
		defer resp.Body.Close()
		os.MkdirAll(dir, 0o755)
		tmp, terr := os.CreateTemp(dir, "dl-*")
		if terr == nil {
			_, cerr := io.Copy(tmp, io.LimitReader(resp.Body, 256<<20))
			tmp.Close()
			if cerr == nil && os.Rename(tmp.Name(), file) == nil {
				serveJSONFile(w, r, file)
				return
			}
			os.Remove(tmp.Name())
		}
	} else if resp != nil {
		resp.Body.Close()
		err = fmt.Errorf("%s", resp.Status)
	}
	if _, serr := os.Stat(file); serr == nil { // data.poe.re didn't answer: the copy we have
		log.Printf("poe.re data: %s: %v (serving the copy on disk)", rel, err)
		serveJSONFile(w, r, file)
		return
	}
	http.Error(w, fmt.Sprintf("data.poe.re: %v", err), 502)
}

func serveJSONFile(w http.ResponseWriter, r *http.Request, file string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeFile(w, r, file)
}
