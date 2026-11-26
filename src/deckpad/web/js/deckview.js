// Live SVG drawing of the Deck's controls.

const NS = 'http://www.w3.org/2000/svg';
const BODY = 'M150 70 H850 C930 70 975 110 980 180 L985 300 C988 370 950 410 890 410 C845 410 820 385 790 360 ' +
  'H210 C180 385 155 410 110 410 C50 410 12 370 15 300 L20 180 C25 110 70 70 150 70 Z';
const SCREEN = { x: 320, y: 98, w: 360, h: 225 };
const PAD = 112;
const STICK_TRAVEL = 20;

function el(tag, attrs, parent, text) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  parent?.appendChild(e);
  return e;
}

/** Map a native-portrait touch position (0..1) onto the landscape screen. */
export function rotateTouch(nx, ny, rot) {
  switch (rot) {
    case 0: return [nx, ny];
    case 180: return [1 - nx, 1 - ny];
    case 270: return [1 - ny, nx];
    default: return [ny, 1 - nx]; // 90
  }
}

export class DeckView {
  constructor(host) {
    const s = (this.svg = el('svg', { viewBox: '0 0 1000 470', class: 'deck', role: 'img', 'aria-label': 'Live view of the Steam Deck controls' }, host));
    this.b = {};

    this.trig = { L: this.#trigger(95, 'L2'), R: this.#trigger(755, 'R2') };
    this.b.L1 = this.#pill(95, 46, 150, 18, 'L1');
    this.b.R1 = this.#pill(755, 46, 150, 18, 'R1');

    el('path', { d: BODY, class: 'body' }, s);
    el('rect', { x: 300, y: 86, width: 400, height: 249, rx: 16, class: 'bezel' }, s);
    el('rect', { x: SCREEN.x, y: SCREEN.y, width: SCREEN.w, height: SCREEN.h, rx: 4, class: 'screen' }, s);
    this.screenHint = el('text', { x: 500, y: 215, class: 'hint', 'text-anchor': 'middle' }, s, 'touchscreen');
    this.touchG = el('g', {}, s);

    el('rect', { x: 81, y: 156, width: 28, height: 28, class: 'dpad-center' }, s);
    for (const [n, x, y, w, h] of [['DPAD_UP', 81, 124, 28, 32], ['DPAD_DOWN', 81, 184, 28, 32],
      ['DPAD_LEFT', 49, 156, 32, 28], ['DPAD_RIGHT', 109, 156, 32, 28]]) {
      this.b[n] = el('rect', { x, y, width: w, height: h, rx: 5, class: 'b' }, s);
    }
    for (const [n, x, y] of [['Y', 905, 130], ['X', 865, 170], ['B', 945, 170], ['A', 905, 210]]) {
      const g = el('g', { class: 'b round' }, s);
      el('circle', { cx: x, cy: y, r: 18 }, g);
      el('text', { x, y: y + 5, 'text-anchor': 'middle' }, g, n);
      this.b[n] = g;
    }
    this.b.VIEW = this.#pill(241, 84, 34, 18, '⧉');
    this.b.MENU = this.#pill(725, 84, 34, 18, '≡');
    this.sticks = { L: this.#stick(215, 150), R: this.#stick(785, 150) };
    this.pads = { L: this.#pad(150, 230), R: this.#pad(738, 230) };
    this.b.STEAM = this.#pill(50, 300, 70, 24, 'STEAM');
    this.b.QAM = this.#pill(880, 300, 60, 24, '•••');

    el('text', { x: 500, y: 440, class: 'hint', 'text-anchor': 'middle' }, s, 'rear buttons');
    this.b.L4 = this.#pill(60, 424, 60, 24, 'L4');
    this.b.L5 = this.#pill(128, 424, 60, 24, 'L5');
    this.b.R5 = this.#pill(812, 424, 60, 24, 'R5');
    this.b.R4 = this.#pill(880, 424, 60, 24, 'R4');
  }

  #pill(x, y, w, h, label) {
    const g = el('g', { class: 'b pill' }, this.svg);
    el('rect', { x, y, width: w, height: h, rx: h / 2 }, g);
    el('text', { x: x + w / 2, y: y + h / 2 + 4, 'text-anchor': 'middle' }, g, label);
    return g;
  }

  #trigger(x, label) {
    const g = el('g', { class: 'trig' }, this.svg);
    el('rect', { x, y: 12, width: 150, height: 24, rx: 6, class: 'tbg' }, g);
    const fill = el('rect', { x, y: 12, width: 0, height: 24, rx: 6, class: 'tfill' }, g);
    el('text', { x: x + 8, y: 28, class: 'tl' }, g, label);
    const val = el('text', { x: x + 142, y: 28, class: 'tv', 'text-anchor': 'end' }, g, '0');
    return { g, fill, val };
  }

  #stick(cx, cy) {
    const g = el('g', { class: 'stick' }, this.svg);
    el('circle', { cx, cy, r: 46, class: 'sbase' }, g);
    el('line', { x1: cx - 40, y1: cy, x2: cx + 40, y2: cy, class: 'cross' }, g);
    el('line', { x1: cx, y1: cy - 40, x2: cx, y2: cy + 40, class: 'cross' }, g);
    const cap = el('circle', { cx, cy, r: 26, class: 'scap' }, g);
    return { g, cap };
  }

  #pad(x, y) {
    const g = el('g', { class: 'tpad' }, this.svg);
    el('rect', { x, y, width: PAD, height: PAD, rx: 14, class: 'pframe' }, g);
    const press = el('rect', { x, y, width: PAD, height: PAD, rx: 14, class: 'ppress' }, g);
    const trail = el('polyline', { class: 'ptrail', points: '' }, g);
    const dot = el('circle', { r: 7, class: 'pdot', cx: x + PAD / 2, cy: y + PAD / 2 }, g);
    return { g, press, trail, dot, x, y, pts: [] };
  }

  update(state, pressureMax) {
    const p = state.pressed;
    const v = state.v;
    for (const n in this.b) this.b[n].classList.toggle('on', p.has(n));
    this.#stickUpdate(this.sticks.L, v.lx, v.ly, p.has('L3'), p.has('LSTICK_TOUCH'));
    this.#stickUpdate(this.sticks.R, v.rx, v.ry, p.has('R3'), p.has('RSTICK_TOUCH'));
    this.#trigUpdate(this.trig.L, v.lt, p.has('L2'));
    this.#trigUpdate(this.trig.R, v.rt, p.has('R2'));
    this.#padUpdate(this.pads.L, v.lpad_x, v.lpad_y, v.lpad_pressure, p.has('LPAD_TOUCH'), p.has('LPAD_CLICK'), pressureMax);
    this.#padUpdate(this.pads.R, v.rpad_x, v.rpad_y, v.rpad_pressure, p.has('RPAD_TOUCH'), p.has('RPAD_CLICK'), pressureMax);
  }

  #stickUpdate(s, x, y, click, touch) {
    s.cap.setAttribute('transform', `translate(${(x / 32768 * STICK_TRAVEL).toFixed(1)} ${(-y / 32768 * STICK_TRAVEL).toFixed(1)})`);
    s.g.classList.toggle('touch', touch);
    s.g.classList.toggle('on', click);
  }

  #trigUpdate(t, value, full) {
    t.fill.setAttribute('width', (Math.min(1, value / 32767) * 150).toFixed(1));
    t.val.textContent = value;
    t.g.classList.toggle('on', full);
  }

  #padUpdate(pd, x, y, pressure, touch, click, pressureMax) {
    pd.g.classList.toggle('touch', touch);
    pd.g.classList.toggle('on', click);
    pd.press.style.opacity = touch ? (Math.min(1, pressure / pressureMax) * 0.55).toFixed(2) : '0';
    if (touch) {
      const half = PAD / 2 - 8;
      const cx = pd.x + PAD / 2 + (x / 32768) * half;
      const cy = pd.y + PAD / 2 - (y / 32768) * half;
      pd.dot.setAttribute('cx', cx.toFixed(1));
      pd.dot.setAttribute('cy', cy.toFixed(1));
      pd.pts.push(`${cx.toFixed(1)},${cy.toFixed(1)}`);
      if (pd.pts.length > 40) pd.pts.shift();
    } else {
      pd.pts.length = 0;
    }
    pd.trail.setAttribute('points', pd.pts.join(' '));
  }

  setTouches(contacts, info, rotation) {
    this.touchG.replaceChildren();
    this.screenHint.style.display = contacts.length ? 'none' : '';
    if (!info) return;
    for (const c of contacts) {
      const [u, w] = rotateTouch(c.x / info.max_x, c.y / info.max_y, rotation);
      const x = SCREEN.x + u * SCREEN.w;
      const y = SCREEN.y + w * SCREEN.h;
      el('circle', { cx: x.toFixed(1), cy: y.toFixed(1), r: (10 + c.major * 0.12).toFixed(1), class: 'touchpt' }, this.touchG);
      el('text', { x: x.toFixed(1), y: (y + 4).toFixed(1), class: 'touchid', 'text-anchor': 'middle' }, this.touchG, c.slot);
    }
  }
}
