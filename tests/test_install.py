import unittest
from pathlib import Path

from deckpad import install


# The start of SteamOS 3.9's /etc/bluetooth/main.conf.
STEAMOS_MAIN_CONF = """[General]

# Default adapter name
#Name = BlueZ
#DeviceID = bluetooth:1234:5678:abcd
MultiProfile = multiple

[LE]
ScanIntervalSuspend=2240
"""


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

    def test_bluez_device_id_goes_into_general(self):
        conf = STEAMOS_MAIN_CONF
        out = install.with_device_id(conf, "usb:1209:0001:0200")
        lines = out.splitlines()
        i = lines.index("[General]")
        self.assertEqual(lines[i + 1:i + 3], [install.DEVICE_ID_MARK, "DeviceID = usb:1209:0001:0200"])
        self.assertIn("#DeviceID = bluetooth:1234:5678:abcd", lines)  # the commented example stays
        self.assertEqual(install.with_device_id(out, "usb:1209:0001:0200"), out)  # idempotent
        self.assertEqual(install.without_device_id(out), conf)  # uninstall restores it exactly

    def test_bluez_device_id_replaces_an_active_one(self):
        out = install.with_device_id("[General]\nDeviceID = bluetooth:1:2:3\n[LE]\n", "usb:1209:0001:0200")
        self.assertEqual([ln for ln in out.splitlines() if ln.startswith("DeviceID")], ["DeviceID = usb:1209:0001:0200"])

    def test_device_id_is_the_usb_identity(self):
        self.assertEqual(install.device_id(), "usb:1209:0001:0200")

    def test_firewall_zone_covers_only_the_usb_link(self):
        zone = install.zone_text("deckpad0")
        self.assertIn('<interface name="deckpad0"/>', zone)
        for allowed in ('<service name="dhcp"/>', '<service name="ssh"/>', '<port protocol="tcp" port="8765"/>'):
            self.assertIn(allowed, zone)
        self.assertNotIn("target=", zone)  # default target: everything else is rejected


if __name__ == "__main__":
    unittest.main()
