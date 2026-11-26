# Development notes

Working notes for DeckPad: project principles, the state of the dev setup, hardware facts
learned the hard way, gotchas and the roadmap. Read this before starting a work session.
The README covers what the project is and how to use it.

## Goals and principles

- Plug the Steam Deck into the MacBook with a USB-C cable and have the Mac see it as a
  **real gamepad**. Later: the same over Bluetooth LE, a touchpad, and a USB network link
  for Moonlight over the same cable. Toggle it from Game Mode.
- **The host sees a genuine HID device** (USB gadget now, a BLE HID peripheral later), with
  no host-side drivers. Streaming input over the network to a virtual device on the host is
  explicitly *not* the goal. The Wi-Fi/WebSocket path exists only for the test bed.
- **This is real software for GitHub** (private at first): package layout, tests, README,
  no throwaway scripts.
- Commits and PRs carry **no co-author or tool attribution lines** (no trailers).

## Workflow

- Typing on the Deck is impractical. Drive everything from the Mac over SSH, and only
  ask for hands on the Deck for physical things: BIOS, cables, waking it, pressing buttons.
- Never ask for or store the Deck's sudo password. Root goes through the temporary sudoers rule below.
- Run tests on the Mac: `PYTHONPATH=src python3 -m unittest discover -s tests -t .`
  (the Mac has no pytest; CI runs the same on Linux, Python 3.11–3.14).
- Try changes on the Deck: `./scripts/deploy.sh`, then `./scripts/deck.sh 'sudo ~/deckpad/bin/deckpad service restart'`.
  The web files are read on every request, so page-only changes need no restart.
- Full test bed: `./scripts/testbed.sh` (deploy, gadget up, daemon restart, SSH tunnel, opens Chrome on localhost:8765).
- Controller mode loop: DeckPad stays open on the Deck in Game Mode. `./scripts/deploy.sh` plus a daemon restart
  makes the screen page reload itself (it reloads when the daemon's `started` time changes). Changes to
  `shell/screen.qml` need the app closed and relaunched.
- See the Deck's screen from the Mac: Game Mode `./scripts/deck.sh 'XDG_RUNTIME_DIR=/run/user/1000 gamescopectl screenshot /tmp/s.png'`,
  Desktop Mode `spectacle -b -n -f -o /tmp/s.png` (with `WAYLAND_DISPLAY=wayland-0` as well), then `scp` it back.
- Push test content to the Deck's screen: `curl -X POST localhost:8765/api/screen -H 'Content-Type: application/json' -d '{...}'`
  (through the tunnel). The screen page logs ignored clicks to the daemon log as `page: ...`.

## Dev setup (verified 2026-11-25)

| Thing | State |
|---|---|
| Deck BIOS | `USB Dual Role Device` = **DRD** (Vol+ & Power → Setup Utility → Advanced → USB Configuration). |
| SteamOS | 3.9.5, build 20261023.100, kernel `7.2.7-valve2-2-neptune-72`. LCD model (RTL8822CE Wi-Fi, BT USB `13d3:3553`). |
| Network | Deck `192.168.254.25` (DHCP, also `steamdeck.local`), Mac `192.168.254.29`. Scripts default to the Deck IP; override with `DECK_HOST`. |
| SSH | system `sshd` on port 22, key `~/.ssh/steamdeck` (ed25519), user `deck`. Override with `DECK_KEY`. |
| sudo | **Temporary** NOPASSWD-ALL rule for `deck` in `/etc/sudoers.d/` (the `zz-*-temp` file). TODO: narrow it (roadmap). |
| Code on Deck | `~/deckpad/{bin,src}` (via `scripts/deploy.sh`). The old `~/usbpad/` shell scripts are obsolete and can be deleted. |
| Gadget | Not persistent: gone after a reboot. `sudo ~/deckpad/bin/deckpad gadget up` (or `scripts/testbed.sh`). |
| Daemon | Transient systemd unit `deckpad` (`deckpad service restart`), on 127.0.0.1:8765. Gone after a reboot. |
| Controller mode | Non-Steam game "DeckPad" in Steam (added from `~/.local/share/applications/deckpad.desktop`), runs `~/deckpad/bin/deckpad screen`. No custom Steam Input layout yet, so Steam's default applies. |
| GitHub | Not pushed yet. The owner creates an empty repo; then `git remote add origin <url> && git push -u origin main`. |

**Verified end to end:** the Mac enumerates `DeckPad` (VID `0x1209`, PID `0x0001`, bcdDevice
`0x0200`, high-speed) and receives about 233 reports/s of 16-byte reports
(`tools/hidlisten.swift`, plus `ioreg` showing the new descriptor). The daemon passes
`tools/smoke.py`, and the page renders without errors (`tools/snapshot.swift`).

**Controller mode (2026-11-25):** `deckpad screen` runs full screen on the Deck through
`qml6` + QtWebEngine (verified in Desktop Mode with a screenshot via `spectacle -b -n -f -o`),
and companion pushes from the Mac show up. `install-shortcut` has written
`~/.local/share/applications/deckpad.desktop`. **Works in Game Mode** as a non-Steam game
(touch verified by hand).

**Not yet checked by a person pressing buttons**, so these are open:
- L4/L5/R4/R5, trackpad-touch and stick-touch bit labels
- the default touchscreen rotation (90°)
- the 3D model's rotation direction (there's an "invert" toggle)
- whether rumble is felt
- the Gamepad API and WebHID panels in Chrome
- controller mode: which Steam Input template the shortcut gets (if trackpads act as a mouse, the
  page ignores it, but an iframe doesn't). Also try turning Steam Input off for the shortcut.

## Layout and commands

- `src/deckpad/`: the Python package (stdlib + python-evdev, both on SteamOS). See the README for the module map.
- `bin/deckpad`: launcher from a checkout (sets PYTHONPATH; the Deck's root filesystem is read-only, so no pip).
- `scripts/`: Mac-side `deck.sh` (ssh / run a command), `deploy.sh`, `testbed.sh`, `status.sh`.
- `tools/`: verification helpers run on the Mac:
  - `smoke.py`: HTTP + WebSocket checks against a running daemon (through the tunnel)
  - `hidlisten.swift`: is the Mac receiving DeckPad reports over USB?
  - `snapshot.swift`: headless render of the page to a PNG, with JS errors reported

## Hardware facts we established

- USB-C port: PCI `04:00.3`, dwc3 in DRD mode, UDC `dwc3.1.auto`. Role switch through debugfs:
  `echo host|device > /sys/kernel/debug/usb/dwc3.1.auto/mode`. In host mode the UDC disappears.
  `/sys/class/usb_role` and `/sys/class/typec` are empty. After boot the port is in device mode.
- Kernel: `USB_CONFIGFS_F_HID=y`, `USB_CONFIGFS_NCM=y`, libcomposite is a module. Nothing to install.
- **Controller raw HID**: USB `28de:1205`. Its vendor interface (report descriptor starts `06 ff ff`)
  is `/dev/hidraw2`, readable by `deck` through an ACL. It sends 64-byte type-0x09 reports at **~251 Hz**,
  in parallel with Steam. The layout is in `src/deckpad/report.py` (from hid-steam/SDL; sticks verified live).
  Bytes 60–63 change but aren't documented anywhere.
- **The IMU is off by default** (accel/gyro/quaternion read 0). Feature report `0x87 03 30 1C 00` turns it on.
  Steam may switch it off again, so the daemon re-sends it whenever the IMU fields go to zero.
  **Accelerometer: 1 g ≈ 24,300 counts** at rest (not 16,384). Gyro is assumed ±2000 °/s (16.4 LSB per °/s).
  The firmware quaternion's frame convention is unverified.
- Rumble: feature report `0xEB 09 00 00 00 L_lo L_hi R_lo R_hi 02 00` (SDL's format). The ioctl succeeds.
- Feature reports go through `HIDIOCSFEATURE` with a leading report-ID 0 byte (65 bytes total).
- Touchscreen `FTS3528:00 2808:1015` (`/dev/input/event12`, root:input, no ACL, so the daemon runs as root):
  multitouch protocol B, x 0..800, y 0..1280 (native portrait), 10 slots.
- Steam Input's virtual pad `Microsoft X-Box 360 pad 0` (`event10`, ACL for deck): xpad key codes, triggers 0..255.
- Bluetooth: the adapter supports the **peripheral role** and LE advertising (4 instances), BlueZ 5.87,
  and the Python `dbus` and `gi` modules are installed. This is the basis for BLE HID (HOGP).
- **GUI runtimes on SteamOS 3.9**: Qt 6.11 with QtWebEngine, QtWebSockets and the `qml6` runner
  (KDE needs them), GTK 4 through `gi` (no WebKit), tkinter. No PyQt/PySide or pygame. Flatpaks:
  Chrome, Firefox, Moonlight. `spectacle -b -n -f -o file.png` screenshots the Desktop session over SSH
  (with `XDG_RUNTIME_DIR=/run/user/1000 WAYLAND_DISPLAY=wayland-0`).
- **Game Mode touch arrives as mouse clicks.** Gamescope runs with `--default-touch-mode 4`, yet the
  web view sees `pointerType=mouse` for every tap, 0–14 ms after the daemon's evdev reader sees the contact.
  The screen page therefore accepts a mouse click only within 600 ms of a touchscreen contact.
  Apps run under Xwayland (`DISPLAY=:1`, `XDG_CURRENT_DESKTOP=gamescope`); we use `QT_QPA_PLATFORM=xcb`.
- Wi-Fi latency Deck→Mac: median about 3–4 ms, but **p95 about 60–80 ms** (probably Wi-Fi power save).

## Gotchas (each one cost time)

1. **macOS Local Network permission.** If anything to the LAN fails with `No route to host` (even the
   router), the editor/terminal app lacks System Settings → Privacy & Security → Local Network. It isn't the Deck.
2. **Never send multi-line scripts inline through ssh with nested heredocs.** The quoting broke once and the
   script ran *on the Mac*. Write the script to a file, then `./scripts/deck.sh 'bash -s' < file` (or `'python3 -'`).
3. zsh doesn't word-split `$VAR`. Use a shell function (like `deck()`) instead of `D="ssh ..."; $D cmd`.
4. If the Deck sleeps, Wi-Fi drops and SSH gets "no route". Keep it awake while working.
5. macOS `tar` adds xattrs that GNU tar on the Deck warns about: use `--no-mac-metadata --no-xattrs`.
6. Sunshine on macOS has **no virtual gamepad support**. That's why this USB approach exists.
7. SteamOS updates can reset parts of the system. Keep project files in `/home/deck`; recheck `/etc`
   changes (sshd enable, sudoers) after an update.
8. Chrome hides the Gamepad API and WebHID on insecure origins. `http://<deck-ip>:8765` won't do,
   so use the SSH tunnel to `localhost`.
9. Browsers don't apply CORS to WebSockets. The server rejects any `Origin` that differs from `Host`; keep it that way.
10. Headless page checks: `tools/snapshot.swift` renders with an offscreen `WKWebView`. WebKit pauses
    `requestAnimationFrame` offscreen, so add `#raf` to the URL to shim it with `setTimeout`. Snapshots also
    flatten 3D transforms (`backface-visibility` is ignored), which is why the page picks the visible face in JS.
    Offscreen WebKit throttles timers too, so rates and scope widths look lower than in a real browser.

11. **`pkill -f <pattern>` over `deck.sh` kills its own SSH shell**, because the pattern is also in that shell's
    command line (exit 255). Use `pgrep`/`pkill` with a pattern that can't match itself (e.g. `'[q]ml6'`).
12. In Game Mode the user starts the screen app from the library; Steam's menu (or killing the process) quits it.
    Launching it from SSH into the gamescope session hasn't been tried, so ask the user to relaunch it.

## Roadmap (next steps in order)

1. **Live check**: run `scripts/testbed.sh`, press everything, and settle the open items listed under "Dev setup",
   including controller mode in Game Mode.
2. **Bluetooth LE gamepad**: a HID over GATT peripheral through BlueZ's D-Bus API (GattManager1 +
   LEAdvertisingManager1, appearance 0x03C4, HID service 0x1812, the same report descriptor as USB). It pairs
   in macOS Bluetooth settings like any controller. Prefer BLE over classic Bluetooth HID: classic needs
   PSM 17/19, which BlueZ's input plugin holds, and disabling that plugin would break the Deck's own Bluetooth controllers.
3. **Native macOS support**: Apple's GameController framework ignores generic HID gamepads (SDL, Steam and
   Chrome do see them). Add a DualShock 4 personality (USB `054C:09CC`, which carries gyro and touchpad) and
   possibly an Xbox Wireless BLE personality.
4. **Composite gadget**: NCM USB networking for Moonlight over the cable + HID touchpad/digitizer.
5. **Controller mode, continued**: a real systemd unit instead of systemd-run (and no sudo from the
   screen app), companion pushes over the USB network link, a shipped Steam Input layout for the shortcut,
   maybe writing the shortcut into Steam's `shortcuts.vdf` directly.
6. **Lock down sudo**: replace the NOPASSWD-ALL rule with one limited to root-owned toggle scripts.
7. Before a public release: request a real PID from pid.codes (`1209:0001` is their test PID), and decide
   whether the dev-setup details above (LAN IPs, sudoers) should stay in this file.

## Other ideas (lower priority)

- Decky plugins: DeckCord, MoonDeck + Buddy, Decky LSFG-VK, SimpleDeckyTDP, Decky Translator.
- A voice-assistant Decky plugin: push-to-talk → whisper.cpp → an LLM API with tools (Deck controls,
  screenshot + vision, SSH to the Mac/PC, Discord) → Piper TTS or a toast.
- Sunshine/Moonlight across the Mac, the Deck and a home gaming PC. A second Sunshine (or Apollo)
  instance with a virtual display, so the Deck works as a second screen.
