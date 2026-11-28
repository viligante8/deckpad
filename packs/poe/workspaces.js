// Workspaces: the rail shows activities (Leveling, Mapping, Trade, Build, Stash, Lookup), each a layout
// of the pack's views split side by side. A layout is a binary split tree:
//
//   {view: 'session'}                                    one view filling its area
//   {split: 'col' | 'row', ratio: 0.6, a: node, b: node} a left/top (ratio of the area) and b right/bottom
//   {split: 'row', strip: true, a: node, b: node}         b is a strip along the bottom (STRIP px)
//
// Views never move in the page (moving a frame reloads it): each view's section is placed over its
// pane's rectangle, and hidden when its workspace isn't shown. Every pane is a size container, so a
// view's CSS adapts with container queries; data-size says which class it got (full, wide, half,
// quarter, strip).
//
// Workspaces can follow the game: entering a map, a town, your hideout or a campaign area switches to the
// workspace set for it ("Use when"), but never within HOLD seconds of a touch, while one is pinned, or
// while a layout is being edited. Layouts are kept per game in the hub's store (layouts-<game>).

import { deck } from '/sdk/deckpad.js';

const $ = (s, root = document) => root.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const icon = (name, fill = false) => `<i class="ic" style="--i:url(${new URL(`./icons/${name}${fill ? '-fill' : ''}.svg`, import.meta.url).href})"></i>`;

const GUTTER = 2;
const EDIT_BAR = 104;
const STRIP = 150;
const RATIOS = [1 / 3, 1 / 2, 3 / 5, 2 / 3];

// The views (each a <section class="tab" data-tab="…">), with the smallest pane they work in.
export const VIEWS = {
  session: { title: 'Session', icon: 'timer', min: [420, 140] },
  item: { title: 'Item (price check)', icon: 'tag', min: [560, 420] },
  live: { title: 'Live searches', icon: 'lightning', min: [380, 140] },
  economy: { title: 'Economy', icon: 'scales', min: [420, 360] },
  wealth: { title: 'Stash value', icon: 'vault', min: [460, 360] },
  character: { title: 'Character', icon: 'user-circle', min: [620, 460] },
  leveling: { title: 'Leveling', icon: 'path', min: [560, 420] },
  tools: { title: 'Lookup tools', icon: 'book-open-text', min: [520, 400] },
  web: { title: 'Web', icon: 'globe', min: [520, 360] },
  wealthyexile: { title: 'Wealthy Exile', icon: 'coins', min: [700, 480] },
};

// Where a view goes when something asks for it and the workspace on screen doesn't have it.
const HOME = { item: 'trade', live: 'trade', session: 'mapping', economy: 'stash', wealth: 'stash', character: 'build', leveling: 'leveling', tools: 'lookup', web: 'lookup', wealthyexile: 'wealthyexile' };

// Workspaces added after layouts were first saved: each comes once (state.added), for packs that have
// its view; removing it afterwards sticks.
const ADDED = [
  { id: 'wealthyexile', name: 'Wealthy Exile', icon: 'coins', auto: [], root: { view: 'wealthyexile' } },
];

export const KINDS = [['campaign', 'Campaign'], ['town', 'Town'], ['hideout', 'Hideout'], ['map', 'Map']];

export function defaults() {
  return {
    v: 1,
    current: 'leveling',
    auto: { enabled: true, hold: 20 },
    workspaces: [
      { id: 'leveling', name: 'Leveling', icon: 'path', auto: ['campaign', 'town'], root: { view: 'leveling' } },
      { id: 'mapping', name: 'Mapping', icon: 'map-trifold', auto: ['map'], root: { split: 'row', strip: true, a: { view: 'session' }, b: { view: 'live' } } },
      { id: 'trade', name: 'Trade', icon: 'tag', auto: [], root: { view: 'item' } },
      { id: 'build', name: 'Build', icon: 'user-circle', auto: [], root: { view: 'character' } },
      { id: 'stash', name: 'Stash', icon: 'vault', auto: ['hideout'], root: { view: 'wealth' } },
      { id: 'lookup', name: 'Lookup', icon: 'book-open-text', auto: [], root: { split: 'col', ratio: 1 / 2, a: { view: 'tools' }, b: { view: 'web' } } },
    ],
  };
}

// ---- the tree -------------------------------------------------------------------------------------------

export function viewsOf(node, out = []) {
  if (!node) return out;
  if (node.view) out.push(node.view);
  else { viewsOf(node.a, out); viewsOf(node.b, out); }
  return out;
}

// Each view's rectangle, and each split's divider, for an area {x, y, w, h}.
export function layout(node, area, out = { panes: [], splits: [] }) {
  if (node.view) {
    out.panes.push({ view: node.view, ...area });
    return out;
  }
  const col = node.split === 'col';
  const size = col ? area.w : area.h;
  const first = node.strip ? size - STRIP : Math.round(size * node.ratio);
  const a = col ? { x: area.x, y: area.y, w: first - GUTTER / 2, h: area.h } : { x: area.x, y: area.y, w: area.w, h: first - GUTTER / 2 };
  const b = col ? { x: area.x + first + GUTTER / 2, y: area.y, w: area.w - first - GUTTER / 2, h: area.h }
    : { x: area.x, y: area.y + first + GUTTER / 2, w: area.w, h: area.h - first - GUTTER / 2 };
  out.splits.push({ node, col, at: col ? { x: area.x + first, y: area.y + area.h / 2 } : { x: area.x + area.w / 2, y: area.y + first } });
  layout(node.a, a, out);
  layout(node.b, b, out);
  return out;
}

// A pane's size class, from its size in pixels: strip (a bottom row), full (about the whole screen),
// wide (full width, part height), half (a tall column), quarter (the rest).
export function sizeClass(r) {
  if (r.h <= STRIP + 20) return 'strip';
  if (r.w >= 1000 && r.h >= 600) return 'full';
  if (r.w >= 900) return 'wide';
  if (r.h >= 560) return 'half';
  return 'quarter';
}

// The editor's templates: a tree with n slots, filled in reading order.
const TEMPLATES = [
  { id: 'single', n: 1, make: ([a]) => ({ view: a }) },
  { id: 'cols', n: 2, make: ([a, b]) => ({ split: 'col', ratio: 1 / 2, a: { view: a }, b: { view: b } }) },
  { id: 'rows', n: 2, make: ([a, b]) => ({ split: 'row', ratio: 1 / 2, a: { view: a }, b: { view: b } }) },
  { id: 'main-side', n: 3, make: ([a, b, c]) => ({ split: 'col', ratio: 3 / 5, a: { view: a }, b: { split: 'row', ratio: 1 / 2, a: { view: b }, b: { view: c } } }) },
  { id: 'side-main', n: 3, make: ([a, b, c]) => ({ split: 'col', ratio: 2 / 5, a: { split: 'row', ratio: 1 / 2, a: { view: a }, b: { view: b } }, b: { view: c } }) },
  { id: 'grid', n: 4, make: ([a, b, c, d]) => ({ split: 'row', ratio: 1 / 2, a: { split: 'col', ratio: 1 / 2, a: { view: a }, b: { view: b } }, b: { split: 'col', ratio: 1 / 2, a: { view: c }, b: { view: d } } }) },
];

function templateOf(root) {
  const strip = root.split === 'row' && root.strip;
  const body = strip ? root.a : root;
  const n = viewsOf(body).length;
  const id = n === 1 ? 'single' : n === 2 ? body.split === 'col' ? 'cols' : 'rows' : n === 4 ? 'grid' : n === 3 ? (body.a?.view ? 'main-side' : 'side-main') : 'single';
  return { id, strip };
}

function build(templateId, strip, views) {
  const t = TEMPLATES.find((x) => x.id === templateId);
  const pool = [...views, ...Object.keys(VIEWS).filter((v) => !views.includes(v))];
  const used = pool.slice(0, t.n + (strip ? 1 : 0));
  const body = t.make(used.slice(0, t.n));
  return strip ? { split: 'row', strip: true, a: body, b: { view: used[t.n] } } : body;
}

// ---- state ------------------------------------------------------------------------------------------

let game = 'poe1';
let main = null;
let rail = null;
let state = defaults();
let shownViews = new Set();
let onViews = () => {};
let lastTouch = 0;
let pinned = false;
let editing = null;   // {ws, before}: the workspace being edited and how it was
let back = null;      // the workspace to go back to after a jump (R4 into Trade)
let note = () => {};

const ws = (id = state.current) => state.workspaces.find((w) => w.id === id) ?? state.workspaces[0];
const save = () => deck.store.set(`layouts-${game}`, state).catch((e) => console.error('saving layouts', e));

export async function init({ variant, main: m, rail: r, changed, toast }) {
  game = variant === 'poe2' ? 'poe2' : 'poe1';
  main = m;
  rail = r;
  onViews = changed ?? onViews;
  note = toast ?? note;
  document.addEventListener('pointerdown', () => { lastTouch = Date.now(); }, true);
  new ResizeObserver(() => apply()).observe(main);
  rail.addEventListener('click', onRail);
  main.addEventListener('click', onEditClick);
  const hash = location.hash.slice(1).split('/')[0];
  sanitize();
  apply();
  try {
    const saved = await deck.store.get(`layouts-${game}`);
    if (saved?.v === 1 && Array.isArray(saved.workspaces)) state = { ...defaults(), ...saved, auto: { ...defaults().auto, ...saved.auto } };
  } catch (e) {
    console.error('layouts', e);
  }
  sanitize();
  if (hash && VIEWS[hash]) reveal(hash, { quiet: true }); // #item, #character… for building and testing
  else if (state.workspaces.some((w) => w.id === hash)) state.current = hash;
  apply();
}

// A pack without one of the views (PoE 2 has no stash value): its panes get another view.
function sanitize() {
  const have = new Set([...main.querySelectorAll(':scope > .tab')].map((x) => x.dataset.tab));
  state.added ??= [];
  for (const w of ADDED) {
    if (state.added.includes(w.id) || !viewsOf(w.root).every((v) => have.has(v))) continue;
    state.added.push(w.id);
    if (!state.workspaces.some((x) => x.id === w.id)) state.workspaces.push(structuredClone(w));
  }
  for (const w of state.workspaces) {
    const fix = (node) => {
      if (node.view && !have.has(node.view)) node.view = Object.keys(VIEWS).find((v) => have.has(v) && !viewsOf(w.root).includes(v)) ?? 'session';
      else if (!node.view) { fix(node.a); fix(node.b); }
    };
    fix(w.root);
  }
}

export const current = () => state.current;
export const settings = () => state;
export const isShown = (view) => shownViews.has(view);

export function update(fn) {
  fn(state);
  save();
  apply();
}

export function select(id, { remember = false } = {}) {
  if (!state.workspaces.some((w) => w.id === id) && id !== 'settings') return;
  back = remember && state.current !== id ? state.current : null;
  state.current = id;
  save();
  apply();
}

// Something wants a view on screen (a copied item, a link opened, the tree): stay if the workspace has
// it, else go to the workspace that does (its home first), with a way back.
export function reveal(view, { quiet = false } = {}) {
  if (viewsOf(ws().root).includes(view) && state.current !== 'settings') return;
  const target = ws(HOME[view])?.root && viewsOf(ws(HOME[view]).root).includes(view) ? HOME[view] : state.workspaces.find((w) => viewsOf(w.root).includes(view))?.id;
  if (target) select(target, { remember: !quiet });
}

// The game moved to another kind of area: follow it, unless you're busy with the screen.
export function areaKind(kind) {
  if (!state.auto.enabled || pinned || editing || state.current === 'settings') return;
  if (Date.now() - lastTouch < state.auto.hold * 1000) return;
  const target = state.workspaces.find((w) => w.auto?.includes(kind));
  if (target && target.id !== state.current) {
    back = null;
    state.current = target.id;
    apply();
  }
}

// ---- placing views ----------------------------------------------------------------------------------

function apply() {
  if (!main) return;
  // (while editing, the panes sit above the edit bar)
  const area = { x: 0, y: 0, w: main.clientWidth, h: main.clientHeight - (editing ? EDIT_BAR : 0) };
  const settingsOn = state.current === 'settings';
  const root = settingsOn ? { view: 'settings' } : ws().root;
  const { panes, splits } = layout(root, area);
  const next = new Set(panes.map((p) => p.view));
  for (const s of main.querySelectorAll(':scope > .tab')) {
    const p = panes.find((x) => x.view === s.dataset.tab);
    s.classList.toggle('active', !!p);
    if (p) {
      Object.assign(s.style, { left: `${p.x}px`, top: `${p.y}px`, width: `${p.w}px`, height: `${p.h}px`, right: 'auto', bottom: 'auto' });
      s.dataset.size = sizeClass(p);
      // the pane under the screen page's corner button (top right) leaves its header room for it
      s.dataset.corner = p.y < 4 && p.x + p.w > area.w - 4 ? 'tr' : '';
    }
  }
  const before = shownViews;
  shownViews = next;
  renderRail();
  renderEdit(panes, splits, area);
  onViews(next, before);
}

function renderRail() {
  const items = state.workspaces.map((w) => {
    const on = w.id === state.current;
    return `<button class="ws-btn" data-ws="${esc(w.id)}" aria-current="${on}">${icon(w.icon, on)}<b>${esc(w.name)}</b>${on && pinned ? '<span class="ws-pin">PIN</span>' : ''}${on && back ? '' : ''}</button>`;
  }).join('');
  const box = $('#ws-list', rail);
  if (box.dataset.sig !== items) { box.innerHTML = items; box.dataset.sig = items; }
  const gear = $('#ws-settings', rail);
  gear.setAttribute('aria-current', String(state.current === 'settings'));
  // "back to …" after a jump: in the rail, above the gear, so it covers nothing in the panes
  const chip = $('#ws-back', rail);
  chip.hidden = !back || !!editing;
  if (back) chip.innerHTML = `${icon('arrow-left')}<b>${esc(ws(back).name)}</b>`;
}

// ---- the rail: workspaces, the menu of the one you're in ---------------------------------------------

function onRail(e) {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.id === 'ws-back') { const to = back; back = null; if (to) select(to); return; }
  if (b.id === 'ws-settings') { select(state.current === 'settings' ? (back ?? state.workspaces[0].id) : 'settings', { remember: state.current !== 'settings' }); return; }
  if (b.dataset.menu) { menuAction(b.dataset.menu); return; }
  const id = b.dataset.ws;
  if (!id) return;
  if (editing) return;
  if (id === state.current) { toggleMenu(b); return; }
  closeMenu();
  select(id);
}

function toggleMenu(anchor) {
  let m = $('#ws-menu');
  if (m) { closeMenu(); return; }
  m = document.createElement('div');
  m.id = 'ws-menu';
  m.className = 'ws-menu';
  const r = anchor.getBoundingClientRect();
  m.style.top = `${Math.min(r.top, innerHeight - 220)}px`;
  m.style.left = `${r.right + 6}px`;
  m.innerHTML = `
    <button data-menu="edit">${icon('pencil-simple')}<span>Edit this layout</span></button>
    <button data-menu="pin">${icon('push-pin', pinned)}<span>${pinned ? 'Unpin: follow the game again' : 'Pin: stay here while playing'}</span></button>
    <button data-menu="reset">${icon('arrow-counter-clockwise')}<span>Reset this layout</span></button>`;
  m.addEventListener('click', (e) => { const b = e.target.closest('[data-menu]'); if (b) menuAction(b.dataset.menu); });
  document.body.append(m);
  setTimeout(() => document.addEventListener('click', closeOutside, true), 0);
}
function closeOutside(e) {
  if (!e.target.closest('#ws-menu') && !e.target.closest('.ws-btn[aria-current=true]')) closeMenu();
}
function closeMenu() {
  $('#ws-menu')?.remove();
  document.removeEventListener('click', closeOutside, true);
}

function menuAction(a) {
  closeMenu();
  if (a === 'edit') startEdit();
  else if (a === 'pin') { pinned = !pinned; note(pinned ? `Pinned to ${ws().name}: the game won't switch workspaces` : 'Following the game again'); apply(); }
  else if (a === 'reset') {
    const d = defaults().workspaces.find((w) => w.id === state.current);
    if (d) update((s) => { ws().root = d.root; ws().auto = d.auto; });
  }
}

// ---- editing a layout, by finger -----------------------------------------------------------------------
// Tap a template, tap a divider's pill to change its ratio, "Change view" on a pane to pick its view,
// "Use when" for the areas that bring this workspace up. Done keeps it, Cancel puts it back.

function startEdit() {
  editing = { id: state.current, before: JSON.parse(JSON.stringify(ws())) };
  document.body.classList.add('editing');
  apply();
}

function endEdit(keep) {
  if (!editing) return;
  if (!keep) Object.assign(ws(editing.id), editing.before);
  editing = null;
  picker = null;
  document.body.classList.remove('editing');
  if (keep) save();
  apply();
}

let picker = null; // the pane whose view is being picked

function renderEdit(panes, splits, area) {
  let layer = $('#ws-edit');
  if (!editing) { layer?.remove(); return; }
  if (!layer) {
    layer = document.createElement('div');
    layer.id = 'ws-edit';
    main.append(layer);
  }
  const w = ws();
  const t = templateOf(w.root);
  const ratioLabel = (r) => ({ 0.333: '⅓', 0.5: '½', 0.6: '⅗', 0.667: '⅔' })[Math.round(r * 1000) / 1000] ?? `${Math.round(r * 100)}%`;
  layer.innerHTML = `
    ${panes.map((p) => {
      const v = VIEWS[p.view];
      return `<div class="we-pane" style="left:${p.x}px;top:${p.y}px;width:${p.w}px;height:${p.h}px">
        ${icon(v.icon)}<b>${esc(v.title)}</b><small>${Math.round(p.w)} × ${Math.round(p.h)} · ${sizeClass(p)}</small>
        <button class="we-btn" data-pick="${esc(p.view)}">Change view</button></div>`;
    }).join('')}
    ${splits.filter((s) => !s.node.strip).map((s, i) => `<button class="we-div${s.col ? '' : ' row'}" data-split="${i}" style="left:${s.at.x}px;top:${s.at.y}px">${ratioLabel(s.node.ratio)}<small>${s.col ? '⇆' : '⇅'}</small></button>`).join('')}
    <div class="we-bar">
      <span class="label-sc">Layout</span>
      ${TEMPLATES.map((x) => `<button class="we-tpl" data-tpl="${x.id}" aria-pressed="${t.id === x.id}">${tplIcon(x.id)}</button>`).join('')}
      <button class="we-tpl" data-strip="1" aria-pressed="${t.strip}">${tplIcon('strip')}</button>
      <span class="we-sep"></span>
      <span class="label-sc">Use when</span>
      ${KINDS.map(([k, label]) => `<button class="we-kind" data-kind="${k}" aria-pressed="${!!w.auto?.includes(k)}">${label}</button>`).join('')}
      <span class="grow"></span>
      <button class="we-btn flat" data-done="0">Cancel</button>
      <button class="we-btn sel" data-done="1">Done</button>
    </div>
    ${picker ? pickerHTML(panes.find((p) => p.view === picker), area) : ''}`;
  layer._splits = splits;
}

function tplIcon(id) {
  const cells = {
    single: ['1/1/3/3'], cols: ['1/1/3/2', '1/2/3/3'], rows: ['1/1/2/3', '2/1/3/3'],
    'main-side': ['1/1/3/2', '1/2/2/3', '2/2/3/3'], 'side-main': ['1/1/2/2', '2/1/3/2', '1/2/3/3'],
    grid: ['1/1/2/2', '1/2/2/3', '2/1/3/2', '2/2/3/3'], strip: ['1/1/2/3', '2/1/3/3'],
  }[id];
  const rows = id === 'strip' ? '1fr 7px' : '1fr 1fr';
  return `<span class="tpl" style="grid-template-rows:${rows}">${cells.map((c) => `<i style="grid-area:${c}"></i>`).join('')}</span>`;
}

function pickerHTML(pane, area) {
  if (!pane) return '';
  const here = viewsOf(ws().root);
  return `<div class="we-pick" data-pickclose="1"><div class="we-pick-box">
    <h3>View for this pane <small>${Math.round(pane.w)} × ${Math.round(pane.h)}</small></h3>
    <div class="we-pick-list">${Object.entries(VIEWS).map(([id, v]) => {
      const fits = pane.w >= v.min[0] - 4 && pane.h >= v.min[1] - 4;
      const why = fits ? (here.includes(id) && id !== pane.view ? 'swaps with its pane' : '') : `needs ${v.min[0]} × ${v.min[1]}`;
      return `<button data-view="${id}" aria-pressed="${id === pane.view}"${fits ? '' : ' disabled'}>${icon(v.icon)}<b>${esc(v.title)}</b>${why ? `<small>${why}</small>` : ''}</button>`;
    }).join('')}</div></div></div>`;
}

function onEditClick(e) {
  if (!editing) return;
  const b = e.target.closest('button, [data-pickclose]');
  if (!b) return;
  const d = b.dataset;
  const w = ws();
  if (d.done !== undefined) { endEdit(d.done === '1'); return; }
  if (d.tpl) {
    const t = templateOf(w.root);
    w.root = build(d.tpl, t.strip, viewsOf(w.root));
  } else if (d.strip) {
    const t = templateOf(w.root);
    w.root = build(t.id, !t.strip, viewsOf(w.root));
  } else if (d.split !== undefined) {
    const node = $('#ws-edit')._splits.filter((s) => !s.node.strip)[Number(d.split)].node;
    const i = RATIOS.findIndex((r) => Math.abs(r - node.ratio) < 0.01);
    node.ratio = RATIOS[(i + 1) % RATIOS.length];
  } else if (d.kind) {
    // An area kind brings up one workspace: setting it here takes it from another.
    const on = !w.auto?.includes(d.kind);
    for (const x of state.workspaces) x.auto = (x.auto ?? []).filter((k) => k !== d.kind);
    if (on) w.auto.push(d.kind);
  } else if (d.pick) {
    picker = d.pick;
  } else if (d.view) {
    const from = picker;
    if (d.view !== from) {
      const swap = (node) => {
        if (node.view === from) node.view = d.view;
        else if (node.view === d.view) node.view = from;
        else if (!node.view) { swap(node.a); swap(node.b); }
      };
      swap(w.root);
    }
    picker = null;
  } else if (d.pickclose && e.target === b) {
    picker = null;
  } else return;
  apply();
}
