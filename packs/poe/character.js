// The Character tab: your character and your build guide, calculated by Path of Building (pob.js).
//
//   Me      your character, imported from pathofexile.com the way PoB's Import tab does it. With a guide
//           (PoE 1), it's imported into the guide (PoB's import into a build), so it keeps the guide's
//           configuration (enemy, charges, buffs) and main skill: its numbers compare with the guide's.
//           (A plain import was a third choice until 2026-11-28; the owner saw no use for it.)
//   Guide   your build (build.js, shared with the Leveling tab): a PoB file on the PC or a copied link
//
// The hub keeps two Path of Building workers, so both stay loaded at once: "me" holds your character,
// "guide" the guide. Switching between them is instant, copied items (the Item tab)
// always compare against you, and the Tree view compares the guide's tree with yours.
//
// PoE 2: pathofexile.com shows PoE 2 characters only through GGG's OAuth API (PoB PoE2 signs in with its own
// app), so "Me" is a PoB file you mark as yours: import your character in PoB PoE2 on the PC and save, and
// it's loaded again when the file changes, as it is (importing into the guide needs the account import).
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
const REFRESH_AFTER = 30 * 60_000; // a full import when the page opens with an older one (a reload reuses the worker's)
const GEAR_FRESH = 45_000;         // gear older than this is fetched again before comparing an item
const ZONE_GEAR = 60_000;          // ...and on a zone change
const LEVEL_FULL = 120_000;        // a level up re-imports the tree too, at most this often

let game = 'poe1';
let root = null;
// mode: what's shown (me, guide); meKind: what the "me" worker holds (me, or both: you inside the guide).
let src = { mode: null, meKind: 'me', account: null, character: null, meFile: null, meAt: 0 };
let meStamp = null;        // PoE 2: the "Me" file's mtime when it was loaded
const sheets = { me: null, guide: null };
const sheetAt = { me: 0, guide: 0 };
const busy = { me: null, guide: null }; // what's being done, shown in the header
let error = null;
let view = 'stats';
let gearSel = null;        // the slot whose tooltip shows
let page = { notes: 0, skills: 0, chars: 0, files: 0, config: 0 };
let chars = null;          // the account's characters
let files = null;          // PoB builds on the PC
let folder = null;         // the picker's folder
let logCharacter = null;   // from the game's log
let onChange = () => {};
let blockedUntil = 0;       // pathofexile.com said we're rate limited: no automatic requests until then
let onTrade = null;        // (text, label): Awakened PoE Trade's price check for an item (the Item tab)
const listeners = [];

const MODES = { me: 'Me', guide: 'Guide' };
// What the "me" worker should hold: you inside the guide when there is one (PoE 1), else you as imported.
const wantKind = () => (game !== 'poe2' && build.get() ? 'both' : 'me');
const slotOf = (mode) => (mode === 'guide' ? 'guide' : 'me');
const shownSlot = () => slotOf(src.mode);
const shown = () => sheets[shownSlot()];
const anyBusy = () => busy[shownSlot()] ?? busy.me ?? busy.guide;

// ---- start ---------------------------------------------------------------------------------------

export async function init(el, { variant, changed, trade } = {}) {
  root = el;
  onTrade = trade ?? null;
  game = variant === 'poe2' ? 'poe2' : 'poe1';
  onChange = changed ?? onChange;
  root.innerHTML = `
    <div class="ch-head">
      <div class="ch-who"><b id="ch-name">Character</b><span id="ch-sub"></span><span class="ch-what" id="ch-what"></span></div>
      <div class="seg" id="ch-modes"></div>
      <button class="ch-btn" id="ch-refresh" aria-label="Refresh">⟳</button>
      <button class="ch-btn wide" id="ch-pick">Builds…</button>
    </div>
    <nav class="ch-nav" id="ch-nav">
      ${['stats', 'skills', 'gear', 'tree', 'config', 'notes', 'sets'].map((v) => `<button data-v="${v}">${v[0].toUpperCase() + v.slice(1)}</button>`).join('')}
    </nav>
    <div class="ch-body" id="ch-body"></div>
    <div class="ch-treebox" id="ch-treebox" hidden></div>`;
  for (const b of root.querySelectorAll('#ch-nav button')) deck.onTap(b, () => showView(b.dataset.v));
  deck.onTap($('#ch-refresh', root), () => (shownSlot() === 'guide' ? loadGuide() : loadMe(true)));
  deck.onTap($('#ch-pick', root), () => { view = view === 'pick' ? 'stats' : 'pick'; render(); if (view === 'pick') loadPicker(); });
  root.addEventListener('click', onBodyClick);
  window.addEventListener('message', onTreeMessage);

  src = { ...src, ...((await deck.store.get(`pob-source-${game}`)) ?? {}) };
  delete src.build; // now build.js
  if (!src.meKind) src.meKind = src.mode === 'both' ? 'both' : 'me';
  if (src.mode === 'both') src.mode = 'me';
  src.account ??= await deck.store.get(`account-${game}`);
  const canMe = () => (game === 'poe2' ? !!src.meFile : !!src.account);
  // The build changed (here, in the Leveling tab, from a copied link): load it, and you into it.
  build.on(() => {
    if (!src.mode) src.mode = 'guide';
    if (view === 'pick') view = 'stats';
    loadGuide();
    if (wantKind() === 'both' && canMe()) loadMe(false);
  });
  if (location.hash === '#character/pick') { view = 'pick'; loadPicker(); } // for building and testing
  if (!src.mode) src.mode = canMe() ? 'me' : build.get() ? 'guide' : null;
  render();
  // Each worker has its last build back (it reloads it after a restart): show them right away.
  const [me, guide] = await Promise.allSettled([pob.call('sheet', {}, game, 'me'), pob.call('sheet', {}, game, 'guide')]);
  // (A restarted worker has the build back but not your configuration changes: those go back too.)
  if (guide.status === 'fulfilled' && build.get() && guide.value.name === build.shortTitle(build.get())) { setSheet('guide', guide.value, 0); applyOverrides('guide'); }
  else if (build.get()) loadGuide();
  if (canMe()) {
    // An older hub kept one worker: its build may be the guide, not you (meAt says when you were loaded).
    if (me.status === 'fulfilled' && src.meAt && me.value.name !== build.shortTitle(build.get() ?? {})) {
      setSheet('me', me.value, src.meAt);
      if (Date.now() - src.meAt > REFRESH_AFTER || src.meKind !== wantKind()) loadMe(false);
      else applyOverrides('me');
    } else loadMe(false);
  }
  if (!src.mode) { view = 'pick'; render(); loadPicker(); }
}

function showView(v) {
  view = v;
  render();
  if (v === 'config') loadConfig();
}

export function hasSheet() { return !!(sheets.me ?? sheets.guide); }

// Your character's sheet and the guide's, for other tabs (null until loaded); on() hears every new one.
export const sheetOf = (slot) => sheets[slot];
export function on(fn) { listeners.push(fn); }

// The main skill's gem, for the wiki.
export function mainSkill() {
  const g = (sheets.me ?? sheets.guide)?.skills.find((s) => s.main);
  return g?.gems.find((x) => !x.support)?.name ?? null;
}

// The log named the character (a level up, a death): import it if it's another one.
export function character(name) {
  if (!name || name === logCharacter) return;
  if (game === 'poe2') { logCharacter = name; return; } // no account import for PoE 2
  const first = logCharacter === null;
  logCharacter = name;
  if (src.account && src.character !== name && !(first && src.character === null && busy.me)) {
    src.character = name;
    if (src.mode === null) src.mode = 'me';
    loadMe(false);
  }
}

// A new zone: you may have changed gear.
export function zone(z) {
  if (z && Date.now() - sheetAt.me > ZONE_GEAR) freshen('items').catch(() => {});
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

// Your character's gear (or all of it) fetched again into the build as it is.
export async function freshen(what = 'items') {
  if (!sheets.me) return false;
  if (Date.now() < blockedUntil) return false;
  if (game === 'poe2') {
    // Saved again in PoB PoE2 on the PC? Load it again.
    const stamp = src.meFile ? await fileStamp(src.meFile) : null;
    if (stamp && stamp !== meStamp) await loadMe(false);
    sheetAt.me = Date.now();
    return true;
  }
  if (freshening) return freshening;
  if (busy.me) return false;
  freshening = (async () => {
    busy.me = what === 'all' ? `Updating ${src.character ?? 'your character'}…` : 'Updating your gear…';
    render();
    try {
      setSheet('me', await pob.call('refresh', { what, background: true }, game, 'me')); // nobody tapped: half the hub's allowance
      if (what === 'all') fullAt = Date.now();
      return true;
    } catch (e) {
      // The hub's PoB lost the import (it restarted): import again.
      if (/nothing imported/.test(e.message)) { busy.me = null; await loadMe(false); return true; }
      error = rateLimited(e.message) ?? e.message;
      return false;
    } finally {
      busy.me = null;
      freshening = null;
      render();
    }
  })();
  return freshening;
}

export function gearAge() { return sheets.me ? Date.now() - sheetAt.me : null; }


// ---- loading ---------------------------------------------------------------------------------------

// pathofexile.com's character requests are limited per address (15 a minute, 90 per 30 minutes). A
// refusal stops every automatic request here for the wait it names (or 6 minutes).
function rateLimited(msg) {
  if (!/\b429\b|rate.?limit|too many requests/i.test(msg)) return null;
  const secs = Number(/(\d+)\s*s(ec|econds)?\b/i.exec(msg)?.[1]) || 360;
  blockedUntil = Date.now() + secs * 1000;
  return `pathofexile.com is limiting requests: trying again after ${new Date(blockedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

async function currentCharacter(background = true) {
  if (logCharacter) return logCharacter;
  const list = await characters(background);
  const latest = [...list].sort((a, b) => (b.lastLoginTime ?? 0) - (a.lastLoginTime ?? 0))[0];
  return latest?.name ?? null;
}

async function characters(background = false) {
  if (chars) return chars;
  if (!src.account) throw new Error('Set your account first (Builds…)');
  const r = await deck.fetch(`https://www.pathofexile.com/character-window/get-characters?accountName=${encodeURIComponent(src.account)}&realm=${game === 'poe2' ? 'poe2' : 'pc'}`,
    background ? { headers: { 'X-DeckPad-Background': '1' } } : undefined);
  const data = await r.json().catch(() => null);
  if (r.status === 429) throw new Error(`429: rate limited for ${r.headers.get('Retry-After') ?? 360} s`);
  if (!r.ok || !Array.isArray(data)) throw new Error(`Couldn't list ${src.account}'s characters: is the profile's Characters tab public?`);
  chars = data;
  return chars;
}

const save = () => deck.store.set(`pob-source-${game}`, src).catch((e) => console.error('saving the character source', e));

// The guide into the "guide" worker.
async function loadGuide() {
  const b = build.get();
  if (!b || busy.guide) return;
  error = null;
  busy.guide = `Loading ${build.shortTitle(b)}…`;
  render();
  try {
    setSheet('guide', await pob.call('load', { ...(await build.source(b)), name: build.shortTitle(b) }, game, 'guide'));
    await applyOverrides('guide');
    configStale('guide');
  } catch (e) {
    error = e.message;
  } finally {
    busy.guide = null;
    render();
  }
}

// You into the "me" worker: your character, inside the guide when there is one (wantKind).
async function loadMe(manual) {
  if (busy.me) return;
  if (!manual && Date.now() < blockedUntil) return;
  error = null;
  try {
    if (game === 'poe2') {
      if (!src.meFile) throw new Error('Mark your character\'s PoB file as "Me" (Builds…)');
      busy.me = `Loading ${build.shortTitle({ title: src.meFile.path })}…`;
      render();
      const f = src.meFile;
      setSheet('me', await pob.call('load', { ...(await build.source({ file: f })), name: build.shortTitle({ title: f.path }) }, game, 'me'));
      meStamp = await fileStamp(f);
    } else {
      if (manual || !src.character || src.character !== logCharacter) src.character = (await currentCharacter(!manual)) ?? src.character;
      if (!src.character) throw new Error('No character found on the account');
      busy.me = `Importing ${src.character}…`;
      render();
      const req = { account: src.account, character: src.character, realm: 'pc', background: !manual };
      const kind = wantKind();
      if (kind === 'both') {
        req.base = await build.source();
        req.baseName = build.shortTitle(build.get());
      }
      setSheet('me', await pob.call('import', req, game, 'me'));
      src.meKind = kind;
      fullAt = Date.now();
    }
    src.meAt = Date.now();
    await applyOverrides('me');
    configStale('me');
    await save();
  } catch (e) {
    error = rateLimited(e.message) ?? e.message;
  } finally {
    busy.me = null;
    render();
  }
}

function setSheet(slot, s, at = Date.now()) {
  sheets[slot] = s;
  sheetAt[slot] = at;
  if (slot === shownSlot() && gearSel && !s.items.some((i) => i.slot === gearSel)) gearSel = null;
  render();
  sendTrees();
  if (slot === 'me' || !sheets.me) onChange(s);
  for (const fn of listeners) {
    try { fn(slot, s); } catch (e) { console.error('character listener', e); }
  }
}

async function select(fields) {
  const slot = shownSlot();
  if (busy[slot]) return;
  busy[slot] = 'Calculating…';
  render();
  try {
    setSheet(slot, await pob.call('select', fields, game, slot), sheetAt[slot]);
  } catch (e) {
    error = e.message;
  } finally {
    busy[slot] = null;
    render();
  }
}

// What equipping a copied item would change, for the Item tab (null without a sheet): against you when
// you're loaded, else the guide. Your gear is fetched first when it's older than GEAR_FRESH, so a swap
// you just made counts.
export async function compare(text, { onRefresh } = {}) {
  const slot = sheets.me ? 'me' : sheets.guide ? 'guide' : null;
  if (!slot) return null;
  if (slot === 'me' && Date.now() - sheetAt.me > GEAR_FRESH) {
    onRefresh?.();
    await freshen('items');
  }
  return pob.call('compare', { text }, game, slot);
}

// What the Item tab's comparison is against.
export function summary() {
  if (sheets.me) return { title: src.character ?? sheets.me.name, mode: MODES.me };
  if (sheets.guide) return { title: build.shortTitle(build.get()) || 'Build', mode: MODES.guide };
  return null;
}

// ---- the tree frame (tree.html): the guide's trees against yours ----------------------------------------

let treeFrame = null;
let treeReady = false;

function treeLinks() {
  const g = sheets.guide?.tree?.specs ?? [];
  // (an empty tree is a worker with nothing imported yet, not your character)
  const m = sheets.me?.tree?.points ? sheets.me.tree.specs?.find((x) => x.active) ?? null : null;
  return {
    guide: g.filter((x) => x.url).map((x) => ({ name: pob.plain(x.title), version: x.version, url: x.url })),
    mine: m?.url ? { name: src.character ?? 'You', version: m.version, url: m.url } : null,
  };
}

function sendTrees() {
  if (treeFrame && treeReady) treeFrame.contentWindow.postMessage({ deckpad: 'tree', ...treeLinks() }, '*');
}

function onTreeMessage(e) {
  if (!treeFrame || e.source !== treeFrame.contentWindow) return;
  if (e.data?.deckpad === 'ready') { treeReady = true; sendTrees(); }
}

function showTree(on) {
  const box = $('#ch-treebox', root);
  box.hidden = !on;
  if (on && !treeFrame) {
    treeFrame = document.createElement('iframe');
    treeFrame.className = 'apt-frame';
    treeFrame.src = new URL('./tree.html', import.meta.url).href;
    box.append(treeFrame);
  }
}

// The picker (your characters, your builds), for Settings.
export function openPicker() { view = 'pick'; render(); loadPicker(); }

// The tree view for other tabs (the Leveling tab's "Full tree").
export function openTree() { showView('tree'); }
export const trees = () => treeLinks();

// ---- rendering ---------------------------------------------------------------------------------------

let sheet = null; // the sheet being drawn (render sets it)

function title() {
  if (src.mode === 'guide') return build.shortTitle(build.get()) || 'Build';
  return src.character ?? sheet?.name ?? 'Character';
}

function render() {
  if (!root) return;
  sheet = shown();
  const slot = shownSlot();
  const working = busy[slot] ?? anyBusy();
  const poe2 = game === 'poe2';
  const modes = [['me', poe2 ? !!src.meFile : !!src.account], ['guide', !!build.get()]];
  $('#ch-modes', root).innerHTML = modes.filter(([, ok]) => ok).map(([m]) =>
    `<button data-mode="${m}" aria-pressed="${src.mode === m}">${MODES[m]}</button>`).join('');
  $('#ch-name', root).textContent = title();
  const asc = sheet ? (sheet.ascendancy && sheet.ascendancy !== 'None' ? sheet.ascendancy : sheet.className) : '';
  const parts = sheet ? [`${asc} ${sheet.level}`] : [];
  if (src.mode === 'me' && src.meKind === 'both' && build.get()) parts.push(`in the guide's setup`);
  if (sheet && slot === 'me' && sheetAt.me) parts.push(ago(sheetAt.me));
  // What's active in PoB (a loadout, else the tree, skill and item sets when there's a choice): tap for Sets.
  const sets = sheet?.sets;
  const on = (l) => l?.find((x) => x.active);
  const many = (l) => (l?.length ?? 0) > 1;
  const setLabel = !sets ? '' : many(sets.loadouts) && on(sets.loadouts) ? `Loadout: ${pob.plain(on(sets.loadouts).title)}`
    : [many(sets.specs) && on(sets.specs) && `Tree: ${pob.plain(on(sets.specs).title)}`, many(sets.skillSets) && on(sets.skillSets) && `Skills: ${pob.plain(on(sets.skillSets).title)}`,
      many(sets.itemSets) && on(sets.itemSets) && `Items: ${pob.plain(on(sets.itemSets).title)}`].filter(Boolean).join(' · ');
  const setChip = setLabel || many(sets?.loadouts) ? `<button class="ch-set" data-v="sets">${esc(setLabel || 'Loadouts')} ▾</button>` : '';
  $('#ch-sub', root).innerHTML = setChip + (working ? `<span class="busy">${esc(working)}</span>`
    : error ? `<span class="err">${esc(error)}</span>` : esc(parts.join(' · ')));
  $('#ch-what', root).textContent = src.mode === 'guide' ? 'The build you follow (Builds… to change it)'
    : src.mode === 'me' && src.meKind === 'both' ? 'Your gear and tree in the guide\'s PoB setup (its config and main skill), so the numbers compare with the guide\'s'
    : src.mode === 'me' && game !== 'poe2' ? 'Your character from pathofexile.com (pick a guide to compare in its setup)' : '';
  for (const b of root.querySelectorAll('#ch-nav button')) b.setAttribute('aria-selected', String(b.dataset.v === view));
  $('#ch-pick', root).setAttribute('aria-pressed', String(view === 'pick'));
  const body = $('#ch-body', root);
  body.dataset.view = view;
  // PoE 1's tree is a frame of its own (tree.html: exile-leveling's tree data has no PoE 2 tree).
  const frameTree = view === 'tree' && game !== 'poe2' && (sheets.me || sheets.guide);
  body.hidden = !!frameTree;
  showTree(!!frameTree);
  if (frameTree) return;
  if (view === 'pick') { body.innerHTML = pickerHTML(); return; }
  if (!sheet) {
    body.innerHTML = `<div class="item-empty"><b>${working ? esc(working) : 'No build yet'}</b><span>${error ? esc(error) : 'Pick your character or a Path of Building build with Builds…'}</span></div>`;
    return;
  }
  body.innerHTML = ({ stats: statsHTML, skills: skillsHTML, gear: gearHTML, tree: treeHTML, config: configHTML, notes: notesHTML, sets: setsHTML })[view]();
}

function ago(t) {
  const m = Math.round((Date.now() - t) / 60_000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
}
setInterval(() => { if (root && sheets.me && !busy.me && shownSlot() === 'me' && view !== 'tree') render(); }, 60_000);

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
// Your gear, or the guide's. "Search on trade" puts the item into Awakened PoE Trade's price check (the
// Item tab), as if you had copied it in the game: its mods become the trade filters, as on maxroll.
// Showing the guide with your character loaded, slots where you wear something else are marked.
function gearHTML() {
  const sel = sheet.items.find((i) => i.slot === gearSel) ?? sheet.items[0];
  gearSel = sel?.slot ?? null;
  const guide = shownSlot() === 'guide' && sheets.me;
  const mine = (slot) => sheets.me?.items.find((i) => i.slot === slot);
  const differs = (i) => guide && i.rarity === 'UNIQUE' && mine(i.slot)?.name !== i.name;
  return `<div class="gear">
    <div class="slots">${sheet.items.map((i) => `<button class="slot" data-slot="${esc(i.slot)}" aria-pressed="${i.slot === gearSel}"${differs(i) ? ' data-missing="true"' : ''}>
      <span>${esc(i.jewel ? 'Jewel' : /Swap/.test(i.slot) ? i.slot : i.label ?? i.slot)}</span><b data-rarity="${RARITY[i.rarity] ?? 'normal'}">${esc(i.name.split(',')[0])}</b></button>`).join('')}</div>
    <div class="tooltip-wrap">
      ${sel?.text && onTrade ? `<div class="gear-acts">${guide && mine(sel.slot) ? `<span class="muted">You wear ${esc(mine(sel.slot).name.split(',')[0])}</span>` : ''}<button class="ch-btn wide primary" data-trade="${esc(sel.slot)}">Search on trade ▸</button></div>` : ''}
      <div class="tooltip" data-dense="${sel && sel.tooltip.length > 34 ? (sel.tooltip.length > 46 ? 2 : 1) : 0}">${sel ? pob.tooltipHTML(sel.tooltip) : ''}</div>
    </div>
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

// ---- config: PoB's Configuration tab (enemy, charges, buffs) ----------------------------------------------

let config = { slot: null, sections: null, section: 0, picking: null };
const CONFIG_PAGE = 21;

// Your changes to the configuration, per worker and per build (or character), put back after every load:
// a fresh import or a restarted hub would otherwise start from PoB's defaults again.
const overrideKey = (slot) => (slot === 'guide' ? `guide:${build.shortTitle(build.get() ?? {})}` : `${src.meKind}:${src.character ?? src.meFile?.path ?? ''}:${src.meKind === 'both' ? build.shortTitle(build.get() ?? {}) : ''}`);

async function applyOverrides(slot) {
  const o = src.overrides?.[slot];
  if (!o || o.key !== overrideKey(slot) || !Object.keys(o.set).length) return;
  try {
    const r = await pob.call('config', { set: o.set }, game, slot);
    setSheet(slot, r.sheet, sheetAt[slot]);
  } catch (e) {
    console.error('putting the configuration back', e);
  }
}

function remember(slot, change) {
  src.overrides ??= {};
  const key = overrideKey(slot);
  if (src.overrides[slot]?.key !== key) src.overrides[slot] = { key, set: {} };
  src.overrides[slot].set[change.var] = change.value;
  save();
}

// A build loaded again has PoB's configuration of that build: read it again if it's on screen.
function configStale(slot) {
  if (config.slot !== slot) return;
  config.sections = null;
  if (view === 'config' && shownSlot() === slot) setTimeout(() => loadConfig(), 0);
}

async function loadConfig(change) {
  const slot = shownSlot();
  if (!shown()) return;
  if (!change && config.slot === slot && config.sections) return;
  busy[slot] = change ? 'Calculating…' : 'Reading the configuration…';
  render();
  try {
    const r = await pob.call('config', change ?? {}, game, slot);
    config = { ...config, slot, sections: r.sections };
    if (change) { setSheet(slot, r.sheet, sheetAt[slot]); remember(slot, change); }
  } catch (e) {
    error = e.message;
  } finally {
    busy[slot] = null;
    render();
  }
}

// A few of PoB's sidebar numbers, so a change shows what it did.
function keyStats() {
  const want = [/^(Combined DPS|Full DPS|Total DPS|Hit DPS|Average Damage)/, /^Life:/, /^Energy Shield:/, /^Effective Hit Pool/];
  const out = [];
  for (const re of want) {
    const row = sheet.stats.find((r) => r[1] !== undefined && re.test(pob.plain(r[0] ?? '')));
    if (row && !out.includes(row)) out.push(row);
  }
  return out.map(([l, r]) => `<span><small>${esc(pob.plain(l).replace(/:$/, ''))}</small><b>${pob.colorize(r)}</b></span>`).join('');
}

function configHTML() {
  if (config.slot !== shownSlot() || !config.sections) return `<div class="item-empty"><b>Configuration</b><span>${esc(anyBusy() ?? 'Loading…')}</span></div>`;
  const secs = config.sections;
  config.section = Math.min(config.section, secs.length - 1);
  const sec = secs[config.section];
  const pages = Math.max(1, Math.ceil(sec.options.length / CONFIG_PAGE));
  page.config = Math.min(page.config, pages - 1);
  const opts = sec.options.slice(page.config * CONFIG_PAGE, (page.config + 1) * CONFIG_PAGE);
  const changed = (o) => o.value !== undefined && o.value !== null && o.value !== o.default && !(o.value === false && !o.default);
  const fmt = (o) => {
    if (o.type === 'list') return o.list.find((x) => x.val === o.value)?.label ?? o.list.find((x) => x.val === o.default)?.label ?? '–';
    return o.value ?? (o.placeholder ? `${o.placeholder} (default)` : '–');
  };
  const cell = (o) => {
    const i = sec.options.indexOf(o);
    if (o.type === 'check') return `<button class="cf-opt check" data-cfi="${i}" aria-pressed="${!!o.value}"><span>${esc(o.label)}</span><b>${o.value ? 'Yes' : 'No'}</b></button>`;
    if (o.type === 'list') return `<button class="cf-opt" data-cfi="${i}" data-changed="${changed(o)}"><span>${esc(o.label)}</span><b>${esc(fmt(o))} ▾</b></button>`;
    return `<div class="cf-opt num" data-changed="${changed(o)}"><span>${esc(o.label)}</span>
      <div class="cf-num"><button data-cfi="${i}" data-step="-1">−</button><button class="v" data-cfi="${i}" data-type-in="1">${esc(fmt(o))}</button><button data-cfi="${i}" data-step="1">+</button></div></div>`;
  };
  const pick = config.picking !== null ? sec.options[config.picking] : null;
  return `<div class="cf">
    <div class="cf-top"><div class="cf-secs">${secs.map((x, i) => `<button data-cfsec="${i}" aria-pressed="${i === config.section}">${esc(x.name)}</button>`).join('')}</div>
      <div class="cf-stats">${keyStats()}</div></div>
    <div class="cf-grid">${opts.map(cell).join('')}</div>
    ${pager('config', pages)}
    ${pick ? `<div class="cf-pick" data-cfclose="1"><div class="cf-pick-box"><h3>${esc(pick.label)}</h3><div class="cf-pick-list">${pick.list.map((x) =>
      `<button data-cfi="${config.picking}" data-val="${esc(JSON.stringify(x.val))}" aria-pressed="${(pick.value ?? pick.default) === x.val}">${esc(x.label)}</button>`).join('')}</div></div></div>` : ''}
  </div>`;
}

async function onConfigTap(d) {
  const sec = config.sections?.[config.section];
  if (d.cfsec !== undefined) { config.section = Number(d.cfsec); page.config = 0; config.picking = null; render(); return; }
  if (d.cfclose) { config.picking = null; render(); return; }
  const o = sec?.options[Number(d.cfi)];
  if (!o) return;
  if (o.type === 'check') return loadConfig({ var: o.var, value: !o.value });
  if (o.type === 'list') {
    if (d.val === undefined) { config.picking = Number(d.cfi); render(); return; }
    config.picking = null;
    return loadConfig({ var: o.var, value: JSON.parse(d.val) });
  }
  const cur = Number(o.value ?? o.placeholder ?? 0) || 0;
  if (d.step) return loadConfig({ var: o.var, value: Math.max(o.type === 'integer' ? -Infinity : 0, cur + Number(d.step)) });
  if (d.typeIn) {
    const t = await keyboard({ title: o.label, value: o.value === undefined || o.value === null ? '' : String(o.value) });
    if (t === null) return;
    const v = t.trim() === '' ? null : Number(t.replace(',', '.'));
    if (v !== null && !Number.isFinite(v)) { error = `${t} isn't a number`; render(); return; }
    return loadConfig({ var: o.var, value: v });
  }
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
  const loadouts = sheet.sets.loadouts ?? [];
  const lo = loadouts.length ? `<div class="tr-sec"><h3>Loadouts</h3><div class="chips">${loadouts.map((s) =>
    `<button class="chip btn" data-loadout="${esc(s.id)}" aria-pressed="${s.active}">${esc(pob.plain(s.title))}</button>`).join('')}</div>
    <small class="muted">PoB's loadouts: a tree, skill set, item set and config that go together. Or pick each one below.</small></div>` : '';
  return `<div class="tree">${lo}${row('Tree', 'spec', sheet.sets.specs)}${row('Skill set', 'skillset', sheet.sets.skillSets)}${row('Item set', 'itemset', sheet.sets.itemSets)}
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
  const b = e.target.closest('button') ?? e.target.closest('[data-cfclose]');
  if (!b || !root.contains(b)) return;
  const d = b.dataset;
  if (view === 'config' && (d.cfi !== undefined || d.cfsec !== undefined || d.cfclose)) { onConfigTap(d); return; }
  if (b.classList.contains('ch-set')) { showView('sets'); return; }
  if (d.mode) {
    if (d.mode === src.mode) return;
    src.mode = d.mode;
    view = view === 'pick' ? 'stats' : view;
    if (d.mode === 'guide') { if (!sheets.guide) loadGuide(); }
    else if (src.meKind !== wantKind() || !sheets.me) loadMe(false);
    save();
    render();
    if (view === 'config') loadConfig();
  } else if (d.page) {
    page[d.page] = Math.max(0, page[d.page] + Number(d.d));
    render();
  } else if (d.group) {
    select({ mainSocketGroup: Number(d.group) });
  } else if (d.slot) {
    gearSel = d.slot;
    render();
  } else if (d.trade) {
    const it = shown()?.items.find((i) => i.slot === d.trade);
    if (it?.text) onTrade?.(it.text, `${shownSlot() === 'guide' ? 'Guide' : 'Your'} ${it.label ?? it.slot}`);
  } else if (d.loadout) {
    select({ loadout: d.loadout });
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
    src.mode = 'me';
    view = 'stats';
    loadMe(false);
  } else if (d.file) {
    src.mode = 'guide';
    view = 'stats';
    build.set(build.fileBuild(d.file, d.host)); // the listener loads it
  } else if (d.me) {
    src.meFile = { root: 'pob2', path: d.me, host: d.host || null };
    src.mode = 'me';
    view = 'stats';
    loadMe(true);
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
