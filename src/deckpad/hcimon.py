"""Bluetooth flow control: how many of DeckPad's input reports haven't gone over the air yet.

BlueZ queues GATT notifications without any limit and gives an app no feedback. A Bluetooth
LE link carries only so many packets per connection interval (macOS gives DeckPad 15 ms, and
more when it's busy, e.g. streaming audio), so sending faster than that builds a queue, and
the host sees input seconds late. That happened: 125 reports/s into a ~66/s link.

The kernel's HCI monitor channel (what btmon reads, needs root) shows every packet the host
hands to the controller (ACL TX) and the controller's Number Of Completed Packets events.
From those, `Flow` knows how many of our reports are still queued in bluetoothd and the
kernel, plus how many packets the controller holds for our connection. The sender waits
while that backlog is at its limit and always sends the newest report next.
"""

from __future__ import annotations

import ctypes
import os
import socket
import struct
import time

HCI_CHANNEL_MONITOR = 2
HCI_DEV_NONE = 0xFFFF
# Monitor packet opcodes (btmon's BTSNOOP_OPCODE_*)
MON_EVENT = 3
MON_ACL_TX = 4
# HCI events
EVT_DISCONNECTION_COMPLETE = 0x05
EVT_NUMBER_OF_COMPLETED_PACKETS = 0x13
ATT_CID = 0x0004
ATT_HANDLE_VALUE_NOTIFICATION = 0x1B

_MON_HDR = struct.Struct("<HHH")  # opcode, controller index, length


class Flow:
    """Counts our reports from the write to the air. Pure bookkeeping, fed monitor packets."""

    def __init__(self, report_length: int, index: int = 0):
        self.report_length = report_length
        self.index = index            # the adapter: hci0 is 0
        self.handle: int | None = None  # the ACL connection our reports go out on
        self.in_flight: dict[int, int] = {}  # per connection: packets the controller holds
        self.written = 0              # reports handed to BlueZ
        self.seen = 0                 # ...of which the kernel passed to the controller
        self.progress_at = time.monotonic()

    def reset(self) -> None:
        """A new subscription: count from zero."""
        self.written = self.seen = 0
        self.handle = None
        self.progress_at = time.monotonic()

    def wrote(self) -> None:
        self.written += 1

    def backlog(self) -> int:
        queued = max(0, self.written - self.seen)
        return queued + (self.in_flight.get(self.handle, 0) if self.handle is not None else 0)

    def resync(self) -> None:
        """Assume everything went out (if the counts ever drift, rather than stall for good)."""
        self.seen = self.written
        if self.handle is not None:
            self.in_flight[self.handle] = 0
        self.progress_at = time.monotonic()

    def feed(self, packet: bytes) -> bool:
        """One monitor packet. True if it moved our reports along."""
        if len(packet) < _MON_HDR.size:
            return False
        opcode, index, length = _MON_HDR.unpack_from(packet)
        if index != self.index:
            return False
        p = packet[_MON_HDR.size:_MON_HDR.size + length]
        if opcode == MON_ACL_TX:
            return self._acl_tx(p)
        if opcode == MON_EVENT:
            return self._event(p)
        return False

    def _acl_tx(self, p: bytes) -> bool:
        if len(p) < 4:
            return False
        handle_flags, _ = struct.unpack_from("<HH", p)
        handle, boundary = handle_flags & 0x0FFF, (handle_flags >> 12) & 0x3
        self.in_flight[handle] = self.in_flight.get(handle, 0) + 1
        # A whole notification of one of our reports: L2CAP on the ATT channel, opcode 0x1B,
        # 2-byte attribute handle, then the report (the battery level is 1 byte).
        if boundary in (0, 2) and len(p) >= 9:
            l2len, cid = struct.unpack_from("<HH", p, 4)
            if cid == ATT_CID and p[8] == ATT_HANDLE_VALUE_NOTIFICATION and l2len == 3 + self.report_length:
                self.handle = handle
                self.seen += 1
                self.progress_at = time.monotonic()
                return True
        return False

    def _event(self, p: bytes) -> bool:
        if len(p) < 2:
            return False
        code = p[0]
        if code == EVT_NUMBER_OF_COMPLETED_PACKETS and len(p) >= 3:
            moved = False
            for i in range(p[2]):
                off = 3 + 4 * i
                if off + 4 > len(p):
                    break
                handle, count = struct.unpack_from("<HH", p, off)
                handle &= 0x0FFF
                self.in_flight[handle] = max(0, self.in_flight.get(handle, 0) - count)
                if handle == self.handle:
                    moved = True
            if moved:
                self.progress_at = time.monotonic()
            return moved
        if code == EVT_DISCONNECTION_COMPLETE and len(p) >= 6:
            handle = struct.unpack_from("<H", p, 3)[0] & 0x0FFF
            self.in_flight.pop(handle, None)
            if handle == self.handle:
                self.handle = None
                return True
        return False


def open_monitor() -> socket.socket:
    """A non-blocking socket on the HCI monitor channel (root, or CAP_NET_RAW). Raises OSError.

    Python's socket module can't bind an HCI socket to a channel, so bind through libc.
    """
    sock = socket.socket(socket.AF_BLUETOOTH, socket.SOCK_RAW | socket.SOCK_NONBLOCK | socket.SOCK_CLOEXEC,
                         socket.BTPROTO_HCI)
    addr = struct.pack("<HHH", socket.AF_BLUETOOTH, HCI_DEV_NONE, HCI_CHANNEL_MONITOR)
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.bind(sock.fileno(), ctypes.c_char_p(addr), ctypes.c_uint(len(addr))) != 0:
        err = ctypes.get_errno()
        sock.close()
        raise OSError(err, os.strerror(err))
    return sock
