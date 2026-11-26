"""Bluetooth LE gamepad: DeckPad as a HID over GATT peripheral, through BlueZ's D-Bus API.

The host pairs with the Deck like with any Bluetooth controller (macOS: System Settings →
Bluetooth) and then sees a HID gamepad with the same descriptor and reports as over USB.
The GATT database itself is in deckpad.hogp; this module puts it on the air:

- exports the services as a GATT application (GattManager1.RegisterApplication),
- advertises as a gamepad (LEAdvertisingManager1), discoverable only while pairing,
- answers pairing requests while a pairing window is open (Agent1, "Just Works"),
- sends input reports as notifications through a socket BlueZ hands over (AcquireNotify),
  paced by hogp.Pacer and, as root, by real flow control (deckpad.hcimon): at most
  MAX_BACKLOG reports on their way at any time, so input never queues up behind the link.

It needs python-dbus-next (preinstalled on SteamOS) and works as root or as the deck user:
BlueZ's D-Bus policy lets anyone register applications, and only root (bluetoothd) calls back.
"""

import asyncio
import errno
import logging
import os
import socket
import time
from collections.abc import Callable
from pathlib import Path

from dbus_next import BusType, DBusError, Message, MessageType, Variant
from dbus_next.aio import MessageBus
from dbus_next.service import PropertyAccess, ServiceInterface, dbus_property, method

from . import gamepad, hcimon, hogp

log = logging.getLogger(__name__)

BLUEZ = "org.bluez"
ROOT = "/org/deckpad"
APP = f"{ROOT}/gatt"
ADVERTISEMENT = f"{ROOT}/advertisement0"
AGENT = f"{ROOT}/agent"
ADAPTER = os.environ.get("DECKPAD_BT_ADAPTER")  # e.g. hci0; default: the first that can advertise

DEBUGFS = Path("/sys/kernel/debug/bluetooth")
PAIR_SECONDS = 180
MAX_BACKLOG = 2          # reports queued anywhere between us and the air
FLOW_STALL = 0.5         # no progress for this long while blocked: assume the counts drifted
FALLBACK_INTERVAL = 0.02  # without the HCI monitor (not root): a fixed rate under macOS's ~66/s
RETRY_SECONDS = 5
REJECTED = "org.bluez.Error.Rejected"


def _replied_error(record: logging.LogRecord) -> bool:
    """dbus-next 0.2.3 sends a DBusError raised by a handler as the error reply (as it
    should), but then re-raises it and logs a traceback (SendReply.__exit__ drops _exit's
    result). Those were answered: BlueZ asking for optional properties we don't have
    (TxPower), a refused pairing. Drop just those records."""
    msg = record.getMessage()
    return not (msg.startswith("got unexpected error processing a message") and "dbus_next.errors.DBusError" in msg)


logging.getLogger().addFilter(_replied_error)


class BlueZError(Exception):
    def __init__(self, name: str, text: str = ""):
        super().__init__(f"{name}: {text}" if text else name)
        self.name = name


def _opt(options: dict, key: str, default=None):
    v = options.get(key)
    return v.value if isinstance(v, Variant) else default


def _slice(value: bytes, options: dict) -> bytes:
    offset = _opt(options, "offset", 0)
    if offset > len(value):
        raise DBusError("org.bluez.Error.InvalidOffset", f"offset {offset} past {len(value)} bytes")
    return value[offset:]


# ---- exported objects -------------------------------------------------------------------------

class _Service(ServiceInterface):
    def __init__(self, spec: hogp.Service):
        super().__init__("org.bluez.GattService1")
        self.spec = spec

    @dbus_property(access=PropertyAccess.READ)
    def UUID(self) -> "s":
        return hogp.uuid16(self.spec.uuid)

    @dbus_property(access=PropertyAccess.READ)
    def Primary(self) -> "b":
        return self.spec.primary


class _Characteristic(ServiceInterface):
    def __init__(self, pad: "BlePad", spec: hogp.Characteristic, service: str):
        super().__init__("org.bluez.GattCharacteristic1")
        self.pad, self.spec, self.service = pad, spec, service

    @dbus_property(access=PropertyAccess.READ)
    def UUID(self) -> "s":
        return hogp.uuid16(self.spec.uuid)

    @dbus_property(access=PropertyAccess.READ)
    def Service(self) -> "o":
        return self.service

    @dbus_property(access=PropertyAccess.READ)
    def Flags(self) -> "as":
        return list(self.spec.flags)

    @method()
    def ReadValue(self, options: "a{sv}") -> "ay":
        return _slice(self.pad._value(self.spec), options)

    @method()
    def WriteValue(self, value: "ay", options: "a{sv}"):
        self.pad._written(self.spec, bytes(value))


class _NotifyingCharacteristic(_Characteristic):
    """Notifies through PropertiesChanged on Value (fine for rare updates: the battery)."""

    def __init__(self, *args):
        super().__init__(*args)
        self.notifying = False

    @dbus_property(access=PropertyAccess.READ)
    def Value(self) -> "ay":
        return self.pad._value(self.spec)

    @dbus_property(access=PropertyAccess.READ)
    def Notifying(self) -> "b":
        return self.notifying

    @method()
    def StartNotify(self):
        self.notifying = True

    @method()
    def StopNotify(self):
        self.notifying = False

    def notify(self, value: bytes) -> None:
        if self.notifying:
            self.emit_properties_changed({"Value": value})


class _InputReport(_Characteristic):
    """The gamepad report. Having NotifyAcquired makes BlueZ use AcquireNotify: one socket
    write per notification instead of a D-Bus signal through the bus daemon."""

    @dbus_property(access=PropertyAccess.READ)
    def NotifyAcquired(self) -> "b":
        return self.pad.notify_sock is not None

    @method()
    def AcquireNotify(self, options: "a{sv}") -> "hq":
        return self.pad._acquire_notify(options)


class _Descriptor(ServiceInterface):
    def __init__(self, spec: hogp.Descriptor, characteristic: str):
        super().__init__("org.bluez.GattDescriptor1")
        self.spec, self.characteristic = spec, characteristic

    @dbus_property(access=PropertyAccess.READ)
    def UUID(self) -> "s":
        return hogp.uuid16(self.spec.uuid)

    @dbus_property(access=PropertyAccess.READ)
    def Characteristic(self) -> "o":
        return self.characteristic

    @dbus_property(access=PropertyAccess.READ)
    def Flags(self) -> "as":
        return list(self.spec.flags)

    @method()
    def ReadValue(self, options: "a{sv}") -> "ay":
        return _slice(self.spec.value, options)


class _Advertisement(ServiceInterface):
    def __init__(self, pad: "BlePad"):
        super().__init__("org.bluez.LEAdvertisement1")
        self.pad = pad
        self.props = hogp.advertisement(False)

    @dbus_property(access=PropertyAccess.READ)
    def Type(self) -> "s":
        return self.props["Type"]

    @dbus_property(access=PropertyAccess.READ)
    def ServiceUUIDs(self) -> "as":
        return self.props["ServiceUUIDs"]

    @dbus_property(access=PropertyAccess.READ)
    def Appearance(self) -> "q":
        return self.props["Appearance"]

    @dbus_property(access=PropertyAccess.READ)
    def LocalName(self) -> "s":
        return self.props["LocalName"]

    @dbus_property(access=PropertyAccess.READ)
    def Discoverable(self) -> "b":
        return self.props["Discoverable"]

    @method()
    def Release(self):
        log.info("BlueZ released the advertisement")
        self.pad.advertising = False
        self.pad._changed()


class _Agent(ServiceInterface):
    """Accepts "Just Works" pairing while the pairing window is open, and nothing else."""

    def __init__(self, pad: "BlePad"):
        super().__init__("org.bluez.Agent1")
        self.pad = pad

    def _allow(self, what: str, device: str) -> None:
        if not self.pad.pairing_open():
            log.info("rejected %s from %s: the pairing window is closed", what, device)
            raise DBusError(REJECTED, "DeckPad isn't pairing")
        log.info("accepted %s from %s", what, device)

    @method()
    def Release(self):
        pass

    @method()
    def RequestConfirmation(self, device: "o", passkey: "u"):
        self._allow("pairing", device)

    @method()
    def RequestAuthorization(self, device: "o"):
        self._allow("pairing", device)

    @method()
    def AuthorizeService(self, device: "o", uuid: "s"):
        # HID over GATT never asks; this is BR/EDR profiles (audio, networking): not ours to allow.
        raise DBusError(REJECTED, "DeckPad only offers a gamepad")

    @method()
    def RequestPinCode(self, device: "o") -> "s":
        raise DBusError(REJECTED, "no PIN")

    @method()
    def RequestPasskey(self, device: "o") -> "u":
        raise DBusError(REJECTED, "no passkey")

    @method()
    def DisplayPinCode(self, device: "o", pincode: "s"):
        pass

    @method()
    def DisplayPasskey(self, device: "o", passkey: "u", entered: "q"):
        pass

    @method()
    def Cancel(self):
        pass


# ---- the peripheral ---------------------------------------------------------------------------

class BlePad:
    """Runs the Bluetooth LE gamepad. `run()` until cancelled; `submit()` reports any time.

    `active` says whether to be reachable: advertise, and keep a host connected. When the
    daemon turns it off (the USB cable took over), the host is disconnected so it doesn't
    see two DeckPads.
    """

    def __init__(self, on_change: Callable[[], None] = lambda: None,
                 on_host: Callable[[str], None] = lambda address: None,
                 known_hosts: set[str] | None = None):
        self.on_change = on_change   # status changed (for the pages)
        self.on_host = on_host       # a host subscribed: its address, to remember it
        self.known_hosts = set(known_hosts or ())
        self.active = True
        self.bus: MessageBus | None = None
        self.adapter: str | None = None
        self.address: str | None = None
        self.ready = False
        self.error: str | None = None
        self.advertising = False
        self.discoverable = False
        self.pair_until = 0.0
        self.host: dict | None = None   # {"path", "address", "name"} of the subscribed host
        self.notify_sock: socket.socket | None = None
        self.mtu: int | None = None
        self.notifications = 0
        self.pacer = hogp.Pacer()
        self.report = gamepad.pack(gamepad.NEUTRAL)
        self.battery = hogp.battery_level(None)
        self._battery_char: _NotifyingCharacteristic | None = None
        self._exported: list[str] = []
        self._timer: asyncio.TimerHandle | None = None
        self._pair_timer: asyncio.TimerHandle | None = None
        self._lost = asyncio.Event()
        self._lock = asyncio.Lock()
        self._powered_by_us = False
        self.restore_power = False  # set before cancelling run(): power off if we powered on
        self._pairable_before: bool | None = None
        self._agent_registered = False
        self._keep: list[socket.socket] = []
        self._interval_before: tuple[int, int] | None = None
        self.flow: hcimon.Flow | None = None
        self._monitor: socket.socket | None = None
        self._stall_timer: asyncio.TimerHandle | None = None

    # ---- public ----------------------------------------------------------------------------

    def submit(self, report: bytes) -> None:
        self.report = report
        self._schedule(self.pacer.submit(report, time.monotonic()))

    def set_battery(self, percent: float | None) -> None:
        value = hogp.battery_level(percent)
        if value != self.battery:
            self.battery = value
            if self._battery_char:
                self._battery_char.notify(value)

    def pairing_open(self) -> bool:
        return time.monotonic() < self.pair_until

    async def set_active(self, active: bool) -> None:
        if active != self.active:
            self.active = active
            log.info("Bluetooth %s", "active" if active else "standing by (USB has the host)")
            await self._apply()

    async def pair(self, seconds: float = PAIR_SECONDS) -> None:
        """Open the pairing window: discoverable, and pairing requests get accepted."""
        self.pair_until = time.monotonic() + seconds
        loop = asyncio.get_running_loop()
        if self._pair_timer:
            self._pair_timer.cancel()
        self._pair_timer = loop.call_later(seconds, lambda: loop.create_task(self.end_pairing()))
        log.info("pairing window open for %d s", seconds)
        await self._apply()

    async def end_pairing(self) -> None:
        self.pair_until = 0.0
        if self._pair_timer:
            self._pair_timer.cancel()
            self._pair_timer = None
        await self._apply()

    async def forget(self) -> list[str]:
        """Remove the bonds with every host DeckPad has served, so they pair from scratch."""
        removed = []
        if self.host:
            await self._disconnect_host()
        if self.ready:
            for path, ifaces in (await self._objects()).items():
                dev = ifaces.get("org.bluez.Device1")
                if dev and dev["Adapter"].value == self.adapter and dev["Address"].value in self.known_hosts:
                    await self._call(self.adapter, "org.bluez.Adapter1", "RemoveDevice", "o", [path])
                    removed.append(dev["Address"].value)
        self.known_hosts.clear()
        self._changed()
        return removed

    def status(self) -> dict:
        return {
            "ready": self.ready,
            "error": self.error,
            "active": self.active,
            "adapter": self.adapter.rsplit("/", 1)[-1] if self.adapter else None,
            "address": self.address,
            "advertising": self.advertising,
            "discoverable": self.discoverable,
            "pairing": max(0, round(self.pair_until - time.monotonic())) if self.pairing_open() else 0,
            "host": {k: self.host[k] for k in ("address", "name")} if self.host else None,
            "mtu": self.mtu,
            "known_hosts": sorted(self.known_hosts),
            "notifications": self.notifications,
            "flow": "hci" if self._monitor else "timer",
            "backlog": self.flow.backlog() if self.flow else None,
        }

    async def run(self) -> None:
        """Set up, keep it up across bluetoothd restarts, and tear down when cancelled."""
        try:
            while True:
                try:
                    await self._setup()
                    waits = {asyncio.ensure_future(self._lost.wait()),
                             asyncio.ensure_future(self.bus.wait_for_disconnect())}
                    try:
                        await asyncio.wait(waits, return_when=asyncio.FIRST_COMPLETED)
                    finally:
                        for w in waits:
                            w.cancel()
                    log.warning("lost BlueZ or the system bus, setting up again")
                except (BlueZError, DBusError, OSError, RuntimeError) as e:
                    self.error = str(e)
                    log.warning("Bluetooth: %s", e)
                await self._teardown()
                self._changed()
                await asyncio.sleep(RETRY_SECONDS)
        finally:
            await self._teardown()

    # ---- setup -----------------------------------------------------------------------------

    async def _setup(self) -> None:
        self._lost.clear()
        self.bus = await MessageBus(bus_type=BusType.SYSTEM, negotiate_unix_fd=True).connect()
        self.bus.add_message_handler(self._on_signal)
        await self._call("/org/freedesktop/DBus", "org.freedesktop.DBus", "AddMatch", "s",
                         [f"type='signal',sender='org.freedesktop.DBus',member='NameOwnerChanged',arg0='{BLUEZ}'"],
                         dest="org.freedesktop.DBus")
        self.adapter = await self._find_adapter()
        if not await self._get(self.adapter, "org.bluez.Adapter1", "Powered"):
            await self._set(self.adapter, "org.bluez.Adapter1", "Powered", "b", True)
            self._powered_by_us = True
            log.info("powered Bluetooth on")
        self.address = await self._get(self.adapter, "org.bluez.Adapter1", "Address")
        self._open_monitor()
        self._export()
        await self._call(self.adapter, "org.bluez.GattManager1", "RegisterApplication", "oa{sv}", [APP, {}])
        self.ready, self.error = True, None
        log.info("Bluetooth LE gamepad ready on %s (%s)", self.adapter, self.address)
        if not self.known_hosts and not self.pairing_open():
            await self.pair()  # never paired: open the window so the first host can
        else:
            await self._apply()

    async def _teardown(self) -> None:
        was_ready, self.ready = self.ready, False
        self._close_notify()
        self._close_monitor()
        for t in (self._timer, self._stall_timer):
            if t:
                t.cancel()
        self._timer = self._stall_timer = None
        if self.bus and self.bus.connected and was_ready:
            # Best effort: bluetoothd may be gone, and then so is all of this anyway.
            for step in (self._disconnect_host, self._stop_advertising, self._restore_interval,
                         self._unregister_agent, self._unregister_app, self._restore_adapter):
                try:
                    await asyncio.wait_for(step(), 3)
                except (BlueZError, DBusError, OSError, asyncio.TimeoutError) as e:
                    log.debug("teardown %s: %s", step.__name__, e)
        if self.bus:
            for path in self._exported:
                self.bus.unexport(path)
            self.bus.disconnect()
        self._exported.clear()
        self.bus = None
        self.advertising = self.discoverable = False
        self.host = None
        self._agent_registered = False

    async def _find_adapter(self) -> str:
        for path, ifaces in sorted((await self._objects()).items()):
            if ADAPTER and not path.endswith(f"/{ADAPTER}"):
                continue
            if {"org.bluez.Adapter1", "org.bluez.GattManager1", "org.bluez.LEAdvertisingManager1"} <= ifaces.keys():
                return path
        raise RuntimeError("no Bluetooth adapter that can advertise (is Bluetooth blocked? see `rfkill`)")

    def _open_monitor(self) -> None:
        try:
            index = int(self.adapter.rsplit("hci", 1)[-1])
            self._monitor = hcimon.open_monitor()
        except (OSError, ValueError, AttributeError) as e:
            self.pacer.interval = FALLBACK_INTERVAL
            log.warning("no flow control (%s): sending at most every %d ms", e, FALLBACK_INTERVAL * 1000)
            return
        self.flow = hcimon.Flow(gamepad.REPORT_LENGTH, index)
        self.pacer.interval = hogp.MIN_NOTIFY_INTERVAL
        asyncio.get_running_loop().add_reader(self._monitor.fileno(), self._monitor_readable)
        log.info("flow control: at most %d reports on their way", MAX_BACKLOG)

    def _close_monitor(self) -> None:
        if self._monitor is not None:
            asyncio.get_running_loop().remove_reader(self._monitor.fileno())
            self._monitor.close()
            self._monitor = None

    def _monitor_readable(self) -> None:
        moved = False
        for _ in range(256):  # all of Bluetooth goes through here (audio too): bounded batches
            try:
                packet = self._monitor.recv(2048)
            except BlockingIOError:
                break
            except OSError as e:
                log.warning("HCI monitor: %s", e)
                self._close_monitor()
                self.pacer.interval = FALLBACK_INTERVAL
                break
            moved |= self.flow.feed(packet)
        if moved:
            if self._stall_timer:
                self._stall_timer.cancel()
                self._stall_timer = None
            self._schedule(self.pacer.due(time.monotonic()))

    def _stalled(self) -> None:
        self._stall_timer = None
        self._schedule(self.pacer.due(time.monotonic()))

    def _flow_blocked(self) -> bool:
        if self._monitor is None or self.flow.backlog() < MAX_BACKLOG:
            return False
        if time.monotonic() - self.flow.progress_at > FLOW_STALL:
            log.debug("flow control saw no progress for %.1f s: resyncing", FLOW_STALL)
            self.flow.resync()
            return False
        return True

    def _export(self) -> None:
        assert self.bus
        for si, svc in enumerate(hogp.database()):
            spath = f"{APP}/service{si}"
            self._export_one(spath, _Service(svc))
            for ci, chrc in enumerate(svc.characteristics):
                cpath = f"{spath}/char{ci}"
                if chrc.key == hogp.KEY_INPUT:
                    obj = _InputReport(self, chrc, spath)
                elif "notify" in chrc.flags:
                    obj = _NotifyingCharacteristic(self, chrc, spath)
                    if chrc.key == hogp.KEY_BATTERY:
                        self._battery_char = obj
                else:
                    obj = _Characteristic(self, chrc, spath)
                self._export_one(cpath, obj)
                for di, desc in enumerate(chrc.descriptors):
                    self._export_one(f"{cpath}/desc{di}", _Descriptor(desc, cpath))
        self._advertisement = _Advertisement(self)
        self._export_one(ADVERTISEMENT, self._advertisement)
        self._export_one(AGENT, _Agent(self))

    def _export_one(self, path: str, obj: ServiceInterface) -> None:
        self.bus.export(path, obj)
        self._exported.append(path)

    # ---- reconfiguration -------------------------------------------------------------------

    async def _apply(self) -> None:
        """Bring advertising, the pairing agent and the host connection in line with the state."""
        if not self.ready:
            return
        async with self._lock:
            try:
                pairing = self.pairing_open() and self.active
                if pairing and not self._agent_registered:
                    await self._register_agent()
                elif not pairing and self._agent_registered:
                    await self._unregister_agent()
                if not self.active and self.host:
                    await self._disconnect_host()
                want_adv = self.active and (self.host is None or pairing)
                if self.advertising and (not want_adv or self.discoverable != pairing):
                    await self._stop_advertising()
                if want_adv and not self.advertising:
                    await self._start_advertising(pairing)
            except (BlueZError, DBusError) as e:
                self.error = str(e)
                log.warning("Bluetooth: %s", e)
        self._changed()

    def _set_adv_interval(self, lo: int, hi: int) -> bool:
        """Set the adapter's default advertising interval (0.625 ms units) through debugfs.

        BlueZ only takes an interval per advertisement as an experimental D-Bus property
        (bluetoothd -E), so set the kernel's default instead, which new advertisements
        take. Needs root (the installed daemon); otherwise the default stays.
        """
        d = DEBUGFS / self.adapter.rsplit("/", 1)[-1]
        try:
            old = (int((d / "adv_min_interval").read_text()), int((d / "adv_max_interval").read_text()))
            # The kernel keeps min <= max at every step: lower min first, raise max first.
            order = ("adv_min_interval", "adv_max_interval") if lo <= old[0] else ("adv_max_interval", "adv_min_interval")
            for name in order:
                (d / name).write_text(str(lo if name == "adv_min_interval" else hi))
        except (OSError, ValueError) as e:
            log.debug("advertising interval stays at the default: %s", e)
            return False
        if self._interval_before is None and old != (lo, hi):
            self._interval_before = old
        return True

    async def _start_advertising(self, discoverable: bool) -> None:
        if self._set_adv_interval(*(hogp.adv_interval_units(ms) for ms in hogp.ADV_INTERVAL_MS)):
            log.debug("advertising every %g-%g ms", *hogp.ADV_INTERVAL_MS)
        self._advertisement.props = hogp.advertisement(discoverable)
        await self._call(self.adapter, "org.bluez.LEAdvertisingManager1", "RegisterAdvertisement", "oa{sv}",
                         [ADVERTISEMENT, {}])
        self.advertising, self.discoverable = True, discoverable
        log.info("advertising%s", " (discoverable: pairing)" if discoverable else "")

    async def _stop_advertising(self) -> None:
        if not self.advertising:
            return
        self.advertising = self.discoverable = False
        await self._call(self.adapter, "org.bluez.LEAdvertisingManager1", "UnregisterAdvertisement", "o",
                         [ADVERTISEMENT])

    async def _restore_interval(self) -> None:
        if self._interval_before:
            self._set_adv_interval(*self._interval_before)
            self._interval_before = None

    async def _register_agent(self) -> None:
        if self._pairable_before is None:
            self._pairable_before = bool(await self._get(self.adapter, "org.bluez.Adapter1", "Pairable"))
            if not self._pairable_before:
                await self._set(self.adapter, "org.bluez.Adapter1", "Pairable", "b", True)
        await self._call("/org/bluez", "org.bluez.AgentManager1", "RegisterAgent", "os", [AGENT, "NoInputNoOutput"])
        await self._call("/org/bluez", "org.bluez.AgentManager1", "RequestDefaultAgent", "o", [AGENT])
        self._agent_registered = True

    async def _unregister_agent(self) -> None:
        if self._agent_registered:
            self._agent_registered = False
            await self._call("/org/bluez", "org.bluez.AgentManager1", "UnregisterAgent", "o", [AGENT])
        if self._pairable_before is False:
            await self._set(self.adapter, "org.bluez.Adapter1", "Pairable", "b", False)
        self._pairable_before = None

    async def _unregister_app(self) -> None:
        await self._call(self.adapter, "org.bluez.GattManager1", "UnregisterApplication", "o", [APP])

    async def _restore_adapter(self) -> None:
        # Only when Bluetooth mode is switched off, not on every daemon restart: by then the
        # owner may be using Bluetooth for other things (headphones) too.
        if self._powered_by_us and self.restore_power:
            self._powered_by_us = False
            await self._set(self.adapter, "org.bluez.Adapter1", "Powered", "b", False)
            log.info("powered Bluetooth off again")

    async def _disconnect_host(self) -> None:
        host, self.host = self.host, None
        self._close_notify()
        if host:
            log.info("disconnecting %s", host["name"] or host["address"])
            await self._call(host["path"], "org.bluez.Device1", "Disconnect")

    # ---- notifications ---------------------------------------------------------------------

    def _acquire_notify(self, options: dict) -> list:
        self._close_notify()
        mine, theirs = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        mine.setblocking(False)
        self.notify_sock = mine
        self.mtu = _opt(options, "mtu")
        loop = asyncio.get_running_loop()
        loop.add_reader(mine.fileno(), self._notify_readable)
        # dbus-next sends the descriptor after this returns; close our copy of BlueZ's end
        # after that, so that BlueZ closing its end (host gone) shows up as EOF on ours.
        self._keep.append(theirs)
        loop.call_later(2.0, self._release, theirs)
        device = _opt(options, "device")
        if device:
            loop.create_task(self._host_subscribed(device))
        self.pacer.reset()
        if self.flow:
            self.flow.reset()
        self._schedule(self.pacer.submit(self.report, time.monotonic()))
        return [theirs.fileno(), self.mtu or 23]

    def _release(self, sock: socket.socket) -> None:
        sock.close()
        if sock in self._keep:
            self._keep.remove(sock)

    async def _host_subscribed(self, path: str) -> None:
        try:
            address = await self._get(path, "org.bluez.Device1", "Address")
            name = await self._get(path, "org.bluez.Device1", "Alias")
        except (BlueZError, DBusError) as e:
            log.debug("host %s: %s", path, e)
            address = name = None
        self.host = {"path": path, "address": address, "name": name}
        log.info("host subscribed: %s (%s), MTU %s", name, address, self.mtu)
        if address and address not in self.known_hosts:
            self.known_hosts.add(address)
            self.on_host(address)
        if self.pairing_open():
            await self.end_pairing()  # paired: stop being discoverable
        else:
            await self._apply()

    def _notify_readable(self) -> None:
        try:
            data = self.notify_sock.recv(512)
        except BlockingIOError:
            return
        except OSError:
            data = b""
        if not data:
            log.info("host unsubscribed%s", f": {self.host['name']}" if self.host else "")
            self._close_notify()
            self.host = None
            asyncio.get_running_loop().create_task(self._apply())

    def _close_notify(self) -> None:
        if self.notify_sock is None:
            return
        asyncio.get_running_loop().remove_reader(self.notify_sock.fileno())
        self.notify_sock.close()
        self.notify_sock = None
        self.mtu = None

    def _schedule(self, delay: float | None) -> None:
        if delay is None or self._timer is not None or self.notify_sock is None:
            return
        if delay <= 0:
            self._send()
        else:
            self._timer = asyncio.get_running_loop().call_later(delay, self._fire)

    def _fire(self) -> None:
        self._timer = None
        self._send()

    def _send(self) -> None:
        if self.notify_sock is None:
            return
        if self._flow_blocked():
            # The monitor reschedules as reports go out; this timer only catches a stall.
            if self._stall_timer is None:
                self._stall_timer = asyncio.get_running_loop().call_later(FLOW_STALL, self._stalled)
            return
        value = self.pacer.take(time.monotonic())
        try:
            self.notify_sock.send(value)
            self.notifications += 1
            if self.flow:
                self.flow.wrote()
        except BlockingIOError:
            self.pacer.failed()
            self._schedule(self.pacer.interval)
        except OSError as e:
            if e.errno not in (errno.EPIPE, errno.ECONNRESET, errno.ENOTCONN):
                log.warning("notify: %s", e)
            self.pacer.failed()

    # ---- values ----------------------------------------------------------------------------

    def _value(self, spec: hogp.Characteristic) -> bytes:
        if spec.value is not None:
            return spec.value
        if spec.key == hogp.KEY_INPUT:
            return self.report
        if spec.key == hogp.KEY_BATTERY:
            return self.battery
        return b""

    def _written(self, spec: hogp.Characteristic, value: bytes) -> None:
        if spec.key == hogp.KEY_CONTROL:
            log.debug("host %s", "suspends" if value[:1] == b"\x00" else "resumes")

    # ---- D-Bus helpers ---------------------------------------------------------------------

    def _changed(self) -> None:
        try:
            self.on_change()
        except Exception:
            log.exception("on_change")

    def _on_signal(self, msg: Message):
        if msg.member == "NameOwnerChanged" and msg.body and msg.body[0] == BLUEZ and not msg.body[2]:
            self._lost.set()
        return None

    async def _call(self, path: str, iface: str, member: str, sig: str = "", body=(), dest: str = BLUEZ) -> list:
        if not self.bus:
            raise BlueZError("org.deckpad.NotConnected")
        reply = await self.bus.call(Message(destination=dest, path=path, interface=iface, member=member,
                                            signature=sig, body=list(body)))
        if reply.message_type == MessageType.ERROR:
            raise BlueZError(reply.error_name, reply.body[0] if reply.body else "")
        return reply.body

    async def _objects(self) -> dict:
        (objects,) = await self._call("/", "org.freedesktop.DBus.ObjectManager", "GetManagedObjects")
        return objects

    async def _get(self, path: str, iface: str, name: str):
        (v,) = await self._call(path, "org.freedesktop.DBus.Properties", "Get", "ss", [iface, name])
        return v.value

    async def _set(self, path: str, iface: str, name: str, sig: str, value) -> None:
        await self._call(path, "org.freedesktop.DBus.Properties", "Set", "ssv", [iface, name, Variant(sig, value)])
