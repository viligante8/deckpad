# DeckPad

Turn a Steam Deck into a **real USB gamepad** for a Mac (or any computer). Plug in a USB-C
cable and the computer enumerates the Deck as a standard HID game controller. There's no
streaming and no host-side driver: the Deck's own USB controller runs in device mode.
Without the cable, the Deck can be the same gamepad over **Bluetooth LE**.

The same cable also carries a small **network link** between the two machines, so
everything else (the Deck's screen as a companion display, SSH, the test bed) works
**offline, with no Wi-Fi**.

DeckPad also comes with a **live web test bed** that shows every input the Deck has
(sticks, capacitive touch, both trackpads with pressure, gyro/accelerometer/orientation,
back buttons, touchscreen) next to what actually arrives on the Mac over USB, with
latency measurements.

> Status: working day to day. The Mac sees `DeckPad` (VID `1209`, PID `0001`) and receives
> about 250 reports/s over high-speed USB; Moonlight uses it as a gamepad once its mapping
> is installed. It starts at boot. Over Bluetooth LE it pairs with a Mac and plays in
> Moonlight with the same mapping, at about 40 reports/s.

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
- Over **Bluetooth LE** the Deck is a HID over GATT peripheral (through BlueZ, which ships
  with SteamOS) with the same report descriptor and reports as over USB. See below.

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

## Bluetooth

DeckPad can be the same gamepad over Bluetooth LE: no cable, and the host pairs with it
like with any wireless controller. It's off until you turn it on:

- on the Deck's screen: **Bluetooth** (on means *auto*), then **Pair**;
- or from the Mac, over the cable: `bin/deckpad ble pair`;
- or on the Deck: `deckpad ble pair`.

Then on the Mac: System Settings → Bluetooth → **DeckPad** → Connect. macOS may list it
under the Deck's own Bluetooth name ("steamdeck"). Pairing is "Just Works" (no PIN). The Deck accepts pairing only while the Pair window is open (3 minutes,
and it closes as soon as a host connects). Outside that window it isn't discoverable at all,
and a host that already paired just reconnects.

| `deckpad ble …` | |
|---|---|
| `status` | mode, advertising, the connected host, notifications sent |
| `auto` | Bluetooth while no host has the USB gamepad: plug in the cable and the Bluetooth host is disconnected, so it never sees two DeckPads |
| `on` / `off` | always / never (off also powers Bluetooth down if DeckPad powered it up) |
| `pair` | open the pairing window (turns Bluetooth to *auto* if it was off) |
| `forget` | unpair every host DeckPad has served (also remove DeckPad on the host) |

The mode is saved across restarts (`/var/lib/deckpad/settings.json`). The host sees the same
vendor and product IDs as over USB (`deckpad install` sets BlueZ's `DeviceID` to them), and
SDL on macOS gives it the same GUID, so Moonlight's mapping covers both.

Bluetooth carries fewer updates than USB: about 40 reports a second to a Mac (macOS gives
DeckPad a 15 ms connection interval), against about 250 over USB. BlueZ would queue anything
faster without limit, so the daemon watches its reports leave the radio (the kernel's HCI
monitor, as root) and keeps at most two on their way: every report is the newest state, and
input never lags behind a queue.

If DeckPad's Bluetooth services ever change (a new version, a different Device ID), a Mac
that paired before keeps its cached copy and misbehaves (two joysticks, wrong IDs): forget
the device on the Mac, run `deckpad ble forget`, and pair again.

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

The screen has four views, switched by touch:

- **Status**: whether a host is connected over USB and how many reports/s it gets, switches
  for sending input, Steam Input remaps, the gyro and the USB gamepad itself (off gives the
  port back to docks and drives), plus battery, temperatures, fan and the cable link.
- **Inputs**: a live drawing of every control.
- **Keys**: macro buttons that type into the computer through DeckPad's USB keyboard (see below).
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

### Macro buttons (Keys)

The USB gadget includes a keyboard next to the gamepad. Each button on the **Keys** view types a macro
through it. On a Mac running Moonlight the keystrokes go on to the streamed game. The defaults are
Path of Exile 1 and 2 chat commands (`/hideout`, `/kingsmarch`, `/remaining`, `/exit`, ...) and the
price-check hotkey of Awakened PoE Trade / Exiled Exchange 2 (Ctrl+D). Red buttons ask for a second tap.

When `bin/deckpad companion` runs on the Mac, it tells the Deck which app is in front, and the Deck
refuses to type unless that's Moonlight, so `/exit⏎` never lands in a terminal. The keyboard needs the
USB cable (not Bluetooth yet) and assumes a US layout on the machine that interprets the keys.

```bash
curl -X POST 192.168.77.1:8765/api/keys -H 'Content-Type: application/json' -d '{"profile": "poe1", "macro": "hideout"}'
curl ... -d '{"keys": "{enter}{ctrl+a}/played{enter}"}'   # any macro text (see src/deckpad/keyboard.py)
curl -X POST 192.168.77.1:8765/api/macros -H 'Content-Type: application/json' -d '{"profiles": [
  {"id": "mine", "name": "Mine", "macros": [
    {"id": "ho", "label": "Hideout", "chat": "/hideout", "tone": "good"},
    {"id": "flask", "label": "Flasks", "keys": "12345"}]}]}'   # replace the buttons
curl ... /api/macros ... -d '{"reset": true}'               # back to the defaults
```

Macro text is typed literally, with `{enter}`, `{esc}`, `{f5}`, chords like `{ctrl+a}` and pauses like
`{wait 100}` in braces (`{{` for a literal brace). `chat` is shorthand for `{enter}{ctrl+a}<line>{enter}`.

## Game packs

The Deck's screen can be a companion for the game you're playing. The **Path of Exile** pack shows your
session (zone, map timer, maps/hour, deaths) and the economy from poe.ninja, and runs **Awakened PoE Trade**
itself, laid out for the touchscreen: point at an item and press **R4** for its price check, **R5** for its
item info and map check (the Deck button has the PC press Ctrl+C). Its links open full screen on the Deck,
online through the Mac over the cable. Its **Character** tab is your character as **Path of Building**
calculates it (PoB itself, headless on the Mac): imported from pathofexile.com like PoB's Import tab, or one
of your PoB builds on the PC, or your character inside a guide build with the guide's configuration. A
copied item then shows what PoB says equipping it would change. Its **Leveling** tab runs
**exile-leveling** with your leveling build and follows the game's log from area to area, with Exile-UI's zone
layouts. From **Exile-UI**: what each map had in it, your map history and per-map numbers, its map-info panel,
and a Tools tab with poewiki search, Betrayal, timeless jewels and search strings. The **Path of Exile 2**
pack (`packs/poe2`) runs the same code with PoE 2's engines: **Exiled Exchange 2**, Path of Building PoE2, and
Exile-UI's own PoE 2 leveling guide with its zone layouts. A pack is one
folder of `pack.json` plus a web page; see [packs/README.md](packs/README.md).

The PoE pack bundles other projects' own code, built from checkouts in `~/dev` with Node; rebuild after
updating them:

- Awakened PoE Trade (`~/dev/awakened-poe-trade`, or `APT_DIR`) into `packs/poe/apt/`:
  `cd packs/poe/engine && npm install && npm run build`
- Exiled Exchange 2 (`~/dev/Exiled-Exchange-2`, its released `master`) into `packs/poe2/apt/`, with the same engine:
  `cd packs/poe/engine && APT_DIR=~/dev/Exiled-Exchange-2 OUT_DIR=../../poe2/apt npm run build`
- exile-leveling (`~/dev/exile-leveling`, or `EL_DIR`) into `packs/poe/leveling/`:
  `cd packs/poe/leveling-engine && npm install && npm run build`
- Exile-UI's data and images (`~/dev/Exile-UI`, or `EXILEUI_DIR`) into `packs/poe/exileui/`:
  `node packs/poe/exileui-sync.mjs` (zone layouts, map tracking and map-info, Betrayal, timeless jewels, search strings)

The Character tab needs a Path of Building checkout on the Mac (`~/dev/PathOfBuilding`, or
`~/.deckpad/PathOfBuilding`, or `deckhost hub --pob <dir>`; `~/dev/PathOfBuilding-PoE2` or `--pob2` for PoE 2)
and LuaJIT (`brew install luajit`).

It takes `deckhost`, a single Go binary (`host/`), on the computers around the Deck:

```bash
(cd host && go build -o ../dist/deckhost . && GOOS=windows GOARCH=amd64 go build -o ../dist/deckhost.exe .)
./dist/deckhost hub          # on the Mac, while the Deck is plugged in
./dist/deckhost pair         # on the Mac: shows the pairing code agents need
deckhost.exe pair <code>     # on the gaming PC, once
deckhost.exe                 # on the gaming PC: finds the hub on the LAN by itself
```

The hub and its agents only talk to each other with the same pairing code. The link is TLS, and each side
proves it knows the code for that one connection, so another computer on the LAN can't pose as the hub (the
agent presses keys and reads files for its hub) or feed the Deck as an agent. `deckhost pair --new` on the Mac
makes a new code and turns away every agent paired with the old one. An agent on the hub's own Mac is paired already.

When a game with a pack starts on the PC, the Deck switches to that pack, full screen (the corner button
brings DeckPad's tabs back).

To have both start at login, run `install` with the flags they should run with (it uses the binary where it
is, so keep it there; `deckhost uninstall [hub|agent]` undoes it):

```bash
./dist/deckhost install hub                  # macOS: a LaunchAgent, log in ~/.deckpad/hub.log
deckhost.exe install                         # Windows: a logon task, log in %LOCALAPPDATA%\DeckPad\agent.log
```

If the PC can't connect to the Mac (a VPN that NATs, a firewall) but the Mac can SSH into the PC, let the
hub carry the agent's connection over SSH: `deckhost install hub --reverse <pc>` on the Mac (a key login,
no password prompts) and `deckhost.exe install --hub 127.0.0.1` on the PC.

Windows Defender may take the agent for malware (`Behavior:Win32/Persistence.A!ml`: an unsigned program
that starts itself at logon, watches the clipboard and the window in front). If it removes it, exclude
the agent's folder in Windows Security, or run `deckhost.exe agent` by hand instead of installing it.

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
| `deckpad ble [pair\|forget\|auto\|on\|off]` | the Bluetooth gamepad (see [Bluetooth](#bluetooth)); works from the Mac too |

Installed, `deckpad` is `/home/.deckpad/bin/deckpad`; from a checkout it's `bin/deckpad`.
`serve` options (`--source deck|steam`, `--ble off|auto|on`, `--no-bridge`, `--no-imu`, `--no-gadget`,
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
  DeckPad reports, switches for the USB bridge and its source, and the Bluetooth mode,
  pairing and status.
- **Latency**: Wi-Fi stream delay and true USB end-to-end delay (Deck read → Mac
  Gamepad API / WebHID), using an NTP-style clock sync between the two machines.
- **Rumble**: both motors, durations and patterns.
- **Steam Input pad**, **system** (battery, power, temperatures, fan, Wi-Fi), an
  **event log**, and **recording** to a JSON file for building test fixtures.

## The report

The same over USB and Bluetooth. 16 bytes, no report ID: 32 buttons, then six int16 axes in HID usage order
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
  usb.py                 configfs gadget (gamepad + NCM network + keyboard) + non-blocking /dev/hidg0 writer
  keyboard.py            the USB keyboard: descriptor, US key map, macro syntax, in-order report writer
  macros.py              macro button profiles (Path of Exile defaults) and their validation
  usbnet.py              the cable network link: the Deck's address and a tiny DHCP server
  hogp.py                Bluetooth LE: the HID over GATT services, advertisement, notification pacing
  hcimon.py              Bluetooth LE: flow control from the HCI monitor (reports still on their way)
  ble.py                 Bluetooth LE: runs that through BlueZ (GATT app, advertising, pairing agent)
  settings.py            what the daemon keeps across restarts (Bluetooth mode, paired hosts, macros)
  controller.py          hidraw discovery and reader
  inputs.py              touchscreen and Steam Input pad (evdev)
  daemon.py              ties it together; WebSocket protocol for the test bed and screen
  screen.py              what the Deck's screen shows, and validation of host pushes
  server.py, websocket.py  tiny HTTP + RFC 6455 server (stdlib only), POST /api/screen, /api/ble, /api/keys, /api/macros
  install.py             appliance install: systemd unit, polkit, firewalld zone, optional dev sudo rule
  moonlight.py           (Mac) add DeckPad's SDL mapping to Moonlight's settings
  companion.py           (Mac) live Mac stats pushed to the Deck's screen
  shell/screen.qml       full-screen QtWebEngine window for controller mode
  web/                   the test bed page (index.html) and the Deck's screen (screen.html)
host/                    deckhost (Go, no dependencies): the hub on the Mac, the agent on the gaming PC, the pack SDK,
                         pack files (files.go) and the Path of Building service (pob.go)
packs/                   game packs (packs/poe: Path of Exile) and how to write one
packs/poe/engine/        builds Awakened PoE Trade into packs/poe/apt/ (its code, Deck templates and styles)
packs/poe/leveling-engine/  builds exile-leveling into packs/poe/leveling/ (its code, a Deck layout)
packs/poe/exileui-sync.mjs  copies Exile-UI's data and images into packs/poe/exileui/
packs/poe2/              Path of Exile 2: packs/poe's code with Exiled Exchange 2 and Exile-UI's guide
host/pob/worker.lua      Path of Building, headless, as the hub's "pob" service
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
`swift tools/blescan.swift` finds DeckPad over Bluetooth LE and lists its GATT services
without pairing. The Bluetooth tests need python-dbus-next (on SteamOS; CI installs it).
Hardware findings, gotchas and the detailed roadmap are in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## Roadmap

1. **Bluetooth LE, verified with a Mac**: pairing, Moonlight's mapping for the Bluetooth
   GUID, latency.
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
