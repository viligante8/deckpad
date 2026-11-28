# Packaging, distribution and setup on another PC (research, 2026-11-28)

Goal: the owner's fresh setup test on his Windows 11 desktop (the gaming PC used all along, until now only as an
agent; the Deck has always been plugged into the Mac), and a friend with a **Linux (Garuda, KDE, Wayland, native
Steam) gaming desktop and a Steam Deck, no Moonlight**, laptop unknown. Nothing here is built yet.

## Recommendation
Make the computer the game runs on the only host: one `deckhost` running the hub with its agent built in (the code
already starts `runAgent` against itself with `LocalAgent`, and a local agent counts as paired). Ship it per OS as a
normal per-user install; the release brings Path of Building, LuaJIT and the wealth worker instead of `~/dev`
checkouts. On the Deck, a Decky-style double-click installer and a setup checklist on the Deck's own screen. The
Mac stays an optional third host for the owner's Moonlight setup. Keep the developer workflow (Mac + SSH,
`--dev`, `scripts/`) alongside (owner: yes).

## What blocks a friend today
No release artifacts (code reaches the Deck over SSH); typed root commands on the Deck (and `deck` has no
password by default); the hub really works only on macOS (`install_other.go` unsupported, `sys_other.go` has no
clipboard, foreground or key presses); PoB needs a checkout plus Homebrew LuaJIT (paths hard-coded); the wealth
worker needs Rust; bundle builds point at `~/dev` and nothing records the upstream commits; the Moonlight mapping
step is macOS-only; the USB id is pid.codes' test PID `1209:0001`; versions don't match (Deck 0.1.0, deckhost 0.2.0);
Defender needed an admin exclusion; **the GGG client secret can't be shared**.

GGG's docs (pathofexile.com/developer/docs): "Don't embed keys or credentials in a distributed binary";
"executable apps … must use a public OAuth client"; "You must not share access tokens with anyone but their
owner"; "We are currently unable to process new applications"; confidential clients are "backed by a secure server
controlled by the application owner", and a website is "the safest kind of application for our players". Public
clients: Authorization Code + PKCE with a local redirect, 10 h access / 7 day refresh tokens, shared rate limits, a
warning on the consent page, no `service:*` scopes; `account:stashes` and `account:characters` allowed.
Confidential: 28 day access / 90 day refresh tokens. "One product per registered application."

**What the owner did (2026-11-28):** emailed GGG asking for a public client for DeckPad (PKCE, loopback redirect,
account:profile/leagues/characters/stashes) and whether the existing confidential app `pathofexilebuildpricer` may
back a "PoE Build Pricer" website that players sign into (stash value, characters), shown on the Deck in a panel.
Fallback if GGG says no: that website (the owner's server holds the secret and tokens; the Deck shows the page).
Ruled out: sharing the secret, the POESESSID character-window/stash endpoints, borrowing PoB's or Exilence's
client ids. PoE 2 "Me" already works for anyone through a saved PoB PoE2 file.

## Topologies
- A. Owner today: Deck USB → Mac (hub), Moonlight from the Windows PC (agent, tunnel over VPN). Keep as advanced.
- **B. Deck USB → the gaming PC (Windows or Linux), game local: design for this first.** The game gets the
  gamepad through Steam's Generic Gamepad support (PoE wants XInput).
- C. Bluetooth only: gamepad only today (no IP link for the companion). Owner wants **Bluetooth as featured as
  USB**: a BLE keyboard for R4/R5 (re-pair once, with the new PID) and Bluetooth PAN for the companion (slow,
  1-2 Mbit/s; prototype).
- D. Moonlight on the Deck: the stream takes the screen; out of scope.

Windows: HID works with inbox drivers; UsbNcm is inbox on Windows 11 but may not bind by itself — add the MS OS
descriptor `WINNCM` to the gadget (f_ncm supports it: `os_desc/use=1`, `b_vendor_code=0xbc`, `qw_sign=MSFT100`,
`functions/ncm.usb0/os_desc/interface.ncm/compatible_id=WINNCM`, link `configs/c.1` into `os_desc/`) and bump
`bcdDevice` (Windows caches descriptors). The link is an "Unidentified network" (Public profile): one firewall rule
for 8766/8767/8769 scoped to `192.168.77.0/24`.

Linux (the friend): `cdc_ncm` and `hid-generic` load by themselves, NetworkManager does DHCP; the joystick is the
seat user's via uaccess. New `sys_linux.go`: detect PoE under Proton from `/proc/<pid>/environ` (`SteamAppId`
238960 PoE 1, 2694490 PoE 2; `STEAM_COMPAT_INSTALL_PATH`), Client.txt at `<install>/logs/Client.txt` (also Flatpak
Steam and other libraries in `libraryfolders.vdf`); clipboard via `wl-paste` / `xclip`; foreground via
`_NET_ACTIVE_WINDOW` (Proton games are XWayland clients) or KWin scripting on KDE; key presses through the Deck's own
USB keyboard (done for macOS already: `host/deckkeys.go`); PoB's `ffi.load("z")` needs a `libz.so.1` fallback;
autostart via XDG autostart; packaging: tarball + `install.sh` (no root), AUR later. Flatpak can't see the game.

Owner wishes from this session: internet for the Deck over the USB cable (host shares its connection; the cable's
NCM link ~150-300 Mbit/s, steadier than Wi-Fi), Bluetooth parity with USB.

## Packaging per platform
- Deck: keep `/home/.deckpad` + the `/etc` units; a release tarball with `DeckPad Installer.desktop` (Decky-style:
  asks for the password or sets a temporary one), writes `shortcuts.vdf` with artwork, detects the BIOS DRD setting
  (no debugfs `mode` file, empty `/sys/class/udc`), "Repair" after SteamOS updates, signed bundle updates pushed by the
  hub (replacing the `--dev` sudoers rule except for development). Not Flatpak (needs root), not sysext.
- Windows: per-user Inno Setup; a GUI-subsystem tray app started from the Startup folder (the hidden conhost logon
  task is what Defender matched); signing via SignPath Foundation once the repo is public (Azure Artifact Signing
  is US/Canada only for individuals).
- macOS: Homebrew tap; notarization only if needed.
- PoB: download the tagged source zip at first run (releases lack `HeadlessWrapper.lua`). LuaJIT and the wealth
  worker built in CI per OS. `worker.lua` on Windows needs: `gettimeofday` (use `GetSystemTimeAsFileTime`),
  cmd-safe quoting in `shellQuote`, `os.tmpname` → `%TEMP%`, `zlib1.dll` path.
- One version for everything plus a protocol number; the hub carries the matching Deck bundle; CI (GitHub
  Actions, GoReleaser, Rust and LuaJIT matrices, bundles from a `bundles.lock`, notices).

## Licences
MIT: Awakened PoE Trade, Exiled Exchange 2, exile-leveling, Exile-UI, Path of Building (+ PoE2; its LICENSE also
covers LGPL base64.lua, fonts, libcurl). **Exilence CE is AGPL-3.0**: `host/wealth` (deckpad-wealth) needs its own
AGPL LICENSE and published source; it runs as a separate process so the rest stays MIT. Barlow OFL, Phosphor MIT.
Generate third-party notices for the npm bundles. A real USB PID from pid.codes needs a public repo with an OSI
licence; it changes `idProduct`, BlueZ `DeviceID`, the SDL GUID and mapping, Moonlight's saved mapping, and every
Bluetooth host must re-pair; then submit to SDL_GameControllerDB.

## Milestones
- M0 release plumbing (one version, lock file, CI, AGPL file, notices)
- M1 Windows single host + Deck installer + WINNCM → the owner's test
- M2 Linux host (`sys_linux.go`, XDG, tarball, libz, PoB folders, doctor) → the friend
- M3 setup checklist and `/setup`, Repair, signed Deck updates, host self-update
- M4 public: PID, SDL DB, signing, package managers, Decky front end
- M5 GGG public client (if granted) or the Build Pricer website

## Fresh setup test (Windows desktop), once M1 exists
Before: note the SteamOS version, back up `~/.deckpad`, choose factory-like Deck or the dev Deck. Deck: DRD (try
it unset first), the installer, the shortcut and artwork, the checklist waiting for the cable. Windows (ideally a
non-admin account): installer and SmartScreen/Defender, one UAC prompt, tray icon; plug in: Device Manager shows
DeckPad (game controller, keyboard) and a network adapter without a yellow mark, `ipconfig` shows 192.168.77.2;
`joy.cpl`; the Deck's checklist goes green; Steam's Generic Gamepad support for every button; PoE: the pack within
~2 s, zones, R4/R5 (Deck keyboard), Character import, Leveling, Tools, Economy, Wealth with the owner's `ggg.json`
copied over, Web tab and Paste; reboot (autostart), replug; Bluetooth pairing; both doctors' output; uninstall
leaves nothing; restore topology A.

## Open questions
Going public (when, name, AGPL worker ok?), signing (country, budget), the friend's laptop, factory-like or dev
Deck for the test.
