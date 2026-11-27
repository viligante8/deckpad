// Exile-UI's leveling guide (its act-tracker) on the Deck: the default guide, page by page, moving on when
// the game's log says you entered the page's target area, with the area's layouts beside it. For PoE 2,
// where exile-leveling has no route. Its data and icons come from exileui/leveling (exileui-sync.mjs); its
// rules are ported from modules/leveling tracker.ahk (Leveltracker_Progress, Leveltracker_PageDraw):
//
//   - a page's target is the areaid in its lines (not in "(hint)_" lines; " ;" starts an author's comment)
//   - pages with a condition (["league-start", "yes"]) show only when it holds
//   - "optional:", "leaguestart:" and "twinkrun:" lines show by your settings; a hint follows its line
//   - colours: areas FEC076, the word after "kill" and arenas FF8111, <placeholders> FFDB1F, (quest:) lime,
//     (color:x) the next word; (img:x) its icon
//   - PoE 2: your level against the area's (green while within 3 + level/16, Exile-UI's rule) and the
//     area's recommended levels

import { deck } from '/sdk/deckpad.js';
import { EUI } from './shared.js';
import * as layouts from './layouts.js';

const $ = (s, root = document) => root.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const LEVEL = `${EUI}leveling/`;

let game = 'poe2';
let root = null;
let pages = [];        // {act, lines, condition}
let areas = {};        // id → {name, act, recommendation}
let words = {};
let settings = { leaguestart: true, optionals: true };
let progress = 0;
let zone = null;       // {id, level}
let level = null;
let lo = {};           // layout state for the current area
let loArea = null;
let showSettings = false;

export async function init(el, { variant }) {
  root = el;
  game = variant === 'poe1' ? 'poe1' : 'poe2';
  const [g, a, w, s, p] = await Promise.all([
    fetch(`${LEVEL}guide-${game}.json`).then((r) => r.json()),
    fetch(`${LEVEL}areas-${game}.json`).then((r) => r.json()),
    fetch(`${LEVEL}words.json`).then((r) => r.json()),
    deck.store.get(`guide-settings-${game}`),
    deck.store.get(`guide-progress-${game}`),
  ]);
  words = w;
  settings = { ...settings, ...(s ?? {}) };
  progress = p ?? 0;
  g.forEach((act, ai) => act.forEach((page) => pages.push(Array.isArray(page) ? { act: ai + 1, lines: page } : { act: ai + 1, lines: page.lines, condition: page.condition })));
  a.forEach((act, ai) => act.forEach((x) => { areas[x.id] = { ...x, act: ai + 1 }; }));
  root.addEventListener('click', onClick);
  skip();
  render();
}

// ---- the rules -------------------------------------------------------------------------------------------

const holds = (page) => !page?.condition || (page.condition[0] === 'league-start' && (page.condition[1] === 'yes') === settings.leaguestart);

function skip() {
  while (progress < pages.length - 1 && !holds(pages[progress])) progress += 1;
}

// The page's lines as shown, comments cut, the hidden kinds left out (a hint goes with its line).
function shown(page) {
  const out = [];
  let hideHints = false;
  for (const raw of page.lines) {
    const line = raw.includes(' ;') ? raw.slice(0, raw.indexOf(' ;')) : raw;
    const hint = line.includes('(hint)_');
    if (hint) { if (!hideHints) out.push(line); continue; }
    hideHints = (!settings.optionals && line.includes(words.optional)) || (!settings.leaguestart && line.includes(words.league))
      || (settings.leaguestart && line.includes(words.twink));
    if (!hideHints) out.push(line);
  }
  return out;
}

function target(page) {
  let t = null;
  for (const line of shown(page)) {
    if (line.includes('(hint)_')) continue;
    for (const w of line.split(' ')) if (w.includes('areaid')) t = w.replace('areaid', '').replace(/[^\w]/g, '');
  }
  return t;
}

async function save() {
  await deck.store.set(`guide-progress-${game}`, progress);
}

function advance(by) {
  let p = progress;
  do { p += by; } while (p > 0 && p < pages.length - 1 && !holds(pages[p]));
  progress = Math.max(0, Math.min(pages.length - 1, p));
  save();
  render();
}

// ---- from the log ----------------------------------------------------------------------------------------

const AREA = /Generating level (\d+) area "([^"]+)"/;

// Live lines only (the log's history holds older runs): entering the page's target moves on.
export function lines(ls, { reset }) {
  for (const l of ls) {
    const m = AREA.exec(l);
    if (!m) continue;
    zone = { id: m[2].toLowerCase(), level: +m[1] };
    if (!reset && pages.length && zone.id === target(pages[progress])) {
      advance(1);
      continue;
    }
  }
  if (zone && zone.id !== loArea) { loArea = zone.id; lo = {}; }
  render();
}

export function setLevel(n) { if (n !== level) { level = n; render(); } }

// ---- rendering ---------------------------------------------------------------------------------------------

function words_(line) {
  const hint = line.includes('(hint)_');
  let s = line.replace(/\(hint\)_+/, '').replace(words.optional, '').replace(words.league, '').replace(words.twink, '').trim();
  const out = [];
  let kill = false;
  for (let part of s.replace(/ \|\| /g, ' ‖ ').split(' ')) {
    if (!part) continue;
    if (part === '‖') { out.push('<span class="gd-sep">·</span>'); continue; }
    let color = null;
    const c = /\(color:([0-9a-z]+)\)/i.exec(part);
    if (c) { color = /^[0-9a-f]{6}$/i.test(c[1]) ? `#${c[1]}` : c[1]; part = part.replace(c[0], ''); }
    const img = /\(img:([^)]+)\)/.exec(part);
    if (img) { out.push(`<img class="gd-ic" src="${LEVEL}${encodeURIComponent(img[1].replace(/ /g, '_'))}.png" alt="">`); part = part.replace(img[0], ''); if (!part) continue; }
    let text = part;
    let cls = '';
    if (part.includes('areaid')) {
      const id = part.replace('areaid', '').replace(/[^\w]/g, '');
      text = areas[id]?.name ?? id;
      cls = 'gd-area';
    } else if (part.includes('(quest:')) {
      text = part.replace(/\(quest:([^)]*)\)/, '$1');
      cls = 'gd-quest';
    } else if (part.startsWith('<')) {
      text = part.replace(/[<>]/g, '');
      cls = 'gd-ph';
    } else if (kill || part.startsWith('arena:')) {
      text = part.replace('arena:', '');
      cls = 'gd-kill';
    }
    kill = part === words.kill;
    out.push(`<span class="${cls}"${color ? ` style="color:${esc(color)}"` : ''}>${esc(text.replace(/_/g, ' '))}</span>`);
  }
  return `<div class="gd-line${hint ? ' hint' : ''}">${out.join(' ')}</div>`;
}

function levelHTML() {
  if (!level || !zone) return '';
  const town = /^hideout|_town$/i.test(zone.id);
  const diff = level - zone.level;
  let tone = 'ok';
  if (game === 'poe2') {
    const gap = 3 + Math.floor(level / 16) - Math.abs(diff);
    tone = diff > 0 ? (diff === 1 ? 'warn' : 'bad') : gap > 0 ? 'ok' : gap === 0 ? 'meh' : gap === -1 ? 'warn' : 'bad';
  }
  const rec = areas[zone.id]?.recommendation;
  return `<div class="gd-level" data-tone="${town ? '' : tone}"><span>Level</span><b>${level}</b>${town ? '' : `<small>area ${zone.level} (${diff > 0 ? '+' : ''}${diff})</small>`}
    ${rec ? `<small>recommended ${esc(rec.replace('|', `| ${level} |`))}</small>` : ''}</div>`;
}

async function render() {
  if (!root || !pages.length) return;
  const page = pages[progress];
  const next = pages.slice(progress + 1).find(holds);
  const area = zone ? await layouts.area(game, zone.id) : null;
  root.innerHTML = `<div class="gd${area ? ' wide' : ''}">
    <section class="gd-main">
      <header class="gd-head"><div class="dk-where"><b>Act ${page.act}</b><span>Page ${progress + 1} of ${pages.length} · Exile-UI's guide</span></div>${levelHTML()}</header>
      ${showSettings ? `<div class="gd-settings">
          <button class="chip btn" data-set="leaguestart" aria-pressed="${settings.leaguestart}">League start</button>
          <button class="chip btn" data-set="optionals" aria-pressed="${settings.optionals}">Optional steps</button>
          <button class="chip btn" data-act="restart">Start over</button></div>` : ''}
      <div class="gd-page">${shown(page).map(words_).join('')}</div>
      ${next ? `<div class="gd-next"><span>Next</span>${shown(next).filter((l) => !l.includes('(hint)_')).slice(0, 3).map(words_).join('')}</div>` : ''}
      <footer class="dk-pager"><button data-act="back"${progress === 0 ? ' disabled' : ''}>◀ Back</button>
        <button data-act="find">Find me</button><button data-act="settings" aria-pressed="${showSettings}">⚙</button>
        <button data-act="next">Next ▶</button></footer>
    </section>
    ${area ? `<aside class="gd-side">${layouts.html(area, game, lo)}</aside>` : ''}
  </div>`;
}

async function onClick(e) {
  if (layouts.tap(e.target, lo)) { render(); return; }
  const b = e.target.closest('button');
  if (!b || !root.contains(b)) return;
  const d = b.dataset;
  if (d.act === 'back') advance(-1);
  else if (d.act === 'next') advance(1);
  else if (d.act === 'settings') { showSettings = !showSettings; render(); }
  else if (d.act === 'restart') { progress = 0; skip(); save(); render(); }
  else if (d.act === 'find' && zone) {
    // The first page from here (else from the start) whose target is where you are: you're on the one after.
    const from = (start) => pages.findIndex((p, i) => i >= start && holds(p) && target(p) === zone.id);
    let i = from(progress);
    if (i < 0) i = from(0);
    if (i >= 0) { progress = i; advance(1); }
  } else if (d.set) {
    settings[d.set] = !settings[d.set];
    await deck.store.set(`guide-settings-${game}`, settings);
    skip();
    render();
  }
}
