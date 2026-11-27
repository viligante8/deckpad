// The Character tab: your character and your build guide, calculated by Path of Building (pob.js).
//
//   Me            your character, imported from pathofexile.com the way PoB's Import tab does it
//   Guide         your build (build.js, shared with the Leveling tab): a PoB file on the PC or a copied link
//   Me in guide   your character imported into the guide (PoB's import into a build), so it keeps the
//                 guide's configuration (enemy, charges, buffs): its numbers compare with the guide's
//
// PoE 2: pathofexile.com shows PoE 2 characters only through GGG's OAuth API (PoB PoE2 signs in with its own
// app), so "Me" is a PoB file you mark as yours: import your character in PoB PoE2 on the PC and save, and
// it's loaded again when the file changes. "Me in guide" needs the account import, so it's PoE 1 only.
//
// The character is the one the game's log names, or the one you last logged in with. Its gear is fetched
// again when you copy an item or change zone (if it's older than GEAR_FRESH), the whole character on a
// level up. pathofexile.com allows 30 item requests a minute and 90 per 30 minutes per address
// (X-Rate-Limit-Ip, 2026-11-26), passive trees half that: these keep well under.

import { deck } from '/sdk/deckpad.js';
import * as pob from './pob.js';
import { keyboard } from './keyboard.js';
import * as build from './build.js';

const $ = (s, root = document) => root.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const REFRESH_AFTER = 5 * 60_000; // a full import when the tab opens with an older one
const GEAR_FRESH = 45_000;         // gear older than this is fetched again before comparing an item
const ZONE_GEAR = 60_000;          // ...and on a zone change
const LEVEL_FULL = 120_000;        // a level up re-imports the tree too, at most this often

let game = 'poe1';
let root = null;
let src = { mode: null, account: null, character: null, meFile: null }; // the build itself is build.get(); meFile: PoE 2's "Me"
let meStamp = null;        // PoE 2: the "Me" file's mtime when it was loaded
let sheet = null;
let sheetAt = 0;
let view = 'stats';
let busy = null;           // what's being done, shown in the header
let error = null;
let gearSel = null;        // the slot whose tooltip shows
let page = { notes: 0, skills: 0, chars: 0, files: 0 };
let chars = null;          // the account's characters
let files = null;          // PoB builds on the PC
let folder = null;         // the picker's folder
let logCharacter = null;   // from the game's log
let onChange = () => {};

const MODES = { me: 'Me', guide: 'Guide', both: 'Me in guide' };

// ---- start ---------------------------------------------------------------------------------------

export async function init(el, { variant, changed } = {}) {
  root = el;
  game = variant === 'poe2' ? 'poe2' : 'poe1';
  onChange = changed ?? onChange;
  root.innerHTML = `
    <div class="ch-head">
      <div class="ch-who"><b id="ch-name">Character</b><span id="ch-sub"></span></div>
      <div class="seg" id="ch-modes"></div>
      <button class="ch-btn" id="ch-refresh" aria-label="Refresh">⟳</button>
      <button class="ch-btn wide" id="ch-pick">Builds…</button>
    </div>
    <nav class="ch-nav" id="ch-nav">
      ${['stats', 'skills', 'gear', 'tree', 'notes', 'sets'].map((v) => `<button data-v="${v}">${v[0].toUpperCase() + v.slice(1)}</button>`).join('')}
    </nav>
    <div class="ch-body" id="ch-body"></div>`;
  for (const b of root.querySelectorAll('#ch-nav button')) deck.onTap(b, () => { view = b.dataset.v; render(); });
  deck.onTap($('#ch-refresh', root), () => refresh(true));
  deck.onTap($('#ch-pick', root), () => { view = view === 'pick' ? 'stats' : 'pick'; render(); if (view === 'pick') loadPicker(); });
  root.addEventListener('click', onBodyClick);

  src = { ...src, ...((await deck.store.get(`pob-source-${game}`)) ?? {}) };
  delete src.build; // now build.js
  src.account ??= await deck.store.get(`account-${game}`);
  // The build changed (here, in the Leveling tab, from a copied link): show it where it's used.
  build.on(() => {
    if (!src.mode) src.mode = 'guide';
    if (view === 'pick') view = 'stats';
    if (src.mode === 'me') render(); // your character alone doesn't use the build
    else refresh(true);
  });
  if (location.hash === '#character/pick') { view = 'pick'; loadPicker(); } // for building and testing
  render();
  // The hub's PoB has the last build loaded (it reloads it after a restart): show it right away.
  try {
    if (src.mode) {
      setSheet(await pob.call('sheet', {}, game), src.at ?? 0);
      if (src.mode !== 'guide' && Date.now() - (src.at ?? 0) > REFRESH_AFTER) refresh(false);
    } else if (src.account && game !== 'poe2') {
      src.mode = 'me';
      refresh(false);
    } else {
      view = 'pick';
      render();
      loadPicker();
    }
  } catch (e) {
    error = e.message;
    render();
  }
}

export function hasSheet() { return !!sheet; }

// The main skill's gem, for the wiki.
export function mainSkill() {
  const g = sheet?.skills.find((s) => s.main);
  return g?.gems.find((x) => !x.support)?.name ?? null;
}

// The log named the character (a level up, a death): import it if it's another one.
export function character(name) {
  if (!name || name === logCharacter) return;
  if (game === 'poe2') { logCharacter = name; return; } // no account import for PoE 2
  const first = logCharacter === null;
  logCharacter = name;
  if (src.mode !== 'guide' && src.character !== name && !(first && src.character === null && busy)) {
    src.character = name;
    if (src.mode === null) src.mode = 'me';
    refresh(false);
  }
}

// A new zone: you may have changed gear.
export function zone(z) {
  if (z && Date.now() - sheetAt > ZONE_GEAR) freshen('items').catch(() => {});
}

// A level up: new passives too.
export function levelUp() {
  if (Date.now() - fullAt > LEVEL_FULL) freshen('all').catch(() => {});
}

let fullAt = 0;
let freshening = null;

// PoE 2's "Me" file: its modification time on the PC (from the folder listing).
async function fileStamp(f) {
  const r = await fetch(`/api/packs/${deck.pack?.id ?? 'poe'}/files/${f.root}`).then((x) => x.json()).catch(() => null);
  return r?.files?.find((x) => x.path === f.path)?.mtime ?? null;
}

// Your character's gear (or all of it) fetched again into the build as it is, when it's yours.
export async function freshen(what = 'items') {
  if (!sheet || !src.mode || src.mode === 'guide') return false;
  if (game === 'poe2') {
    // Saved again in PoB PoE2 on the PC? Load it again.
    const stamp = src.meFile ? await fileStamp(src.meFile) : null;
    if (stamp && stamp !== meStamp) await refresh(false);
    sheetAt = Date.now();
    return true;
  }
  if (freshening) return freshening;
  if (busy) return false;
  freshening = (async () => {
    busy = what === 'all' ? `Updating ${src.character ?? 'your character'}…` : 'Updating your gear…';
    render();
    try {
      setSheet(await pob.call('refresh', { what }, game));
      if (what === 'all') fullAt = Date.now();
      return true;
    } catch (e) {
      // The hub's PoB lost the import (it restarted): import again.
      if (/nothing imported/.test(e.message)) { busy = null; await refresh(false); return true; }
      error = e.message;
      return false;
    } finally {
      busy = null;
      freshening = null;
      render();
    }
  })();
  return freshening;
}

export function gearAge() { return sheet && src.mode !== 'guide' ? Date.now() - sheetAt : null; }


// ---- loading ---------------------------------------------------------------------------------------

async function currentCharacter() {
  if (logCharacter) return logCharacter;
  const list = await characters();
  const latest = [...list].sort((a, b) => (b.lastLoginTime ?? 0) - (a.lastLoginTime ?? 0))[0];
  return latest?.name ?? null;
}

async function characters() {
  if (chars) return chars;
  if (!src.account) throw new Error('Set your account first (Builds…)');
  const r = await deck.fetch(`https://www.pathofexile.com/character-window/get-characters?accountName=${encodeURIComponent(src.account)}&realm=${game === 'poe2' ? 'poe2' : 'pc'}`);
  const data = await r.json().catch(() => null);
  if (!r.ok || !Array.isArray(data)) throw new Error(`Couldn't list ${src.account}'s characters: is the profile's Characters tab public?`);
  chars = data;
  return chars;
}


async function refresh(manual) {
  if (busy) return;
  error = null;
  try {
    if (src.mode === 'guide') {
      const b = build.get();
      if (!b) throw new Error('Pick a build (Builds…)');
      busy = `Loading ${build.shortTitle(b)}…`;
      render();
      setSheet(await pob.call('load', { ...(await build.source(b)), name: build.shortTitle(b) }, game));
    } else if (game === 'poe2') {
      if (!src.meFile) throw new Error('Mark your character\'s PoB file as "Me" (Builds…)');
      busy = `Loading ${build.shortTitle({ title: src.meFile.path })}…`;
      render();
      const f = src.meFile;
      setSheet(await pob.call('load', { ...(await build.source({ file: f })), name: build.shortTitle({ title: f.path }) }, game));
      meStamp = await fileStamp(f);
    } else {
      if (manual || !src.character || src.character !== logCharacter) src.character = (await currentCharacter()) ?? src.character;
      if (!src.character) throw new Error('No character found on the account');
      busy = `Importing ${src.character}…`;
      render();
      const req = { account: src.account, character: src.character, realm: game === 'poe2' ? 'poe2' : 'pc' };
      if (src.mode === 'both' && build.get()) {
        req.base = await build.source();
        req.baseName = build.shortTitle(build.get());
      }
      const s = await pob.call('import', req, game);
      setSheet(s);
      fullAt = Date.now();
    }
    src.at = Date.now();
    await deck.store.set(`pob-source-${game}`, src);
  } catch (e) {
    error = e.message;
  } finally {
    busy = null;
    render();
  }
}

function setSheet(s, at = Date.now()) {
  sheet = s;
  sheetAt = at;
  if (gearSel && !s.items.some((i) => i.slot === gearSel)) gearSel = null;
  render();
  onChange(sheet);
}

async function select(fields) {
  if (busy) return;
  busy = 'Calculating…';
  render();
  try {
    setSheet(await pob.call('select', fields, game), sheetAt);
  } catch (e) {
    error = e.message;
  } finally {
    busy = null;
    render();
  }
}

// What equipping a copied item would change, for the Item tab (null without a sheet). Your gear is
// fetched first when it's older than GEAR_FRESH, so a swap you just made counts.
export async function compare(text, { onRefresh } = {}) {
  if (!sheet) return null;
  if (src.mode !== 'guide' && Date.now() - sheetAt > GEAR_FRESH) {
    onRefresh?.();
    await freshen('items');
  }
  return pob.call('compare', { text }, game);
}

export function summary() {
  if (!sheet) return null;
  return { title: title(), mode: MODES[src.mode] };
}

// ---- rendering ---------------------------------------------------------------------------------------

function title() {
  if (src.mode === 'guide') return build.shortTitle(build.get()) || 'Build';
  return src.character ?? sheet?.name ?? 'Character';
}

function render() {
  if (!root) return;
  const poe2 = game === 'poe2';
  const modes = [['me', poe2 ? !!src.meFile : !!src.account], ['guide', !!build.get()], ['both', !poe2 && !!src.account && !!build.get()]];
  $('#ch-modes', root).innerHTML = modes.filter(([, ok]) => ok).map(([m]) =>
    `<button data-mode="${m}" aria-pressed="${src.mode === m}">${MODES[m]}</button>`).join('');
  $('#ch-name', root).textContent = title();
  const asc = sheet ? (sheet.ascendancy && sheet.ascendancy !== 'None' ? sheet.ascendancy : sheet.className) : '';
  const parts = sheet ? [`${asc} ${sheet.level}`] : [];
  if (src.mode === 'both' && build.get()) parts.push(`in ${build.shortTitle(build.get())}`);
  if (sheet && src.mode !== 'guide' && sheetAt) parts.push(ago(sheetAt));
  $('#ch-sub', root).innerHTML = busy ? `<span class="busy">${esc(busy)}</span>`
    : error ? `<span class="err">${esc(error)}</span>` : esc(parts.join(' · '));
  for (const b of root.querySelectorAll('#ch-nav button')) b.setAttribute('aria-selected', String(b.dataset.v === view));
  $('#ch-pick', root).setAttribute('aria-pressed', String(view === 'pick'));
  const body = $('#ch-body', root);
  body.dataset.view = view;
  if (view === 'pick') { body.innerHTML = pickerHTML(); return; }
  if (!sheet) {
    body.innerHTML = `<div class="item-empty"><b>${busy ? esc(busy) : 'No build yet'}</b><span>${error ? esc(error) : 'Pick your character or a Path of Building build with Builds…'}</span></div>`;
    return;
  }
  body.innerHTML = ({ stats: statsHTML, skills: skillsHTML, gear: gearHTML, tree: treeHTML, notes: notesHTML, sets: setsHTML })[view]();
}

function ago(t) {
  const m = Math.round((Date.now() - t) / 60_000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
}
setInterval(() => { if (root && sheet && !busy && src.mode !== 'guide') render(); }, 60_000);

// PoB's sidebar, group by group (an empty row separates them), in columns.
function statsHTML() {
  const groups = [[]];
  for (const row of sheet.stats) {
    if (!row.length || (!row[0] && !row[1])) { if (groups.at(-1).length) groups.push([]); continue; }
    groups.at(-1).push(row);
  }
  const warn = sheet.warnings?.length ? `<div class="ch-warn">${sheet.warnings.map((w) => pob.colorize(w)).join('<br>')}</div>` : '';
  return `${warn}<div class="stats">${groups.filter((g) => g.length).map((g) => `<div class="sg">${g.map(([l, r]) =>
    r === undefined ? `<div class="sr full">${pob.colorize(l)}</div>`
      : `<div class="sr"><span>${pob.colorize(String(l).replace(/:$/, ''))}</span><b>${pob.colorize(r)}</b></div>`).join('')}</div>`).join('')}</div>`;
}

const SKILLS_PAGE = 9;
function skillsHTML() {
  const groups = sheet.skills.filter((g) => g.gems.length);
  const pages = Math.max(1, Math.ceil(groups.length / SKILLS_PAGE));
  page.skills = Math.min(page.skills, pages - 1);
  const shown = groups.slice(page.skills * SKILLS_PAGE, (page.skills + 1) * SKILLS_PAGE);
  return `<div class="skills">${shown.map((g) => `<button class="skill" data-group="${g.index}" aria-pressed="${g.main}"${g.enabled ? '' : ' data-off="true"'}>
      <div class="sk-head"><b>${esc(pob.plain(g.label) || g.gems.find((x) => !x.support)?.name || 'Skill')}</b><span>${esc(g.slot ?? '')}</span></div>
      ${g.gems.map((x) => `<div class="gem${x.support ? ' sup' : ''}${x.enabled ? '' : ' off'}"><i style="background:${gemColor(x.color)}"></i><span>${esc(x.name)}</span><small>${x.level}${x.quality ? `/${x.quality}` : ''}</small></div>`).join('')}
    </button>`).join('')}</div>${pager('skills', pages)}`;
}

function gemColor(c) {
  if (typeof c === 'string' && c.startsWith('^x')) return `#${c.slice(2, 8)}`;
  return { str: '#e05030', dex: '#70ff70', int: '#7070ff' }[c] ?? '#b3a796';
}

const RARITY = { UNIQUE: 'unique', RARE: 'rare', MAGIC: 'magic', NORMAL: 'normal', RELIC: 'unique' };
function gearHTML() {
  const sel = sheet.items.find((i) => i.slot === gearSel) ?? sheet.items[0];
  gearSel = sel?.slot ?? null;
  return `<div class="gear">
    <div class="slots">${sheet.items.map((i) => `<button class="slot" data-slot="${esc(i.slot)}" aria-pressed="${i.slot === gearSel}">
      <span>${esc(i.jewel ? 'Jewel' : /Swap/.test(i.slot) ? i.slot : i.label ?? i.slot)}</span><b data-rarity="${RARITY[i.rarity] ?? 'normal'}">${esc(i.name.split(',')[0])}</b></button>`).join('')}</div>
    <div class="tooltip" data-dense="${sel && sel.tooltip.length > 34 ? (sel.tooltip.length > 46 ? 2 : 1) : 0}">${sel ? pob.tooltipHTML(sel.tooltip) : ''}</div>
  </div>`;
}

function treeHTML() {
  const t = sheet.tree;
  const chips = (list) => list.map((n) => `<span class="chip">${esc(n)}</span>`).join('');
  const specs = sheet.sets.specs.length > 1 ? `<div class="tr-sec"><h3>Tree</h3><div class="chips">${sheet.sets.specs.map((s) =>
    `<button class="chip btn" data-spec="${s.id}" aria-pressed="${s.active}">${esc(pob.plain(s.title))}</button>`).join('')}</div></div>` : '';
  return `<div class="tree">${specs}
    <div class="tr-sec"><h3>${t.points} points · ${t.ascendancyPoints ?? 0} ascendancy</h3></div>
    ${t.ascendancy.length ? `<div class="tr-sec"><h3>Ascendancy</h3><div class="chips asc">${chips(t.ascendancy)}</div></div>` : ''}
    ${t.keystones.length ? `<div class="tr-sec"><h3>Keystones</h3><div class="chips key">${chips(t.keystones)}</div></div>` : ''}
    <div class="tr-sec"><h3>Notables</h3><div class="chips">${chips(t.notables)}</div></div>
    ${t.masteries.length ? `<div class="tr-sec"><h3>Masteries</h3><div class="mast">${t.masteries.map((m) => `<div><b>${esc(m.name)}</b> ${esc(m.effect)}</div>`).join('')}</div></div>` : ''}
  </div>`;
}

const NOTE_LINES = 22;
function notesHTML() {
  const text = (sheet.notes ?? '').replace(/\r/g, '').trim();
  if (!text) return '<div class="item-empty"><b>No notes</b><span>This build has nothing in its PoB Notes tab.</span></div>';
  // Wrap long lines into what fits a column, then page by two columns.
  const lines = [];
  for (const l of text.split('\n')) {
    let rest = l;
    do { lines.push(rest.slice(0, 64)); rest = rest.slice(64); } while (rest.length);
  }
  const per = NOTE_LINES * 2;
  const pages = Math.max(1, Math.ceil(lines.length / per));
  page.notes = Math.min(page.notes, pages - 1);
  const shown = lines.slice(page.notes * per, (page.notes + 1) * per);
  return `<div class="notes">${shown.map((l) => `<div>${pob.colorize(l) || '&nbsp;'}</div>`).join('')}</div>${pager('notes', pages)}`;
}

function setsHTML() {
  const row = (name, key, list) => list.length ? `<div class="tr-sec"><h3>${name}</h3><div class="chips">${list.map((s) =>
    `<button class="chip btn" data-${key}="${s.id}" aria-pressed="${s.active}">${esc(pob.plain(s.title))}</button>`).join('')}</div></div>` : '';
  return `<div class="tree">${row('Tree', 'spec', sheet.sets.specs)}${row('Skill set', 'skillset', sheet.sets.skillSets)}${row('Item set', 'itemset', sheet.sets.itemSets)}
    ${sheet.bandit ? `<div class="tr-sec"><h3>Bandit</h3><div class="chips"><span class="chip">${esc(sheet.bandit)}</span></div></div>` : ''}
    ${sheet.pantheon?.[0] && sheet.pantheon[0] !== 'None' ? `<div class="tr-sec"><h3>Pantheon</h3><div class="chips">${sheet.pantheon.filter((p) => p && p !== 'None').map((p) => `<span class="chip">${esc(p)}</span>`).join('')}</div></div>` : ''}
  </div>`;
}

function pager(key, pages) {
  if (pages <= 1) return '';
  return `<div class="pager"><button data-page="${key}" data-d="-1"${page[key] === 0 ? ' disabled' : ''}>▲ Back</button>
    <span>${page[key] + 1} / ${pages}</span><button data-page="${key}" data-d="1"${page[key] >= pages - 1 ? ' disabled' : ''}>▼ More</button></div>`;
}

// ---- picker: your characters, your PoB builds ------------------------------------------------------

const CHAR_PAGE = 7;
const FILE_PAGE = 7;

async function loadPicker() {
  try {
    chars = null;
    const [c, f] = await Promise.allSettled([
      src.account && game !== 'poe2' ? characters() : Promise.resolve([]),
      fetch(`/api/packs/${deck.pack?.id ?? 'poe'}/files/${game === 'poe2' ? 'pob2' : 'pob'}`).then((r) => r.json()),
    ]);
    if (c.status === 'rejected') error = c.reason.message;
    files = f.status === 'fulfilled' ? (f.value.files ?? []) : [];
  } catch (e) {
    error = e.message;
  }
  render();
}

function folders() {
  const seen = new Map();
  for (const f of files ?? []) {
    const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
    if (!seen.has(dir)) seen.set(dir, f.mtime);
  }
  return [...seen.keys()]; // newest first, like the files
}

function pickerHTML() {
  const league = chars?.length ? [...chars].sort((a, b) => (b.lastLoginTime ?? 0) - (a.lastLoginTime ?? 0)) : [];
  const cpages = Math.max(1, Math.ceil(league.length / CHAR_PAGE));
  page.chars = Math.min(page.chars, cpages - 1);
  const fs = folders();
  folder = fs.includes(folder) ? folder : fs[0] ?? null;
  const inFolder = (files ?? []).filter((f) => (f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '') === folder);
  const fpages = Math.max(1, Math.ceil(inFolder.length / FILE_PAGE));
  page.files = Math.min(page.files, fpages - 1);
  return `<div class="pick">
    <section>
      ${game === 'poe2' ? `<header><h3>Your character</h3></header>
      <div class="plist"><div class="muted">PoE 2 characters are only on GGG's OAuth API, which DeckPad can't sign in to. Import your character in Path of Building PoE2 on the PC, save it, and tap <b>Me</b> on that file on the right: it's loaded again whenever you save it.</div>
        ${src.meFile ? `<button class="prow" data-mode="me" aria-pressed="${src.mode === 'me'}"><b>${esc(build.shortTitle({ title: src.meFile.path }))}</b><span>your character · ${esc(src.meFile.path)}</span></button>` : ''}</div>`
      : `<header><h3>Your characters</h3><button class="chip btn" data-act="account">${esc(src.account ?? 'Set account')}</button></header>
      <div class="plist">${chars === null ? '<div class="muted">Loading…</div>' : league.slice(page.chars * CHAR_PAGE, (page.chars + 1) * CHAR_PAGE).map((c) => `
        <button class="prow" data-char="${esc(c.name)}" aria-pressed="${src.mode !== 'guide' && src.character === c.name}">
          <b>${esc(c.name)}</b><span>${esc(c.class)} ${c.level} · ${esc(c.league)}</span></button>`).join('') || '<div class="muted">No characters</div>'}</div>
      ${pager('chars', cpages)}`}
    </section>
    <section>
      <header><h3>Your build (Guide, Leveling)</h3></header>
      <div class="chips folders">${fs.slice(0, 12).map((d) => `<button class="chip btn" data-folder="${esc(d)}" aria-pressed="${d === folder}">${esc(d || 'Builds')}</button>`).join('')}</div>
      <div class="plist">${files === null ? '<div class="muted">Loading…</div>' : inFolder.slice(page.files * FILE_PAGE, (page.files + 1) * FILE_PAGE).map((f) => `
        <div class="prow-wrap"><button class="prow" data-file="${esc(f.path)}" data-host="${esc(f.host ?? '')}" aria-pressed="${build.get()?.file?.path === f.path}">
          <b>${esc(f.path.split('/').pop().replace(/\.xml$/, ''))}</b><span>${new Date(f.mtime).toLocaleDateString()}</span></button>
          ${game === 'poe2' ? `<button class="prow-me" data-me="${esc(f.path)}" data-host="${esc(f.host ?? '')}" aria-pressed="${src.meFile?.path === f.path}">Me</button>` : ''}</div>`).join('') || '<div class="muted">No PoB builds found on the gaming PC (Documents/Path of Building/Builds)</div>'}</div>
      ${pager('files', fpages)}
    </section>
  </div>`;
}

// ---- taps ------------------------------------------------------------------------------------------

async function onBodyClick(e) {
  const b = e.target.closest('button');
  if (!b || !root.contains(b)) return;
  const d = b.dataset;
  if (d.mode) {
    if (d.mode === src.mode) return;
    src.mode = d.mode;
    view = view === 'pick' ? 'stats' : view;
    refresh(true);
  } else if (d.page) {
    page[d.page] = Math.max(0, page[d.page] + Number(d.d));
    render();
  } else if (d.group) {
    select({ mainSocketGroup: Number(d.group) });
  } else if (d.slot) {
    gearSel = d.slot;
    render();
  } else if (d.spec) {
    select({ spec: Number(d.spec) });
  } else if (d.skillset) {
    select({ skillSet: Number(d.skillset) });
  } else if (d.itemset) {
    select({ itemSet: Number(d.itemset) });
  } else if (d.folder !== undefined) {
    folder = d.folder;
    page.files = 0;
    render();
  } else if (d.char) {
    src.character = d.char;
    src.mode = src.mode === 'both' && build.get() ? 'both' : 'me';
    view = 'stats';
    refresh(false);
  } else if (d.file) {
    src.mode = src.mode === 'both' ? 'both' : 'guide';
    view = 'stats';
    build.set(build.fileBuild(d.file, d.host)); // the listener loads it
  } else if (d.me) {
    src.meFile = { root: 'pob2', path: d.me, host: d.host || null };
    src.mode = 'me';
    view = 'stats';
    refresh(true);
  } else if (d.act === 'account') {
    const name = await keyboard({ title: 'Path of Exile account (name#1234)', value: src.account ?? '' });
    if (name) {
      src.account = name;
      chars = null;
      await deck.store.set(`account-${game}`, name);
      loadPicker();
    }
  }
}
