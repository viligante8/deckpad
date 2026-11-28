// Hold-to-control: while the Deck's hold button is down (L5 by default, DeckPad's nav_button), the
// controls drive this page instead of the game, for when your thumbs are on the sticks and the screen is
// a reach away. The screen page sends {deckpad: 'nav', type: …}:
//   on / off                    the hold started or ended
//   pointer {touch, x, y}       the right trackpad, 0..1 over the whole page: a pointer where you touch
//   press {button}              DPAD_* move the highlight, A taps it, B goes back, L1/R1 change workspace,
//                               RPAD_CLICK taps under the pointer
//   scroll {dy}                 the left stick scrolls what's under the pointer or the highlight
// Taps reach into the pack's own frames (APT, exile-leveling, the tree): they're the same origin.

import * as workspaces from './workspaces.js';

let on = false;
let ptr = null;        // {x, y} in page pixels while the trackpad is touched
let focus = null;      // {el, doc}: the highlighted control
let layer = null;

const TAPPABLE = 'button:not([disabled]), a[href], input, select, textarea, [role=button], [data-tab-nav], summary, .slot, .prow, .lv2-hit, .dk-row';

function ensureLayer() {
  if (layer) return;
  layer = document.createElement('div');
  layer.className = 'nav-layer';
  layer.innerHTML = '<div class="nav-ring" hidden></div><div class="nav-ptr" hidden></div><div class="nav-hint" hidden>Controls on the screen · D-pad move · A tap · B back · L1/R1 workspace · right pad point & click</div>';
  document.body.append(layer);
}

window.addEventListener('message', (e) => {
  if (e.source !== window.parent || e.data?.deckpad !== 'nav') return;
  const m = e.data;
  ensureLayer();
  if (m.type === 'on' || m.type === 'off') {
    on = m.type === 'on';
    document.body.classList.toggle('nav-on', on);
    layer.querySelector('.nav-hint').hidden = !on;
    if (on && (!focus || !visible(focus))) focus = start();
    if (!on) ptr = null;
    draw();
    return;
  }
  if (!on) return;
  if (m.type === 'pointer') {
    ptr = m.touch ? { x: m.x * innerWidth, y: m.y * innerHeight } : null;
    draw();
  } else if (m.type === 'press') press(m.button);
  else if (m.type === 'scroll') scroll(m.dy);
});

// ---- what can be tapped, across the page and its frames -----------------------------------------------

function docs() {
  const out = [{ doc: document, dx: 0, dy: 0 }];
  for (const f of document.querySelectorAll('iframe')) {
    try {
      const r = f.getBoundingClientRect();
      if (!f.contentDocument || !r.width || !r.height || !f.checkVisibility?.()) continue;
      out.push({ doc: f.contentDocument, dx: r.left, dy: r.top });
    } catch { /* another origin */ }
  }
  return out;
}

function rectOf(el, doc) {
  const r = el.getBoundingClientRect();
  const d = docs().find((x) => x.doc === doc) ?? { dx: 0, dy: 0 };
  return { x: r.left + d.dx, y: r.top + d.dy, w: r.width, h: r.height };
}

function candidates() {
  const out = [];
  for (const { doc } of docs()) {
    for (const el of doc.querySelectorAll(TAPPABLE)) {
      if (!el.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      const r = rectOf(el, doc);
      if (r.w < 8 || r.h < 8 || r.x + r.w < 0 || r.y + r.h < 0 || r.x > innerWidth || r.y > innerHeight) continue;
      // Behind a sheet (the keyboard, a picker)? Only what's on top counts.
      const top = document.elementFromPoint(Math.min(innerWidth - 1, r.x + r.w / 2), Math.min(innerHeight - 1, r.y + r.h / 2));
      if (doc === document && top && !el.contains(top) && !top.contains(el)) continue;
      out.push({ el, doc, r });
    }
  }
  return out;
}

const visible = (f) => f.el.isConnected && f.el.checkVisibility?.() && candidates().some((c) => c.el === f.el);

// Where the highlight starts: the selected item of the current workspace's first pane, or the top left.
function start() {
  const all = candidates();
  const sel = all.find((c) => c.el.matches('[aria-current=true], [aria-pressed=true], [aria-selected=true]') && !c.el.closest('.rail'));
  return sel ?? all.filter((c) => !c.el.closest('.rail')).sort((a, b) => a.r.y - b.r.y || a.r.x - b.r.x)[0] ?? null;
}

// The nearest control in a direction from the highlighted one (straight ahead counts more than off to the side).
function move(dir) {
  const all = candidates();
  if (!focus || !visible(focus)) { focus = start(); return; }
  const a = rectOf(focus.el, focus.doc);
  const ac = { x: a.x + a.w / 2, y: a.y + a.h / 2 };
  let best = null;
  let bestScore = Infinity;
  for (const c of all) {
    if (c.el === focus.el) continue;
    const bc = { x: c.r.x + c.r.w / 2, y: c.r.y + c.r.h / 2 };
    const dx = bc.x - ac.x, dy = bc.y - ac.y;
    const ahead = { DPAD_RIGHT: dx, DPAD_LEFT: -dx, DPAD_DOWN: dy, DPAD_UP: -dy }[dir];
    const side = dir === 'DPAD_LEFT' || dir === 'DPAD_RIGHT' ? Math.abs(dy) : Math.abs(dx);
    if (ahead <= 4) continue;
    const score = ahead + side * 2.5;
    if (score < bestScore) { bestScore = score; best = c; }
  }
  if (best) focus = best;
}

// ---- doing things -------------------------------------------------------------------------------------

function tapEl(el, doc, x, y) {
  const win = doc.defaultView;
  const opts = { bubbles: true, cancelable: true, view: win, clientX: x, clientY: y, button: 0 };
  el.dispatchEvent(new win.PointerEvent('pointerdown', { ...opts, pointerType: 'mouse' }));
  el.dispatchEvent(new win.MouseEvent('mousedown', opts));
  el.dispatchEvent(new win.PointerEvent('pointerup', { ...opts, pointerType: 'mouse' }));
  el.dispatchEvent(new win.MouseEvent('mouseup', opts));
  if (el.matches('input, textarea, select')) el.focus();
  el.dispatchEvent(new win.MouseEvent('click', opts));
}

// A tap at page coordinates, into a frame when one is there.
function tapAt(x, y) {
  let doc = document, lx = x, ly = y;
  let el = doc.elementFromPoint(x, y);
  while (el?.tagName === 'IFRAME') {
    try {
      const r = el.getBoundingClientRect();
      doc = el.contentDocument;
      lx -= r.left; ly -= r.top;
      el = doc.elementFromPoint(lx, ly);
    } catch { break; }
  }
  if (el) tapEl(el, doc, lx, ly);
}

function press(button) {
  if (button.startsWith('DPAD_')) { move(button); draw(); return; }
  if (button === 'A' && focus && visible(focus)) {
    const r = focus.el.getBoundingClientRect();
    tapEl(focus.el, focus.doc, r.left + r.width / 2, r.top + r.height / 2);
    setTimeout(() => { if (focus && !visible(focus)) focus = start(); draw(); }, 120);
  } else if (button === 'RPAD_CLICK' && ptr) {
    tapAt(ptr.x, ptr.y);
  } else if (button === 'B') back();
  else if (button === 'L1' || button === 'R1') {
    const ids = workspaces.settings().workspaces.map((w) => w.id);
    const i = ids.indexOf(workspaces.current());
    workspaces.select(ids[(i + (button === 'R1' ? 1 : ids.length - 1)) % ids.length] ?? ids[0]);
    setTimeout(() => { focus = start(); draw(); }, 80);
  }
  draw();
}

// B: close what's open (the keyboard, a picker, a menu, a prompt), else go back after a jump.
function back() {
  const closer = document.querySelector('.kb:not([hidden]) [data-a=cancel], #ws-menu, .we-pick, .cf-pick, .prompt:not([hidden]) [data-a=no]');
  if (closer?.id === 'ws-menu') { closer.remove(); return; }
  if (closer) { tapEl(closer, document, 0, 0); return; }
  const b = document.querySelector('#ws-back:not([hidden])');
  if (b) tapEl(b, document, 0, 0);
}

function scroll(dy) {
  const at = ptr ?? (focus && visible(focus) ? (() => { const r = rectOf(focus.el, focus.doc); return { x: r.x + r.w / 2, y: r.y + r.h / 2 }; })() : { x: innerWidth / 2, y: innerHeight / 2 });
  let doc = document, x = at.x, y = at.y;
  let el = doc.elementFromPoint(x, y);
  while (el?.tagName === 'IFRAME') {
    try { const r = el.getBoundingClientRect(); doc = el.contentDocument; x -= r.left; y -= r.top; el = doc.elementFromPoint(x, y); } catch { break; }
  }
  for (let n = el; n && n !== doc.documentElement; n = n.parentElement) {
    const s = doc.defaultView.getComputedStyle(n);
    if (/(auto|scroll)/.test(s.overflowY) && n.scrollHeight > n.clientHeight + 1) { n.scrollTop += dy * 40; return; }
  }
}

function draw() {
  if (!layer) return;
  const ring = layer.querySelector('.nav-ring');
  const p = layer.querySelector('.nav-ptr');
  ring.hidden = !on || !focus || !focus.el.isConnected;
  if (!ring.hidden) {
    const r = rectOf(focus.el, focus.doc);
    Object.assign(ring.style, { left: `${r.x - 4}px`, top: `${r.y - 4}px`, width: `${r.w + 8}px`, height: `${r.h + 8}px` });
  }
  p.hidden = !on || !ptr;
  if (ptr) Object.assign(p.style, { left: `${ptr.x}px`, top: `${ptr.y}px` });
}
