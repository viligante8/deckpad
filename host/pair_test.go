package main

import (
	"bufio"
	"crypto/tls"
	"encoding/json"
	"net"
	"strings"
	"testing"
)

func TestPairingCodes(t *testing.T) {
	code := newCode()
	if len(code) != 24 {
		t.Fatalf("code %q", code)
	}
	shown := formatCode(code)
	if strings.Count(shown, "-") != 5 {
		t.Fatalf("shown as %q", shown)
	}
	for _, typed := range []string{shown, strings.ToLower(shown), " " + strings.ReplaceAll(shown, "-", " ") + "\n"} {
		got, err := normalizeCode(typed)
		if err != nil || got != code {
			t.Fatalf("%q -> %q, %v", typed, got, err)
		}
	}
	for _, bad := range []string{"", "ABCD", shown + "A", strings.Replace(shown, string(code[0]), "1", 1)} {
		if _, err := normalizeCode(bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

func TestPairingFile(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("LOCALAPPDATA", home)
	if _, err := readPairing(); err == nil || err.Error() != errNotPairedYet {
		t.Fatalf("unpaired: %v", err)
	}
	code, created, err := hubPairing()
	if err != nil || !created {
		t.Fatal(created, err)
	}
	again, created, err := hubPairing()
	if err != nil || created || again != code {
		t.Fatal("the hub's code changed", created, err)
	}
	if err := savePairing("nope"); err == nil {
		t.Fatal("saved a bad code")
	}
	other := newCode()
	if err := savePairing(formatCode(other)); err != nil {
		t.Fatal(err)
	}
	if got, _ := readPairing(); got != other {
		t.Fatalf("read %q", got)
	}
}

// pairOver runs both sides of the handshake over an in-memory connection.
func pairOver(t *testing.T, hubCode, agentCode string) (hubErr, agentErr error, hello Msg) {
	t.Helper()
	conf, err := hubTLS()
	if err != nil {
		t.Fatal(err)
	}
	a, b := net.Pipe()
	hubSide, agentSide := tls.Server(a, conf), tls.Client(b, agentTLS())
	done := make(chan struct{})
	go func() {
		defer close(done)
		sc := bufio.NewScanner(hubSide)
		hello, hubErr = hubAuth(hubSide, sc, hubCode)
		if hubErr == nil { // what the session sends next must reach the agent too
			json.NewEncoder(hubSide).Encode(Msg{T: "watch"})
		}
		hubSide.Close()
	}()
	r := bufio.NewReader(agentSide)
	agentErr = agentAuth(agentSide, r, agentCode, Msg{T: "hello", Host: "PC", Version: Version})
	if agentErr == nil {
		line, err := r.ReadBytes('\n')
		var m Msg
		if err != nil || json.Unmarshal(line, &m) != nil || m.T != "watch" {
			t.Errorf("after the welcome: %q %v", line, err)
		}
	}
	agentSide.Close()
	<-done
	return hubErr, agentErr, hello
}

func TestPairingHandshake(t *testing.T) {
	code := newCode()
	hubErr, agentErr, hello := pairOver(t, code, code)
	if hubErr != nil || agentErr != nil || hello.Host != "PC" {
		t.Fatalf("same code: hub %v, agent %v, hello %+v", hubErr, agentErr, hello)
	}
	hubErr, agentErr, _ = pairOver(t, code, newCode())
	if hubErr == nil || agentErr == nil || !strings.Contains(agentErr.Error(), "refused") {
		t.Fatalf("wrong code: hub %v, agent %v", hubErr, agentErr)
	}
}

// A hub that doesn't know the code (one that answered the broadcast, say) can't make the agent go on, even if it
// welcomes everyone.
func TestAgentRefusesAHubWithoutTheCode(t *testing.T) {
	conf, _ := hubTLS()
	a, b := net.Pipe()
	rogue, agentSide := tls.Server(a, conf), tls.Client(b, agentTLS())
	go func() {
		sc := bufio.NewScanner(rogue)
		rogue.Handshake()
		sc.Scan()
		var hello Msg
		json.Unmarshal(sc.Bytes(), &hello)
		replayed := hello.Proof // the agent's own proof sent back, and a proof made with another code
		json.NewEncoder(rogue).Encode(Msg{T: "welcome", Proof: replayed})
		rogue.Close()
	}()
	err := agentAuth(agentSide, bufio.NewReader(agentSide), newCode(), Msg{T: "hello"})
	if err == nil || !strings.Contains(err.Error(), "doesn't know") {
		t.Fatalf("agent went on with a rogue hub: %v", err)
	}
	agentSide.Close()

	code := newCode()
	a, b = net.Pipe()
	rogue, agentSide = tls.Server(a, conf), tls.Client(b, agentTLS())
	go func() {
		sc := bufio.NewScanner(rogue)
		rogue.Handshake()
		sc.Scan()
		p, _ := proof(newCode(), "hub", rogue.ConnectionState())
		json.NewEncoder(rogue).Encode(Msg{T: "welcome", Proof: p})
		rogue.Close()
	}()
	if err := agentAuth(agentSide, bufio.NewReader(agentSide), code, Msg{T: "hello"}); err == nil {
		t.Fatal("agent accepted another code's proof")
	}
	agentSide.Close()
}

// An agent from before pairing (plain JSON, no TLS) is turned away.
func TestHubRefusesPlainAgents(t *testing.T) {
	conf, _ := hubTLS()
	a, b := net.Pipe()
	hubSide := tls.Server(a, conf)
	go func() {
		b.Write([]byte(`{"t":"hello","host":"OLD"}` + "\n"))
		b.Close()
	}()
	if _, err := hubAuth(hubSide, bufio.NewScanner(hubSide), newCode()); err == nil || !strings.Contains(err.Error(), "TLS") {
		t.Fatalf("plain agent: %v", err)
	}
}
