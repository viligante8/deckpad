// The Mac side: what arrives over the USB cable, through the Gamepad API and WebHID.

import { hex2 } from './protocol.js';

const AXIS_NAMES_GENERIC = (i) => `axis ${i}`;
const gamepads = () => (navigator.getGamepads ? [...navigator.getGamepads()] : []);

function h(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export class UsbPanel {
  /**
   * onEdge(source, name, down, time) is called for every button change seen on DeckPad,
   * with source 'gamepad' or 'webhid' and time on the performance.now() clock.
   */
  constructor(root, { onEdge }) {
    this.root = root;
    this.onEdge = onEdge;
    this.pad = null;
    this.cards = new Map();
    this.prev = new Map();
    this.listEl = root.querySelector('#gp-list');
    this.hidEl = root.querySelector('#hid-view');
    this.hidBtn = root.querySelector('#hid-connect');
    this.hidDevice = null;
    this.hidLatest = null;
    this.hidCount = 0;
    this.hidHz = 0;
    this.hidPrev = null;

    window.addEventListener('gamepadconnected', () => this.#rebuild());
    window.addEventListener('gamepaddisconnected', () => this.#rebuild());
    setInterval(() => this.poll(), 4);
    setInterval(() => { this.hidHz = this.hidCount; this.hidCount = 0; }, 1000);
    this.#initHid();
  }

  setPad(pad) {
    this.pad = pad;
    this.#rebuild();
  }

  #isDeckPad(gp) {
    return !!this.pad && this.pad.matches(gp.id);
  }

  #rebuild() {
    this.cards.clear();
    this.listEl.replaceChildren();
    const pads = gamepads().filter(Boolean);
    if (!pads.length) {
      this.listEl.append(h('p', 'empty', 'No gamepads yet. Chrome only lists a gamepad after it sends input, so move a stick on the Deck.'));
      return;
    }
    for (const gp of pads) {
      const deck = this.#isDeckPad(gp);
      const card = h('div', `gp${deck ? ' deckpad' : ''}`);
      const head = h('div', 'gp-head');
      head.append(h('b', '', gp.id), h('span', 'gp-meta', ''));
      const btns = h('div', 'gp-buttons');
      const chips = gp.buttons.map((_, i) => {
        const c = h('span', 'chip', deck ? (this.pad.buttons[i] ?? `#${i}`) : `${i}`);
        c.title = `button ${i}`;
        btns.append(c);
        return c;
      });
      const axes = h('div', 'gp-axes');
      const bars = gp.axes.map((_, i) => {
        const row = h('div', 'axis');
        const label = h('span', 'axis-name', deck ? (this.pad.axes[i] ?? `axis ${i}`) : AXIS_NAMES_GENERIC(i));
        const track = h('span', 'axis-track');
        const fill = h('i');
        track.append(fill);
        const val = h('span', 'axis-val', '0');
        row.append(label, track, val);
        axes.append(row);
        return { fill, val };
      });
      card.append(head, btns, axes);
      this.listEl.append(card);
      this.cards.set(gp.index, { card, meta: head.lastChild, chips, bars, deck, stamps: [], lastTs: 0 });
    }
  }

  poll() {
    for (const gp of gamepads()) {
      if (!gp) continue;
      const card = this.cards.get(gp.index);
      if (!card) { this.#rebuild(); return; }
      if (gp.timestamp === card.lastTs) continue;
      card.lastTs = gp.timestamp;
      card.stamps.push(gp.timestamp);
      if (card.stamps.length > 300) card.stamps.shift();
      const pressed = gp.buttons.map((b) => b.pressed);
      const before = this.prev.get(gp.index);
      if (before && card.deck) {
        pressed.forEach((p, i) => {
          if (p !== before[i] && this.pad.buttons[i]) this.onEdge('gamepad', this.pad.buttons[i], p, gp.timestamp);
        });
      }
      this.prev.set(gp.index, pressed);
    }
  }

  render() {
    for (const gp of gamepads()) {
      if (!gp) continue;
      const card = this.cards.get(gp.index);
      if (!card) continue;
      gp.buttons.forEach((b, i) => {
        const c = card.chips[i];
        if (!c) return;
        c.classList.toggle('on', b.pressed);
        c.style.setProperty('--v', b.value.toFixed(2));
      });
      gp.axes.forEach((a, i) => {
        const bar = card.bars[i];
        if (!bar) return;
        const left = Math.min(50, 50 + a * 50);
        bar.fill.style.left = `${left}%`;
        bar.fill.style.width = `${Math.abs(a) * 50}%`;
        bar.val.textContent = a.toFixed(3);
      });
      const s = card.stamps;
      const recent = s.filter((t) => t > performance.now() - 1000).length;
      card.meta.textContent = `index ${gp.index} · mapping "${gp.mapping || 'none'}" · ${recent} updates/s`;
    }
    this.#renderHid();
  }

  // ---- WebHID ----------------------------------------------------------------------------

  async #initHid() {
    if (!('hid' in navigator)) {
      this.hidBtn.disabled = true;
      this.hidEl.replaceChildren(h('p', 'empty', 'WebHID needs Chrome or Edge on a secure page (localhost counts).'));
      return;
    }
    this.hidBtn.addEventListener('click', async () => {
      if (!this.pad) return;
      try {
        const [dev] = await navigator.hid.requestDevice({
          filters: [{ vendorId: this.pad.vendorId, productId: this.pad.productId }],
        });
        if (dev) await this.#openHid(dev);
      } catch (err) {
        this.hidEl.replaceChildren(h('p', 'empty', `WebHID: ${err.message}`));
      }
    });
    navigator.hid.addEventListener('disconnect', (e) => {
      if (e.device === this.hidDevice) {
        this.hidDevice = null;
        this.hidLatest = null;
        this.hidBtn.textContent = 'Connect DeckPad';
      }
    });
    navigator.hid.addEventListener('connect', (e) => this.#maybeAutoOpen([e.device]));
    this.#maybeAutoOpen(await navigator.hid.getDevices());
    this.hidEl.replaceChildren(h('p', 'empty', 'Not connected. WebHID reads the raw 16-byte reports straight off the cable.'));
  }

  #maybeAutoOpen(devices) {
    if (this.hidDevice || !this.pad) return;
    const dev = devices.find((d) => d.vendorId === this.pad.vendorId && d.productId === this.pad.productId);
    if (dev) this.#openHid(dev);
  }

  async #openHid(dev) {
    if (!dev.opened) await dev.open();
    this.hidDevice = dev;
    this.hidBtn.textContent = 'Connected';
    dev.addEventListener('inputreport', (e) => {
      this.hidCount++;
      const bytes = new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength);
      const decoded = this.pad.decode(e.data);
      if (this.hidPrev) {
        for (const n of decoded.pressed) if (!this.hidPrev.has(n)) this.onEdge('webhid', n, true, e.timeStamp);
        for (const n of this.hidPrev) if (!decoded.pressed.has(n)) this.onEdge('webhid', n, false, e.timeStamp);
      }
      this.hidPrev = decoded.pressed;
      this.hidLatest = { bytes: bytes.slice(), decoded, reportId: e.reportId };
    });
  }

  #renderHid() {
    if (!this.hidDevice) return;
    const l = this.hidLatest;
    if (!this.hidView) {
      this.hidView = {
        head: h('div', 'hid-head'),
        bytes: h('code', 'hid-bytes'),
        pressed: h('div', 'hid-pressed'),
        axes: h('div', 'hid-axes'),
      };
    }
    const v = this.hidView;
    if (!v.head.isConnected) this.hidEl.replaceChildren(v.head, v.bytes, v.pressed, v.axes);
    v.head.textContent = `${this.hidDevice.productName || 'DeckPad'} · ${this.hidHz} reports/s`;
    if (!l) {
      v.bytes.textContent = 'waiting for a report…';
      return;
    }
    v.bytes.textContent = Array.from(l.bytes, hex2).join(' ');
    v.pressed.textContent = l.decoded.pressed.size ? [...l.decoded.pressed].join(' · ') : 'no buttons';
    v.axes.textContent = Object.entries(l.decoded.axes).map(([k, a]) => `${k} ${a}`).join('   ');
  }
}
