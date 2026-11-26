"""evdev inputs: the touchscreen and Steam Input's virtual Xbox 360 pad.

Both are read without grabbing, so the Deck keeps working normally.
python-evdev ships with SteamOS; without it these readers stay idle.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Callable

from .gamepad import X360_ABS, X360_KEYS

try:
    import evdev
    from evdev import ecodes
except ImportError:  # e.g. running the tests on a Mac
    evdev = None
    ecodes = None

log = logging.getLogger(__name__)

TOUCHSCREEN_NAME = "FTS3528:00 2808:1015"
STEAM_PAD_PREFIX = "Microsoft X-Box 360 pad"


def _find(match: Callable[[str], bool]):
    if evdev is None:
        return None
    for path in evdev.list_devices():
        try:
            dev = evdev.InputDevice(path)
        except OSError:
            continue
        if match(dev.name):
            return dev
        dev.close()
    return None


class _Reader:
    """Find a device, read it until it disappears, look for it again."""

    def __init__(self, on_change: Callable[[], None]):
        self.on_change = on_change
        self.info: dict | None = None

    def _match(self, name: str) -> bool:
        raise NotImplementedError

    def _describe(self, dev) -> dict:
        return {"path": dev.path, "name": dev.name}

    def _event(self, ev) -> None:
        raise NotImplementedError

    async def run(self) -> None:
        if evdev is None:
            log.info("python-evdev not installed, %s disabled", type(self).__name__)
            return
        while True:
            dev = _find(self._match)
            if dev is None:
                await asyncio.sleep(3)
                continue
            self.info = self._describe(dev)
            log.info("%s on %s", dev.name, dev.path)
            self.on_change()
            try:
                async for ev in dev.async_read_loop():
                    self._event(ev)
            except OSError as e:
                log.warning("%s lost: %s", dev.name, e)
            finally:
                dev.close()
                self.info = None
                self.on_change()
            await asyncio.sleep(1)


class Touchscreen(_Reader):
    """Multitouch (protocol B) contacts. Coordinates are in the panel's native portrait space."""

    def __init__(self, on_contacts: Callable[[list[dict], float], None], on_change: Callable[[], None]):
        super().__init__(on_change)
        self.on_contacts = on_contacts
        self._slots: dict[int, dict] = {}
        self._slot = 0

    def _match(self, name: str) -> bool:
        return name == TOUCHSCREEN_NAME

    def _describe(self, dev) -> dict:
        x = dev.absinfo(ecodes.ABS_MT_POSITION_X)
        y = dev.absinfo(ecodes.ABS_MT_POSITION_Y)
        slots = dev.absinfo(ecodes.ABS_MT_SLOT)
        self._slots, self._slot = {}, slots.value
        return {"path": dev.path, "name": dev.name, "max_x": x.max, "max_y": y.max, "slots": slots.max + 1}

    def _event(self, ev) -> None:
        if ev.type == ecodes.EV_ABS:
            code = ev.code
            if code == ecodes.ABS_MT_SLOT:
                self._slot = ev.value
            elif code == ecodes.ABS_MT_TRACKING_ID:
                if ev.value < 0:
                    self._slots.pop(self._slot, None)
                else:
                    self._slots[self._slot] = {"id": ev.value, "slot": self._slot, "x": 0, "y": 0, "major": 0}
            elif self._slot in self._slots:
                c = self._slots[self._slot]
                if code == ecodes.ABS_MT_POSITION_X:
                    c["x"] = ev.value
                elif code == ecodes.ABS_MT_POSITION_Y:
                    c["y"] = ev.value
                elif code == ecodes.ABS_MT_TOUCH_MAJOR:
                    c["major"] = ev.value
        elif ev.type == ecodes.EV_SYN and ev.code == ecodes.SYN_REPORT:
            self.on_contacts([dict(c) for c in self._slots.values()], time.time() * 1000.0)


class SteamPad(_Reader):
    """The virtual pad Steam Input creates. Its output already includes per-game Steam Input remaps."""

    def __init__(self, on_state: Callable[[frozenset[str], dict[str, int], float], None],
                 on_change: Callable[[], None]):
        super().__init__(on_change)
        self.on_state = on_state
        self.keys: set[str] = set()
        self.axes: dict[str, int] = {}

    def _match(self, name: str) -> bool:
        return name.startswith(STEAM_PAD_PREFIX)

    def _describe(self, dev) -> dict:
        self.keys = {X360_KEYS[c] for c in dev.active_keys() if c in X360_KEYS}
        self.axes = {X360_ABS[c]: info.value for c, info in dev.capabilities(absinfo=True).get(ecodes.EV_ABS, [])
                     if c in X360_ABS}
        return {"path": dev.path, "name": dev.name}

    def _event(self, ev) -> None:
        if ev.type == ecodes.EV_KEY and ev.code in X360_KEYS:
            name = X360_KEYS[ev.code]
            if ev.value:
                self.keys.add(name)
            else:
                self.keys.discard(name)
        elif ev.type == ecodes.EV_ABS and ev.code in X360_ABS:
            self.axes[X360_ABS[ev.code]] = ev.value
        elif ev.type == ecodes.EV_SYN and ev.code == ecodes.SYN_REPORT:
            self.on_state(frozenset(self.keys), dict(self.axes), time.time() * 1000.0)
