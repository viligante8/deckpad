// The Leveling tab: exile-leveling (leveling.html, its own code in a frame) following the game's log, with
// your build (build.js, shared with the Character tab): a PoB file on the gaming PC or a link you copied.
//
// The route moves on when the log says you entered the next area. Client.txt also holds older sessions
// (other characters, earlier runs), so the frame only gets lines newer than the last ones it saw: a new
// build starts following from now.

import { deck } from '/sdk/deckpad.js';
import * as build from './build.js';

const $ = (s, root = document) => root.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const STAMP = /^(\d{4})\/(\d\d)\/(\d\d) (\d\d):(\d\d):(\d\d) /;

let game = 'poe1';
let root = null;
let frame = null;
let ready = false;
let code = null;           // the build as the PoB code exile-leveling takes
let codeOf_ = null;        // ...and which build it is
let level = null;
let fedAt = 0;             // log time of the last line the route saw (null: start from the next history)
let areaLines = [];        // "Generating level …" lines, kept for when the frame starts
let zone = null;           // the area you're in (its id), for Exile-UI's zone layouts
const AREA = /Generating level \d+ area "([^"]+)"/;
let picking = false;
let files = null;
let folder = null;
let page = 0;
let note = null;
let mineTree = null;        // your passive tree, for the Tree pane
let openTree = () => {};

const stampOf = (line) => {
  const m = STAMP.exec(line);
  return m ? Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : 0;
};

export async function init(el, { variant, onOpenTree } = {}) {
  root = el;
  openTree = onOpenTree ?? openTree;
  game = variant === 'poe2' ? 'poe2' : 'poe1';
  build.on((b) => apply(b, true));
  const saved = localStorage.getItem(`leveling-fed-${game}`);
  fedAt = saved === null || saved === 'null' ? null : Number(saved);
  root.innerHTML = `
    <div class="lv-head">
      <div class="lv-build"><span>Your build</span><b id="lv-title"></b></div>
      <span class="lv-note" id="lv-note"></span>
      <button class="ch-btn wide" id="lv-pick">Build…</button>
    </div>
    <div class="lv-body"><div class="lv-frame" id="lv-frame"></div><div class="lv-pick" id="lv-pickview" hidden></div></div>`;
  deck.onTap($('#lv-pick', root), () => { picking = !picking; render(); if (picking) loadFiles(); });
  root.addEventListener('click', onClick);
  window.addEventListener('message', onMessage);
  render();
  if (root.closest('.tab')?.classList.contains('active')) start();
  if (build.get()) apply(build.get(), false);
}

// Called when the tab is first shown: the frame loads only then (its route and trees take a moment).
export function start() {
  if (frame || !root) return;
  frame = document.createElement('iframe');
  frame.className = 'apt-frame';
  frame.src = new URL('./leveling.html', import.meta.url).href;
  $('#lv-frame', root).append(frame);
}

function post(m) {
  if (ready) frame.contentWindow.postMessage({ ...m }, '*');
}

// The game's log, live and (reset) its recent history.
export function lines(ls, { reset = false } = {}) {
  if (reset) areaLines = [];
  for (const l of ls) if (l.includes('Generating level ')) areaLines.push(l);
  if (areaLines.length > 4000) areaLines = areaLines.slice(-2000);
  const z = areaLines.length ? AREA.exec(areaLines.at(-1))?.[1] ?? null : null;
  if (z !== zone) { zone = z; post({ deckpad: 'zone', id: zone, game }); }
  if (fedAt === null) {
    // A build picked before any log arrived: its route starts after this history, not inside it.
    fedAt = reset && areaLines.length ? stampOf(areaLines.at(-1)) : 0;
    localStorage.setItem(`leveling-fed-${game}`, String(fedAt));
    if (reset) return;
  }
  feed();
}

// Your passive tree (the Character tab's "me"), compared with the build's in the Tree pane.
export function mine(tree) {
  if (JSON.stringify(tree) === JSON.stringify(mineTree)) return;
  mineTree = tree;
  post({ deckpad: 'mine', tree });
}

export function setLevel(n) {
  if (n === level) return;
  level = n;
  post({ deckpad: 'level', level });
}

function feed() {
  if (!ready || !code || fedAt === null) return;
  const fresh = areaLines.filter((l) => stampOf(l) > fedAt);
  if (!fresh.length) return;
  fedAt = stampOf(fresh.at(-1));
  localStorage.setItem(`leveling-fed-${game}`, String(fedAt));
  post({ deckpad: 'log', lines: fresh });
}

function onMessage(e) {
  if (!frame || e.source !== frame.contentWindow) return;
  const m = e.data ?? {};
  if (m.deckpad === 'ready') {
    ready = true;
    if (code) post({ deckpad: 'pob', code });
    post({ deckpad: 'level', level });
    post({ deckpad: 'zone', id: zone, game });
    post({ deckpad: 'mine', tree: mineTree });
    feed();
  } else if (m.deckpad === 'paste') {
    // A search string from the route (gems to buy) or the build: into the game's search box on the PC.
    deck.paste(m.text, ['ctrl+f', 'ctrl+v']).then(() => setNote(`Searched for ${m.text}`), (err) => setNote(err.message === 'the game isn\'t in front' ? 'Path of Exile isn\'t in front on the PC' : err.message, true));
  } else if (m.deckpad === 'open-tree') {
    openTree();
  } else if (m.deckpad === 'build') {
    render();
  }
}

function setNote(text, bad = false) {
  note = text ? { text, bad } : null;
  render();
  if (text) setTimeout(() => { if (note?.text === text) { note = null; render(); } }, 4000);
}

// ---- choosing the build ------------------------------------------------------------------------------

// A PoB code for exile-leveling, from PoB's XML: zlib deflate, then base64url (PoB's export format).
async function codeOf(xml) {
  const stream = new Blob([xml]).stream().pipeThrough(new CompressionStream('deflate'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_');
}

// The shared build as exile-leveling takes it (a PoB code). changed: a new build, so the route starts over
// and follows the log from now on; otherwise (the page loading) it carries on where it was.
async function apply(b, changed) {
  if (!b) return;
  try {
    if (codeOf_ && build.same(codeOf_, b) && code && !changed) return;
    setNote(`Loading ${build.shortTitle(b)}…`);
    code = b.code && !/^https?:/.test(b.code) ? b.code : await codeOf(await build.xml(b));
    codeOf_ = b;
    if (changed) {
      // (log times are the PC's local time, so "now" is the newest line we have, or the next history.)
      fedAt = areaLines.length ? stampOf(areaLines.at(-1)) : null;
      localStorage.setItem(`leveling-fed-${game}`, String(fedAt));
    }
    post({ deckpad: 'pob', code });
    picking = false;
    setNote(null);
  } catch (e) {
    setNote(e.message, true);
  }
}

async function loadFiles() {
  try {
    const r = await fetch(`/api/packs/${deck.pack?.id ?? 'poe'}/files/${game === 'poe2' ? 'pob2' : 'pob'}`);
    files = (await r.json()).files ?? [];
  } catch {
    files = [];
  }
  render();
}

const PAGE = 8;

function render() {
  if (!root) return;
  $('#lv-title', root).textContent = build.get() ? build.shortTitle(build.get()) : 'none: pick one';
  const n = $('#lv-note', root);
  n.textContent = note?.text ?? '';
  n.dataset.bad = String(!!note?.bad);
  $('#lv-pick', root).setAttribute('aria-pressed', String(picking));
  const pv = $('#lv-pickview', root);
  pv.hidden = !picking;
  if (!picking) return;
  const dirOf = (f) => (f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '');
  const dirs = [...new Set((files ?? []).map(dirOf))];
  folder = dirs.includes(folder) ? folder : dirs[0] ?? null;
  const list = (files ?? []).filter((f) => dirOf(f) === folder);
  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  page = Math.min(page, pages - 1);
  pv.innerHTML = `
    <div class="lv-pick-head"><h3>Your build</h3></div>
    <p class="muted">The same build as the Character tab's Guide. One with trees and skill sets by level (leveling guides have them) makes the route show which gems to take and which nodes to allocate. Copying a pobb.in or maxroll link on the PC or the Mac offers it too.</p>
    <div class="chips folders">${dirs.slice(0, 12).map((d) => `<button class="chip btn" data-folder="${esc(d)}" aria-pressed="${d === folder}">${esc(d || 'Builds')}</button>`).join('')}</div>
    <div class="plist">${files === null ? '<div class="muted">Loading…</div>' : list.slice(page * PAGE, (page + 1) * PAGE).map((f) => `
      <button class="prow" data-file="${esc(f.path)}" data-host="${esc(f.host ?? '')}" aria-pressed="${build.get()?.file?.path === f.path}"><b>${esc(f.path.split('/').pop().replace(/\.xml$/, ''))}</b><span>${new Date(f.mtime).toLocaleDateString()}</span></button>`).join('') || '<div class="muted">No PoB builds found on the gaming PC</div>'}</div>
    ${pages > 1 ? `<div class="pager"><button data-page="-1"${page === 0 ? ' disabled' : ''}>▲ Back</button><span>${page + 1} / ${pages}</span><button data-page="1"${page >= pages - 1 ? ' disabled' : ''}>▼ More</button></div>` : ''}`;
}

function onClick(e) {
  const b = e.target.closest('button');
  if (!b || !root.contains(b)) return;
  const d = b.dataset;
  if (d.folder !== undefined) { folder = d.folder; page = 0; render(); }
  else if (d.page) { page = Math.max(0, page + Number(d.page)); render(); }
  else if (d.file) { picking = false; render(); build.set(build.fileBuild(d.file, d.host)); }
}
