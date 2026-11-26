"""HID over GATT (HOGP): what DeckPad looks like as a Bluetooth LE gamepad.

This module is plain data with no Bluetooth stack: the GATT services, the values the host
reads, the advertisement, and the pacing of input notifications. `deckpad.ble` exports it
through BlueZ.

The host sees the same gamepad as over USB: the same report descriptor and the same 16-byte
reports (see deckpad.gamepad), so SDL numbers the buttons and axes the same way. The one
difference is a report ID (1) in the report map. macOS's HOGP host (BTLEServer) passes each
notification to HID with the Report Reference's ID in front; with ID 0 and no IDs in the
descriptor, macOS received every report and dropped them all (only the first value, read
directly, ever showed). The notification itself is still the 16 bytes, without the ID.

Services:

- HID (0x1812): Report Map (the descriptor), one input Report with its Report Reference,
  HID Information and HID Control Point. These need an encrypted link, so the host pairs
  the first time it reads them.
- Battery (0x180F): the Deck's battery level, which macOS shows in its Bluetooth menu.

There's no Device Information service here: BlueZ always publishes its own (0x180A) with the
PnP ID from its DeviceID setting, and a host reads that one. macOS takes the gamepad's vendor
and product IDs from it, so `deckpad install` sets DeviceID to DeckPad's USB IDs
(see deckpad.install); with BlueZ's default, macOS sees 1d6b:0246 ("steamdeck").
"""

from __future__ import annotations

import math
import struct
from dataclasses import dataclass

from . import gamepad


def uuid16(n: int) -> str:
    """The full 128-bit form of a Bluetooth SIG 16-bit UUID, as BlueZ wants it."""
    return f"0000{n:04x}-0000-1000-8000-00805f9b34fb"


# Services
HID_SERVICE = 0x1812
BATTERY_SERVICE = 0x180F
# Characteristics
REPORT_MAP = 0x2A4B
REPORT = 0x2A4D
HID_INFORMATION = 0x2A4A
HID_CONTROL_POINT = 0x2A4C
BATTERY_LEVEL = 0x2A19
# Descriptors
REPORT_REFERENCE = 0x2908

APPEARANCE_GAMEPAD = 0x03C4  # GAP appearance: HID, gamepad

REPORT_TYPE_INPUT = 1
REPORT_ID = 1              # the input report's ID in the BLE report map (see the docstring)
HID_VERSION = 0x0111       # bcdHID 1.11
HID_FLAG_REMOTE_WAKE = 0x01
HID_FLAG_NORMALLY_CONNECTABLE = 0x02

# Keys for values that change at runtime; deckpad.ble serves them.
KEY_INPUT = "input"
KEY_BATTERY = "battery"
KEY_CONTROL = "control"

# How often to advertise. The kernel's default is 1.28 s, and macOS scans only about 10% of
# the time (30 ms in every 300 ms, Bluetooth settings included), so at the default a Mac
# hears DeckPad once every 6-13 s and its Bluetooth settings may not list it at all. Apple's
# accessory guidelines ask for about 20 ms while a device wants to be found. A connected
# host stops the advertising, so this costs nothing while playing.
ADV_INTERVAL_MS = (30.0, 50.0)


def adv_interval_units(ms: float) -> int:
    """Advertising intervals are counted in 0.625 ms units (0x20 = 20 ms is the minimum)."""
    return max(0x20, min(0x4000, round(ms / 0.625)))


# Notifications never go out faster than this. A BLE connection carries data only once per
# connection interval (macOS gives HID devices 11.25-15 ms), so sending faster than about
# that only queues reports in the stack and adds latency. The newest report always wins.
MIN_NOTIFY_INTERVAL = 0.008


@dataclass(frozen=True, slots=True)
class Descriptor:
    uuid: int
    flags: tuple[str, ...]
    value: bytes


@dataclass(frozen=True, slots=True)
class Characteristic:
    uuid: int
    flags: tuple[str, ...]
    value: bytes | None = None  # a constant value; None for runtime values (see `key`)
    key: str | None = None
    descriptors: tuple[Descriptor, ...] = ()


@dataclass(frozen=True, slots=True)
class Service:
    uuid: int
    characteristics: tuple[Characteristic, ...]
    primary: bool = True


def hid_information() -> bytes:
    """bcdHID, country code (none), flags. "Normally connectable": the host may reconnect."""
    return struct.pack("<HBB", HID_VERSION, 0, HID_FLAG_NORMALLY_CONNECTABLE)


def report_reference(report_id: int = REPORT_ID, report_type: int = REPORT_TYPE_INPUT) -> bytes:
    """Which report in the report map a Report characteristic carries: ID and type."""
    return bytes([report_id, report_type])


def report_map() -> bytes:
    return gamepad.descriptor(REPORT_ID)


def battery_level(percent: float | None) -> bytes:
    return bytes([max(0, min(100, round(percent)))]) if percent is not None else bytes([0])


def database() -> tuple[Service, ...]:
    """The GATT services DeckPad presents, in order."""
    # BlueZ's "encrypt-*" flags: the host must encrypt (pair) before reading or subscribing.
    enc_read = ("encrypt-read",)
    return (
        Service(HID_SERVICE, (
            Characteristic(REPORT_MAP, enc_read, report_map()),
            Characteristic(REPORT, ("encrypt-read", "encrypt-notify"), key=KEY_INPUT,
                           descriptors=(Descriptor(REPORT_REFERENCE, enc_read, report_reference()),)),
            Characteristic(HID_INFORMATION, enc_read, hid_information()),
            Characteristic(HID_CONTROL_POINT, ("write-without-response",), key=KEY_CONTROL),
        )),
        Service(BATTERY_SERVICE, (
            Characteristic(BATTERY_LEVEL, ("read", "notify"), key=KEY_BATTERY),
        )),
    )


def advertisement(discoverable: bool) -> dict:
    """LEAdvertisement1 properties (plain values; deckpad.ble wraps them for D-Bus).

    Discoverable only while pairing: a host that is already paired reconnects without it,
    and nobody else sees a gamepad they could pair with.
    """
    return {
        "Type": "peripheral",
        "ServiceUUIDs": [uuid16(HID_SERVICE)],
        "Appearance": APPEARANCE_GAMEPAD,
        "LocalName": gamepad.NAME,
        "Discoverable": discoverable,
    }


class Pacer:
    """Sends the newest value at most once per `interval`, and only when it changed.

    `submit` and `due` return how long to wait before calling `take` (0: now), or None when
    there's nothing new to send. A dropped value is never a problem: only the latest state
    of the gamepad matters, and it is always the one that goes out.
    """

    def __init__(self, interval: float = MIN_NOTIFY_INTERVAL):
        self.interval = interval
        self.pending: bytes | None = None
        self.sent: bytes | None = None
        self.last = -math.inf

    def submit(self, value: bytes, now: float) -> float | None:
        self.pending = value
        return self.due(now)

    def due(self, now: float) -> float | None:
        if self.pending is None or self.pending == self.sent:
            return None
        return max(0.0, self.last + self.interval - now)

    def take(self, now: float) -> bytes:
        assert self.pending is not None
        self.sent, self.last = self.pending, now
        return self.pending

    def failed(self) -> None:
        """The last `take` couldn't be sent: send it again next time."""
        self.sent = None

    def reset(self) -> None:
        """A new subscriber: it needs the current state even if it hasn't changed."""
        self.sent, self.last = None, -math.inf
