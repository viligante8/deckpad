#!/bin/bash
# Copy bin/ and src/ to ~/deckpad on the Steam Deck, then install that build
# (root-owned copy in /home/.deckpad, daemon restarted). Run from the Mac: ./scripts/deploy.sh
#
# Installing uses the one sudo rule `deckpad install --dev` sets up. The first time, on a
# Deck without it, run once: ./scripts/deck.sh -t 'sudo ~/deckpad/bin/deckpad install --dev'
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/lib.sh

COPYFILE_DISABLE=1 tar --no-mac-metadata --no-xattrs --exclude='__pycache__' -czf - bin src \
  | deck 'rm -rf ~/deckpad.new && mkdir -p ~/deckpad.new && tar -xzf - -C ~/deckpad.new && rm -rf ~/deckpad && mv ~/deckpad.new ~/deckpad'
deck "if [ -x $INSTALLED ]; then sudo -n $INSTALLED install --dev --from \$HOME/deckpad; else
  echo 'DeckPad is not installed yet. Once: ./scripts/deck.sh -t \"sudo ~/deckpad/bin/deckpad install --dev\"' >&2; exit 1; fi"
deck "$INSTALLED --version"
