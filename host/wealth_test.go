package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestWealthSnapshot(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "ggg.json"), []byte(`{"client_id":"a","client_secret":"b","redirect_uri":"https://x/cb","contact":"c"}`), 0o600)
	os.WriteFile(filepath.Join(dir, "ggg-token.json"), []byte(`{"access_token":"T","expires":"`+time.Now().Add(time.Hour).Format(time.RFC3339)+`"}`), 0o600)

	var mu sync.Mutex
	var asked []string
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		asked = append(asked, r.URL.Path)
		mu.Unlock()
		switch r.URL.Path {
		case "/stash/Test League":
			io.WriteString(w, `{"stashes":[{"id":"cur","name":"Currency","type":"CurrencyStash","index":0,"metadata":{"colour":"ff0000"}},
				{"id":"fold","name":"Folder","type":"Folder","index":1,"metadata":{"folder":true},"children":[{"id":"kid","name":"In folder","type":"QuadStash","index":0}]},
				{"id":"skip","name":"Dump","type":"NormalStash","index":2}]}`)
		case "/stash/Test League/cur":
			io.WriteString(w, `{"stash":{"id":"cur","items":[{"typeLine":"Divine Orb","frameType":5,"stackSize":3}]}}`)
		case "/stash/Test League/kid": // a tab in a folder: read by its own id (GGG answers 404 to folder/kid)
			io.WriteString(w, `{"stash":{"id":"kid","items":[{"typeLine":"Divine Orb","frameType":5,"stackSize":2}],"children":[{"id":"sub"}]}}`)
		case "/stash/Test League/kid/sub": // a tab's own sub-tab (a map stash's): parent/child
			io.WriteString(w, `{"stash":{"id":"sub","items":[{"typeLine":"Exalted Orb","frameType":5,"stackSize":1}]}}`)
		default:
			http.Error(w, `{"error":{"code":1,"message":"nope"}}`, 404)
		}
	}))
	defer api.Close()

	// A stand-in for the Rust worker: 100c per item, Divine at 150c.
	fake := filepath.Join(t.TempDir(), "worker.sh")
	os.WriteFile(fake, []byte(`#!/bin/sh
echo '{"ready":true}'
while read line; do
  echo "$line" | python3 -c '
import json,sys
r=json.load(sys.stdin); tabs=[]
for t in r["tabs"]:
    rows=[{"name":i["typeLine"],"typeLine":i["typeLine"],"stack":i.get("stackSize",1),"unit":100,"total":100*i.get("stackSize",1)} for i in t["items"]]
    tabs.append({"id":t["id"],"value":sum(x["total"] for x in rows),"rows":rows})
print(json.dumps({"total":sum(t["value"] for t in tabs),"divine":150,"prices":1,"tabs":tabs}))'
done
`), 0o755)

	h := &Hub{opt: HubOptions{DataDir: filepath.Join(dir, "data")}, packs: map[string]*Pack{
		"p": {Manifest: Manifest{ID: "p", Services: []string{"ggg", "wealth"}}}}}
	g := newGGG(dir)
	g.apiURL = api.URL
	h.ggg = g
	h.wealthProc = &wealthWorker{path: fake}
	defer h.wealthProc.stop()
	h.storeWrite("p", "wealth-settings", map[string]any{"league": "Test League", "tabs": []string{"cur", "kid"}})

	if err := h.takeSnapshot(context.Background(), "p"); err != nil {
		t.Fatal(err)
	}
	var snap wealthSnapshot
	if !h.storeRead("p", "wealth-latest", &snap) {
		t.Fatal("no wealth-latest")
	}
	if snap.Total != 600 || snap.Divine != 150 || snap.Values["cur"] != 300 || snap.Values["kid"] != 300 || snap.Items != 3 {
		t.Errorf("snapshot: %+v", snap)
	}
	if len(snap.Rows) != 2 || snap.Rows[0].Name != "Divine Orb" || snap.Rows[0].Stack != 5 || snap.Rows[0].Key == "" {
		t.Errorf("rows merged across tabs: %+v", snap.Rows)
	}
	var hist []wealthPoint
	h.storeRead("p", "wealth-history-test-league", &hist)
	if len(hist) != 1 || hist[0].C != 600 {
		t.Errorf("history: %+v", hist)
	}
	if strings.Contains(strings.Join(asked, ","), "skip") {
		t.Error("an unchosen tab was fetched")
	}

	// Again: the one-read tab is read again, the heavy one (two reads: a sub-tab) comes from the cache,
	// priced again, and the total is still whole.
	mu.Lock()
	asked = nil
	mu.Unlock()
	if err := h.takeSnapshot(context.Background(), "p"); err != nil {
		t.Fatal(err)
	}
	h.storeRead("p", "wealth-latest", &snap)
	got := strings.Join(asked, ",")
	if !strings.Contains(got, "/cur") || strings.Contains(got, "/kid") || snap.Total != 600 {
		t.Errorf("second snapshot read %s, total %v", got, snap.Total)
	}
	for _, tab := range snap.Tabs {
		if tab.ID == "kid" && (tab.Reads != 2 || tab.Guess) {
			t.Errorf("the heavy tab's cost: %+v", tab)
		}
	}
	// An item left out (Wealthy Exile's unticked item): off its tab's value and the total, still listed.
	h.storeWrite("p", "wealth-settings", map[string]any{"league": "Test League", "tabs": []string{"cur", "kid"}, "ignore": []string{snap.Rows[1].Key}})
	if err := h.takeSnapshot(context.Background(), "p"); err != nil {
		t.Fatal(err)
	}
	h.storeRead("p", "wealth-latest", &snap)
	if snap.Total != 500 || snap.Left != 100 || len(snap.Rows) != 2 {
		t.Errorf("left out: total %v, left %v, rows %d", snap.Total, snap.Left, len(snap.Rows))
	}

	// Without a choice, a snapshot takes the tabs that cost one read: not the heavy one.
	cache := h.wealthCache("p", "Test League")
	var list []gggStash
	json.Unmarshal([]byte(`[{"id":"cur","type":"CurrencyStash"},{"id":"kid","type":"QuadStash"},{"id":"u","type":"UniqueStash"},{"id":"skip","type":"NormalStash"}]`), &list)
	var ids []string
	for _, c := range chosenTabs(list, wealthSettings{}, cache) {
		ids = append(ids, c.ID)
	}
	if strings.Join(ids, ",") != "cur,skip" {
		t.Errorf("default tabs: %v", ids)
	}

	// A second one right away is refused (a minute apart at most), through the API.
	srv := httptest.NewServer(h.routes())
	defer srv.Close()
	resp, _ := http.Post(srv.URL+"/api/packs/p/wealth/snapshot", "", nil)
	if resp.StatusCode != 429 {
		t.Errorf("snapshot again: %d", resp.StatusCode)
	}
	resp, _ = http.Get(srv.URL + "/api/packs/p/wealth/tabs")
	var tabs []wealthTab
	json.NewDecoder(resp.Body).Decode(&tabs)
	if len(tabs) != 3 || tabs[1].ID != "kid" || tabs[1].Folder != "Folder" || !tabs[0].Selected || tabs[2].Selected {
		t.Errorf("tabs: %+v", tabs)
	}
}

func TestStoreSafe(t *testing.T) {
	for in, want := range map[string]string{"Hardcore Covens": "hardcore-covens", "SSF Standard (PL123)": "ssf-standard-pl123", "": "league"} {
		if got := storeSafe(in); got != want {
			t.Errorf("%q: %q", in, got)
		}
	}
}

func TestWealthMapStashIsOneRead(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "ggg.json"), []byte(`{"client_id":"a","client_secret":"b","redirect_uri":"https://x/cb","contact":"c"}`), 0o600)
	os.WriteFile(filepath.Join(dir, "ggg-token.json"), []byte(`{"access_token":"T","expires":"`+time.Now().Add(time.Hour).Format(time.RFC3339)+`"}`), 0o600)
	var asked []string
	var mu sync.Mutex
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		asked = append(asked, r.URL.Path)
		mu.Unlock()
		switch r.URL.Path {
		case "/stash/L":
			io.WriteString(w, `{"stashes":[{"id":"maps","name":"Maps","type":"MapStash"}]}`)
		case "/stash/L/maps": // as GGG answers: sub-tabs with counts, no items
			io.WriteString(w, `{"stash":{"id":"maps","type":"MapStash","children":[
				{"id":"a","parent":"maps","type":"MapStash","metadata":{"items":55,"map":{"section":"tier16","name":"Map (Tier 16)"}}},
				{"id":"b","parent":"maps","type":"MapStash","metadata":{"items":2,"map":{"section":"unique","name":"Pillars of Arun"}}},
				{"id":"c","parent":"maps","type":"MapStash","metadata":{"map":{"section":"tier1","name":"Map (Tier 1)"}}}]}}`)
		default:
			http.Error(w, `{"error":{"code":1}}`, 404)
		}
	}))
	defer api.Close()
	fake := filepath.Join(t.TempDir(), "worker.sh")
	os.WriteFile(fake, []byte(`#!/bin/sh
echo '{"ready":true}'
while read line; do
  echo "$line" | python3 -c '
import json,sys
r=json.load(sys.stdin); tabs=[]
for t in r["tabs"]:
    rows=[{"name":m["name"],"typeLine":m["name"],"stack":m["count"],"unit":10,"total":10*m["count"],"category":"maps"} for m in t.get("maps",[])]
    tabs.append({"id":t["id"],"value":sum(x["total"] for x in rows),"rows":rows})
print(json.dumps({"total":sum(t["value"] for t in tabs),"divine":150,"prices":1,"tabs":tabs}))'
done
`), 0o755)
	h := &Hub{opt: HubOptions{DataDir: filepath.Join(dir, "data")}, packs: map[string]*Pack{"p": {Manifest: Manifest{ID: "p", Services: []string{"ggg", "wealth"}}}}}
	g := newGGG(dir)
	g.apiURL = api.URL
	h.ggg = g
	h.wealthProc = &wealthWorker{path: fake}
	defer h.wealthProc.stop()
	h.storeWrite("p", "wealth-settings", map[string]any{"league": "L"}) // default tabs: a map stash is one read, so it's in
	if err := h.takeSnapshot(context.Background(), "p"); err != nil {
		t.Fatal(err)
	}
	var snap wealthSnapshot
	h.storeRead("p", "wealth-latest", &snap)
	if got := strings.Join(asked, ","); got != "/stash/L,/stash/L/maps" {
		t.Errorf("requests: %s, want the list and one read of the map stash", got)
	}
	if snap.Total != 570 || len(snap.Rows) != 2 || snap.Items != 57 {
		t.Errorf("maps valued from the counts: total %v, rows %d, items %d", snap.Total, len(snap.Rows), snap.Items)
	}
}

// GGG refusing the token mid-snapshot (revoked early, seen 2026-11-28) ends the sign-in, so the Deck
// shows "Sign in again" instead of an error under a dashboard that thinks it's signed in.
func TestWealthRefusedTokenSignsOut(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "ggg.json"), []byte(`{"client_id":"a","client_secret":"b","redirect_uri":"https://x/cb","contact":"c"}`), 0o600)
	os.WriteFile(filepath.Join(dir, "ggg-token.json"), []byte(`{"access_token":"T","expires":"`+time.Now().Add(time.Hour).Format(time.RFC3339)+`"}`), 0o600)
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, `{"error":{"code":2,"message":"Invalid token"}}`, 401)
	}))
	defer api.Close()
	h := &Hub{opt: HubOptions{DataDir: filepath.Join(dir, "data")}, packs: map[string]*Pack{"p": {Manifest: Manifest{ID: "p", Services: []string{"ggg", "wealth"}}}}}
	g := newGGG(dir)
	g.apiURL = api.URL
	h.ggg = g
	h.storeWrite("p", "wealth-settings", map[string]any{"league": "L"})
	if err := h.takeSnapshot(context.Background(), "p"); !errors.Is(err, errNotSignedIn) {
		t.Fatalf("snapshot: %v, want errNotSignedIn", err)
	}
	if g.token() != nil {
		t.Error("the refused token is still in use")
	}
	if _, err := os.Stat(filepath.Join(dir, "ggg-token.json")); !os.IsNotExist(err) {
		t.Error("the refused token is still on disk")
	}
}
