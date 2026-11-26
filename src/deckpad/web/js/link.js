// WebSocket link to the daemon, with automatic reconnect and clock synchronisation.
//
// Clock sync is NTP-style: every second we send our performance.now() and the Deck
// answers with its wall clock. The sample with the smallest round trip gives the best
// offset estimate, good to about half that round trip.

export class DeckLink {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.handlers = new Map();
    this.status = 'connecting';
    this.samples = [];
    this.offset = null;    // deck ms - page ms
    this.rtt = null;
    this.bestRtt = null;
    this.pingId = 0;
    this.retry = 500;
  }

  on(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, []);
    this.handlers.get(type).push(fn);
    return this;
  }

  emit(type, data) {
    for (const fn of this.handlers.get(type) ?? []) fn(data);
  }

  connect() {
    const ws = new WebSocket(this.url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.#setStatus('connecting');
    ws.onopen = () => {
      this.retry = 500;
      this.samples = [];
      this.#setStatus('open');
      this.#ping();
      this.pingTimer = setInterval(() => this.#ping(), 1000);
    };
    ws.onmessage = (e) => {
      const arrival = performance.now();
      if (e.data instanceof ArrayBuffer) {
        const dv = new DataView(e.data);
        this.emit('frame', { kind: dv.getUint8(0), ts: dv.getFloat64(1, true), bytes: new Uint8Array(e.data, 9), arrival });
        return;
      }
      const msg = JSON.parse(e.data);
      if (msg.t === 'pong') this.#pong(msg, arrival);
      this.emit(msg.t, msg);
    };
    ws.onclose = () => {
      clearInterval(this.pingTimer);
      this.#setStatus('closed');
      setTimeout(() => this.connect(), this.retry);
      this.retry = Math.min(this.retry * 2, 5000);
    };
  }

  send(msg) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  /** Convert a Deck timestamp (ms since epoch) to this page's performance.now() clock. */
  toLocal(deckMs) {
    return this.offset === null ? null : deckMs - this.offset;
  }

  #ping() {
    this.send({ t: 'ping', id: ++this.pingId, c: performance.now() });
  }

  #pong(msg, now) {
    const rtt = now - msg.c;
    this.samples.push({ rtt, offset: msg.s - (msg.c + now) / 2 });
    if (this.samples.length > 30) this.samples.shift();
    const best = this.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    this.offset = best.offset;
    this.bestRtt = best.rtt;
    this.rtt = rtt;
    this.emit('clock', { rtt, bestRtt: best.rtt, offset: best.offset });
  }

  #setStatus(s) {
    this.status = s;
    this.emit('status', s);
  }
}
