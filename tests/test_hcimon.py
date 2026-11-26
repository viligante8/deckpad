import struct
import unittest

from deckpad import hcimon

REPORT = 16


def mon(opcode: int, payload: bytes, index: int = 0) -> bytes:
    return struct.pack("<HHH", opcode, index, len(payload)) + payload


def acl_tx(handle: int, att: bytes, boundary: int = 2) -> bytes:
    l2 = struct.pack("<HH", len(att), hcimon.ATT_CID) + att
    return mon(hcimon.MON_ACL_TX, struct.pack("<HH", handle | (boundary << 12), len(l2)) + l2)


def report_ntf(handle: int) -> bytes:
    return acl_tx(handle, bytes([hcimon.ATT_HANDLE_VALUE_NOTIFICATION, 0x1E, 0x00]) + bytes(REPORT))


def completed(*pairs: tuple[int, int]) -> bytes:
    body = bytes([len(pairs)]) + b"".join(struct.pack("<HH", h, n) for h, n in pairs)
    return mon(hcimon.MON_EVENT, bytes([hcimon.EVT_NUMBER_OF_COMPLETED_PACKETS, len(body)]) + body)


class FlowTest(unittest.TestCase):
    def setUp(self):
        self.f = hcimon.Flow(REPORT)

    def test_written_reports_count_until_the_controller_completes_them(self):
        self.f.wrote()
        self.f.wrote()
        self.assertEqual(self.f.backlog(), 2)  # both still in bluetoothd / the kernel
        self.assertTrue(self.f.feed(report_ntf(0x40)))
        self.assertEqual(self.f.handle, 0x40)
        self.assertEqual(self.f.backlog(), 2)  # one queued, one in the controller
        self.assertTrue(self.f.feed(report_ntf(0x40)))
        self.assertTrue(self.f.feed(completed((0x40, 2))))
        self.assertEqual(self.f.backlog(), 0)

    def test_other_traffic_doesnt_count_as_ours(self):
        self.f.wrote()
        self.f.feed(report_ntf(0x40))
        battery = acl_tx(0x40, bytes([hcimon.ATT_HANDLE_VALUE_NOTIFICATION, 0x27, 0x00, 80]))
        self.assertFalse(self.f.feed(battery))
        self.assertFalse(self.f.feed(acl_tx(0x0B, bytes(40))))  # e.g. audio on another link
        self.assertEqual(self.f.seen, 1)
        self.assertFalse(self.f.feed(completed((0x0B, 1))))  # someone else's packets completed
        self.assertTrue(self.f.feed(completed((0x40, 2))))  # ours and the battery's
        self.assertEqual(self.f.backlog(), 0)

    def test_other_adapters_are_ignored(self):
        self.f.wrote()
        on_hci1 = mon(hcimon.MON_ACL_TX, report_ntf(0x40)[6:], index=1)  # same packet, other adapter
        self.assertFalse(self.f.feed(on_hci1))
        self.assertEqual(self.f.seen, 0)

    def test_completions_from_before_we_started_dont_go_negative(self):
        self.f.feed(completed((0x40, 5)))
        self.f.wrote()
        self.f.feed(report_ntf(0x40))
        self.assertEqual(self.f.backlog(), 1)

    def test_disconnect_and_resync(self):
        self.f.wrote()
        self.f.feed(report_ntf(0x40))
        disc = mon(hcimon.MON_EVENT, bytes([hcimon.EVT_DISCONNECTION_COMPLETE, 4, 0]) + struct.pack("<HB", 0x40, 0x13))
        self.assertTrue(self.f.feed(disc))
        self.assertIsNone(self.f.handle)
        self.f.wrote()
        self.f.wrote()
        self.f.resync()
        self.assertEqual(self.f.backlog(), 0)

    def test_short_packets_are_harmless(self):
        for junk in (b"", b"\x04\x00", mon(hcimon.MON_ACL_TX, b"\x40"), mon(hcimon.MON_EVENT, b"\x13")):
            self.assertFalse(self.f.feed(junk))


if __name__ == "__main__":
    unittest.main()
