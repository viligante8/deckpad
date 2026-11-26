"""deckpad.ble without a Bluetooth stack (needs python-dbus-next; CI installs it)."""

import asyncio
import os
import socket
import unittest

try:
    from dbus_next import DBusError, Variant

    from deckpad import ble
except ImportError:  # the Mac: no dbus-next
    ble = None

from deckpad import gamepad, hogp


@unittest.skipIf(ble is None, "python-dbus-next isn't installed")
class BlePadTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.pad = ble.BlePad()

    def report_char(self):
        (svc,) = [s for s in hogp.database() if s.uuid == hogp.HID_SERVICE]
        return svc.characteristics

    def test_read_value_honours_offset(self):
        report_map = next(c for c in self.report_char() if c.uuid == hogp.REPORT_MAP)
        self.assertEqual(self.pad._value(report_map), hogp.report_map())
        # Long reads (the report map is longer than one ATT packet) come in with offsets.
        self.assertEqual(ble._slice(gamepad.DESCRIPTOR, {}), gamepad.DESCRIPTOR)
        self.assertEqual(ble._slice(gamepad.DESCRIPTOR, {"offset": Variant("q", 22)}), gamepad.DESCRIPTOR[22:])
        with self.assertRaises(DBusError):
            ble._slice(b"abc", {"offset": Variant("q", 4)})

    def test_agent_only_accepts_while_pairing(self):
        agent = ble._Agent(self.pad)
        with self.assertRaises(DBusError):
            agent._allow("pairing", "/org/bluez/hci0/dev_X")
        self.pad.pair_until = float("inf")
        agent._allow("pairing", "/org/bluez/hci0/dev_X")  # no exception: accepted

    def test_values(self):
        c = {ch.key: ch for ch in self.report_char() if ch.key}
        self.assertEqual(self.pad._value(c[hogp.KEY_INPUT]), gamepad.pack(gamepad.NEUTRAL))
        self.pad.set_battery(80)
        battery = next(ch for s in hogp.database() for ch in s.characteristics if ch.key == hogp.KEY_BATTERY)
        self.assertEqual(self.pad._value(battery), bytes([80]))

    async def test_acquire_notify_sends_paced_reports_and_sees_the_host_leave(self):
        fd, mtu = self.pad._acquire_notify({"mtu": Variant("q", 65)})
        theirs = socket.socket(fileno=os.dup(fd))
        self.assertEqual(mtu, 65)
        self.assertEqual(theirs.recv(64), gamepad.pack(gamepad.NEUTRAL))  # current state at once
        pressed = gamepad.pack(gamepad.PadState(buttons=frozenset({"A"})))
        self.pad.submit(pressed)
        self.pad.submit(gamepad.pack(gamepad.PadState(buttons=frozenset({"B"}))))
        await asyncio.sleep(hogp.MIN_NOTIFY_INTERVAL * 3)
        self.assertEqual(theirs.recv(64), gamepad.pack(gamepad.PadState(buttons=frozenset({"B"}))))  # newest wins
        self.assertEqual(self.pad.notifications, 2)
        # BlueZ closing its end (the host left) shows up as EOF once our copy is closed too.
        for s in self.pad._keep:
            s.close()
        theirs.close()
        await asyncio.sleep(0.05)
        self.assertIsNone(self.pad.notify_sock)


if __name__ == "__main__":
    unittest.main()
