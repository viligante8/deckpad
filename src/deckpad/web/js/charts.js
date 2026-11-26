// Small canvas charts: a rolling multi-series scope and a latency histogram.

function css(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function fitCanvas(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const r = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(r.width * dpr));
  const h = Math.max(1, Math.round(r.height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  return dpr;
}

function niceCeil(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

/** Rolling time-series chart, symmetric around zero, newest data at the right edge. */
export class Scope {
  constructor(canvas, { series, windowMs = 5000, minRange = 1, capacity = 2048, unit = '' }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.series = series; // [{ label, color }]
    this.windowMs = windowMs;
    this.minRange = minRange;
    this.unit = unit;
    this.cap = capacity;
    this.t = new Float64Array(capacity);
    this.v = series.map(() => new Float32Array(capacity));
    this.head = 0;
    this.n = 0;
    this.range = minRange;
  }

  push(t, values) {
    this.t[this.head] = t;
    for (let i = 0; i < values.length; i++) this.v[i][this.head] = values[i];
    this.head = (this.head + 1) % this.cap;
    this.n = Math.min(this.n + 1, this.cap);
  }

  clear() {
    this.n = 0;
  }

  draw(now) {
    const dpr = fitCanvas(this.canvas);
    const { ctx } = this;
    const W = this.canvas.width;
    const H = this.canvas.height;
    ctx.clearRect(0, 0, W, H);
    const t0 = now - this.windowMs;

    let peak = 0;
    for (let k = 0; k < this.n; k++) {
      const idx = (this.head - this.n + k + this.cap) % this.cap;
      if (this.t[idx] < t0) continue;
      for (const arr of this.v) peak = Math.max(peak, Math.abs(arr[idx]));
    }
    const target = niceCeil(Math.max(this.minRange, peak * 1.1));
    this.range = target > this.range ? target : this.range * 0.98 + target * 0.02;
    const half = H / 2 - 4 * dpr;

    ctx.strokeStyle = css('--grid');
    ctx.lineWidth = dpr;
    ctx.beginPath();
    ctx.moveTo(0, H / 2);
    ctx.lineTo(W, H / 2);
    ctx.stroke();
    ctx.setLineDash([2 * dpr, 4 * dpr]);
    ctx.beginPath();
    ctx.moveTo(0, H / 2 - half);
    ctx.lineTo(W, H / 2 - half);
    ctx.moveTo(0, H / 2 + half);
    ctx.lineTo(W, H / 2 + half);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.lineWidth = 2 * dpr;
    ctx.lineJoin = 'round';
    this.series.forEach((s, i) => {
      const arr = this.v[i];
      ctx.strokeStyle = s.color;
      ctx.beginPath();
      let started = false;
      for (let k = 0; k < this.n; k++) {
        const idx = (this.head - this.n + k + this.cap) % this.cap;
        const t = this.t[idx];
        if (t < t0) continue;
        const x = ((t - t0) / this.windowMs) * W;
        const y = H / 2 - (arr[idx] / this.range) * half;
        if (started) ctx.lineTo(x, y);
        else { ctx.moveTo(x, y); started = true; }
      }
      ctx.stroke();
    });

    ctx.fillStyle = css('--text-3');
    ctx.font = `${10 * dpr}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.fillText(`±${+this.range.toPrecision(3)} ${this.unit}`, 4 * dpr, 12 * dpr);
  }
}

/** Latency histogram with fixed bins. Hovering a bar shows its range and count. */
export class Histogram {
  constructor(canvas, { maxMs = 40, bins = 40, color }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.maxMs = maxMs;
    this.bins = bins;
    this.color = color;
    this.counts = new Array(bins).fill(0);
    this.over = 0;
    this.under = 0;
    canvas.addEventListener('mousemove', (e) => this.#hover(e));
    canvas.addEventListener('mouseleave', () => { canvas.title = ''; });
  }

  set(values) {
    this.counts.fill(0);
    this.over = 0;
    this.under = 0;
    for (const v of values) {
      if (v < 0) this.under++;
      else if (v >= this.maxMs) this.over++;
      else this.counts[Math.floor((v / this.maxMs) * this.bins)]++;
    }
  }

  #hover(e) {
    const r = this.canvas.getBoundingClientRect();
    const i = Math.floor(((e.clientX - r.left) / r.width) * this.bins);
    if (i < 0 || i >= this.bins) return;
    const w = this.maxMs / this.bins;
    this.canvas.title = `${(i * w).toFixed(1)}–${((i + 1) * w).toFixed(1)} ms: ${this.counts[i]}` +
      (this.over ? `\n≥ ${this.maxMs} ms: ${this.over}` : '') + (this.under ? `\n< 0 ms (clock error): ${this.under}` : '');
  }

  draw() {
    const dpr = fitCanvas(this.canvas);
    const { ctx } = this;
    const W = this.canvas.width;
    const H = this.canvas.height;
    const axis = 14 * dpr;
    ctx.clearRect(0, 0, W, H);
    const peak = Math.max(1, ...this.counts);
    const bw = W / this.bins;
    const gap = Math.min(2 * dpr, bw * 0.3);
    ctx.fillStyle = this.color;
    for (let i = 0; i < this.bins; i++) {
      if (!this.counts[i]) continue;
      const h = Math.max(2 * dpr, (this.counts[i] / peak) * (H - axis - 2 * dpr));
      const x = i * bw + gap / 2;
      const y = H - axis - h;
      const w = bw - gap;
      const rad = Math.min(2 * dpr, w / 2);
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, [rad, rad, 0, 0]);
      ctx.fill();
    }
    ctx.strokeStyle = css('--grid');
    ctx.lineWidth = dpr;
    ctx.beginPath();
    ctx.moveTo(0, H - axis + 0.5);
    ctx.lineTo(W, H - axis + 0.5);
    ctx.stroke();
    ctx.fillStyle = css('--text-3');
    ctx.font = `${10 * dpr}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    for (const ms of [0, this.maxMs / 2, this.maxMs]) {
      const x = (ms / this.maxMs) * W;
      ctx.textAlign = ms === 0 ? 'left' : ms === this.maxMs ? 'right' : 'center';
      ctx.fillText(`${ms}${ms === this.maxMs ? ' ms' : ''}`, x, H - 2 * dpr);
    }
    ctx.textAlign = 'left';
  }
}

/** Keeps the last `size` samples and answers percentiles. */
export class Samples {
  constructor(size = 500) {
    this.size = size;
    this.values = [];
  }

  add(v) {
    this.values.push(v);
    if (this.values.length > this.size) this.values.shift();
  }

  clear() {
    this.values = [];
  }

  get count() {
    return this.values.length;
  }

  percentile(p) {
    if (!this.values.length) return null;
    const s = [...this.values].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
  }
}
