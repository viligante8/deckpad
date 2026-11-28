// Tools → Lab: the day's labyrinth layouts, poelab.com's daily notes images, a tap per lab. poelab is
// behind a browser check, so no program can read it: the screen app's lab agent (screen.qml, labagent.js)
// reads the notes pages in an off-screen page on the Deck's browser profile, as the browser view would,
// and hands back each lab's image. They're kept in the hub's store (poelab-<lab>) and fetched again
// only when they're not today's (UTC date, as poelab names them), at most every 10 minutes.

import { deck } from '/sdk/deckpad.js';

const LABS = [['normal', 'Normal'], ['cruel', 'Cruel'], ['merciless', 'Merciless'], ['uber', 'Uber']];
const RETRY = 10 * 60 * 1000;
const ZOOM = 2;
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

let body = null;
let labs = null;        // lab → {lab, date, image, poi, imageUrl, page, compass, at}
let pick = localStorage.getItem('deckpad-lab') || 'uber';
let poi = false;
let zoom = null;        // {fx, fy}: the point tapped, as fractions of the image
let fetching = false;
let lastTry = 0;
let errors = {};        // lab (or '') → message
let safety = null;

const today = () => new Date().toISOString().slice(0, 10);
const stale = () => LABS.map(([l]) => l).filter((l) => labs[l]?.date !== today());
const inApp = () => window.parent !== window;

window.addEventListener('message', (e) => {
  if (e.source !== window.parent || e.data?.deckpad !== 'lab') return;
  const r = e.data.result ?? {};
  if (r.done) {
    fetching = false;
    clearTimeout(safety);
  } else if (r.error) {
    errors[r.lab ?? ''] = r.error === 'check' ? "poelab's browser check didn't pass: open poelab.com once (button above), then ↻"
      : r.error === 'timeout' ? 'poelab took too long' : r.error;
  } else if (r.lab && r.image && LABS.some(([l]) => l === r.lab)) {
    labs[r.lab] = r;
    delete errors[r.lab];
    deck.store.set(`poelab-${r.lab}`, r).catch((err) => console.error('saving lab', err));
  } else return;
  draw();
});

export async function render(el) {
  body = el;
  if (!labs) {
    body.innerHTML = '<div class="muted">Loading…</div>';
    const got = await Promise.all(LABS.map(([l]) => deck.store.get(`poelab-${l}`).catch(() => null)));
    labs = Object.fromEntries(LABS.map(([l], i) => [l, got[i]]).filter(([, v]) => v?.image));
  }
  fetchStale();
  draw();
}

function fetchStale(force = false) {
  if (!inApp() || fetching || (!force && Date.now() - lastTry < RETRY)) return;
  const want = force ? LABS.map(([l]) => l) : stale();
  if (!want.length) return;
  fetching = true;
  lastTry = Date.now();
  errors = {};
  window.parent.postMessage({ deckpad: 'lab', cmd: { op: 'fetch', labs: want } }, '*');
  clearTimeout(safety);
  safety = setTimeout(() => { fetching = false; draw(); }, 4 * 60 * 1000);
}

const dateLabel = (d) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString([], { month: 'short', day: 'numeric' }) : '');

function draw() {
  if (!body?.isConnected || body.dataset.view !== 'lab') return;
  const cur = labs[pick];
  const src = cur && (poi && cur.poi ? cur.poi : cur.image);
  const tabs = LABS.map(([l, name]) => {
    const x = labs[l];
    const state = x?.date === today() ? '' : fetching ? '…' : x ? dateLabel(x.date) : '–';
    return `<button data-lab="${l}" aria-selected="${l === pick}">${name}${state ? `<small>${esc(state)}</small>` : ''}</button>`;
  }).join('');
  const err = errors[pick] ?? errors[''];
  const status = !inApp() ? 'Lab layouts come through the Deck\'s screen app.'
    : err ? err
    : fetching && cur?.date !== today() ? 'Getting today\'s layout from poelab…'
    : !cur ? 'No layout yet.'
    : cur.date !== today() ? `This is ${dateLabel(cur.date)}'s: today's isn't on poelab yet. DeckPad looks again in a few minutes.`
    : zoom ? 'Tap to zoom out.' : 'Tap the map to zoom in there.';
  body.innerHTML = `<div class="lb">
    <nav class="lb-labs">${tabs}</nav>
    <div class="lb-map${zoom ? ' zoomed' : ''}">${src ? `<img src="${src}" alt="${esc(pick)} labyrinth, ${esc(cur.date)}" draggable="false">` : ''}</div>
    <div class="lb-foot">
      <span class="lb-status${err ? ' bad' : ''}">${esc(status)}</span>
      <button class="chip btn" data-lab-act="poi" aria-pressed="${poi}" ${cur?.poi ? '' : 'disabled'}>Points of interest</button>
      <button class="chip btn" data-lab-act="refresh" ${fetching || !inApp() ? 'disabled' : ''}>↻</button>
      <button class="chip btn" data-lab-act="site">poelab.com</button>
    </div>
  </div>`;
  const map = body.querySelector('.lb-map');
  const img = map.querySelector('img');
  if (img && img.complete) place(map, img);
  else img?.addEventListener('load', () => place(map, img), { once: true });
  resize.disconnect();
  resize.observe(map);
  body.querySelector('.lb').addEventListener('click', onClick);
}

const resize = new ResizeObserver(([e]) => { const img = e.target.querySelector('img'); if (img) place(e.target, img); });

// Fitted, or ZOOM times that with the tapped point in the middle (kept inside the frame).
function place(map, img) {
  if (!img.naturalWidth) return;
  const cw = map.clientWidth;
  const ch = map.clientHeight;
  const fit = Math.min(cw / img.naturalWidth, ch / img.naturalHeight);
  const s = fit * (zoom ? ZOOM : 1);
  const w = img.naturalWidth * s;
  const h = img.naturalHeight * s;
  const clamp = (v, size, room) => (size <= room ? (room - size) / 2 : Math.min(0, Math.max(room - size, v)));
  const x = zoom ? clamp(cw / 2 - zoom.fx * w, w, cw) : (cw - w) / 2;
  const y = zoom ? clamp(ch / 2 - zoom.fy * h, h, ch) : (ch - h) / 2;
  Object.assign(img.style, { width: `${w}px`, height: `${h}px`, left: `${x}px`, top: `${y}px` });
}

function onClick(e) {
  const b = e.target.closest('button');
  if (b) {
    e.stopPropagation();
    if (b.dataset.lab) { pick = b.dataset.lab; localStorage.setItem('deckpad-lab', pick); zoom = null; draw(); }
    else if (b.dataset.labAct === 'poi') { poi = !poi; draw(); }
    else if (b.dataset.labAct === 'refresh') { fetchStale(true); draw(); }
    else if (b.dataset.labAct === 'site') window.open(labs[pick]?.page || 'https://www.poelab.com/');
    return;
  }
  const img = e.target.closest('.lb-map')?.querySelector('img');
  if (!img) return;
  if (zoom) zoom = null;
  else {
    const r = img.getBoundingClientRect();
    const fx = (e.clientX - r.left) / r.width;
    const fy = (e.clientY - r.top) / r.height;
    if (fx < 0 || fx > 1 || fy < 0 || fy > 1) return;
    zoom = { fx, fy };
  }
  const map = body.querySelector('.lb-map');
  map.classList.toggle('zoomed', !!zoom);
  place(map, img);
  body.querySelector('.lb-status').textContent = zoom ? 'Tap to zoom out.' : 'Tap the map to zoom in there.';
}
