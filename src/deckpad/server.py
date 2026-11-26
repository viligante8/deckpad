"""HTTP server for the test bed: static files plus a WebSocket at /ws."""

from __future__ import annotations

import asyncio
import json
import logging
import socket
from collections.abc import Awaitable, Callable
from pathlib import Path
from urllib.parse import urlsplit

from .websocket import WebSocket, accept_key

log = logging.getLogger(__name__)

WEB_ROOT = Path(__file__).parent / "web"
TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".json": "application/json",
    ".png": "image/png",
    ".ico": "image/x-icon",
}

WsHandler = Callable[[WebSocket], Awaitable[None]]


async def _respond(writer: asyncio.StreamWriter, status: str, body: bytes = b"",
                   ctype: str = "text/plain; charset=utf-8", extra: str = "") -> None:
    writer.write(
        f"HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nContent-Length: {len(body)}\r\n"
        f"Cache-Control: no-store\r\nConnection: close\r\n{extra}\r\n".encode() + body
    )
    await writer.drain()


def _static(path: str) -> Path | None:
    rel = path.lstrip("/") or "index.html"
    target = (WEB_ROOT / rel).resolve()
    root = WEB_ROOT.resolve()
    if root not in target.parents and target != root:
        return None
    return target if target.is_file() else None


def make_handler(on_ws: WsHandler, info: Callable[[], dict]):
    async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        sock = writer.get_extra_info("socket")
        if sock is not None:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        try:
            head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10)
        except (asyncio.TimeoutError, asyncio.IncompleteReadError, asyncio.LimitOverrunError, ConnectionError):
            writer.close()
            return
        lines = head.decode("latin-1").split("\r\n")
        try:
            method, target, _ = lines[0].split(" ", 2)
        except ValueError:
            writer.close()
            return
        headers = {}
        for line in lines[1:]:
            k, sep, v = line.partition(":")
            if sep:
                headers[k.strip().lower()] = v.strip()
        path = urlsplit(target).path

        try:
            if path == "/ws":
                await _websocket(reader, writer, headers, on_ws)
                return
            if method != "GET":
                await _respond(writer, "405 Method Not Allowed", b"GET only\n")
            elif path == "/api/info":
                await _respond(writer, "200 OK", json.dumps(info(), indent=2).encode(), TYPES[".json"])
            elif (f := _static(path)) is not None:
                await _respond(writer, "200 OK", f.read_bytes(), TYPES.get(f.suffix, "application/octet-stream"))
            else:
                await _respond(writer, "404 Not Found", b"not found\n")
        except (ConnectionError, OSError):
            pass
        finally:
            if not writer.is_closing():
                writer.close()

    return handle


async def _websocket(reader, writer, headers: dict, on_ws: WsHandler) -> None:
    key = headers.get("sec-websocket-key")
    if "websocket" not in headers.get("upgrade", "").lower() or not key:
        await _respond(writer, "400 Bad Request", b"expected a WebSocket upgrade\n")
        return
    # Browsers don't apply CORS to WebSockets, so any web page could otherwise drive the Deck
    # (rumble, bridge on/off) through a tunnel on localhost. Only accept our own page.
    origin = headers.get("origin")
    if origin and urlsplit(origin).netloc != headers.get("host"):
        log.warning("rejected WebSocket from origin %s", origin)
        await _respond(writer, "403 Forbidden", b"cross-origin WebSocket refused\n")
        return
    writer.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
        f"Sec-WebSocket-Accept: {accept_key(key)}\r\n\r\n".encode()
    )
    await writer.drain()
    ws = WebSocket(reader, writer)
    try:
        await on_ws(ws)
    finally:
        await ws.close()
