"""Smoke test for a running daemon, through the SSH tunnel (scripts/testbed.sh sets it up).

    python3 tools/smoke.py [--url http://localhost:8765] [--rumble]

Checks static files, path traversal, the cross-origin WebSocket block, the hello message,
the controller frame rate, ping/pong, sys messages and the state commands. It leaves the
daemon's state as it found it. --rumble also sends a short rumble.
"""

import argparse
import asyncio
import base64
import json
import os
import struct
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))
from deckpad import websocket as ws  # noqa: E402

failures = []


def check(ok: bool, what: str) -> None:
    print(f"{'ok  ' if ok else 'FAIL'} {what}")
    if not ok:
        failures.append(what)


def http_checks(base: str) -> None:
    for path, want in (("/", 200), ("/style.css", 200), ("/js/main.js", 200), ("/api/info", 200),
                       ("/../../etc/passwd", 404), ("/nope", 404)):
        try:
            with urllib.request.urlopen(base + path, timeout=5) as r:
                status = r.status
        except urllib.error.HTTPError as e:
            status = e.code
        check(status == want, f"GET {path} -> {status}")


async def connect(host: str, port: int, origin: str | None):
    r, w = await asyncio.open_connection(host, port)
    key = base64.b64encode(os.urandom(16)).decode()
    extra = f"Origin: {origin}\r\n" if origin else ""
    w.write(f"GET /ws HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n{extra}\r\n".encode())
    head = await r.readuntil(b"\r\n\r\n")
    return r, w, head, key


async def ws_checks(host: str, port: int, rumble: bool) -> None:
    r, w, head, _ = await connect(host, port, "https://evil.example")
    check(b" 403 " in head.split(b"\r\n")[0], "cross-origin WebSocket refused")
    w.close()

    r, w, head, key = await connect(host, port, f"http://{host}:{port}")
    check(b" 101 " in head.split(b"\r\n")[0] and ws.accept_key(key).encode() in head, "WebSocket handshake")

    def send(obj):
        w.write(ws.encode_frame(ws.OP_TEXT, json.dumps(obj).encode(), mask=True))

    seen, frames, hello, states, errors = {}, 0, None, [], []
    last_frame = None
    send({"t": "ping", "id": 1, "c": 1.0})
    t0 = time.time()
    sent_commands = False
    while time.time() - t0 < 3.0:
        _, op, data = await asyncio.wait_for(ws.read_frame(r, require_mask=False), 5)
        if op == ws.OP_BINARY:
            frames += 1
            last_frame = data
            continue
        m = json.loads(data)
        seen[m["t"]] = seen.get(m["t"], 0) + 1
        if m["t"] == "hello":
            hello = m
        elif m["t"] == "state":
            states.append(m["state"])
        elif m["t"] == "error":
            errors.append(m["error"])
        if hello and not sent_commands and time.time() - t0 > 0.5:
            sent_commands = True
            orig = hello["state"]
            other = "steam" if orig["source"] == "deck" else "deck"
            send({"t": "set", "source": other})
            send({"t": "set", "source": "bogus"})
            send({"t": "set", "source": orig["source"], "bridge": orig["bridge"], "imu": orig["imu"]})
            if rumble:
                send({"t": "rumble", "left": 30000, "right": 30000, "ms": 150})
    w.close()

    check(hello is not None, "hello received")
    if hello:
        print("     devices:", json.dumps(hello["devices"]))
        print("     usb:", json.dumps(hello["usb"]))
        check(hello["devices"]["controller"] is not None, "controller found")
    rate = frames / 3.0
    check(rate > 150, f"controller frames: {rate:.0f}/s")
    if last_frame:
        kind, _ = struct.unpack_from("<Bd", last_frame)
        check(kind == 1 and len(last_frame) == 73, "frame format (kind 1, 9 + 64 bytes)")
    check(seen.get("pong") == 1, "ping answered")
    check(seen.get("sys", 0) >= 2, "sys messages (1/s)")
    check(len(states) == 2 and hello and states[-1] == hello["state"], "state commands applied and restored")
    check(any("source must be" in e for e in errors), "bad command rejected with an error")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://localhost:8765")
    ap.add_argument("--rumble", action="store_true")
    args = ap.parse_args()
    u = urlsplit(args.url)
    http_checks(args.url.rstrip("/"))
    asyncio.run(ws_checks(u.hostname, u.port or 80, args.rumble))
    print(f"\n{len(failures)} failure(s)" if failures else "\nall good")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
