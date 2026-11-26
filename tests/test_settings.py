import json
import tempfile
import unittest
from pathlib import Path

from deckpad import settings


class SettingsTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = Path(self.dir.name) / "sub" / "settings.json"

    def tearDown(self):
        self.dir.cleanup()

    def test_defaults_without_a_file(self):
        s = settings.Settings(self.path)
        self.assertEqual((s["ble"], s["ble_hosts"]), ("off", []))

    def test_update_persists(self):
        settings.Settings(self.path).update(ble="auto", ble_hosts=["AA:BB:CC:DD:EE:FF"])
        s = settings.Settings(self.path)
        self.assertEqual((s["ble"], s["ble_hosts"]), ("auto", ["AA:BB:CC:DD:EE:FF"]))

    def test_bad_values_fall_back(self):
        self.path.parent.mkdir(parents=True)
        self.path.write_text(json.dumps({"ble": "sometimes", "ble_hosts": "x"}))
        s = settings.Settings(self.path)
        self.assertEqual((s["ble"], s["ble_hosts"]), ("off", []))

    def test_corrupt_file_is_ignored(self):
        self.path.parent.mkdir(parents=True)
        self.path.write_text("{not json")
        with self.assertLogs("deckpad.settings", "WARNING"):
            self.assertEqual(settings.Settings(self.path)["ble"], "off")


if __name__ == "__main__":
    unittest.main()
