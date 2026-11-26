# DeckPad

Turn a Steam Deck into a **real USB gamepad** for a Mac (or any computer). Plug in a USB-C
cable and the computer enumerates the Deck as a standard HID game controller. There's no
streaming and no host-side driver: the Deck's own USB controller runs in device mode.

DeckPad also comes with a **live web test bed** that shows every input the Deck has
(sticks, capacitive touch, both trackpads with pressure, gyro/accelerometer/orientation,
back buttons, touchscreen) next to what actually arrives on the Mac over USB, with
latency measurements.

> Status: early but working. The Mac sees `DeckPad` (VID `1209`, PID `0001`) and receives
> about 250 reports/s over high-speed USB. Bluetooth LE is next on the roadmap.

## How it works

```
Steam Deck                                                 Mac
┌──────────────────────────────────────────────┐          ┌──────────────────────────┐
│ controller (hidraw, 250 Hz) ─┐               │  USB-C   │                          │
│ touchscreen (evdev) ─────────┤  deckpad      │ ───────▶ │ HID gamepad "DeckPad"    │
│ Steam Input pad (evdev) ─────┤  daemon ──▶ /dev/hidg0 ──│ (Gamepad API, SDL, ...)  │
│ battery / temps (sysfs) ─────┘    │          │          │                          │
│                                   └── WebSocket ── SSH tunnel ──▶ test bed page    │
└──────────────────────────────────────────────┘          └──────────────────────────┘
```

- The Deck's USB-C port is a dwc3 dual-role controller. With the BIOS set to **DRD**, the
  port can switch to device mode at runtime, and a configfs HID gadget makes the Deck a USB device.
- `deckpad` reads the built-in controller's raw 64-byte HID reports in parallel with Steam
  (hidraw allows several readers), so Steam keeps working normally.
- Reports go to the host either straight from the hardware (`--source deck`, every button
  including back grips and capacitive touch) or from Steam Input's virtual pad
  (`--source steam`, so per-game Steam Input remaps carry over).

## Requirements

- Steam Deck on SteamOS 3.x (developed on SteamOS 3.9.5, LCD model). Python 3 and
  python-evdev are preinstalled on SteamOS, so there's nothing to install on the Deck.
- BIOS: hold **Vol+** and press **Power** → Setup Utility → Advanced → USB Configuration →
  **USB Dual Role Device = DRD** (the default is XHCI).
- SSH access to the Deck (`passwd`, then `sudo systemctl enable --now sshd`) with a key.
- A USB-C cable between the Deck and the computer.
- For the test bed: Chrome or Edge (the Gamepad API and WebHID panels need them).

## Quick start (from the Mac)

```bash
export DECK_HOST=192.168.1.50          # your Deck's IP or steamdeck.local
export DECK_KEY=~/.ssh/steamdeck       # SSH key authorised for deck@
./scripts/testbed.sh
```

This copies the code to `~/deckpad` on the Deck, switches the USB port to device mode,
starts the daemon as a systemd unit, opens an SSH tunnel and launches
`http://localhost:8765` in Chrome.

The tunnel isn't just convenience. Chrome only exposes the Gamepad API and WebHID to
secure origins, and `http://localhost` is one. It also keeps the daemon off your network:
it listens on `127.0.0.1` only.

## On the Deck

`bin/deckpad` runs straight from a checkout, because SteamOS's root filesystem is read-only.

| Command | What it does |
|---|---|
| `sudo bin/deckpad gadget up` | port → device mode, create/refresh the DeckPad gadget |
| `sudo bin/deckpad gadget down` | remove the gadget, port → host mode (docks, drives work again) |
| `bin/deckpad gadget status` | port mode, UDC state, whether the host has configured us |
| `sudo bin/deckpad serve` | run the daemon in the foreground |
| `sudo bin/deckpad service restart [-- serve options]` | run it in the background (systemd) |
| `bin/deckpad service logs -f` | follow its logs |
| `bin/deckpad dump` | print decoded controller reports (no browser needed) |
| `bin/deckpad info` | devices, USB state and sensor readings as JSON |

`serve` options: `--source deck|steam`, `--no-bridge`, `--no-imu`, `--host`, `--port`.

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
  gamepad.py             the gamepad the host sees: HID descriptor, packing, input mapping
  usb.py                 configfs gadget + non-blocking /dev/hidg0 writer
  controller.py          hidraw discovery and reader
  inputs.py              touchscreen and Steam Input pad (evdev)
  daemon.py              ties it together; WebSocket protocol for the test bed
  server.py, websocket.py  tiny HTTP + RFC 6455 server (stdlib only)
  web/                   the test bed page
scripts/                 Mac-side helpers: deploy, testbed, status, ssh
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
2. **Native macOS game support**: Apple's GameController framework only accepts known
   controllers, so DeckPad needs a mode that presents itself as one (DualShock 4 over
   USB, which also carries gyro and touchpad).
3. **Composite gadget**: USB networking (NCM) so Moonlight can stream over the same
   cable, and a touchpad/digitizer from the trackpads or touchscreen.
4. **Toggle from Game Mode**: a Decky plugin or non-Steam shortcuts, plus a proper systemd unit.

## Notes

- `1209:0001` is the pid.codes *test* PID. A release needs its own PID from pid.codes.
- `gadget up` takes the USB-C port away from docks and drives until `gadget down`.
- This project is not affiliated with Valve.

## License

MIT
