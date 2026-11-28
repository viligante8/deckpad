// Touch helpers for the frames' UIs on the Deck (Awakened PoE Trade, poe.re), which has no keyboard and turns touches into
// mouse events (so a finger drag doesn't scroll by itself):
//  - a number pad for APT's number fields (filter min/max, item level…): it writes through the field's own
//    input events, so APT's v-model logic runs as if typed
//  - the pack's touch keyboard for its text fields (league, account, map search…), typing live into the field
//  - drag to scroll any list that overflows, without the drag counting as a click

// ---- number pad --------------------------------------------------------------------------------

const pad = document.createElement('div');
pad.className = 'deck-numpad';
pad.hidden = true;
pad.innerHTML = `
  <div class="np-value"><span class="np-label"></span><b></b></div>
  <div class="np-steps">
    <button data-step="-10">−10</button><button data-step="-1">−1</button>
    <button data-step="1">+1</button><button data-step="10">+10</button>
  </div>
  <div class="np-keys">
    ${['7', '8', '9', '4', '5', '6', '1', '2', '3', '±', '0', '.'].map((k) => `<button data-key="${k}">${k}</button>`).join('')}
  </div>
  <div class="np-actions">
    <button data-act="clear">Clear</button><button data-act="back">⌫</button><button data-act="done" class="np-done">Done</button>
  </div>`;
document.body.append(pad);

let field = null;  // the APT input being edited

// A field's value through the browser's own setter, then its input event: Vue (APT) and React (poe.re)
// both see it as typed. (React keeps its own copy of the value, so setting .value directly goes unseen.)
function setValue(f, v) {
  const proto = f instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(f, v);
  f.dispatchEvent(new Event('input', { bubbles: true }));
}
let text = '';     // what's typed so far

function setText(t) {
  text = t;
  pad.querySelector('.np-value b').textContent = text === '' ? '–' : text;
  if (!field) return;
  setValue(field, text);
}

function open(input) {
  field = input;
  const row = input.closest('[class]')?.parentElement;
  // A max field is the second of a pair (APT's min–max), or says so in its placeholder.
  const pair = input.parentElement?.querySelectorAll('input[type=number]');
  const isMax = /max|…/i.test(input.placeholder) || (pair?.length === 2 && pair[1] === input);
  pad.querySelector('.np-label').textContent = isMax ? 'Max' : 'Min';
  pad.hidden = false;
  // APT's own focus handler may fill in a default (Vue updates the field a tick later): read after it.
  setTimeout(() => {
    if (field !== input) return;
    text = input.value;
    pad.querySelector('.np-value b').textContent = text === '' ? '–' : text;
  }, 30);
  pad.dataset.fresh = 'true'; // the first digit replaces the value, like a selected field
  row?.scrollIntoView({ block: 'nearest' });
}

function close() {
  if (!field) return;
  const f = field;
  field = null;
  pad.hidden = true;
  f.dispatchEvent(new Event('change', { bubbles: true }));
  f.blur();
}

pad.addEventListener('pointerdown', (e) => e.preventDefault()); // keep the field focused
pad.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const fresh = pad.dataset.fresh === 'true';
  pad.dataset.fresh = 'false';
  if (b.dataset.step) {
    const v = Number(text) || 0;
    const r = v + Number(b.dataset.step);
    setText(String(Math.round(r * 100) / 100));
  } else if (b.dataset.key) {
    const k = b.dataset.key;
    if (k === '±') setText(text.startsWith('-') ? text.slice(1) : text ? `-${text}` : '-');
    else if (k === '.' && text.includes('.')) return;
    else setText((fresh ? '' : text) + k);
  } else if (b.dataset.act === 'back') setText(text.slice(0, -1));
  else if (b.dataset.act === 'clear') setText('');
  else if (b.dataset.act === 'done') close();
});

document.addEventListener('focusin', (e) => {
  const t = e.target;
  if (t instanceof HTMLInputElement && t.type === 'number') {
    t.readOnly = false;
    t.inputMode = 'none'; // no on-screen keyboard: the pad is the keyboard
    open(t);
  }
});
document.addEventListener('pointerdown', (e) => {
  if (field && !pad.contains(e.target) && e.target !== field) close();
}, true);

// ---- text fields: the pack's touch keyboard (keyboard.js, in the page around this frame) -------------

const isText = (t) => (t instanceof HTMLInputElement && /^(text|search|url|email|)$/.test(t.type)) || t instanceof HTMLTextAreaElement;
let typing = null;

document.addEventListener('focusin', async (e) => {
  const t = e.target;
  const kb = window.parent !== window ? window.parent.deckpadPack?.keyboard : null;
  if (!isText(t) || !kb || typing === t || t.readOnly || t.disabled) return;
  typing = t;
  t.inputMode = 'none';
  const write = (v) => setValue(t, v);
  const label = t.placeholder || t.closest('label, div')?.querySelector('div, span')?.textContent?.trim() || 'Text';
  const v = await kb({ title: label.slice(0, 60), value: t.value, live: write });
  if (v !== null) write(v);
  t.dispatchEvent(new Event('change', { bubbles: true }));
  typing = null;
  t.blur();
});

// ---- drag to scroll ----------------------------------------------------------------------------

const DRAG = 8; // px before a press becomes a drag
let drag = null; // {el, y, top, moved}

function scroller(el) {
  for (let n = el; n && n !== document.body; n = n.parentElement) {
    const s = getComputedStyle(n);
    if (/(auto|scroll)/.test(s.overflowY) && n.scrollHeight > n.clientHeight + 1) return n;
  }
  return null;
}

document.addEventListener('pointerdown', (e) => {
  if (pad.contains(e.target) || e.target instanceof HTMLInputElement) return;
  const el = scroller(e.target);
  drag = el ? { el, y: e.clientY, top: el.scrollTop, moved: false } : null;
}, true);
document.addEventListener('pointermove', (e) => {
  if (!drag || !(e.buttons & 1)) return;
  const dy = e.clientY - drag.y;
  if (!drag.moved && Math.abs(dy) < DRAG) return;
  drag.moved = true;
  drag.el.scrollTop = drag.top - dy;
}, true);
document.addEventListener('click', (e) => {
  if (drag?.moved) { e.stopPropagation(); e.preventDefault(); }
  drag = null;
}, true);
document.addEventListener('pointerup', () => { if (drag && !drag.moved) drag = null; }, true);

// ---- page buttons -------------------------------------------------------------------------------
// [data-page] buttons scroll the [data-scroll-area] beside them by most of a screenful; they dim at the
// ends and hide when the list fits.

function areaFor(button) {
  return button.closest('.deck-pager')?.parentElement?.querySelector('[data-scroll-area]');
}

document.addEventListener('click', (e) => {
  const b = e.target.closest?.('[data-page]');
  if (!b) return;
  const area = areaFor(b);
  if (!area) return;
  area.scrollBy({ top: (b.dataset.page === 'up' ? -1 : 1) * area.clientHeight * 0.8, behavior: 'smooth' });
});

setInterval(() => {
  for (const pager of document.querySelectorAll('.deck-pager')) {
    const area = pager.parentElement?.querySelector('[data-scroll-area]');
    if (!area) continue;
    const fits = area.scrollHeight <= area.clientHeight + 2;
    pager.classList.toggle('is-idle', fits);
    pager.querySelector('[data-page=up]').disabled = area.scrollTop <= 1;
    pager.querySelector('[data-page=down]').disabled = area.scrollTop + area.clientHeight >= area.scrollHeight - 2;
  }
}, 250);

// ---- styles --------------------------------------------------------------------------------------

const css = document.createElement('style');
css.textContent = `
.deck-numpad { position: fixed; right: 12px; bottom: 12px; z-index: 1000; width: 392px; padding: 14px; border-radius: 18px;
  background: #1a202c; border: 1px solid #4a5568; box-shadow: 0 10px 40px #000c; display: flex; flex-direction: column; gap: 8px;
  font: 600 22px/1.2 system-ui, sans-serif; color: #e2e8f0; user-select: none; -webkit-user-select: none; }
.deck-numpad[hidden] { display: none; }
.deck-numpad button { min-height: 64px; border-radius: 12px; background: #2d3748; border: 1px solid #4a5568; color: inherit; font: inherit; }
.deck-numpad button:active { background: #4a5568; }
.np-value { display: flex; justify-content: space-between; align-items: baseline; padding: 4px 6px 8px; }
.np-label { color: #a0aec0; font-size: 15px; text-transform: uppercase; letter-spacing: .06em; }
.np-value b { font-size: 34px; font-variant-numeric: tabular-nums; }
.np-steps, .np-actions { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; }
.np-actions { grid-template-columns: 1fr 1fr 1.4fr; }
.np-keys { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
.deck-numpad { background: #171513; border-color: #3a342d; }
.deck-numpad button { background: #1f1c19; border-color: #3a342d; }
.np-done { background: #c8a46a !important; border-color: #c8a46a !important; color: #1a1408 !important; }
`;
document.head.append(css);
