import struct
import unittest

from deckpad import report

# Captured from a real Deck (SteamOS 3.9), sticks resting, nothing pressed, IMU off.
REAL = bytes.fromhex(
    "01 00 09 40 c8 56 09 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00"
    " 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 3f 01 e3 fe 3c fe 6c fd 00 00 00 00 00 00 00 00"
)


def with_bits(*names: str) -> bytes:
    raw = bytearray(REAL)
    table = {n: (byte, bit) for n, byte, bit in report.BUTTONS}
    for n in names:
        byte, bit = table[n]
        raw[byte] |= 1 << bit
    return bytes(raw)


class ParseTest(unittest.TestCase):
    def test_real_report(self):
        s = report.parse(REAL)
        self.assertEqual(s.seq, 0x000956C8)
        self.assertEqual(s.left_stick, (319, -285))
        self.assertEqual(s.right_stick, (-452, -660))
        self.assertEqual(s.buttons, frozenset())
        self.assertEqual(s.accel, (0, 0, 0))

    def test_buttons(self):
        s = report.parse(with_bits("A", "L4", "R5", "QAM", "RSTICK_TOUCH"))
        self.assertEqual(s.buttons, {"A", "L4", "R5", "QAM", "RSTICK_TOUCH"})

    def test_every_button_bit_is_distinct(self):
        bits = [(byte, bit) for _, byte, bit in report.BUTTONS]
        self.assertEqual(len(bits), len(set(bits)))
        for _, byte, bit in report.BUTTONS:
            self.assertTrue(8 <= byte < 16 and 0 <= bit < 8)

    def test_struct_matches_field_table(self):
        raw = bytearray(REAL)
        for i in range(16, 60):
            raw[i] = (i * 37) & 0xFF
        raw = bytes(raw)
        s = report.parse(raw)
        v = {name: struct.unpack_from("<" + code, raw, off)[0] for name, off, code in report.FIELDS}
        self.assertEqual(s.seq, v["seq"])
        self.assertEqual(s.left_pad, (v["lpad_x"], v["lpad_y"]))
        self.assertEqual(s.right_pad, (v["rpad_x"], v["rpad_y"]))
        self.assertEqual(s.accel, (v["accel_x"], v["accel_y"], v["accel_z"]))
        self.assertEqual(s.gyro, (v["gyro_x"], v["gyro_y"], v["gyro_z"]))
        self.assertEqual(s.orientation, (v["quat_w"], v["quat_x"], v["quat_y"], v["quat_z"]))
        self.assertEqual((s.left_trigger, s.right_trigger), (v["lt"], v["rt"]))
        self.assertEqual((s.left_stick, s.right_stick), ((v["lx"], v["ly"]), (v["rx"], v["ry"])))
        self.assertEqual((s.left_pad_pressure, s.right_pad_pressure), (v["lpad_pressure"], v["rpad_pressure"]))

    def test_rejects_other_reports(self):
        self.assertIsNone(report.parse(REAL[:32]))
        other = bytearray(REAL)
        other[2] = 0x04
        self.assertIsNone(report.parse(bytes(other)))

    def test_regions_cover_report(self):
        covered = sorted((off, off + n) for _, off, n in report.REGIONS)
        self.assertEqual(covered[0][0], 0)
        for (_, end), (start, _) in zip(covered, covered[1:]):
            self.assertEqual(end, start)
        self.assertEqual(covered[-1][1], report.REPORT_LEN)


class FeatureTest(unittest.TestCase):
    def test_imu(self):
        self.assertEqual(report.imu_command(True)[:5], bytes([0x87, 3, 0x30, 0x1C, 0]))
        self.assertEqual(report.imu_command(False)[:5], bytes([0x87, 3, 0x30, 0, 0]))
        self.assertEqual(len(report.imu_command(True)), 64)

    def test_rumble_clamps(self):
        cmd = report.rumble_command(70000, -5)
        self.assertEqual(cmd[:11], bytes([0xEB, 9, 0, 0, 0, 0xFF, 0xFF, 0, 0, 2, 0]))


if __name__ == "__main__":
    unittest.main()
