# DeckPad

Turn a Steam Deck into a **real USB gamepad** for a Mac (or any computer). Plug in a USB-C
cable and the computer enumerates the Deck as a standard HID game controller. There's no
streaming and no host-side driver: the Deck's own USB controller runs in device mode.

The same cable also carries a small **network link** between the two machines, so
everything else (the Deck's screen as a companion display, SSH, the test bed) works
**offline, with no Wi-Fi**.

DeckPad also comes with a **live web test bed** that shows every input the Deck has
(sticks, capacitive touch, both trackpads with pressure, gyro/accelerometer/orientation,
back buttons, touchscreen) next to what actually arrives on the Mac over USB, with
latency measurements.

> Status: working day to day. The Mac sees `DeckPad` (VID `1209`, PID `0001`) and receives
> about 250 reports/s over high-speed USB; Moonlight uses it as a gamepad once its mapping
> is installed. It starts at boot. Bluetooth LE is next on the roadmap.

## How it works

```
Steam Deck                                                    Mac
┌───────────────────────────────────────────────┐            ┌────────────────────────────┐
│ controller (hidraw, 250 Hz) ─┐                │   USB-C    │                            │
│ touchscreen (evdev) ─────────┤  deckpad       │  ────────▶ │ HID gamepad "DeckPad"      │
│ Steam Input pad (evdev) ─────┤  daemon ──▶ /dev/hidg0 ─────│ (Moonlight, SDL, Steam,    │
│ battery / temps (sysfs) ─────┘    │           │            │  Chrome's Gamepad API)     │
│                                   │           │            │                            │
│  screen app ◀── WebSocket ────────┤           │            │ "DeckPad" network port     │
│                 deckpad0 192.168.77.1 ◀── NCM network ─────│ 192.168.77.2 (DHCP)        │
│                 (HTTP :8765, SSH)             │            │ companion, ssh, test bed   │
└───────────────────────────────────────────────┘            └────────────────────────────┘
```

- The Deck's USB-C port is a dwc3 dual-role controller. With the BIOS set to **DRD**, the
  port can switch to device mode at runtime, and a configfs gadget makes the Deck a
  composite USB device: a HID gamepad plus a CDC-NCM network adapter, which macOS supports
  natively (it shows up as a network port called "DeckPad").
- `deckpad` reads the built-in controller's raw 64-byte HID reports in parallel with Steam
  (hidraw allows several readers), so Steam keeps working normally.
- Reports go to the host either straight from the hardware (`--source deck`, every button
  including back grips and capacitive touch) or from Steam Input's virtual pad
  (`--source steam`, so per-game Steam Input remaps carry over).
- On the network link the daemon gives the Mac an address by DHCP, with no router and no
  DNS, so the Mac's internet traffic never goes through the Deck. Nothing in DeckPad
  needs Wi-Fi or the internet.

## Requirements

- Steam Deck on SteamOS 3.x (developed on SteamOS 3.9.5, LCD model). Python 3 and
  python-evdev are preinstalled on SteamOS, so there's nothing to install on the Deck.
- BIOS: hold **Vol+** and press **Power** → Setup Utility → Advanced → USB Configuration →
  **USB Dual Role Device = DRD** (the default is XHCI).
- A USB-C cable between the Deck and the computer (a data cable, not a charge-only one).
- For development: SSH on the Deck (`passwd`, then `sudo systemctl enable --now sshd`) with a key.
- For the test bed: Chrome or Edge (the Gamepad API and WebHID panels need them).

## Install (once)

The first install needs the code on the Deck and root, once. After that the Deck sets
everything up at boot, and the Mac reaches it over the cable.

```bash
# from the Mac, while the Deck is still reachable some other way (e.g. Wi-Fi):
DECK_HOST=steamdeck.local ./scripts/deploy.sh          # copies the code to ~/deckpad (install step fails: fine)
DECK_HOST=steamdeck.local ./scripts/deck.sh -t 'sudo ~/deckpad/bin/deckpad install --dev'
```

(Without SSH: copy `bin/` and `src/` to `~/deckpad` with a USB stick and run the same
`sudo` command in Konsole.)

`deckpad install` puts a root-owned copy in `/home/.deckpad` (the only place besides your
home that survives SteamOS updates), enables a systemd unit that brings up the gadget and
the daemon **at boot**, and adds a firewalld zone for the cable link plus a polkit rule that
lets the `deck` user start and stop the daemon. Using DeckPad never needs sudo.

`--dev` also adds one sudoers rule, for exactly the command `scripts/deploy.sh` runs to
install a new build. That's root-equivalent by design (it installs code that runs as root),
so leave `--dev` off on a Deck you don't develop on. `deckpad install --check` shows what's
in place; `sudo deckpad install --uninstall` removes it all. SteamOS updates may reset
`/etc`; if DeckPad stops starting after one, run the install again.

## On the Mac

Everything below runs over the cable, offline. The Deck is `192.168.77.1`.

**Moonlight** (and other SDL apps) only use controllers SDL has a mapping for. Add
DeckPad's once (quit Moonlight first):

```bash
bin/deckpad mapping --moonlight    # writes it into Moonlight's settings
bin/deckpad mapping                # just print the SDL mapping line (for SDL_GAMECONTROLLERCONFIG)
```

Steam on the Mac sees DeckPad as a generic controller and lets you set it up in its
controller settings. Chrome's Gamepad API sees it without any setup.

**Companion**: live Mac stats on the Deck's screen (CPU, memory pressure, battery,
thermal state, network throughput, the front app, Moonlight's stream settings):

```bash
bin/deckpad companion              # Ctrl-C to stop
```

**Development**: `./scripts/deploy.sh`, `./scripts/testbed.sh` (opens the test bed in
Chrome through an SSH tunnel over the cable), `./scripts/status.sh`, `./scripts/deck.sh`.
They use the cable link; set `DECK_HOST` to go another way.

## Controller mode (on the Deck)

For everyday use the Deck runs DeckPad full screen in **Game Mode**, as a non-Steam game.
The Deck stops being a PC and becomes a controller with a screen: the game on your
computer gets the input over USB, and the Deck's display shows DeckPad.

```bash
./scripts/deck.sh '/home/.deckpad/bin/deckpad install-shortcut'
```

Then, once, in Desktop Mode: Steam → Games → *Add a Non-Steam Game to My Library* → tick
**DeckPad**. From then on, start DeckPad from your library in Game Mode. The daemon is
already running from boot; if it isn't, the app starts it (no sudo).

The screen has three views, switched by touch:

- **Status**: whether a host is connected over USB and how many reports/s it gets, switches
  for sending input, Steam Input remaps, the gyro and the USB gamepad itself (off gives the
  port back to docks and drives), plus battery, temperatures, fan and the cable link.
- **Inputs**: a live drawing of every control.
- **Companion**: whatever the computer sends: a web page, a grid of live stat cards, or notes.

The computer pushes to the companion view over HTTP on the cable link
(`bin/deckpad companion` does this for you):

```bash
curl -X POST 192.168.77.1:8765/api/screen -H 'Content-Type: application/json' -d '{
  "title": "Session",
  "cards": [{"label": "FPS", "value": 144, "sub": "1% low 118", "tone": "good"},
            {"label": "GPU", "value": "71 °C", "tone": "warn"}],
  "text": "Boss phase 2: dodge left, then stack."
}'
curl ... -d '{"url": "http://192.168.77.2:3000/map"}'  # show a page the Mac serves (iframe)
curl ... -d '{"view": "status"}'                       # switch view without changing content
curl ... -d '{"clear": true}'                          # empty the companion view
```

Fields you leave out keep their value. Pushing content switches the Deck to the companion
view unless you also give `view`, or `"focus": false` (for helpers that refresh every few
seconds). See [`src/deckpad/screen.py`](src/deckpad/screen.py).

How it works: `deckpad screen` runs [`shell/screen.qml`](src/deckpad/shell/screen.qml) with
SteamOS's own `qml6` (Qt 6 and QtWebEngine ship with the OS, so nothing is installed). That
is a full-screen web view on `http://127.0.0.1:8765/screen.html`, served by the daemon.
The UI only reacts to real touches, not to a trackpad acting as a mouse. The Steam and
Quick Access buttons still open Steam's menus on the Deck, which is also how you quit.

## On the Deck

| Command | What it does |
|---|---|
| `sudo deckpad install [--dev]` | install: daemon and gadget at boot, no sudo needed afterwards |
| `deckpad install --check` | what's installed and running |
| `deckpad service start\|stop\|restart` | control the daemon (no sudo, thanks to the polkit rule) |
| `deckpad service status\|logs [-f]` | its state and logs |
| `deckpad screen` | controller mode: DeckPad full screen (what the Game Mode shortcut runs) |
| `deckpad install-shortcut` | add DeckPad to the app menu, for Steam's *Add a Non-Steam Game* |
| `deckpad gadget status` | port mode, UDC state, whether the host has configured us |
| `sudo deckpad gadget up\|down` | by hand: gadget up, or remove it and give the port back to host mode |
| `sudo deckpad serve` | run the daemon in the foreground (stop the service first) |
| `deckpad dump` | print decoded controller reports (no browser needed) |
| `deckpad info` | devices, USB state and sensor readings as JSON |

Installed, `deckpad` is `/home/.deckpad/bin/deckpad`; from a checkout it's `bin/deckpad`.
`serve` options (`--source deck|steam`, `--no-bridge`, `--no-imu`, `--no-gadget`,
`--no-usb-net`, `--host`, `--port`) go in `/etc/default/deckpad` as `DECKPAD_OPTS="..."`
for the installed service.

## The test bed

- **Controller**: live drawing of every control: analog triggers with their digital
  "fully pulled" bit, capacitive stick touch, trackpad position/trail/pressure/click,
  L4/L5/R4/R5, Steam and Quick Access, plus touchscreen contacts drawn on the screen.
- **Motion**: 3D orientation from the controller's own quaternion, gyro and
  accelerometer scopes. The page measures the accelerometer's 1 g itself; on the
  development Deck it is about 24,300 counts, not the 16,384 you might expect.
- **Raw report**: all 64 bytes, colour-coded by field, glowing when they change; every
  bit of the button bytes, with unknown bits flagged the moment they turn on.
- **Mac side**: the Gamepad API's view of every controller, WebHID's raw 16-byte
  DeckPad reports, and switches for the USB bridge and its source.
- **Latency**: Wi-Fi stream delay and true USB end-to-end delay (Deck read → Mac
  Gamepad API / WebHID), using an NTP-style clock sync between the two machines.
- **Rumble**: both motors, durations and patterns.
- **Steam Input pad**, **system** (battery, power, temperatures, fan, Wi-Fi), an
  **event log**, and **recording** to a JSON file for building test fixtures.

## The USB report

16 bytes, no report ID: 32 buttons, then six int16 axes in HID usage order
X, Y, Z, Rx, Ry, Rz = left stick X/Y, left trigger, right stick X/Y, right trigger.
The first 17 buttons follow the W3C standard gamepad order (A B X Y L1 R1 L2 R2 View Menu
L3 R3 D-pad Steam), then QAM, L4 R4 L5 R5, trackpad clicks/touches and stick touches.
See [`src/deckpad/gamepad.py`](src/deckpad/gamepad.py).

## Layout

```
bin/deckpad              launcher for running from a checkout
src/deckpad/
  report.py              raw Steam Deck controller report: layout, parser, feature reports (IMU, rumble)
  gamepad.py             the gamepad the host sees: HID descriptor, packing, input mapping, SDL mapping
  usb.py                 configfs gadget (HID + NCM network) + non-blocking /dev/hidg0 writer
  usbnet.py              the cable network link: the Deck's address and a tiny DHCP server
  controller.py          hidraw discovery and reader
  inputs.py              touchscreen and Steam Input pad (evdev)
  daemon.py              ties it together; WebSocket protocol for the test bed and screen
  screen.py              what the Deck's screen shows, and validation of host pushes
  server.py, websocket.py  tiny HTTP + RFC 6455 server (stdlib only), POST /api/screen
  install.py             appliance install: systemd unit, polkit, firewalld zone, optional dev sudo rule
  moonlight.py           (Mac) add DeckPad's SDL mapping to Moonlight's settings
  companion.py           (Mac) live Mac stats pushed to the Deck's screen
  shell/screen.qml       full-screen QtWebEngine window for controller mode
  web/                   the test bed page (index.html) and the Deck's screen (screen.html)
scripts/                 Mac-side helpers: deploy, testbed, status, ssh (over the cable)
tools/                   verification: daemon smoke test, Mac USB listener, headless page snapshot
tests/                   unit tests (python3 -m unittest discover -s tests -t .)
docs/DEVELOPMENT.md      dev setup, hardware findings, gotchas, roadmap: read before hacking
```

## Development

```bash
PYTHONPATH=src python3 -m unittest discover -s tests -t .
```

The parser and USB mapping tests use a report captured from a real Deck.

With the test bed running, `python3 tools/smoke.py` checks the daemon end to end and
`swift tools/hidlisten.swift` confirms the Mac is receiving DeckPad reports over USB.
Hardware findings, gotchas and the detailed roadmap are in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## Roadmap

1. **Bluetooth LE gamepad** (HID over GATT through BlueZ). The same HID descriptor, sent
   over the air. The Deck's radio supports the peripheral role, and BlueZ plus Python
   D-Bus bindings ship with SteamOS.
2. **Gyro and touchpad in Moonlight**: Moonlight forwards motion and touchpad to the
   streaming host for controllers SDL knows to have them (DualShock 4, DualSense). A
   DualShock 4 personality over USB would carry both.
3. **A touchpad/digitizer** in the composite gadget, from the trackpads or the touchscreen.
4. **Controller mode, continued**: a recommended Steam Input layout for the shortcut.

## Notes

- `1209:0001` is the pid.codes *test* PID. A release needs its own PID from pid.codes.
- While the USB gamepad is on, the USB-C port is a device, not a host: docks and drives need
  it off (the switch on the Status view, or `deckpad gadget down`).
- This project is not affiliated with Valve.

## License

MIT
