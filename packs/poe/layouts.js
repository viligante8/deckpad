// Exile-UI's Act-Decoder zone layouts as a plain module (the exile-leveling frame has the same in React,
// leveling-engine/deck/Layouts.tsx): the starts as the minimap shows them near the entrance; tap the one you
// see and its full layout follows (in parts for long areas), with its instruction cards. Turn and Flip for
// areas the game mirrors or rotates.

import { EUI } from './shared.js';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
let index = null;

export async function area(game, id) {
  index ??= fetch(`${EUI}zones.json`).then((r) => r.json()).catch(() => ({}));
  return id ? (await index)[game]?.[id] ?? null : null;
}

// state: {choice, turn, flip} (kept by the caller, reset per area)
export function html(a, game, state) {
  const base = `${EUI}zones/${game}/`;
  const single = a.starts.length === 1 && !a.parts[a.starts[0].id];
  const choice = state.choice ?? (single ? a.starts[0].id : null);
  const style = `transform: rotate(${state.turn ?? 0}deg) scaleX(${state.flip ? -1 : 1})`;
  const img = (f, note) => `<img class="lo-img" src="${base}${encodeURIComponent(f)}"${note ? '' : ` style="${style}"`} alt="">`;
  const files = choice !== null ? (a.parts[choice] ?? [a.starts.find((s) => s.id === choice).file]) : [];
  const cells = choice === null
    ? [...a.notes.map((n) => `<div class="lo-cell note">${img(n, true)}</div>`), ...a.starts.map((s) => `<button class="lo-cell" data-lo-pick="${esc(s.id)}">${img(s.file)}</button>`)]
    : [...a.partNotes.map((n) => `<div class="lo-cell note">${img(n, true)}</div>`), ...files.map((f) => `<div class="lo-cell">${img(f)}</div>`)];
  return `<div class="lo">
    <div class="lo-bar"><span>${choice === null ? 'Which start matches your minimap?' : 'Layout'}</span>
      <button data-lo="turn">⟳ Turn</button><button data-lo="flip" aria-pressed="${!!state.flip}">⇋ Flip</button>
      ${choice !== null && a.starts.length > 1 ? '<button data-lo="all">All starts</button>' : ''}</div>
    <div class="lo-grid n${Math.min(cells.length, 9)}">${cells.join('')}</div>
  </div>`;
}

// A tap inside the layouts: updates state, says whether it was one.
export function tap(target, state) {
  const b = target.closest('[data-lo], [data-lo-pick]');
  if (!b) return false;
  if (b.dataset.loPick) state.choice = b.dataset.loPick;
  else if (b.dataset.lo === 'turn') state.turn = ((state.turn ?? 0) + 90) % 360;
  else if (b.dataset.lo === 'flip') state.flip = !state.flip;
  else if (b.dataset.lo === 'all') state.choice = null;
  return true;
}
