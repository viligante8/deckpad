"""A USB keyboard next to the gamepad, so the Deck's screen can type into the host.

The gadget carries a second HID function: a boot keyboard (8-byte reports, no LEDs). Macro
buttons on the Deck's screen type through it; on a Mac running Moonlight the keystrokes go on
to the streamed game, e.g. ``{enter}/hideout{enter}`` into Path of Exile's chat.

Macros are text with ``{...}`` keys, like AutoHotkey's Send:

- plain characters are typed as on a US layout (``/hideout``, ``ty, gl!``)
- ``{enter}``, ``{esc}``, ``{home}``, ``{f5}``, ... press and release one key
- ``{ctrl+a}``, ``{ctrl+shift+enter}``: a chord (modifiers ctrl, shift, alt, gui)
- ``{wait 150}``: pause, in milliseconds
- ``{{`` types a literal ``{``

The host's keyboard layout decides what a key means, so macros assume US (or a layout that
puts the same characters on the same keys).
"""

from __future__ import annotations

import asyncio
import errno
import logging
import os
import re
import time
from dataclasses import dataclass, field

log = logging.getLogger(__name__)

# Boot keyboard (HID 1.11 appendix B) without the LED output report: nothing reads /dev/hidgN
# for host-to-device reports, so we don't ask the host for them.
DESCRIPTOR = bytes.fromhex(
    "05 01 09 06 a1 01"                                     # Generic Desktop / Keyboard, application
    " 05 07 19 e0 29 e7 15 00 25 01 75 01 95 08 81 02"      # 8 modifier bits
    " 95 01 75 08 81 01"                                    # reserved byte
    " 95 06 75 08 15 00 25 65 05 07 19 00 29 65 81 00"      # 6 key slots
    " c0"
)
REPORT_LENGTH = 8

MODIFIERS = {"ctrl": 0x01, "shift": 0x02, "alt": 0x04, "gui": 0x08, "cmd": 0x08, "win": 0x08,
             "rctrl": 0x10, "rshift": 0x20, "ralt": 0x40, "rgui": 0x80}

KEYS = {
    "enter": 0x28, "return": 0x28, "esc": 0x29, "escape": 0x29, "backspace": 0x2A, "tab": 0x2B,
    "space": 0x2C, "capslock": 0x39, "printscreen": 0x46, "scrolllock": 0x47, "pause": 0x48,
    "insert": 0x49, "home": 0x4A, "pageup": 0x4B, "delete": 0x4C, "del": 0x4C, "end": 0x4D,
    "pagedown": 0x4E, "right": 0x4F, "left": 0x50, "down": 0x51, "up": 0x52,
    **{f"f{n}": 0x3A + n - 1 for n in range(1, 13)},
    **{chr(c): 0x04 + c - ord("a") for c in range(ord("a"), ord("z") + 1)},
    **{str(n): 0x1E + n - 1 for n in range(1, 10)}, "0": 0x27,
    "-": 0x2D, "=": 0x2E, "[": 0x2F, "]": 0x30, "\\": 0x31, ";": 0x33, "'": 0x34, "`": 0x35,
    ",": 0x36, ".": 0x37, "/": 0x38,
}

# Characters typed with shift on a US layout, and the key they're on.
SHIFTED = dict(zip('!@#$%^&*()_+{}|:"~<>?', "1234567890-=[]\\;'`,./"))

MAX_MACRO = 500        # characters of macro source
MAX_WAIT_MS = 5000
KEY_INTERVAL = 0.012   # between reports: the host sees every press and release, in order
WRITE_TIMEOUT = 0.5    # a host that doesn't collect a report this long isn't listening


@dataclass(frozen=True)
class Step:
    """One report to send, or a pause."""
    report: bytes | None = None
    wait: float = 0.0


def report(modifiers: int = 0, *keys: int) -> bytes:
    return bytes([modifiers, 0, *keys[:6]]) + bytes(6 - min(6, len(keys)))


RELEASE = report()


def keystroke(mods: int, *keys: int) -> list[Step]:
    """Press and release, the way a person types a chord: modifiers down first, then the key,
    key up, modifiers up, each its own report. A chord sent as one report and released as one
    left Ctrl stuck down on a PC behind Moonlight (the first chat macro worked, nothing after)."""
    if not mods:
        return [Step(report(0, *keys)), Step(RELEASE)]
    if not keys:
        return [Step(report(mods)), Step(RELEASE)]
    return [Step(report(mods)), Step(report(mods, *keys)), Step(report(mods)), Step(RELEASE)]


def _char(ch: str) -> tuple[int, int]:
    """(modifiers, usage) that types `ch` on a US layout."""
    if ch == " ":
        return 0, KEYS["space"]
    if ch == "\n":
        return 0, KEYS["enter"]
    if ch == "\t":
        return 0, KEYS["tab"]
    if "A" <= ch <= "Z":
        return MODIFIERS["shift"], KEYS[ch.lower()]
    if ch in SHIFTED:
        return MODIFIERS["shift"], KEYS[SHIFTED[ch]]
    if ch in KEYS and len(ch) == 1:
        return 0, KEYS[ch]
    raise ValueError(f"can't type {ch!r} (US keyboard, printable ASCII only)")


def _token(tok: str) -> list[Step]:
    name = tok.strip().lower()
    m = re.fullmatch(r"wait\s+(\d+)", name)
    if m:
        ms = int(m.group(1))
        if ms > MAX_WAIT_MS:
            raise ValueError(f"{{wait}} is at most {MAX_WAIT_MS} ms")
        return [Step(wait=ms / 1000)]
    parts = [p.strip() for p in name.split("+")]
    if not all(parts):
        raise ValueError(f"bad key {{{tok}}}")
    mods, keys = 0, []
    for p in parts:
        if p in MODIFIERS:
            mods |= MODIFIERS[p]
        elif p in KEYS:
            keys.append(KEYS[p])
        else:
            raise ValueError(f"unknown key {p!r} in {{{tok}}}")
    if len(keys) > 6:
        raise ValueError(f"at most 6 keys at once in {{{tok}}}")
    return keystroke(mods, *keys)


def compile_macro(src: str) -> list[Step]:
    """Macro text -> the reports (and pauses) that type it. Raises ValueError."""
    if not isinstance(src, str) or not src:
        raise ValueError("a macro must be a non-empty string")
    if len(src) > MAX_MACRO:
        raise ValueError(f"a macro is at most {MAX_MACRO} characters")
    steps: list[Step] = []
    i = 0
    while i < len(src):
        ch = src[i]
        if ch == "{":
            if src.startswith("{{", i):
                steps += keystroke(*_char("{"))
                i += 2
                continue
            end = src.find("}", i + 1)
            if end < 0:
                raise ValueError(f"unclosed {{ at position {i}")
            steps += _token(src[i + 1:end])
            i = end + 1
        else:
            steps += keystroke(*_char(ch))
            i += 1
    return steps


def chat(command: str) -> str:
    """A chat line as a macro: open chat, replace whatever is in it, send."""
    return "{enter}{ctrl+a}" + command.replace("{", "{{") + "{enter}"


@dataclass
class KeyboardWriter:
    """Types macros into /dev/hidgN, one at a time, every report delivered in order."""

    path: str | None = None
    queue_size: int = 4
    sent: int = 0
    last_error: str | None = None
    busy: str | None = None
    _queue: asyncio.Queue | None = field(default=None, repr=False)

    def status(self) -> dict:
        return {"device": self.path, "busy": self.busy, "queued": self._queue.qsize() if self._queue else 0,
                "sent": self.sent, "last_error": self.last_error}

    def submit(self, name: str, steps: list[Step], done=None) -> None:
        """Queue a macro. `done(name, error_or_None)` is called when it's typed or failed."""
        if self._queue is None:
            self._queue = asyncio.Queue(self.queue_size)
        if self.path is None:
            raise ValueError("no USB keyboard: is the USB gamepad on and the cable in?")
        try:
            self._queue.put_nowait((name, steps, done))
        except asyncio.QueueFull:
            raise ValueError("still typing the previous macros") from None

    async def run(self) -> None:
        if self._queue is None:
            self._queue = asyncio.Queue(self.queue_size)
        while True:
            name, steps, done = await self._queue.get()
            self.busy = name
            error = None
            try:
                await self._type(steps)
                self.sent += 1
                self.last_error = None
            except OSError as e:
                error = self.last_error = _describe(e)
                log.info("macro %s: %s", name, error)
            finally:
                self.busy = None
            if done:
                done(name, error)

    async def _type(self, steps: list[Step]) -> None:
        if self.path is None:
            raise OSError(errno.ENODEV, "no keyboard device")
        fd = os.open(self.path, os.O_WRONLY | os.O_NONBLOCK)
        try:
            for step in steps:
                if step.report is None:
                    await asyncio.sleep(step.wait)
                    continue
                try:
                    await _write(fd, step.report)
                except OSError:
                    try:  # never leave a key held down on the host
                        os.write(fd, RELEASE)
                    except OSError:
                        pass
                    raise
                await asyncio.sleep(KEY_INTERVAL)
        finally:
            os.close(fd)


async def _write(fd: int, data: bytes) -> None:
    deadline = time.monotonic() + WRITE_TIMEOUT
    while True:
        try:
            os.write(fd, data)
            return
        except BlockingIOError:
            if time.monotonic() > deadline:
                raise OSError(errno.ETIMEDOUT, "the host isn't reading the keyboard") from None
            await asyncio.sleep(0.004)


def _describe(e: OSError) -> str:
    if e.errno == errno.ESHUTDOWN:
        return "no USB host (cable out, or USB gamepad off)"
    if e.errno == errno.ETIMEDOUT:
        return "the host isn't reading the keyboard"
    return e.strerror or str(e)
