import unittest

from deckpad import gamepad, hogp


def chars(uuid: int) -> dict[int, hogp.Characteristic]:
    (svc,) = [s for s in hogp.database() if s.uuid == uuid]
    return {c.uuid: c for c in svc.characteristics}


class DatabaseTest(unittest.TestCase):
    def test_services(self):
        self.assertEqual([s.uuid for s in hogp.database()],
                         [hogp.HID_SERVICE, hogp.BATTERY_SERVICE])
        self.assertTrue(all(s.primary for s in hogp.database()))

    def test_hid_service_has_what_hogp_requires(self):
        c = chars(hogp.HID_SERVICE)
        self.assertEqual(set(c), {hogp.REPORT_MAP, hogp.REPORT, hogp.HID_INFORMATION, hogp.HID_CONTROL_POINT})
        # The same gamepad as over USB, plus a report ID (2 bytes, right inside the collection).
        report_map = c[hogp.REPORT_MAP].value
        self.assertEqual(report_map, gamepad.DESCRIPTOR[:6] + bytes([0x85, hogp.REPORT_ID]) + gamepad.DESCRIPTOR[6:])
        self.assertEqual(c[hogp.HID_CONTROL_POINT].flags, ("write-without-response",))

    def test_hid_needs_encryption(self):
        # Reading these makes the host pair; without encryption macOS won't treat it as HID.
        c = chars(hogp.HID_SERVICE)
        for uuid in (hogp.REPORT_MAP, hogp.REPORT, hogp.HID_INFORMATION):
            self.assertIn("encrypt-read", c[uuid].flags)
        self.assertIn("encrypt-notify", c[hogp.REPORT].flags)

    def test_input_report_reference(self):
        report = chars(hogp.HID_SERVICE)[hogp.REPORT]
        self.assertEqual(report.key, hogp.KEY_INPUT)
        (ref,) = report.descriptors
        self.assertEqual(ref.uuid, hogp.REPORT_REFERENCE)
        # macOS drops reports with ID 0 when the descriptor has none: the map and this must agree.
        self.assertEqual(ref.value, bytes([hogp.REPORT_ID, hogp.REPORT_TYPE_INPUT]))
        self.assertNotEqual(hogp.REPORT_ID, 0)
        self.assertIn(bytes([0x85, hogp.REPORT_ID]), hogp.report_map())

    def test_report_fits_default_mtu(self):
        self.assertLessEqual(gamepad.REPORT_LENGTH, 23 - 3)  # ATT MTU 23 minus the notification header

    def test_runtime_values_have_keys(self):
        for svc in hogp.database():
            for c in svc.characteristics:
                self.assertTrue(c.value is not None or c.key, hex(c.uuid))

    def test_uuid16(self):
        self.assertEqual(hogp.uuid16(0x1812), "00001812-0000-1000-8000-00805f9b34fb")


class ValuesTest(unittest.TestCase):
    def test_hid_information(self):
        self.assertEqual(hogp.hid_information(), bytes([0x11, 0x01, 0x00, 0x02]))

    def test_battery_level(self):
        self.assertEqual(hogp.battery_level(57.4), bytes([57]))
        self.assertEqual(hogp.battery_level(101), bytes([100]))
        self.assertEqual(hogp.battery_level(None), bytes([0]))

    def test_no_device_information_service(self):
        # BlueZ publishes its own (with DeviceID from main.conf); a second one would only confuse.
        self.assertNotIn(0x180A, [s.uuid for s in hogp.database()])


class AdvertisementTest(unittest.TestCase):
    def test_gamepad_advertisement(self):
        ad = hogp.advertisement(True)
        self.assertEqual(ad["Type"], "peripheral")
        self.assertEqual(ad["ServiceUUIDs"], [hogp.uuid16(hogp.HID_SERVICE)])
        self.assertEqual(ad["Appearance"], 0x03C4)
        self.assertTrue(ad["Discoverable"])
        self.assertFalse(hogp.advertisement(False)["Discoverable"])

    def test_interval_is_fast_enough_for_macos(self):
        lo, hi = hogp.ADV_INTERVAL_MS
        self.assertLessEqual(hi, 100)  # macOS scans 30 ms in 300: it must hear us within a few windows
        self.assertEqual(hogp.adv_interval_units(30), 48)
        self.assertEqual(hogp.adv_interval_units(5), 0x20)  # the spec's minimum, 20 ms

    def test_fits_legacy_advertising(self):
        # flags (3) + 16-bit service list (4) + appearance (4) + complete local name (2 + n)
        size = 3 + 4 + 4 + 2 + len(hogp.advertisement(True)["LocalName"])
        self.assertLessEqual(size, 31)


class PacerTest(unittest.TestCase):
    def test_first_value_goes_out_now(self):
        p = hogp.Pacer(0.01)
        self.assertEqual(p.submit(b"a", 100.0), 0.0)
        self.assertEqual(p.take(100.0), b"a")
        self.assertIsNone(p.due(100.0))

    def test_waits_for_the_interval_and_sends_the_newest(self):
        p = hogp.Pacer(0.01)
        p.submit(b"a", 100.0)
        p.take(100.0)
        self.assertAlmostEqual(p.submit(b"b", 100.004), 0.006)
        self.assertAlmostEqual(p.submit(b"c", 100.006), 0.004)
        self.assertEqual(p.take(100.010), b"c")

    def test_unchanged_value_isnt_resent(self):
        p = hogp.Pacer(0.01)
        p.submit(b"a", 100.0)
        p.take(100.0)
        self.assertIsNone(p.submit(b"a", 101.0))

    def test_change_back_before_send_is_nothing_to_do(self):
        p = hogp.Pacer(0.01)
        p.submit(b"a", 100.0)
        p.take(100.0)
        p.submit(b"b", 100.001)
        self.assertIsNone(p.submit(b"a", 100.002))

    def test_failed_and_reset_resend(self):
        p = hogp.Pacer(0.01)
        p.submit(b"a", 100.0)
        p.take(100.0)
        p.failed()
        self.assertAlmostEqual(p.due(100.0), 0.01)
        p.reset()
        self.assertEqual(p.due(100.0), 0.0)


if __name__ == "__main__":
    unittest.main()
