package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestBrowserProxy(t *testing.T) {
	site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "page") }))
	defer site.Close()
	h := &Hub{packs: map[string]*Pack{"x": {Manifest: Manifest{ID: "x"}}}}
	proxy := httptest.NewServer(http.HandlerFunc(h.proxy))
	defer proxy.Close()
	pu, _ := url.Parse(proxy.URL)
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(pu)}}

	resp, err := client.Get(site.URL) // any site goes through, for the Deck and this Mac
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || string(body) != "page" {
		t.Errorf("proxied page: %d %q", resp.StatusCode, body)
	}
	if fromDeckOrHere("10.0.0.5:1234") || !fromDeckOrHere("192.168.77.1:1234") || !fromDeckOrHere("127.0.0.1:1") {
		t.Error("the proxy is for the Deck on the cable and this Mac only")
	}
}

func TestSitesPage(t *testing.T) {
	h := &Hub{active: "b", packs: map[string]*Pack{
		"a": {Manifest: Manifest{ID: "a", Name: "Game A", Bookmarks: []Bookmark{{Name: "Wiki", URL: "https://wiki.example/"}, {Name: "Same", URL: "https://same.example/"}}}},
		"b": {Manifest: Manifest{ID: "b", Name: "Game B", Bookmarks: []Bookmark{{Name: "Same", URL: "https://same.example/", Note: "shared"}}}},
	}}
	rec := httptest.NewRecorder()
	h.sites(rec, httptest.NewRequest("GET", "/sites", nil))
	page := rec.Body.String()
	if a, b := strings.Index(page, "Game A"), strings.Index(page, "Game B"); a < 0 || b < 0 || b > a {
		t.Errorf("the pack on the Deck comes first: %q", page)
	}
	if strings.Count(page, "same.example") != 1 {
		t.Error("a site listed by two packs shows once")
	}
	if !strings.Contains(page, "wiki.example") {
		t.Error("other packs' bookmarks follow")
	}
	for _, bad := range []Bookmark{{Name: "", URL: "https://x/"}, {Name: "x", URL: "javascript:alert(1)"}, {Name: "x", URL: "/relative"}} {
		if bad.validate() == nil {
			t.Errorf("accepted %+v", bad)
		}
	}
}
