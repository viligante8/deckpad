// Tools → Regex: a short shelf of your regexes over the Deck's regex screens (regex-ui/, which run poe.re's
// own logic). Save a map or flask regex there and a tap on it pastes it into the game's search on the PC
// (Ctrl+F, Ctrl+V), as the search strings do. At most SHELF of them, so they stay few: saving under a
// name you have replaces it, and with the shelf full you pick which one to replace.
//
// Kept in the hub's store (regex-<game>); the screens' settings in regex-settings-<game>.

import { deck } from '/sdk/deckpad.js';
import { keyboard } from './keyboard.js';

const SHELF = 6;
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const NAMES = { maps: 'Maps', flasks: 'Flasks' };

let box = null;
let game = 'poe1';
let note = () => {};
let shelf = null;      // [{name, text, page, at}]
let offer = null;      // {text, page}: waiting for a slot (the shelf is full)
let editing = false;

export function init({ variant, toast } = {}) {
  game = variant === 'poe2' ? 'poe2' : 'poe1';
  note = toast ?? note;
}

const keep = () => deck.store.set(`regex-${game}`, shelf).catch((err) => note(`Couldn't save: ${err.message}`));
const nameFor = (page) => NAMES[page] ?? (page ? page[0].toUpperCase() + page.slice(1) : 'Regex');

// The view: built once (the screens keep where you were), the shelf redrawn as it changes.
export async function render(el) {
  if (box !== el) {
    box = el;
    box.innerHTML = '<div class="rx-shelf" id="rx-shelf"></div><div class="rx-app" id="rx-app"></div>';
    box.addEventListener('click', onClick);
    if (game === 'poe2') {
      box.querySelector('#rx-app').innerHTML = '<div class="item-empty"><b>Map and flask regexes are PoE 1 for now</b><span>The saved ones above still paste.</span></div>';
    } else {
      import('./regex-ui/ui.js').then((ui) => ui.mount(box.querySelector('#rx-app'), {
        store: { get: () => deck.store.get(`regex-settings-${game}`), set: (v) => deck.store.set(`regex-settings-${game}`, v) },
        keyboard,
        paste,
        save: (r) => save(r.text, r.page),
      }));
    }
  }
  if (!shelf) shelf = (await deck.store.get(`regex-${game}`).catch(() => null)) ?? [];
  drawShelf();
}

async function paste(text, what) {
  try {
    await deck.paste(text, ['ctrl+f', 'ctrl+v']);
    note(`Searched: ${what}`);
  } catch (err) {
    note(err.message === 'the game isn\'t in front' ? 'Path of Exile isn\'t in front on the PC' : err.message);
  }
}

// Save under the tool's name: replaces the one with that name, else takes a free place, else asks.
async function save(text, page, name = nameFor(page)) {
  const i = shelf.findIndex((s) => s.name.toLowerCase() === name.toLowerCase());
  const entry = { name, text, page, at: Date.now() };
  if (i >= 0) shelf[i] = entry;
  else if (shelf.length < SHELF) shelf.push(entry);
  else { offer = { text, page, name }; drawShelf(); note(`The shelf holds ${SHELF}: tap the one to replace`); return; }
  offer = null;
  await keep();
  note(i >= 0 ? `Replaced “${name}”` : `Saved “${name}”`);
  drawShelf();
}

function drawShelf() {
  const el = box?.querySelector('#rx-shelf');
  if (!el) return;
  const slots = shelf.map((s, i) => `<div class="rx-slot-wrap">
      <button class="rx-slot" data-rx="${i}" ${offer ? 'data-replace="1"' : ''}><b>${esc(s.name)}</b><small>${s.text.length} chars</small></button>
      ${editing ? `<button class="rx-mini" data-rx-rename="${i}" aria-label="Rename">✎</button><button class="rx-mini x" data-rx-del="${i}" aria-label="Delete">✕</button>` : ''}
    </div>`).join('');
  el.innerHTML = `${offer ? `<div class="rx-offer"><span>Replace which one with your “${esc(offer.name)}”?</span>
      <button class="chip btn" data-rx-act="other-name">Other name…</button><button class="chip btn" data-rx-act="cancel">Cancel</button></div>` : ''}
    <div class="rx-row">
      ${slots || `<span class="muted rx-empty">Saved regexes go here (up to ${SHELF}): one tap pastes one into the game's search.</span>`}
      ${shelf.length ? `<button class="chip btn rx-edit" data-rx-act="edit" aria-pressed="${editing}">${editing ? 'Done' : 'Edit'}</button>` : ''}
    </div>`;
}

async function onClick(e) {
  const b = e.target.closest('button');
  if (!b || !box.contains(b) || b.closest('#rx-app')) return;
  const d = b.dataset;
  if (d.rx !== undefined) {
    const i = Number(d.rx);
    if (offer) {
      shelf[i] = { name: offer.name, text: offer.text, page: offer.page, at: Date.now() };
      note(`Replaced “${shelf[i].name}”`);
      offer = null;
      await keep();
    } else if (!editing) paste(shelf[i].text, shelf[i].name);
  } else if (d.rxRename !== undefined) {
    const i = Number(d.rxRename);
    const name = (await keyboard({ title: 'Name', value: shelf[i].name }))?.trim();
    if (name && !shelf.some((s, j) => j !== i && s.name.toLowerCase() === name.toLowerCase())) { shelf[i].name = name.slice(0, 24); await keep(); }
    else if (name) note(`There's a “${name}” already`);
  } else if (d.rxDel !== undefined) {
    shelf.splice(Number(d.rxDel), 1);
    await keep();
    if (!shelf.length) editing = false;
  } else if (d.rxAct === 'edit') editing = !editing;
  else if (d.rxAct === 'cancel') offer = null;
  else if (d.rxAct === 'other-name' && offer) {
    const name = (await keyboard({ title: 'Save as', value: offer.name }))?.trim();
    if (name) { const o = offer; offer = null; await save(o.text, o.page, name.slice(0, 24)); return; }
  }
  drawShelf();
}
