import unittest

from deckpad import screen


class ScreenTest(unittest.TestCase):
    def setUp(self):
        self.s = screen.initial()

    def test_starts_on_status(self):
        self.assertEqual(self.s["view"], "status")
        self.assertEqual(self.s["companion"], screen.empty_companion())

    def test_push_switches_to_companion_and_keeps_other_fields(self):
        s = screen.apply(self.s, {"title": "Raid", "cards": [{"label": "HP", "value": 87, "tone": "good"}]})
        self.assertEqual(s["view"], "companion")
        self.assertEqual(s["companion"]["cards"], [{"label": "HP", "value": "87", "sub": None, "tone": "good"}])
        s = screen.apply(s, {"text": "boss at 10%"})
        self.assertEqual(s["companion"]["title"], "Raid")
        self.assertEqual(s["companion"]["text"], "boss at 10%")
        self.assertEqual(s["rev"], 2)

    def test_view_only_push_keeps_content(self):
        s = screen.apply(self.s, {"url": "http://192.168.1.2:3000/map"})
        s = screen.apply(s, {"view": "inputs"})
        self.assertEqual(s["view"], "inputs")
        self.assertEqual(s["companion"]["url"], "http://192.168.1.2:3000/map")

    def test_explicit_view_wins_over_push(self):
        s = screen.apply(self.s, {"text": "hi", "view": "status"})
        self.assertEqual(s["view"], "status")

    def test_focus_false_keeps_view(self):
        s = screen.apply(self.s, {"text": "hi", "focus": False})
        self.assertEqual((s["view"], s["companion"]["text"]), ("status", "hi"))

    def test_clear(self):
        s = screen.apply(self.s, {"title": "x", "text": "y"})
        s = screen.apply(s, {"clear": True})
        self.assertEqual(s["companion"], screen.empty_companion())

    def test_rejects_bad_input(self):
        for bad in ({"url": "javascript:alert(1)"}, {"url": "file:///etc/passwd"}, {"view": "nope"},
                    {"cards": "x"}, {"cards": [1]}, {"cards": [{}] * 25}, {"title": "x" * 201},
                    {"title": {"a": 1}}, {"text": True}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                screen.apply(self.s, bad)
        with self.assertRaises(ValueError):
            screen.apply(self.s, ["not", "a", "dict"])


if __name__ == "__main__":
    unittest.main()
