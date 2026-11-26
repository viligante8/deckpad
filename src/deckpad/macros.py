"""Macro buttons for the Deck's screen: profiles of labelled keyboard macros.

A profile is a named page of buttons (``PoE 1``, ``PoE 2``). Each macro has a ``label``, an
optional ``sub`` line, and either ``chat`` (a chat line: open chat, replace its text, send) or
``keys`` (raw macro text, see deckpad.keyboard). ``confirm`` makes the button ask for a second
tap; ``tone`` colours it.

The defaults below are Path of Exile's. Profiles can be replaced with ``POST /api/macros``
(``{"profiles": [...]}``, or ``{"reset": true}`` for the defaults) and are kept in the settings.

Path of Exile notes: Enter opens chat and Ctrl+A selects whatever is already typed, so a chat
macro always sends exactly its own line. Trade is asynchronous now (merchant tabs, the currency
exchange), so there are no whisper macros.
"""

from __future__ import annotations

import re

from . import keyboard

MAX_PROFILES = 8
MAX_MACROS = 24
TONES = ("good", "warn", "bad")

DEFAULT_PROFILES = [
    {"id": "poe1", "name": "PoE 1", "macros": [
        {"id": "hideout", "label": "Hideout", "chat": "/hideout", "tone": "good"},
        {"id": "kingsmarch", "label": "Kingsmarch", "chat": "/kingsmarch"},
        {"id": "menagerie", "label": "Menagerie", "chat": "/menagerie"},
        {"id": "delve", "label": "Delve", "chat": "/delve"},
        {"id": "price", "label": "Price check", "sub": "Awakened PoE Trade · Ctrl+D", "keys": "{ctrl+d}", "tone": "warn"},
        {"id": "remaining", "label": "Remaining", "sub": "monsters left", "chat": "/remaining"},
        {"id": "passives", "label": "Passives", "sub": "quest points", "chat": "/passives"},
        {"id": "deaths", "label": "Deaths", "chat": "/deaths"},
        {"id": "played", "label": "Played", "chat": "/played"},
        {"id": "reset-xp", "label": "Reset XP/h", "sub": "/reset_xp", "chat": "/reset_xp"},
        {"id": "dnd", "label": "DND", "sub": "toggle", "chat": "/dnd"},
        {"id": "exit", "label": "Character select", "sub": "/exit", "chat": "/exit", "confirm": True, "tone": "bad"},
    ]},
    {"id": "poe2", "name": "PoE 2", "macros": [
        {"id": "hideout", "label": "Hideout", "chat": "/hideout", "tone": "good"},
        {"id": "price", "label": "Price check", "sub": "Exiled Exchange 2 · Ctrl+D", "keys": "{ctrl+d}", "tone": "warn"},
        {"id": "deaths", "label": "Deaths", "chat": "/deaths"},
        {"id": "played", "label": "Played", "chat": "/played"},
        {"id": "dnd", "label": "DND", "sub": "toggle", "chat": "/dnd"},
        {"id": "exit", "label": "Character select", "sub": "/exit", "chat": "/exit", "confirm": True, "tone": "bad"},
    ]},
]


def _text(v, field: str, limit: int, required: bool = False) -> str | None:
    if v is None or v == "":
        if required:
            raise ValueError(f"{field} is required")
        return None
    if not isinstance(v, str) or len(v) > limit:
        raise ValueError(f"{field} must be a string of at most {limit} characters")
    return v


def _id(v, field: str) -> str:
    if not isinstance(v, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,31}", v):
        raise ValueError(f"{field} must be 1-32 lowercase letters, digits, - or _")
    return v


def _macro(m, where: str) -> dict:
    if not isinstance(m, dict):
        raise ValueError(f"{where} must be an object")
    chat, keys = m.get("chat"), m.get("keys")
    if (chat is None) == (keys is None):
        raise ValueError(f"{where} needs exactly one of chat or keys")
    source = keyboard.chat(_text(chat, f"{where}.chat", 200, True)) if chat is not None \
        else _text(keys, f"{where}.keys", keyboard.MAX_MACRO, True)
    keyboard.compile_macro(source)  # raises on a bad macro
    out = {"id": _id(m.get("id"), f"{where}.id"), "label": _text(m.get("label"), f"{where}.label", 40, True),
           "sub": _text(m.get("sub"), f"{where}.sub", 60), "tone": m.get("tone") if m.get("tone") in TONES else None,
           "confirm": bool(m.get("confirm")), "keys": source}
    if chat is not None:
        out["chat"] = chat
    return out


def validate(profiles) -> list[dict]:
    """Checked, normalised profiles: every macro gets its full ``keys``. Raises ValueError."""
    if not isinstance(profiles, list) or not 1 <= len(profiles) <= MAX_PROFILES:
        raise ValueError(f"profiles must be a list of 1-{MAX_PROFILES} profiles")
    out, seen = [], set()
    for i, p in enumerate(profiles):
        if not isinstance(p, dict):
            raise ValueError(f"profiles[{i}] must be an object")
        pid = _id(p.get("id"), f"profiles[{i}].id")
        if pid in seen:
            raise ValueError(f"duplicate profile id {pid!r}")
        seen.add(pid)
        macros = p.get("macros")
        if not isinstance(macros, list) or len(macros) > MAX_MACROS:
            raise ValueError(f"profiles[{i}].macros must be a list of at most {MAX_MACROS}")
        ms = [_macro(m, f"profiles[{i}].macros[{j}]") for j, m in enumerate(macros)]
        ids = [m["id"] for m in ms]
        if len(set(ids)) != len(ids):
            raise ValueError(f"profiles[{i}] has duplicate macro ids")
        out.append({"id": pid, "name": _text(p.get("name"), f"profiles[{i}].name", 24, True), "macros": ms})
    return out


def defaults() -> list[dict]:
    return validate(DEFAULT_PROFILES)


def find(profiles: list[dict], profile: str, macro: str) -> dict:
    for p in profiles:
        if p["id"] == profile:
            for m in p["macros"]:
                if m["id"] == macro:
                    return m
    raise ValueError(f"no macro {profile}/{macro}")
