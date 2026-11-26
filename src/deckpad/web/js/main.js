// DeckPad test bed: wires the daemon's stream into every panel.

import { DeckLink } from './link.js';
import { DeckLayout, FRAME_CONTROLLER, PadLayout, toHex } from './protocol.js';
import { DeckView } from './deckview.js';
import { Histogram, Samples, Scope } from './charts.js';
import { RawInspector } from './raw.js';
import { UsbPanel } from './usb.js';
import { EdgeMatcher } from './latency.js';

const $ = (sel, root = document) => root.querySelector(sel);
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const fmt = (v, digits = 0) => (v === null || v === undefined ? '–' : Number(v).toFixed(digits));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pref = (key, fallback) => localStorage.getItem(`deckpad.${key}`) ?? fallback;
const setPref = (key, value) => localStorage.setItem(`deckpad.${key}`, value);

const GYRO_LSB_PER_DPS = 32768 / 2000; // ±2000 °/s full scale
const T0 = performance.now();

// ---- state --------------------------------------------------------------------------------

const link = new DeckLink(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
let hello = null;
let layout = null;
let pad = null;
let deck = null; // latest decoded controller report
let prevPressed = new Set();
let touchInfo = null;
let touchIds = new Set();
let steam = { keys: new Set(), axes: {} };
let pressureMax = 2000;
let frames = 0;
let frameHz = 0;
let lastSys = null;

// ---- panels -------------------------------------------------------------------------------

const view = new DeckView($('#deck'));
const raw = new RawInspector($('#p-raw'));
const usb = new UsbPanel($('#p-usb'), { onEdge: usbEdge });

const seriesColors = () => [css('--s1'), css('--s2'), css('--s3')];
const gyroScope = new Scope($('#c-gyro'), { series: ['X', 'Y', 'Z'].map((label, i) => ({ label, color: seriesColors()[i] })), minRange: 20, unit: '°/s' });
const accelScope = new Scope($('#c-accel'), { series: ['X', 'Y', 'Z'].map((label, i) => ({ label, color: seriesColors()[i] })), minRange: 1, unit: 'g' });

const latency = {
  wifi: new Samples(2000),
  gamepad: new Samples(300),
  webhid: new Samples(300),
};
const histos = {
  wifi: new Histogram($('#h-wifi'), { maxMs: 40, bins: 40, color: css('--s1') }),
  gamepad: new Histogram($('#h-gamepad'), { maxMs: 40, bins: 40, color: css('--s1') }),
  webhid: new Histogram($('#h-webhid'), { maxMs: 40, bins: 40, color: css('--s1') }),
};
const matchers = { gamepad: new EdgeMatcher(), webhid: new EdgeMatcher() };
const recentMatches = [];

// ---- connection ---------------------------------------------------------------------------

link.on('status', (s) => {
  const pill = $('#pill-link');
  pill.dataset.state = s === 'open' ? 'good' : s === 'connecting' ? 'warn' : 'bad';
  pill.querySelector('span').textContent = { open: 'connected', connecting: 'connecting…' }[s] ?? 'disconnected, retrying';
});

link.on('hello', (msg) => {
  hello = msg;
  layout = new DeckLayout(msg.layout);
  pad = new PadLayout(msg.pad);
  raw.setLayout(layout);
  usb.setPad(pad);
  applyState(msg.state);
  renderDevices(msg.devices);
  renderHost(msg.host, msg.version);
  renderUsbState(msg.usb, null);
  renderBle(msg.ble);
  logEvent('daemon', `connected to ${msg.host.hostname} · deckpad ${msg.version}`);
});

link.on('state', (msg) => applyState(msg.state));
link.on('devices', (msg) => renderDevices(msg.devices));
link.on('error', (msg) => logEvent('daemon', `error: ${msg.error}`));

link.on('frame', (f) => {
  if (f.kind !== FRAME_CONTROLLER || !layout) return;
  const st = layout.parse(f.bytes);
  if (st.type !== 0x09) {
    raw.other();
    return;
  }
  frames++;
  deck = st;
  raw.push(f.bytes);
  if (rec.on) recordFrame(f);

  for (const n of st.pressed) if (!prevPressed.has(n)) deckEdge(n, true, f);
  for (const n of prevPressed) if (!st.pressed.has(n)) deckEdge(n, false, f);
  prevPressed = st.pressed;

  pressureMax = Math.max(pressureMax, st.v.lpad_pressure, st.v.rpad_pressure);
  motionSample(st.v, f.arrival);

  const local = link.toLocal(f.ts);
  if (local !== null) latency.wifi.add(f.arrival - local);
});

link.on('touch', (msg) => {
  if (rec.on) rec.touch.push([msg.ts, msg.contacts]);
  const ids = new Set(msg.contacts.map((c) => c.id));
  for (const c of msg.contacts) if (!touchIds.has(c.id)) logEvent('touch', `finger ${c.slot} down`);
  for (const id of touchIds) if (!ids.has(id)) logEvent('touch', 'finger up');
  touchIds = ids;
  view.setTouches(msg.contacts, touchInfo, Number($('#touch-rot').value));
});

link.on('steampad', (msg) => {
  if (rec.on) rec.steampad.push([msg.ts, msg.keys, msg.axes]);
  const keys = new Set(msg.keys);
  for (const k of keys) if (!steam.keys.has(k)) logEvent('steam', `${k} ↓`);
  for (const k of steam.keys) if (!keys.has(k)) logEvent('steam', `${k} ↑`);
  steam = { keys, axes: msg.axes };
  renderSteamPad();
});

link.on('sys', (msg) => {
  lastSys = msg;
  renderSystem(msg.system);
  renderUsbState(msg.usb, msg);
  renderBle(msg.ble, msg.rates?.ble);
});
link.on('ble', (msg) => renderBle(msg.ble, lastSys?.rates?.ble));

link.on('clock', (c) => {
  $('#clock').textContent = `round trip ${fmt(c.rtt, 1)} ms (best ${fmt(c.bestRtt, 1)}) · clock offset known to ±${fmt(c.bestRtt / 2, 1)} ms`;
});

link.connect();
setInterval(() => { frameHz = frames; frames = 0; }, 1000);

// ---- edges, log, latency --------------------------------------------------------------------

function deckEdge(name, down, f) {
  logEvent('deck', `${name} ${down ? '↓' : '↑'}`, f.arrival);
  const t = link.toLocal(f.ts);
  if (t === null) return;
  for (const [src, m] of Object.entries(matchers)) gotMatches(src, m.addRef(name, down, t));
}

function usbEdge(src, name, down, t) {
  logEvent(src, `${name} ${down ? '↓' : '↑'}`, t);
  if (rec.on && link.offset !== null) rec.usb.push([t + link.offset, src, name, down]);
  gotMatches(src, matchers[src].addObs(name, down, t));
}

function gotMatches(src, matches) {
  for (const m of matches) {
    latency[src].add(m.ms);
    recentMatches.unshift(`${m.name} ${m.down ? '↓' : '↑'} ${m.ms.toFixed(1)} ms · ${src === 'gamepad' ? 'Gamepad API' : 'WebHID'}`);
    recentMatches.length = Math.min(recentMatches.length, 6);
  }
}

const logList = $('#log-list');
const logPending = [];
function logEvent(src, text, t = performance.now()) {
  logPending.push({ src, text, t });
}

function flushLog() {
  if (!logPending.length || $('#log-pause').checked) return;
  const frag = document.createDocumentFragment();
  for (const e of logPending.splice(0)) {
    const row = document.createElement('div');
    row.className = `logrow s-${e.src}`;
    row.innerHTML = `<time>${((e.t - T0) / 1000).toFixed(3)}</time><span class="src">${e.src}</span><span class="ev"></span>`;
    row.lastChild.textContent = e.text;
    frag.prepend(row);
  }
  logList.prepend(frag);
  while (logList.childElementCount > 400) logList.lastChild.remove();
}

for (const box of document.querySelectorAll('#log-filters input')) {
  box.addEventListener('change', () => logList.classList.toggle(`hide-${box.value}`, !box.checked));
}
$('#log-clear').addEventListener('click', () => logList.replaceChildren());

function renderLatency() {
  const stats = (s) => (s.count ? `median ${fmt(s.percentile(50), 1)} · p95 ${fmt(s.percentile(95), 1)} ms · n=${s.count}` : 'no samples yet');
  for (const k of Object.keys(latency)) {
    $(`#lat-${k}`).textContent = stats(latency[k]);
    histos[k].set(latency[k].values);
    histos[k].draw();
  }
  $('#lat-recent').replaceChildren(...recentMatches.map((t) => Object.assign(document.createElement('li'), { textContent: t })));
}

$('#lat-reset').addEventListener('click', () => {
  for (const s of Object.values(latency)) s.clear();
  for (const m of Object.values(matchers)) m.clear();
  recentMatches.length = 0;
});

// ---- motion -------------------------------------------------------------------------------

let accelPerG = null; // measured: |accel| while the Deck is still
let qRef = null;
let lastQ = null;

function motionSample(v, t) {
  const g = [v.gyro_x, v.gyro_y, v.gyro_z].map((x) => x / GYRO_LSB_PER_DPS);
  const a = [v.accel_x, v.accel_y, v.accel_z];
  const amag = Math.hypot(...a);
  if (Math.hypot(...g) < 3 && amag > 1000) accelPerG = accelPerG === null ? amag : accelPerG * 0.995 + amag * 0.005;
  const scale = accelPerG ?? 16384;
  gyroScope.push(t, g);
  accelScope.push(t, a.map((x) => x / scale));
  const qn = Math.hypot(v.quat_w, v.quat_x, v.quat_y, v.quat_z);
  lastQ = qn > 1000 ? [v.quat_w / qn, v.quat_x / qn, v.quat_y / qn, v.quat_z / qn] : null;
  if (lastQ && !qRef) qRef = lastQ;
}

function quatMatrix([w, x, y, z]) {
  return [
    [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
    [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
    [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
  ];
}
const matMul = (A, B) => A.map((row) => [0, 1, 2].map((j) => row[0] * B[0][j] + row[1] * B[1][j] + row[2] * B[2][j]));
const transpose = (A) => [0, 1, 2].map((j) => A.map((row) => row[j]));

function renderMotion(now) {
  gyroScope.draw(now);
  accelScope.draw(now);
  const off = !lastQ;
  $('#imu-off').hidden = !off;
  if (!deck) return;
  const v = deck.v;
  const scale = accelPerG ?? 16384;
  $('#lg-gyro').innerHTML = legend(['X', 'Y', 'Z'], [v.gyro_x, v.gyro_y, v.gyro_z].map((x) => fmt(x / GYRO_LSB_PER_DPS, 1)));
  $('#lg-accel').innerHTML = legend(['X', 'Y', 'Z'], [v.accel_x, v.accel_y, v.accel_z].map((x) => fmt(x / scale, 3)));
  $('#motion-kv').textContent = `quaternion ${lastQ ? lastQ.map((x) => x.toFixed(3)).join(' ') : '–'} · 1 g ≈ ${accelPerG ? Math.round(accelPerG) : '?'} counts${accelPerG ? ' (measured while still)' : ''}`;
  if (lastQ && qRef) {
    const R = quatMatrix(lastQ);
    const Rr = quatMatrix(qRef);
    const rel = $('#rot-invert').checked ? matMul(Rr, transpose(R)) : matMul(transpose(Rr), R);
    const s = [1, -1, 1]; // Deck frame (y toward the top edge) to CSS (y down)
    const M = rel.map((row, i) => row.map((x, j) => x * s[i] * s[j]));
    $('#slab').classList.toggle('flipped', M[2][2] < 0); // facing away: show the back
    $('#slab').style.transform = `matrix3d(${M[0][0]},${M[1][0]},${M[2][0]},0,${M[0][1]},${M[1][1]},${M[2][1]},0,${M[0][2]},${M[1][2]},${M[2][2]},0,0,0,0,1)`;
  }
}

function legend(labels, values) {
  return labels.map((l, i) => `<span><i style="background:var(--s${i + 1})"></i>${l} <b>${values[i]}</b></span>`).join('');
}

$('#recenter').addEventListener('click', () => { qRef = lastQ; });
$('#rot-invert').checked = pref('rotInvert', '0') === '1';
$('#rot-invert').addEventListener('change', (e) => setPref('rotInvert', e.target.checked ? '1' : '0'));
$('#imu').addEventListener('change', (e) => link.send({ t: 'set', imu: e.target.checked }));

// ---- controller readouts ---------------------------------------------------------------------

const touchRot = $('#touch-rot');
touchRot.value = pref('touchRot', '90');
touchRot.addEventListener('change', () => setPref('touchRot', touchRot.value));

function renderReadouts() {
  if (!deck) return;
  const v = deck.v;
  const pct = (x) => `${Math.round((x / 32767) * 100)}%`;
  const set = (id, text) => { $(id).textContent = text; };
  set('#ro-ls', `${v.lx}, ${v.ly}`);
  set('#ro-rs', `${v.rx}, ${v.ry}`);
  set('#ro-lt', `${v.lt} (${pct(v.lt)})`);
  set('#ro-rt', `${v.rt} (${pct(v.rt)})`);
  set('#ro-lp', deck.pressed.has('LPAD_TOUCH') ? `${v.lpad_x}, ${v.lpad_y} · p ${v.lpad_pressure}` : '–');
  set('#ro-rp', deck.pressed.has('RPAD_TOUCH') ? `${v.rpad_x}, ${v.rpad_y} · p ${v.rpad_pressure}` : '–');
  set('#ro-btn', deck.pressed.size ? [...deck.pressed].join(' ') : 'none');
}

// ---- bridge / USB ---------------------------------------------------------------------------

function applyState(state) {
  $('#bridge').checked = state.bridge;
  $('#source').value = state.source;
  $('#imu').checked = state.imu;
}

$('#bridge').addEventListener('change', (e) => link.send({ t: 'set', bridge: e.target.checked }));
$('#source').addEventListener('change', (e) => link.send({ t: 'set', source: e.target.value }));

function renderUsbState(u, sys) {
  const pill = $('#pill-usb');
  const ok = u.state === 'configured';
  pill.dataset.state = ok ? 'good' : u.gadget ? 'warn' : 'bad';
  const rate = sys?.rates?.usb;
  pill.querySelector('span').textContent = ok
    ? `${u.speed ?? ''}${rate !== undefined ? ` · ${rate} reports/s` : ''}`
    : u.gadget ? `gadget up, ${u.state ?? 'not connected'}` : 'gadget down';
  const hid = sys?.hid;
  $('#usb-status').textContent = [
    `port ${u.port_mode ?? '?'}`,
    `UDC ${u.state ?? '?'}${u.speed ? ` (${u.speed})` : ''}`,
    u.gadget ? (u.descriptor_current ? 'gadget current' : 'gadget outdated: deckpad service restart') : 'no gadget',
    u.network ? 'USB network on' : null,
    hid ? `hidg0 ${hid.open ? 'open' : 'closed'} · ${hid.writes} writes${hid.errors ? ` · ${hid.errors} errors (${hid.last_error})` : ''}` : null,
  ].filter(Boolean).join(' · ');
}

// ---- Bluetooth LE ---------------------------------------------------------------------------

$('#ble-mode').addEventListener('change', (e) => link.send({ t: 'ble', mode: e.target.value }));
$('#ble-pair').addEventListener('click', () => link.send({ t: 'ble', pair: true }));

function bleSummary(b) {
  if (!b || b.mode === 'off') return ['none', 'off'];
  if (b.error) return ['bad', b.error];
  if (!b.ready) return ['warn', 'starting…'];
  if (b.host) return ['good', b.host.name ?? b.host.address];
  if (!b.active) return ['none', 'standing by: USB has the host'];
  if (b.pairing) return ['warn', `pairing · ${b.pairing} s left`];
  return ['warn', b.advertising ? 'waiting for a host' : 'not advertising'];
}

function renderBle(b, rate) {
  if (!b) return;
  const [tone, text] = bleSummary(b);
  const pill = $('#pill-ble');
  pill.dataset.state = tone;
  pill.querySelector('span').textContent = b.host && rate !== undefined ? `${text} · ${rate}/s` : text;
  const sel = $('#ble-mode');
  if (document.activeElement !== sel) sel.value = b.mode;
  $('#ble-pair').disabled = !!b.pairing;
  $('#ble-status').textContent = b.mode === 'off' ? 'Bluetooth LE gamepad off' : [
    `Bluetooth ${b.mode}`,
    b.address ? `${b.adapter} ${b.address}` : null,
    b.advertising ? `advertising${b.discoverable ? ' (discoverable)' : ''}` : 'not advertising',
    b.host ? `host ${b.host.name ?? ''} ${b.host.address ?? ''} · MTU ${b.mtu ?? '?'}` : 'no host',
    b.known_hosts?.length ? `paired with ${b.known_hosts.length}` : 'never paired',
    `${b.notifications ?? 0} notifications`,
  ].filter(Boolean).join(' · ');
}

if (!window.isSecureContext) {
  $('#insecure').hidden = false;
}

// ---- Steam Input pad ----------------------------------------------------------------------

const STEAM_KEYS = ['A', 'B', 'X', 'Y', 'LB', 'RB', 'BACK', 'START', 'GUIDE', 'LS', 'RS'];
const steamChips = Object.fromEntries(STEAM_KEYS.map((k) => {
  const c = Object.assign(document.createElement('span'), { className: 'chip', textContent: k });
  $('#steam-keys').append(c);
  return [k, c];
}));
for (const d of ['↑', '↓', '←', '→']) {
  steamChips[d] = Object.assign(document.createElement('span'), { className: 'chip', textContent: d });
  $('#steam-keys').append(steamChips[d]);
}
const STEAM_AXES = [['LX', 32767, true], ['LY', 32767, true], ['RX', 32767, true], ['RY', 32767, true], ['LT', 255, false], ['RT', 255, false]];
const steamBars = Object.fromEntries(STEAM_AXES.map(([name]) => {
  const row = document.createElement('div');
  row.className = 'axis';
  row.innerHTML = `<span class="axis-name">${name}</span><span class="axis-track"><i></i></span><span class="axis-val">0</span>`;
  $('#steam-axes').append(row);
  return [name, { fill: row.querySelector('i'), val: row.lastChild }];
}));

function renderSteamPad() {
  for (const k of STEAM_KEYS) steamChips[k].classList.toggle('on', steam.keys.has(k));
  const hx = steam.axes.HATX ?? 0;
  const hy = steam.axes.HATY ?? 0;
  steamChips['↑'].classList.toggle('on', hy < 0);
  steamChips['↓'].classList.toggle('on', hy > 0);
  steamChips['←'].classList.toggle('on', hx < 0);
  steamChips['→'].classList.toggle('on', hx > 0);
  for (const [name, max, centered] of STEAM_AXES) {
    const raw = steam.axes[name] ?? 0;
    const a = raw / max;
    const bar = steamBars[name];
    if (centered) {
      bar.fill.style.left = `${Math.min(50, 50 + a * 50)}%`;
      bar.fill.style.width = `${Math.abs(a) * 50}%`;
    } else {
      bar.fill.style.left = '0%';
      bar.fill.style.width = `${a * 100}%`;
    }
    bar.val.textContent = raw;
  }
}

// ---- rumble -------------------------------------------------------------------------------

const PRESETS = {
  tap: [[0.6, 0.6, 60]],
  double: [[0.7, 0.7, 60], [0, 0, 90], [0.7, 0.7, 60]],
  heartbeat: [[0.9, 0.3, 90], [0, 0, 120], [0.5, 0.2, 140], [0, 0, 500], [0.9, 0.3, 90], [0, 0, 120], [0.5, 0.2, 140]],
  ramp: Array.from({ length: 12 }, (_, i) => [(i + 1) / 12, (i + 1) / 12, 70]),
  left: [[1, 0, 300]],
  right: [[0, 1, 300]],
};

function rumble(l, r, ms) {
  link.send({ t: 'rumble', left: Math.round(l * 65535), right: Math.round(r * 65535), ms });
}

let playing = 0;
async function play(steps) {
  const id = ++playing;
  for (const [l, r, ms] of steps) {
    if (id !== playing) return;
    if (l || r) rumble(l, r, ms + 40);
    else rumble(0, 0, 0);
    await sleep(ms);
  }
  if (id === playing) rumble(0, 0, 0);
}

for (const input of document.querySelectorAll('#p-haptics input[type=range]')) {
  const out = input.nextElementSibling;
  const show = () => { out.textContent = input.id === 'r-ms' ? `${input.value} ms` : `${input.value}%`; };
  input.addEventListener('input', show);
  show();
}
$('#rumble').addEventListener('click', () => play([[$('#r-left').value / 100, $('#r-right').value / 100, Number($('#r-ms').value)]]));
$('#rumble-stop').addEventListener('click', () => { playing++; rumble(0, 0, 0); });
for (const b of document.querySelectorAll('[data-preset]')) {
  b.addEventListener('click', () => play(PRESETS[b.dataset.preset]));
}

// ---- dock tabs ----------------------------------------------------------------------------

const tabs = [...document.querySelectorAll('#p-dock [role=tab]')];
function showTab(name) {
  if (!tabs.some((t) => t.dataset.tab === name)) name = tabs[0].dataset.tab;
  for (const t of tabs) t.setAttribute('aria-selected', String(t.dataset.tab === name));
  for (const page of document.querySelectorAll('#p-dock .page')) page.classList.toggle('active', page.dataset.page === name);
  setPref('dockTab', name);
}
for (const t of tabs) t.addEventListener('click', () => showTab(t.dataset.tab));
showTab(pref('dockTab', 'raw'));

// ---- system / devices ---------------------------------------------------------------------

function tile(label, value, sub = '') {
  return `<div class="tile"><span class="tl">${label}</span><b>${value}</b><span class="ts">${sub}</span></div>`;
}

function renderSystem(s) {
  const b = s.battery ?? {};
  const pill = $('#pill-sys');
  pill.dataset.state = b.percent === null || b.percent === undefined ? 'none' : b.percent < 15 ? 'bad' : b.percent < 30 ? 'warn' : 'none';
  pill.querySelector('span').textContent = `${fmt(b.percent)}%${b.status === 'Charging' ? ' charging' : ''} · CPU ${fmt(s.cpu_temp)} °C · fan ${fmt(s.fan_rpm)} rpm`;
  const up = s.uptime ? `${Math.floor(s.uptime / 3600)}h ${Math.floor((s.uptime % 3600) / 60)}m` : '–';
  $('#sys-tiles').innerHTML = [
    tile('Battery', `${fmt(b.percent)}%`, `${b.status ?? ''}${b.health ? ` · health ${b.health}%` : ''}`),
    tile('Battery power', b.watts !== null && b.watts !== undefined ? `${fmt(Math.abs(b.watts), 1)} W` : '–', b.volts ? `${fmt(b.volts, 2)} V` : ''),
    tile('CPU', `${fmt(s.cpu_temp)} °C`, `load ${fmt(s.load, 2)}`),
    tile('GPU', `${fmt(s.gpu_temp)} °C`, `${s.gpu_watts !== null ? `${fmt(s.gpu_watts, 1)} W` : ''}${s.gpu_mhz ? ` · ${fmt(s.gpu_mhz)} MHz` : ''}`),
    tile('Fan', `${fmt(s.fan_rpm)} rpm`, ''),
    tile('Wi-Fi', s.wifi ? `${fmt(s.wifi.dbm)} dBm` : '–', s.wifi ? `${s.wifi.iface} · link ${fmt(s.wifi.link)}/70` : ''),
    tile('Uptime', up, ''),
    tile('Clients', `${lastSys?.clients ?? '–'}`, 'test bed pages open'),
  ].join('');
}

function renderHost(h, version) {
  $('#sys-host').innerHTML = [
    ['Host', h.hostname], ['OS', `${h.os ?? '?'} (${h.os_version ?? '?'}, build ${h.os_build ?? '?'})`],
    ['Kernel', h.kernel], ['Python', h.python], ['deckpad', version],
  ].map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
}

function renderDevices(d) {
  touchInfo = d.touch;
  const items = [['controller', 'Controller', d.controller], ['touch', 'Touchscreen', d.touch], ['steampad', 'Steam Input pad', d.steampad]];
  $('#pill-inputs').innerHTML = items.map(([k, label, info]) =>
    `<span class="dot" data-state="${info ? 'good' : 'bad'}" title="${label}: ${info ? info.path : 'not found'}"></span>${label}`).join('');
  $('#sys-devices').innerHTML = items.map(([, label, info]) => `<dt>${label}</dt><dd>${info ? `${info.path}${info.name ? ` · ${info.name}` : ''}` : 'not found'}</dd>`).join('');
}

// ---- recording ----------------------------------------------------------------------------

const rec = { on: false };
const recBtn = $('#rec');

function startRec() {
  Object.assign(rec, { on: true, started: new Date().toISOString(), t0: performance.now(), frames: [], touch: [], steampad: [], usb: [] });
  recBtn.classList.add('recording');
}

function recordFrame(f) {
  rec.frames.push([f.ts, toHex(f.bytes)]);
  if (rec.frames.length >= 60000) stopRec();
}

function stopRec() {
  rec.on = false;
  recBtn.classList.remove('recording');
  recBtn.textContent = '● Record';
  const data = {
    format: 'deckpad-recording/1',
    started: rec.started,
    deckpad: hello?.version,
    host: hello?.host,
    layout: hello?.layout,
    pad: hello?.pad,
    clock_offset_ms: link.offset,
    frames: rec.frames,
    touch: rec.touch,
    steampad: rec.steampad,
    usb_edges: rec.usb,
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: `deckpad-${rec.started.replace(/[:.]/g, '-')}.json` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

recBtn.addEventListener('click', () => (rec.on ? stopRec() : startRec()));
$('#raw-pause').addEventListener('change', (e) => { raw.paused = e.target.checked; });

// ---- render loop --------------------------------------------------------------------------

let lastSlow = 0;
function frame(now) {
  if (deck) view.update(deck, pressureMax);
  renderReadouts();
  renderMotion(now);
  raw.render(frameHz);
  usb.render();
  flushLog();
  if (rec.on) recBtn.textContent = `■ Stop · ${((now - rec.t0) / 1000).toFixed(0)} s · ${rec.frames.length} reports`;
  if (now - lastSlow > 250) {
    lastSlow = now;
    renderLatency();
    if (link.status === 'open') $('#pill-link span').textContent = `${frameHz} reports/s · ${fmt(link.rtt, 1)} ms`;
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
