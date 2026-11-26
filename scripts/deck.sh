#!/bin/bash
# Run a command on the Steam Deck over SSH (or open a shell with no args).
#   ./scripts/deck.sh                       # interactive shell
#   ./scripts/deck.sh 'deckpad/bin/deckpad info'
#   ./scripts/deck.sh 'bash -s' < some-local-script.sh   # run a local script remotely
set -euo pipefail
source "$(dirname "$0")/lib.sh"
SSH_OPTS=("${SSH_OPTS[@]/BatchMode=yes/BatchMode=no}")
exec ssh "${SSH_OPTS[@]}" "deck@$DECK_HOST" "$@"
