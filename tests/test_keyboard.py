import asyncio
import os
import tempfile
import unittest

from deckpad import keyboard, macros
from deckpad.keyboard import RELEASE, Step, compile_macro, report

SHIFT, CTRL = 0x02, 0x01


def reports(src: str) -> list[bytes]:
    return [s.report for s in compile_macro(src)]


class CompileTest(unittest.TestCase):
    def test_descriptor_is_a_boot_keyboard(self):
        d = keyboard.DESCRIPTOR
        self.assertEqual(d[:6], bytes.fromhex("05010906a101"))
        self.assertEqual(d[-1], 0xC0)
        self.assertNotIn(bytes.fromhex("91"), d[::2])  # no output (LED) report
        self.assertEqual(len(report()), keyboard.REPORT_LENGTH)

    def test_text_presses_and_releases_each_key(self):
        self.assertEqual(reports("/a"), [report(0, 0x38), RELEASE, report(0, 0x04), RELEASE])

    def test_repeated_letters_are_released_in_between(self):
        r = reports("ll")
        self.assertEqual(r, [report(0, 0x0F), RELEASE, report(0, 0x0F), RELEASE])

    def test_shifted_characters_press_shift_first(self):
        self.assertEqual(reports("A"), [report(SHIFT), report(SHIFT, 0x04), report(SHIFT), RELEASE])
        self.assertEqual(reports("?")[1], report(SHIFT, 0x38))

    def test_named_keys_and_chords(self):
        self.assertEqual(reports("{enter}"), [report(0, 0x28), RELEASE])
        self.assertEqual(reports("{ctrl+a}"), [report(CTRL), report(CTRL, 0x04), report(CTRL), RELEASE])
        self.assertEqual(reports("{CTRL + Enter}")[1], report(CTRL, 0x28))
        self.assertEqual(reports("{shift}"), [report(SHIFT), RELEASE])
        self.assertEqual(reports("{f5}")[0], report(0, 0x3E))

    def test_wait_and_escaped_brace(self):
        steps = compile_macro("{wait 150}{{")
        self.assertEqual(steps[0], Step(wait=0.15))
        self.assertEqual(steps[2].report, report(SHIFT, 0x2F))

    def test_errors(self):
        for bad in ("", "{enter", "{nope}", "{ctrl+}", "é", "{wait 99999}", "x" * 501):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                compile_macro(bad)

    def test_chat_opens_replaces_and_sends(self):
        self.assertEqual(keyboard.chat("/hideout"), "{enter}{ctrl+a}/hideout{enter}")
        self.assertEqual(keyboard.chat("{x}"), "{enter}{ctrl+a}{{x}{enter}")
        compile_macro(keyboard.chat("{x}"))


class MacrosTest(unittest.TestCase):
    def test_defaults_are_valid_and_expanded(self):
        profiles = macros.defaults()
        self.assertEqual([p["id"] for p in profiles], ["poe1", "poe2"])
        hideout = macros.find(profiles, "poe1", "hideout")
        self.assertEqual(hideout["keys"], "{enter}{ctrl+a}/hideout{enter}")
        self.assertEqual(macros.find(profiles, "poe2", "price")["keys"], "{ctrl+d}")
        self.assertTrue(macros.find(profiles, "poe1", "exit")["confirm"])

    def test_validation(self):
        ok = {"id": "x", "label": "X", "chat": "/x"}
        for bad in (
            [],
            [{"id": "p", "name": "P", "macros": [{"id": "x", "label": "X"}]}],                       # no chat/keys
            [{"id": "p", "name": "P", "macros": [{**ok, "keys": "{enter}"}]}],                      # both
            [{"id": "p", "name": "P", "macros": [{**ok, "chat": None, "keys": "{bogus}"}]}],        # bad macro
            [{"id": "P!", "name": "P", "macros": [ok]}],                                            # bad id
            [{"id": "p", "name": "P", "macros": [ok, ok]}],                                         # duplicate macro
            [{"id": "p", "name": "P", "macros": [ok]}, {"id": "p", "name": "Q", "macros": [ok]}],   # duplicate profile
        ):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                macros.validate(bad)

    def test_find_unknown(self):
        with self.assertRaises(ValueError):
            macros.find(macros.defaults(), "poe1", "nope")


class WriterTest(unittest.TestCase):
    def test_types_every_report_in_order(self):
        with tempfile.TemporaryDirectory() as d:
            fifo = os.path.join(d, "hidg")
            os.mkfifo(fifo)
            rfd = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
            try:
                result = asyncio.run(self._type(fifo))
                data = os.read(rfd, 4096)
            finally:
                os.close(rfd)
        self.assertEqual(result, ("t", None))
        self.assertEqual(data, b"".join(reports("ab")))

    async def _type(self, path):
        w = keyboard.KeyboardWriter(path=path)
        task = asyncio.create_task(w.run())
        done = asyncio.get_running_loop().create_future()
        w.submit("t", compile_macro("ab"), lambda name, err: done.set_result((name, err)))
        try:
            return await asyncio.wait_for(done, 5)
        finally:
            task.cancel()

    def test_no_device(self):
        async def go():
            w = keyboard.KeyboardWriter()
            with self.assertRaises(ValueError):
                w.submit("t", compile_macro("a"))
        asyncio.run(go())


if __name__ == "__main__":
    unittest.main()
