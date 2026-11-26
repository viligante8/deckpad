"""The Mac-side companion: live Mac stats on the Deck's screen, pushed over the USB cable.

`deckpad companion` runs on the Mac (stdlib only, no sudo, no extra permissions). Every
couple of seconds it reads the Mac's CPU, memory, battery, thermal state, frontmost app,
network throughput and Moonlight's stream settings, and pushes them to the Deck's
companion view as cards (see deckpad.screen).

It talks to the daemon over the USB network link (http://192.168.77.1:8765) and falls back
to an SSH tunnel on localhost.

The parsers are plain functions over the commands' text, so they're tested without a Mac.
"""

from __future__ import annotations

import json
import logging
import plistlib
import re
import subprocess
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field

from . import usbnet

log = logging.getLogger(__name__)

DEFAULT_URLS = (f"http://{usbnet.ADDRESS}:8765", "http://127.0.0.1:8765")
MOONLIGHT_DOMAIN = "com.moonlight-stream.Moonlight"


# ---- parsers ---------------------------------------------------------------------------------

def parse_cpu(top: str) -> float | None:
    """Busy % from `top -l 2 -n 0`: the last sample (the first one counts since boot)."""
    idle = re.findall(r"CPU usage:.*?([\d.]+)% idle", top)
    return round(100.0 - float(idle[-1]), 1) if idle else None


def parse_load(top: str) -> float | None:
    m = re.findall(r"Load Avg: ([\d.]+)", top)
    return float(m[-1]) if m else None


def parse_memory_free(text: str) -> int | None:
    """`memory_pressure -Q` -> free % (macOS's own measure, which counts reclaimable memory)."""
    m = re.search(r"free percentage: (\d+)%", text)
    return int(m.group(1)) if m else None


def parse_battery(text: str) -> dict | None:
    """`pmset -g batt` -> {percent, state, remaining, source}; None on a Mac without a battery."""
    m = re.search(r"\t(\d+)%; ([^;]+);\s*(\d+:\d+)?", text)
    if not m:
        return None
    src = re.search(r"drawing from '([^']+)'", text)
    remaining = m.group(3)
    return {"percent": int(m.group(1)), "state": m.group(2).strip(), "remaining": remaining,
            "source": src.group(1) if src else None}


def parse_thermal(text: str) -> str:
    """`pmset -g therm` -> 'nominal', or what macOS reports when it throttles."""
    limit = re.search(r"CPU_Speed_Limit\s*=\s*(\d+)", text)
    if limit and int(limit.group(1)) < 100:
        return f"CPU limited to {limit.group(1)}%"
    level = re.search(r"(?:thermal|performance) warning level (?:set to|is) (\w+)", text, re.I)
    if level and level.group(1).lower() not in ("0", "nominal"):
        return f"warning: {level.group(1)}"
    return "nominal"


def parse_front_app(text: str) -> str | None:
    m = re.search(r'"LSDisplayName"="([^"]*)"', text)
    return m.group(1) if m else None


def parse_interface(route: str) -> str | None:
    m = re.search(r"interface: (\S+)", route)
    return m.group(1) if m else None


def parse_netstat_bytes(text: str, iface: str) -> tuple[int, int] | None:
    """`netstat -ibn -I <iface>` -> (bytes in, bytes out) from the <Link#> row."""
    for line in text.splitlines():
        cols = line.split()
        if len(cols) >= 10 and cols[0] == iface and cols[2].startswith("<Link#"):
            try:
                return int(cols[6]), int(cols[9])
            except ValueError:
                return None
    return None


def moonlight_settings(prefs: dict) -> dict | None:
    """Stream settings from Moonlight's preferences (what it streams at, not live stats)."""
    if not prefs:
        return None
    w, h, fps, kbps = prefs.get("width"), prefs.get("height"), prefs.get("fps"), prefs.get("bitrate")
    return {"resolution": f"{w}×{h}" if w and h else None, "fps": fps,
            "mbps": round(kbps / 1000, 1) if isinstance(kbps, (int, float)) else None,
            "hdr": bool(prefs.get("hdr")), "yuv444": bool(prefs.get("yuv444"))}


# ---- collecting ------------------------------------------------------------------------------

def _run(*cmd: str, timeout: float = 5) -> str:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout).stdout
    except (OSError, subprocess.SubprocessError):
        return ""


def _running(name: str) -> bool:
    return bool(_run("pgrep", "-x", name).strip())


@dataclass
class Collector:
    """Reads the Mac once per call to `sample()`. Keeps the previous byte counters for rates."""

    _net: tuple[float, str, int, int] | None = None
    _moonlight_prefs: tuple[float, dict] = field(default_factory=lambda: (0.0, {}))

    def _throughput(self) -> dict | None:
        iface = parse_interface(_run("route", "-n", "get", "default"))
        if not iface:
            return None
        counts = parse_netstat_bytes(_run("netstat", "-ibn", "-I", iface), iface)
        if counts is None:
            return None
        now, prev = time.monotonic(), self._net
        self._net = (now, iface, *counts)
        if not prev or prev[1] != iface or now <= prev[0]:
            return {"iface": iface, "down_mbps": None, "up_mbps": None}
        dt = now - prev[0]
        return {"iface": iface,
                "down_mbps": round(max(0, counts[0] - prev[2]) * 8 / dt / 1e6, 1),
                "up_mbps": round(max(0, counts[1] - prev[3]) * 8 / dt / 1e6, 1)}

    def _moonlight(self) -> dict:
        running = _running("Moonlight")
        t, prefs = self._moonlight_prefs
        if time.monotonic() - t > 30:  # settings rarely change; don't re-export every tick
            raw = subprocess.run(["defaults", "export", MOONLIGHT_DOMAIN, "-"], capture_output=True)
            try:
                prefs = plistlib.loads(raw.stdout) if raw.returncode == 0 and raw.stdout else {}
            except plistlib.InvalidFileException:
                prefs = {}
            self._moonlight_prefs = (time.monotonic(), prefs)
        return {"running": running, "settings": moonlight_settings(prefs)}

    def sample(self) -> dict:
        top = _run("top", "-l", "2", "-n", "0", "-s", "1")
        front = _run("lsappinfo", "info", "-only", "name", _run("lsappinfo", "front").strip() or "-")
        return {
            "cpu": parse_cpu(top),
            "load": parse_load(top),
            "memory_free": parse_memory_free(_run("memory_pressure", "-Q")),
            "battery": parse_battery(_run("pmset", "-g", "batt")),
            "thermal": parse_thermal(_run("pmset", "-g", "therm")),
            "front_app": parse_front_app(front),
            "net": self._throughput(),
            "moonlight": self._moonlight(),
            "time": time.time(),
        }


# ---- cards -----------------------------------------------------------------------------------

def _fmt(v, suffix: str = "", digits: int = 0) -> str:
    return "–" if v is None else f"{v:.{digits}f}{suffix}"


def cards(s: dict) -> list[dict]:
    """Turn a sample into the companion view's cards."""
    out = []
    cpu = s.get("cpu")
    out.append({"label": "Mac CPU", "value": _fmt(cpu, "%"), "sub": f"load {_fmt(s.get('load'), '', 2)}",
                "tone": "bad" if cpu is not None and cpu > 90 else "warn" if cpu is not None and cpu > 70 else None})
    free = s.get("memory_free")
    out.append({"label": "Memory free", "value": _fmt(free, "%"), "sub": "macOS memory pressure",
                "tone": "bad" if free is not None and free < 10 else "warn" if free is not None and free < 25 else None})
    b = s.get("battery")
    if b:
        sub = b["state"] + (f" · {b['remaining']} left" if b.get("remaining") and b["state"] == "discharging" else "")
        low = b["state"] == "discharging" and b["percent"] <= 20
        out.append({"label": "Mac battery", "value": f"{b['percent']}%", "sub": sub,
                    "tone": "bad" if low and b["percent"] <= 10 else "warn" if low else None})
    thermal = s.get("thermal") or "–"
    out.append({"label": "Thermals", "value": "OK" if thermal == "nominal" else "Hot", "sub": thermal,
                "tone": None if thermal == "nominal" else "warn"})
    n = s.get("net")
    if n:
        out.append({"label": "Network ↓", "value": _fmt(n.get("down_mbps"), " Mb/s", 1), "sub": f"{n['iface']} · ↑ {_fmt(n.get('up_mbps'), ' Mb/s', 1)}"})
    m = s.get("moonlight") or {}
    st = m.get("settings")
    if m.get("running"):
        streaming = (s.get("front_app") == "Moonlight")
        detail = (f"{st['resolution']} @ {st['fps']} · {_fmt(st['mbps'], ' Mb/s', 0)}" if st else "")
        out.append({"label": "Moonlight", "value": "In front" if streaming else "Running", "sub": detail,
                    "tone": "good" if streaming else None})
    else:
        out.append({"label": "Moonlight", "value": "Not running",
                    "sub": f"set to {st['resolution']} @ {st['fps']}" if st and st.get("resolution") else ""})
    out.append({"label": "Front app", "value": s.get("front_app") or "–", "sub": ""})
    out.append({"label": "Mac time", "value": time.strftime("%H:%M", time.localtime(s.get("time") or time.time())), "sub": ""})
    return out


# ---- pushing ---------------------------------------------------------------------------------

def push(base: str, payload: dict, timeout: float = 2) -> dict:
    req = urllib.request.Request(f"{base}/api/screen", data=json.dumps(payload).encode(), method="POST",
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read())


def find_daemon(urls=DEFAULT_URLS) -> str | None:
    for base in urls:
        try:
            with urllib.request.urlopen(f"{base}/api/info", timeout=1.5) as r:
                if r.status == 200:
                    return base
        except (urllib.error.URLError, OSError, ValueError):
            continue
    return None


def run(urls=DEFAULT_URLS, interval: float = 2.0, once: bool = False, focus: bool = True) -> None:
    collector = Collector()
    collector.sample()  # prime the network counters
    base, first = None, True
    while True:
        if base is None:
            base = find_daemon(urls)
            if base is None:
                log.warning("no DeckPad daemon at %s; retrying", " or ".join(urls))
                if once:
                    raise SystemExit(1)
                time.sleep(5)
                continue
            log.info("pushing Mac stats to %s", base)
        sample = collector.sample()
        payload = {"title": "Mac", "cards": cards(sample), "text": None, "url": None,
                   "host": {"front_app": sample.get("front_app")}}  # guards the macro buttons
        if not (first and focus):
            payload["focus"] = False  # don't keep yanking the Deck back to this view
        try:
            push(base, payload)
            first = False
        except (urllib.error.URLError, OSError, ValueError) as e:
            log.warning("push to %s failed: %s", base, e)
            base = None
        if once:
            return
        time.sleep(max(0.0, interval - 1.0))  # `top` already took about a second
