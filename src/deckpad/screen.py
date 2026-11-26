"""What the Deck's own screen shows in controller mode, and what the host may push to it.

The screen app (`deckpad screen`) renders `web/screen.html`, which has three views:

- ``status``: is the host connected over USB, plus battery, temperatures and so on
- ``inputs``: a live drawing of every control
- ``companion``: content the host pushed: a web page (``url``), a grid of ``cards``,
  or plain ``text``, with an optional ``title``

The host pushes with ``POST /api/screen`` (JSON) or a ``{"t": "screen", ...}`` WebSocket
command. Fields not given keep their value; ``"clear": true`` empties the companion view.
Pushing companion content switches to the companion view unless ``"view"`` says otherwise
or ``"focus": false`` (what a helper that refreshes every few seconds sends after its first push).
"""

from __future__ import annotations

from urllib.parse import urlsplit

VIEWS = ("status", "inputs", "companion")
MAX_CARDS = 24
MAX_TEXT = 4000
MAX_SHORT = 200


def initial() -> dict:
    return {"view": "status", "companion": empty_companion(), "rev": 0}


def empty_companion() -> dict:
    return {"title": None, "url": None, "cards": [], "text": None}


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

    view = state["view"]
    if "view" in cmd:
        if cmd["view"] not in VIEWS:
            raise ValueError(f"view must be one of {VIEWS}")
        view = cmd["view"]
    elif pushed and cmd.get("focus", True) is not False:
        view = "companion"
    return {"view": view, "companion": companion, "rev": state["rev"] + 1}
