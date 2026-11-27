"""Command line. On the Deck: serve, screen, install, service, gadget, install-shortcut, dump, info.
On the Mac: mapping (Moonlight/SDL setup) and companion (live Mac stats on the Deck's screen).
Either side: ble (Bluetooth mode and pairing of the running daemon)."""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path

from . import __version__

UNIT = "deckpad"
PKG = Path(__file__).resolve().parent
LAUNCHER = PKG.parent.parent / "bin" / "deckpad"
DESKTOP_ENTRY = Path.home() / ".local/share/applications/deckpad.desktop"


def _need_root() -> None:
    if os.geteuid() != 0:
        sys.exit("this needs root (run it with sudo)")


def cmd_serve(args) -> None:
    from .daemon import Daemon, Options

    opts = Options(host=args.host, port=args.port, bridge=not args.no_bridge, source=args.source,
                   imu=not args.no_imu, gadget=not args.no_gadget, net=not args.no_usb_net, ble=args.ble)
    asyncio.run(Daemon(opts).run())


def cmd_gadget(args) -> None:
    from . import usb

    if args.action == "status":
        print(json.dumps(usb.gadget_status(), indent=2))
        return
    _need_root()
    print(usb.gadget_up() if args.action == "up" else usb.gadget_down())


def cmd_service(args) -> None:
    """Control the installed daemon (`deckpad install`). start/stop/restart work without sudo."""
    if args.action == "logs":
        os.execvp("journalctl", ["journalctl", "-u", UNIT, "-n", "100", "--no-pager", *(["-f"] if args.follow else [])])
    if args.action == "status":
        os.execvp("systemctl", ["systemctl", "status", UNIT, "--no-pager"])
    # As deck, the polkit rule from `deckpad install` allows exactly these three verbs.
    sys.exit(subprocess.run(["systemctl", "--no-ask-password", args.action, f"{UNIT}.service"]).returncode)


def _daemon_up(port: int) -> bool:
    try:
        socket.create_connection(("127.0.0.1", port), timeout=0.5).close()
        return True
    except OSError:
        return False


def _ensure_daemon(port: int) -> None:
    """Start the installed daemon if it isn't running. No sudo: polkit allows this one unit."""
    if _daemon_up(port):
        return
    r = subprocess.run(["systemctl", "--no-ask-password", "start", f"{UNIT}.service"], capture_output=True, text=True)
    if r.returncode != 0:
        print(f"could not start the daemon ({r.stderr.strip()}); is DeckPad installed? "
              "Run: sudo deckpad install", file=sys.stderr)


def cmd_screen(args) -> None:
    """Show the controller-mode screen full screen (launch it from Game Mode as a non-Steam game)."""
    if not args.no_start:
        _ensure_daemon(args.port)
    qml = shutil.which("qml6") or shutil.which("qml")
    if not qml:
        sys.exit("qml6 not found (it ships with SteamOS as part of Qt 6)")
    env = dict(os.environ)
    # Game Mode (gamescope) hosts apps through Xwayland; Desktop Mode is a KDE Wayland session.
    if "GAMESCOPE_WAYLAND_DISPLAY" in env or env.get("XDG_CURRENT_DESKTOP", "") != "KDE":
        env.setdefault("QT_QPA_PLATFORM", "xcb")
    # Pages a game pack opens (window.open) show in the app's browser view, online through the Mac's
    # hub over the cable (deckhost's proxy, port 8769), so the Deck needs no network of its own. The
    # cable link and this Deck bypass it.
    proxy = env.get("DECKPAD_BROWSE_PROXY", "http://192.168.77.2:8769")
    if proxy != "off":
        flags = env.get("QTWEBENGINE_CHROMIUM_FLAGS", "")
        env["QTWEBENGINE_CHROMIUM_FLAGS"] = f"{flags} --proxy-server={proxy} --proxy-bypass-list=<local>;127.0.0.1;192.168.77.*".strip()
    # The browser view's Sites page: the hub's list of the packs' bookmarks.
    hub = env.get("DECKPAD_HUB", "http://192.168.77.2:8766")
    url = f"http://127.0.0.1:{args.port}/screen.html"
    os.execvpe(qml, [qml, str(PKG / "shell" / "screen.qml"), "--", f"--sites={hub}/sites", url], env)


def cmd_install(args) -> None:
    from . import install

    if args.check:
        print(json.dumps(install.check(), indent=2))
        return
    _need_root()
    if args.uninstall:
        print("\n".join(install.uninstall()))
        return
    source = (Path(args.source) / "src" / "deckpad") if args.source else PKG
    if source.resolve() != PKG and not os.environ.get("DECKPAD_INSTALLER"):
        # Let the build being installed do the installing, so new install steps apply right away.
        # (No new trust: installing that build as root is what this command does anyway.)
        env = {"PATH": "/usr/bin:/bin", "PYTHONPATH": str(source.resolve().parent), "PYTHONDONTWRITEBYTECODE": "1",
               "DECKPAD_INSTALLER": "1", **({"SUDO_USER": os.environ["SUDO_USER"]} if "SUDO_USER" in os.environ else {})}
        os.execve(sys.executable, [sys.executable, "-m", "deckpad", *sys.argv[1:]], env)
    user = args.user or os.environ.get("SUDO_USER") or "deck"
    print("\n".join(install.install(source.resolve(), user, dev=args.dev, start=not args.no_start)))


def cmd_install_shortcut(args) -> None:
    """Add DeckPad to the app menu, so Steam's "Add a Non-Steam Game" lists it."""
    from .install import LAUNCHER as INSTALLED

    launcher = INSTALLED if INSTALLED.is_file() else LAUNCHER
    DESKTOP_ENTRY.parent.mkdir(parents=True, exist_ok=True)
    DESKTOP_ENTRY.write_text(
        "[Desktop Entry]\nType=Application\nName=DeckPad\n"
        "Comment=Use the Steam Deck as a USB controller with a screen\n"
        f"Exec={launcher} screen\nIcon=input-gaming\nCategories=Game;\nTerminal=false\n")
    print(f"wrote {DESKTOP_ENTRY}")
    print('Next, in Desktop Mode: Steam > Games > "Add a Non-Steam Game to My Library" > tick DeckPad.')
    print("Then start DeckPad from your library in Game Mode.")


def cmd_dump(args) -> None:
    """Print decoded controller reports (a quick check without the web page)."""
    from .controller import find_hidraw
    from .report import parse

    path = find_hidraw()
    if not path:
        sys.exit("Steam Deck controller not found")
    fd = os.open(path, os.O_RDONLY)
    last = None
    end = time.monotonic() + args.seconds
    while time.monotonic() < end:
        s = parse(os.read(fd, 64))
        if s is None:
            continue
        line = (f"seq {s.seq:>9}  L{s.left_stick!s:>15} R{s.right_stick!s:>15}  "
                f"LT {s.left_trigger:>5} RT {s.right_trigger:>5}  {' '.join(sorted(s.buttons))}")
        if args.all or (s.buttons, s.left_trigger, s.right_trigger) != last:
            print(line, flush=True)
        last = (s.buttons, s.left_trigger, s.right_trigger)


def cmd_mapping(args) -> None:
    """Print DeckPad's SDL mapping, or install it into Moonlight (macOS)."""
    from . import gamepad

    if args.moonlight:
        from . import moonlight

        try:
            print(moonlight.install())
        except RuntimeError as e:
            sys.exit(str(e))
        return
    print(gamepad.sdl_mapping())


def cmd_companion(args) -> None:
    from . import companion

    urls = (args.url,) if args.url else companion.DEFAULT_URLS
    try:
        companion.run(urls, interval=args.interval, once=args.once, focus=not args.no_focus)
    except KeyboardInterrupt:
        pass


def cmd_ble(args) -> None:
    """Bluetooth LE gamepad of the running daemon: show it, set the mode, pair, forget hosts."""
    import urllib.error
    import urllib.request

    from .companion import DEFAULT_URLS, find_daemon

    base = args.url or find_daemon((DEFAULT_URLS[1], DEFAULT_URLS[0]) if sys.platform.startswith("linux") else DEFAULT_URLS)
    if not base:
        sys.exit("DeckPad's daemon isn't reachable (over the USB cable or on localhost); try --url")
    body = {"status": {}, "pair": {"pair": True}, "forget": {"forget": True}}.get(args.action, {"mode": args.action})
    req = urllib.request.Request(f"{base}/api/ble", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            status = json.loads(r.read())
    except urllib.error.HTTPError as e:
        sys.exit(f"{e.code}: {e.read().decode(errors='replace').strip()}")
    except (urllib.error.URLError, OSError) as e:
        sys.exit(f"{base}: {e}")
    if args.action == "pair":
        print("Pairing for 3 minutes. On the Mac: System Settings → Bluetooth → DeckPad → Connect.")
    print(json.dumps(status, indent=2))


def cmd_info(args) -> None:
    from . import gamepad, system, usb
    from .controller import find_hidraw

    print(json.dumps({"version": __version__, "host": system.host(), "controller": find_hidraw(),
                      "usb": usb.gadget_status(), "pad": gamepad.info(), "system": system.stats()}, indent=2))


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="deckpad", description=__doc__)
    p.add_argument("--version", action="version", version=f"deckpad {__version__}")
    p.add_argument("-v", "--verbose", action="store_true")
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("serve", help="run the daemon: USB gamepad bridge + test bed web server")
    s.add_argument("--host", default="127.0.0.1", help="listen address (default: localhost; use an SSH tunnel)")
    s.add_argument("--port", type=int, default=8765)
    s.add_argument("--no-bridge", action="store_true", help="don't send input to the USB gadget")
    s.add_argument("--source", choices=("deck", "steam"), default="deck",
                   help="what drives the USB gamepad: the raw controller, or Steam Input's virtual pad")
    s.add_argument("--no-imu", action="store_true", help="don't switch on the gyro/accelerometer")
    s.add_argument("--no-gadget", action="store_true", help="don't bring the USB gadget up at start")
    s.add_argument("--no-usb-net", action="store_true", help="no USB network link (gamepad only)")
    s.add_argument("--ble", choices=("off", "auto", "on"),
                   help="Bluetooth LE gamepad: auto = only while USB has no host (default: the saved mode, else off)")
    s.set_defaults(func=cmd_serve)

    c = sub.add_parser("screen", help="controller mode: show DeckPad full screen on the Deck")
    c.add_argument("--port", type=int, default=8765)
    c.add_argument("--no-start", action="store_true", help="don't try to start the gadget and daemon")
    c.set_defaults(func=cmd_screen)

    n = sub.add_parser("install", help="install on the Deck: daemon at boot, no sudo needed to use it (root)")
    n.add_argument("--dev", action="store_true",
                   help="also allow `sudo deckpad install --dev --from ~/deckpad` without a password (deploys)")
    n.add_argument("--from", dest="source", metavar="DIR", help="install from this checkout (default: this one)")
    n.add_argument("--user", help="who may control the daemon (default: the sudo user, else deck)")
    n.add_argument("--no-start", action="store_true", help="install and enable, but don't (re)start now")
    n.add_argument("--check", action="store_true", help="show what's installed (no root needed)")
    n.add_argument("--uninstall", action="store_true", help="remove everything install added")
    n.set_defaults(func=cmd_install)

    k = sub.add_parser("install-shortcut", help="add DeckPad to the app menu (for Steam's Add a Non-Steam Game)")
    k.set_defaults(func=cmd_install_shortcut)

    g = sub.add_parser("gadget", help="USB gadget: up (device mode), down (host mode), status")
    g.add_argument("action", choices=("up", "down", "status"))
    g.set_defaults(func=cmd_gadget)

    v = sub.add_parser("service", help="control the installed daemon (systemd unit deckpad)")
    v.add_argument("action", choices=("start", "stop", "restart", "status", "logs"))
    v.add_argument("-f", "--follow", action="store_true", help="with logs: keep following")
    v.set_defaults(func=cmd_service)

    d = sub.add_parser("dump", help="print decoded controller reports")
    d.add_argument("--seconds", type=float, default=10)
    d.add_argument("--all", action="store_true", help="print every report, not only changes")
    d.set_defaults(func=cmd_dump)

    m = sub.add_parser("mapping", help="on the Mac: DeckPad's SDL gamepad mapping (Moonlight, SDL games on macOS)")
    m.add_argument("--moonlight", action="store_true", help="add it to Moonlight's settings (macOS; quit Moonlight first)")
    m.set_defaults(func=cmd_mapping)

    o = sub.add_parser("companion", help="on the Mac: push live Mac stats to the Deck's companion view")
    o.add_argument("--url", help="daemon URL (default: the USB link, then an SSH tunnel on localhost)")
    o.add_argument("--interval", type=float, default=2.0, help="seconds between updates")
    o.add_argument("--once", action="store_true", help="push once and exit")
    o.add_argument("--no-focus", action="store_true", help="don't switch the Deck to the companion view")
    o.set_defaults(func=cmd_companion)

    b = sub.add_parser("ble", help="Bluetooth LE gamepad: status, pair, forget, or set the mode (off/auto/on)")
    b.add_argument("action", nargs="?", default="status", choices=("status", "pair", "forget", "off", "auto", "on"))
    b.add_argument("--url", help="daemon URL (default: localhost on the Deck, the USB link on the Mac)")
    b.set_defaults(func=cmd_ble)

    i = sub.add_parser("info", help="print devices, USB state and system readings as JSON")
    i.set_defaults(func=cmd_info)

    args = p.parse_args(argv)
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO,
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    args.func(args)


if __name__ == "__main__":
    main()
