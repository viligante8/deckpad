# Shared by the Mac-side scripts: the Deck's address and deck() (ssh to it).
# Everything runs over the USB cable: the Deck is 192.168.77.1 on the link DeckPad sets up
# (src/deckpad/usbnet.py), and needs no Wi-Fi. To use another route anyway (e.g. Wi-Fi
# while the link is down), set DECK_HOST. DECK_KEY picks another SSH key.
USB_HOST=192.168.77.1
DECK_HOST="${DECK_HOST:-$USB_HOST}"
KEY="${DECK_KEY:-$HOME/.ssh/steamdeck}"
SSH_OPTS=(-i "$KEY" -o ConnectTimeout=5 -o BatchMode=yes)
# The Deck's host key may already be known under another address: set DECK_KEY_ALIAS to it.
[ -n "${DECK_KEY_ALIAS:-}" ] && SSH_OPTS+=(-o "HostKeyAlias=$DECK_KEY_ALIAS")
deck() { ssh "${SSH_OPTS[@]}" "deck@$DECK_HOST" "$@"; }
# What `deckpad install` puts on the Deck (src/deckpad/install.py).
INSTALLED=/home/.deckpad/bin/deckpad
