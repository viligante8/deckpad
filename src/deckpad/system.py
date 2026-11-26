"""Deck system readings for the test bed: battery, temperatures, fan, Wi-Fi."""

from __future__ import annotations

import os
import platform
import socket
from pathlib import Path

_SYS = Path("/sys/class")


def _read(path: Path) -> str | None:
    try:
        return path.read_text().strip()
    except OSError:
        return None


def _num(path: Path, scale: float = 1.0) -> float | None:
    v = _read(path)
    try:
        return round(int(v) * scale, 2) if v is not None else None
    except ValueError:
        return None


def _hwmon() -> dict[str, Path]:
    found = {}
    for d in _SYS.glob("hwmon/hwmon*"):
        name = _read(d / "name")
        if name:
            found.setdefault(name, d)
    return found


def _battery() -> dict | None:
    bats = sorted(_SYS.glob("power_supply/BAT*"))
    if not bats:
        return None
    b = bats[0]
    volts = _num(b / "voltage_now", 1e-6)
    amps = _num(b / "current_now", 1e-6)
    full, design = _num(b / "charge_full"), _num(b / "charge_full_design")
    return {
        "percent": _num(b / "capacity"),
        "status": _read(b / "status"),
        "volts": volts,
        "watts": round(volts * amps, 2) if volts is not None and amps is not None else None,
        "health": round(full / design * 100, 1) if full and design else None,
    }


def _wifi() -> dict | None:
    try:
        lines = Path("/proc/net/wireless").read_text().splitlines()[2:]
    except OSError:
        return None
    for line in lines:
        iface, _, rest = line.partition(":")
        parts = rest.split()
        if len(parts) >= 3:
            return {"iface": iface.strip(), "link": float(parts[1].rstrip(".")),
                    "dbm": float(parts[2].rstrip("."))}
    return None


def stats() -> dict:
    hw = _hwmon()
    cpu, gpu, deck = hw.get("k10temp"), hw.get("amdgpu"), hw.get("steamdeck_hwmon") or hw.get("jupiter")
    load1 = os.getloadavg()[0] if hasattr(os, "getloadavg") else None
    return {
        "battery": _battery(),
        "cpu_temp": _num(cpu / "temp1_input", 1e-3) if cpu else None,
        "gpu_temp": _num(gpu / "temp1_input", 1e-3) if gpu else None,
        "gpu_watts": _num(gpu / "power1_input", 1e-6) or _num(gpu / "power1_average", 1e-6) if gpu else None,
        "gpu_mhz": _num(gpu / "freq1_input", 1e-6) if gpu else None,
        "fan_rpm": _num(deck / "fan1_input") if deck else None,
        "wifi": _wifi(),
        "load": round(load1, 2) if load1 is not None else None,
        "uptime": _num_uptime(),
    }


def _num_uptime() -> float | None:
    v = _read(Path("/proc/uptime"))
    return float(v.split()[0]) if v else None


def host() -> dict:
    osr = {}
    try:
        for line in Path("/etc/os-release").read_text().splitlines():
            k, _, v = line.partition("=")
            osr[k] = v.strip('"')
    except OSError:
        pass
    return {
        "hostname": socket.gethostname(),
        "kernel": platform.release(),
        "os": osr.get("PRETTY_NAME"),
        "os_version": osr.get("VERSION_ID"),
        "os_build": osr.get("BUILD_ID"),
        "python": platform.python_version(),
    }
