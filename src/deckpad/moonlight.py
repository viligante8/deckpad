"""Teach Moonlight (on the Mac) that DeckPad is a gamepad.

Moonlight only uses devices SDL recognises as game controllers, and SDL doesn't know
DeckPad, so out of the box Moonlight ignores it. Moonlight keeps custom SDL mappings in its
settings (QSettings array ``gcmapping`` with ``guid`` and ``mapping`` keys, read at launch and
applied after its downloaded gamecontrollerdb), so DeckPad's mapping goes there.

This runs on the Mac, not the Deck.
"""

from __future__ import annotations

import plistlib
import subprocess
import sys

from . import gamepad

DOMAIN = "com.moonlight-stream.Moonlight"
ARRAY = "gcmapping"


def split(mapping_line: str) -> tuple[str, str]:
    """'guid,name,a:b0,...' -> (guid, 'name,a:b0,...'): the two values Moonlight stores."""
    guid, _, rest = mapping_line.partition(",")
    return guid, rest


def read_mappings(prefs: dict) -> list[dict]:
    """The saved mappings from Moonlight's settings, in order (QSettings arrays count from 1)."""
    out = []
    for i in range(1, int(prefs.get(f"{ARRAY}.size", 0)) + 1):
        guid, mapping = prefs.get(f"{ARRAY}.{i}.guid"), prefs.get(f"{ARRAY}.{i}.mapping")
        if guid and mapping:
            out.append({"guid": guid, "mapping": mapping})
    return out


def with_mapping(mappings: list[dict], guid: str, mapping: str) -> list[dict]:
    """Replace the entry for `guid` (case-insensitive, as SDL compares GUIDs), or append one."""
    kept = [m for m in mappings if m["guid"].lower() != guid.lower()]
    return [*kept, {"guid": guid, "mapping": mapping}]


def settings_keys(mappings: list[dict]) -> dict[str, str | int]:
    keys: dict[str, str | int] = {f"{ARRAY}.size": len(mappings)}
    for i, m in enumerate(mappings, 1):
        keys[f"{ARRAY}.{i}.guid"] = m["guid"]
        keys[f"{ARRAY}.{i}.mapping"] = m["mapping"]
    return keys


def _prefs() -> dict:
    r = subprocess.run(["defaults", "export", DOMAIN, "-"], capture_output=True)
    return plistlib.loads(r.stdout) if r.returncode == 0 and r.stdout else {}


def _running() -> bool:
    return subprocess.run(["pgrep", "-x", "Moonlight"], capture_output=True).returncode == 0


def install() -> str:
    if sys.platform != "darwin":
        raise RuntimeError("this sets up Moonlight on macOS (the mapping is only verified there)")
    if _running():
        # Moonlight rewrites the whole array from memory when it saves, which would undo this.
        raise RuntimeError("quit Moonlight first, then run this again")
    guid, mapping = split(gamepad.sdl_mapping())
    prefs = _prefs()
    mappings = with_mapping(read_mappings(prefs), guid, mapping)
    for key, value in settings_keys(mappings).items():
        kind = "-int" if isinstance(value, int) else "-string"
        subprocess.run(["defaults", "write", DOMAIN, key, kind, str(value)], check=True)
    # Drop leftovers past the new end (only if older duplicates of our GUID were merged).
    for i in range(len(mappings) + 1, int(prefs.get(f"{ARRAY}.size", 0)) + 1):
        for k in ("guid", "mapping"):
            subprocess.run(["defaults", "delete", DOMAIN, f"{ARRAY}.{i}.{k}"], capture_output=True)
    return f"Moonlight now knows DeckPad ({guid}). Start Moonlight; DeckPad shows up as a gamepad."
