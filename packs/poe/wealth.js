// The Wealth tab: what your stash is worth, and how fast it grows, on the Deck while you map.
// The hub takes the snapshots (deckhost's wealth service): your stash tabs from Path of Exile's API with
// your own sign-in, priced by Exilence CE's code with poe.ninja's prices, every few minutes while the game
// runs. This page shows them: the total in divines, income per hour (Exilence's rule: the newest total
// minus the oldest of the last hour), tonight's gain, a goal, the biggest stacks and each tab's worth.
// Stash tabs are PoE 1 only in GGG's API.

import { deck } from '/sdk/deckpad.js';
import { keyboard } from './keyboard.js';

const API = `/api/packs/${location.pathname.split('/')[2]}`;
const $ = (s, root = document) => root.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const HOUR = 3600;
const SESSION_GAP = 90 * 60; // a pause this long between snapshots starts a new session

let root = null;
let game = 'poe1';
let note = () => {};
let goto = () => {};
let view = 'overview';      // overview | items | tabs
let span = 'session';       // session | day | league
let status = null;          // the hub's: {busy, progress, error, signedIn, worker, last, next, minutes}
let settings = null;        // wealth-settings: {league, tabs, minutes, auto, goal: {name, div}}
let latest = null;          // wealth-latest
let history = [];           // wealth-history-<league>: [{t, c, d, v}]
let leagues = null;
let tabList = null;         // for the tab picker
let itemPage = 0;
// Wealthy Exile's views, on the Deck: chart as value or income per hour, breakdown by kind or tab (in div or %),
// items searched, sorted, by kind, and some left out of the totals; the snapshots, with outliers removable.
let chartMode = 'value';    // value | hour
let breakBy = 'kind';       // kind | tab
let breakPct = false;
let itemSort = 'total';     // total | unit | stack | name
let itemQuery = '';
let itemKind = null;
let removing = null;        // the snapshot asked to be removed (a second tap removes it)

const api = async (path, init) => {
  const r = await fetch(`${API}${path}`, init);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(body.error ?? r.statusText), { status: r.status });
  return body;
};
const leagueKey = (l) => `wealth-history-${String(l).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'league'}`;

export function init(el, { variant, toast, goto: go }) {
  root = el;
  goto = go ?? goto;
  game = variant === 'poe2' ? 'poe2' : 'poe1';
  note = toast ?? note;
  root.addEventListener('click', onClick);
  deck.on('wealth', (w) => {
    status = { ...(status ?? {}), busy: !!w.busy, progress: w.progress ?? '', waitUntil: w.waitUntil ?? null, error: w.error ?? (w.busy ? '' : status?.error) };
    if (w.signedIn === false) status.signedIn = false; // GGG refused the sign-in during a snapshot
    if (w.updated) load(); else render();
  });
  setInterval(() => { if (root.isConnected && root.offsetParent) render(); }, 30_000); // "3 min ago"
  setInterval(tickWait, 1000);
}

export async function open() {
  await load();
}

async function load() {
  if (game === 'poe2') { render(); return; }
  try {
    [status, settings, latest] = await Promise.all([api('/wealth/status'), deck.store.get('wealth-settings'), deck.store.get('wealth-latest')]);
    settings ??= {};
    if (!settings.league && status.signedIn) {
      leagues ??= (await api('/wealth/leagues').catch(() => ({ leagues: [] }))).leagues;
      if (leagues?.[0]) { settings.league = leagues[0]; await saveSettings(); }
    }
    history = settings.league ? (await deck.store.get(leagueKey(settings.league))) ?? [] : [];
    if (latest && latest.league !== settings.league) latest = null;
  } catch (e) {
    status = { error: e.message };
  }
  render();
}

async function saveSettings() {
  await deck.store.set('wealth-settings', settings);
}

// A wait for GGG's rate limit, counted down: "· GGG's rate limit, 2:41 left".
function tickWait() {
  const el = root && $('#wl-wait', root);
  if (!el) return;
  const left = status?.waitUntil ? Math.ceil((Date.parse(status.waitUntil) - Date.now()) / 1000) : 0;
  el.textContent = left > 0 ? `GGG's rate limit · ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} left` : '';
}

// ---- numbers ---------------------------------------------------------------------------------------

const divOf = (p) => (p.d > 0 ? p.c / p.d : 0);
function fmtDiv(x, digits) {
  const a = Math.abs(x);
  const d = digits ?? (a >= 1000 ? 0 : a >= 10 ? 1 : 2);
  return x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}
const fmtChaos = (c) => `${Math.round(c).toLocaleString('en-US')}c`;
const signed = (x, f = fmtDiv) => `${x > 0 ? '+' : x < 0 ? '−' : ''}${f(Math.abs(x))}`;
function ago(t) {
  const s = Math.max(0, Date.now() / 1000 - t);
  return s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
}

// Exilence CE's income (domain/net_worth.rs): newest minus oldest total of the last hour's snapshots.
function incomePerHour(pts, now) {
  const inHour = pts.filter((p) => p.t > now - HOUR);
  return inHour.length >= 2 ? divOf(inHour[inHour.length - 1]) - divOf(inHour[0]) : null;
}

// The session: the newest run of snapshots without a long pause.
function sessionStart(pts) {
  let i = pts.length - 1;
  while (i > 0 && pts[i].t - pts[i - 1].t < SESSION_GAP) i -= 1;
  return Math.max(i, 0);
}

function series(pts, now) {
  if (span === 'session') return pts.slice(sessionStart(pts));
  if (span === 'day') return pts.filter((p) => p.t > now - 24 * HOUR);
  return pts;
}

// The pace for the goal: the session's average, divines per hour.
function sessionRate(pts) {
  const s = pts.slice(sessionStart(pts));
  if (s.length < 2) return null;
  const hours = (s[s.length - 1].t - s[0].t) / HOUR;
  return hours >= 0.25 ? (divOf(s[s.length - 1]) - divOf(s[0])) / hours : null;
}

// ---- drawing -----------------------------------------------------------------------------------------

function spark(pts) {
  if (pts.length < 2) return '<div class="wl-chart-empty muted">The chart starts with the second snapshot.</div>';
  const W = 600, H = 200, P = 6;
  const xs = pts.map((p) => p.t), ys = pts.map(divOf);
  const x0 = xs[0], x1 = xs[xs.length - 1] || x0 + 1;
  let y0 = Math.min(...ys), y1 = Math.max(...ys);
  if (y1 - y0 < 1e-9) { y0 -= 1; y1 += 1; }
  const X = (t) => P + ((t - x0) / (x1 - x0 || 1)) * (W - 2 * P);
  const Y = (v) => H - P - ((v - y0) / (y1 - y0)) * (H - 2 * P);
  const line = pts.map((p, i) => `${X(xs[i]).toFixed(1)},${Y(ys[i]).toFixed(1)}`).join(' ');
  const up = ys[ys.length - 1] >= ys[0];
  return `<svg class="wl-spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" data-up="${up}">
      <polygon points="${X(x0).toFixed(1)},${H - P} ${line} ${X(x1).toFixed(1)},${H - P}" />
      <polyline points="${line}" vector-effect="non-scaling-stroke" />
    </svg>
    <div class="wl-axis"><span>${fmtDiv(y1)}</span><span>${fmtDiv(y0)}</span></div>`;
}

function itemName(r) {
  const extra = [r.tier && `T${r.tier}`, r.links >= 5 && `${r.links}L`, r.level && r.frameType === 4 && `L${r.level}${r.quality ? `/${r.quality}q` : ''}`, r.corrupted && 'corr.', r.variant]
    .filter(Boolean).join(' ');
  return `${esc(r.name)}${extra ? ` <small>${esc(extra)}</small>` : ''}`;
}

function rowHTML(r, d) {
  return `<div class="wl-row"><img src="${esc(r.icon)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">
    <span class="wl-name">${itemName(r)}</span>
    <span class="wl-stack">${r.stack > 1 ? `×${r.stack.toLocaleString('en-US')}` : ''}</span>
    <b>${d > 0 && r.total >= d * 0.5 ? `${fmtDiv(r.total / d)} div` : fmtChaos(r.total)}</b></div>`;
}

// ---- kinds (poe.ninja's categories, as Wealthy Exile's breakdown groups them) -------------------------------

const KIND_NAMES = { 'divination-cards': 'Divination cards', 'skill-gems': 'Gems', 'delirium-orbs': 'Delirium orbs', 'unique-maps': 'Unique maps',
  'blighted-maps': 'Blighted maps', 'blight-ravaged-maps': 'Blight-ravaged maps', 'allflame-embers': 'Allflame embers', 'djinn-coins': 'Djinn coins' };
function kindOf(r) {
  const c = r.category;
  if (c?.startsWith('unique-') && c !== 'unique-maps') return 'Uniques';
  if (c) return KIND_NAMES[c] ?? c.replace(/-/g, ' ').replace(/^\w/, (x) => x.toUpperCase());
  return { 3: 'Uniques', 4: 'Gems', 5: 'Currency', 6: 'Divination cards' }[r.frameType] ?? 'Other';
}
const rowsOf = (snap) => snap.rows ?? snap.top ?? [];
const ignored = () => new Set(settings?.ignore ?? []);

// The total as shown: the snapshot's, with items left out since it was taken taken off now (and put back).
function shownTotal() {
  const ig = ignored();
  const outNow = rowsOf(latest).filter((r) => ig.has(r.key)).reduce((a, r) => a + r.total, 0);
  return latest.total + (latest.left ?? 0) - outNow;
}

// ---- views ---------------------------------------------------------------------------------------------

function render() {
  if (!root) return;
  if (game === 'poe2') {
    root.innerHTML = `<div class="item-empty"><b>No stash tracking for Path of Exile 2 yet</b>
      <span>GGG's API gives PoE 1 stash tabs only. Wealthy Exile doesn't do PoE 2 either, for the same reason.</span></div>`;
    return;
  }
  if (!status) { root.innerHTML = '<div class="muted">Loading…</div>'; return; }
  if (status.worker === false) {
    root.innerHTML = `<div class="item-empty"><b>The pricing worker isn't built on the Mac</b><span>cd host/wealth && cargo build --release</span></div>`;
    return;
  }
  // Signed out with nothing kept: the sign-in screen. Signed out with snapshots kept (GGG's sign-in ends
  // after 28 days, or earlier if GGG revokes it): they stay readable, under a bar to sign in again.
  const out = !status.signedIn;
  if (out && !latest && !history.length) { renderSignIn(); return; }
  const at = latest && new Date(latest.at);
  const when = at ? `${ago(at / 1000)} (${at.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })})` : '';
  const head = `<nav class="ch-nav wl-nav">${[['overview', 'Overview'], ['items', 'Items'], ['snapshots', 'Snapshots'], ['tabs', 'Stash tabs']]
    .map(([v, l]) => `<button data-v="${v}" aria-selected="${view === v}">${l}</button>`).join('')}
    <span class="wl-sync">${latest ? `Updated ${when}${out ? '' : ` · every ${status.minutes} min while PoE runs`}` : ''}</span>
    ${out ? '' : `<button class="chip btn" data-act="now" ${status.busy ? 'disabled' : ''}>⟳ Update now</button>`}</nav>`;
  // What a running snapshot is doing, on a line of its own (it can be long: a tab's name and a wait).
  const line = out ? `<div class="wl-progress wl-reauth"><span><b>Signed out of Path of Exile.</b> This is your stash as of ${when ? `the last update, ${esc(when)}` : 'the last update'}; nothing updates until you sign in again.</span>
      <button class="ch-btn primary" data-act="signin">Sign in again</button></div>`
    : status.busy ? `<div class="wl-progress"><i class="wl-spin"></i><span>${esc(status.progress || 'Updating…')}</span><b id="wl-wait"></b></div>`
    : status.error ? `<div class="wl-progress bad"><span>${esc(status.error)}</span></div>` : '';
  const body = view === 'items' ? viewItems() : view === 'tabs' ? viewTabs() : view === 'snapshots' ? viewSnapshots() : viewOverview();
  root.innerHTML = `${head}${line}<div class="wl-body">${body}</div>`;
  tickWait();
}

function renderSignIn() {
  root.innerHTML = `<div class="item-empty wl-signin"><b>See your stash's worth while you map</b>
    <span>Sign in with your Path of Exile account once: DeckPad reads your stash tabs through GGG's API (your own app,
      on the Mac), prices them with Exilence CE's pricing and poe.ninja, and keeps the history. The sign-in lasts about four weeks.</span>
    <button class="ch-btn wide primary" data-act="signin">Sign in with Path of Exile</button>
    ${status.error ? `<span class="bad">${esc(status.error)}</span>` : ''}
    <span class="muted">Opens in the Web tab; tap 📋 Paste there for a password you copied on the Mac or phone. You come back here by yourself once signed in. Wealthy Exile is under Web → Sites.</span></div>`;
}

function viewOverview() {
  if (!latest) {
    return `<div class="item-empty"><b>No snapshot yet</b><span>${status.busy ? 'The first one is under way: it reads every tab once, which takes a minute or two.' : `Tap Update now, or start Path of Exile: one comes every ${status.minutes} minutes while it runs.`}</span>
      <span class="muted">League: ${esc(settings?.league ?? '–')} · change it under Stash tabs.</span></div>`;
  }
  const now = Date.now() / 1000;
  const d = latest.divine;
  const pts = history.length ? history : [{ t: Date.parse(latest.at) / 1000, c: latest.total, d }];
  const total = shownTotal() / d;
  const perHour = incomePerHour(pts, now);
  const s0 = pts[sessionStart(pts)];
  const tonight = total - divOf(s0);
  const goal = settings.goal;
  const rate = sessionRate(pts);
  const goalText = !goal?.div ? 'Tap to set one'
    : total >= goal.div ? 'Reached'
    : rate > 0 ? `${fmtDiv((goal.div - total) / rate, 1)} h at tonight's pace` : 'needs a session pace first';
  return `<div class="wl-top">
      <div class="wl-total"><span>Stash · ${esc(latest.league)}</span><b>${fmtDiv(total)}<small> div</small></b><em>${fmtChaos(shownTotal())} · ${latest.items.toLocaleString('en-US')} items${ignored().size ? ` · ${ignored().size} left out` : ''}</em></div>
      <div class="tile"><span>Last hour</span><b class="${perHour > 0 ? 'good' : perHour < 0 ? 'bad' : ''}">${perHour === null ? '–' : `${signed(perHour)} div`}</b></div>
      <div class="tile"><span>Session, since ${new Date(s0.t * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span><b class="${tonight > 0 ? 'good' : tonight < 0 ? 'bad' : ''}">${signed(tonight)} div</b></div>
      <div class="tile"><span>Divine Orb</span><b>${fmtChaos(d)}</b></div>
      <button class="tile wl-goal" data-act="goal"><span>Goal${goal?.name ? `: ${esc(goal.name)}` : ''}${goal?.div ? ` · ${fmtDiv(goal.div, 0)} div` : ''}</span><b>${goalText}</b></button>
    </div>
    <div class="wl-mid">
      <div class="wl-chart"><div class="wl-spans">${[['session', 'Session'], ['day', '24 h'], ['league', 'League']]
        .map(([v, l]) => `<button class="chip btn" data-span="${v}" aria-pressed="${span === v}">${l}</button>`).join('')}
        <span class="grow"></span><button class="chip btn" data-act="chart">${chartMode === 'value' ? 'Value ⇄' : 'Per hour ⇄'}</button></div>
        ${chartMode === 'value' ? spark(series(pts, now)) : bars(series(pts, now))}</div>
      <div class="wl-list"><h4>Biggest stacks</h4>${rowsOf(latest).filter((r) => !ignored().has(r.key)).slice(0, 10).map((r) => rowHTML(r, d)).join('') || '<div class="muted">Nothing priced</div>'}</div>
      ${breakdown(d)}
    </div>`;
}

// Wealthy Exile's breakdown: by kind (poe.ninja's categories) or by tab, in divines or a share of the total.
function breakdown(d) {
  const ig = ignored();
  let parts;
  if (breakBy === 'kind') {
    const by = new Map();
    for (const r of rowsOf(latest)) if (!ig.has(r.key)) by.set(kindOf(r), (by.get(kindOf(r)) ?? 0) + r.total);
    parts = [...by].map(([name, value]) => ({ name, value }));
  } else {
    parts = latest.tabs.map((t) => ({ name: t.name || '(no name)', colour: t.colour, value: latest.values[t.id] ?? 0,
      age: t.readAt && Date.parse(latest.at) - Date.parse(t.readAt) > 90_000 ? ago(Date.parse(t.readAt) / 1000) : '' }));
  }
  parts.sort((a, b) => b.value - a.value);
  const sum = parts.reduce((a, p) => a + p.value, 0) || 1;
  const max = Math.max(...parts.map((p) => p.value), 1);
  const fmt = (v) => (breakPct ? `${(100 * v / sum).toFixed(v / sum < 0.1 ? 1 : 0)}%` : fmtDiv(v / d));
  return `<div class="wl-list"><div class="wl-bhead"><button class="chip btn" data-act="breakby">${breakBy === 'kind' ? 'By kind ⇄' : 'By tab ⇄'}</button>
      <button class="chip btn" data-act="breakunit">${breakPct ? 'In % ⇄' : 'In div ⇄'}</button></div>
    ${parts.slice(0, 10).map((p) => `<div class="wl-tab"><span style="--c:#${esc(p.colour || 'c8a46a')}">${esc(p.name)}${p.age ? `<small> · read ${p.age}</small>` : ''}</span>
      <i style="width:${(100 * p.value / max).toFixed(1)}%"></i><b>${fmt(p.value)}</b></div>`).join('')}
    ${parts.length > 10 ? `<div class="muted">+ ${parts.length - 10} more: ${fmt(parts.slice(10).reduce((a, p) => a + p.value, 0))}</div>` : ''}</div>`;
}

// Income per hour between snapshots, as bars (Wealthy Exile's "Hourly").
function bars(pts) {
  if (pts.length < 2) return '<div class="wl-chart-empty muted">Needs two snapshots.</div>';
  const rates = [];
  for (let i = 1; i < pts.length; i++) {
    const h = (pts[i].t - pts[i - 1].t) / HOUR;
    if (h > 0 && pts[i].t - pts[i - 1].t < SESSION_GAP) rates.push((divOf(pts[i]) - divOf(pts[i - 1])) / h);
  }
  if (!rates.length) return '<div class="wl-chart-empty muted">No snapshots close enough together yet.</div>';
  const W = 600, H = 200, mid = H / 2;
  const top = Math.max(...rates.map(Math.abs), 0.01);
  const w = W / rates.length;
  return `<svg class="wl-bars" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${rates.map((r, i) => {
    const h = (Math.abs(r) / top) * (mid - 4);
    return `<rect x="${(i * w + 1).toFixed(1)}" y="${(r >= 0 ? mid - h : mid).toFixed(1)}" width="${Math.max(w - 2, 1).toFixed(1)}" height="${h.toFixed(1)}" data-up="${r >= 0}"/>`;
  }).join('')}<line x1="0" x2="${W}" y1="${mid}" y2="${mid}"/></svg>
    <div class="wl-axis"><span>+${fmtDiv(top)}/h</span><span>−${fmtDiv(top)}/h</span></div>`;
}

const PER_PAGE = 8;
function viewItems() {
  if (!latest) return '<div class="muted">No snapshot yet.</div>';
  const ig = ignored();
  const all = rowsOf(latest);
  const kinds = [...new Set(all.map(kindOf))];
  const q = itemQuery.toLowerCase();
  const sorters = { total: (a, b) => b.total - a.total, unit: (a, b) => b.unit - a.unit, stack: (a, b) => b.stack - a.stack, name: (a, b) => a.name.localeCompare(b.name) };
  const rows = all.filter((r) => (!itemKind || kindOf(r) === itemKind) && (!q || r.name.toLowerCase().includes(q))).sort(sorters[itemSort]);
  const pages = Math.max(1, Math.ceil(rows.length / PER_PAGE));
  itemPage = Math.min(itemPage, pages - 1);
  const names = Object.fromEntries(latest.tabs.map((t) => [t.id, t.name]));
  return `<div class="wl-ibar"><button class="wk-q wl-search" data-act="search">${itemQuery ? `🔍 ${esc(itemQuery)}` : '🔍 Search items…'}</button>
      ${[['total', 'Value'], ['unit', 'Price'], ['stack', 'Quantity'], ['name', 'Name']].map(([k, l]) => `<button class="chip btn" data-sort="${k}" aria-pressed="${itemSort === k}">${l}</button>`).join('')}</div>
    <div class="wl-kinds"><button class="chip btn" data-kind="" aria-pressed="${!itemKind}">All kinds</button>${kinds.map((k) => `<button class="chip btn" data-kind="${esc(k)}" aria-pressed="${itemKind === k}">${esc(k)}</button>`).join('')}</div>
    <div class="wl-items">${rows.slice(itemPage * PER_PAGE, (itemPage + 1) * PER_PAGE).map((r) => `<div class="wl-irow" data-out="${ig.has(r.key)}">
      <img src="${esc(r.icon)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">
      <span class="wl-name">${itemName(r)}<small>${esc(names[r.tab] ?? '')}${kindOf(r) !== names[r.tab] ? ` · ${esc(kindOf(r))}` : ''}${r.listings != null ? ` · ${r.listings} listings` : ''}</small></span>
      <span class="wl-stack">${r.stack > 1 ? `×${r.stack.toLocaleString('en-US')}` : ''}</span>
      <span class="wl-unit">${fmtChaos(r.unit)} each</span>
      <span class="wl-trend ${r.trend > 0 ? 'good' : r.trend < 0 ? 'bad' : ''}">${r.trend == null ? '' : `${signed(r.trend, (x) => x.toFixed(0))}% 7d`}</span>
      <b>${fmtDiv(r.total / latest.divine)} div</b>
      <button class="wl-out" data-out="${esc(r.key)}" title="Leave out of the totals">${ig.has(r.key) ? '↺' : '✕'}</button></div>`).join('') || '<div class="muted">Nothing matches.</div>'}</div>
    <div class="pager"><button data-page="-1" ${itemPage === 0 ? 'disabled' : ''}>▲ Higher</button><span>${itemPage + 1} / ${pages} · ${rows.length} items · ✕ leaves one out of the totals</span>
      <button data-page="1" ${itemPage >= pages - 1 ? 'disabled' : ''}>▼ Lower</button></div>`;
}

// Wealthy Exile's snapshot list: each one's total and change; an outlier (a mirror in a trade, items in your
// inventory) can be removed from the history.
let snapPage = 0;
function viewSnapshots() {
  const pts = [...history].reverse();
  if (!pts.length) return '<div class="muted">No snapshots yet.</div>';
  const per = 8;
  const pages = Math.max(1, Math.ceil(pts.length / per));
  snapPage = Math.min(snapPage, pages - 1);
  return `<div class="wl-items">${pts.slice(snapPage * per, (snapPage + 1) * per).map((p, i) => {
      const prev = pts[snapPage * per + i + 1];
      const ch = prev ? divOf(p) - divOf(prev) : null;
      const when = new Date(p.t * 1000);
      return `<div class="wl-srow"><span>${when.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} · ${when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
        <b>${fmtDiv(divOf(p))} div</b><span class="${ch > 0 ? 'good' : ch < 0 ? 'bad' : ''}">${ch === null ? '' : `${signed(ch)} div`}</span>
        <span class="muted">${fmtChaos(p.d)}/div</span>
        <button class="wl-out" data-del="${p.t}">${removing === p.t ? 'Remove?' : '✕'}</button></div>`;
    }).join('')}</div>
    <div class="pager"><button data-spage="-1" ${snapPage === 0 ? 'disabled' : ''}>▲ Newer</button><span>${snapPage + 1} / ${pages} · ${pts.length} snapshots in ${esc(settings.league)}</span>
      <button data-spage="1" ${snapPage >= pages - 1 ? 'disabled' : ''}>▼ Older</button></div>`;
}

function viewTabs() {
  if (!status.signedIn) return '<div class="item-empty"><b>Sign in to choose tabs</b><span>The league and tab list come from Path of Exile.</span></div>';
  if (tabList === null) {
    tabList = 'loading';
    api(`/wealth/tabs?league=${encodeURIComponent(settings.league ?? '')}`).then((t) => { tabList = t; render(); }, (e) => { tabList = { error: e.message }; render(); });
    leagues ??= [];
    api('/wealth/leagues').then((l) => { leagues = l.leagues; render(); }, () => {});
  }
  const minutes = [5, 10, 20, 30, 60];
  const auto = settings.auto !== false;
  return `<div class="wl-set">
      <div class="wl-setrow"><span>League</span>${(leagues ?? []).map((l) => `<button class="chip btn" data-league="${esc(l)}" aria-pressed="${l === settings.league}">${esc(l)}</button>`).join('')}</div>
      <div class="wl-setrow"><span>Automatic</span><button class="chip btn" data-act="auto" aria-pressed="${auto}">${auto ? 'On while PoE runs' : 'Off'}</button>
        ${minutes.map((m) => `<button class="chip btn" data-min="${m}" aria-pressed="${(settings.minutes || 20) === m}">${m} min</button>`).join('')}</div>
      <div class="wl-setrow"><span>Tabs</span><button class="chip btn" data-act="cheap">One-read tabs</button><button class="chip btn" data-act="all">All</button><button class="chip btn" data-act="none">None</button>
        <span class="muted">${Array.isArray(tabList) ? costLine(tabList) : ''}</span></div>
      <div class="wl-tabs">${tabList === 'loading' ? '<div class="muted">Asking Path of Exile…</div>'
        : tabList?.error ? `<div class="bad">${esc(tabList.error)}</div>`
        : tabList.map((t) => `<button class="wl-tabpick" data-tab="${esc(t.id)}" aria-pressed="${t.selected}" data-heavy="${t.reads > 1}" style="--c:#${esc(t.colour || '7d725f')}">${esc(t.name || '(no name)')}
            <small>${esc(t.type.replace(/Stash$/, '').replace(/([a-z])([A-Z])/g, '$1 $2'))}${t.folder ? ` · in ${esc(t.folder)}` : ''} · ${t.guess && t.reads > 1 ? '~' : ''}${t.reads} read${t.reads === 1 ? '' : 's'}${t.reads > 1 ? ', hourly' : ''}</small></button>`).join('')}</div>
    </div>`;
}

// What the choice costs: GGG allows 30 tab reads per 5 minutes on an account (stash-request-limit).
function costLine(list) {
  const on = list.filter((t) => t.selected);
  const light = on.filter((t) => t.reads === 1).length;
  const heavy = on.filter((t) => t.reads > 1).reduce((a, t) => a + t.reads, 0);
  return `Each snapshot: ${light} read${light === 1 ? '' : 's'}${heavy ? `, plus ${heavy} once an hour for the big tabs` : ''}. GGG allows 30 every 5 minutes; a snapshot within that takes seconds.`;
}

// ---- taps -----------------------------------------------------------------------------------------------

async function saveTabs(defaults = false) {
  const chosen = tabList.filter((t) => t.selected).map((t) => t.id);
  settings.tabs = defaults ? null : chosen; // null: the one-read tabs, whatever tabs you add later
  if (!chosen.length) note('No tabs chosen: snapshots stop until you pick some');
  await saveSettings();
}

async function onClick(e) {
  const b = e.target.closest('button');
  if (!b || !root.contains(b)) return;
  const d = b.dataset;
  if (d.v) { view = d.v; if (view === 'tabs') tabList = null; render(); return; }
  if (d.span) { span = d.span; render(); return; }
  if (d.act === 'chart') { chartMode = chartMode === 'value' ? 'hour' : 'value'; render(); return; }
  if (d.act === 'breakby') { breakBy = breakBy === 'kind' ? 'tab' : 'kind'; render(); return; }
  if (d.act === 'breakunit') { breakPct = !breakPct; render(); return; }
  if (d.sort) { itemSort = d.sort; itemPage = 0; render(); return; }
  if (d.kind !== undefined) { itemKind = d.kind || null; itemPage = 0; render(); return; }
  if (d.act === 'search') {
    const names = [...new Set(rowsOf(latest ?? {}).map((r) => r.name))];
    const q = await keyboard({ title: 'Search your stash', value: itemQuery, suggest: (t) => names.filter((n) => n.toLowerCase().includes(t.toLowerCase())).slice(0, 6) });
    if (q !== null) { itemQuery = q; itemPage = 0; render(); }
    return;
  }
  if (d.out) {
    const ig = ignored();
    if (ig.has(d.out)) ig.delete(d.out); else ig.add(d.out);
    settings.ignore = [...ig];
    await saveSettings();
    note(ig.has(d.out) ? 'Left out of the totals (history counts it from the next snapshot)' : 'Counted again');
    render();
    return;
  }
  if (d.spage) { snapPage += Number(d.spage); removing = null; render(); return; }
  if (d.del) {
    const t = Number(d.del);
    if (removing !== t) { removing = t; render(); return; }
    history = history.filter((p) => p.t !== t);
    removing = null;
    await deck.store.set(leagueKey(settings.league), history);
    note('Snapshot removed from the history');
    render();
    return;
  }
  if (d.page) { itemPage += Number(d.page); render(); return; }
  if (d.act === 'signin') { window.open(`${location.origin}/ggg/signin`); waitForSignIn(); return; }
  if (d.act === 'now') {
    try { await api('/wealth/snapshot', { method: 'POST' }); status.busy = true; status.progress = 'Starting'; render(); } catch (err) { note(err.message); }
    return;
  }
  if (d.act === 'goal') {
    const name = await keyboard({ title: 'Saving up for (optional)', value: settings.goal?.name ?? '',
      suggest: (q) => latest?.top.map((r) => r.name).filter((n) => n.toLowerCase().includes(q.toLowerCase())).slice(0, 6) ?? [] });
    if (name === null) return;
    const div = await keyboard({ title: 'Goal in divines (your whole stash)', value: settings.goal?.div ? String(settings.goal.div) : '' });
    if (div === null) return;
    const n = Number(div.replace(/[^\d.]/g, ''));
    settings.goal = n > 0 ? { name, div: n } : null;
    await saveSettings();
    render();
    return;
  }
  if (d.league) {
    settings.league = d.league;
    await saveSettings();
    tabList = null;
    latest = null;
    history = (await deck.store.get(leagueKey(settings.league))) ?? [];
    render();
    return;
  }
  if (d.min) { settings.minutes = Number(d.min); await saveSettings(); status.minutes = settings.minutes; render(); return; }
  if (d.act === 'auto') { settings.auto = settings.auto === false; await saveSettings(); render(); return; }
  if (Array.isArray(tabList)) {
    if (d.tab) { const t = tabList.find((x) => x.id === d.tab); t.selected = !t.selected; }
    else if (d.act === 'all' || d.act === 'none') for (const t of tabList) t.selected = d.act === 'all';
    else if (d.act === 'cheap') for (const t of tabList) t.selected = t.reads === 1;
    else return;
    await saveTabs(d.act === 'cheap');
    render();
  }
}

// After "Sign in", the browser view covers this page; check back until the hub has a token.
function waitForSignIn() {
  let tries = 0;
  const t = setInterval(async () => {
    tries += 1;
    const s = await api('/wealth/status').catch(() => null);
    if (s?.signedIn || tries > 200) {
      clearInterval(t);
      if (s?.signedIn) { note('Signed in to Path of Exile'); tabList = null; goto('wealth'); load(); }
    }
  }, 3000);
}
