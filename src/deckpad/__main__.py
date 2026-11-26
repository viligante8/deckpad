"""Command line: `deckpad serve | screen | gadget | service | install-shortcut | dump | info`."""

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
                   imu=not args.no_imu)
    asyncio.run(Daemon(opts).run())


def cmd_gadget(args) -> None:
    from . import usb

    if args.action == "status":
        print(json.dumps(usb.gadget_status(), indent=2))
        return
    _need_root()
    print(usb.gadget_up() if args.action == "up" else usb.gadget_down())


def cmd_service(args) -> None:
    """Run the daemon as a transient systemd unit (logs: journalctl -u deckpad)."""
    if args.action == "logs":
        os.execvp("journalctl", ["journalctl", "-u", UNIT, "-n", "100", "--no-pager", *(["-f"] if args.follow else [])])
    if args.action == "status":
        os.execvp("systemctl", ["systemctl", "status", UNIT, "--no-pager"])
    _need_root()
    if args.action in ("stop", "restart"):
        subprocess.run(["systemctl", "stop", UNIT], stderr=subprocess.DEVNULL)
        subprocess.run(["systemctl", "reset-failed", UNIT], stderr=subprocess.DEVNULL)
    if args.action in ("start", "restart"):
        src = Path(__file__).resolve().parent.parent
        extra = args.serve_args[1:] if args.serve_args[:1] == ["--"] else args.serve_args
        subprocess.run(["systemd-run", f"--unit={UNIT}", "--collect", "--description=DeckPad daemon",
                        f"--setenv=PYTHONPATH={src}", "--setenv=PYTHONUNBUFFERED=1",
                        sys.executable, "-m", "deckpad", "serve", *extra], check=True)


def _daemon_up(port: int) -> bool:
    try:
        socket.create_connection(("127.0.0.1", port), timeout=0.5).close()
        return True
    except OSError:
        return False


def _ensure_daemon(port: int) -> None:
    """Bring the gadget and daemon up if they aren't. Needs passwordless sudo when not root."""
    if _daemon_up(port):
        return
    sudo = [] if os.geteuid() == 0 else ["sudo", "-n"]
    for step in (["gadget", "up"], ["service", "start", "--", "--port", str(port)]):
        r = subprocess.run([*sudo, str(LAUNCHER), *step], capture_output=True, text=True)
        if r.returncode != 0:
            print(f"deckpad {' '.join(step)} failed: {(r.stderr or r.stdout).strip()}", file=sys.stderr)
            return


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
    url = f"http://127.0.0.1:{args.port}/screen.html"
    os.execvpe(qml, [qml, str(PKG / "shell" / "screen.qml"), "--", url], env)


def cmd_install_shortcut(args) -> None:
    """Add DeckPad to the app menu, so Steam's "Add a Non-Steam Game" lists it."""
    DESKTOP_ENTRY.parent.mkdir(parents=True, exist_ok=True)
    DESKTOP_ENTRY.write_text(
        "[Desktop Entry]\nType=Application\nName=DeckPad\n"
        "Comment=Use the Steam Deck as a USB controller with a screen\n"
        f"Exec={LAUNCHER} screen\nIcon=input-gaming\nCategories=Game;\nTerminal=false\n")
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
    s.set_defaults(func=cmd_serve)

    c = sub.add_parser("screen", help="controller mode: show DeckPad full screen on the Deck")
    c.add_argument("--port", type=int, default=8765)
    c.add_argument("--no-start", action="store_true", help="don't try to start the gadget and daemon")
    c.set_defaults(func=cmd_screen)

    k = sub.add_parser("install-shortcut", help="add DeckPad to the app menu (for Steam's Add a Non-Steam Game)")
    k.set_defaults(func=cmd_install_shortcut)

    g = sub.add_parser("gadget", help="USB gadget: up (device mode), down (host mode), status")
    g.add_argument("action", choices=("up", "down", "status"))
    g.set_defaults(func=cmd_gadget)

    v = sub.add_parser("service", help="run the daemon in the background with systemd")
    v.add_argument("action", choices=("start", "stop", "restart", "status", "logs"))
    v.add_argument("-f", "--follow", action="store_true", help="with logs: keep following")
    v.add_argument("serve_args", nargs=argparse.REMAINDER, help="after --: extra options for serve")
    v.set_defaults(func=cmd_service)

    d = sub.add_parser("dump", help="print decoded controller reports")
    d.add_argument("--seconds", type=float, default=10)
    d.add_argument("--all", action="store_true", help="print every report, not only changes")
    d.set_defaults(func=cmd_dump)

    i = sub.add_parser("info", help="print devices, USB state and system readings as JSON")
    i.set_defaults(func=cmd_info)

    args = p.parse_args(argv)
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO,
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    args.func(args)


if __name__ == "__main__":
    main()
