"""When the daemon sends input to the host: only while the screen app is in front, unless set to always."""

import unittest

from deckpad import gamepad
from deckpad.daemon import Daemon


def daemon(bridge=True, when="app"):
    d = Daemon.__new__(Daemon)  # no devices: only the forwarding state
    d.bridge_enabled, d.bridge_when, d.source, d.imu = bridge, when, "deck", True
    d.clients, d.app_clients = set(), {}
    d.nav_button, d._nav = "L5", False
    d.button_actions, d.screen = {}, {"companion": {"buttons": {}}}
    d.sent = []
    d._send_report = d.sent.append
    return d


class ForwardingTest(unittest.TestCase):
    def test_only_while_the_app_is_in_front(self):
        d = daemon()
        self.assertFalse(d.forwarding())  # no screen app
        d._app_state("ws", True)
        self.assertTrue(d.forwarding())
        d._app_state("ws", False)  # Steam's menu over it, another game
        self.assertFalse(d.forwarding())
        self.assertEqual(d.sent, [gamepad.pack(gamepad.NEUTRAL)])  # nothing stays held on the host

    def test_closing_the_app_pauses(self):
        d = daemon()
        d._app_state("ws", True)
        d._app_state("ws", None)
        self.assertFalse(d.forwarding())
        self.assertEqual(d.app_clients, {})

    def test_always_and_off(self):
        self.assertTrue(daemon(when="always").forwarding())
        d = daemon(bridge=False, when="always")
        self.assertFalse(d.forwarding())
        d._app_state("ws", True)
        self.assertFalse(d.forwarding())


if __name__ == "__main__":
    unittest.main()
