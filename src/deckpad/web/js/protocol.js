// Decoding what the daemon sends, using the layout tables it sends in its hello message.

export const FRAME_CONTROLLER = 1;

const READ = {
  b: (dv, o) => dv.getInt8(o),
  B: (dv, o) => dv.getUint8(o),
  h: (dv, o) => dv.getInt16(o, true),
  H: (dv, o) => dv.getUint16(o, true),
  i: (dv, o) => dv.getInt32(o, true),
  I: (dv, o) => dv.getUint32(o, true),
};

/** Raw Steam Deck controller report (64 bytes). Same table as deckpad/report.py. */
export class DeckLayout {
  constructor(layout) {
    this.length = layout.length;
    this.buttons = layout.buttons.map(([name, byte, bit]) => ({ name, byte, bit }));
    this.fields = layout.fields.map(([name, offset, code]) => ({ name, offset, code }));
    this.regions = layout.regions.map(([name, offset, length]) => ({ name, offset, length }));
    this.bitName = new Map(this.buttons.map((b) => [b.byte * 8 + b.bit, b.name]));
    this.fieldAt = new Map();
    for (const f of this.fields) {
      const size = { b: 1, B: 1, h: 2, H: 2, i: 4, I: 4 }[f.code];
      for (let k = 0; k < size; k++) this.fieldAt.set(f.offset + k, size === 1 ? f.name : `${f.name} byte ${k}`);
    }
  }

  regionOf(offset) {
    return this.regions.find((r) => offset >= r.offset && offset < r.offset + r.length)?.name ?? 'unknown';
  }

  parse(bytes) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const v = {};
    for (const f of this.fields) v[f.name] = READ[f.code](dv, f.offset);
    const pressed = new Set();
    for (const b of this.buttons) if ((bytes[b.byte] >> b.bit) & 1) pressed.add(b.name);
    return { type: bytes[2], v, pressed };
  }
}

/** The DeckPad USB report (16 bytes). Same layout as deckpad/gamepad.py. */
export class PadLayout {
  constructor(pad) {
    this.name = pad.name;
    this.vendorId = pad.vendor_id;
    this.productId = pad.product_id;
    this.buttons = pad.buttons;
    this.axes = pad.axes;
    this.length = pad.report_length;
  }

  decode(dv) {
    const mask = dv.getUint32(0, true);
    const pressed = new Set(this.buttons.filter((_, i) => (mask >>> i) & 1));
    const axes = {};
    this.axes.forEach((a, i) => { axes[a] = dv.getInt16(4 + 2 * i, true); });
    return { pressed, axes };
  }

  matches(gamepadId) {
    const hex = (n) => n.toString(16).padStart(4, '0');
    const id = gamepadId.toLowerCase();
    return id.includes(this.name.toLowerCase()) ||
      (id.includes(hex(this.vendorId)) && id.includes(hex(this.productId)));
  }
}

export const hex2 = (n) => n.toString(16).padStart(2, '0');
export const toHex = (bytes) => Array.from(bytes, hex2).join('');
