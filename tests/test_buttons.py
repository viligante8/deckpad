"""Which back button does what: the hold button, and the pack's actions where you placed them."""

import unittest

from deckpad.daemon import Daemon, check_button_actions

PACK = {"R4": "price", "R5": "info", "L4": "travel"}


class FakeSettings(dict):
    def update(self, **kw):
        super().update(kw)


def daemon(nav="L5", mine=None):
    d = Daemon.__new__(Daemon)  # no devices
    d.nav_button, d.button_actions = nav, mine or {}
    d.screen = {"companion": {"buttons": dict(PACK)}}
    d.settings = FakeSettings()
    d.clients = set()
    d.bridge_enabled, d.bridge_when, d.source, d.imu, d.app_clients = True, "app", "deck", True, {}
    return d


class ButtonsTest(unittest.TestCase):
    def test_the_packs_defaults(self):
        self.assertEqual(daemon().lent_buttons(), PACK)

    def test_yours_first_then_the_defaults_where_free(self):
        # travel moved to R5: item check (default R5) loses its button rather than share it
        self.assertEqual(daemon(mine={"travel": "R5"}).lent_buttons(), {"R5": "travel", "R4": "price"})
        # a swap: both placed
        self.assertEqual(daemon(mine={"travel": "R5", "info": "L4"}).lent_buttons(), {"R5": "travel", "L4": "info", "R4": "price"})

    def test_the_hold_button_wins(self):
        self.assertEqual(daemon(nav="L4").lent_buttons(), {"R4": "price", "R5": "info"})
        self.assertEqual(daemon(mine={"travel": "off"}).lent_buttons(), {"R4": "price", "R5": "info"})

    def test_no_button_twice(self):
        with self.assertRaises(ValueError):
            check_button_actions({"price": "R4", "info": "R4"}, "L5")
        with self.assertRaises(ValueError):
            check_button_actions({"travel": "L5"}, "L5")
        with self.assertRaises(ValueError):
            check_button_actions({"travel": "A"}, "L5")
        self.assertEqual(check_button_actions({"price": "off", "info": "off"}, "L5"), {"price": "off", "info": "off"})

    def test_set_checks_both_together(self):
        d = daemon()
        d._broadcast = lambda *a, **k: None
        d._set({"nav_button": "R4", "button_actions": {"price": "L4", "info": "R5", "travel": "off"}})
        self.assertEqual(d.lent_buttons(), {"L4": "price", "R5": "info"})
        with self.assertRaises(ValueError):  # the hold button onto an action's button
            d._set({"nav_button": "L4"})
        self.assertEqual(d.nav_button, "R4")  # unchanged after a refused set
        self.assertEqual(d.settings["button_actions"], {"price": "L4", "info": "R5", "travel": "off"})


if __name__ == "__main__":
    unittest.main()
