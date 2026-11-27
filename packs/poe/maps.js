// The Session tab's map list, after Exile-UI's map tracker: this session's maps, every map you've run (kept
// on the Mac, so it outlives the log's history), and per-map numbers (its "statlas"): how often, how fast,
// deaths, kills, and how often each content showed up. Content icons are Exile-UI's (exileui/icons).
//
// Kills: like Exile-UI, the agent types /kills in chat (Enter, paste, Enter) once you're back in your
// hideout or town after a map, and the log's answer gives the count. Off until you turn it on.

import { deck } from '/sdk/deckpad.js';
import { clock, tierOf } from './session.js';
import { EUI } from './shared.js';

const $ = (s, root = document) => root.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const MAX = 3000;
const PAGE = 7;

let game = 'poe1';
let history = [];          // finished runs, oldest first: {name, id, level, start, time, deaths, portals, content, kills}
let known = new Set();     // id@start of the runs in history
let view = 'recent';
let page = 0;
let kills = false;
let asked = null;          // the run /kills was last typed for
let saveTimer = null;
let root = null;
let onNote = () => {};

export async function init(el, { variant, note } = {}) {
  root = el;
  game = variant === 'poe2' ? 'poe2' : 'poe1';
  onNote = note ?? onNote;
  history = (await deck.store.get(`maps-${game}`)) ?? [];
  known = new Set(history.map(key));
  kills = !!(await deck.store.get(`kills-${game}`));
  root.addEventListener('click', onClick);
}

const key = (r) => `${r.id}@${r.start}`;

// Finished runs (from the log's history or live) go into the history once.
export function record(runs) {
  let added = false;
  for (const r of runs) {
    if (r.end === null || known.has(key(r))) continue;
    known.add(key(r));
    history.push({ name: r.name, id: r.id, level: r.level, start: r.start, time: r.time, deaths: r.deaths, portals: r.portals, content: [...(r.content ?? [])], kills: r.kills ?? null });
    added = true;
  }
  if (!added) return;
  history.sort((a, b) => a.start - b.start);
  if (history.length > MAX) history = history.slice(-MAX);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => deck.store.set(`maps-${game}`, history).catch(() => {}), 2000);
}

// A /kills answer updated a run that's already in the history (it comes after the map ends).
export function updateKills(run) {
  const h = history.find((x) => key(x) === key(run));
  if (h && run.kills !== null && h.kills !== run.kills) {
    h.kills = run.kills;
    deck.store.set(`maps-${game}`, history).catch(() => {});
  }
}

// Live zone changes: type /kills when you're back from a map (and before your first, for a starting count).
export async function zone(session) {
  if (!kills || !session.run || !deck.game?.foreground) return;
  const z = session.zone?.kind;
  const run = session.run;
  const back = (z === 'hideout' || z === 'town') && run.killsStart !== null && run.kills === null && asked !== `${key(run)}:after`;
  const first = z === 'map' && run.killsStart === null && asked !== `${key(run)}:before`;
  if (!back && !first) return;
  asked = `${key(run)}:${back ? 'after' : 'before'}`;
  try {
    await deck.paste('/kills', ['enter', 'ctrl+v', 'enter']);
  } catch (e) {
    onNote(`Couldn't type /kills: ${e.message}`);
  }
}

// ---- the list -----------------------------------------------------------------------------------------

const icon = (c) => `<img class="ci" src="${EUI}icons/${encodeURIComponent(c)}.png" alt="${esc(c)}" title="${esc(c)}">`;

function row(r) {
  const t = r.level ? tierOf(r.level, game) : null;
  return `<div class="runrow"><span class="n">${esc(r.name)}</span><span class="c">${(r.content ?? []).map(icon).join('')}</span>
    <span class="t">${t ? `T${t}` : r.level ?? ''}</span><span class="k">${r.kills !== null && r.kills !== undefined ? `${r.kills.toLocaleString()} ☠` : ''}</span>
    <span class="d${r.deaths ? ' bad' : ''}">${r.deaths ? `${r.deaths} ✝` : ''}</span><span class="tm">${clock(r.time)}</span></div>`;
}

function atlas() {
  const by = new Map();
  for (const r of history) {
    const a = by.get(r.name) ?? { name: r.name, runs: 0, time: 0, best: Infinity, deaths: 0, kills: 0, killed: 0, content: {} };
    a.runs += 1;
    a.time += r.time;
    a.best = Math.min(a.best, r.time);
    a.deaths += r.deaths;
    if (r.kills !== null && r.kills !== undefined) { a.kills += r.kills; a.killed += 1; }
    for (const c of r.content ?? []) a.content[c] = (a.content[c] ?? 0) + 1;
    by.set(r.name, a);
  }
  return [...by.values()].sort((a, b) => b.runs - a.runs);
}

export function render(session) {
  if (!root) return;
  const head = `<div class="runs-head">
      <div class="seg small">${[['recent', 'This session'], ['history', 'All maps'], ['atlas', 'Per map']].map(([v, l]) => `<button data-view="${v}" aria-pressed="${view === v}">${l}</button>`).join('')}</div>
      <span class="grow"></span>
      <button class="chip btn" data-act="kills" aria-pressed="${kills}">Kills: ${kills ? 'on' : 'off'}</button>
    </div>`;
  let body = '';
  let pages = 1;
  if (view === 'atlas') {
    const list = atlas();
    pages = Math.max(1, Math.ceil(list.length / PAGE));
    page = Math.min(page, pages - 1);
    body = list.slice(page * PAGE, (page + 1) * PAGE).map((a) => `<div class="runrow atlas"><span class="n">${esc(a.name)}<small>${a.runs}×</small></span>
      <span class="c">${Object.entries(a.content).sort((x, y) => y[1] - x[1]).slice(0, 6).map(([c, n]) => `<span class="cn">${icon(c)}${Math.round((100 * n) / a.runs)}%</span>`).join('')}</span>
      <span class="k">${a.killed ? `${Math.round(a.kills / a.killed).toLocaleString()} ☠` : ''}</span>
      <span class="d${a.deaths ? ' bad' : ''}">${a.deaths ? `${a.deaths} ✝` : ''}</span><span class="tm">${clock(a.time / a.runs)}<small>best ${clock(a.best)}</small></span></div>`).join('')
      || '<div class="muted">Maps you run show up here with their averages.</div>';
  } else {
    const list = view === 'history' ? [...history].reverse() : [...session.runs].reverse();
    pages = Math.max(1, Math.ceil(list.length / PAGE));
    page = Math.min(page, pages - 1);
    body = list.slice(page * PAGE, (page + 1) * PAGE).map(row).join('')
      || '<div class="muted">Finished maps show up here: time inside, tier, what was in it, kills, deaths.</div>';
  }
  const pager = pages > 1 ? `<div class="runs-pager"><button data-page="-1"${page === 0 ? ' disabled' : ''}>▲</button><span>${page + 1}/${pages}</span><button data-page="1"${page >= pages - 1 ? ' disabled' : ''}>▼</button></div>` : '';
  root.innerHTML = `${head}<div class="runs-body"><div class="runs-list">${body}</div>${pager}</div>`;
}

let last = null;
export function remember(session) { last = session; }

async function onClick(e) {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.view) { view = b.dataset.view; page = 0; }
  else if (b.dataset.page) page = Math.max(0, page + Number(b.dataset.page));
  else if (b.dataset.act === 'kills') {
    kills = !kills;
    await deck.store.set(`kills-${game}`, kills);
    onNote(kills ? 'Kills on: after each map, the PC types /kills in chat (Enter, paste, Enter), like Exile-UI' : 'Kills off');
  }
  if (last) render(last);
}
