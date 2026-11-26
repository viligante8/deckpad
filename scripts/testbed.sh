#!/bin/bash
# One command for the whole test bed, run from the Mac:
#   deploy to the Deck, bring the USB gadget up, (re)start the daemon,
#   tunnel it to http://localhost:8765 and open it in Chrome.
#
# The tunnel matters: Chrome only exposes the Gamepad API and WebHID to secure pages,
# and http://localhost counts as one. It also keeps the daemon off the LAN.
#
#   ./scripts/testbed.sh              # full run
#   ./scripts/testbed.sh --no-deploy  # just restart + tunnel
#   ./scripts/testbed.sh -- --source steam   # extra options for `deckpad serve`
set -euo pipefail
cd "$(dirname "$0")/.."

DECK_HOST="${DECK_HOST:-192.168.254.25}"
KEY="${DECK_KEY:-$HOME/.ssh/steamdeck}"
PORT="${DECKPAD_PORT:-8765}"
deploy=1
serve_args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --no-deploy) deploy=0 ;;
    --) shift; serve_args=("$@"); break ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
  shift
done

deck() { ssh -i "$KEY" -o ConnectTimeout=5 -o BatchMode=yes "deck@$DECK_HOST" "$@"; }

[ "$deploy" = 1 ] && ./scripts/deploy.sh
deck "sudo ~/deckpad/bin/deckpad gadget up && sudo ~/deckpad/bin/deckpad service restart -- --port $PORT ${serve_args[*]:-}"
echo "daemon started (logs: ./scripts/deck.sh 'deckpad/bin/deckpad service logs -f')"

if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "localhost:$PORT is already listening (an earlier tunnel?), reusing it"
else
  ssh -i "$KEY" -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -N -L "$PORT:127.0.0.1:$PORT" "deck@$DECK_HOST" &
  tunnel=$!
  trap 'kill $tunnel 2>/dev/null' EXIT INT TERM
  sleep 1
fi

url="http://localhost:$PORT"
if [ -d "/Applications/Google Chrome.app" ]; then open -a "Google Chrome" "$url"; else open "$url"; fi
echo "test bed: $url   (Ctrl-C closes the tunnel; the daemon keeps running on the Deck)"
[ -n "${tunnel:-}" ] && wait "$tunnel"
