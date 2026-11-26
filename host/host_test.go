package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestGlobAndDetectRules(t *testing.T) {
	r := DetectRule{Process: "PathOfExile*.exe", OS: "windows"}
	if !r.match("windows", "PathOfExile_x64Steam.exe", "C:/Games/Path of Exile/PathOfExile_x64Steam.exe") {
		t.Fatal("PoE exe not matched")
	}
	if r.match("darwin", "PathOfExile.exe", "") {
		t.Fatal("OS filter ignored")
	}
	if !r.match("windows", "pathofexile.EXE", "") {
		t.Fatal("matching should ignore case")
	}
	p := DetectRule{Path: "*/Path of Exile 2/*"}
	if !p.match("windows", "PathOfExileSteam.exe", `C:/Steam/steamapps/common/Path of Exile 2/PathOfExileSteam.exe`) {
		t.Fatal("path glob should cross slashes")
	}
	if p.match("windows", "PathOfExileSteam.exe", `C:/Steam/steamapps/common/Path of Exile/PathOfExileSteam.exe`) {
		t.Fatal("PoE 1 matched the PoE 2 rule")
	}
}

func TestManifestValidation(t *testing.T) {
	good := Manifest{ID: "poe", Name: "Path of Exile", Detect: []DetectRule{{Process: "x"}}, Network: []string{"poe.ninja"}}
	if err := good.validate(); err != nil {
		t.Fatal(err)
	}
	bad := []Manifest{
		{ID: "Bad Id", Name: "x", Detect: good.Detect},
		{ID: "x", Detect: good.Detect},
		{ID: "x", Name: "x"},
		{ID: "x", Name: "x", Detect: []DetectRule{{}}},
		{ID: "x", Name: "x", Detect: good.Detect, Clipboard: &ClipSpec{Match: "("}},
		{ID: "x", Name: "x", Detect: good.Detect, Network: []string{"https://poe.ninja"}},
	}
	for i, m := range bad {
		if m.validate() == nil {
			t.Errorf("bad manifest %d accepted", i)
		}
	}
	if !good.allowedHost("poe.ninja") || !good.allowedHost("www.POE.ninja") || good.allowedHost("evilpoe.ninja") || good.allowedHost("poe.ninja.evil.com") {
		t.Fatal("allowedHost is wrong")
	}
}

func TestLoadPacksSkipsBrokenOnes(t *testing.T) {
	root := t.TempDir()
	write := func(rel, s string) {
		p := filepath.Join(root, rel)
		os.MkdirAll(filepath.Dir(p), 0o755)
		os.WriteFile(p, []byte(s), 0o644)
	}
	write("good/pack.json", `{"id":"good","name":"Good","detect":[{"process":"g"}]}`)
	write("good/index.html", "<p>hi")
	write("noindex/pack.json", `{"id":"noindex","name":"N","detect":[{"process":"n"}]}`)
	write("broken/pack.json", `{`)
	write("broken/index.html", "")
	packs, errs := loadPacks([]string{root})
	if len(packs) != 1 || packs["good"] == nil || len(errs) != 2 {
		t.Fatalf("packs %v errs %v", packs, errs)
	}
}

func TestResolveTail(t *testing.T) {
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "logs"), 0o755)
	log := filepath.Join(dir, "logs", "Client.txt")
	os.WriteFile(log, nil, 0o644)
	exe := filepath.ToSlash(filepath.Join(dir, "PathOfExile.exe"))
	got := resolveTail([]string{"%NOPE_NOT_SET%/x.txt", "%EXE_DIR%/missing.txt", "%EXE_DIR%/logs/Client.txt"}, exe)
	if got != log {
		t.Fatalf("got %q want %q", got, log)
	}
	if resolveTail([]string{"%EXE_DIR%/logs/Client.txt"}, "") != "" {
		t.Fatal("no exe should give no path")
	}
}

func TestTailSendsBacklogThenNewLines(t *testing.T) {
	path := filepath.Join(t.TempDir(), "Client.txt")
	os.WriteFile(path, []byte("one\r\ntwo\nthr"), 0o644)
	var mu sync.Mutex
	var got []string
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go tailFile(ctx, path, func(lines []string, backlog bool) {
		mu.Lock()
		defer mu.Unlock()
		tag := "+"
		if backlog {
			tag = "B"
		}
		got = append(got, tag+strings.Join(lines, "|"))
	})
	time.Sleep(100 * time.Millisecond)
	f, _ := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	f.WriteString("ee\nfour\n")
	f.Close()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(got)
		mu.Unlock()
		if n >= 2 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	mu.Lock()
	defer mu.Unlock()
	if strings.Join(got, " ") != "Bone|two +three|four" {
		t.Fatalf("got %q", got)
	}
}
