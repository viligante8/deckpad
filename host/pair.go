package main

// Pairing: the hub and its agents share a pairing code, and neither one trusts the other without it. An
// agent presses keys and reads files and the clipboard on its computer for the hub it's connected to, and it
// finds that hub by a broadcast anyone on the LAN can send. The hub puts what agents send on the Deck.
//
// The link is TLS. The hub makes up its certificate at each start, so there's nothing to check it against.
// Instead, each side proves it knows the code with an HMAC over the TLS session's exported keying material
// (RFC 8446 7.5), so a proof holds for that one connection only. A man in the middle has two sessions with two
// different keys and can't pass a proof from one to the other. The code (120 random bits) never crosses the link.
//
//	agent -> hub  {"t":"hello","host":...,"proof":"<hmac(code, agent key)>"}
//	hub -> agent  {"t":"welcome","proof":"<hmac(code, hub key)>"}, then watch, press, files…
//	hub -> agent  {"t":"refused","error":"…"}                          (and it hangs up)
//
// The code lives in DeckPad's folder (~/.deckpad/pairing, %LOCALAPPDATA%\DeckPad\pairing). Both roles use
// the same file, so an agent on the hub's own computer is paired already.

import (
	"bufio"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base32"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	pairingBytes    = 15 // 120 bits: 24 base32 letters, shown as 6 groups of 4
	authTimeout     = 10 * time.Second
	exporterLabel   = "EXPORTER-deckpad-agent-link"
	errNotPairedYet = "not paired"
)

var codeEncoding = base32.StdEncoding.WithPadding(base32.NoPadding)

// configDir: DeckPad's folder for this user.
func configDir() string {
	if runtime.GOOS == "windows" {
		if dir := os.Getenv("LOCALAPPDATA"); dir != "" {
			return filepath.Join(dir, "DeckPad")
		}
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".deckpad")
}

func pairingPath() string { return filepath.Join(configDir(), "pairing") }

// normalizeCode accepts a code as people type it (any case, dashes or spaces anywhere) and returns its
// letters, or an error if it isn't a whole code.
func normalizeCode(s string) (string, error) {
	s = strings.ToUpper(strings.Map(func(r rune) rune {
		if r == '-' || r == ' ' || r == '\t' || r == '\n' || r == '\r' {
			return -1
		}
		return r
	}, s))
	raw, err := codeEncoding.DecodeString(s)
	if err != nil || len(raw) != pairingBytes || codeEncoding.EncodeToString(raw) != s {
		return "", errors.New("that isn't a pairing code (24 letters and digits, as `deckhost pair` shows it on the hub's computer)")
	}
	return s, nil
}

// formatCode: ABCD-EFGH-… for reading out and typing.
func formatCode(code string) string {
	var parts []string
	for i := 0; i < len(code); i += 4 {
		parts = append(parts, code[i:min(i+4, len(code))])
	}
	return strings.Join(parts, "-")
}

func newCode() string {
	raw := make([]byte, pairingBytes)
	if _, err := rand.Read(raw); err != nil {
		panic(err) // crypto/rand doesn't fail on the systems Go supports
	}
	return codeEncoding.EncodeToString(raw)
}

// readPairing: this computer's code, or an error saying how to pair.
func readPairing() (string, error) {
	b, err := os.ReadFile(pairingPath())
	if errors.Is(err, os.ErrNotExist) {
		return "", errors.New(errNotPairedYet)
	}
	if err != nil {
		return "", err
	}
	code, err := normalizeCode(string(b))
	if err != nil {
		return "", fmt.Errorf("%s: %w", pairingPath(), err)
	}
	return code, nil
}

func savePairing(code string) error {
	code, err := normalizeCode(code)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(configDir(), 0o700); err != nil {
		return err
	}
	tmp := pairingPath() + ".tmp"
	if err := os.WriteFile(tmp, []byte(code+"\n"), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, pairingPath())
}

// hubPairing: the hub's code, made the first time it's needed.
func hubPairing() (code string, created bool, err error) {
	code, err = readPairing()
	if err == nil || err.Error() != errNotPairedYet {
		return code, false, err
	}
	code = newCode()
	return code, true, savePairing(code)
}

// proof: what one side sends to show it knows the code, for this TLS session only.
func proof(code, role string, cs tls.ConnectionState) (string, error) {
	key, err := cs.ExportKeyingMaterial(exporterLabel, []byte(role), 32)
	if err != nil {
		return "", err
	}
	mac := hmac.New(sha256.New, []byte(code))
	mac.Write([]byte(role))
	mac.Write(key)
	return base64.RawStdEncoding.EncodeToString(mac.Sum(nil)), nil
}

func proofOK(code, role string, cs tls.ConnectionState, got string) bool {
	want, err := proof(code, role, cs)
	return err == nil && got != "" && hmac.Equal([]byte(want), []byte(got))
}

// hubTLS: a certificate made up for this run. Agents don't check it (they check the hub's proof instead).
func hubTLS() (*tls.Config, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	serial, _ := rand.Int(rand.Reader, big.NewInt(1<<62))
	tmpl := &x509.Certificate{SerialNumber: serial, Subject: pkix.Name{CommonName: "DeckPad hub"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().AddDate(10, 0, 0),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return nil, err
	}
	return &tls.Config{MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}, nil
}

// agentTLS: the hub's certificate isn't verified on purpose: the hub's proof of the pairing code is what
// the agent trusts, and it's bound to this TLS session.
func agentTLS() *tls.Config {
	return &tls.Config{MinVersion: tls.VersionTLS13, InsecureSkipVerify: true}
}

// hubAuth runs the hub's side of the handshake: TLS, the agent's hello and proof, the hub's welcome. On
// success it returns the hello; the connection is then ready for the session.
func hubAuth(tc *tls.Conn, sc *bufio.Scanner, code string) (Msg, error) {
	tc.SetDeadline(time.Now().Add(authTimeout))
	defer tc.SetDeadline(time.Time{})
	if err := tc.Handshake(); err != nil {
		return Msg{}, fmt.Errorf("no TLS (%v): an agent older than 0.2.0, or not DeckPad", err)
	}
	if !sc.Scan() {
		return Msg{}, errors.New("hung up before saying hello")
	}
	var m Msg
	if json.Unmarshal(sc.Bytes(), &m) != nil || m.T != "hello" {
		return Msg{}, errors.New("didn't say hello")
	}
	cs := tc.ConnectionState()
	enc := json.NewEncoder(tc)
	if !proofOK(code, "agent", cs, m.Proof) {
		enc.Encode(Msg{T: "refused", Error: "wrong pairing code: run `deckhost pair` on the hub's computer and `deckhost pair <code>` here"})
		return Msg{}, fmt.Errorf("%s has the wrong pairing code", m.Host)
	}
	p, err := proof(code, "hub", cs)
	if err != nil {
		return Msg{}, err
	}
	if err := enc.Encode(Msg{T: "welcome", Proof: p}); err != nil {
		return Msg{}, err
	}
	return m, nil
}

// agentAuth runs the agent's side: TLS, hello with its proof, and the hub's proof back. Nothing the hub
// sends is acted on before that.
func agentAuth(tc *tls.Conn, r *bufio.Reader, code string, hello Msg) error {
	tc.SetDeadline(time.Now().Add(authTimeout))
	defer tc.SetDeadline(time.Time{})
	if err := tc.Handshake(); err != nil {
		return fmt.Errorf("no TLS (%v): a hub older than 0.2.0?", err)
	}
	cs := tc.ConnectionState()
	p, err := proof(code, "agent", cs)
	if err != nil {
		return err
	}
	hello.Proof = p
	if err := json.NewEncoder(tc).Encode(hello); err != nil {
		return err
	}
	line, err := r.ReadBytes('\n')
	if err != nil {
		return fmt.Errorf("the hub hung up: %v", err)
	}
	var m Msg
	if json.Unmarshal(line, &m) != nil {
		return errors.New("the hub didn't answer the hello")
	}
	if m.T == "refused" {
		return fmt.Errorf("the hub refused: %s", m.Error)
	}
	if m.T != "welcome" || !proofOK(code, "hub", cs, m.Proof) {
		return errors.New("this hub doesn't know the pairing code: not ours")
	}
	return nil
}
