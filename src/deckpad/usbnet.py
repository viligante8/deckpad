"""The USB network link: the Deck's end of the gadget's NCM adapter, and a tiny DHCP server.

With the network function in the gadget (see deckpad.usb), the Mac gets a "DeckPad"
network port and the Deck an interface called deckpad0. udev marks gadget interfaces as
unmanaged for NetworkManager, so the daemon configures its end itself and answers DHCP,
so the Mac needs no setup:

    Deck  192.168.77.1/24  (daemon on :8765, sshd on :22)
    Mac   192.168.77.2     (leased by us, with no router and no DNS, so the Mac never
                            routes its internet traffic through the Deck)

SteamOS has no dnsmasq, which is why the DHCP server lives here. It only ever leases one
address and only listens on deckpad0.
"""

from __future__ import annotations

import asyncio
import ipaddress
import logging
import socket
import struct
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path

from . import usb

log = logging.getLogger(__name__)

ADDRESS = "192.168.77.1"
CLIENT = "192.168.77.2"
PREFIX = 24
LEASE_SECONDS = 24 * 3600

SERVER_PORT, CLIENT_PORT = 67, 68
MAGIC = b"\x63\x82\x53\x63"
_HEADER = struct.Struct("!BBBBIHH4s4s4s4s16s64s128s4s")  # BOOTP fixed part, 240 bytes

DISCOVER, OFFER, REQUEST, DECLINE, ACK, NAK, RELEASE, INFORM = range(1, 9)
OPT_PAD, OPT_SUBNET, OPT_REQUESTED_IP, OPT_LEASE, OPT_MSG_TYPE, OPT_SERVER_ID, OPT_END = 0, 1, 50, 51, 53, 54, 255


@dataclass(frozen=True)
class Packet:
    op: int
    xid: int
    flags: int
    ciaddr: str
    chaddr: bytes          # the client's hardware address (6 bytes for Ethernet)
    options: dict[int, bytes]

    @property
    def kind(self) -> int | None:
        v = self.options.get(OPT_MSG_TYPE)
        return v[0] if v else None

    @property
    def mac(self) -> str:
        return ":".join(f"{b:02x}" for b in self.chaddr)


def parse(data: bytes) -> Packet | None:
    """Decode a DHCP request, or None if it isn't one."""
    if len(data) < _HEADER.size:
        return None
    (op, htype, hlen, _hops, xid, _secs, flags, ciaddr, _yi, _si, _gi, chaddr, _sname, _file,
     magic) = _HEADER.unpack_from(data)
    if op != 1 or magic != MAGIC or htype != 1 or not 1 <= hlen <= 16:
        return None
    options: dict[int, bytes] = {}
    i = _HEADER.size
    while i < len(data):
        code = data[i]
        if code == OPT_END:
            break
        if code == OPT_PAD:
            i += 1
            continue
        if i + 1 >= len(data):
            break
        n = data[i + 1]
        options.setdefault(code, data[i + 2:i + 2 + n])
        i += 2 + n
    return Packet(op, xid, flags, socket.inet_ntoa(ciaddr), chaddr[:hlen], options)


def _options(kind: int, server: str, lease: bool) -> bytes:
    mask = int(ipaddress.ip_network(f"0.0.0.0/{PREFIX}").netmask)
    out = bytes([OPT_MSG_TYPE, 1, kind, OPT_SERVER_ID, 4]) + socket.inet_aton(server)
    if kind != NAK:
        out += bytes([OPT_SUBNET, 4]) + mask.to_bytes(4, "big")
    if lease:
        out += bytes([OPT_LEASE, 4]) + LEASE_SECONDS.to_bytes(4, "big")
    # Deliberately no router (3) or DNS (6): this link is for reaching the Deck only.
    return out + bytes([OPT_END])


def _reply(req: Packet, kind: int, yiaddr: str, server: str, lease: bool) -> bytes:
    head = _HEADER.pack(2, 1, len(req.chaddr), 0, req.xid, 0, req.flags,
                        socket.inet_aton(req.ciaddr if kind == ACK and not lease else "0.0.0.0"),
                        socket.inet_aton(yiaddr), socket.inet_aton(server), bytes(4),
                        req.chaddr.ljust(16, b"\0"), bytes(64), bytes(128), MAGIC)
    return head + _options(kind, server, lease)


def answer(req: Packet, server: str = ADDRESS, client: str = CLIENT) -> bytes | None:
    """The reply to a request (None if it needs none). There's one client, so one address."""
    kind = req.kind
    if kind == DISCOVER:
        return _reply(req, OFFER, client, server, lease=True)
    if kind == REQUEST:
        sid = req.options.get(OPT_SERVER_ID)
        if sid is not None and sid != socket.inet_aton(server):
            return None  # the client picked another server's offer
        wanted = req.options.get(OPT_REQUESTED_IP)
        wanted = socket.inet_ntoa(wanted) if wanted and len(wanted) == 4 else req.ciaddr
        if wanted == client:
            return _reply(req, ACK, client, server, lease=True)
        return _reply(req, NAK, "0.0.0.0", server, lease=False)
    if kind == INFORM:
        return _reply(req, ACK, "0.0.0.0", server, lease=False)
    return None


class _DhcpProtocol(asyncio.DatagramProtocol):
    def __init__(self, owner: "UsbNet"):
        self.owner = owner
        self.transport: asyncio.DatagramTransport | None = None

    def connection_made(self, transport) -> None:
        self.transport = transport

    def datagram_received(self, data: bytes, addr) -> None:
        req = parse(data)
        if req is None:
            return
        reply = answer(req)
        if reply is None:
            return
        log.info("dhcp: %s from %s", {DISCOVER: "discover", REQUEST: "request", INFORM: "inform"}.get(req.kind, req.kind), req.mac)
        self.owner.client = {"mac": req.mac, "ip": CLIENT, "seen": time.time()}
        # The client has no address yet, so answer by broadcast (the socket is bound to the link).
        self.transport.sendto(reply, ("255.255.255.255", CLIENT_PORT))


def _sysfs(ifname: str, name: str) -> str | None:
    try:
        return (Path("/sys/class/net") / ifname / name).read_text().strip()
    except OSError:
        return None


def _ip(*args: str) -> None:
    subprocess.run(["ip", *args], check=True, capture_output=True)


class UsbNet:
    """Keeps the Deck's end of the USB link configured and serves DHCP on it."""

    def __init__(self):
        self.ifname: str | None = None
        self.client: dict | None = None
        self.error: str | None = None
        self._ifindex: str | None = None
        self._transport: asyncio.DatagramTransport | None = None

    def status(self) -> dict:
        carrier = _sysfs(self.ifname, "carrier") == "1" if self.ifname else False
        return {"ifname": self.ifname, "address": ADDRESS if self._ifindex else None, "carrier": carrier,
                "client": self.client, "error": self.error}

    def _close(self) -> None:
        if self._transport is not None:
            self._transport.close()
            self._transport = None
        self._ifindex = None

    async def _configure(self, ifname: str, ifindex: str) -> None:
        _ip("link", "set", "dev", ifname, "up")
        _ip("addr", "replace", f"{ADDRESS}/{PREFIX}", "dev", ifname)
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, ifname.encode())
        sock.bind(("0.0.0.0", SERVER_PORT))
        sock.setblocking(False)
        loop = asyncio.get_running_loop()
        self._transport, _ = await loop.create_datagram_endpoint(lambda: _DhcpProtocol(self), sock=sock)
        self._ifindex = ifindex
        log.info("usb network: %s is %s/%d, leasing %s to the host", ifname, ADDRESS, PREFIX, CLIENT)

    async def run(self) -> None:
        while True:
            ifname = usb.net_ifname()
            ifindex = _sysfs(ifname, "ifindex") if ifname else None
            self.ifname = ifname if ifindex else None
            if ifindex != self._ifindex:
                self._close()  # gone, or a new interface after the gadget was rebuilt
                if ifindex:
                    try:
                        await self._configure(ifname, ifindex)
                        self.error = None
                    except (OSError, subprocess.CalledProcessError) as e:
                        self._close()
                        stderr = getattr(e, "stderr", None)
                        self.error = stderr.decode(errors="replace").strip() if stderr else str(e)
                        log.warning("usb network on %s: %s", ifname, self.error)
            await asyncio.sleep(2)

    def close(self) -> None:
        self._close()
