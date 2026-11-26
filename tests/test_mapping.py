import unittest

from deckpad import gamepad, moonlight

# The line verified against Moonlight's SDL on macOS (gamecontroller=1, triggers rest at a2/a5).
VERIFIED = {
    "a": "b0", "b": "b1", "x": "b2", "y": "b3", "leftshoulder": "b4", "rightshoulder": "b5",
    "back": "b8", "start": "b9", "leftstick": "b10", "rightstick": "b11",
    "dpup": "b12", "dpdown": "b13", "dpleft": "b14", "dpright": "b15", "guide": "b16", "misc1": "b17",
    "paddle1": "b19", "paddle2": "b18", "paddle3": "b21", "paddle4": "b20",
    "leftx": "a0", "lefty": "a1", "lefttrigger": "a2", "rightx": "a3", "righty": "a4", "righttrigger": "a5",
    "platform": "Mac OS X",
}


class SdlMappingTest(unittest.TestCase):
    def test_guid_has_crc_and_version_zeroed(self):
        # bus 0x0003 (USB), CRC 0, vendor 0x1209, product 0x0001, version 0, little-endian u16s
        self.assertEqual(gamepad.sdl_guid(), "03000000091200000100000000000000")

    def test_mapping_fields(self):
        line = gamepad.sdl_mapping()
        self.assertTrue(line.endswith(","))
        guid, name, *fields = line.rstrip(",").split(",")
        self.assertEqual((guid, name), (gamepad.sdl_guid(), gamepad.NAME))
        self.assertEqual(dict(f.split(":", 1) for f in fields), VERIFIED)


class MoonlightTest(unittest.TestCase):
    def test_split_keeps_name_in_mapping(self):
        guid, mapping = moonlight.split("abc,DeckPad,a:b0,")
        self.assertEqual((guid, mapping), ("abc", "DeckPad,a:b0,"))

    def test_read_mappings_is_one_based(self):
        prefs = {"gcmapping.size": 2, "gcmapping.1.guid": "g1", "gcmapping.1.mapping": "m1",
                 "gcmapping.2.guid": "g2", "gcmapping.2.mapping": "m2"}
        self.assertEqual(moonlight.read_mappings(prefs), [{"guid": "g1", "mapping": "m1"}, {"guid": "g2", "mapping": "m2"}])
        self.assertEqual(moonlight.read_mappings({"gcmapping.size": 0}), [])

    def test_with_mapping_replaces_same_guid(self):
        old = [{"guid": "AA", "mapping": "x"}, {"guid": "bb", "mapping": "y"}]
        new = moonlight.with_mapping(old, "aa", "z")
        self.assertEqual(new, [{"guid": "bb", "mapping": "y"}, {"guid": "aa", "mapping": "z"}])

    def test_settings_keys(self):
        keys = moonlight.settings_keys([{"guid": "g", "mapping": "m"}])
        self.assertEqual(keys, {"gcmapping.size": 1, "gcmapping.1.guid": "g", "gcmapping.1.mapping": "m"})


if __name__ == "__main__":
    unittest.main()
