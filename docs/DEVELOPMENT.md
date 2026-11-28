# Development notes

Working notes for DeckPad: project principles, the state of the dev setup, hardware facts
learned the hard way, gotchas and the roadmap. Read this before starting a work session.
The README covers what the project is and how to use it.

## Goals and principles

- Plug the Steam Deck into the MacBook with a USB-C cable and have the Mac see it as a
  **real gamepad**. Later: the same over Bluetooth LE, and a touchpad. Toggle it from Game Mode.
- **Offline: USB (later Bluetooth) only.** No Wi-Fi, no internet, no other dependency, at
  runtime or for development. The cable carries a network link (NCM) for everything that
  isn't the gamepad.
- **Moonlight first, then Steam.** On the Mac the gamepad is mostly used by Moonlight
  (streaming from a gaming PC), which is SDL-based and ignores devices SDL has no mapping for.
  Native Mac games (Apple's GameController framework) are low priority.
- **The host sees a genuine HID device** (USB gadget now, a BLE HID peripheral later), with
  no host-side drivers. Streaming input over the network to a virtual device on the host is
  explicitly *not* the goal. The network link exists only for the screen, the test bed and development.
- **This is real software for GitHub** (private at first): package layout, tests, README,
  no throwaway scripts.
- Commits and PRs carry **no co-author or tool attribution lines** (no trailers).

## Workflow

- Typing on the Deck is impractical. Drive everything from the Mac over SSH **on the cable link**
  (`deck@192.168.77.1`; the scripts default to it), and only ask for hands on the Deck for physical
  things: BIOS, cables, waking it, pressing buttons.
- Never ask for or store the Deck's sudo password. Root for deploys goes through the one narrow
  sudoers rule below; anything else that needs root means asking the owner to run it with `./scripts/deck.sh -t 'sudo ...'`.
- Run tests on the Mac: `PYTHONPATH=src python3 -m unittest discover -s tests -t .`
  (the Mac has no pytest; CI runs the same on Linux, Python 3.11–3.14).
- Try changes on the Deck: `./scripts/deploy.sh` (copies to `~/deckpad`, installs to `/home/.deckpad`,
  restarts the daemon). The installed web files are read on every request, but they're a copy:
  page changes need a deploy too.
- Full test bed: `./scripts/testbed.sh` (deploy, SSH tunnel over the cable, opens Chrome on localhost:8765).
- The controller only reaches the host while DeckPad's screen app is open and in front on the Deck (the daemon's
  `bridge_when` setting, `app`). Without the screen app (Desktop Mode, the Chrome test bed) set it to always:
  `curl -X POST 192.168.77.1:8765/api/set -d '{"bridge_when":"always"}'` (back: `"app"`).
- Controller mode loop: DeckPad stays open on the Deck in Game Mode. A deploy restarts the daemon, which
  makes the screen page reload itself (it reloads when the daemon's `started` time changes). Changes to
  `shell/screen.qml` need the app closed and relaunched.
- See the Deck's screen from the Mac: Game Mode `./scripts/deck.sh 'XDG_RUNTIME_DIR=/run/user/1000 gamescopectl screenshot /tmp/s.png'`,
  Desktop Mode `spectacle -b -n -f -o /tmp/s.png` (with `WAYLAND_DISPLAY=wayland-0` as well), then `scp` it back.
- Push test content to the Deck's screen: `curl -X POST 192.168.77.1:8765/api/screen -H 'Content-Type: application/json' -d '{...}'`,
  or `bin/deckpad companion` for live Mac stats. The screen page logs ignored clicks to the daemon log as `page: ...`.
- Check what Moonlight sees without starting a stream: load its bundled SDL with ctypes
  (`/Applications/Moonlight.app/Contents/Frameworks/libSDL2.dylib`, sdl2-compat on SDL3) and ask
  `SDL_IsGameController` / `SDL_GameControllerMappingForDeviceIndex`. Moonlight's own log goes to `/tmp/Moonlight-*.log`
  ("Loaded saved user mapping: ...").

## Dev setup (verified 2026-11-25)

| Thing | State |
|---|---|
| Deck BIOS | `USB Dual Role Device` = **DRD** (Vol+ & Power → Setup Utility → Advanced → USB Configuration). |
| SteamOS | 3.9.5, build 20261023.100, kernel `7.2.7-valve2-2-neptune-72`. LCD model (RTL8822CE Wi-Fi, BT USB `13d3:3553`). |
| Network | **The cable link**: Deck `192.168.77.1` (`deckpad0`), Mac `192.168.77.2` (`en9`, network service "DeckPad", leased by the daemon). Wi-Fi (Deck `192.168.254.25`) isn't needed; scripts use it only with `DECK_HOST` set. |
| SSH | system `sshd` on port 22, key `~/.ssh/steamdeck` (ed25519), user `deck`. The Mac's `known_hosts` has the Deck's keys under `192.168.77.1` too. |
| sudo | No blanket rule any more. `deck` has SteamOS's `%wheel ALL=(ALL) ALL` (password) plus `/etc/sudoers.d/zz-deckpad` from `deckpad install --dev`: NOPASSWD for exactly `/home/.deckpad/bin/deckpad install --dev --from /home/deck/deckpad`. |
| Installed | `deckpad install --dev` (2026-11-25): code in `/home/.deckpad`, `/etc/systemd/system/deckpad.service` (enabled), `/etc/polkit-1/rules.d/50-deckpad.rules`, `/etc/firewalld/zones/deckpad.xml`. Staging copy in `~/deckpad` (deploys go there first). The old `~/usbpad/` scripts are obsolete. |
| Gadget + daemon | Up **at boot** (verified with a reboot: gadget at ~9 s, Mac had its lease at ~11 s). `deckpad service restart` works as `deck` without sudo (polkit). |
| Controller mode | Non-Steam game "DeckPad" in Steam (added from `~/.local/share/applications/deckpad.desktop`). It still runs `~/deckpad/bin/deckpad screen` (the staging copy, fine: the screen app needs no root); new shortcuts point at `/home/.deckpad/bin/deckpad`. No custom Steam Input layout yet. |
| Mac | Moonlight 6.2 has DeckPad's SDL mapping in its settings (`bin/deckpad mapping --moonlight`). It covers Bluetooth too. The Mac is paired with the Deck over Bluetooth LE (2026-11-26, listed as "steamdeck"). VS Code has Bluetooth permission (for `tools/blescan.swift`). |
| Bluetooth | DeckPad mode **auto** (saved in `/var/lib/deckpad/settings.json`), so it powers the Deck's Bluetooth on (it was off). `/etc/bluetooth/main.conf` has DeckPad's `DeviceID = usb:1209:0001:0200` (from `deckpad install`). The Deck also has bonds with AirPods, a DualSense and a keyboard: `deckpad ble forget` only removes hosts DeckPad served. |
| Gaming PC | `vitopc` (Windows 11 25H2), reached over the owner's WireGuard VPN (~60 ms; the PC sees the Mac as the VPN's NAT address, so it can't connect back). SSH: `ssh vitopc` (user `vilig`, key `~/.ssh/vitopc`, entry in `~/.ssh/config`; Windows OpenSSH, admin, shell `cmd`). PoE 1: `H:\SteamLibrary\steamapps\common\Path of Exile`, PoE 2: `F:\SteamLibrary\steamapps\common\Path of Exile 2` (`PathOfExileSteam.exe`). Awakened PoE Trade runs there. |
| deckhost | Hub: `dist/deckhost install hub --reverse vitopc` (2026-11-26): LaunchAgent `com.deckpad.hub` running `dist/deckhost` from this checkout (packs live from `packs/`), log `~/.deckpad/hub.log`; it keeps `ssh -R 127.0.0.1:8767` to the PC, and serves the Deck's browser view as a proxy on port 8769 (pack.json `browse` hosts; the screen app is started with `--proxy-server`). Agent: `%LOCALAPPDATA%\DeckPad\deckhost.exe install --hub 127.0.0.1`, task "DeckPad agent", log `agent.log` next to it, with a **Defender exclusion** for that folder (gotcha 22). Update the PC: `deckhost.exe uninstall`, `scp dist/deckhost.exe vitopc:AppData/Local/DeckPad/`, `deckhost.exe install --hub 127.0.0.1`. Paired (0.2.0, 2026-11-27): the code is in `~/.deckpad/pairing` on the Mac and `%LOCALAPPDATA%\DeckPad\pairing` on the PC (`deckhost pair` shows it, `deckhost.exe pair <code>` saves it); a 0.1 agent or hub is refused (no TLS). |
| PoB / leveling | The hub's `pob` service runs `~/dev/PathOfBuilding` (PoB 2.69, unmodified) with Homebrew's LuaJIT through `host/pob/worker.lua` (~2-7 s to start, kept running; the last build is in `~/.deckpad/data/pob/poe1/last.json`). `~/dev/PathOfBuilding-PoE2` for PoE 2 (same worker, its own process). The account is in the hub store (`account-poe1`, from PoB's `lastAccountName` on the PC). Cloned 2026-11-26: `~/dev/exile-leveling`, `~/dev/Exile-UI`, `~/dev/Exiled-Exchange-2`, `~/dev/PathOfBuilding-PoE2`. Hub store per pack in `~/.deckpad/data/<pack>/` (build, account, maps history, map-info ranks, search strings, guide progress). |
| GGG API | The owner's OAuth app `pathofexilebuildpricer` (confidential client; grants `authorization_code`, `client_credentials`, **no refresh token**, so a sign-in lasts GGG's 28 days; redirect `https://www.vito.codes/poe/oauth`, the owner's site, which checks its own state). Credentials in `~/.deckpad/ggg.json` (0600: client id, secret copied from `~/dev/CraftOfExileAPI/.env`, redirect, contact from `~/dev/poe-trade-mcp/.env`); token in `~/.deckpad/ggg-token.json` (0600). The same app runs the stash-river collector (`client_credentials`, `service:psapi`). GGG takes no new app registrations at the moment. |
| Wealth worker | `host/wealth` (Rust, Exilence CE NG's `domain` + `ninja` crates by git tag) built with Homebrew's rustup (`cargo build --release`); the hub finds `host/wealth/target/release/deckpad-wealth`. |
| GitHub | Not pushed yet. The owner creates an empty repo; then `git remote add origin <url> && git push -u origin main`. |

**Verified end to end:** the Mac enumerates `DeckPad` (VID `0x1209`, PID `0x0001`, bcdDevice
`0x0200`, high-speed) as a composite device, receives about 233 reports/s of 16-byte reports
(`tools/hidlisten.swift`), and gets a "DeckPad" network port. Moonlight's SDL sees DeckPad as a
game controller with the mapping (6 axes, 32 buttons; triggers rest at -32768 on a2/a5). SSH,
the API and companion pushes work over the cable (ping ~0.8 ms). The page renders without
errors (`tools/snapshot.swift`).

**Bluetooth LE (2026-11-26), on the Deck only:** the GATT app registers with BlueZ 5.87 (all
flags accepted, including `encrypt-notify`), the advertisement is up (public address, discoverable while
pairing), mode changes / pair / forget / shutdown work through `/api/ble`, and the tests pass with
SteamOS's dbus-next.

**Bluetooth LE with the Mac (2026-11-26):** found in System Settings once advertising was fast enough
(see the hardware facts), paired with Just Works, subscribed to input (MTU 517). macOS makes a HID gamepad
of it (Transport "Bluetooth Low Energy", usage 1/5, VendorID 0x1209, ProductID 1, version 0x0200, Product
"steamdeck"), with a 15 ms connection interval. Moonlight's SDL gives it GUID `0300xxxx09120000010000000002…`
(bus 0x0003 even over Bluetooth) and, with DeckPad's mapping, makes a game controller of it. Live input
works since the BLE report map got a report ID, and **plays well in Moonlight** (owner, Big Picture over a stream)
since flow control: the link carries about 42 reports/s, the backlog stays at 2.

**Controller mode (2026-11-25):** `deckpad screen` runs full screen on the Deck through
`qml6` + QtWebEngine, works in Game Mode as a non-Steam game (touch verified by hand), and shows
companion pushes from the Mac over the cable.

**Not yet checked by a person pressing buttons**, so these are open:
- in Moonlight, during a stream: every button and paddle lands where the mapping says (SDL's button
  numbering was only checked by count and order, not by pressing)
- L4/L5/R4/R5, trackpad-touch and stick-touch bit labels
- the default touchscreen rotation (90°)
- the 3D model's rotation direction (there's an "invert" toggle)
- whether rumble is felt
- the Gamepad API and WebHID panels in Chrome
- controller mode: which Steam Input template the shortcut gets (if trackpads act as a mouse, the
  page ignores it, but an iframe doesn't). Also try turning Steam Input off for the shortcut.
- Keys (USB keyboard, 2026-11-26: the Mac enumerates it as usage 1/6 and receives the reports,
  `/api/keys` with only Shift presses; the guard refuses while another app is in front): does
  Moonlight forward the keystrokes, does PoE's chat take them at that speed (12 ms per report), does
  Enter open chat while PoE is in controller mode, and does the Ctrl+D price check reach Awakened PoE
  Trade? macOS may show the Keyboard Setup Assistant the first time; closing it is fine.
- Bluetooth: every button and paddle by hand, latency measured end to end, the battery level in macOS's
  Bluetooth menu, reconnection after a Deck reboot or sleep (a daemon restart reconnects in ~2 s), and the
  `auto` handover when the cable goes in and out (USB took over fine once).

## Layout and commands

- `src/deckpad/`: the Python package (stdlib + python-evdev, both on SteamOS). See the README for the module map.
- `bin/deckpad`: launcher from a checkout (sets PYTHONPATH; the Deck's root filesystem is read-only, so no pip).
  Installed: `/home/.deckpad/bin/deckpad`.
- `scripts/`: Mac-side `lib.sh` (address + `deck()`), `deck.sh` (ssh / run a command), `deploy.sh`, `testbed.sh`, `status.sh`.
- `tools/`: verification helpers run on the Mac:
  - `smoke.py`: HTTP + WebSocket checks against a running daemon (through the tunnel)
  - `hidlisten.swift`: is the Mac receiving DeckPad reports over USB?
  - `snapshot.swift`: headless render of the page to a PNG, with JS errors reported

## Hardware facts we established

- USB-C port: PCI `04:00.3`, dwc3 in DRD mode, UDC `dwc3.1.auto`. Role switch through debugfs:
  `echo host|device > /sys/kernel/debug/usb/dwc3.1.auto/mode`. In host mode the UDC disappears.
  `/sys/class/usb_role` and `/sys/class/typec` are empty. After boot the port is in device mode.
- Kernel: `USB_CONFIGFS_F_HID=y`, `USB_CONFIGFS_NCM=y` (also ECM, EEM, RNDIS, mass storage), libcomposite
  is a module. Nothing to install.
- **USB networking**: HID + NCM in one gadget works on macOS out of the box (device class 0xEF/2/1 for the
  IAD). macOS names the port after the product string ("DeckPad") and creates a DHCP network service for
  it. The NCM `ifname` attribute takes a `%d` pattern (`deckpad%d` → `deckpad0`). udev marks gadget network
  interfaces `NM_UNMANAGED=1`, so NetworkManager leaves `deckpad0` alone and the daemon configures it.
  SteamOS has no dnsmasq (so no NetworkManager "shared" mode); the daemon serves DHCP itself.
- **firewalld is active** on SteamOS. The `public` zone (default, Wi-Fi) allows SSH and TCP/UDP 1024–65535,
  and rejects everything else, including DHCP to port 67. `deckpad install` adds a `deckpad` zone for `deckpad0`.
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
- Bluetooth: Realtek controller (manufacturer 93), public address `B4:8C:9D:08:07:F6`. The adapter supports
  the **peripheral role** and LE advertising (4 instances, extended advertising, 1M/2M/Coded), BlueZ 5.87
  with LL privacy enabled through `KernelExperimental`. The adapter's own privacy is off, so advertising
  uses the public address. Python: `dbus` (dbus-python), `gi`, and **python-dbus-next 0.2.3** (asyncio;
  a dependency of `steamos-log-submitter`), which `deckpad.ble` uses.
- BlueZ's D-Bus policy lets **any user** call org.bluez (register GATT apps, advertisements, agents, set
  `Powered`), and lets root send the callbacks. So a development daemon run as `deck` can do Bluetooth.
  `btmgmt info` works as `deck`, `btmgmt advinfo` needs root.
- **BLE advertising interval**: BlueZ leaves it at the kernel default, **1.28 s**. macOS scans 30 ms in every
  300 ms (System Settings too), so it heard the Deck about once every 6-13 s and Settings never listed it.
  BlueZ only takes a per-advertisement interval with bluetoothd `-E` (experimental), which SteamOS doesn't use,
  so the daemon (root) sets the kernel default in `/sys/kernel/debug/bluetooth/hci0/adv_{min,max}_interval`
  (0.625 ms units) to 30-50 ms before registering. The Mac then heard 66 packets in 15 s instead of 2.
- **BlueZ publishes its own Device Information service** (PnP ID from main.conf's `DeviceID`, default
  `1d6b:0246:<BlueZ version>`), always, before any app's services. macOS takes the HID device's VendorID/ProductID
  from it. Hence `DeviceID = usb:1209:0001:0200`, which needs a bluetoothd restart. bluetoothd has no `main.conf.d`.
- **SDL on macOS puts bus 0x0003 (USB) in the GUID of Bluetooth HID devices too**, so one mapping covers both.
- **macOS's HOGP host needs a report ID.** With Report Reference ID 0 and no IDs in the report map, BTLEServer
  received every notification and handed it to HID (its `IOHIDUserDevice` "stats" counted 33,985 reports), and
  HID dropped them all: only the value read at connect ever showed. With ID 1 in the BLE report map (USB keeps
  the descriptor without one) input is live. To check this layer: `/usr/bin/log show --predicate 'process ==
  "BTLEServer"'` (the Destroy line's third stat is the report count).
- BlueZ also publishes a BLE MIDI service (its `midi` plugin). macOS notices it and leaves it alone.
- **BlueZ queues GATT notifications without limit and gives no feedback.** Sending 125/s into a link that
  carries ~42/s (15 ms interval, about 2/3 of a packet per event in practice) made input **5+ s late** after a
  minute. `deckpad.hcimon` reads the HCI monitor channel (root; bound through libc since Python can't set
  the channel): ACL TX packets that are our 16-byte notifications, and Number Of Completed Packets for that
  connection. The sender keeps backlog (queued in bluetoothd/kernel + held by the controller) under 2 and
  always sends the newest report. Without root it falls back to a fixed 20 ms, which isn't safe if macOS
  slows the link (audio).
- The name macOS shows is the GAP Device Name, i.e. the adapter's alias ("steamdeck"), not the advertised LocalName.
- **GUI runtimes on SteamOS 3.9**: Qt 6.11 with QtWebEngine, QtWebSockets and the `qml6` runner
  (KDE needs them), GTK 4 through `gi` (no WebKit), tkinter. No PyQt/PySide or pygame. Flatpaks:
  Chrome, Firefox, Moonlight. `spectacle -b -n -f -o file.png` screenshots the Desktop session over SSH
  (with `XDG_RUNTIME_DIR=/run/user/1000 WAYLAND_DISPLAY=wayland-0`).
- **Game Mode touch arrives as mouse clicks.** Gamescope runs with `--default-touch-mode 4`, yet the
  web view sees `pointerType=mouse` for every tap, 0–14 ms after the daemon's evdev reader sees the contact.
  The screen page therefore accepts a mouse click only within 600 ms of a touchscreen contact.
  Apps run under Xwayland (`DISPLAY=:1`, `XDG_CURRENT_DESKTOP=gamescope`); we use `QT_QPA_PLATFORM=xcb`.
- Wi-Fi latency Deck→Mac: median about 3–4 ms, but **p95 about 60–80 ms** (probably Wi-Fi power save).
  Over the cable link: about 0.8 ms.
- **Persistence**: `/` is read-only and `/usr/local` is on it (its mount unit is masked). `/etc` is an overlay
  whose upper dir is in `/var/lib/overlays/etc/upper`. `/home` survives updates, hence `/home/.deckpad`.
- The Deck reboots in about 10 s to a running daemon.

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
    To restart it from the Mac (after a `screen.qml` or `deckpad screen` change): `pkill -f "[q]ml6 /home/deck/deckpad"`, then
    `steam -ifrunning steam://rungameid/15234270778724712448` over `deck.sh` (DeckPad's shortcut id: appid 3547005071 from
    `shortcuts.vdf`, `<< 32 | 0x02000000`). Verified 2026-11-26.
13. **sudo uses the last matching rule**, and reads `sudoers.d` in name order. SteamOS's `sudoers.d/wheel`
    (`%wheel ALL=(ALL) ALL`, password) overrides any NOPASSWD rule in a file that sorts before it, hence
    `zz-deckpad`. `sudo -l <command>` still lists the earlier rule as matching, so it's no proof: run the command
    with `sudo -n`. Test a new sudo rule *before* removing the one you're using.
14. A **transient unit** (`systemd-run --unit=deckpad`) takes precedence over `/etc/systemd/system/deckpad.service`
    until it's stopped. `deckpad install` stops an old transient one.
15. A Python run as root from `~/deckpad` leaves root-owned `__pycache__` that the next deploy can't delete.
    `bin/deckpad` sets `PYTHONDONTWRITEBYTECODE=1`.
16. macOS gives up on DHCP and self-assigns `169.254.x.x` if nobody answers within a few seconds, and retries
    only later. Replugging (or unbinding and rebinding the gadget's UDC) starts a fresh DHCP round.
17. **dbus-next 0.2.3 logs a traceback for every DBusError a handler raises**, even though it does send
    the error reply (`SendReply.__exit__` drops `_exit`'s return value). BlueZ asks advertisements for
    optional properties (`TxPower`) and gets one each time. `deckpad.ble` filters exactly those records.
18. Processes started in the background over `deck.sh` (`nohup … &`, even with `setsid`) die when the SSH
    session ends. Use `systemd-run --user --unit=… --collect -p StandardOutput=file:…` instead.
19. CoreBluetooth from a terminal (`swift tools/blescan.swift`) needs Bluetooth permission for the app it
    runs under (the editor or Terminal). Until it's granted the manager never reaches powered-on.
20. **macOS caches a bonded BLE device's GATT database and IDs** and doesn't re-read them when the services
    change (one service fewer moved the handles: reads failed with "invalid handle", SDL showed two broken
    joysticks, the old IDs stayed). Forget the device on the Mac, `deckpad ble forget`, pair again. Keep the
    GATT layout stable.
21. zsh's builtin `log` shadows macOS's: use `/usr/bin/log show --predicate 'subsystem BEGINSWITH "com.apple.bluetooth"'`
22. **Windows Defender quarantines the agent** as `Behavior:Win32/Persistence.A!ml` once it registers its
    logon task (an unsigned exe in AppData starting itself hidden at logon, installed from a remote shell).
    It removed the exe *and* the task. Fixed with a Defender exclusion for `%LOCALAPPDATA%\DeckPad` (the owner's
    choice). `Get-MpThreatDetection` shows detections. Signing releases is the real fix.
23. **Windows over SSH**: the session isn't the desktop (no foreground window, no clipboard), so the agent runs
    as a logon task with an interactive token (`deckhost install`). `%USERDOMAIN%` is `WORKGROUP` there (use
    `%COMPUTERNAME%\%USERNAME%`), `schtasks /end` stops conhost but not the deckhost under it (install kills
    it), and a running .exe can't be overwritten. Send PowerShell as `-EncodedCommand` (UTF-16LE base64):
    `cmd`'s quoting eats `'...'` and `$`.
    to see what the Mac's Bluetooth stack does (scans, HID, connection intervals).
24. **An account import has no PoB configuration** (enemy, charges, buffs): the same character showed 84k Hit DPS
    alone and 266k imported into its guide build (whose config it keeps). Compare like with like: since 2026-11-28 "Me" is always imported into the guide when there is one (the owner saw no use for the plain import).
25. **Client.txt holds older sessions**: other characters, earlier runs. Replaying it into exile-leveling's route
    would advance it on old areas, so the Leveling tab only feeds lines newer than the last it saw, and a new build
    starts from the newest line (log times are the PC's local time: never compare them with `Date.now()`).
26. **Exiled Exchange 2's modules import each other in a cycle** (`help/tips.ts` reads `TipsFrequency` from
    `Config.ts` while loading). The engine's `entry.ts` imports `@/web/App.vue` first, as the app's `main.ts` does,
    which is the order that resolves it; anything else gives "undefined is not an object" in the bundle.
27. **poelab.com is behind a Cloudflare check**: curl gets 403 for everything, images included. Tools → Lab (`lab.js`) gets the
    day's layouts through the screen app's lab agent (`shell/labagent.js` in `screen.qml`'s off-screen `labView`, the browser
    profile): poelab's front page for its menu's "… Labyrinth Daily Notes" links, then each notes page's `#notesImg`
    (`wp-content/labfiles/<date>_<upload time>_<lab>.jpg`, unguessable; also `-poi.jpg` and a Lab Compass JSON), fetched from
    poelab's own origin. Only when the Lab view is opened and a lab isn't today's (UTC date), at most every 10 minutes; kept
    in the hub store (`poelab-<lab>`). A hidden view (`visible: false`) stalled on the check; the off-screen one passed with
    the profile's clearance cookie (2026-11-28, all four in ~20 s). The "check" error path (no clearance yet) isn't tried.
28. **Two quick store writes to one key** shared a temp file and the second failed (fixed: a temp file per write).
29. **QtWebEngine forgets everything by default** (Qt 6's default profile is off-the-record), so a sign-in in the browser
    view was gone the next launch. `screen.qml` uses a named `WebEngineProfile`. Qt 6.9+ asks for `WebEngineProfilePrototype`,
    but its `instance()` bound straight into a view came out off-the-record on SteamOS's Qt 6.11 (it only worked with the
    view created later, in a Loader): checked with two runs of a probe page and a cookie.
30. **GGG's developer policy** (pathofexile.com/developer/docs, read 2026-11-26): undocumented endpoints are off limits
    (reverse engineering, ToS 7i), which rules out the POESESSID `character-window` stash endpoint and Wealthy Exile's private
    API; input automation must be one action per manual key press, with **no timers, file-change or screen triggers**. The
    The Session tab's automatic `/kills` (typed after each map, triggered by the log) broke that rule and is gone (2026-11-27).
    Reading the log or clipboard is allowed only while the user knows it's happening.
32. **GGG's rate limits are paced by `host/ggglimit.go`**, a port of CraftOfExileAPI's `TradeRateLimiter` (per policy, rule
    families merged, the `-State` counts adopted because the website counts too, restrictions and Retry-After honoured, a slot
    taken before sending, waits instead of failing, state kept in `~/.deckpad/ggg-ratelimit.json`). The first version paced
    crudely and gave up on a 4-minute wait mid-snapshot. Observed for the owner's account (2026-11-26): stash tabs **15 per 10 s,
    30 per 300 s**; the stash list 10 per 15 s, 30 per 60 s. A map stash's children are one request each, so a big snapshot
    spans several 5-minute windows: choose fewer tabs (Wealth → Stash tabs) to make it quicker. Never curl GGG outside it.
31. **curl gets 403 from pathofexile.com and poe.ninja pages** (Cloudflare's browser check), including GGG's OAuth authorize
    page. That's not a block on DeckPad: the Deck's browser view passes the check, and the API hosts (api.pathofexile.com,
    poe.ninja's `/poe1/api/…`) answer programs.
33. **Awakened PoE Trade only reads mod sections with advanced descriptions** (`{ Prefix Modifier … }` headers, what the
    game's Ctrl+Alt+C copies): plain mod lines are skipped, so a hand-made item shows no filters. The PoB worker's `text` for
    an item writes those headers (prefix or suffix from PoB's mod data, the commoner kind for lines on both).
34. **Trade search ids are long now** (`H4sI…`, URL-safe base64 with `_` and `-`, ~110 characters), not the old 10-character
    ids: validate them as such.
35. **Headless snapshots stall a fetch started from nested timers**: a tap chain of `setTimeout`s inside `tools/snapshot.swift`'s
    expression left the page's request pending forever, while the hub answered in 0.3 s. Run the taps from one timer.
36. **GGG can end a sign-in early**: the token from 2026-11-26 (good until 12-24) got 401s from 2026-11-28 15:47 on (cause unknown).
    Any 401 from GGG now drops the token (`GGG.signedOut`), so the Wealth tab asks to sign in again; it keeps showing the
    last snapshots under a "Sign in again" bar rather than hiding them. Before, only the packs' `/ggg/api` path dropped it,
    and snapshots failed every 20 minutes with "not signed in" under a dashboard that still thought it was signed in.
37. **d3-zoom misbehaves in Game Mode** (touches arrive as mouse events): on the Deck a tree drag carried on from its old
    start and taps outside the tree frame stopped landing (owner, 2026-11-28). The tree (`DeckTree.tsx`) now pans with its own
    pointer events: capture released on lift, a move without the button held ends a drag, two pointers pinch, + − ⌖ buttons.
38. **Native views cover the page's sheets**: the Web tab's browser and Wealthy Exile's panel sit above the pack page, so they
    hid the workspace menu. `app.js` moves them aside while a sheet is open (`SHEETS`, a MutationObserver) or a layout is edited.
39. **Hold-to-control after a tap**: views redraw on most taps, so `nav.js` keeps the highlight by what the control is (tag,
    data attributes, text) and where it was; moves prefer controls in line (same row or column) before diagonal ones.
40. **Every program request to *.pathofexile.com goes through the gate** (`host/poegate.go`, 2026-11-28): the PoB workers' curl
    (`DECKPAD_POE_GATE`, a loopback URL with a per-run token; without it the worker refuses pathofexile.com), the packs'
    `deck.fetch`, the GGG API (one shared limiter, `~/.deckpad/poe-ratelimit.json`). Lockouts are kept on disk and answered by
    the gate itself (429, `X-DeckPad-Gate: 1`), so restarts and reloads send nothing; background requests (`background: true`,
    the `X-DeckPad-Background` fetch header) get half of each window. A restarted worker gets its build back as PoB XML (the
    `xml` command), never by importing again. What caused it: the worker replayed its last import on every start, and each page
    reload re-imported, the 429 included; restarts and test reloads during a lockout took it from 5 to 56 minutes. The browser
    views can't be gated (tunnels); the trade agent paces itself from GGG's headers.
41. **The back buttons are the owner's to place** (2026-11-28, "all mappable events have settings entries… duplicates can't
    exist"): Settings → Deck buttons lists the hold button and every action the pack lends (pack.json `buttons` are only its
    defaults). The daemon keeps `button_actions` (action → button or off) next to `nav_button` and checks them together
    (`check_button_actions`: one button, one thing; never the hold button); `lent_buttons()` gives the hold button first, your
    placements next, the pack's defaults where still free. Picking a taken button swaps the two and says so. Found on the way:
    the hold button was L4, so Travel (default L4) had no button; it's on L5 now.
42. **Regex (2026-11-28, owner: poe.re's functionality from the Deck, saved, "I don't want tons of them")**: poe.re's site in a
    frame failed by finger (Game Mode's touch-as-mouse selected its text), so the owner asked for our own UI on its logic.
    `packs/poe/regex-ui/` (AGPL-3.0 like poe.re): `engine.ts` imports only poe.re's own generators and data loaders (map mods:
    `generateMapModRegex`, `loadMapMods`; flasks: `generateFlaskOutput`), `ui.js` is the Deck's screens (Maps: avoid / want /
    numbers / map filters; Flasks: prefixes / suffixes / options; paged lists, steppers, the pack's keyboard for search), settings
    in poe.re's own shapes (hub store `regex-settings-<game>`). The shelf (`regex.js`, MIT) keeps at most 6: saving under the
    tool's name replaces it, a full shelf asks which to replace; a tap pastes into the game's search. PoE 2 (poe2.re) not yet.
    Verified headless with live data (patch 3.30.0.4.3); not yet by finger on the Deck.

## Roadmap (next steps in order)

**Where things stand (2026-11-28, end of session).** The owner is testing and will bring feedback and bugs.
Research behind the next steps: `docs/research/ux-layout-theme.md`, `docs/research/packaging-distribution.md`.

Built this session and **not yet checked by hand on the Deck**:
- Hold L5 to control the screen (`nav.js`): feel, the right trackpad's up/down direction (a guess), the highlight inside
  APT and the leveling frame, B closing sheets.
- Live searches: the feed connected on the Deck but no listing arrived in two minutes on a broad search; the status line
  now shows sign-in, listings seen and fetch errors.
- Workspaces by finger: editing, auto switching on zone changes, Pin, Back; whether Steam's menu over DeckPad counts as
  "behind" for `bridge_when: app`.
- The passive tree, Config, Search on trade and poelab in Tools (poelab verified on the Deck; the others headless).
- R4/R5 on the Mac through the Deck's keyboard (the Mac's PoE client has no controller support at all: GGG never added
  it to macOS; play through Moonlight).

Known gaps: Character, Economy, Tools, Web and Wealth have no layouts for half or quarter panes yet; DeckPad's own screen
page (Status, Inputs, Keys) still has the old look; a few boxed cards remain (Wealth total and goal); no Start/setup
checklist yet.

Next, in the owner's order: (1) the owner's feedback and bugs; (2) M1 of packaging: Windows single host, Deck installer,
the WINNCM descriptor, for a fresh setup test on the Windows desktop; (3) the Linux host for the friend (Garuda, KDE,
Wayland, native Steam, no Moonlight); (4) Bluetooth as featured as USB (BLE keyboard, PAN for the companion);
(5) internet for the Deck over the cable, as a setting; (6) the Build Pricer website if GGG doesn't grant a public client
(the owner emailed GGG on 2026-11-28).


**Game packs (2026-11-26)**: `deckhost` (Go, `host/`) is a hub on the Mac and an agent on the gaming PC;
packs (`packs/`) are web pages run on the Deck with a small SDK. Verified with a simulated PoE session
(`deckhost hub --sim poe=<log>`): the Deck switches to the pack full screen, the session rebuilds from the
log, copied items show with poe.ninja prices (through the hub), the economy tab loads Covens. **On the real
PC** (over the VPN, through `--reverse`): the agent detects PoE 1, tails its Client.txt, the Deck switches to
the pack within 2 s, and the owner saw it working. **Price check from the Deck** (2026-11-26): `pack.json`
`buttons` lends R4 to the pack (the daemon keeps it from the host while the pack is pushed and a screen is
connected), the page asks the hub to `press` Ctrl+C, the agent presses it with `SendInput` (only while PoE is in
front), and the copy comes back within ~0.3 s over the VPN (tested through the API; R4 by hand not yet). The Item tab
then shows **Awakened PoE Trade itself** (2026-11-26): its own TypeScript, templates and data, bundled
unchanged by `packs/poe/engine` (Vite with APT's plugins and Tailwind, its locked dependency versions) into
`packs/poe/apt/`, run in a frame (`apt.html`) with DeckPad as its "main process" (`aptview.js`): web requests
through the hub, its settings in the hub's store, items as its `MAIN->CLIENT::item-text` event, game log lines
as `game-log`. Only `IPC.ts` is replaced (`engine/shims/`), `DeckHost.vue` stands in for its overlay window,
and `engine/templates/` swaps the templates of three components for the Deck (two columns, the item check
full size); their scripts stay APT's. `deck-touch.js` adds a number pad for its number fields and
drag-to-scroll. Verified in WebKit against the live trade site: presets, Q20 values, pseudo totals,
listings, item check. "Find in Stash" uses `deck.paste()` (the agent: clipboard, Ctrl+F, Ctrl+V, Enter,
clipboard back). Its links open in the screen app's browser view (`screen.qml`), online through the hub's
proxy (port 8769, pack.json `browse` hosts) over the cable. Not yet on the Deck: the browser view and number
pad by hand (needs the screen app relaunched), R5, a real map copy in the item check. PoE 2: its own pack, below.

**Character and leveling (2026-11-26)**, verified on the Mac against the live account and the PC's files (headless
renders at 1280×800), not yet by hand on the Deck:
- Character tab: Path of Building headless (`host/pob/worker.lua`, PoB's own import, calculations, sidebar and
  tooltips; it only stubs lua-utf8, zlib through FFI, downloads through curl). "Me" imports the character the log
  names, or the account's last-logged-in one (`lastLoginTime`); its gear is refreshed as below. "Guide" is a
  PoB file from the PC (the agent's new `files`, 57 builds listed) or a copied link (`clipboard.anywhere`). "Me in
  guide" imports into the guide (PoB's import into a build) and keeps the guide's main skill by gem name. Views:
  PoB's sidebar, skills (tap = main skill), gear with PoB tooltips, tree, notes, sets.
- Item tab: every copied item also gets PoB's "Equipping this item in … will give you" against the Character
  tab's build, as a strip (tap for all of it). 0.08 s per item.
- Leveling tab: exile-leveling's own code (`packs/poe/leveling-engine`, its state, route, PoB import, gem steps,
  tree viewer) in a frame, laid out for the Deck; its auto-progress WebSocket is replaced by the pack's log lines
  (feeding act 1 areas moved the route as expected). Its copy-to-clipboard (gem search strings) pastes into the
  game's search on the PC (Ctrl+F, Ctrl+V). Tree data: exile-leveling's seeding for the newest 3 versions.
- One build per game (`build.js`, hub store `build-poe1`): the Character tab's Guide / Me and the Leveling
  tab both work from it; picking it anywhere (or "Use this build" on a copied link) changes it everywhere.
- Your gear is fetched again (PoB's own items download, ~1.2 s) before comparing a copied item when it's over 45 s
  old, and on zone changes after a minute; a level up re-imports the tree too. pathofexile.com's limits
  (`X-Rate-Limit-Ip`, 2026-11-26): items 30/min, 90/30 min, 180/2 h; passives 15/min, same longer windows.
- Exile-UI (owner's picks, 2026-11-26), all from its own data via `packs/poe/exileui-sync.mjs` (its rules ported
  where they're AutoHotkey):
  - zone layouts (Act-Decoder) in the Leveling tab's side panel, opening by itself in areas that have them
  - Session tab (`maps.js`): content per map from league NPCs' dialogue (its patterns and mechanic list; needs the
    game's "output all dialogue to chat", on on the PC) and its side areas (a vaal area no longer ends the map);
    every map kept on the Mac (hub store `maps-poe1`, survives the log); "Per map" = its statlas; a map's kills
    only when you type `/kills` yourself before and after it (its "You have killed # monsters" answer). The automatic one
    is gone (gotcha 30). A live kill counter isn't possible: the PC's Client.txt has no line per kill, only those answers
  - Item tab: a copied map gets its map-info panel (short mod names by type, ranks 0-4 you set by tapping)
  - Tools tab (`tools.js`): poewiki search (opening section on the Deck, one tap for zone/item/main skill),
    Betrayal sheet, timeless jewel seed explorer (copy a jewel; its CSVs gzipped), search strings (pasted into the
    game's search), poelab in the browser view (poelab is behind a Cloudflare check: no layout JSON)
  - currency exchange: skipped (owner, 2026-11-26). Exile-UI's reads the in-game exchange window; the agent could
    capture the game window too (screen features are possible later), not done.
  Not wanted: chat macros, clone-frames, item-info, stash-ninja, lootfilter, cheat sheets, sanctum, recombination,
  TLDR tooltips.

**Path of Exile 2 pack (2026-11-26)**, `packs/poe2`: the PoE pack's code (`/packs/poe/app.js`, set up by
`globalThis.DECKPAD_POE`) with PoE 2's engines. Verified headless on the Mac, not in PoE 2 yet:
- Item: Exiled Exchange 2 (`~/dev/Exiled-Exchange-2`, Kvan7's APT fork; release `master`, `dev` is newer) built by
  `packs/poe/engine` (`APT_DIR=… OUT_DIR=../../poe2/apt`); it mounts, loads PoE 2's leagues. `packs/poe2/tests/ee2-ui.html`.
- Character: Path of Building PoE2 (`~/dev/PathOfBuilding-PoE2`) through the same worker (4 s to start and load).
  **PoE 2 characters are only on GGG's OAuth API** (`character-window` ignores `realm=poe2` and returns PoE 1's),
  so "Me" is a PoB file marked as yours, reloaded when it changes; not imported into the guide. DeckPad registering its own
  OAuth app with GGG would fix it (PoB PoE2's tokens in its Settings.xml must not be used).
- Leveling: Exile-UI's own PoE 2 guide (`guide.js`, its rules ported) with its zone layouts (`layouts.js`); feeding
  `G1_town` then `G1_2` moved it two pages and showed Clearfell's layouts. Your level against the area's uses its rule.
- Session, Economy (poe.ninja's PoE 2 economy), Tools (poe2wiki, search strings) as in PoE 1. Map-info for
  waystones uses the PoE 1 parser with Exile-UI's PoE 2 mod list (its `Mapinfo_Parse2` differs): check with a real one.
- `packs/poe` now detects only `*/Path of Exile/*`, `packs/poe2` only `*/Path of Exile 2/*` (tested).

**Wealth, the browser view, typing (2026-11-26)**, owner's picks: "wealthyexile and other wealth/stash tracking" (after a
Reddit post of a desk screen showing a Wealthy Exile total, div/hour, sparkline, top stacks, per-tab totals and the session's
gain), "all sites seem blocked" in the browser view, and "the wiki needs autocomplete… make it as steamdeck accessible as possible".
- Wealth tab (PoE 1; GGG's API has no PoE 2 stashes, and neither does Wealthy Exile): the hub's `ggg` service signs in with the
  owner's OAuth app (`ggg.go`, authorization code + PKCE + secret); the sign-in happens in the Deck's browser view, and
  `screen.qml` catches GGG's redirect by its state (`dp1.…`) before it reaches the redirect site and hands the code to the hub.
  The `wealth` service (`wealth.go`) reads the chosen tabs (folders opened up, children by their parent's path, as Exilence
  does), prices them with the Rust worker (Exilence CE's own matching and poe.ninja tables), and keeps `wealth-latest` and
  `wealth-history-<league>` in the pack's store; automatic every 20 min (5 to 60) while PoE runs. The page: total in div, last
  hour (Exilence's income rule), the session's gain (snapshots without a 90-min pause), the Divine price, a goal with hours at
  the session's pace, a chart (session, 24 h, league), the biggest stacks and tab values; Items (60 most valuable, trend, listings)
  and Stash tabs (league, automatic, which tabs). GGG requests are paced from its rate-limit headers, one under each limit.
  Wealthy Exile itself is a bookmark (its data is behind its own login and private API). Verified: hub tests (sign-in against a
  fake GGG, snapshot flow), the worker against live poe.ninja (11,498 Covens prices, Divine 156c), the page headless with made-up
  snapshots. **Not yet**: signing in on the Deck, a real snapshot, the rate limits GGG actually gives the stash endpoints.
- Web tab (owner: "nest the webview in the companion layout… switch tabs and come back to where I was"): the pack posts
  {deckpad:'browser', show, rect} to the screen page, which adds its frame's offset and tells `screen.qml` with a console line
  (`deckpad:browser {…}`, accepted only from the screen page's own script); the browser view then sits over the pack's
  `#webdock`, hidden but loaded while other tabs show. `window.open` from any tab (APT's frame too) loads there and the app
  asks the pack to switch to Web. Pages that don't dock get the full-screen view with Close, as before.
- Paste (owner: "i use 1password and typing a password on the deck sucks"): "📋 Paste" in the browser bar puts the Mac's
  clipboard into the focused field (hub `POST /deck/clipboard`: pbpaste, Deck and Mac only, refused with a web Origin, never
  kept or logged; the insert runs in an isolated JS world). Copy in 1Password on the Mac, or on the phone via Universal
  Clipboard. Verified on the Deck with a probe (a React-style input listener sees it).
- The pack's frame in the screen page needs `allow-popups-to-escape-sandbox`: a sandboxed popup can't load a page sending
  Cross-Origin-Opener-Policy (pathofexile.com, Cloudflare's check) and shows ERR_BLOCKED_BY_RESPONSE ("is blocked").
- Item tab's PoB strip (owner: "not very usable/readable, it overflows"): a 2×2 card of PoB's headline stats (number over
  the stat's name, PoB's percent), placed from APT's own `.deck-bar-right` so it sits just above Trade/Search in the results
  column and covers none of APT's buttons; tapped, an opaque panel with one slot's lines in two columns.
- Wealth progress: its own line under the tabs, with GGG's rate-limit wait counted down (the hub sends `waitUntil`).
- **Learned from Wealthy Exile** (the owner's saved WE stash page, 2026-11-26): WE uses GGG OAuth (client `wealthyexile`) under
  the same account limits (its code embeds GGG's table: stash 15/10 s + 30/300 s, stash list 10/15 s + 30/60 s), counts a Unique
  stash as 24 reads and everything else as 1, syncs priority tabs first and hourly on its server. A **map stash is one read**:
  GGG's answer lists its sub-tabs with `metadata.items` (count) and `metadata.map` {section `tier16`/`unique`, name}, not in
  GGG's docs but seen live; WE values "Map (Tier 16) × 55". DeckPad now does the same (tier at the median poe.ninja price of
  that tier's maps, an estimate: WE showed T16 at 3c where poe.ninja's cheapest T16 was 5c; unique maps by name). Default
  tabs: everything that costs one read (24 tabs → 24 reads, one burst); a Unique stash is opt-in, re-read hourly, its items
  kept on the Mac (`wealth-cache-<league>`) and re-priced every snapshot. The first full snapshot (17.4 div) matched WE's 17 div.
  WE's views copied for the Deck: value / per-hour chart, breakdown by kind (poe.ninja category) or tab in div or %, items
  searched/sorted/by kind with ✕ to leave one out of the totals (WE's unticked items; `ignore` in wealth-settings), a
  snapshot list with outliers removable, the exact time of the last update.
- poe.ninja limits too (no published numbers; it answers 429): each fresh wealth worker fetched ~40 overviews, and hub
  restarts plus test runs got the owner a 429 in the Economy tab. Now **everything that asks poe.ninja goes through the hub's
  cache** (`host/ninjacache.go`: the worker via `GET /ninja/…` and `DECKPAD_NINJA_URL`, the packs' fetches, so the Economy
  tab and APT too): on disk, kept for poe.ninja's own `max-age` (300 s), revalidated by ETag, the last copy served on a 429
  or a server error for `stale-if-error` (a day) while poe.ninja is left alone for its Retry-After, one request at a time
  250 ms apart, the same URL fetched once. The Economy tab retries by itself if nothing is cached yet.
- Browser view: any site now (the proxy's per-pack allowlist was what "blocked" everything; pack `fetch` stays limited to
  `network`); a profile on disk, so sign-ins stay; a "★ Sites" button and Tools → Sites (pack.json `bookmarks`, the hub's
  `/sites`); a finger keyboard injected into pages (`shell/touchkeys.js`) for sign-in forms and search boxes.
- Typing: the pack's keyboard (`keyboard.js`) takes `suggest` (a row of 6 suggestions, tap one to finish) and `live`. The wiki
  search suggests poewiki's own titles as you type ("storm b" → Storm Burst) and, before typing, your zone, item, skill and
  recent searches; search-string groups suggest existing ones; APT's text fields (settings, map search) open it too, typing live.
  Not yet by finger on the Deck.

**Your character and the guide together, the tree, PoB's config, trade (2026-11-27)**, owner: "do we share 'me' across all the
tabs", "the poelab tab… nested in the main window", "live searches on the deck and better trade search… search for gear from the
guide to buy (maxroll)", "passive tree for the guide im following is a must… more pob features". Not wanted: a death recap,
crafting hints.
- The hub runs **two PoB workers per game** (`?slot=me|guide`, `~/.deckpad/data/pob/poe1` and `poe1-guide`): "me" holds your
  character (inside the guide when there is one), "guide" the guide. The Character tab switches between them instantly, copied items always
  compare against you (before, they compared against whatever the tab showed), and both feed the tree.
- **Passive tree** (`leveling-engine/deck/DeckTree.tsx`, exile-leveling's tree data, SVG and delta; d3-zoom for touch): the
  guide's tree against yours, green to take, blue both, red to respec; the next points numbered from where you are (nearest
  notable or keystone by BFS through the guide's nodes, from your nodes and the class start's neighbours, which `build.mjs` adds
  as `deckStarts`); tap a node for its stats. Character → Tree (`tree.html`) full size, with the guide's trees (auto: the first
  with at least your points); the Leveling tab's Tree pane compact, with "Full tree". PoE 1 only (no PoE 2 tree data there).
  The worker gives each tree set as an official tree link (`tree.specs[].url`).
- **Config** (Character → Config): PoB's Configuration tab, the options PoB shows for the build (its own `shown` rules), by
  section; toggles, choice lists, numbers. Changes are kept per build and character (`overrides` in `pob-source-<game>`) and
  put back after every load or hub restart.
- **Search on trade** (Character → Gear): the item as the game copies it (`items[].text` from the worker) into APT's price
  check, so its mods become APT's filters (maxroll's "Search on Trade"), with PoB's verdict for you. Showing the guide, slots
  where you wear a different unique are marked. Verified headless against the live trade site (uniques and rares).
- **Live searches** (Live tab, `live.js`): "⚡ Live search" in the Item tab follows the search APT just ran. The screen app runs
  them in a hidden page of the trade site (`shell/tradeagent.js` in `screen.qml`'s `tradeView`, the browser view's profile), so
  they use the Web tab's sign-in and no cookie leaves the browser; at most 5, as poe-trade-mcp's `live.ts`. New listings: a
  toast, a rumble of the Deck, a badge; tap to open the search in the Web tab. On the Deck the feed connected ("live") but no
  listing arrived in two minutes on a broad search; the status line now shows sign-in, listings seen and fetch errors. **Not
  yet verified end to end.**
- **Travel to Hideout** (2026-11-28, owner): a Travel button on each live hit and the Deck's L4 (pack.json `buttons`) for the
  newest. Each press sends what the trade site's own button sends, once (`tradeagent.js` `travel`: POST `/api/trade/whisper`
  with the listing's `hideout_token`, plus the `continue` token when the seller is in demand), from the trade page with the
  Web tab's sign-in. Never automatic: the owner asked for auto-travel on new hits and chose this after GGG's policy (one action
  per press). In demand: the same button, same place, says "teleport anyway?" and the next press (tap or L4) confirms; a buzz
  for sent, two for in demand. The site's own click handler sends mouse-event details in a debug mode, so a script clicking its
  button would look like a bot: DeckPad sends the request instead. Verified headless with simulated hits; not yet in game.
- **Pages inside a tab** (`webpanel.js`, `screen.qml`'s `panelView`, a second view on the same profile with Back/↻/⌂):
  Tools → Lab showed poelab.com there; it now shows the day's layout images instead (gotcha 27). Wealthy Exile uses it.
- **Wealthy Exile in its own workspace** (2026-11-28, owner: "rather than reinvent wealthy exile… nesting it"; a native tracker
  only if it's as good as WE or better: WE prices in the background on its server, syncs faster, and has nicer graphs). The rail's
  last workspace is wealthyexile.com in the browser panel (`ADDED` in `workspaces.js` adds it once to saved layouts; removing it
  sticks); the panel's bar got 📋 Paste for GGG's sign-in. On the Deck at 1168 px WE shows its desktop layout, ad columns included
  (they show "Ad blocked"; WE premium removes them). Verified on the Deck: signed in, synced. The Stash workspace (our own
  tracker) stays for now.

**Workspaces, the new look, Settings, hold-to-control (2026-11-28)**, owner: "custom configurations of different views",
a look that's not "AI-rehashed", "a settings screen", and thumbs on the sticks: "an override key that, when held, allows the dpad
and touchpads to be used to control the actual companion screen". From a design study (layout, theme, settings) the owner approved.
- `workspaces.js`: the rail is Leveling, Mapping, Trade, Build, Stash, Lookup (+ the gear for Settings). A workspace is a split
  tree of views (`{view}` or `{split: col|row, ratio | strip, a, b}`), kept in `layouts-<game>`. Views are the `section.tab`s,
  placed over their panes (never moved: a moved frame reloads) with `data-size` (full, wide, half, quarter, strip) for CSS.
  Zone kinds (campaign, town, hideout, map) switch workspaces ("Use when"), never within `auto.hold` s of a touch, while pinned
  or editing. Tap the current workspace: Edit (templates, divider ratios ⅓ ½ ⅗ ⅔, a view per pane, Use when), Pin, Reset.
  `show(view)` = `workspaces.reveal(view)`: to the view's workspace with a Back button in the rail.
- `theme.css` (linked by every pack page and frame): graphite and bone, `--sel` selected, `--target` guide/goal, `--live`,
  `--caution`, `--alert`; Barlow (OFL, `fonts/`) and Phosphor icons (MIT, `icons/`, from `@phosphor-icons/core` 2.1.1).
  The old variable names alias the tokens. APT's Tailwind grays (`engine/build.mjs`) and exile-leveling's variables point at it.
- `settings.js` + `prefs.js` (`prefs-<game>`): workspaces, account and builds, live-search buzz, the clock, the hold button.
- Hold-to-control: the daemon's `nav_button` (L5; L4 or off) held while the screen app is in front sends the host one neutral
  report and nothing more; `screen.js` turns controller frames into `{deckpad: 'nav'}` messages; `nav.js` moves a highlight
  (d-pad, also inside the same-origin frames), A taps, B closes or goes back, L1/R1 change workspace, the right trackpad points
  (RPAD click taps), the left stick scrolls. Verified headless with simulated messages; **not yet by hand on the Deck**.
- Controller to the host only while DeckPad is open and in front (`bridge_when: app`; `always` for development, `POST /api/set`).
- Gotcha: each page load re-imported the character when the last import was over 5 minutes old; test reloads went past
  pathofexile.com's 90 requests per 30 minutes (429, Retry-After 330). Reloads now reuse the worker's character for 30 minutes
  and a 429 pauses automatic requests for its Retry-After.

**Rebuilding the bundles** after `git pull --ff-only` in the checkouts (Node through nvm):
- Awakened PoE Trade: `cd packs/poe/engine && npm install && npm run build` regenerates `packs/poe/apt/` (code, CSS,
  data with the index files APT's build makes). `packs/poe/tests/apt-smoke.html` and `apt-ui.html` (served by the
  hub) check it: `snapshot http://127.0.0.1:8766/packs/poe/tests/apt-ui.html?item=items/curtain.txt`.
- Exiled Exchange 2: the same engine, `APT_DIR=~/dev/Exiled-Exchange-2 OUT_DIR=../../poe2/apt npm run build`;
  `packs/poe2/tests/ee2-ui.html?item=…` checks it.
- exile-leveling: `cd packs/poe/leveling-engine && npm install && npm run build` (its tree seeding downloads GGG's
  skilltree-export once, cached in `.cache/`).
- Exilence CE (the wealth worker's pricing): bump the tag in `host/wealth/Cargo.toml` to a new release, `cd host/wealth && cargo
  build --release`, then restart the hub. `packs/poe/tests/wealth-ui.html` (`?view=items|tabs`, `?signin`) renders the Wealth tab
  with made-up snapshots.
- poe.re's regex logic (Tools → Regex; veiset/poe.re, **AGPL-3.0**): `git pull --ff-only` in `~/dev/poe-vendor-string`,
  `corepack pnpm install` there, then `node packs/poe/regex-ui/build.mjs` (→ `packs/poe/regexui/engine.js`, gitignored: poe.re's
  code isn't distributed). `packs/poe/regex-ui/` (engine.ts, ui.js) is AGPL-3.0 like poe.re (its LICENSE there); the rest of
  DeckPad is MIT. Its game data comes through the hub (`VITE_DATA_URL=/poere-data`, poe.re's own setting; `host/poeredata.go`:
  data.poe.re only allows poe.re's origins in a browser and asks clients to name themselves).
- Exile-UI: `node packs/poe/exileui-sync.mjs` (zone layouts, map tracking, map-info, Betrayal, timeless jewels,
  search strings, the leveling guides and icons). It reads a few definitions from its AutoHotkey modules by
  pattern and stops with an error if Exile-UI changes them.
- `tools/snapshot.swift` renders a page headless; its optional 7th/8th arguments wait after the expression and
  evaluate a second one (`then:`), for checking what a tap starts. `globalThis.deckpadPack` exposes the PoE
  page's modules (deck, leveling, character, build, maps) for that.

The owner plays PoE 1 (and PoE 2 from its December league) streamed from the PC through Moonlight, so the
game's log and clipboard are on the PC. Keyboard macros into PoE didn't work there ("can't type at all", even
by hand, so probably PoE's controller mode); the owner moved on from them.

PoE packs roadmap, reusing what's already in ~/dev rather than rewriting it (and PoE facts from the wiki, GGG's
data and Craft of Exile, never from memory: the rules in `~/dev/CraftOfExileAPI/CLAUDE.md`):
- By hand on the Deck, everything above marked untested: R5, the PoB item strip after a gear swap,
  content icons, map-info with real maps and waystones, a real timeless jewel, zone layouts and the guides in game.
- Item: the Craft of Exile API (`~/dev/CraftOfExileAPI`, `POST /items/parse`) for craft hints if APT's own CoE link
  isn't enough.
- Character: a passive tree picture, PoB's config options on the Deck (enemy, charges); PoE 2's "Me" through
  DeckPad's own OAuth registration with GGG.
- Screen reading: the PC agent could capture the game window (as Exile-UI does) for its screen-based tools
  (currency exchange, sanctum, TLDR tooltips): the owner expected it; not started.
- Data: RePoE (`~/dev/repoe`, `~/dev/poe1`), LibGGPK3 for anything not exported.
- Local services beyond PoB (the CoE API on localhost:5256) would be hub services like `pob` (pack.json
  `services`); `network` stays internet hosts only.
- Hub to-dos: per-pack origins (packs share
  the hub's origin, so their localStorage isn't separated), the Deck showing an error page while the hub is down,
  touch-only taps inside pack pages.

1. **Live check**: run `scripts/testbed.sh`, press everything, and settle the open items listed under "Dev setup",
   including every button in Moonlight during a stream.
2. **Bluetooth LE gamepad, continued** (works: `hogp.py` + `ble.py`): settle the open Bluetooth items above.
   Possible later: ask for a shorter connection interval than macOS's 15 ms (an L2CAP connection parameter
   update; macOS logs it treats "low latency BLE HID" by VID/PID), and make the name "DeckPad" without
   renaming the Deck. We chose BLE over classic Bluetooth HID: classic needs PSM 17/19, which BlueZ's input
   plugin holds, and disabling that plugin would break the Deck's own Bluetooth controllers.
3. **Gyro and touchpad in Moonlight**: Moonlight forwards motion and touchpad to Sunshine only for controllers
   SDL reports as having them, e.g. a DualShock 4 (USB `054C:09CC`). A DS4 personality would need f_hid feature
   reports (SDL's PS4 driver reads calibration and the MAC by GET_REPORT). Not needed for native Mac games
   (low priority).
4. **Composite gadget, continued**: a HID touchpad/digitizer from the trackpads or the touchscreen.
5. **Controller mode, continued**: a shipped Steam Input layout for the shortcut, maybe writing the shortcut into
   Steam's `shortcuts.vdf` directly (and pointing it at `/home/.deckpad`).
6. **SteamOS updates**: check what survives one (the `/etc` overlay: unit, polkit, firewalld zone, sudoers, sshd).
   `deckpad install --check` shows it; a re-install fixes it.
7. Before a public release: request a real PID from pid.codes (`1209:0001` is their test PID; the SDL mapping's
   GUID changes with it), and decide whether the dev-setup details above (LAN IPs, sudoers) should stay in this file.

## Other ideas (lower priority)

- Decky plugins: DeckCord, MoonDeck + Buddy, Decky LSFG-VK, SimpleDeckyTDP, Decky Translator.
- A voice-assistant Decky plugin: push-to-talk → whisper.cpp → an LLM API with tools (Deck controls,
  screenshot + vision, SSH to the Mac/PC, Discord) → Piper TTS or a toast.
- Sunshine/Moonlight across the Mac, the Deck and a home gaming PC. A second Sunshine (or Apollo)
  instance with a virtual display, so the Deck works as a second screen.
