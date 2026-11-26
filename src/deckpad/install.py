"""Install DeckPad on the Deck as an appliance: up at boot, no sudo needed to use it.

`sudo deckpad install` (from a checkout) sets up:

- the code, root-owned, in /home/.deckpad. The root filesystem is read-only and /usr/local
  is on it, while /home survives SteamOS updates. Root-owned matters because the daemon
  runs as root: the deck user must not be able to change what it runs.
- /etc/systemd/system/deckpad.service, enabled: at boot it brings the USB gadget up
  (gamepad + network) and runs the daemon.
- a polkit rule that lets the deck user start, stop and restart that one unit, so the
  Game Mode screen app can start the daemon without sudo.
- a firewalld zone for the USB cable link (deckpad0): SteamOS's firewall rejects DHCP
  requests, so without it the Mac never gets an address on the link.
- with --dev, and only then, a sudoers rule for exactly one command: installing a new
  build from ~/deckpad (what scripts/deploy.sh does). That is root-equivalent by design,
  since it installs code that runs as root, so it's for development only. A plain
  `install` removes it again.

`/etc` lives in an overlay that SteamOS updates may reset, so rerun `deckpad install`
after an update if DeckPad stops starting (`deckpad install --check` says what's missing).
"""

from __future__ import annotations

import os
import pwd
import shutil
import subprocess
from pathlib import Path

PREFIX = Path("/home/.deckpad")
LIB = PREFIX / "lib"
LAUNCHER = PREFIX / "bin" / "deckpad"
UNIT_NAME = "deckpad.service"
UNIT = Path("/etc/systemd/system") / UNIT_NAME
POLKIT = Path("/etc/polkit-1/rules.d/50-deckpad.rules")
# sudo applies the *last* matching rule and reads sudoers.d in name order, so this must sort
# after SteamOS's own "wheel" file (%wheel ALL=(ALL) ALL, password required) or it never applies.
SUDOERS = Path("/etc/sudoers.d/zz-deckpad")
OLD_SUDOERS = (Path("/etc/sudoers.d/deckpad"),)  # earlier name, shadowed by "wheel"
DEFAULTS = Path("/etc/default/deckpad")
FIREWALL_ZONE = Path("/etc/firewalld/zones/deckpad.xml")
PYTHON = "/usr/bin/python3"


def launcher_text() -> str:
    return (f"#!/bin/sh\n# DeckPad, installed by `deckpad install`.\n"
            f'exec env PYTHONPATH={LIB} PYTHONDONTWRITEBYTECODE=1 {PYTHON} -m deckpad "$@"\n')


def unit_text() -> str:
    return f"""[Unit]
Description=DeckPad: the Steam Deck as a USB gamepad with a screen
After=sys-kernel-config.mount sys-kernel-debug.mount

[Service]
Type=exec
Environment=PYTHONPATH={LIB} PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
# Extra options for `deckpad serve`, e.g. DECKPAD_OPTS="--source steam".
Environment=DECKPAD_OPTS=
EnvironmentFile=-{DEFAULTS}
ExecStart={PYTHON} -m deckpad serve $DECKPAD_OPTS
Restart=on-failure
RestartSec=2

[Install]
WantedBy=multi-user.target
"""


def polkit_text(user: str) -> str:
    return f"""// DeckPad: let {user} start, stop and restart the DeckPad daemon without a password
// (the Game Mode screen app starts it if it isn't running). Written by `deckpad install`.
polkit.addRule(function (action, subject) {{
    if (action.id == "org.freedesktop.systemd1.manage-units" &&
        action.lookup("unit") == "{UNIT_NAME}" &&
        subject.user == "{user}") {{
        var verb = action.lookup("verb");
        if (verb == "start" || verb == "stop" || verb == "restart") {{
            return polkit.Result.YES;
        }}
    }}
}});
"""


def zone_text(ifname: str, port: int = 8765) -> str:
    return f"""<?xml version="1.0" encoding="utf-8"?>
<!-- DeckPad: the USB cable link to the host computer. Written by `deckpad install`. -->
<zone>
  <short>DeckPad USB link</short>
  <description>Point-to-point USB network to the computer the Deck is plugged into.</description>
  <interface name="{ifname}"/>
  <service name="dhcp"/>
  <service name="ssh"/>
  <port protocol="tcp" port="{port}"/>
</zone>
"""


def _firewall_reload() -> None:
    if subprocess.run(["systemctl", "is-active", "--quiet", "firewalld"]).returncode == 0:
        subprocess.run(["firewall-cmd", "--reload"], check=True, capture_output=True)


def dev_command(home: Path) -> str:
    """The one command the --dev sudoers rule allows (scripts/deploy.sh runs exactly this)."""
    return f"{LAUNCHER} install --dev --from {home / 'deckpad'}"


def sudoers_text(user: str, home: Path) -> str:
    return (f"# DeckPad development (`deckpad install --dev`): install a new build from {home / 'deckpad'}.\n"
            f"# Root-equivalent by design: it installs code that runs as root. `deckpad install` removes it.\n"
            f"{user} ALL=(root) NOPASSWD: {dev_command(home)}\n")


def _write(path: Path, text: str, mode: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.new")
    tmp.write_text(text)
    os.chown(tmp, 0, 0)
    tmp.chmod(mode)
    tmp.replace(path)


def _copy_package(source: Path) -> None:
    if not (source / "__main__.py").is_file():
        raise RuntimeError(f"{source} is not the deckpad package")
    LIB.mkdir(parents=True, exist_ok=True)
    os.chown(PREFIX, 0, 0)
    PREFIX.chmod(0o755)
    new, old = LIB / "deckpad.new", LIB / "deckpad.old"
    for d in (new, old):
        shutil.rmtree(d, ignore_errors=True)
    shutil.copytree(source, new, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"), symlinks=False)
    for root, dirs, files in os.walk(new):
        os.chown(root, 0, 0)
        os.chmod(root, 0o755)
        for f in files:
            p = os.path.join(root, f)
            os.chown(p, 0, 0)
            os.chmod(p, 0o644)
    target = LIB / "deckpad"
    if target.exists():
        target.rename(old)
    new.rename(target)
    shutil.rmtree(old, ignore_errors=True)


def _systemctl(*args: str) -> None:
    subprocess.run(["systemctl", *args], check=True)


def install(source: Path, user: str, dev: bool, start: bool = True) -> list[str]:
    """Install or update. Returns what was done, one line per step."""
    home = Path(pwd.getpwnam(user).pw_dir)
    done = []
    # Older versions ran the daemon as a transient unit of the same name, and a transient
    # unit takes precedence over the file in /etc until it's gone.
    frag = subprocess.run(["systemctl", "show", "-P", "FragmentPath", UNIT_NAME], capture_output=True, text=True).stdout
    if frag.startswith("/run/systemd/transient/"):
        subprocess.run(["systemctl", "stop", UNIT_NAME])
        subprocess.run(["systemctl", "reset-failed", UNIT_NAME], stderr=subprocess.DEVNULL)
        done.append("stopped the old transient daemon")
    _copy_package(source)
    done.append(f"code: {source} -> {LIB / 'deckpad'}")
    _write(LAUNCHER, launcher_text(), 0o755)
    os.chown(LAUNCHER.parent, 0, 0)
    done.append(f"launcher: {LAUNCHER}")
    _write(UNIT, unit_text(), 0o644)
    _write(POLKIT, polkit_text(user), 0o644)
    done.append(f"systemd unit {UNIT_NAME} (at boot), polkit rule for {user}")
    if FIREWALL_ZONE.parent.is_dir():
        from .usb import NET_IFNAME_PATTERN

        _write(FIREWALL_ZONE, zone_text(NET_IFNAME_PATTERN.replace("%d", "0")), 0o644)
        _firewall_reload()
        done.append("firewalld zone 'deckpad' for the USB link (DHCP, SSH, the daemon's port)")
    if dev:
        text = sudoers_text(user, home)
        tmp = SUDOERS.with_name(".zz-deckpad.check")  # sudo ignores files with a dot
        tmp.write_text(text)
        tmp.chmod(0o440)
        try:
            subprocess.run(["visudo", "-cqf", str(tmp)], check=True)
        finally:
            tmp.unlink()
        _write(SUDOERS, text, 0o440)
        done.append(f"dev sudo rule: {user} may run `sudo {dev_command(home)}`")
    elif SUDOERS.exists():
        SUDOERS.unlink()
        done.append("dev sudo rule removed")
    for old in OLD_SUDOERS:
        old.unlink(missing_ok=True)
    _systemctl("daemon-reload")
    _systemctl("enable", "--quiet", UNIT_NAME)
    if start:
        _systemctl("restart", UNIT_NAME)
        done.append("daemon (re)started")
    return done


def uninstall() -> list[str]:
    subprocess.run(["systemctl", "disable", "--now", "--quiet", UNIT_NAME])
    for f in (UNIT, POLKIT, SUDOERS, *OLD_SUDOERS, FIREWALL_ZONE):
        f.unlink(missing_ok=True)
    shutil.rmtree(PREFIX, ignore_errors=True)
    subprocess.run(["systemctl", "daemon-reload"])
    _firewall_reload()
    return ["daemon stopped and disabled", f"removed {UNIT}, {POLKIT}, {SUDOERS}, {FIREWALL_ZONE} and {PREFIX}",
            "the USB gadget stays until reboot or `deckpad gadget down`"]


def check() -> dict:
    """What's in place (readable without root)."""
    def active(*args: str) -> str:
        r = subprocess.run(["systemctl", *args, UNIT_NAME], capture_output=True, text=True)
        return r.stdout.strip() or r.stderr.strip()

    try:
        polkit = POLKIT.is_file() if os.access(POLKIT.parent, os.X_OK) else None  # None: needs root to see
    except OSError:
        polkit = None
    return {
        "code": (LIB / "deckpad" / "__main__.py").is_file(),
        "launcher": LAUNCHER.is_file(),
        "unit": UNIT.is_file(),
        "enabled": active("is-enabled"),
        "active": active("is-active"),
        "polkit": polkit,
        "firewall_zone": FIREWALL_ZONE.is_file(),
        "dev_sudo": SUDOERS.exists(),
    }
