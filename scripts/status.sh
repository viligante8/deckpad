#!/bin/bash
# Show what's installed and running on the Deck, the USB state, and whether the Mac sees DeckPad.
set -uo pipefail
source "$(dirname "$0")/lib.sh"

echo "== Deck ($DECK_HOST) =="
deck "$INSTALLED install --check 2>/dev/null || echo 'not installed'
curl -s --max-time 2 localhost:8765/api/info | python3 -c 'import json,sys; i=json.load(sys.stdin); print(json.dumps({\"version\": i[\"version\"], \"usb\": i[\"usb\"], \"net\": i[\"net\"]}, indent=2))' 2>/dev/null || echo 'daemon not answering'"
echo "== Mac =="
system_profiler SPUSBHostDataType 2>/dev/null | grep -A8 -i deckpad || echo "Mac does not see DeckPad over USB"
port=$(networksetup -listallhardwareports | awk '/Hardware Port: DeckPad/{getline; print $2}')
if [ -n "$port" ]; then
  echo "USB network: $port $(ipconfig getifaddr "$port" || echo '(no address yet)')"
else
  echo "USB network: no DeckPad network port"
fi
