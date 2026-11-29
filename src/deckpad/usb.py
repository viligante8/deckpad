"""USB device mode: the configfs gadget and the writer that feeds its HID function.

The Deck's USB-C port is a dwc3 dual-role controller. With the BIOS option
"USB Dual Role Device" set to DRD, debugfs can flip it between host and device
mode at runtime. In device mode a configfs gadget makes the Mac enumerate the Deck
as a composite USB device: a real HID gamepad, optionally a CDC-NCM network adapter
(macOS lists it as the "DeckPad" network port; see deckpad.usbnet), and a HID keyboard
for the macro buttons on the Deck's screen (see deckpad.keyboard).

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

from . import gamepad, keyboard

log = logging.getLogger(__name__)

UDC = os.environ.get("DECKPAD_UDC", "dwc3.1.auto")
GADGET = Path("/sys/kernel/config/usb_gadget/deckpad")
CONFIGFS = Path("/sys/kernel/config")
DEBUGFS = Path("/sys/kernel/debug")
HID_DEVICE = "/dev/hidg0"
KBD_FUNCTION = "hid.kbd"  # linked last, so the gamepad and network keep their interface numbers

# The USB network link. Fixed MACs (locally administered) keep the interface names stable
# on both sides, so the Mac remembers its "DeckPad" network service.
NET_FUNCTION = "ncm.usb0"
NET_IFNAME_PATTERN = "deckpad%d"  # the kernel picks the number: deckpad0
NET_DEV_ADDR = "02:de:c4:00:00:01"   # the Deck's end
NET_HOST_ADDR = "02:de:c4:00:00:02"  # the Mac's end

# Windows binds its inbox NCM driver (UsbNcm) only to a function that says so in a Microsoft OS
# descriptor: compatible ID "WINNCM". macOS and Linux ignore it. Windows asks for the OS descriptor
# once per VID/PID/bcdDevice and remembers the answer (HKLM\SYSTEM\CurrentControlSet\Control\usbflags),
# so a PC that saw DeckPad before this needs that key deleted (docs/DEVELOPMENT.md, gotchas).
OS_DESC_VENDOR_CODE = "0xbc"
OS_DESC_SIGN = "MSFT100"
NET_COMPAT_ID = "WINNCM"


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
    os_link = g / "os_desc/c.1"
    if os_link.is_symlink():
        os_link.unlink()
    for link in (g / "configs/c.1").iterdir():
        if link.is_symlink():
            link.unlink()
    for d in ("configs/c.1/strings/0x409", "configs/c.1", "functions/hid.usb0", f"functions/{NET_FUNCTION}",
              f"functions/{KBD_FUNCTION}", "strings/0x409", ""):
        try:
            (g / d).rmdir()
        except FileNotFoundError:
            pass


def _descriptor_current() -> bool:
    try:
        return ((GADGET / "functions/hid.usb0/report_desc").read_bytes() == gamepad.DESCRIPTOR
                and (GADGET / "functions" / KBD_FUNCTION / "report_desc").read_bytes() == keyboard.DESCRIPTOR
                and (GADGET / "configs/c.1" / KBD_FUNCTION).exists())
    except OSError:
        return False


def _has_net() -> bool:
    return (GADGET / "configs/c.1" / NET_FUNCTION).exists()


def _net_os_desc_dir() -> Path:
    return GADGET / "functions" / NET_FUNCTION / "os_desc/interface.ncm"


def _os_desc_current() -> bool:
    """With the network function: Windows' WINNCM descriptor is in place (or this kernel can't make one)."""
    if not (GADGET / "os_desc").exists() or not _net_os_desc_dir().exists():
        return True  # nothing to compare: a kernel without MS OS descriptors for NCM
    try:
        return ((GADGET / "os_desc/c.1").is_symlink()
                and (GADGET / "os_desc/use").read_text().strip() == "1"
                and (_net_os_desc_dir() / "compatible_id").read_text().strip() == NET_COMPAT_ID)
    except OSError:
        return False


def gadget_is_current(net: bool = True) -> bool:
    """True if the existing gadget has this version's report descriptor and the wanted functions."""
    return _descriptor_current() and _has_net() == net and (not net or _os_desc_current())


def _add_os_desc(g: Path) -> bool:
    """Windows' "WINNCM" Microsoft OS descriptor for the network function (False if the kernel has none)."""
    compat = _net_os_desc_dir()
    if not (g / "os_desc").exists() or not compat.exists():
        log.warning("no Microsoft OS descriptors in this kernel: Windows may not bind the network adapter")
        return False
    _write(g / "os_desc/use", "1")
    _write(g / "os_desc/b_vendor_code", OS_DESC_VENDOR_CODE)
    _write(g / "os_desc/qw_sign", OS_DESC_SIGN)
    _write(compat / "compatible_id", NET_COMPAT_ID)
    (g / "os_desc/c.1").symlink_to(g / "configs/c.1")
    return True


def gadget_up(net: bool = True) -> str:
    """Switch the port to device mode and create (or refresh) the DeckPad gadget.

    With `net`, the gadget also carries the USB network adapter.
    """
    set_port_mode("device")
    time.sleep(1)
    subprocess.run(["modprobe", "libcomposite"], check=True)
    _ensure_mounted(CONFIGFS, "configfs")

    if GADGET.exists():
        if gadget_is_current(net):
            if not (GADGET / "UDC").read_text().strip():
                _write(GADGET / "UDC", UDC)
            return "gadget already up"
        log.info("gadget is outdated, recreating it")
        _remove_gadget()

    g = GADGET
    g.mkdir()
    _write(g / "idVendor", f"0x{gamepad.VENDOR_ID:04x}")
    _write(g / "idProduct", f"0x{gamepad.PRODUCT_ID:04x}")
    _write(g / "bcdDevice", f"0x{gamepad.VERSION:04x}")
    _write(g / "bcdUSB", "0x0200")
    if net:
        # Several functions: say so with an Interface Association Descriptor (Misc / Common / IAD).
        _write(g / "bDeviceClass", "0xEF")
        _write(g / "bDeviceSubClass", "0x02")
        _write(g / "bDeviceProtocol", "0x01")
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
    if net:
        nf = g / "functions" / NET_FUNCTION
        nf.mkdir()
        _write(nf / "dev_addr", NET_DEV_ADDR)
        _write(nf / "host_addr", NET_HOST_ADDR)
        _write(nf / "ifname", NET_IFNAME_PATTERN)
        (g / "configs/c.1" / NET_FUNCTION).symlink_to(nf)
    kf = g / "functions" / KBD_FUNCTION
    kf.mkdir()
    _write(kf / "protocol", "1")   # boot keyboard
    _write(kf / "subclass", "1")
    _write(kf / "report_length", str(keyboard.REPORT_LENGTH))
    _write(kf / "report_desc", keyboard.DESCRIPTOR)
    (g / "configs/c.1" / KBD_FUNCTION).symlink_to(kf)
    if net:
        _add_os_desc(g)
    _write(g / "UDC", UDC)
    return "gadget up" + (" (gamepad + network + keyboard)" if net else " (gamepad + keyboard)")


def keyboard_device() -> str | None:
    """The /dev/hidgN node of the keyboard function (None without one)."""
    try:
        major, minor = (int(x) for x in (GADGET / "functions" / KBD_FUNCTION / "dev").read_text().split(":"))
    except (OSError, ValueError):
        return None
    for node in sorted(Path("/dev").glob("hidg*")):
        try:
            st = node.stat()
        except OSError:
            continue
        if os.major(st.st_rdev) == major and os.minor(st.st_rdev) == minor:
            return str(node)
    return None


def net_ifname() -> str | None:
    """The Deck's network interface for the USB link (None without a network function)."""
    try:
        name = (GADGET / "functions" / NET_FUNCTION / "ifname").read_text().strip()
    except OSError:
        return None
    return name if name and "%" not in name and not name.startswith("(") else None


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
        "gadget": GADGET.exists() and bool(read(GADGET / "UDC")),
        "descriptor_current": _descriptor_current(),
        "network": _has_net(),
        "windows_ncm": _has_net() and _os_desc_current() and (GADGET / "os_desc/c.1").is_symlink(),
        "hid_device": os.path.exists(HID_DEVICE),
        "keyboard": keyboard_device(),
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
        self.host_reading = False  # the last write went through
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
            # Without a host every write fails and the device gets reopened once a second:
            # only the changes are worth a log line (see _flush).
            log.debug("opened %s", self.path)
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
            if not self.host_reading:
                self.host_reading = True
                log.info("the USB host is reading %s", self.path)
        except BlockingIOError:
            self.waiting = True
            asyncio.get_running_loop().add_writer(self.fd, self._writable)
        except OSError as e:
            self.errors += 1
            self.last_error = e.strerror
            if e.errno not in (errno.ESHUTDOWN, errno.EAGAIN):
                log.warning("write %s: %s", self.path, e)
            elif self.host_reading:
                log.info("the USB host stopped reading (%s)", e.strerror)
            self.host_reading = False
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
