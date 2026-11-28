"""The DeckPad daemon: reads every Deck input, drives the USB gamepad, serves the test bed."""

from __future__ import annotations

import asyncio
import dataclasses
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

from . import __version__, gamepad, keyboard, macros, report, screen, settings, system, usb, usbnet
from .controller import Controller
from .inputs import SteamPad, Touchscreen
from .server import make_handler
from .websocket import WebSocket

log = logging.getLogger(__name__)

FRAME_CONTROLLER = 1  # binary frame: u8 kind, f64 deck time (ms since epoch), raw 64-byte report
SOURCES = ("deck", "steam")
# When input goes to the host: "app" only while DeckPad's screen app is open and in front (so using the
# Deck itself, Steam's menus or another game, doesn't also drive the host), "always" whenever it's on.
BRIDGE_WHEN = ("app", "always")
# Held, this button turns the controls to the screen app instead of the host (d-pad and A/B to move and
# tap, the right trackpad as a pointer): the page reads the controller frames itself; the host gets a
# neutral report and nothing more until it's let go.
NAV_BUTTONS = ("L4", "L5", "R4", "R5", "off")
# The back buttons a game pack can take for its actions (pack.json "buttons": price check, travel…). Which
# button does what is yours to choose (button_actions: action → button or "off", kept on the Deck); the
# pack's own choice holds for any action you haven't moved. One button does one thing: the hold button
# first, then the actions you placed, then the pack's defaults where their button is still free.
PACK_BUTTONS = ("L4", "L5", "R4", "R5")
MAX_RUMBLE_MS = 3000
# Macros only go to the host while one of these is the Mac's front app, when the companion
# reports it, so a tap can't type "/exit⏎" into a terminal. No report (no companion): allowed.
GAME_APPS = ("Moonlight",)
HOST_INFO_TTL = 15.0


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


def check_button_actions(actions: object, nav_button: str) -> dict[str, str]:
    """{action: button | "off"}, each button at most once and never the hold button. Raises ValueError."""
    if not isinstance(actions, dict) or len(actions) > 16:
        raise ValueError("button_actions must be an object of action → button")
    out: dict[str, str] = {}
    used: dict[str, str] = {}
    for action, b in actions.items():
        if not isinstance(action, str) or not 0 < len(action) <= 32 or b not in (*PACK_BUTTONS, "off"):
            raise ValueError(f"button_actions: {action!r} → {b!r} isn't one of {PACK_BUTTONS} or off")
        if b != "off":
            if b == nav_button:
                raise ValueError(f"{b} is the hold-to-control button")
            if b in used:
                raise ValueError(f"{b} can't do both {used[b]} and {action}")
            used[b] = action
        out[action] = b
    return out


class Daemon:
    def __init__(self, opts: Options):
        self.opts = opts
        self.bridge_enabled = opts.bridge
        self.source = opts.source
        self.imu = opts.imu
        self.clients: set[WebSocket] = set()
        self.app_clients: dict[WebSocket, bool] = {}  # the screen app's page(s): in front or not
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
        self._lent_held: frozenset[str] = frozenset()
        self.started = time.time()
        self.keys = keyboard.KeyboardWriter()
        self.host_info: dict = {}  # from the companion: {"front_app": ...}, with "at" (monotonic)
        try:
            self.macros = macros.validate(self.settings["macros"]) if self.settings["macros"] else macros.defaults()
        except ValueError as e:
            log.warning("ignoring the saved macros: %s", e)
            self.macros = macros.defaults()
        self.macro_profile = self.settings["macro_profile"] or self.macros[0]["id"]
        self.bridge_when = self.settings["bridge_when"] if self.settings["bridge_when"] in BRIDGE_WHEN else "app"
        self.nav_button = self.settings["nav_button"] if self.settings["nav_button"] in NAV_BUTTONS else "L5"
        try:
            self.button_actions = check_button_actions(self.settings["button_actions"] or {}, self.nav_button)
        except ValueError as e:
            log.warning("ignoring the saved button actions: %s", e)
            self.button_actions = {}
        self._nav = False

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
        lent = self.lent_buttons() if self.clients else None
        forwarding = self.forwarding()
        if not lent and not (forwarding and self.source == "deck"):
            return
        state = report.parse(raw)
        nav = self.nav_button != "off" and self.nav_button in state.buttons and any(self.app_clients.values())
        if nav != self._nav:
            self._nav = nav
            if nav and forwarding:
                self._send_report(gamepad.pack(gamepad.NEUTRAL))  # the character stops while you use the screen
            self._broadcast({"t": "nav", "on": nav})
        if nav:
            return
        pad = gamepad.from_deck(state)
        if lent:
            # Buttons lent to the companion page: tell it about presses, keep them from the host.
            held = state.buttons & lent.keys()
            for button in held - self._lent_held:
                self._broadcast({"t": "action", "action": lent[button], "button": button})
            self._lent_held = held
            pad = dataclasses.replace(pad, buttons=pad.buttons - lent.keys())
        if forwarding and self.source == "deck":
            self._submit(pad)

    def lent_buttons(self) -> dict[str, str]:
        """Which back button does which of the pack's actions now ({button: action}); see PACK_BUTTONS."""
        defaults = self.screen["companion"].get("buttons") or {}
        mine = getattr(self, "button_actions", {}) or {}
        taken = {self.nav_button} if self.nav_button != "off" else set()
        out: dict[str, str] = {}
        actions = list(dict.fromkeys(defaults.values()))
        for action in actions:  # placed by you
            b = mine.get(action)
            if b in PACK_BUTTONS and b not in taken:
                out[b] = action
                taken.add(b)
        for b, action in defaults.items():  # the pack's choice, for the rest
            if action not in mine and b in PACK_BUTTONS and b not in taken:
                out[b] = action
                taken.add(b)
        return out

    def _on_touch(self, contacts: list[dict], ts: float) -> None:
        self.rates["touch"].tick()
        self._broadcast({"t": "touch", "ts": ts, "contacts": contacts}, droppable=True)

    def _on_steampad(self, keys: frozenset[str], axes: dict[str, int], ts: float) -> None:
        self.rates["steampad"].tick()
        self._broadcast({"t": "steampad", "ts": ts, "keys": sorted(keys), "axes": axes}, droppable=True)
        if self.forwarding() and self.source == "steam" and not self._nav:
            self._submit(gamepad.from_x360(keys, axes))

    def forwarding(self) -> bool:
        """Whether input goes to the host now: "Send to host" is on, and (unless it's set to always) the
        screen app is open and in front."""
        return self.bridge_enabled and (self.bridge_when == "always" or any(self.app_clients.values()))

    def _app_state(self, ws: WebSocket, active: bool | None) -> None:
        """The screen app's page says whether it's in front (None: it closed)."""
        before = self.forwarding()
        if active is None:
            self.app_clients.pop(ws, None)
        else:
            self.app_clients[ws] = active
        after = self.forwarding()
        if before and not after:
            self._send_report(gamepad.pack(gamepad.NEUTRAL))  # nothing stays held on the host
        if before != after:
            log.info("input to the host %s (the screen app is %s)", "resumed" if after else "paused",
                     "in front" if any(self.app_clients.values()) else "closed or behind")
            self._broadcast({"t": "state", "state": self._state()})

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
        return {"bridge": self.bridge_enabled, "source": self.source, "imu": self.imu,
                "bridge_when": self.bridge_when, "app_active": any(self.app_clients.values()), "forwarding": self.forwarding(),
                "nav_button": self.nav_button, "button_actions": getattr(self, "button_actions", {}),
                "pack_buttons": self.screen["companion"].get("buttons") or {}, "lent": self.lent_buttons()}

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
            "keys": self.keys_status(),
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
            if ws in self.app_clients:
                self._app_state(ws, None)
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
        elif kind == "app":
            self._app_state(ws, bool(cmd.get("active")))
        elif kind == "rumble":
            self._rumble(int(cmd.get("left", 0)), int(cmd.get("right", 0)), int(cmd.get("ms", 200)))
        elif kind == "ble":
            self.ble_command(cmd)
        elif kind == "keys":
            self.keys_command(cmd, reply=ws)
        elif kind == "usb":
            if not self.root:
                raise ValueError("the daemon isn't running as root, so it can't switch the USB port")
            asyncio.get_running_loop().create_task(self._set_gadget(bool(cmd["on"])))
        else:
            raise ValueError(f"unknown command {kind!r}")

    def set_command(self, cmd: dict) -> dict:
        """POST /api/set: the same settings as the page's {"t": "set"} (bridge, bridge_when, source, imu)."""
        if not isinstance(cmd, dict):
            raise ValueError("expected a JSON object")
        self._set(cmd)
        return self._state()

    def _set(self, cmd: dict) -> None:
        if "bridge_when" in cmd:
            if cmd["bridge_when"] not in BRIDGE_WHEN:
                raise ValueError(f"bridge_when must be one of {BRIDGE_WHEN}")
            before = self.forwarding()
            self.bridge_when = cmd["bridge_when"]
            self.settings.update(bridge_when=self.bridge_when)
            if before and not self.forwarding():
                self._send_report(gamepad.pack(gamepad.NEUTRAL))
        if "nav_button" in cmd or "button_actions" in cmd:
            # Checked together: one button, one thing (the hold button and the pack's actions).
            nav = cmd.get("nav_button", self.nav_button)
            if nav not in NAV_BUTTONS:
                raise ValueError(f"nav_button must be one of {NAV_BUTTONS}")
            actions = check_button_actions(cmd["button_actions"] if "button_actions" in cmd else self.button_actions, nav)
            self.nav_button, self.button_actions = nav, actions
            self.settings.update(nav_button=nav, button_actions=actions)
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
        """Update what the Deck's screen shows (see deckpad.screen). Raises ValueError.

        ``host`` ({"front_app": ...}) is what the companion knows about the Mac; it isn't shown,
        it guards the macro buttons.
        """
        if not isinstance(cmd, dict):
            raise ValueError("expected a JSON object")
        if isinstance(cmd.get("host"), dict):
            front = cmd["host"].get("front_app")
            self.host_info = {"front_app": str(front)[:100] if front else None, "at": time.monotonic()}
            self._keys_changed()
        cmd = {k: v for k, v in cmd.items() if k not in ("t", "host")}
        if not cmd:
            return self.screen
        before = self.screen["companion"].get("buttons")
        self.screen = screen.apply(self.screen, cmd)
        self._broadcast({"t": "screen", "screen": self.screen})
        if self.screen["companion"].get("buttons") != before:  # a pack with other actions: Settings shows them
            self._broadcast({"t": "state", "state": self._state()})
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
            self.keys.path = usb.keyboard_device()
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

    # ---- keyboard macros --------------------------------------------------------------------

    def _front_app(self) -> str | None:
        if self.host_info and time.monotonic() - self.host_info["at"] < HOST_INFO_TTL:
            return self.host_info["front_app"]
        return None

    def keys_status(self) -> dict:
        return {**self.keys.status(), "profiles": self.macros, "profile": self.macro_profile,
                "front_app": self._front_app(), "game_apps": list(GAME_APPS)}

    def _keys_changed(self) -> None:
        self._broadcast({"t": "keys", "keys": self.keys_status()})

    def keys_command(self, cmd: dict, reply: WebSocket | None = None) -> dict:
        """Type a macro: {"profile": id, "macro": id} or {"keys": "<macro text>"}; {"force": true}
        skips the front-app check; {"select": profile id} switches profiles. Raises ValueError."""
        if "select" in cmd:
            if cmd["select"] not in {p["id"] for p in self.macros}:
                raise ValueError(f"no profile {cmd['select']!r}")
            self.macro_profile = cmd["select"]
            self.settings.update(macro_profile=self.macro_profile)
            self._keys_changed()
            return self.keys_status()
        if "keys" in cmd:
            name, source = "keys", cmd["keys"]
        else:
            m = macros.find(self.macros, str(cmd.get("profile", self.macro_profile)), str(cmd.get("macro")))
            name, source = f"{cmd.get('profile', self.macro_profile)}/{m['id']}", m["keys"]
        steps = keyboard.compile_macro(source)
        front = self._front_app()
        if front and front not in GAME_APPS and not cmd.get("force"):
            raise ValueError(f"{front} is in front on the Mac, not Moonlight: not typing")
        self.keys.path = usb.keyboard_device()

        def done(name: str, error: str | None) -> None:
            msg = {"t": "keys_done", "name": name, "error": error}
            if reply is not None:
                reply.send(json.dumps(msg))
            self._keys_changed()

        self.keys.submit(name, steps, done)
        log.info("typing macro %s", name)
        self._keys_changed()
        return {"queued": name}

    def macros_command(self, cmd: dict) -> dict:
        """POST /api/macros: {"profiles": [...]} replaces the buttons, {"reset": true} restores them."""
        if not isinstance(cmd, dict):
            raise ValueError("expected a JSON object")
        if cmd.get("reset"):
            self.macros = macros.defaults()
            self.settings.update(macros=None)
        else:
            self.macros = macros.validate(cmd.get("profiles"))
            self.settings.update(macros=cmd["profiles"])
        if self.macro_profile not in {p["id"] for p in self.macros}:
            self.macro_profile = self.macros[0]["id"]
        self._keys_changed()
        return self.keys_status()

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

        self.keys.path = usb.keyboard_device()
        posts = {"/api/screen": self.push_screen, "/api/ble": self.ble_command,
                 "/api/keys": self.keys_command, "/api/macros": self.macros_command, "/api/set": self.set_command}
        handler = make_handler(self.handle_client, self.info, posts)
        servers = [await asyncio.start_server(handler, self.opts.host, self.opts.port)]
        log.info("DeckPad %s on http://%s:%d", __version__, self.opts.host, self.opts.port)
        if self.net:
            # The USB address only exists while the cable is in, so bind with IP_FREEBIND.
            servers.append(await asyncio.start_server(handler, sock=_freebind_socket(usbnet.ADDRESS, self.opts.port)))
            log.info("and on http://%s:%d over the USB cable", usbnet.ADDRESS, self.opts.port)

        coros = [self.controller.run(), self.touch.run(), self.steampad.run(), self._stats_loop(), self._hid_retry_loop(),
                 self.keys.run()]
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
