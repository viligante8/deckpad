import unittest

from deckpad import gamepad, report
from tests.test_report import REAL, with_bits


def input_bits(desc: bytes) -> int:
    """Walk a HID report descriptor and add up the bits of every Input item."""
    i, size, count, total, depth = 0, 0, 0, 0, 0
    while i < len(desc):
        prefix = desc[i]
        n = (0, 1, 2, 4)[prefix & 3]
        data = int.from_bytes(desc[i + 1:i + 1 + n], "little")
        kind, tag = (prefix >> 2) & 3, prefix >> 4
        if kind == 1 and tag == 7:
            size = data
        elif kind == 1 and tag == 9:
            count = data
        elif kind == 0 and tag == 8:
            total += size * count
        elif kind == 0 and tag == 10:
            depth += 1
        elif kind == 0 and tag == 12:
            depth -= 1
        i += 1 + n
    assert depth == 0, "unbalanced collections"
    return total


class DescriptorTest(unittest.TestCase):
    def test_descriptor_matches_report_length(self):
        self.assertEqual(input_bits(gamepad.DESCRIPTOR), gamepad.REPORT_LENGTH * 8)
        self.assertEqual(gamepad.REPORT_LENGTH, 16)

    def test_report_id_variant_has_the_same_reports(self):
        with_id = gamepad.descriptor(1)
        self.assertEqual(input_bits(with_id), gamepad.REPORT_LENGTH * 8)
        self.assertEqual(with_id.replace(bytes([0x85, 0x01]), b"", 1), gamepad.DESCRIPTOR)
        self.assertEqual(gamepad.descriptor(), gamepad.DESCRIPTOR)  # USB: no report ID

    def test_fits_button_field(self):
        self.assertLessEqual(len(gamepad.BUTTON_ORDER), 32)
        self.assertEqual(len(set(gamepad.BUTTON_ORDER)), len(gamepad.BUTTON_ORDER))

    def test_every_deck_button_is_mapped(self):
        self.assertEqual({n for n, _, _ in report.BUTTONS}, set(gamepad.BUTTON_ORDER))


class PackTest(unittest.TestCase):
    def test_roundtrip(self):
        p = gamepad.PadState(frozenset({"A", "DPAD_LEFT", "RSTICK_TOUCH"}), 100, -200, 300, -32768, 32767, 0)
        self.assertEqual(gamepad.unpack(gamepad.pack(p)), p)

    def test_clamps(self):
        p = gamepad.unpack(gamepad.pack(gamepad.PadState(lx=99999, ly=-99999, lt=-5, rt=40000)))
        self.assertEqual((p.lx, p.ly, p.lt, p.rt), (32767, -32768, 0, 32767))

    def test_button_bits(self):
        mask = int.from_bytes(gamepad.pack(gamepad.PadState(frozenset({"A", "B"})))[:4], "little")
        self.assertEqual(mask, 0b11)

    def test_neutral_is_zero(self):
        self.assertEqual(gamepad.pack(gamepad.NEUTRAL), bytes(16))


class MappingTest(unittest.TestCase):
    def test_from_deck_flips_y(self):
        p = gamepad.from_deck(report.parse(REAL))
        self.assertEqual((p.lx, p.ly, p.rx, p.ry), (319, 285, -452, 660))

    def test_from_deck_y_extreme(self):
        raw = bytearray(REAL)
        raw[50:52] = (-32768).to_bytes(2, "little", signed=True)  # left stick fully down
        p = gamepad.unpack(gamepad.pack(gamepad.from_deck(report.parse(bytes(raw)))))
        self.assertEqual(p.ly, 32767)

    def test_from_deck_buttons(self):
        p = gamepad.from_deck(report.parse(with_bits("L5", "STEAM")))
        self.assertEqual(p.buttons, {"L5", "STEAM"})

    def test_from_x360(self):
        p = gamepad.from_x360({"A", "GUIDE", "LS"}, {"LX": 10, "LY": 20, "LT": 255, "RT": 0, "HATX": -1, "HATY": 1})
        self.assertEqual(p.buttons, {"A", "STEAM", "L3", "DPAD_LEFT", "DPAD_DOWN", "L2"})
        self.assertEqual((p.lx, p.ly, p.lt, p.rt), (10, 20, 32767, 0))


if __name__ == "__main__":
    unittest.main()
