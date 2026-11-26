package main

import (
	"encoding/xml"
	"io"
	"slices"
	"strings"
	"testing"
)

func TestWinArgs(t *testing.T) {
	cases := map[string][]string{
		`a b`: {"a", "b"},
		`"C:\Program Files\x.exe" --hub 127.0.0.1`: {`C:\Program Files\x.exe`, "--hub", "127.0.0.1"},
		`""`:                    {""},
		`"say \"hi\""`:          {`say "hi"`},
		`"C:\dir with space\\"`: {`C:\dir with space\`},
		`C:\plain\path`:         {`C:\plain\path`},
	}
	for want, args := range cases {
		if got := winArgs(args); got != want {
			t.Errorf("winArgs(%q) = %s, want %s", args, got, want)
		}
	}
}

func TestServiceArgsAddsALog(t *testing.T) {
	got := serviceArgs("agent", []string{"--hub", "127.0.0.1"}, "/l/agent.log")
	if !slices.Equal(got, []string{"agent", "--hub", "127.0.0.1", "--log", "/l/agent.log"}) {
		t.Errorf("got %q", got)
	}
	got = serviceArgs("hub", []string{"--log=/x.log"}, "/l/hub.log")
	if !slices.Equal(got, []string{"hub", "--log=/x.log"}) {
		t.Errorf("a given --log was overridden: %q", got)
	}
}

// wellFormed: the generated files parse as XML, and the text of every element is collected.
func wellFormed(t *testing.T, doc string) []string {
	t.Helper()
	d := xml.NewDecoder(strings.NewReader(doc))
	d.CharsetReader = func(_ string, r io.Reader) (io.Reader, error) { return r, nil }
	var texts []string
	for {
		tok, err := d.Token()
		if err == io.EOF {
			return texts
		}
		if err != nil {
			t.Fatalf("not well-formed: %v\n%s", err, doc)
		}
		if c, ok := tok.(xml.CharData); ok && strings.TrimSpace(string(c)) != "" {
			texts = append(texts, string(c))
		}
	}
}

func TestLaunchdPlist(t *testing.T) {
	texts := wellFormed(t, launchdPlist("com.deckpad.hub", "/Users/a b/deckhost", []string{"hub", "--reverse", "me@pc&co"}, "/l/hub.log"))
	for _, want := range []string{"com.deckpad.hub", "/Users/a b/deckhost", "hub", "--reverse", "me@pc&co", "/l/hub.log"} {
		if !slices.Contains(texts, want) {
			t.Errorf("plist lacks %q: %q", want, texts)
		}
	}
}

func TestTaskXML(t *testing.T) {
	doc := taskXML(`PC\me`, "a <task>", `C:\Windows\System32\conhost.exe`, `C:\Users\me\AppData\Local\DeckPad\deckhost.exe`,
		[]string{"agent", "--log", `C:\Users\me\My Logs\agent.log`}, `C:\Users\me\AppData\Local\DeckPad`)
	texts := wellFormed(t, doc)
	want := `--headless C:\Users\me\AppData\Local\DeckPad\deckhost.exe agent --log "C:\Users\me\My Logs\agent.log"`
	if !slices.Contains(texts, want) {
		t.Errorf("arguments: %q", texts)
	}
	if !slices.Contains(texts, `PC\me`) || !slices.Contains(texts, "a <task>") {
		t.Errorf("user or description missing: %q", texts)
	}
	if b := utf16File("A"); !slices.Equal(b, []byte{0xFF, 0xFE, 'A', 0}) {
		t.Errorf("utf16File: % x", b)
	}
}
