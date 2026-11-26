import asyncio
import unittest

from deckpad import websocket as ws


def reader_with(data: bytes) -> asyncio.StreamReader:
    r = asyncio.StreamReader()
    r.feed_data(data)
    r.feed_eof()
    return r


class WebSocketTest(unittest.IsolatedAsyncioTestCase):
    def test_accept_key_rfc_example(self):
        self.assertEqual(ws.accept_key("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")

    async def test_masked_roundtrip_all_lengths(self):
        for n in (0, 5, 125, 126, 1000, 70000):
            payload = bytes(i & 0xFF for i in range(n))
            fin, op, data = await ws.read_frame(reader_with(ws.encode_frame(ws.OP_BINARY, payload, mask=True)))
            self.assertEqual((fin, op, data), (True, ws.OP_BINARY, payload), n)

    async def test_unmasked_client_frame_rejected(self):
        with self.assertRaises(ws.ProtocolError):
            await ws.read_frame(reader_with(ws.encode_frame(ws.OP_TEXT, b"hi")))

    async def test_too_large_rejected(self):
        with self.assertRaises(ws.ProtocolError):
            await ws.read_frame(reader_with(ws.encode_frame(ws.OP_BINARY, bytes(100), mask=True)), max_size=10)

    async def test_fragmented_text_and_ping(self):
        frames = (
            bytes([0x01, 0x80 | 3]) + b"\0\0\0\0" + b"hel"          # text, not final
            + ws.encode_frame(ws.OP_PING, b"p", mask=True)           # control frame in between
            + bytes([0x80, 0x80 | 2]) + b"\0\0\0\0" + b"lo"          # continuation, final
        )
        writes = []

        class FakeWriter:
            def is_closing(self):
                return False

            def write(self, data):
                writes.append(data)

        sock = ws.WebSocket(reader_with(frames), FakeWriter())
        self.assertEqual(await sock.recv(), "hello")
        self.assertEqual(writes, [ws.encode_frame(ws.OP_PONG, b"p")])
        self.assertIsNone(await sock.recv())


if __name__ == "__main__":
    unittest.main()
