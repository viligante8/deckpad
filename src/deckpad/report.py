"""Raw input reports from the Steam Deck's built-in controller.

The controller is USB device 28de:1205. Its vendor-defined HID interface (usage
page 0xFFFF) streams a 64-byte report about 250 times a second. hidraw lets
several programs open the device at once, so reading it does not take the
controller away from Steam.

The layout follows the Linux hid-steam driver and SDL's HIDAPI Steam Deck
driver. The stick offsets, report rate and IMU fields were checked on a real
Deck (SteamOS 3.9). Bits not listed in BUTTONS have no known meaning yet; the
test bed highlights any that ever turn on.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass

REPORT_LEN = 64
REPORT_TYPE_INPUT = 0x09

# Button bits: (name, byte offset, bit).
BUTTONS: tuple[tuple[str, int, int], ...] = (
    ("R2", 8, 0),            # right trigger pulled all the way
    ("L2", 8, 1),
    ("R1", 8, 2),
    ("L1", 8, 3),
    ("Y", 8, 4),
    ("B", 8, 5),
    ("X", 8, 6),
    ("A", 8, 7),
    ("DPAD_UP", 9, 0),
    ("DPAD_RIGHT", 9, 1),
    ("DPAD_LEFT", 9, 2),
    ("DPAD_DOWN", 9, 3),
    ("VIEW", 9, 4),
    ("STEAM", 9, 5),
    ("MENU", 9, 6),
    ("L5", 9, 7),            # lower left back button
    ("R5", 10, 0),
    ("LPAD_CLICK", 10, 1),
    ("RPAD_CLICK", 10, 2),
    ("LPAD_TOUCH", 10, 3),
    ("RPAD_TOUCH", 10, 4),
    ("L3", 10, 6),
    ("R3", 11, 2),
    ("L4", 13, 1),           # upper left back button
    ("R4", 13, 2),
    ("LSTICK_TOUCH", 13, 6),  # capacitive thumbstick touch
    ("RSTICK_TOUCH", 13, 7),
    ("QAM", 14, 2),          # the "..." quick access button
)

# Numeric fields: (name, byte offset, struct code). All little-endian.
FIELDS: tuple[tuple[str, int, str], ...] = (
    ("seq", 4, "I"),
    ("lpad_x", 16, "h"), ("lpad_y", 18, "h"),
    ("rpad_x", 20, "h"), ("rpad_y", 22, "h"),
    ("accel_x", 24, "h"), ("accel_y", 26, "h"), ("accel_z", 28, "h"),
    ("gyro_x", 30, "h"), ("gyro_y", 32, "h"), ("gyro_z", 34, "h"),
    ("quat_w", 36, "h"), ("quat_x", 38, "h"), ("quat_y", 40, "h"), ("quat_z", 42, "h"),
    ("lt", 44, "H"), ("rt", 46, "H"),
    ("lx", 48, "h"), ("ly", 50, "h"),
    ("rx", 52, "h"), ("ry", 54, "h"),
    ("lpad_pressure", 56, "H"), ("rpad_pressure", 58, "H"),
)

# Byte ranges, for labelling a raw dump: (name, offset, length).
REGIONS: tuple[tuple[str, int, int], ...] = (
    ("header", 0, 4),
    ("seq", 4, 4),
    ("buttons", 8, 8),
    ("trackpads", 16, 8),
    ("accel", 24, 6),
    ("gyro", 30, 6),
    ("quat", 36, 8),
    ("triggers", 44, 4),
    ("sticks", 48, 8),
    ("pressure", 56, 4),
    ("unknown", 60, 4),
)

# Bytes 4..59 in one pass. Must agree with FIELDS (a test checks this).
_BODY = struct.Struct("<4xIQ4h3h3h4h2H4h2H")


@dataclass(frozen=True, slots=True)
class DeckState:
    """One decoded report. Stick and trackpad Y are positive *up*, as the hardware reports them."""

    seq: int
    buttons: frozenset[str]
    left_stick: tuple[int, int]
    right_stick: tuple[int, int]
    left_trigger: int                 # 0..32767
    right_trigger: int
    left_pad: tuple[int, int]
    right_pad: tuple[int, int]
    left_pad_pressure: int
    right_pad_pressure: int
    accel: tuple[int, int, int]       # all zero until the IMU is enabled (see imu_command)
    gyro: tuple[int, int, int]
    orientation: tuple[int, int, int, int]  # quaternion w, x, y, z; 32767 = 1.0

    def pressed(self, name: str) -> bool:
        return name in self.buttons


def is_input_report(report: bytes) -> bool:
    return len(report) >= REPORT_LEN and report[0] == 0x01 and report[2] == REPORT_TYPE_INPUT


def parse(report: bytes) -> DeckState | None:
    """Decode a raw 64-byte report, or return None if it is not an input report."""
    if not is_input_report(report):
        return None
    (seq, _bits, lpx, lpy, rpx, rpy, ax, ay, az, gx, gy, gz,
     qw, qx, qy, qz, lt, rt, lx, ly, rx, ry, lpp, rpp) = _BODY.unpack_from(report)
    buttons = frozenset(name for name, byte, bit in BUTTONS if report[byte] >> bit & 1)
    return DeckState(
        seq=seq, buttons=buttons,
        left_stick=(lx, ly), right_stick=(rx, ry),
        left_trigger=lt, right_trigger=rt,
        left_pad=(lpx, lpy), right_pad=(rpx, rpy),
        left_pad_pressure=lpp, right_pad_pressure=rpp,
        accel=(ax, ay, az), gyro=(gx, gy, gz), orientation=(qw, qx, qy, qz),
    )


def layout() -> dict:
    """The report layout as plain data, so the web test bed decodes raw bytes from the same table."""
    return {
        "length": REPORT_LEN,
        "buttons": [list(b) for b in BUTTONS],
        "fields": [list(f) for f in FIELDS],
        "regions": [list(r) for r in REGIONS],
    }


# ---- Feature reports (commands sent to the controller) ----------------------------------

FEATURE_REPORT_LEN = 64

ID_SET_SETTINGS_VALUES = 0x87
ID_TRIGGER_RUMBLE_CMD = 0xEB

SETTING_IMU_MODE = 0x30
IMU_SEND_ORIENTATION = 0x04
IMU_SEND_RAW_ACCEL = 0x08
IMU_SEND_RAW_GYRO = 0x10


def _feature(*payload: int) -> bytes:
    buf = bytearray(FEATURE_REPORT_LEN)
    buf[: len(payload)] = bytes(payload)
    return bytes(buf)


def imu_command(enabled: bool) -> bytes:
    """Turn the accelerometer, gyro and orientation quaternion in input reports on or off.

    Steam turns the IMU off when nothing it runs needs gyro, so accel/gyro read zero by default.
    """
    mode = IMU_SEND_ORIENTATION | IMU_SEND_RAW_ACCEL | IMU_SEND_RAW_GYRO if enabled else 0
    return _feature(ID_SET_SETTINGS_VALUES, 3, SETTING_IMU_MODE, mode & 0xFF, mode >> 8)


def rumble_command(left: int, right: int) -> bytes:
    """Set the two rumble motors' speeds (0..65535). Send (0, 0) to stop. Matches SDL's Steam Deck driver."""
    left = max(0, min(0xFFFF, int(left)))
    right = max(0, min(0xFFFF, int(right)))
    return _feature(ID_TRIGGER_RUMBLE_CMD, 9, 0, 0, 0,
                    left & 0xFF, left >> 8, right & 0xFF, right >> 8, 2, 0)
