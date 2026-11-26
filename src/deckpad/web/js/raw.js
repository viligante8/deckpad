// Raw report inspector: every byte, which ones change, and every button bit (known or not).

import { hex2 } from './protocol.js';

const GROUP = {
  header: 'meta', seq: 'meta', unknown: 'meta',
  buttons: 'buttons',
  trackpads: 'analog', triggers: 'analog', sticks: 'analog', pressure: 'analog',
  accel: 'motion', gyro: 'motion', quat: 'motion',
};
const SHORT = {
  DPAD_UP: '↑', DPAD_DOWN: '↓', DPAD_LEFT: '←', DPAD_RIGHT: '→',
  LPAD_CLICK: 'LP⏷', RPAD_CLICK: 'RP⏷', LPAD_TOUCH: 'LP·', RPAD_TOUCH: 'RP·',
  LSTICK_TOUCH: 'LS·', RSTICK_TOUCH: 'RS·', VIEW: 'VIEW', MENU: 'MENU', STEAM: 'STM',
};

export class RawInspector {
  constructor(root) {
    this.root = root;
    this.grid = root.querySelector('.hexgrid');
    this.bitsEl = root.querySelector('.bitgrid');
    this.statsEl = root.querySelector('.rawstats');
    this.discoveredEl = root.querySelector('.discovered');
    this.paused = false;
    this.layout = null;
    this.latest = null;
    this.shown = new Int16Array(64).fill(-1);
    this.heat = new Float32Array(64);
    this.prev = null;
    this.discovered = new Map(); // bit index -> first time seen
    this.seq = null;
    this.gaps = 0;
    this.others = 0;
  }

  setLayout(layout) {
    this.layout = layout;
    this.grid.replaceChildren();
    this.cells = [];
    for (let i = 0; i < layout.length; i++) {
      const region = layout.regionOf(i);
      const c = document.createElement('div');
      c.className = `cell g-${GROUP[region] ?? 'meta'}`;
      c.title = `byte ${i} · ${region}${layout.fieldAt.has(i) ? ` · ${layout.fieldAt.get(i)}` : ''}`;
      c.innerHTML = `<span class="off">${i}</span><span class="val">··</span>`;
      this.grid.appendChild(c);
      this.cells.push({ el: c, val: c.lastChild });
    }
    this.bitsEl.replaceChildren();
    this.bitCells = [];
    for (let byte = 8; byte < 16; byte++) {
      const row = document.createElement('div');
      row.className = 'bitrow';
      row.innerHTML = `<span class="byte">${byte}</span>`;
      for (let bit = 0; bit < 8; bit++) {
        const idx = byte * 8 + bit;
        const name = layout.bitName.get(idx);
        const b = document.createElement('span');
        b.className = name ? 'bit known' : 'bit unknown';
        b.textContent = name ? (SHORT[name] ?? name) : '?';
        b.title = `byte ${byte} bit ${bit}${name ? ` · ${name}` : ' · unknown'}`;
        row.appendChild(b);
        this.bitCells[idx] = b;
      }
      this.bitsEl.appendChild(row);
    }
  }

  push(bytes) {
    if (this.seq !== null) {
      const seq = bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24);
      const d = (seq - this.seq) >>> 0;
      if (d > 1 && d < 1e6) this.gaps += d - 1;
    }
    this.seq = (bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24)) >>> 0;
    if (this.paused) return;
    if (this.prev) {
      for (let i = 0; i < bytes.length; i++) if (bytes[i] !== this.prev[i]) this.heat[i] = 1;
    }
    for (let byte = 8; byte < 16; byte++) {
      if (!bytes[byte]) continue;
      for (let bit = 0; bit < 8; bit++) {
        const idx = byte * 8 + bit;
        if ((bytes[byte] >> bit) & 1 && !this.layout.bitName.has(idx) && !this.discovered.has(idx)) {
          this.discovered.set(idx, new Date());
          this.#renderDiscovered();
        }
      }
    }
    this.prev = bytes;
    this.latest = bytes;
  }

  other() {
    this.others++;
  }

  #renderDiscovered() {
    this.discoveredEl.replaceChildren();
    if (!this.discovered.size) {
      this.discoveredEl.textContent = 'No unknown bits have turned on yet.';
      return;
    }
    for (const [idx, when] of this.discovered) {
      const chip = document.createElement('span');
      chip.className = 'chip warn';
      chip.textContent = `byte ${idx >> 3} bit ${idx & 7}`;
      chip.title = `first seen ${when.toLocaleTimeString()}`;
      this.discoveredEl.appendChild(chip);
    }
  }

  render(hz) {
    if (!this.latest || !this.cells) return;
    const bytes = this.latest;
    for (let i = 0; i < this.cells.length; i++) {
      const c = this.cells[i];
      if (this.shown[i] !== bytes[i]) {
        c.val.textContent = hex2(bytes[i]);
        this.shown[i] = bytes[i];
      }
      const h = this.heat[i];
      if (h > 0.01) {
        c.el.style.setProperty('--heat', h.toFixed(2));
        this.heat[i] = this.paused ? h : h * 0.88;
      } else if (h !== 0) {
        c.el.style.setProperty('--heat', '0');
        this.heat[i] = 0;
      }
    }
    for (let byte = 8; byte < 16; byte++) {
      for (let bit = 0; bit < 8; bit++) {
        const idx = byte * 8 + bit;
        const cell = this.bitCells[idx];
        cell.classList.toggle('on', ((bytes[byte] >> bit) & 1) === 1);
        if (this.discovered.has(idx)) cell.classList.add('seen');
      }
    }
    this.statsEl.textContent = `seq ${this.seq} · ${hz.toFixed(0)} Hz · ${this.gaps} dropped · ${this.others} other reports`;
  }
}
