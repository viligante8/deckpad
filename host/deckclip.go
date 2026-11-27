package main

// The Deck's Paste button: DeckPad's browser view (screen.qml) asks for the text on this computer's
// clipboard, to put a password from a password manager (1Password on the Mac, or on a phone through
// Universal Clipboard) into a sign-in form without typing it on the Deck.
//
//	POST /deck/clipboard   → {"text": "…", "host": "…"}
//
// Only for the Deck on the cable and this computer (onlyLocal), only on a tap in the screen app's own
// bar (a web page can't call it: it's a POST from QML, and the hub accepts no other origin), never kept
// or logged. Text over 4 KB isn't handed out: that's not a password or a code.

import (
	"net/http"
	"os"
	"strings"
)

const deckClipMax = 4 << 10

func (h *Hub) deckClipboard(w http.ResponseWriter, r *http.Request) {
	if o := r.Header.Get("Origin"); o != "" && o != "null" {
		writeJSON(w, 403, map[string]string{"error": "not for web pages"})
		return
	}
	text, ok := readClipboard()
	if !ok {
		writeJSON(w, 501, map[string]string{"error": "can't read the clipboard on this computer"})
		return
	}
	text = strings.TrimRight(text, "\r\n")
	if len(text) > deckClipMax {
		writeJSON(w, 413, map[string]string{"error": "the clipboard holds more than a password"})
		return
	}
	host, _ := os.Hostname()
	host = strings.TrimSuffix(host, ".local")
	writeJSON(w, 200, map[string]string{"text": text, "host": host})
}
