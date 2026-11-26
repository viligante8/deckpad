#!/bin/bash
# Run a command on the Steam Deck over SSH (or open a shell with no args).
#   ./scripts/deck.sh                       # interactive shell
#   ./scripts/deck.sh 'sudo ~/usbpad/gadget-up.sh'
#   ./scripts/deck.sh 'bash -s' < some-local-script.sh   # run a local script remotely
set -euo pipefail
DECK_HOST="${DECK_HOST:-192.168.254.25}"
KEY="${DECK_KEY:-$HOME/.ssh/steamdeck}"
exec ssh -i "$KEY" -o ConnectTimeout=5 "deck@$DECK_HOST" "$@"
