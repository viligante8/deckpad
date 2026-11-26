#!/bin/bash
# One command for the whole test bed, run from the Mac:
#   deploy and install on the Deck (which restarts the daemon; it brings the USB gadget up),
#   tunnel it to http://localhost:8765 and open it in Chrome.
#
# The tunnel matters: Chrome only exposes the Gamepad API and WebHID to secure pages,
# and http://localhost counts as one. It also keeps the daemon off the LAN.
#
#   ./scripts/testbed.sh              # full run
#   ./scripts/testbed.sh --no-deploy  # just restart + tunnel
# Options for `deckpad serve` go in /etc/default/deckpad on the Deck (DECKPAD_OPTS=...).
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/lib.sh

PORT=8765
deploy=1
while [ $# -gt 0 ]; do
  case "$1" in
    --no-deploy) deploy=0 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
  shift
done

if [ "$deploy" = 1 ]; then ./scripts/deploy.sh; else deck "$INSTALLED service restart"; fi
echo "daemon running (logs: ./scripts/deck.sh '$INSTALLED service logs -f')"

if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "localhost:$PORT is already listening (an earlier tunnel?), reusing it"
else
  ssh "${SSH_OPTS[@]}" -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -N -L "$PORT:127.0.0.1:$PORT" "deck@$DECK_HOST" &
  tunnel=$!
  trap 'kill $tunnel 2>/dev/null' EXIT INT TERM
  sleep 1
fi

url="http://localhost:$PORT"
if [ -d "/Applications/Google Chrome.app" ]; then open -a "Google Chrome" "$url"; else open "$url"; fi
echo "test bed: $url   (Ctrl-C closes the tunnel; the daemon keeps running on the Deck)"
[ -n "${tunnel:-}" ] && wait "$tunnel"
