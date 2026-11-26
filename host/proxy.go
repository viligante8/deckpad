package main

import (
	"context"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// The Deck's browser proxy: DeckPad's screen app opens web pages (a pack's links: a wiki, the trade
// site) through the Mac, over the USB cable, so the Deck needs no network of its own. Only for the
// Deck and this Mac, and only for the hosts packs list in pack.json "browse" (subdomains included).

const ProxyPort = 8769

func (h *Hub) runProxy(ctx context.Context) {
	srv := &http.Server{
		Addr:              fmt.Sprintf(":%d", ProxyPort),
		Handler:           http.HandlerFunc(h.proxy),
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() { <-ctx.Done(); srv.Close() }()
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Printf("hub: no browser proxy for the Deck: %v", err)
	}
}

var blockedOnce sync.Map // host -> true: say each blocked host once

func (h *Hub) browseAllowed(host string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, p := range h.packs {
		if allowedHost(p.Browse, host) {
			return true
		}
	}
	return false
}

func (h *Hub) proxy(w http.ResponseWriter, r *http.Request) {
	if !fromDeckOrHere(r.RemoteAddr) {
		http.Error(w, "only for the Deck", http.StatusForbidden)
		return
	}
	host := r.Host
	if r.Method != http.MethodConnect {
		host = r.URL.Host
	}
	name := host
	if h, _, err := net.SplitHostPort(host); err == nil {
		name = h
	}
	if !h.browseAllowed(name) {
		if _, seen := blockedOnce.LoadOrStore(name, true); !seen {
			log.Printf("hub: browser proxy: %s isn't in any pack's browse list", name)
		}
		http.Error(w, "not in a pack's browse list", http.StatusForbidden)
		return
	}
	if r.Method == http.MethodConnect {
		tunnel(w, host)
		return
	}
	// Plain http: forward the request as is (absolute URL), minus the proxy's own headers.
	out := r.Clone(r.Context())
	out.RequestURI = ""
	for _, k := range []string{"Proxy-Connection", "Proxy-Authorization", "Connection", "Keep-Alive", "Te", "Trailer", "Upgrade"} {
		out.Header.Del(k)
	}
	resp, err := http.DefaultTransport.RoundTrip(out)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	for k, vs := range resp.Header {
		for _, v := range vs {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(resp.StatusCode)
	io.Copy(w, resp.Body)
}

// tunnel: HTTPS goes through as an opaque byte stream (CONNECT); the proxy never sees inside it.
func tunnel(w http.ResponseWriter, hostport string) {
	if !strings.Contains(hostport, ":") {
		hostport += ":443"
	}
	upstream, err := net.DialTimeout("tcp", hostport, 10*time.Second)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		upstream.Close()
		http.Error(w, "can't tunnel", http.StatusInternalServerError)
		return
	}
	client, buf, err := hj.Hijack()
	if err != nil {
		upstream.Close()
		return
	}
	client.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n"))
	if n := buf.Reader.Buffered(); n > 0 { // bytes the client sent after the CONNECT line
		b, _ := buf.Reader.Peek(n)
		upstream.Write(b)
	}
	done := make(chan struct{}, 2)
	go func() { io.Copy(upstream, client); done <- struct{}{} }()
	go func() { io.Copy(client, upstream); done <- struct{}{} }()
	<-done
	client.Close()
	upstream.Close()
}

func fromDeckOrHere(remote string) bool {
	host, _, err := net.SplitHostPort(remote)
	if err != nil {
		return false
	}
	ip := net.ParseIP(host)
	_, cable, _ := net.ParseCIDR(cableNet)
	return ip != nil && (ip.IsLoopback() || cable.Contains(ip))
}
