"""The DeckPad daemon: reads every Deck input, drives the USB gamepad, serves the test bed."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import signal
import socket
import struct
import subprocess
import sys
import time
from dataclasses import dataclass

from . import __version__, gamepad, report, screen, settings, system, usb, usbnet
from .controller import Controller
from .inputs import SteamPad, Touchscreen
from .server import make_handler
from .websocket import WebSocket

log = logging.getLogger(__name__)

FRAME_CONTROLLER = 1  # binary frame: u8 kind, f64 deck time (ms since epoch), raw 64-byte report
SOURCES = ("deck", "steam")
MAX_RUMBLE_MS = 3000


@dataclass
class Options:
    host: str = "127.0.0.1"
    port: int = 8765
    bridge: bool = True
    source: str = "deck"
    imu: bool = True
    gadget: bool = True   # bring the USB gadget up at start (needs root)
    net: bool = True      # USB network link: gadget network function, DHCP, listen on its address
    ble: str | None = None  # Bluetooth LE gamepad: off, auto (when USB has no host), on; None: the saved mode


class Rate:
    def __init__(self):
        self.count = 0
        self.per_second = 0.0
        self._t = time.monotonic()

    def tick(self) -> None:
        self.count += 1

    def sample(self) -> float:
        now = time.monotonic()
        self.per_second = round(self.count / (now - self._t), 1)
        self.count, self._t = 0, now
        return self.per_second


class Daemon:
    def __init__(self, opts: Options):
        self.opts = opts
        self.bridge_enabled = opts.bridge
        self.source = opts.source
        self.imu = opts.imu
        self.clients: set[WebSocket] = set()
        self.controller = Controller(self._on_report, self._devices_changed)
        self.touch = Touchscreen(self._on_touch, self._devices_changed)
        self.steampad = SteamPad(self._on_steampad, self._devices_changed)
        self.hid = usb.HidWriter()
        self.root = hasattr(os, "geteuid") and os.geteuid() == 0
        self.net = usbnet.UsbNet() if opts.net and self.root else None
        self.gadget_busy = False
        self.rates = {"controller": Rate(), "touch": Rate(), "steampad": Rate(), "usb": Rate(), "ble": Rate()}
        self.settings = settings.Settings()
        self.ble_mode = opts.ble or self.settings["ble"]
        self.ble = None  # deckpad.ble.BlePad while the mode isn't off
        self.ble_task: asyncio.Task | None = None
        self.ble_error: str | None = None
        self._ble_notifications = 0
        self._usb_state: str | None = None
        self._last_imu_cmd = 0.0
        self._rumble_stop: asyncio.TimerHandle | None = None
        self.screen = screen.initial()
        self.started = time.time()

    # ---- inputs ---------------------------------------------------------------------------

    def _on_report(self, raw: bytes, ts: float) -> None:
        self.rates["controller"].tick()
        frame = struct.pack("<Bd", FRAME_CONTROLLER, ts) + raw
        for ws in tuple(self.clients):
            ws.send(frame, droppable=True)
        if not report.is_input_report(raw):
            return
        if self.imu and not any(raw[24:44]) and time.monotonic() - self._last_imu_cmd > 1.0:
            # Steam switches the IMU off whenever nothing it runs uses gyro; switch it back on.
            self._last_imu_cmd = time.monotonic()
            self.controller.send_feature(report.imu_command(True))
        if self.bridge_enabled and self.source == "deck":
            self._submit(gamepad.from_deck(report.parse(raw)))

    def _on_touch(self, contacts: list[dict], ts: float) -> None:
        self.rates["touch"].tick()
        self._broadcast({"t": "touch", "ts": ts, "contacts": contacts}, droppable=True)

    def _on_steampad(self, keys: frozenset[str], axes: dict[str, int], ts: float) -> None:
        self.rates["steampad"].tick()
        self._broadcast({"t": "steampad", "ts": ts, "keys": sorted(keys), "axes": axes}, droppable=True)
        if self.bridge_enabled and self.source == "steam":
            self._submit(gamepad.from_x360(keys, axes))

    def _submit(self, pad: gamepad.PadState) -> None:
        self._send_report(gamepad.pack(pad))

    def _send_report(self, report_bytes: bytes) -> None:
        """To every transport: USB, and Bluetooth when it's on (it paces itself)."""
        before = self.hid.writes
        self.hid.submit(report_bytes)
        if self.hid.writes != before:
            self.rates["usb"].tick()
        if self.ble:
            self.ble.submit(report_bytes)

    def _devices_changed(self) -> None:
        self._broadcast({"t": "devices", "devices": self._devices()})

    def _devices(self) -> dict:
        return {"controller": self.controller.info, "touch": self.touch.info, "steampad": self.steampad.info}

    # ---- clients ---------------------------------------------------------------------------

    def _broadcast(self, msg: dict, *, droppable: bool = False) -> None:
        if not self.clients:
            return
        data = json.dumps(msg, separators=(",", ":"))
        for ws in tuple(self.clients):
            ws.send(data, droppable=droppable)

    def _state(self) -> dict:
        return {"bridge": self.bridge_enabled, "source": self.source, "imu": self.imu}

    def info(self) -> dict:
        return {
            "t": "hello",
            "version": __version__,
            "host": system.host(),
            "layout": report.layout(),
            "pad": gamepad.info(),
            "devices": self._devices(),
            "state": self._state(),
            "usb": usb.gadget_status(),
            "net": self.net.status() if self.net else None,
            "ble": self.ble_status(),
            "sources": list(SOURCES),
            "screen": self.screen,
            "started": self.started,
        }

    async def handle_client(self, ws: WebSocket) -> None:
        self.clients.add(ws)
        log.info("client connected (%d)", len(self.clients))
        ws.send(json.dumps(self.info()))
        try:
            while (msg := await ws.recv()) is not None:
                if isinstance(msg, str):
                    try:
                        self._command(ws, json.loads(msg))
                    except (ValueError, TypeError, KeyError) as e:
                        ws.send(json.dumps({"t": "error", "error": str(e)}))
        finally:
            self.clients.discard(ws)
            log.info("client disconnected (%d)", len(self.clients))

    def _command(self, ws: WebSocket, cmd: dict) -> None:
        kind = cmd["t"]
        if kind == "ping":
            ws.send(json.dumps({"t": "pong", "id": cmd.get("id"), "c": cmd.get("c"), "s": time.time() * 1000.0}))
        elif kind == "set":
            self._set(cmd)
        elif kind == "log":
            log.info("page: %s", str(cmd.get("msg", ""))[:300])
        elif kind == "screen":
            self.push_screen(cmd)
        elif kind == "rumble":
            self._rumble(int(cmd.get("left", 0)), int(cmd.get("right", 0)), int(cmd.get("ms", 200)))
        elif kind == "ble":
            self.ble_command(cmd)
        elif kind == "usb":
            if not self.root:
                raise ValueError("the daemon isn't running as root, so it can't switch the USB port")
            asyncio.get_running_loop().create_task(self._set_gadget(bool(cmd["on"])))
        else:
            raise ValueError(f"unknown command {kind!r}")

    def _set(self, cmd: dict) -> None:
        if "bridge" in cmd:
            self.bridge_enabled = bool(cmd["bridge"])
            if not self.bridge_enabled:
                self._send_report(gamepad.pack(gamepad.NEUTRAL))
        if "source" in cmd:
            if cmd["source"] not in SOURCES:
                raise ValueError(f"source must be one of {SOURCES}")
            self.source = cmd["source"]
            self._send_report(gamepad.pack(gamepad.NEUTRAL))
        if "imu" in cmd:
            self.imu = bool(cmd["imu"])
            self.controller.send_feature(report.imu_command(self.imu))
        self._broadcast({"t": "state", "state": self._state()})

    def push_screen(self, cmd: dict) -> dict:
        """Update what the Deck's screen shows (see deckpad.screen). Raises ValueError."""
        cmd = {k: v for k, v in cmd.items() if k != "t"}
        self.screen = screen.apply(self.screen, cmd)
        self._broadcast({"t": "screen", "screen": self.screen})
        return self.screen

    async def _set_gadget(self, on: bool) -> None:
        """Gamepad mode (gadget up) or normal USB host mode (docks, drives), from the Deck's screen."""
        if self.gadget_busy:
            return
        self.gadget_busy = True
        self._broadcast({"t": "usb", "usb": usb.gadget_status(), "busy": True})
        try:
            fn = (lambda: usb.gadget_up(self.opts.net)) if on else usb.gadget_down
            log.info("%s", await asyncio.get_running_loop().run_in_executor(None, fn))
        except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as e:
            log.warning("switching the USB port failed: %s", e)
            self._broadcast({"t": "error", "error": f"USB: {e}"})
        finally:
            self.gadget_busy = False
            self.hid.close()  # reopen /dev/hidg0, which a rebuilt gadget replaces
            self._broadcast({"t": "usb", "usb": usb.gadget_status(), "busy": False})

    def _rumble(self, left: int, right: int, ms: int) -> None:
        if self._rumble_stop:
            self._rumble_stop.cancel()
            self._rumble_stop = None
        self.controller.send_feature(report.rumble_command(left, right))
        if left or right:
            ms = max(10, min(MAX_RUMBLE_MS, ms))
            self._rumble_stop = asyncio.get_running_loop().call_later(
                ms / 1000, lambda: self.controller.send_feature(report.rumble_command(0, 0)))

    # ---- Bluetooth LE -----------------------------------------------------------------------

    def ble_status(self) -> dict:
        status = self.ble.status() if self.ble else {}
        return {**status, "mode": self.ble_mode, "running": self.ble is not None,
                "error": self.ble_error or status.get("error")}

    def ble_command(self, cmd: dict) -> dict:
        """{"mode": "off"|"auto"|"on", "pair": true, "forget": true}, from the pages or POST /api/ble.

        Pairing while Bluetooth is off switches it to auto first. Raises ValueError.
        """
        mode = cmd.get("mode")
        if mode is not None and mode not in settings.BLE_MODES:
            raise ValueError(f"mode must be one of {settings.BLE_MODES}")
        pair, forget = bool(cmd.get("pair")), bool(cmd.get("forget"))
        if pair and (mode or self.ble_mode) == "off":
            mode = "auto"
        if mode:
            self.ble_mode = mode
            self.settings.update(ble=mode)
        asyncio.get_running_loop().create_task(self._ble_apply(mode is not None, pair, forget))
        return self.ble_status()

    async def _ble_apply(self, mode_changed: bool, pair: bool, forget: bool) -> None:
        if mode_changed:
            if self.ble_mode == "off":
                await self._stop_ble(power_off=True)
            elif not self.ble:
                self._start_ble()
            else:
                await self.ble.set_active(self._ble_wanted())
        if self.ble and forget:
            removed = await self.ble.forget()
            self.settings.update(ble_hosts=[])
            log.info("forgot Bluetooth hosts: %s", ", ".join(removed) or "none paired")
        if self.ble and pair:
            await self.ble.pair()
        self._ble_changed()

    def _ble_wanted(self) -> bool:
        """auto: Bluetooth only while no host has the USB gamepad, so a host never sees two."""
        if self.ble_mode == "on":
            return True
        state = self._usb_state if self._usb_state is not None else usb.gadget_status()["state"]
        return self.ble_mode == "auto" and state != "configured"

    def _start_ble(self) -> None:
        try:
            from . import ble
        except ImportError as e:
            self.ble_error = f"Bluetooth needs python-dbus-next ({e})"
            log.warning("%s", self.ble_error)
            return
        self.ble_error = None
        self.ble = ble.BlePad(on_change=self._ble_changed, on_host=self._ble_host,
                              known_hosts=set(self.settings["ble_hosts"]))
        self.ble.active = self._ble_wanted()
        self._ble_notifications = 0
        self.ble_task = asyncio.get_running_loop().create_task(self.ble.run())

    async def _stop_ble(self, power_off: bool = False) -> None:
        pad, task = self.ble, self.ble_task
        self.ble = self.ble_task = None
        if not pad:
            return
        pad.restore_power = power_off
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass

    def _ble_host(self, address: str) -> None:
        hosts = list(dict.fromkeys([*self.settings["ble_hosts"], address]))
        self.settings.update(ble_hosts=hosts)

    def _ble_changed(self) -> None:
        self._broadcast({"t": "ble", "ble": self.ble_status()})

    async def _ble_tick(self, usb_state: str | None, battery: dict | None) -> None:
        self._usb_state = usb_state
        if not self.ble:
            return
        n = self.ble.notifications
        self.rates["ble"].count += n - self._ble_notifications
        self._ble_notifications = n
        self.ble.set_battery((battery or {}).get("percent"))
        await self.ble.set_active(self._ble_wanted())

    # ---- loops -----------------------------------------------------------------------------

    async def _stats_loop(self) -> None:
        while True:
            await asyncio.sleep(1)
            self.hid.tick()
            stats, usb_status = system.stats(), usb.gadget_status()
            await self._ble_tick(usb_status["state"], stats["battery"])
            self._broadcast({
                "t": "sys",
                "ts": time.time() * 1000.0,
                "system": stats,
                "usb": usb_status,
                "net": self.net.status() if self.net else None,
                "ble": self.ble_status(),
                "hid": self.hid.stats(),
                "rates": {k: r.sample() for k, r in self.rates.items()},
                "clients": len(self.clients),
            })

    async def _hid_retry_loop(self) -> None:
        while True:
            await asyncio.sleep(0.25)
            self.hid.tick()

    async def run(self) -> None:
        loop = asyncio.get_running_loop()
        stop = asyncio.Event()
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(sig, stop.set)

        if self.root and self.opts.gadget:
            try:
                log.info("%s", await loop.run_in_executor(None, lambda: usb.gadget_up(self.opts.net)))
            except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as e:
                log.warning("USB gadget not up: %s", e)

        handler = make_handler(self.handle_client, self.info, {"/api/screen": self.push_screen, "/api/ble": self.ble_command})
        servers = [await asyncio.start_server(handler, self.opts.host, self.opts.port)]
        log.info("DeckPad %s on http://%s:%d", __version__, self.opts.host, self.opts.port)
        if self.net:
            # The USB address only exists while the cable is in, so bind with IP_FREEBIND.
            servers.append(await asyncio.start_server(handler, sock=_freebind_socket(usbnet.ADDRESS, self.opts.port)))
            log.info("and on http://%s:%d over the USB cable", usbnet.ADDRESS, self.opts.port)

        coros = [self.controller.run(), self.touch.run(), self.steampad.run(), self._stats_loop(), self._hid_retry_loop()]
        if self.net:
            coros.append(self.net.run())
        tasks = [asyncio.create_task(c) for c in coros]
        if self.ble_mode != "off":
            self._start_ble()
        try:
            await stop.wait()
        finally:
            log.info("shutting down")
            for server in servers:
                server.close()
            if self.net:
                self.net.close()
            for t in tasks:
                t.cancel()
            # Leave the host with nothing held down and the motors off.
            self._send_report(gamepad.pack(gamepad.NEUTRAL))
            await self._stop_ble()
            self.controller.send_feature(report.rumble_command(0, 0))
            for ws in tuple(self.clients):
                await ws.close()
            self.hid.close()


def _freebind_socket(address: str, port: int) -> socket.socket:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    if sys.platform.startswith("linux"):
        sock.setsockopt(socket.IPPROTO_IP, getattr(socket, "IP_FREEBIND", 15), 1)
    sock.bind((address, port))
    sock.listen(64)
    sock.setblocking(False)
    return sock
