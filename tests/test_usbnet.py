import socket
import struct
import unittest

from deckpad import usbnet

MAC = bytes.fromhex("02dec4000002")


def request(kind: int, *, options: bytes = b"", ciaddr: str = "0.0.0.0", xid: int = 0x1234ABCD) -> bytes:
    head = struct.pack("!BBBBIHH4s4s4s4s16s64s128s4s", 1, 1, 6, 0, xid, 0, 0x8000, socket.inet_aton(ciaddr),
                       bytes(4), bytes(4), bytes(4), MAC.ljust(16, b"\0"), bytes(64), bytes(128), usbnet.MAGIC)
    return head + bytes([53, 1, kind]) + options + b"\0\0" + bytes([255])


def decode(reply: bytes):
    p = struct.unpack_from("!BBBBIHH4s4s4s4s16s64s128s4s", reply)
    opts, i = {}, 240
    while reply[i] != 255:
        opts[reply[i]] = reply[i + 2:i + 2 + reply[i + 1]]
        i += 2 + reply[i + 1]
    return {"op": p[0], "xid": p[4], "yiaddr": socket.inet_ntoa(p[8]), "chaddr": p[11][:6], "opts": opts}


class DhcpTest(unittest.TestCase):
    def test_parse(self):
        req = usbnet.parse(request(usbnet.DISCOVER))
        self.assertEqual((req.kind, req.mac, req.xid), (usbnet.DISCOVER, "02:de:c4:00:00:02", 0x1234ABCD))

    def test_parse_rejects_junk(self):
        self.assertIsNone(usbnet.parse(b"hello"))
        bad = bytearray(request(usbnet.DISCOVER))
        bad[236:240] = b"\0\0\0\0"
        self.assertIsNone(usbnet.parse(bytes(bad)))
        reply = bytearray(request(usbnet.DISCOVER))
        reply[0] = 2  # a server's reply, not a request
        self.assertIsNone(usbnet.parse(bytes(reply)))

    def test_parse_truncated_option(self):
        data = request(usbnet.DISCOVER)[:-1] + bytes([50])  # option code with no length byte
        self.assertEqual(usbnet.parse(data).kind, usbnet.DISCOVER)

    def test_discover_gets_offer_without_router_or_dns(self):
        r = decode(usbnet.answer(usbnet.parse(request(usbnet.DISCOVER))))
        self.assertEqual((r["op"], r["xid"], r["yiaddr"], r["chaddr"]), (2, 0x1234ABCD, usbnet.CLIENT, MAC))
        self.assertEqual(r["opts"][53], bytes([usbnet.OFFER]))
        self.assertEqual(r["opts"][54], socket.inet_aton(usbnet.ADDRESS))
        self.assertEqual(r["opts"][1], socket.inet_aton("255.255.255.0"))
        self.assertEqual(int.from_bytes(r["opts"][51], "big"), usbnet.LEASE_SECONDS)
        self.assertNotIn(3, r["opts"])  # no router: the Mac must not route through the Deck
        self.assertNotIn(6, r["opts"])

    def test_request_for_our_address_is_acked(self):
        opts = bytes([50, 4]) + socket.inet_aton(usbnet.CLIENT) + bytes([54, 4]) + socket.inet_aton(usbnet.ADDRESS)
        r = decode(usbnet.answer(usbnet.parse(request(usbnet.REQUEST, options=opts))))
        self.assertEqual((r["opts"][53], r["yiaddr"]), (bytes([usbnet.ACK]), usbnet.CLIENT))

    def test_renewal_uses_ciaddr(self):
        r = decode(usbnet.answer(usbnet.parse(request(usbnet.REQUEST, ciaddr=usbnet.CLIENT))))
        self.assertEqual(r["opts"][53], bytes([usbnet.ACK]))

    def test_request_for_other_address_is_naked(self):
        opts = bytes([50, 4]) + socket.inet_aton("10.0.0.9")
        r = decode(usbnet.answer(usbnet.parse(request(usbnet.REQUEST, options=opts))))
        self.assertEqual((r["opts"][53], r["yiaddr"]), (bytes([usbnet.NAK]), "0.0.0.0"))
        self.assertNotIn(51, r["opts"])

    def test_request_to_other_server_is_ignored(self):
        opts = bytes([50, 4]) + socket.inet_aton(usbnet.CLIENT) + bytes([54, 4]) + socket.inet_aton("10.9.9.9")
        self.assertIsNone(usbnet.answer(usbnet.parse(request(usbnet.REQUEST, options=opts))))

    def test_inform_gets_ack_without_lease(self):
        r = decode(usbnet.answer(usbnet.parse(request(usbnet.INFORM, ciaddr=usbnet.CLIENT))))
        self.assertEqual((r["opts"][53], r["yiaddr"]), (bytes([usbnet.ACK]), "0.0.0.0"))
        self.assertNotIn(51, r["opts"])

    def test_release_needs_no_answer(self):
        self.assertIsNone(usbnet.answer(usbnet.parse(request(usbnet.RELEASE))))


if __name__ == "__main__":
    unittest.main()
