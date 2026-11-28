package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestCleanRel(t *testing.T) {
	for _, bad := range []string{"", "..", "../x.xml", "a/../../x.xml", "/etc/passwd", `a\..\x.xml`, "C:/x.xml", "a\x00.xml"} {
		if _, err := cleanRel(bad); err == nil {
			t.Errorf("cleanRel(%q) should fail", bad)
		}
	}
	if c, err := cleanRel("3.30 - Covens/a b.xml"); err != nil || c != "3.30 - Covens/a b.xml" {
		t.Fatalf("got %q, %v", c, err)
	}
}

func TestFilesForListsAndReadsOnlyTheRoot(t *testing.T) {
	dir := t.TempDir()
	builds := filepath.Join(dir, "Builds")
	os.MkdirAll(filepath.Join(builds, "3.30 - Covens"), 0o755)
	os.WriteFile(filepath.Join(builds, "old.xml"), []byte("<old/>"), 0o644)
	os.WriteFile(filepath.Join(builds, "3.30 - Covens", "Totems.xml"), []byte("<PathOfBuilding/>"), 0o644)
	os.WriteFile(filepath.Join(builds, "notes.txt"), []byte("no"), 0o644)
	os.WriteFile(filepath.Join(dir, "secret.xml"), []byte("<secret/>"), 0o644)
	past := time.Now().Add(-time.Hour)
	os.Chtimes(filepath.Join(builds, "old.xml"), past, past)

	t.Setenv("DECKPAD_TEST_DIR", dir)
	specs := []WatchSpec{{Pack: "poe", Files: map[string]FileRoot{
		"pob": {Dirs: []string{"%DECKPAD_TEST_MISSING%/x", "%DECKPAD_TEST_DIR%/Builds"}, Ext: []string{".xml"}},
	}}}

	r := filesFor(Msg{T: "files", Pack: "poe", Root: "pob", Op: "list"}, specs)
	if r.Error != "" || len(r.Files) != 2 {
		t.Fatalf("list: %+v", r)
	}
	if r.Files[0].Path != "3.30 - Covens/Totems.xml" || r.Files[1].Path != "old.xml" {
		t.Fatalf("want newest first with forward slashes, got %+v", r.Files)
	}

	r = filesFor(Msg{T: "files", Pack: "poe", Root: "pob", Op: "read", File: "3.30 - Covens/Totems.xml"}, specs)
	if r.Error != "" || r.Text != "<PathOfBuilding/>" {
		t.Fatalf("read: %+v", r)
	}
	for _, bad := range []string{"../secret.xml", "notes.txt", "missing.xml"} {
		if r := filesFor(Msg{T: "files", Pack: "poe", Root: "pob", Op: "read", File: bad}, specs); r.Error == "" {
			t.Errorf("read %q should fail", bad)
		}
	}
	// A link inside the folder that points out of it.
	if err := os.Symlink(filepath.Join(dir, "secret.xml"), filepath.Join(builds, "link.xml")); err == nil {
		if r := filesFor(Msg{T: "files", Pack: "poe", Root: "pob", Op: "read", File: "link.xml"}, specs); r.Error == "" {
			t.Error("a symlink out of the folder was read")
		}
	}
	if r := filesFor(Msg{T: "files", Pack: "poe", Root: "other", Op: "list"}, specs); r.Error == "" {
		t.Error("an undeclared root was listed")
	}
}

func TestManifestFilesAndServices(t *testing.T) {
	m := Manifest{ID: "x", Name: "X", Detect: []DetectRule{{Process: "x"}},
		Files: map[string]FileRoot{"pob": {Dirs: []string{"%EXE_DIR%/b"}}}}
	if err := m.validate(); err == nil || !strings.Contains(err.Error(), "EXE_DIR") {
		t.Fatalf("want an EXE_DIR error, got %v", err)
	}
	m.Files = map[string]FileRoot{"pob": {Dirs: []string{"~/b"}, Ext: []string{"xml"}}}
	if err := m.validate(); err == nil {
		t.Fatal("an extension without a dot passed")
	}
	m.Files = nil
	m.Services = []string{"shell"}
	if err := m.validate(); err == nil {
		t.Fatal("an unknown service passed")
	}
	m.Services = []string{"pob"}
	if err := m.validate(); err != nil {
		t.Fatal(err)
	}
}

// The worker against a real Path of Building checkout, when there is one (~/dev/PathOfBuilding).
func TestPoBWorker(t *testing.T) {
	if testing.Short() {
		t.Skip("starts Path of Building")
	}
	p := newPoB("poe1", "me", os.Getenv("DECKPAD_POB"), t.TempDir())
	if p.srcDir() == "" || findLuaJIT() == "" {
		t.Skip("no Path of Building checkout or LuaJIT here")
	}
	defer p.stop()
	ctx := context.Background()
	res, err := p.do(ctx, "sheet", nil)
	if err != nil {
		t.Fatal(err)
	}
	var sheet struct {
		Level int        `json:"level"`
		Stats [][]string `json:"stats"`
	}
	if err := json.Unmarshal(res, &sheet); err != nil || len(sheet.Stats) == 0 {
		t.Fatalf("sheet: %v %s", err, res)
	}
	mitts, err := os.ReadFile("../packs/poe/tests/items/mitts.txt")
	if err != nil {
		t.Fatal(err)
	}
	res, err = p.do(ctx, "compare", map[string]any{"text": string(mitts)})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(res), "Equipping this item in Gloves") {
		t.Fatalf("no comparison in %s", res)
	}
	if _, err := p.do(ctx, "load", map[string]any{"code": "not a code"}); err == nil {
		t.Fatal("a bad code loaded")
	}
	if _, err := p.do(ctx, "decode", map[string]any{"code": "https://example.com/x"}); err == nil {
		t.Fatal("a link to a site PoB doesn't import from was decoded")
	}
}

func TestManifestClipboardAnywhere(t *testing.T) {
	m := Manifest{ID: "x", Name: "X", Detect: []DetectRule{{Process: "x"}},
		Clipboard: &ClipSpec{Match: "^Rarity: ", Anywhere: "https://pobb"}}
	if err := m.validate(); err == nil {
		t.Fatal("an unanchored anywhere pattern passed: it would see everything copied")
	}
	m.Clipboard.Anywhere = `^https://pobb\.in/\S+$`
	if err := m.validate(); err != nil {
		t.Fatal(err)
	}
	// The bundled PoE packs' manifests load, and each claims only its own game.
	poe, err := loadPack("../packs/poe")
	if err != nil {
		t.Fatal(err)
	}
	poe2, err := loadPack("../packs/poe2")
	if err != nil {
		t.Fatal(err)
	}
	exe1 := "H:/SteamLibrary/steamapps/common/Path of Exile/PathOfExileSteam.exe"
	exe2 := "F:/SteamLibrary/steamapps/common/Path of Exile 2/PathOfExileSteam.exe"
	matches := func(p *Pack, exe string) bool {
		for _, r := range p.Detect {
			if r.match("windows", "PathOfExileSteam.exe", exe) {
				return true
			}
		}
		return false
	}
	if !matches(poe, exe1) || matches(poe, exe2) || !matches(poe2, exe2) || matches(poe2, exe1) {
		t.Fatal("poe must detect only PoE 1 and poe2 only PoE 2")
	}
}

func TestStoreConcurrentWrites(t *testing.T) {
	h := newHub(HubOptions{PackDirs: []string{"../packs"}, DataDir: t.TempDir()})
	srv := httptest.NewServer(h.routes())
	defer srv.Close()
	var wg sync.WaitGroup
	errs := make(chan string, 20)
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			req, _ := http.NewRequest("PUT", srv.URL+"/api/packs/poe/store/progress", strings.NewReader(fmt.Sprint(i)))
			r, err := http.DefaultClient.Do(req)
			if err != nil {
				errs <- err.Error()
				return
			}
			r.Body.Close()
			if r.StatusCode != 200 {
				errs <- r.Status
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Error("a concurrent write failed:", e)
	}
}
