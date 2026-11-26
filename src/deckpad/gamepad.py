"""The gamepad the host sees: HID report descriptor, report packing and input mapping.

This is transport-neutral: the USB gadget and the Bluetooth LE gamepad (HID over GATT,
see deckpad.hogp) send the same reports with the same descriptor.

Report (16 bytes, no report ID, little-endian):

    bytes 0-3   32 buttons, bit i = BUTTON_ORDER[i] (HID buttons 1..32)
    bytes 4-15  six int16 axes, in HID usage order X, Y, Z, Rx, Ry, Rz:
                LX, LY, LT, RX, RY, RT

Sticks are -32768..32767 with Y positive *down* (HID convention). Triggers are 0..32767.
The first 17 buttons follow the W3C "standard gamepad" order.
"""

from __future__ import annotations

import struct
from collections.abc import Collection, Mapping
from dataclasses import dataclass

from .report import DeckState

NAME = "DeckPad"
VENDOR_ID = 0x1209   # pid.codes open-source vendor ID
PRODUCT_ID = 0x0001  # pid.codes test PID: fine for development, request a real one before release
VERSION = 0x0200     # bcdDevice; bump when the descriptor changes so hosts don't reuse stale info

BUTTON_ORDER: tuple[str, ...] = (
    "A", "B", "X", "Y", "L1", "R1", "L2", "R2",
    "VIEW", "MENU", "L3", "R3",
    "DPAD_UP", "DPAD_DOWN", "DPAD_LEFT", "DPAD_RIGHT",
    "STEAM", "QAM", "L4", "R4", "L5", "R5",
    "LPAD_CLICK", "RPAD_CLICK", "LPAD_TOUCH", "RPAD_TOUCH",
    "LSTICK_TOUCH", "RSTICK_TOUCH",
)
AXES: tuple[str, ...] = ("LX", "LY", "LT", "RX", "RY", "RT")

_BIT = {name: 1 << i for i, name in enumerate(BUTTON_ORDER)}
_REPORT = struct.Struct("<I6h")
REPORT_LENGTH = _REPORT.size  # 16

_COLLECTION_START = bytes([
    0x05, 0x01,        # Usage Page (Generic Desktop)
    0x09, 0x05,        # Usage (Game Pad)
    0xA1, 0x01,        # Collection (Application)
])
_COLLECTION_BODY = bytes([
    0x05, 0x09,        #   Usage Page (Button)
    0x19, 0x01,        #   Usage Minimum (1)
    0x29, 0x20,        #   Usage Maximum (32)
    0x15, 0x00,        #   Logical Minimum (0)
    0x25, 0x01,        #   Logical Maximum (1)
    0x75, 0x01,        #   Report Size (1)
    0x95, 0x20,        #   Report Count (32)
    0x81, 0x02,        #   Input (Data, Variable, Absolute)
    0x05, 0x01,        #   Usage Page (Generic Desktop)
    0x75, 0x10,        #   Report Size (16)
    0x16, 0x00, 0x80,  #   Logical Minimum (-32768)
    0x26, 0xFF, 0x7F,  #   Logical Maximum (32767)
    0x95, 0x02,        #   Report Count (2)
    0x09, 0x30,        #   Usage (X)       left stick X
    0x09, 0x31,        #   Usage (Y)       left stick Y
    0x81, 0x02,        #   Input
    0x15, 0x00,        #   Logical Minimum (0)
    0x95, 0x01,        #   Report Count (1)
    0x09, 0x32,        #   Usage (Z)       left trigger
    0x81, 0x02,        #   Input
    0x16, 0x00, 0x80,  #   Logical Minimum (-32768)
    0x95, 0x02,        #   Report Count (2)
    0x09, 0x33,        #   Usage (Rx)      right stick X
    0x09, 0x34,        #   Usage (Ry)      right stick Y
    0x81, 0x02,        #   Input
    0x15, 0x00,        #   Logical Minimum (0)
    0x95, 0x01,        #   Report Count (1)
    0x09, 0x35,        #   Usage (Rz)      right trigger
    0x81, 0x02,        #   Input
    0xC0,              # End Collection
])


def descriptor(report_id: int | None = None) -> bytes:
    """The report descriptor; with `report_id`, the one report carries that ID.

    USB uses it without an ID. Bluetooth LE needs one: macOS's HID over GATT host hands each
    notification to HID prefixed with the report ID from the Report Reference, so with ID 0
    and no IDs in the descriptor every report is dropped (see deckpad.hogp).
    """
    rid = bytes([0x85, report_id]) if report_id is not None else b""  # Report ID
    return _COLLECTION_START + rid + _COLLECTION_BODY


DESCRIPTOR = descriptor()


@dataclass(frozen=True, slots=True)
class PadState:
    buttons: frozenset[str] = frozenset()
    lx: int = 0
    ly: int = 0
    lt: int = 0
    rx: int = 0
    ry: int = 0
    rt: int = 0


NEUTRAL = PadState()


def _axis(v: int) -> int:
    return max(-32768, min(32767, int(v)))


def _trigger(v: int) -> int:
    return max(0, min(32767, int(v)))


def pack(p: PadState) -> bytes:
    mask = 0
    for name in p.buttons:
        mask |= _BIT.get(name, 0)
    return _REPORT.pack(mask, _axis(p.lx), _axis(p.ly), _trigger(p.lt),
                        _axis(p.rx), _axis(p.ry), _trigger(p.rt))


def unpack(report: bytes) -> PadState:
    mask, lx, ly, lt, rx, ry, rt = _REPORT.unpack_from(report)
    buttons = frozenset(name for name, bit in _BIT.items() if mask & bit)
    return PadState(buttons, lx, ly, lt, rx, ry, rt)


def from_deck(s: DeckState) -> PadState:
    """Map the raw controller straight through (no Steam Input remapping)."""
    return PadState(
        buttons=s.buttons,
        lx=s.left_stick[0], ly=-s.left_stick[1],
        rx=s.right_stick[0], ry=-s.right_stick[1],
        lt=s.left_trigger, rt=s.right_trigger,
    )


# Linux input codes used by Steam's virtual "Microsoft X-Box 360 pad" (uinput, xpad layout).
X360_KEYS: Mapping[int, str] = {
    0x130: "A", 0x131: "B", 0x133: "X", 0x134: "Y",
    0x136: "LB", 0x137: "RB", 0x13A: "BACK", 0x13B: "START", 0x13C: "GUIDE",
    0x13D: "LS", 0x13E: "RS",
}
X360_ABS: Mapping[int, str] = {
    0x00: "LX", 0x01: "LY", 0x02: "LT", 0x03: "RX", 0x04: "RY", 0x05: "RT",
    0x10: "HATX", 0x11: "HATY",
}
_X360_TO_PAD = {"A": "A", "B": "B", "X": "X", "Y": "Y", "LB": "L1", "RB": "R1",
                "BACK": "VIEW", "START": "MENU", "GUIDE": "STEAM", "LS": "L3", "RS": "R3"}


def from_x360(keys: Collection[str], axes: Mapping[str, int]) -> PadState:
    """Map Steam Input's virtual X360 pad (so per-game Steam Input remaps carry over).

    `keys` are names from X360_KEYS; `axes` maps X360_ABS names to raw values
    (sticks -32767..32767 with Y down, triggers 0..255, hats -1..1).
    """
    buttons = {_X360_TO_PAD[k] for k in keys if k in _X360_TO_PAD}
    hx, hy = axes.get("HATX", 0), axes.get("HATY", 0)
    if hx < 0: buttons.add("DPAD_LEFT")
    if hx > 0: buttons.add("DPAD_RIGHT")
    if hy < 0: buttons.add("DPAD_UP")
    if hy > 0: buttons.add("DPAD_DOWN")
    lt = axes.get("LT", 0) * 32767 // 255
    rt = axes.get("RT", 0) * 32767 // 255
    if lt >= 32767: buttons.add("L2")
    if rt >= 32767: buttons.add("R2")
    return PadState(
        buttons=frozenset(buttons),
        lx=axes.get("LX", 0), ly=axes.get("LY", 0),
        rx=axes.get("RX", 0), ry=axes.get("RY", 0),
        lt=lt, rt=rt,
    )


# ---- SDL ----------------------------------------------------------------------------------
#
# SDL (and so Moonlight, Steam and most SDL games) only treats a device as a gamepad if it
# has a mapping for it; otherwise it's a bare joystick that Moonlight ignores. SDL numbers
# HID buttons and axes in usage order, so button i is BUTTON_ORDER[i] and the axes are
# a0..a5 = X, Y, Z, Rx, Ry, Rz (checked against Moonlight's SDL on macOS).

_SDL_BUTTONS: Mapping[str, str] = {
    "A": "a", "B": "b", "X": "x", "Y": "y",
    "L1": "leftshoulder", "R1": "rightshoulder", "VIEW": "back", "MENU": "start",
    "L3": "leftstick", "R3": "rightstick",
    "DPAD_UP": "dpup", "DPAD_DOWN": "dpdown", "DPAD_LEFT": "dpleft", "DPAD_RIGHT": "dpright",
    "STEAM": "guide", "QAM": "misc1",
    # SDL's paddles, as its own Steam Deck driver assigns them: 1/3 right upper/lower, 2/4 left.
    "R4": "paddle1", "L4": "paddle2", "R5": "paddle3", "L5": "paddle4",
}
_SDL_AXES = ("leftx", "lefty", "lefttrigger", "rightx", "righty", "righttrigger")


def sdl_guid() -> str:
    """SDL's joystick GUID for DeckPad, with the name CRC and version zeroed.

    SDL falls back to that form when no mapping matches the exact GUID, so the mapping
    keeps working when VERSION (bcdDevice) or the name changes. It covers Bluetooth LE too:
    SDL's macOS backend puts the USB bus (0x0003) in every GUID (checked with Moonlight's
    SDL), and over Bluetooth macOS takes the vendor and product IDs from BlueZ's PnP ID,
    which `deckpad install` sets to DeckPad's.
    """
    return struct.pack("<HHHHHHHH", 0x0003, 0, VENDOR_ID, 0, PRODUCT_ID, 0, 0, 0).hex()


def sdl_mapping() -> str:
    """The SDL game controller mapping line for DeckPad on macOS (gamecontrollerdb.txt format).

    Only macOS is verified. On Linux SDL reads buttons through evdev, which numbers them
    differently, so this line would be wrong there.
    """
    fields = [sdl_guid(), NAME]
    fields += [f"{_SDL_BUTTONS[name]}:b{i}" for i, name in enumerate(BUTTON_ORDER) if name in _SDL_BUTTONS]
    fields += [f"{name}:a{i}" for i, name in enumerate(_SDL_AXES)]
    fields.append("platform:Mac OS X")
    return ",".join(fields) + ","


def info() -> dict:
    """Description of the gamepad for the test bed."""
    return {
        "name": NAME,
        "vendor_id": VENDOR_ID,
        "product_id": PRODUCT_ID,
        "buttons": list(BUTTON_ORDER),
        "axes": list(AXES),
        "report_length": REPORT_LENGTH,
        "descriptor": DESCRIPTOR.hex(),
    }
