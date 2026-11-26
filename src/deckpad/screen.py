"""What the Deck's own screen shows in controller mode, and what the host may push to it.

The screen app (`deckpad screen`) renders `web/screen.html`, which has three views:

- ``status``: is the host connected over USB, plus battery, temperatures and so on
- ``inputs``: a live drawing of every control
- ``keys``: macro buttons that type into the host through the USB keyboard (deckpad.macros)
- ``companion``: content the host pushed: a web page (``url``), a grid of ``cards``,
  or plain ``text``, with an optional ``title``

The host pushes with ``POST /api/screen`` (JSON) or a ``{"t": "screen", ...}`` WebSocket
command. Fields not given keep their value; ``"clear": true`` empties the companion view.
Pushing companion content switches to the companion view unless ``"view"`` says otherwise
or ``"focus": false`` (what a helper that refreshes every few seconds sends after its first push).

``"buttons": {"R4": "price"}`` lends Deck buttons to the companion page: while it's pushed, those
buttons don't reach the host as gamepad buttons; pressing one sends the page the action
(``{"t": "action", ...}`` to the screen, which hands it to the page). A game pack uses this for a
price-check button.
"""

from __future__ import annotations

import re
from urllib.parse import urlsplit

from .gamepad import BUTTON_ORDER

VIEWS = ("status", "inputs", "keys", "companion")
MAX_CARDS = 24
MAX_TEXT = 4000
MAX_SHORT = 200
# STEAM and QAM belong to SteamOS; touches and stick touches aren't presses.
LENDABLE = tuple(b for b in BUTTON_ORDER if b not in ("STEAM", "QAM") and not b.endswith("_TOUCH"))
_ACTION = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")


def initial() -> dict:
    return {"view": "status", "companion": empty_companion(), "rev": 0}


def empty_companion() -> dict:
    return {"title": None, "url": None, "cards": [], "text": None, "buttons": {}}


def _short(v, field: str, limit: int = MAX_SHORT) -> str | None:
    if v is None:
        return None
    if not isinstance(v, (str, int, float)) or isinstance(v, bool):
        raise ValueError(f"{field} must be a string or number")
    s = str(v)
    if len(s) > limit:
        raise ValueError(f"{field} is longer than {limit} characters")
    return s


def _url(v) -> str | None:
    if v is None or v == "":
        return None
    if not isinstance(v, str) or len(v) > 2000:
        raise ValueError("url must be a string of at most 2000 characters")
    if urlsplit(v).scheme not in ("http", "https"):
        raise ValueError("url must start with http:// or https://")
    return v


def _cards(v) -> list[dict]:
    if not isinstance(v, list):
        raise ValueError("cards must be a list")
    if len(v) > MAX_CARDS:
        raise ValueError(f"at most {MAX_CARDS} cards")
    out = []
    for i, c in enumerate(v):
        if not isinstance(c, dict):
            raise ValueError(f"card {i} must be an object")
        out.append({
            "label": _short(c.get("label"), f"cards[{i}].label") or "",
            "value": _short(c.get("value"), f"cards[{i}].value") or "",
            "sub": _short(c.get("sub"), f"cards[{i}].sub"),
            "tone": c.get("tone") if c.get("tone") in ("good", "warn", "bad") else None,
        })
    return out


def _buttons(v) -> dict[str, str]:
    if v is None:
        return {}
    if not isinstance(v, dict) or len(v) > 8:
        raise ValueError("buttons must be an object of at most 8 button: action pairs")
    out = {}
    for button, action in v.items():
        if button not in LENDABLE:
            raise ValueError(f"buttons: {button!r} isn't one of {', '.join(LENDABLE)}")
        if not isinstance(action, str) or not _ACTION.match(action):
            raise ValueError(f"buttons: action {action!r}: use 1-32 lowercase letters, digits, - or _")
        out[button] = action
    return out


def apply(state: dict, cmd: dict) -> dict:
    """Return the new screen state after a push. Raises ValueError on bad input."""
    if not isinstance(cmd, dict):
        raise ValueError("expected a JSON object")
    companion = empty_companion() if cmd.get("clear") else dict(state["companion"])
    pushed = False
    if "title" in cmd:
        companion["title"] = _short(cmd["title"], "title")
        pushed = True
    if "url" in cmd:
        companion["url"] = _url(cmd["url"])
        pushed = True
    if "cards" in cmd:
        companion["cards"] = _cards(cmd["cards"])
        pushed = True
    if "text" in cmd:
        companion["text"] = _short(cmd["text"], "text", MAX_TEXT)
        pushed = True
    if "buttons" in cmd:
        companion["buttons"] = _buttons(cmd["buttons"])

    view = state["view"]
    if "view" in cmd:
        if cmd["view"] not in VIEWS:
            raise ValueError(f"view must be one of {VIEWS}")
        view = cmd["view"]
    elif pushed and cmd.get("focus", True) is not False:
        view = "companion"
    return {"view": view, "companion": companion, "rev": state["rev"] + 1}
