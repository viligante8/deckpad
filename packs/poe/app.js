// Path of Exile pack: the screens, wired to the game through the DeckPad SDK.

import { deck } from '/sdk/deckpad.js';
import { newSession, feed, stats, clock, tierOf } from './session.js';
import * as ninja from './ninja.js';
import * as apt from './aptview.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

let session = newSession();
let variant = localStorage.getItem('poe.variant') ?? 'poe1';
let offset = 0;          // Deck clock minus log clock, learned from live lines (time zones, drift)
let prices = null;       // the current price list (ninja.prices)
let league = null;
let leagueList = [];
let cat = 0;
let page = 0;

// ---- tabs ------------------------------------------------------------------------------------

function show(tab) {
  for (const b of document.querySelectorAll('.rail button')) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
  for (const s of document.querySelectorAll('main .tab')) s.classList.toggle('active', s.dataset.tab === tab);
  if (tab === 'economy') loadPrices();
}
for (const b of document.querySelectorAll('.rail button')) deck.onTap(b, () => show(b.dataset.tab));
if (location.hash.length > 1) show(location.hash.slice(1)); // #economy etc., for building and testing

// ---- game and log ----------------------------------------------------------------------------

deck.on('connection', (ok) => renderStatus(ok));
deck.on('game', (g) => {
  if (g.variant && g.variant !== variant) {
    variant = g.variant;
    localStorage.setItem('poe.variant', variant);
    prices = null;
    league = null;
  }
  renderStatus(deck.connected);
});

deck.on('lines', (lines, { reset }) => {
  if (reset) session = newSession();
  let zoneChanged = false;
  for (const line of lines) {
    const ev = feed(session, line);
    if (ev === 'zone') zoneChanged = true;
  }
  if (!reset && session.now) {
    const skew = Date.now() - session.now;
    offset = Math.abs(skew) > 120_000 ? skew : 0; // a few seconds don't matter; time zones do
  }
  if (zoneChanged && !reset && session.zone?.kind === 'map') show('session');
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
    $('#run-sub').textContent = `${r.name}${r.deaths ? ` · ${r.deaths} death${r.deaths > 1 ? 's' : ''}` : ''}${r.portals > 1 ? ` · ${r.portals} entries` : ''}`;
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
  const runs = session.runs.slice(-7).reverse();
  $('#runs-count').textContent = session.runs.length ? `${session.runs.length} finished` : '';
  $('#runs').innerHTML = runs.length ? runs.map((r) => {
    const t = r.level ? tierOf(r.level, variant) : null;
    return `<div class="runrow"><span class="n">${esc(r.name)}</span><span class="t">${t ? `T${t}` : r.level ?? ''}</span>
      <span class="d${r.deaths ? ' bad' : ''}">${r.deaths ? `${r.deaths} ✝` : ''}</span><span class="tm">${clock(r.time)}</span></div>`;
  }).join('') : '<div class="muted">Finished maps show up here: time inside the map, tier, deaths.</div>';
}
setInterval(renderSession, 1000);
renderSession();

// ---- item: Awakened PoE Trade ---------------------------------------------------------------------
// Every copied item goes to APT's own price check (aptview.js); the "info" button sends the next one to
// its item check (item info, map check) instead.

let aptStarted = false;
let nextTarget = 'price-check';

function startApt() {
  if (aptStarted) return;
  aptStarted = true;
  apt.onHostError((e) => setItemNote(e.message === 'the game isn\'t in front' ? 'Path of Exile isn\'t in front on the PC' : e.message, 'bad'));
  apt.start($('#apt'));
}

deck.on('clipboard', (text, { replay }) => {
  if (!/^(Item Class|Rarity): /.test(text)) return;
  startApt();
  $('#item-empty').hidden = true;
  $('#apt').hidden = false;
  apt.check(text, nextTarget);
  nextTarget = 'price-check';
  if (!replay) show('item');
});

// ---- the Deck buttons -------------------------------------------------------------------------------
// A Deck button (pack.json "buttons") has the agent on the PC press Ctrl+C over the item under the
// cursor; the copy then arrives like any other.

deck.on('button', async (action) => {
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
    $('#eco-list').innerHTML = `<div class="muted">Couldn't load prices: ${esc(e.message)}</div>`;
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
