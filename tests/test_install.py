import unittest
from pathlib import Path

from deckpad import install


class InstallTextTest(unittest.TestCase):
    def test_unit_runs_installed_code_at_boot(self):
        unit = install.unit_text()
        self.assertIn(f"PYTHONPATH={install.LIB}", unit)
        self.assertIn("ExecStart=/usr/bin/python3 -m deckpad serve $DECKPAD_OPTS", unit)
        self.assertIn("WantedBy=multi-user.target", unit)

    def test_code_is_outside_the_users_home(self):
        # The daemon runs as root, so the deck user must not be able to change its code.
        self.assertFalse(str(install.PREFIX).startswith("/home/deck"))
        self.assertIn(str(install.LIB), install.launcher_text())

    def test_polkit_allows_only_three_verbs_on_one_unit(self):
        rule = install.polkit_text("deck")
        self.assertIn('action.lookup("unit") == "deckpad.service"', rule)
        self.assertIn('subject.user == "deck"', rule)
        self.assertIn('verb == "start" || verb == "stop" || verb == "restart"', rule)

    def test_dev_sudo_rule_is_one_exact_command(self):
        text = install.sudoers_text("deck", Path("/home/deck"))
        rule = [l for l in text.splitlines() if l and not l.startswith("#")]
        self.assertEqual(rule, [f"deck ALL=(root) NOPASSWD: {install.LAUNCHER} install --dev --from /home/deck/deckpad"])
        # sudo ignores files in sudoers.d whose names contain a dot
        self.assertNotIn(".", install.SUDOERS.name)

    def test_dev_sudo_rule_sorts_after_steamos_wheel_rule(self):
        # Last match wins: SteamOS's sudoers.d/wheel (password required) must come first.
        self.assertGreater(install.SUDOERS.name, "wheel")

    def test_firewall_zone_covers_only_the_usb_link(self):
        zone = install.zone_text("deckpad0")
        self.assertIn('<interface name="deckpad0"/>', zone)
        for allowed in ('<service name="dhcp"/>', '<service name="ssh"/>', '<port protocol="tcp" port="8765"/>'):
            self.assertIn(allowed, zone)
        self.assertNotIn("target=", zone)  # default target: everything else is rejected


if __name__ == "__main__":
    unittest.main()
