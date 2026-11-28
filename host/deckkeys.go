package main

// The Deck's own USB keyboard, for pressing keys on the computer the Deck is plugged into. The agent
// that runs inside the hub (on that same computer) uses it where the OS gives programs no way to press
// keys without a permission (macOS), and it's a real keyboard to every OS and game alike. The agent
// still decides whether to press: the pack's game in front, one chord per request.

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
)

// deckKeysURL is set by the hub when its own agent runs: the Deck's /api/keys over the cable.
var deckKeysURL string

var vkNames = func() map[uint16]string {
	m := map[uint16]string{}
	for name, code := range chordKeys {
		m[code] = name
	}
	for name, code := range chordMods {
		m[code] = name
	}
	return m
}()

// deckMacro turns a chord's codes into the Deck keyboard's macro text ("{ctrl+c}"). mapMods swaps
// modifiers for the OS (macOS: Cmd for the text-box chords).
func deckMacro(codes []uint16, mapMods func(mods []string, key string) []string) (string, error) {
	var mods []string
	key := ""
	for i, c := range codes {
		name, ok := vkNames[c]
		if !ok {
			return "", fmt.Errorf("no key for code %#x", c)
		}
		if i == len(codes)-1 {
			key = name
		} else {
			mods = append(mods, name)
		}
	}
	if mapMods != nil {
		mods = mapMods(mods, key)
	}
	return "{" + strings.Join(append(mods, key), "+") + "}", nil
}

// pressOnDeck types the chord with the Deck's keyboard and waits about as long as that takes (12 ms a
// report), so a paste's clipboard isn't put back before the game read it.
func pressOnDeck(codes []uint16, mapMods func(mods []string, key string) []string) error {
	if deckKeysURL == "" {
		return errNoPress
	}
	macro, err := deckMacro(codes, mapMods)
	if err != nil {
		return err
	}
	// force: the agent checked the game is in front (the Deck's own check only knows Moonlight).
	body, _ := json.Marshal(map[string]any{"keys": macro, "force": true})
	resp, err := (&http.Client{Timeout: 3 * time.Second}).Post(deckKeysURL, "application/json", bytes.NewReader(body))
	if err != nil {
		return errors.New("the Deck isn't reachable over the cable to type it")
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		var e struct {
			Error string `json:"error"`
		}
		json.NewDecoder(resp.Body).Decode(&e)
		return fmt.Errorf("the Deck's keyboard: %s", e.Error)
	}
	time.Sleep(time.Duration(len(codes)*2+2) * 12 * time.Millisecond)
	return nil
}
