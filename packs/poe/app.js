// Path of Exile pack: the screens, wired to the game through the DeckPad SDK.

import { deck } from '/sdk/deckpad.js';
import { newSession, feed, stats, clock, tierOf, configure } from './session.js';
import * as maps from './maps.js';
import * as mapinfo from './mapinfo.js';
import * as tools from './tools.js';
import * as wealth from './wealth.js';
import * as webpanel from './webpanel.js';
import * as live from './live.js';
import * as workspaces from './workspaces.js';
import * as settingsView from './settings.js';
import * as prefs from './prefs.js';
import './nav.js';
import { EUI, PACK } from './shared.js';
import { keyboard } from './keyboard.js';

// The Leveling tab: exile-leveling with your build (PoE 1), or Exile-UI's guide (PoE 2: exile-leveling has no route).
const leveling = PACK.leveling === 'guide'
  ? { init: (el, o) => guide.init(el, o), start() {}, lines: guide.lines, setLevel: guide.setLevel, mine() {} }
  : exileLeveling;
import * as ninja from './ninja.js';
import * as apt from './aptview.js';
import * as character from './character.js';
import * as exileLeveling from './levelview.js';
import * as guide from './guide.js';
import * as build from './build.js';
import * as pob from './pob.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

let session = newSession();
let lastLevel = null;
let lastName = null;     // the last copied item, for the wiki
let verdict = null;      // the Item tab's strip: PoB's comparison, map-info or a timeless jewel
let verdictOpen = false;
let verdictSeq = 0;
let lastItem = null;     // compared again when the character changes
let variant = PACK.game ?? localStorage.getItem('poe.variant') ?? 'poe1';
let offset = 0;          // Deck clock minus log clock, learned from live lines (time zones, drift)
let prices = null;       // the current price list (ninja.prices)
let league = null;
let leagueList = [];
let cat = 0;
let page = 0;

// ---- workspaces and views ---------------------------------------------------------------------
// The rail picks a workspace (workspaces.js): a layout of these views. A view coming into sight starts
// what it needs; show(view) brings one on screen, going to its workspace if the current one lacks it.

const show = (view) => workspaces.reveal(view);

let shownViews = new Set();

function viewsChanged(now, before) {
  shownViews = now;
  const on = (v) => now.has(v) && !before.has(v);
  if (on('economy')) loadPrices();
  if (on('leveling')) leveling.start();
  if (on('tools')) tools.open();
  if (on('wealth')) wealth.open();
  if (on('settings')) settingsView.refresh();
  live.shown(now.has('live'));
  placeNative();
}

// The native web views (the Web tab's browser, Wealthy Exile's panel) sit above this page, so they'd cover
// anything drawn over the panes: they step aside while a layout is edited or a sheet is open (the
// workspace menu, the keyboard, a picker, a prompt), and come back as they were.
const SHEETS = '#ws-menu, .kb:not([hidden]), #prompt:not([hidden]), .we-pick, .cf-pick';
let covered = false;
function placeNative() {
  const away = document.body.classList.contains('editing') || covered;
  const we = $('#wealthyexile');
  if (we && shownViews.has('wealthyexile') && !away) requestAnimationFrame(() => webpanel.show(we, 'https://wealthyexile.com/'));
  else if (we) webpanel.hide(we);
  requestAnimationFrame(() => dockBrowser(shownViews.has('web') && !away));
}
new MutationObserver(() => {
  const now = !!document.querySelector(SHEETS);
  if (now !== covered) { covered = now; placeNative(); }
}).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });

// The Web tab: DeckPad's browser view docked over #webdock (the screen page around this one places it).
// It keeps its page while other tabs show; a link opened from any tab (window.open) comes back here.
function dockBrowser(on) {
  if (window.parent === window) return;
  const r = document.querySelector('#webdock')?.getBoundingClientRect();
  window.parent.postMessage({ deckpad: 'browser', show: on, rect: r && { x: r.left, y: r.top, w: r.width, h: r.height } }, '*');
}
window.addEventListener('message', (e) => {
  if (e.source === window.parent && e.data?.deckpad === 'browser-opened') show('web');
});
dockBrowser(false); // tell the screen app this page docks the browser
// #item, #mapping, #character/pick, #tools/lab…: a view or workspace, for building and testing
if (/^#tools\/\w+$/.test(location.hash)) tools.open(location.hash.split('/')[1]);
$('#ws-settings').innerHTML = `<i class="ic" style="--i:url(${new URL('./icons/gear-six.svg', import.meta.url).href})"></i>`;
prefs.load(variant);
workspaces.init({ variant, main: $('main'), rail: $('#rail'), changed: viewsChanged, toast: (t) => toast(t) });

// ---- game and log ----------------------------------------------------------------------------

deck.on('connection', (ok) => renderStatus(ok));
deck.on('game', (g) => {
  if (g.variant && g.variant !== variant && !PACK.game) {
    variant = g.variant;
    localStorage.setItem('poe.variant', variant);
    prices = null;
    league = null;
  }
  renderStatus(deck.connected);
});

// Exile-UI's map tracking definitions (exileui/mapping.json). The log's history can arrive first: the raw
// lines are kept, and the session is rebuilt once they're loaded.
let tracked = false;
let raw = [];
fetch(`${EUI}mapping.json`).then((r) => r.json()).then((m) => {
  configure(m, variant);
  tracked = true;
  session = newSession();
  for (const line of raw) feed(session, line);
  maps.record(session.runs);
  renderSession();
}).catch((e) => console.error('exileui/mapping.json', e));

deck.on('lines', (lines, { reset }) => {
  if (reset) { session = newSession(); raw = []; }
  raw.push(...lines);
  if (raw.length > 20000) raw = raw.slice(-10000);
  let zoneChanged = false;
  for (const line of lines) {
    const ev = feed(session, line);
    if (ev === 'zone') zoneChanged = true;
  }
  if (tracked) maps.record(session.runs);
  if (session.character) character.character(session.character);
  leveling.lines(lines, { reset });
  if (session.level) leveling.setLevel(session.level);
  if (!reset && session.level && lastLevel && session.level > lastLevel) character.levelUp();
  lastLevel = session.level ?? lastLevel;
  if (zoneChanged && !reset) character.zone(session.zone);
  if (!reset && session.now) {
    const skew = Date.now() - session.now;
    offset = Math.abs(skew) > 120_000 ? skew : 0; // a few seconds don't matter; time zones do
  }
  // campaign, town, hideout or map: the workspace set for it ("area" is the rest: labyrinth, side areas, delve)
  if (zoneChanged && !reset && session.zone && session.zone.kind !== 'area') workspaces.areaKind(session.zone.kind);
  renderSession();
  if (!reset) apt.log(lines); // APT reads the game's log too (its client-log)
});

function renderStatus(connected) {
  const el = $('#status');
  const g = deck.game;
  const name = variant === 'poe2' ? 'PoE 2' : 'PoE 1';
  el.dataset.state = !connected ? 'bad' : g.running ? 'good' : 'warn';
  $('#status-text').textContent = !connected ? 'no hub' : g.running ? `${name}${g.host ? ` · ${g.host}` : ''}` : `${name} not running`;
}

// ---- session ---------------------------------------------------------------------------------

const KIND = { map: 'Map', hideout: 'Hideout', town: 'Town', campaign: 'Campaign', area: 'Area' };

function tile(label, value, tone) {
  return `<div class="tile"${tone ? ` data-tone="${tone}"` : ''}><span>${label}</span><b>${value}</b></div>`;
}

function renderSession() {
  const now = Date.now() - offset;
  const z = session.zone;
  const st = stats(session, now);
  $('#zone').dataset.kind = z?.kind ?? '';
  if (z) {
    const tier = z.kind === 'map' && z.level ? tierOf(z.level, variant) : null;
    $('#zone-kind').textContent = KIND[z.kind] ?? z.kind;
    $('#zone-name').textContent = z.name;
    $('#zone-sub').textContent = [z.level ? `Area level ${z.level}` : null, tier ? `Tier ${tier}` : null,
      session.character ? `${session.character} · ${session.cls} ${session.level}` : null].filter(Boolean).join(' · ');
    $('#zone-time').textContent = clock(st.inZone);
  }
  const live = session.run && session.run.inside !== null;
  $('#run').dataset.live = String(!!live);
  if (session.run) {
    $('#run-label').textContent = live ? 'In the map' : 'Map paused';
    $('#run-time').textContent = clock(st.runTime);
    const r = session.run;
    $('#run-sub').textContent = `${r.name}${r.content?.length ? ` · ${r.content.join(', ')}` : ''}${r.deaths ? ` · ${r.deaths} death${r.deaths > 1 ? 's' : ''}` : ''}${r.portals > 1 ? ` · ${r.portals} entries` : ''}`;
  } else {
    const last = session.runs[session.runs.length - 1];
    $('#run-label').textContent = last ? 'Last map' : 'Map';
    $('#run-time').textContent = last ? clock(last.time) : '–';
    $('#run-sub').textContent = last ? last.name : 'Starts when you enter a map';
  }
  $('#tiles').innerHTML = [
    tile('Maps this session', st.maps),
    tile('Maps / hour', st.perHour ? st.perHour.toFixed(1) : '–'),
    tile('Avg map (last 10)', st.avgRecent ? clock(st.avgRecent) : '–'),
    tile('Session', clock(st.elapsed)),
    tile('Time in maps', st.elapsed ? `${Math.round((100 * st.mapTime) / st.elapsed)}%` : '–'),
    tile('Deaths', st.deaths, st.deaths ? 'bad' : null),
  ].join('');
  maps.remember(session);
  maps.render(session);
}

function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { el.hidden = true; }, 4000);
}
maps.init($('#maps'), { variant, note: (t) => toast(t) }).then(renderSession);
if ($('#wealth')) wealth.init($('#wealth'), { variant, toast, goto: (tab) => show(tab) });
live.init($('#live'), { variant, toast, show: (tab) => show(tab) });
settingsView.init($('#settings'), {
  variant,
  open: (what) => {
    if (what === 'builds') { show('character'); character.openPicker(); } else show(what);
  },
});
tools.init($('#tools'), {
  variant,
  toast,
  ctx: () => ({
    zone: session.zone && session.zone.kind !== 'hideout' ? session.zone.name : null,
    item: lastName,
    skill: character.mainSkill?.() ?? null,
  }),
});
setInterval(() => { if (workspaces.isShown('session')) renderSession(); }, 1000);

// ---- item: Awakened PoE Trade ---------------------------------------------------------------------
// Every copied item goes to APT's own price check (aptview.js); the "info" button sends the next one to
// its item check (item info, map check) instead.

let aptStarted = false;
let nextTarget = 'price-check';

// The search APT ran for the item on screen: "⚡ Live search" makes it a live search (live.js).
let itemLabel = null;
let lastSearch = null;
function newItem(label) {
  itemLabel = label;
  lastSearch = null;
  $('#live-add').hidden = true;
}
deck.onTap($('#live-add'), () => { if (lastSearch) { live.add(lastSearch, itemLabel); $('#live-add').hidden = true; } });

function startApt() {
  if (aptStarted) return;
  aptStarted = true;
  apt.onTradeSearch((s) => {
    lastSearch = s;
    $('#live-add').hidden = false;
  });
  apt.onHostError((e) => setItemNote(e.message === 'the game isn\'t in front' ? 'Path of Exile isn\'t in front on the PC' : e.message, 'bad'));
  apt.start($('#apt'));
}

deck.on('clipboard', (text, { replay }) => {
  if (!/^(Item Class|Rarity): /.test(text)) {
    if (!replay && PoB_LINK.test(text.trim())) offerLink(text.trim());
    return;
  }
  startApt();
  $('#item-empty').hidden = true;
  $('#apt').hidden = false;
  { const l = text.split('\n').map((x) => x.trim()); newItem(/^Rarity: (Rare|Unique)/m.test(text) ? (/^Rarity: Rare/m.test(text) ? `${l[3]} (rare)` : l[2]) : l[2] ?? null); }
  apt.check(text, nextTarget);
  nextTarget = 'price-check';
  if (!replay) show('item');
  // What the wiki knows it by: a rare's base type, a unique's (or gem's, currency's) name; magic names carry affixes.
  { const l = text.split('\n').map((x) => x.trim()); const r = /^Rarity: (\w+)/m.exec(text)?.[1];
    lastName = r === 'Rare' ? l[3] : r === 'Magic' ? null : l[2] ?? null; }
  if (mapinfo.isMap(text)) mapVerdict(text);
  else if (tools.isTimeless(text)) jewelVerdict(text);
  else pobVerdict(text);
});

// A copied timeless jewel: Exile-UI's seed explorer, in the Tools tab.
async function jewelVerdict(text) {
  lastItem = null;
  ++verdictSeq;
  try {
    const j = await tools.timeless(text);
    verdict = j ? { jewel: j } : null;
  } catch (e) {
    verdict = { error: e.message };
  }
  renderVerdict();
}

// A copied map: Exile-UI's map-info in the strip instead (maps aren't gear).
const mapinfoReady = mapinfo.init(variant).catch((e) => console.error('map-info', e));
async function mapVerdict(text) {
  lastItem = null;
  ++verdictSeq;
  await mapinfoReady;
  const info = mapinfo.parse(text);
  verdict = info ? { map: info, text } : null;
  verdictOpen = false;
  renderVerdict();
}

// ---- Path of Building: what the copied item would change ---------------------------------------------
// PoB's own comparison against your character (Character tab), as it shows it in its item tooltips.



async function pobVerdict(text) {
  lastItem = text;
  const el = $('#pobv');
  const seq = ++verdictSeq;
  verdict = null;
  if (!character.hasSheet()) { el.hidden = true; return; }
  try {
    const r = await character.compare(text, { onRefresh: () => { verdict = { pending: 'Updating your gear…' }; renderVerdict(); } });
    if (seq !== verdictSeq) return; // another item came in meanwhile
    const blocks = r ? pob.comparisons(r) : [];
    verdict = r ? { name: r.name, blocks, why: r.why } : null;
  } catch (e) {
    if (seq !== verdictSeq) return;
    verdict = { error: e.message };
  }
  verdictOpen = false;
  renderVerdict();
}

function ageText() {
  const ms = character.gearAge();
  if (ms === null) return '';
  const s = Math.round(ms / 1000);
  return s < 60 ? `gear ${s} s old` : `gear ${Math.round(s / 60)} min old`;
}

// The strip sits in APT's results column, just above its Trade and Search buttons, so it covers none of
// them (its own position follows APT's layout); elsewhere (the item check) bottom right.
function placeVerdict() {
  const el = $('#pobv');
  if (el.hidden || el.dataset.open === 'true') { el.style.left = el.style.right = el.style.bottom = ''; return; }
  const f = $('#apt iframe');
  let bar = null;
  try { bar = f?.contentDocument?.querySelector('.deck-bar-right'); } catch { /* not loaded */ }
  const host = el.offsetParent?.getBoundingClientRect();
  if (!bar || !bar.getClientRects().length || !host) { el.style.left = el.style.right = el.style.bottom = ''; return; }
  const fr = f.getBoundingClientRect();
  const br = bar.getBoundingClientRect();
  el.style.left = `${fr.left + br.left - host.left}px`;
  el.style.right = `${host.right - (fr.left + br.right)}px`;
  el.style.bottom = `${host.bottom - (fr.top + br.top) + 8}px`;
}
setInterval(() => { if (verdict && workspaces.isShown('item')) placeVerdict(); }, 700);

function renderVerdict() {
  const el = $('#pobv');
  el.hidden = !verdict;
  requestAnimationFrame(placeVerdict);
  if (!verdict) return;
  const who = character.summary();
  el.dataset.open = String(verdictOpen);
  if (verdict.map) {
    el.innerHTML = verdictOpen ? mapinfo.panelHTML(verdict.map) : mapinfo.stripHTML(verdict.map);
    return;
  }
  if (verdict.jewel) {
    el.dataset.open = 'false';
    el.innerHTML = `<span class="pv-k">Timeless jewel</span><span class="pv-l">seed ${esc(verdict.jewel.seed)} · ${esc(verdict.jewel.leader)}</span><button class="pv-btn" data-act="jewel">Each socket ▸</button>`;
    return;
  }
  if (verdict.pending || verdict.error) {
    el.dataset.open = 'false';
    el.innerHTML = `<span class="pv-k">PoB</span><span class="pv-l"${verdict.error ? ' data-tone="down"' : ''}>${esc(verdict.pending ?? verdict.error)}</span>`;
    return;
  }
  if (!verdict.blocks.length) {
    // PoB shows nothing when nothing changes: say why, and how old your gear is in PoB.
    el.dataset.open = 'false';
    const w = verdict.why ?? {};
    const msg = w.same ? `same as your ${w.same}: no change` : w.noSlot ? 'not something you can equip' : `no change in ${(w.noChange ?? []).join(', ')}`;
    el.innerHTML = `<span class="pv-k">PoB</span><span class="pv-l">${esc(msg)}</span><span class="pv-more">${esc(ageText())}</span><button class="pv-btn" data-act="regear">Update gear</button>`;
    return;
  }
  if (!verdictOpen) {
    // A cell per headline stat: PoB's number large, what it is under it ("-5,288.5 Hit DPS (-6.7%)").
    const b = verdict.blocks[0];
    const cells = pob.headline(b).map((l) => {
      const t = pob.plain(l);
      const m = /^([+\-−]?[\d.,]+%?)\s+(.+?)(?:\s+\(([+\-−]?[\d.,]+%)\))?$/.exec(t);
      return `<span class="pv-c" data-tone="${pob.tone(l)}"><b>${esc(m ? m[1] : t)}${m?.[3] ? `<i>${esc(m[3])}</i>` : ''}</b><small>${esc(m ? m[2] : '')}</small></span>`;
    });
    el.innerHTML = `<span class="pv-k">PoB<small>${esc(b.slot)}${verdict.blocks.length > 1 ? ` +${verdict.blocks.length - 1}` : ''}</small></span>
      ${b.none ? '<span class="pv-l">no change</span>' : `<div class="pv-cells">${cells.join('')}</div>`}<span class="pv-go">▸</span>`;
  } else {
    el.innerHTML = `<div class="pv-title">${esc(verdict.name)} <small>vs ${esc(who?.title ?? '')} (${esc(who?.mode ?? '')})</small></div>
      <div class="pv-blocks" data-n="${verdict.blocks.length}">${verdict.blocks.map((b) => `<div class="pv-block"><h4>${esc(b.slot)}</h4>
        ${b.replacing ? `<div class="pv-rep">${pob.colorize(b.replacing)}</div>` : ''}
        ${b.none ? '<div class="muted">No changes</div>' : b.lines.map((l) => `<div class="tl">${pob.colorize(l)}</div>`).join('')}</div>`).join('')}</div>
      <div class="pv-close">${ageText() ? `<span>${esc(ageText())}</span>` : ''}<button class="pv-btn" data-act="regear">Update gear</button><span>Tap anywhere to close</span></div>`;
  }
}
deck.onTap($('#pobv'), async (e) => {
  const mod = e.target.closest('[data-mod]');
  if (mod && verdict?.map) {
    await mapinfo.bump(mod.dataset.mod);
    verdict.map = mapinfo.parse(verdict.text);
    renderVerdict();
    return;
  }
  if (verdict?.map) { verdictOpen = !verdictOpen; renderVerdict(); return; }
  if (verdict?.jewel) { tools.open('jewels'); show('tools'); return; }
  if (e.target.closest('[data-act=regear]')) {
    verdict = { pending: 'Updating your gear…' };
    renderVerdict();
    await character.freshen('items');
    if (lastItem) pobVerdict(lastItem);
    return;
  }
  if (!verdict?.blocks?.length) return;
  verdictOpen = !verdictOpen;
  renderVerdict();
});

// ---- PoB links copied anywhere (a browser on the PC or the Mac) --------------------------------------

const PoB_LINK = /^(https:\/\/(pobb\.in|pob\.codes\/b|maxroll\.gg\/poe\/pob|poe\.ninja\/(poe1\/)?pob)\/\S+|eN[0-9A-Za-z_=-]{200,})$/;

function offerLink(code) {
  const el = $('#prompt');
  el.innerHTML = `<div class="pr-box"><b>Path of Building build copied</b><span>${esc(code.length > 70 ? `${code.slice(0, 70)}…` : code)}</span>
    <span>As your build, it's the Character tab's Guide and the Leveling tab's route.</span>
    <div class="pr-actions"><button data-a="no">Ignore</button><button data-a="use" class="primary">Use this build</button></div></div>`;
  el.hidden = false;
  el.onclick = (e) => {
    const a = e.target.closest('button')?.dataset.a;
    if (!a) return;
    el.hidden = true;
    if (a === 'use') { show('character'); build.set({ code, title: code.startsWith('http') ? code.replace(/^https:\/\//, '') : 'Copied build code' }); }
  };
}

build.load(variant).then(() => {
  character.init($('#character'), {
    variant,
    changed: () => { if (lastItem) pobVerdict(lastItem); },
    // A build's item (Character → Gear) into APT's price check, as if copied in the game.
    trade: (text, label) => {
      startApt();
      $('#item-empty').hidden = true;
      $('#apt').hidden = false;
      { const l = text.split('\n'); newItem(`${label}: ${/^Rarity: Unique/m.test(text) ? l[2] : l[3] ?? l[2]}`); }
      apt.check(text, 'price-check');
      show('item');
      setItemNote(`${label}: Awakened PoE Trade's search`, '');
      setTimeout(() => setItemNote(null), 2500);
      pobVerdict(text);
    },
  });
  leveling.init($('#leveling'), { variant, onOpenTree: () => { show('character'); character.openTree(); } });
  character.on(() => leveling.mine(character.trees().mine));
});
globalThis.deckpadPack = { deck, leveling, character, build, maps, keyboard }; // for a console, tools/snapshot.swift, and APT's frame (keyboard)

// ---- the Deck buttons -------------------------------------------------------------------------------
// A Deck button (pack.json "buttons") has the agent on the PC press Ctrl+C over the item under the
// cursor; the copy then arrives like any other.

deck.on('button', async (action) => {
  if (action === 'travel') { live.travelNewest(); return; } // Travel to Hideout: the newest live-search hit
  if (action !== 'price' && action !== 'info') return;
  nextTarget = action === 'info' ? 'item-check' : 'price-check';
  show('item');
  setItemNote('Copying the item…', '');
  try {
    await deck.press('ctrl+c');
    setTimeout(() => setItemNote(null), 1500);
  } catch (e) {
    nextTarget = 'price-check';
    setItemNote(e.message === 'the game isn\'t in front' ? 'Path of Exile isn\'t in front on the PC' : e.message, 'bad');
  }
});

let noteTimer = null;
function setItemNote(text, tone) {
  const el = $('#item-note');
  clearTimeout(noteTimer);
  el.hidden = !text;
  if (!text) return;
  el.textContent = text;
  el.dataset.tone = tone;
  if (tone === 'bad') noteTimer = setTimeout(() => setItemNote(null), 4000);
}

// ---- economy ---------------------------------------------------------------------------------

const PAGE = 12;

function groups() {
  if (!prices) return [];
  if (prices.game === 'poe2') return ninja.POE2_TYPES.map((t) => [t, [t]]).filter(([, ts]) => prices.rows.some((r) => ts.includes(r.type)));
  return ninja.POE1_GROUPS.filter(([, ts]) => prices.rows.some((r) => ts.includes(r.type)));
}

async function loadPrices() {
  try {
    if (!leagueList.length || leagueList.game !== variant) {
      leagueList = await ninja.leagues(variant);
      leagueList.game = variant;
    }
    league ??= (await deck.store.get(`league-${variant}`)) ?? ninja.defaultLeague(leagueList);
    if (!prices || prices.league !== league || prices.game !== variant) prices = await ninja.prices(variant, league);
    renderEconomy();
  } catch (e) {
    $('#eco-list').innerHTML = `<div class="muted">${e.retry ? esc(e.message) : `Couldn't load prices: ${esc(e.message)}`}</div>`;
    if (e.retry) setTimeout(() => { if (workspaces.isShown('economy')) loadPrices(); }, e.retry * 1000);
  }
}

function sparkline(data) {
  const pts = data.map((v, i) => [i, v]).filter(([, v]) => v !== null && v !== undefined);
  if (pts.length < 2) return '<svg></svg>';
  const vs = pts.map(([, v]) => v), lo = Math.min(...vs), hi = Math.max(...vs), span = hi - lo || 1;
  const xs = (i) => (i / (data.length - 1)) * 88 + 1, ys = (v) => 26 - ((v - lo) / span) * 24;
  return `<svg viewBox="0 0 90 28"><polyline points="${pts.map(([i, v]) => `${xs(i).toFixed(1)},${ys(v).toFixed(1)}`).join(' ')}"/></svg>`;
}

function renderEconomy() {
  if (!prices) return;
  $('#league-name').textContent = league;
  if (prices.unit === 'div') {
    $('#eco-unit-label').textContent = 'Divine Orb';
    $('#eco-divine').textContent = prices.rates ? `${Math.round(prices.rates.exalted)} ex · ${prices.rates.chaos} c` : '–';
  } else {
    $('#eco-unit-label').textContent = 'Divine Orb';
    $('#eco-divine').textContent = prices.divine ? `${Math.round(prices.divine)} c` : '–';
  }
  const gs = groups();
  cat = Math.min(cat, gs.length - 1);
  $('#cats').innerHTML = gs.map(([name], i) => `<button data-i="${i}" aria-pressed="${i === cat}">${esc(name)}</button>`).join('');
  for (const b of document.querySelectorAll('#cats button')) deck.onTap(b, () => { cat = +b.dataset.i; page = 0; renderEconomy(); });
  const types = gs[cat]?.[1] ?? [];
  const rows = prices.rows.filter((r) => types.includes(r.type) && r.value > 0).sort((a, b) => b.value - a.value);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  page = Math.min(page, pages - 1);
  $('#eco-list').innerHTML = rows.slice(page * PAGE, page * PAGE + PAGE).map((r) => {
    const trend = r.change === null ? '' : r.change > 2 ? 'up' : r.change < -2 ? 'down' : '';
    return `<div class="erow" data-trend="${trend}"><span class="n">${esc(r.name)}${r.variant ? `<small>${esc(r.variant)}</small>` : ''}</span>
      ${sparkline(r.spark)}<span class="v">${esc(ninja.fmtValue(prices, r.value))}</span></div>`;
  }).join('');
  $('#eco-page').textContent = `${page + 1} / ${pages}`;
  $('#eco-prev').disabled = page === 0;
  $('#eco-next').disabled = page >= pages - 1;
}

deck.onTap($('#eco-prev'), () => { page = Math.max(0, page - 1); renderEconomy(); });
deck.onTap($('#eco-next'), () => { page += 1; renderEconomy(); });
deck.onTap($('#league'), async () => {
  const names = leagueList.filter((l) => l.indexed).map((l) => l.name);
  if (!names.length) return;
  league = names[(names.indexOf(league) + 1) % names.length];
  await deck.store.set(`league-${variant}`, league);
  prices = null;
  page = 0;
  loadPrices();
});
