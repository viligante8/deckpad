"""Reading the Steam Deck's built-in controller through hidraw."""

from __future__ import annotations

import asyncio
import fcntl
import logging
import os
import time
from collections.abc import Callable
from pathlib import Path

from .report import REPORT_LEN

log = logging.getLogger(__name__)

VALVE_VID = 0x28DE
DECK_PID = 0x1205
_VENDOR_USAGE_PAGE = b"\x06\xff\xff"  # report descriptor starts with Usage Page (0xFFFF)


def _hidiocsfeature(length: int) -> int:
    return (3 << 30) | (length << 16) | (ord("H") << 8) | 0x06


def find_hidraw() -> str | None:
    """The /dev/hidrawN node of the controller's vendor interface (the one with everything)."""
    hid_id = f"HID_ID=0003:{VALVE_VID:08X}:{DECK_PID:08X}"
    for entry in sorted(Path("/sys/class/hidraw").glob("hidraw*")):
        try:
            if hid_id not in (entry / "device/uevent").read_text():
                continue
            if (entry / "device/report_descriptor").read_bytes()[:3] == _VENDOR_USAGE_PAGE:
                return f"/dev/{entry.name}"
        except OSError:
            continue
    return None


class Controller:
    """Streams raw reports to `on_report(raw, ts_ms)` and reconnects if the device goes away."""

    def __init__(self, on_report: Callable[[bytes, float], None], on_change: Callable[[], None]):
        self.on_report = on_report
        self.on_change = on_change
        self.path: str | None = None
        self._fd: int | None = None

    @property
    def info(self) -> dict | None:
        return {"path": self.path} if self.path else None

    async def run(self) -> None:
        loop = asyncio.get_running_loop()
        while True:
            path = find_hidraw()
            if path is None:
                await asyncio.sleep(3)
                continue
            try:
                fd = os.open(path, os.O_RDWR | os.O_NONBLOCK)
            except OSError as e:
                log.warning("cannot open %s: %s", path, e)
                await asyncio.sleep(3)
                continue
            log.info("controller on %s", path)
            self._fd, self.path = fd, path
            self.on_change()
            lost: asyncio.Future = loop.create_future()
            loop.add_reader(fd, self._readable, lost)
            try:
                err = await lost
                log.warning("controller lost: %s", err)
            finally:
                loop.remove_reader(fd)
                os.close(fd)
                self._fd = self.path = None
                self.on_change()
            await asyncio.sleep(1)

    def _readable(self, lost: asyncio.Future) -> None:
        while True:
            try:
                data = os.read(self._fd, REPORT_LEN)
            except BlockingIOError:
                return
            except OSError as e:
                if not lost.done():
                    lost.set_result(e)
                return
            if not data:
                if not lost.done():
                    lost.set_result("end of file")
                return
            try:
                self.on_report(data, time.time() * 1000.0)
            except Exception:
                log.exception("report handler failed")

    def send_feature(self, payload: bytes) -> bool:
        """Send a 64-byte feature report (see report.imu_command / rumble_command)."""
        if self._fd is None:
            return False
        buf = b"\x00" + payload  # report ID 0
        try:
            fcntl.ioctl(self._fd, _hidiocsfeature(len(buf)), buf)
            return True
        except OSError as e:
            log.warning("feature report failed: %s", e)
            return False
