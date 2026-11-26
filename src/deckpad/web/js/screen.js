// The Deck's own screen in controller mode (web/screen.html, shown by `deckpad screen`).

import { DeckLink } from './link.js';
import { DeckLayout, FRAME_CONTROLLER } from './protocol.js';
import { DeckView } from './deckview.js';

const $ = (sel, root = document) => root.querySelector(sel);
const fmt = (v, digits = 0) => (v === null || v === undefined ? '–' : Number(v).toFixed(digits));
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// Taps must come from the touchscreen, so a thumb on a trackpad that Steam Input turned into
// a mouse can't flip toggles. Gamescope may deliver touchscreen taps as mouse clicks, though,
// so a mouse click counts when the daemon saw the touchscreen in use just before it.
// A desktop browser previewing the page, and `?mouse`, accept the mouse as well.
const inShell = navigator.userAgent.includes('QtWebEngine');
const allowMouse = !inShell || new URLSearchParams(location.search).has('mouse');
const TOUCH_WINDOW_MS = 600;
let lastTouch = -Infinity;
function onTap(el, fn) {
  el.addEventListener('click', (e) => {
    const sinceTouch = performance.now() - lastTouch;
    const ok = e.pointerType === 'touch' || e.pointerType === 'pen' || allowMouse || sinceTouch < TOUCH_WINDOW_MS;
    if (ok) fn(e);
    else link.send({ t: 'log', msg: `ignored a ${e.pointerType} click on ${el.id || el.dataset.view} (no touchscreen contact)` });
  });
}

const link = new DeckLink(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
const view = new DeckView($('#s-deck'));
let layout = null;
let deck = null;
let state = { bridge: false, source: 'deck', imu: true };
let usb = null;
let net = null;
let usbBusy = false;
let ble = null;
let sys = null;
let devices = null;
let touchInfo = null;
let pressureMax = 2000;
let current = null;

// ---- views ----------------------------------------------------------------------------------

function show(name) {
  current = name;
  for (const v of document.querySelectorAll('.view')) v.classList.toggle('active', v.dataset.view === name);
  for (const t of document.querySelectorAll('.tabbar [role=tab]')) t.setAttribute('aria-selected', String(t.dataset.view === name));
}
for (const t of document.querySelectorAll('.tabbar [role=tab]')) onTap(t, () => show(t.dataset.view));
show('status');

// ---- link -----------------------------------------------------------------------------------

link.on('status', () => renderStatus());
let daemonStarted = null;
link.on('hello', (msg) => {
  // A restarted daemon may serve a newer page: reload so the Deck never runs stale code.
  if (daemonStarted !== null && msg.started !== daemonStarted) location.reload();
  daemonStarted = msg.started;
  layout = new DeckLayout(msg.layout);
  state = msg.state;
  usb = msg.usb;
  net = msg.net;
  ble = msg.ble;
  devices = msg.devices;
  touchInfo = msg.devices.touch;
  renderCompanion(msg.screen.companion);
  show(msg.screen.view);
  renderStatus();
});
link.on('state', (msg) => { state = msg.state; renderStatus(); });
link.on('devices', (msg) => { devices = msg.devices; touchInfo = msg.devices.touch; });
link.on('sys', (msg) => { sys = msg; usb = msg.usb; net = msg.net; ble = msg.ble; renderStatus(); });
link.on('ble', (msg) => { ble = msg.ble; renderStatus(); });
link.on('usb', (msg) => { usb = msg.usb; usbBusy = msg.busy; renderStatus(); });
link.on('screen', (msg) => {
  renderCompanion(msg.screen.companion);
  if (msg.screen.view !== current) show(msg.screen.view);
});
link.on('frame', (f) => {
  if (f.kind !== FRAME_CONTROLLER || !layout) return;
  const st = layout.parse(f.bytes);
  if (st.type !== 0x09) return;
  deck = st;
  pressureMax = Math.max(pressureMax, st.v.lpad_pressure, st.v.rpad_pressure);
});
link.on('touch', (msg) => {
  lastTouch = performance.now();
  if (current === 'inputs') view.setTouches(msg.contacts, touchInfo, Number(localStorage.getItem('deckpad.touchRot') ?? 90));
});
link.connect();

// ---- status ---------------------------------------------------------------------------------

function hero() {
  if (link.status !== 'open') return ['warn', 'Starting DeckPad…', 'Waiting for the daemon'];
  if (usbBusy) return ['warn', 'Switching the USB port…', 'A moment'];
  const src = state.source === 'steam' ? 'Steam Input remaps' : 'raw controller';
  const viaUsb = usb?.state === 'configured';
  if (!viaUsb && ble?.host) {
    const name = ble.host.name ?? ble.host.address;
    if (!state.bridge) return ['warn', 'Connected, input paused', `Bluetooth · ${name} · turn on "Send to host" to play`];
    return ['good', 'Connected over Bluetooth', `${name} · sending the ${src}`];
  }
  if (!viaUsb && ble?.pairing) return ['warn', 'Pairing over Bluetooth', `On the host: Bluetooth settings → DeckPad → Connect · ${clockFmt(ble.pairing)} left`];
  const bt = ble?.running && ble.active ? ', or connect over Bluetooth' : '';
  if (!usb?.gadget) return ['bad', 'USB gamepad is off', `The port is in normal USB mode (docks, drives). Turn on "USB gamepad" to play${bt}`];
  if (!viaUsb) return ['warn', `Plug in the USB-C cable${bt}`, `Waiting for a host to connect · port ${usb.port_mode ?? '?'} · ${usb.state ?? 'not attached'}`];
  if (!state.bridge) return ['warn', 'Connected, input paused', `USB ${usb.speed ?? ''} · turn on "Send to host" to play`];
  return ['good', 'Connected to host', `USB ${usb.speed ?? ''} · sending the ${src}`];
}

const clockFmt = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

function stile(label, value, sub = '') {
  return `<div class="stile"><span class="tl">${label}</span><b>${value}</b><span class="ts">${sub}</span></div>`;
}

function renderStatus() {
  const [tone, title, sub] = hero();
  $('#hero').dataset.state = tone;
  $('#hero-title').textContent = title;
  $('#hero-sub').textContent = sub;
  const viaUsb = usb?.state === 'configured';
  $('#hero-rate').textContent = !state.bridge ? '–' : viaUsb ? fmt(sys?.rates?.usb) : ble?.host ? fmt(sys?.rates?.ble) : '–';

  const pill = $('#s-link');
  pill.dataset.state = tone;
  pill.querySelector('span').textContent = tone === 'good' ? (viaUsb ? 'USB connected' : 'Bluetooth connected') : title;

  $('#t-bridge').setAttribute('aria-pressed', String(!!state.bridge));
  $('#t-source').setAttribute('aria-pressed', String(state.source === 'steam'));
  $('#t-imu').setAttribute('aria-pressed', String(!!state.imu));
  $('#t-usb').setAttribute('aria-pressed', String(!!usb?.gadget));
  $('#t-usb').setAttribute('aria-busy', String(usbBusy));
  $('#t-ble').setAttribute('aria-pressed', String(!!ble && ble.mode !== 'off'));
  $('#t-ble').querySelector('span').textContent = ble?.mode === 'on' ? 'always on, even with the cable' : 'when the cable has no host';
  $('#t-pair').setAttribute('aria-pressed', String(!!ble?.pairing));
  $('#t-pair').querySelector('span').textContent = ble?.pairing ? `discoverable · ${clockFmt(ble.pairing)} left` : 'with a new host, 3 minutes';

  const s = sys?.system;
  if (!s) return;
  const b = s.battery ?? {};
  $('#s-batt').textContent = `${fmt(b.percent)}%${b.status === 'Charging' ? ' ⚡' : ''}`;
  const ok = (d) => (d ? 'ok' : 'missing');
  $('#s-tiles').innerHTML = [
    stile('Battery', `${fmt(b.percent)}%`, `${b.status ?? ''}${b.watts ? ` · ${fmt(Math.abs(b.watts), 1)} W` : ''}`),
    stile('CPU', `${fmt(s.cpu_temp)} °C`, `load ${fmt(s.load, 2)}`),
    stile('GPU', `${fmt(s.gpu_temp)} °C`, s.gpu_watts !== null ? `${fmt(s.gpu_watts, 1)} W` : ''),
    stile('Fan', `${fmt(s.fan_rpm)}`, 'rpm'),
    stile('Controller', `${fmt(sys.rates?.controller)}`, 'reports/s from the hardware'),
    bleTile(),
    stile('Inputs', devices ? `${[devices.controller, devices.touch, devices.steampad].filter(Boolean).length}/3` : '–',
      devices ? `controller ${ok(devices.controller)} · touch ${ok(devices.touch)}` : ''),
    netTile(),
  ].join('');
}

onTap($('#t-bridge'), () => link.send({ t: 'set', bridge: !state.bridge }));
onTap($('#t-source'), () => link.send({ t: 'set', source: state.source === 'steam' ? 'deck' : 'steam' }));
onTap($('#t-imu'), () => link.send({ t: 'set', imu: !state.imu }));
onTap($('#t-usb'), () => { if (!usbBusy) link.send({ t: 'usb', on: !usb?.gadget }); });
onTap($('#t-ble'), () => link.send({ t: 'ble', mode: ble && ble.mode !== 'off' ? 'off' : 'auto' }));
onTap($('#t-pair'), () => { if (!ble?.pairing) link.send({ t: 'ble', pair: true }); });

function bleTile() {
  if (!ble || ble.mode === 'off') return stile('Bluetooth', 'off', 'turn on "Bluetooth" to play without the cable');
  if (ble.error) return stile('Bluetooth', 'error', ble.error);
  if (!ble.ready) return stile('Bluetooth', '…', 'starting');
  if (ble.host) return stile('Bluetooth', 'connected', `${ble.host.name ?? ble.host.address}`);
  if (!ble.active) return stile('Bluetooth', 'standby', 'the USB cable has the host');
  if (ble.pairing) return stile('Bluetooth', 'pairing', `${clockFmt(ble.pairing)} left`);
  return stile('Bluetooth', 'ready', ble.known_hosts?.length ? 'waiting for the host to connect' : 'not paired yet: tap Pair');
}

// The USB network link (companion pushes, SSH and the test bed over the cable).
function netTile() {
  if (!net) return stile('USB link', 'off', 'no network over the cable');
  if (!net.ifname) return stile('USB link', '–', usb?.gadget ? 'no network function' : 'USB gamepad is off');
  if (!net.carrier) return stile('USB link', 'waiting', `${net.address ?? ''} · cable not in use`);
  const host = net.client ? `host ${net.client.ip}` : 'no host address yet';
  return stile('USB link', net.address ?? '–', host);
}

// ---- companion ------------------------------------------------------------------------------

const EMPTY = `<div class="cempty"><b>Nothing from the host yet</b>
Anything the Mac sends shows up here: a web page, live stats as cards, or notes.
For live Mac stats, run on the Mac: <code>bin/deckpad companion</code>
Or push your own over the cable:
<code>curl -X POST 192.168.77.1:8765/api/screen -H 'Content-Type: application/json' \\
  -d '{"title": "Session", "cards": [{"label": "FPS", "value": 144, "tone": "good"}]}'</code></div>`;

let shownUrl = null;
function renderCompanion(c) {
  const root = $('#companion');
  const top = root.querySelector('.ctop') ?? root.appendChild(Object.assign(document.createElement('div'), { className: 'ctop' }));
  const empty = !c.title && !c.url && !c.cards.length && !c.text;
  top.classList.toggle('empty', empty);
  const parts = [];
  if (empty) parts.push(EMPTY);
  if (c.title) parts.push(`<h2>${esc(c.title)}</h2>`);
  if (c.cards.length) {
    parts.push(`<div class="cards">${c.cards.map((k) =>
      `<div class="ccard"${k.tone ? ` data-tone="${k.tone}"` : ''}><span class="tl">${esc(k.label)}</span><b>${esc(k.value)}</b>${k.sub ? `<span class="ts">${esc(k.sub)}</span>` : ''}</div>`).join('')}</div>`);
  }
  if (c.text) parts.push(`<p class="ctext">${esc(c.text)}</p>`);
  top.innerHTML = parts.join('');
  // Only touch the iframe when the URL changes: moving or rebuilding it would reload the page.
  if ((c.url ?? null) !== shownUrl) {
    root.querySelector('iframe')?.remove();
    if (c.url) {
      const frame = document.createElement('iframe');
      frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
      frame.src = c.url;
      root.append(frame);
    }
    shownUrl = c.url ?? null;
  }
}

// ---- render loop ----------------------------------------------------------------------------

function tick() {
  if (current === 'inputs' && deck) {
    view.update(deck, pressureMax);
    $('#s-pressed').textContent = deck.pressed.size ? [...deck.pressed].join('  ') : 'press anything';
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

function clock() {
  $('#s-clock').textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
clock();
setInterval(clock, 10_000);
