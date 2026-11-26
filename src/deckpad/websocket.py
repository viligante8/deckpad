"""A small RFC 6455 WebSocket implementation on asyncio streams (server side).

SteamOS's read-only root has no `websockets` package, and the test bed only needs
the basics: text and binary messages, ping/pong, close, and dropping frames for a
client that can't keep up instead of buffering without limit.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import os
import struct

GUID = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
OP_CONT, OP_TEXT, OP_BINARY, OP_CLOSE, OP_PING, OP_PONG = 0x0, 0x1, 0x2, 0x8, 0x9, 0xA
MAX_MESSAGE = 1 << 20


class ProtocolError(Exception):
    pass


def accept_key(key: str) -> str:
    return base64.b64encode(hashlib.sha1(key.encode() + GUID).digest()).decode()


def apply_mask(data: bytes, key: bytes) -> bytes:
    n = len(data)
    if n == 0:
        return b""
    k = (key * (n // 4 + 1))[:n]
    return (int.from_bytes(data, "little") ^ int.from_bytes(k, "little")).to_bytes(n, "little")


def encode_frame(opcode: int, payload: bytes, *, mask: bool = False) -> bytes:
    n = len(payload)
    mbit = 0x80 if mask else 0
    header = bytearray([0x80 | opcode])
    if n < 126:
        header.append(mbit | n)
    elif n < 1 << 16:
        header.append(mbit | 126)
        header += struct.pack("!H", n)
    else:
        header.append(mbit | 127)
        header += struct.pack("!Q", n)
    if mask:
        key = os.urandom(4)
        header += key
        payload = apply_mask(payload, key)
    return bytes(header) + payload


async def read_frame(reader: asyncio.StreamReader, *, require_mask: bool = True,
                     max_size: int = MAX_MESSAGE) -> tuple[bool, int, bytes]:
    b0, b1 = await reader.readexactly(2)
    if b0 & 0x70:
        raise ProtocolError("reserved bits set")
    fin, opcode = bool(b0 & 0x80), b0 & 0x0F
    masked, n = bool(b1 & 0x80), b1 & 0x7F
    if n == 126:
        (n,) = struct.unpack("!H", await reader.readexactly(2))
    elif n == 127:
        (n,) = struct.unpack("!Q", await reader.readexactly(8))
    if n > max_size:
        raise ProtocolError("frame too large")
    if require_mask and not masked:
        raise ProtocolError("client frames must be masked")
    key = await reader.readexactly(4) if masked else None
    data = await reader.readexactly(n)
    return fin, opcode, apply_mask(data, key) if key else data


class WebSocket:
    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter,
                 *, max_buffer: int = 256 * 1024):
        self.reader = reader
        self.writer = writer
        self.max_buffer = max_buffer
        self.closed = False
        self.dropped = 0

    async def recv(self) -> str | bytes | None:
        """Next text (str) or binary (bytes) message; None once the connection is closed."""
        parts: list[bytes] = []
        msg_op = None
        while True:
            try:
                fin, op, data = await read_frame(self.reader)
            except (asyncio.IncompleteReadError, ConnectionError, ProtocolError):
                self.closed = True
                return None
            if op == OP_PING:
                self._write(OP_PONG, data)
            elif op == OP_PONG:
                pass
            elif op == OP_CLOSE:
                self._write(OP_CLOSE, data[:2])
                self.closed = True
                return None
            else:
                if op != OP_CONT:
                    msg_op, parts = op, []
                parts.append(data)
                if sum(map(len, parts)) > MAX_MESSAGE:
                    self.closed = True
                    return None
                if fin:
                    payload = b"".join(parts)
                    return payload.decode() if msg_op == OP_TEXT else payload

    def send(self, data: str | bytes, *, droppable: bool = False) -> bool:
        """Queue a message. With droppable=True it is skipped if the client is falling behind."""
        if self.closed:
            return False
        if droppable and self.writer.transport.get_write_buffer_size() > self.max_buffer:
            self.dropped += 1
            return False
        if isinstance(data, str):
            self._write(OP_TEXT, data.encode())
        else:
            self._write(OP_BINARY, data)
        return True

    def _write(self, op: int, payload: bytes) -> None:
        if self.writer.is_closing():
            self.closed = True
            return
        self.writer.write(encode_frame(op, payload))

    async def close(self) -> None:
        if not self.closed:
            self._write(OP_CLOSE, struct.pack("!H", 1000))
            self.closed = True
        self.writer.close()
        try:
            await self.writer.wait_closed()
        except (ConnectionError, OSError):
            pass
