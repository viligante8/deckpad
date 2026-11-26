package main

import (
	"fmt"
	"runtime"
	"strings"
)

// Key chords a pack may have the agent press on the gaming PC, like "ctrl+c": modifiers first, one key
// last. A pack lists the chords it uses in pack.json ("press"); the agent presses one only while that
// pack's game is in front. Codes are Windows virtual-key codes.

var chordMods = map[string]uint16{"ctrl": 0x11, "shift": 0x10, "alt": 0x12}

var chordKeys = func() map[string]uint16 {
	m := map[string]uint16{
		"enter": 0x0D, "esc": 0x1B, "tab": 0x09, "space": 0x20, "backspace": 0x08, "delete": 0x2E,
		"home": 0x24, "end": 0x23, "pageup": 0x21, "pagedown": 0x22,
		"left": 0x25, "up": 0x26, "right": 0x27, "down": 0x28,
	}
	for c := 'a'; c <= 'z'; c++ {
		m[string(c)] = uint16(c - 'a' + 'A')
	}
	for c := '0'; c <= '9'; c++ {
		m[string(c)] = uint16(c)
	}
	for i := 1; i <= 12; i++ {
		m[fmt.Sprintf("f%d", i)] = uint16(0x70 + i - 1)
	}
	return m
}()

// parseChord: "ctrl+alt+c" → the modifiers' codes, then the key's.
func parseChord(s string) ([]uint16, error) {
	parts := strings.Split(strings.ToLower(strings.TrimSpace(s)), "+")
	var codes []uint16
	seen := map[string]bool{}
	for i, p := range parts {
		p = strings.TrimSpace(p)
		last := i == len(parts)-1
		if code, ok := chordMods[p]; ok && !last {
			if seen[p] {
				return nil, fmt.Errorf("key chord %q: %s twice", s, p)
			}
			seen[p] = true
			codes = append(codes, code)
			continue
		}
		code, ok := chordKeys[p]
		if !ok || !last {
			return nil, fmt.Errorf("key chord %q: %q isn't a key here (modifiers ctrl, shift, alt, then one key)", s, p)
		}
		codes = append(codes, code)
	}
	return codes, nil
}

// normChord: the chord as packs and the hub compare it.
func normChord(s string) string {
	return strings.ReplaceAll(strings.ToLower(strings.TrimSpace(s)), " ", "")
}

var errNoPress = fmt.Errorf("pressing keys isn't supported on %s yet", runtime.GOOS)
