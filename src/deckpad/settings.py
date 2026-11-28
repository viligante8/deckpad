"""Settings the daemon keeps across restarts: the Bluetooth mode, the paired Bluetooth hosts,
and the macro buttons (custom profiles, None for the defaults, and the profile shown).

Root (the installed daemon) keeps them in /var/lib/deckpad, which survives SteamOS updates;
a development daemon run as the deck user keeps its own in ~/.local/state/deckpad.
"""

from __future__ import annotations

import json
import logging
import os
from pathlib import Path

log = logging.getLogger(__name__)

SYSTEM_DIR = Path("/var/lib/deckpad")
BLE_MODES = ("off", "auto", "on")
DEFAULTS = {"ble": "off", "ble_hosts": [], "macros": None, "macro_profile": None, "bridge_when": "app", "nav_button": "L5", "button_actions": None}


def default_path() -> Path:
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        return SYSTEM_DIR / "settings.json"
    state = os.environ.get("XDG_STATE_HOME") or str(Path.home() / ".local" / "state")
    return Path(state) / "deckpad" / "settings.json"


class Settings:
    def __init__(self, path: Path | None = None):
        self.path = path or default_path()
        self.data = dict(DEFAULTS)
        try:
            loaded = json.loads(self.path.read_text())
            if isinstance(loaded, dict):
                self.data.update(loaded)
        except FileNotFoundError:
            pass
        except (OSError, ValueError) as e:
            log.warning("ignoring %s: %s", self.path, e)
        if self.data.get("ble") not in BLE_MODES:
            self.data["ble"] = DEFAULTS["ble"]
        if not isinstance(self.data.get("ble_hosts"), list):
            self.data["ble_hosts"] = []

    def __getitem__(self, key: str):
        return self.data[key]

    def update(self, **values) -> None:
        self.data.update(values)
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_name(f".{self.path.name}.new")
            tmp.write_text(json.dumps(self.data, indent=2) + "\n")
            tmp.replace(self.path)
        except OSError as e:
            log.warning("could not save %s: %s", self.path, e)
