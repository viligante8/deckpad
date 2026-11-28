// Tools → Regex: poe.re's own app (veiset/poe.re, built on this Mac by poere-engine/, never committed) in a
// frame, and a short shelf of your regexes. Press poe.re's Copy and the regex comes here: save it under a
// name (the page it came from: Maps, Flasks…), and a tap on it pastes it into the game's search on the PC
// (Ctrl+F, Ctrl+V), as the search strings do. At most SHELF of them, so they stay few: saving under a
// name you have replaces it, and with the shelf full you pick which one to replace.
//
// Kept in the hub's store (regex-<game>). poe.re keeps its own settings and favourites in the frame.

import { deck } from '/sdk/deckpad.js';
import { keyboard } from './keyboard.js';

const SHELF = 6;
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
// poe.re's pages (its routes) → a name for what they make
const PAGE_NAMES = {
  maps: 'Maps', flasks: 'Flasks', items: 'Items', jewel: 'Jewels', vendor: 'Vendor', heist: 'Heist', expedition: 'Expedition',
  beast: 'Beasts', scarab: 'Scarabs', tattoo: 'Tattoos', runegraft: 'Runegrafts', gems: 'Gems', boat: 'Boat', ultimatum: 'Ultimatum',
  divination: 'Div cards', waystone: 'Waystones', waystones: 'Waystones', tablet: 'Tablets', tablets: 'Tablets', relic: 'Relics', relics: 'Relics',
};

let box = null;
let game = 'poe1';
let note = () => {};
let shelf = null;      // [{name, text, page, at}]
let offer = null;      // {text, page}: what poe.re just copied
let editing = false;
let replacing = false; // the shelf is full: the next tap on a slot replaces it with the offer
let frame = null;

export function init({ variant, toast } = {}) {
  game = variant === 'poe2' ? 'poe2' : 'poe1';
  note = toast ?? note;
  window.addEventListener('message', (e) => {
    if (!frame || e.source !== frame.contentWindow || e.data?.deckpad !== 'regex') return;
    const text = String(e.data.text ?? '').trim();
    if (!text) return;
    offer = { text, page: String(e.data.page ?? '') };
    replacing = false;
    drawShelf();
  });
}

const save = () => deck.store.set(`regex-${game}`, shelf).catch((err) => note(`Couldn't save: ${err.message}`));
const nameFor = (page) => PAGE_NAMES[page] ?? (page ? page[0].toUpperCase() + page.slice(1) : 'Regex');

// The view: built once (the frame keeps poe.re where you left it), the shelf redrawn as it changes.
export async function render(el) {
  if (box !== el) {
    box = el;
    box.innerHTML = '<div class="rx-shelf" id="rx-shelf"></div><div class="rx-app" id="rx-app"></div>';
    box.addEventListener('click', onClick);
  }
  if (!shelf) shelf = (await deck.store.get(`regex-${game}`).catch(() => null)) ?? [];
  if (!frame) mountFrame();
  drawShelf();
}

function mountFrame() {
  const app = box.querySelector('#rx-app');
  const src = new URL(`../${game === 'poe2' ? 'poe2' : 'poe'}/poere/maps`, new URL('./', import.meta.url)).href;
  fetch(src, { method: 'HEAD' }).then((r) => {
    if (!r.ok) {
      app.innerHTML = `<div class="item-empty"><b>poe.re isn't built on the Mac yet</b>
        <span>Its own app (open source, AGPL) is built from your checkout, not shipped with DeckPad:</span>
        <span class="muted">git clone https://github.com/veiset/poe.re ~/dev/poe-vendor-string, corepack pnpm install there, then node packs/poe/poere-engine/build.mjs${game === 'poe2' ? ' with GAME=poe2' : ''}</span></div>`;
      return;
    }
    frame = document.createElement('iframe');
    frame.className = 'rx-frame';
    frame.src = src;
    // Touch helpers (the pack's keyboard for its search fields, drag to scroll), as in APT's frame.
    frame.addEventListener('load', () => {
      try {
        const doc = frame.contentDocument;
        const s = doc.createElement('script');
        s.type = 'module';
        s.src = new URL('./deck-touch.js', import.meta.url).href;
        doc.head.append(s);
      } catch { /* not ours */ }
    });
    app.append(frame);
  }, () => {});
}

function drawShelf() {
  const el = box?.querySelector('#rx-shelf');
  if (!el) return;
  const suggested = offer ? nameFor(offer.page) : '';
  const same = offer && shelf.find((s) => s.name.toLowerCase() === suggested.toLowerCase());
  const full = shelf.length >= SHELF;
  const offerBar = !offer ? '' : `<div class="rx-offer">
      <div class="rx-offer-text"><small>From poe.re${offer.page ? ` · ${esc(nameFor(offer.page))}` : ''} · ${offer.text.length} characters${offer.text.length > 250 ? ' · too long for the game (250)' : ''}</small><code>${esc(offer.text)}</code></div>
      <div class="rx-offer-acts">
        <button class="chip btn" data-rx-act="paste-offer">Paste in game</button>
        ${same ? `<button class="chip btn primary" data-rx-act="save-same">Replace “${esc(same.name)}”</button>`
          : full ? `<button class="chip btn primary" data-rx-act="pick-replace" aria-pressed="${replacing}">Replace one…</button>`
          : `<button class="chip btn primary" data-rx-act="save-new">Save as “${esc(suggested)}”</button>`}
        ${!full || same ? '<button class="chip btn" data-rx-act="save-named">Other name…</button>' : ''}
        <button class="chip btn" data-rx-act="dismiss" aria-label="Dismiss">✕</button>
      </div>
      ${replacing ? `<small class="rx-hint">The shelf holds ${SHELF}: tap the one to replace.</small>` : ''}
    </div>`;
  const slots = shelf.map((s, i) => `<div class="rx-slot-wrap">
      <button class="rx-slot" data-rx="${i}" ${replacing ? 'data-replace="1"' : ''}><b>${esc(s.name)}</b><small>${s.text.length} chars</small></button>
      ${editing ? `<button class="rx-mini" data-rx-rename="${i}" aria-label="Rename">✎</button><button class="rx-mini x" data-rx-del="${i}" aria-label="Delete">✕</button>` : ''}
    </div>`).join('');
  el.innerHTML = `${offerBar}
    <div class="rx-row">
      ${slots || `<span class="muted rx-empty">Make a regex below and press poe.re's <b>Copy</b>: save it here (up to ${SHELF}), then one tap pastes it into the game's search.</span>`}
      ${shelf.length ? `<button class="chip btn rx-edit" data-rx-act="edit" aria-pressed="${editing}">${editing ? 'Done' : 'Edit'}</button>` : ''}
    </div>`;
}

async function paste(text, what) {
  try {
    await deck.paste(text, ['ctrl+f', 'ctrl+v']);
    note(`Searched: ${what}`);
  } catch (err) {
    note(err.message === 'the game isn\'t in front' ? 'Path of Exile isn\'t in front on the PC' : err.message);
  }
}

async function store(name, text, page, at = null) {
  const i = at ?? shelf.findIndex((s) => s.name.toLowerCase() === name.toLowerCase());
  const entry = { name, text, page, at: Date.now() };
  if (i >= 0) shelf[i] = entry;
  else if (shelf.length < SHELF) shelf.push(entry);
  else return false;
  offer = null;
  replacing = false;
  await save();
  note(`Saved “${name}”`);
  return true;
}

async function onClick(e) {
  const b = e.target.closest('button');
  if (!b || !box.contains(b) || b.closest('#rx-app')) return;
  const d = b.dataset;
  if (d.rx !== undefined) {
    const i = Number(d.rx);
    if (replacing && offer) { await store(shelf[i].name, offer.text, offer.page, i); drawShelf(); return; }
    if (!editing) paste(shelf[i].text, shelf[i].name);
    return;
  }
  if (d.rxRename !== undefined) {
    const i = Number(d.rxRename);
    const name = (await keyboard({ title: 'Name', value: shelf[i].name }))?.trim();
    if (name && !shelf.some((s, j) => j !== i && s.name.toLowerCase() === name.toLowerCase())) { shelf[i].name = name.slice(0, 24); await save(); }
    else if (name) note(`There's a “${name}” already`);
  } else if (d.rxDel !== undefined) {
    shelf.splice(Number(d.rxDel), 1);
    await save();
    if (!shelf.length) editing = false;
  } else if (d.rxAct === 'edit') editing = !editing;
  else if (d.rxAct === 'dismiss') { offer = null; replacing = false; }
  else if (d.rxAct === 'paste-offer' && offer) paste(offer.text, nameFor(offer.page));
  else if (d.rxAct === 'save-same' || d.rxAct === 'save-new') await store(nameFor(offer.page), offer.text, offer.page);
  else if (d.rxAct === 'pick-replace') replacing = !replacing;
  else if (d.rxAct === 'save-named' && offer) {
    const name = (await keyboard({ title: 'Save as', value: nameFor(offer.page), suggest: (q) => shelf.map((s) => s.name).filter((n) => n.toLowerCase().includes(q.toLowerCase())) }))?.trim();
    if (name && !(await store(name.slice(0, 24), offer.text, offer.page))) { replacing = true; note(`The shelf holds ${SHELF}: tap one to replace`); }
  }
  drawShelf();
}
