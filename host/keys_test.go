package main

import (
	"slices"
	"testing"
)

func TestParseChord(t *testing.T) {
	ok := map[string][]uint16{
		"ctrl+c":         {0x11, 'C'},
		"Ctrl + Alt + C": {0x11, 0x12, 'C'},
		"f5":             {0x74},
		"shift+enter":    {0x10, 0x0D},
		"1":              {'1'},
	}
	for in, want := range ok {
		got, err := parseChord(in)
		if err != nil || !slices.Equal(got, want) {
			t.Errorf("parseChord(%q) = %v, %v; want %v", in, got, err, want)
		}
	}
	for _, bad := range []string{"", "ctrl", "c+ctrl", "ctrl+ctrl+c", "ctrl+c+v", "win+r", "ctrl+%"} {
		if _, err := parseChord(bad); err == nil {
			t.Errorf("parseChord(%q) should fail", bad)
		}
	}
}

func TestManifestButtonsAndPress(t *testing.T) {
	m := Manifest{ID: "x", Name: "X", Detect: []DetectRule{{Process: "x.exe"}},
		Buttons: map[string]string{"R4": "price"}, Press: []string{"Ctrl + C"}}
	if err := m.validate(); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(m.Press, []string{"ctrl+c"}) {
		t.Errorf("press not normalised: %q", m.Press)
	}
	for _, b := range []map[string]string{{"STEAM": "a"}, {"QAM": "a"}, {"R9": "a"}, {"R4": "Price!"}} {
		m.Buttons = b
		if m.validate() == nil {
			t.Errorf("buttons %v should be refused", b)
		}
	}
	m.Buttons, m.Press = nil, []string{"win+r"}
	if m.validate() == nil {
		t.Error("an unknown key in press should be refused")
	}
}

func TestDeckMacro(t *testing.T) {
	codes, _ := parseChord("ctrl+c")
	if m, _ := deckMacro(codes, nil); m != "{ctrl+c}" {
		t.Fatalf("ctrl+c → %s", m)
	}
	codes, _ = parseChord("ctrl+shift+f5")
	if m, _ := deckMacro(codes, nil); m != "{ctrl+shift+f5}" {
		t.Fatalf("ctrl+shift+f5 → %s", m)
	}
	codes, _ = parseChord("enter")
	if m, _ := deckMacro(codes, nil); m != "{enter}" {
		t.Fatalf("enter → %s", m)
	}
}
