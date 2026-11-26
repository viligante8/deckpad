#!/bin/bash
# Show the gadget and daemon state on the Deck, and whether the Mac sees DeckPad.
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"

echo "== Deck =="
"$DIR/deck.sh" 'sudo ~/deckpad/bin/deckpad gadget status; systemctl is-active deckpad >/dev/null && echo "daemon: running" || echo "daemon: stopped"'
echo "== Mac =="
system_profiler SPUSBHostDataType 2>/dev/null | grep -A8 -i deckpad || echo "Mac does not see DeckPad"
