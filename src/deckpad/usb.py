"""USB device mode: the configfs HID gadget and the writer that feeds it.

The Deck's USB-C port is a dwc3 dual-role controller. With the BIOS option
"USB Dual Role Device" set to DRD, debugfs can flip it between host and device
mode at runtime. In device mode a configfs gadget makes the Mac enumerate the Deck
as a real USB HID gamepad.

Everything here needs root.
"""

from __future__ import annotations

import asyncio
import errno
import logging
import os
import subprocess
import time
from pathlib import Path

from . import gamepad

log = logging.getLogger(__name__)

UDC = os.environ.get("DECKPAD_UDC", "dwc3.1.auto")
GADGET = Path("/sys/kernel/config/usb_gadget/deckpad")
CONFIGFS = Path("/sys/kernel/config")
DEBUGFS = Path("/sys/kernel/debug")
HID_DEVICE = "/dev/hidg0"


def _mode_file() -> Path:
    return DEBUGFS / "usb" / UDC / "mode"


def _ensure_mounted(path: Path, fstype: str) -> None:
    if not os.path.ismount(path):
        subprocess.run(["mount", "-t", fstype, "none", str(path)], check=True)


def port_mode() -> str | None:
    """'host' or 'device' (None if unknown, e.g. not root or debugfs not mounted)."""
    try:
        return _mode_file().read_text().strip()
    except OSError:
        return None


def set_port_mode(mode: str) -> None:
    _ensure_mounted(DEBUGFS, "debugfs")
    f = _mode_file()
    if not f.exists():
        raise RuntimeError(f"{f} not found: is the BIOS 'USB Dual Role Device' option set to DRD?")
    f.write_text(mode)


def _write(path: Path, value: str | bytes) -> None:
    if isinstance(value, bytes):
        path.write_bytes(value)
    else:
        path.write_text(value + "\n")


def _remove_gadget() -> None:
    g = GADGET
    if not g.exists():
        return
    try:
        _write(g / "UDC", "")
    except OSError:
        pass
    for link in (g / "configs/c.1").glob("hid.*"):
        link.unlink()
    for d in ("configs/c.1/strings/0x409", "configs/c.1", "functions/hid.usb0", "strings/0x409", ""):
        try:
            (g / d).rmdir()
        except FileNotFoundError:
            pass


def gadget_is_current() -> bool:
    """True if the existing gadget uses this version's report descriptor."""
    try:
        return (GADGET / "functions/hid.usb0/report_desc").read_bytes() == gamepad.DESCRIPTOR
    except OSError:
        return False


def gadget_up() -> str:
    """Switch the port to device mode and create (or refresh) the DeckPad HID gadget."""
    set_port_mode("device")
    time.sleep(1)
    subprocess.run(["modprobe", "libcomposite"], check=True)
    _ensure_mounted(CONFIGFS, "configfs")

    if GADGET.exists():
        if gadget_is_current():
            if not (GADGET / "UDC").read_text().strip():
                _write(GADGET / "UDC", UDC)
            return "gadget already up"
        log.info("gadget descriptor is outdated, recreating it")
        _remove_gadget()

    g = GADGET
    g.mkdir()
    _write(g / "idVendor", f"0x{gamepad.VENDOR_ID:04x}")
    _write(g / "idProduct", f"0x{gamepad.PRODUCT_ID:04x}")
    _write(g / "bcdDevice", f"0x{gamepad.VERSION:04x}")
    _write(g / "bcdUSB", "0x0200")
    (g / "strings/0x409").mkdir(parents=True)
    _write(g / "strings/0x409/serialnumber", "DeckPad0001")
    _write(g / "strings/0x409/manufacturer", "Steam Deck (DIY)")
    _write(g / "strings/0x409/product", gamepad.NAME)
    (g / "configs/c.1/strings/0x409").mkdir(parents=True)
    _write(g / "configs/c.1/strings/0x409/configuration", "gamepad")
    _write(g / "configs/c.1/MaxPower", "250")
    fn = g / "functions/hid.usb0"
    fn.mkdir(parents=True)
    _write(fn / "protocol", "0")
    _write(fn / "subclass", "0")
    _write(fn / "report_length", str(gamepad.REPORT_LENGTH))
    _write(fn / "report_desc", gamepad.DESCRIPTOR)
    (g / "configs/c.1/hid.usb0").symlink_to(fn)
    _write(g / "UDC", UDC)
    return "gadget up"


def gadget_down() -> str:
    """Remove the gadget and give the port back to normal USB host mode (docks, drives, chargers)."""
    if os.path.ismount(CONFIGFS):
        _remove_gadget()
    set_port_mode("host")
    return "host mode"


def gadget_status() -> dict:
    udc = Path("/sys/class/udc") / UDC

    def read(p: Path) -> str | None:
        try:
            return p.read_text().strip()
        except OSError:
            return None

    return {
        "udc": UDC,
        "port_mode": port_mode(),
        "state": read(udc / "state"),          # 'configured' once the Mac has enumerated us
        "speed": read(udc / "current_speed"),
        "gadget": GADGET.exists(),
        "descriptor_current": gadget_is_current(),
        "hid_device": os.path.exists(HID_DEVICE),
    }


class HidWriter:
    """Writes gamepad reports to /dev/hidg0 without ever blocking the event loop.

    Only the newest report matters. If the host hasn't collected the previous one
    yet, the newest is kept and sent as soon as the device is writable, so a
    button release is never lost.
    """

    def __init__(self, path: str = HID_DEVICE):
        self.path = path
        self.fd: int | None = None
        self.latest: bytes | None = None
        self.sent: bytes | None = None
        self.waiting = False
        self.writes = 0
        self.errors = 0
        self.last_error: str | None = None
        self._next_open = 0.0

    def submit(self, report: bytes) -> None:
        self.latest = report
        if report != self.sent and not self.waiting:
            self._flush()

    def tick(self) -> None:
        """Call periodically: retries opening the device and resends anything pending."""
        if self.latest is not None and self.latest != self.sent and not self.waiting:
            self._flush()

    def _open(self) -> bool:
        if self.fd is not None:
            return True
        now = time.monotonic()
        if now < self._next_open:
            return False
        self._next_open = now + 1.0
        try:
            self.fd = os.open(self.path, os.O_WRONLY | os.O_NONBLOCK)
            log.info("opened %s", self.path)
            return True
        except OSError as e:
            self.last_error = f"open: {e.strerror}"
            return False

    def _flush(self) -> None:
        if self.latest is None or not self._open():
            return
        try:
            os.write(self.fd, self.latest)
            self.sent = self.latest
            self.writes += 1
        except BlockingIOError:
            self.waiting = True
            asyncio.get_running_loop().add_writer(self.fd, self._writable)
        except OSError as e:
            self.errors += 1
            self.last_error = e.strerror
            if e.errno not in (errno.ESHUTDOWN, errno.EAGAIN):
                log.warning("write %s: %s", self.path, e)
            self.close()

    def _writable(self) -> None:
        asyncio.get_running_loop().remove_writer(self.fd)
        self.waiting = False
        if self.latest != self.sent:
            self._flush()

    def close(self) -> None:
        if self.fd is None:
            return
        if self.waiting:
            asyncio.get_running_loop().remove_writer(self.fd)
            self.waiting = False
        os.close(self.fd)
        self.fd = None
        self.sent = None

    def stats(self) -> dict:
        return {"open": self.fd is not None, "writes": self.writes, "errors": self.errors,
                "last_error": self.last_error}
