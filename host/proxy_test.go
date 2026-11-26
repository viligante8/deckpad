package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

func TestBrowserProxy(t *testing.T) {
	site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "page") }))
	defer site.Close()
	h := &Hub{packs: map[string]*Pack{"x": {Manifest: Manifest{ID: "x", Browse: []string{"127.0.0.1"}}}}}
	proxy := httptest.NewServer(http.HandlerFunc(h.proxy))
	defer proxy.Close()
	pu, _ := url.Parse(proxy.URL)
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(pu)}}

	resp, err := client.Get(site.URL) // http://127.0.0.1:port: listed
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || string(body) != "page" {
		t.Errorf("allowed host: %d %q", resp.StatusCode, body)
	}

	h.packs["x"].Browse = []string{"example.org"}
	resp, err = client.Get(site.URL)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Errorf("unlisted host: %d, want 403", resp.StatusCode)
	}
}
