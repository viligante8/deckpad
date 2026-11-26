// Pairs a button change seen on the Deck with the same change seen over USB, to time the trip.

export class EdgeMatcher {
  constructor({ windowMs = 300, keepMs = 1500 } = {}) {
    this.windowMs = windowMs;
    this.keepMs = keepMs;
    this.ref = []; // from the Deck, time already converted to the page clock
    this.obs = []; // observed on the Mac
  }

  addRef(name, down, t) {
    this.ref.push({ name, down, t, seen: performance.now() });
    return this.#match();
  }

  addObs(name, down, t) {
    this.obs.push({ name, down, t, seen: performance.now() });
    return this.#match();
  }

  clear() {
    this.ref = [];
    this.obs = [];
  }

  #match() {
    const out = [];
    for (let i = 0; i < this.obs.length; i++) {
      const o = this.obs[i];
      const j = this.ref.findIndex((r) => r.name === o.name && r.down === o.down && Math.abs(o.t - r.t) < this.windowMs);
      if (j < 0) continue;
      out.push({ name: o.name, down: o.down, ms: o.t - this.ref[j].t });
      this.ref.splice(j, 1);
      this.obs.splice(i, 1);
      i--;
    }
    const cutoff = performance.now() - this.keepMs;
    this.ref = this.ref.filter((r) => r.seen > cutoff);
    this.obs = this.obs.filter((o) => o.seen > cutoff);
    return out;
  }
}
