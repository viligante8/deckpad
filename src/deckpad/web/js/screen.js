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
let state = { bridge: false, source: 'deck', imu: true, bridge_when: 'app' };
// Set by the screen app (screen.qml): whether its window is in front. Plain browsers never set it.
let appActive = null;
window.deckpadActive = (on) => {
  appActive = !!on;
  link.send({ t: 'app', active: appActive });
};
let usb = null;
let net = null;
let usbBusy = false;
let ble = null;
let sys = null;
let devices = null;
let touchInfo = null;
let pressureMax = 2000;
let current = null;
let keys = null;

// ---- views ----------------------------------------------------------------------------------

function show(name) {
  current = name;
  document.body.dataset.view = name;
  for (const v of document.querySelectorAll('.view')) v.classList.toggle('active', v.dataset.view === name);
  for (const t of document.querySelectorAll('.tabbar [role=tab]')) t.setAttribute('aria-selected', String(t.dataset.view === name));
  requestAnimationFrame(syncDock);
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
  if (appActive !== null) link.send({ t: 'app', active: appActive }); // a restarted daemon forgot it
  layout = new DeckLayout(msg.layout);
  state = msg.state;
  usb = msg.usb;
  net = msg.net;
  ble = msg.ble;
  devices = msg.devices;
  touchInfo = msg.devices.touch;
  keys = msg.keys;
  renderCompanion(msg.screen.companion);
  show(msg.screen.view);
  renderStatus();
  renderKeys();
});
link.on('keys', (msg) => { keys = msg.keys; renderKeysState(); if (!sameProfiles()) renderKeys(); });
link.on('keys_done', (msg) => flash(msg.name, msg.error ? 'bad' : 'good', msg.error));
link.on('error', (msg) => { if (pendingKey) { flash(pendingKey, 'bad', msg.error); pendingKey = null; } });
link.on('state', (msg) => { state = msg.state; renderStatus(); sendDeckState(); });
// The daemon's settings a pack shows in its own Settings (the hold-to-control button).
function sendDeckState() {
  const frame = $('#companion iframe');
  if (frame && shownUrl) frame.contentWindow.postMessage({ deckpad: 'deckstate', nav_button: state.nav_button ?? 'L5',
    button_actions: state.button_actions ?? {}, pack_buttons: state.pack_buttons ?? {}, lent: state.lent ?? {} }, new URL(shownUrl).origin);
}
link.on('devices', (msg) => { devices = msg.devices; touchInfo = msg.devices.touch; });
link.on('sys', (msg) => { sys = msg; usb = msg.usb; net = msg.net; ble = msg.ble; renderStatus(); renderKeysState(); });
link.on('ble', (msg) => { ble = msg.ble; renderStatus(); });
link.on('usb', (msg) => { usb = msg.usb; usbBusy = msg.busy; renderStatus(); renderKeysState(); });
link.on('screen', (msg) => {
  renderCompanion(msg.screen.companion);
  if (msg.screen.view !== current) show(msg.screen.view);
});
// A lent Deck button was pressed (see deckpad.screen): hand the action to the companion page.
link.on('action', (msg) => {
  const frame = $('#companion iframe');
  if (!frame || !shownUrl) return;
  frame.contentWindow.postMessage({ deckpad: 'button', action: msg.action, button: msg.button }, new URL(shownUrl).origin);
});
// Hold-to-control (the daemon's nav_button, L5 by default): while it's held, the controls drive the
// pack on screen instead of the host. Presses and the right trackpad go to the pack as {deckpad: 'nav'}.
let navOn = false;
let navHeld = new Set();
let navPtrAt = 0;
let navScrollAt = 0;
const NAV_KEYS = ['DPAD_UP', 'DPAD_DOWN', 'DPAD_LEFT', 'DPAD_RIGHT', 'A', 'B', 'X', 'Y', 'L1', 'R1', 'RPAD_CLICK', 'LPAD_CLICK', 'MENU', 'VIEW'];
function navSend(ev) {
  const frame = $('#companion iframe');
  if (frame && shownUrl && current === 'companion') frame.contentWindow.postMessage({ deckpad: 'nav', ...ev }, new URL(shownUrl).origin);
}
link.on('nav', (msg) => {
  navOn = !!msg.on;
  navHeld = new Set();
  navSend({ type: navOn ? 'on' : 'off' });
});
function navFrame(st) {
  for (const k of NAV_KEYS) {
    const down = st.pressed.has(k);
    if (down && !navHeld.has(k)) navSend({ type: 'press', button: k });
    if (down) navHeld.add(k); else navHeld.delete(k);
  }
  const now = performance.now();
  // the right trackpad as a small map of the screen (x right, y up on the pad)
  if (now - navPtrAt > 16) {
    navPtrAt = now;
    const touch = st.pressed.has('RPAD_TOUCH');
    navSend({ type: 'pointer', touch, x: (st.v.rpad_x + 32768) / 65535, y: 1 - (st.v.rpad_y + 32768) / 65535 });
  }
  // the left stick scrolls whatever is under the pointer or the highlight
  if (now - navScrollAt > 33 && Math.abs(st.v.ly) > 6000) {
    navScrollAt = now;
    navSend({ type: 'scroll', dy: -st.v.ly / 32768 });
  }
}
link.on('frame', (f) => {
  if (f.kind !== FRAME_CONTROLLER || !layout) return;
  const st = layout.parse(f.bytes);
  if (st.type !== 0x09) return;
  deck = st;
  if (navOn) navFrame(st);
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
  $('#t-bridge span').textContent = !state.bridge ? 'off: the host gets no input' : state.bridge_when === 'always' ? 'always, even with DeckPad closed' : 'while DeckPad is open and in front';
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

// On means while DeckPad is open and in front. (Always, for using the Deck without the screen app,
// e.g. Desktop Mode or the Chrome test bed, is the daemon's bridge_when setting: {"t": "set", "bridge_when": "always"}.)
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

// ---- keys -----------------------------------------------------------------------------------

// Macro buttons: each tap types a macro into the host through DeckPad's USB keyboard.
// Buttons marked "confirm" arm on the first tap and fire on a second one within 2.5 s.
let renderedProfiles = null;
let pendingKey = null;
let armed = null;
const sameProfiles = () => renderedProfiles === JSON.stringify([keys?.profiles, keys?.profile]);

function keysState() {
  if (!keys) return ['warn', '–'];
  if (!usb?.gadget) return ['bad', 'USB gamepad is off: no keyboard'];
  if (!usb.keyboard) return ['bad', 'No USB keyboard yet: the gadget predates it (restart DeckPad)'];
  if (usb.state !== 'configured') return ['bad', 'Needs the USB cable (Bluetooth: not yet)'];
  if (keys.front_app && !keys.game_apps.includes(keys.front_app)) return ['warn', `${keys.front_app} is in front on the Mac`];
  if (keys.busy) return ['warn', 'Typing…'];
  if (keys.last_error) return ['bad', keys.last_error];
  return ['good', keys.front_app ? `Typing into ${keys.front_app}` : 'Keyboard ready'];
}

function renderKeysState() {
  const [tone, text] = keysState();
  const el = $('#k-state');
  el.dataset.state = tone;
  el.textContent = text;
}

function renderKeys() {
  if (!keys) return;
  renderedProfiles = JSON.stringify([keys.profiles, keys.profile]);
  const profile = keys.profiles.find((p) => p.id === keys.profile) ?? keys.profiles[0];
  $('#k-profiles').innerHTML = keys.profiles.map((p) =>
    `<button class="kprof" data-profile="${esc(p.id)}" aria-pressed="${p.id === profile.id}">${esc(p.name)}</button>`).join('');
  for (const b of document.querySelectorAll('#k-profiles .kprof')) {
    onTap(b, () => link.send({ t: 'keys', select: b.dataset.profile }));
  }
  $('#k-grid').innerHTML = profile.macros.map((m) =>
    `<button class="kbtn" data-macro="${esc(m.id)}"${m.tone ? ` data-tone="${m.tone}"` : ''}>
      <b>${esc(m.label)}</b><span>${esc(m.sub ?? m.chat ?? '')}</span></button>`).join('');
  for (const b of document.querySelectorAll('#k-grid .kbtn')) {
    const m = profile.macros.find((x) => x.id === b.dataset.macro);
    onTap(b, () => fire(profile.id, m, b));
  }
  renderKeysState();
}

function fire(profile, m, b) {
  if (m.confirm && armed !== b) {
    armed?.classList.remove('armed');
    armed = b;
    b.classList.add('armed');
    b.querySelector('span').textContent = 'tap again to send';
    setTimeout(() => { if (armed === b) { armed = null; b.classList.remove('armed'); b.querySelector('span').textContent = m.sub ?? m.chat ?? ''; } }, 2500);
    return;
  }
  if (armed === b) { armed = null; b.classList.remove('armed'); b.querySelector('span').textContent = m.sub ?? m.chat ?? ''; }
  pendingKey = `${profile}/${m.id}`;
  b.dataset.flash = 'busy';
  link.send({ t: 'keys', profile, macro: m.id });
}

function flash(name, tone, error) {
  if (name === pendingKey) pendingKey = null;
  const id = name.split('/').pop();
  const b = document.querySelector(`#k-grid .kbtn[data-macro="${CSS.escape(id)}"]`);
  if (!b) return;
  b.dataset.flash = tone;
  if (error) {
    const sp = b.querySelector('span');
    const before = sp.textContent;
    sp.textContent = error;
    setTimeout(() => { sp.textContent = before; }, 2500);
  }
  setTimeout(() => { if (b.dataset.flash === tone) delete b.dataset.flash; }, error ? 2500 : 600);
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
  // A page on its own (a game pack from the Mac's deckhost) gets the whole screen; the corner
  // button brings DeckPad's header and tabs back.
  const immersive = !!c.url && !c.title && !c.cards.length && !c.text;
  if (document.body.dataset.immersive !== String(immersive)) document.body.classList.remove('chrome');
  document.body.dataset.immersive = String(immersive);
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
      // allow-popups: a pack's window.open(url) reaches the screen app, which shows it in its browser view.
      // …-to-escape-sandbox: that page is a normal one. A sandboxed popup can't load sites that send
      // Cross-Origin-Opener-Policy (pathofexile.com, Cloudflare's check): ERR_BLOCKED_BY_RESPONSE.
      frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox');
      frame.src = c.url;
      root.append(frame);
    }
    shownUrl = c.url ?? null;
    dockWanted = null; // another page: it says for itself whether it docks the browser
    panelWanted = null;
    console.info('deckpad:browser {"reset":true}');
    dockSent = '';
    panelSent = '';
    syncDock();
  }
}

// ---- the docked browser ------------------------------------------------------------------------
// A pack can have DeckPad's browser view inside its own layout (a "Web" tab) instead of full screen:
// it posts {deckpad: 'browser', show, rect} (rect in its own frame's coordinates). This page owns the
// frame, so it turns that into screen coordinates and tells the screen app (screen.qml) with a console
// line, which the app only accepts from this page's own script. The browser keeps its page while hidden.

let dockWanted = null; // {show, rect} from the pack
let panelWanted = null; // {show, rect, url}: a page inside one of its tabs
let panelSent = '';

window.addEventListener('message', (e) => {
  const frame = $('#companion iframe');
  if (!frame || e.source !== frame.contentWindow) return;
  const d = e.data ?? {};
  if (d.deckpad === 'browser' && d.panel) {
    panelWanted = { show: !!d.show, rect: d.rect ?? null, url: typeof d.url === 'string' && /^https:\/\//.test(d.url) ? d.url : null };
    syncDock();
  } else if (d.deckpad === 'browser') {
    dockWanted = { show: !!d.show, rect: d.rect ?? null };
    syncDock();
  } else if (d.deckpad === 'trade' && d.cmd && typeof d.cmd === 'object') {
    // The trade agent (screen.qml): live searches, signed in as the browser view is.
    console.info(`deckpad:trade ${JSON.stringify(d.cmd)}`);
  } else if (d.deckpad === 'lab' && d.cmd && typeof d.cmd === 'object') {
    // The lab agent (screen.qml): the day's labyrinth layouts from poelab, read as the browser view would.
    console.info(`deckpad:lab ${JSON.stringify(d.cmd)}`);
  } else if (d.deckpad === 'set' && (typeof d.nav_button === 'string' || (d.button_actions && typeof d.button_actions === 'object'))) {
    // The pack's Settings: the Deck's buttons (the hold-to-control one, and which does each of the pack's
    // actions). The daemon checks them together and refuses a button doing two things; the page then
    // hears the state as it is, changed or not.
    link.send({ t: 'set', ...(typeof d.nav_button === 'string' ? { nav_button: d.nav_button } : {}), ...(d.button_actions ? { button_actions: d.button_actions } : {}) });
    setTimeout(sendDeckState, 400);
  } else if (d.deckpad === 'state?') {
    sendDeckState();
  } else if (d.deckpad === 'rumble') {
    // A short buzz of the Deck's own controller (a live search hit).
    const v = (x) => Math.round(Math.min(1, Math.max(0, Number(x) || 0)) * 65535);
    link.send({ t: 'rumble', left: v(d.left ?? 0.5), right: v(d.right ?? 0.5), ms: Math.min(1000, Math.max(0, Number(d.ms) || 200)) });
  }
});

// The trade agent's events, back to the pack.
window.deckpadTrade = (events) => {
  const frame = $('#companion iframe');
  if (frame && shownUrl && Array.isArray(events)) frame.contentWindow.postMessage({ deckpad: 'trade', events }, new URL(shownUrl).origin);
};

// The lab agent's results, back to the pack: one lab at a time, then {done: true}.
window.deckpadLab = (r) => {
  const frame = $('#companion iframe');
  if (frame && shownUrl && r && typeof r === 'object') frame.contentWindow.postMessage({ deckpad: 'lab', result: r }, new URL(shownUrl).origin);
};

let dockSent = '';
function syncDock() {
  const frame = $('#companion iframe');
  let msg = { show: false };
  if (frame && dockWanted?.show && dockWanted.rect && current === 'companion') {
    const f = frame.getBoundingClientRect();
    const r = dockWanted.rect;
    msg = { show: true, x: Math.round(f.left + r.x), y: Math.round(f.top + r.y), w: Math.round(r.w), h: Math.round(r.h) };
  }
  const line = `deckpad:browser ${JSON.stringify({ dock: true, ...msg })}`;
  if (line !== dockSent) { dockSent = line; console.info(line); }
  let pmsg = { panel: true, show: false };
  if (frame && panelWanted?.show && panelWanted.rect && current === 'companion') {
    const f = frame.getBoundingClientRect();
    const r = panelWanted.rect;
    pmsg = { panel: true, show: true, x: Math.round(f.left + r.x), y: Math.round(f.top + r.y), w: Math.round(r.w), h: Math.round(r.h), url: panelWanted.url };
  }
  const pline = `deckpad:browser ${JSON.stringify(pmsg)}`;
  if (pline !== panelSent) { panelSent = pline; console.info(pline); }
}
new ResizeObserver(() => syncDock()).observe(document.body);

// The screen app opened a link the pack asked for: the pack switches to its Web tab.
window.deckpadBrowserOpened = () => {
  const frame = $('#companion iframe');
  if (frame && shownUrl) frame.contentWindow.postMessage({ deckpad: 'browser-opened' }, new URL(shownUrl).origin);
};

onTap($('#s-chrome'), () => { document.body.classList.toggle('chrome'); requestAnimationFrame(syncDock); });
for (const t of document.querySelectorAll('.tabbar [role=tab]')) onTap(t, () => document.body.classList.remove('chrome'));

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
