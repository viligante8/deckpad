#!/bin/bash
# Copy bin/ and src/ to ~/deckpad on the Steam Deck (replacing the previous copy).
# Run from the Mac: ./scripts/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/.."

DECK_HOST="${DECK_HOST:-192.168.254.25}"
KEY="${DECK_KEY:-$HOME/.ssh/steamdeck}"

deck() { ssh -i "$KEY" -o ConnectTimeout=5 -o BatchMode=yes "deck@$DECK_HOST" "$@"; }

COPYFILE_DISABLE=1 tar --no-mac-metadata --no-xattrs --exclude='__pycache__' -czf - bin src \
  | deck 'rm -rf ~/deckpad.new && mkdir -p ~/deckpad.new && tar -xzf - -C ~/deckpad.new && rm -rf ~/deckpad && mv ~/deckpad.new ~/deckpad'
deck '~/deckpad/bin/deckpad --version'
