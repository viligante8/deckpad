// DeckPad pack SDK: what a pack's page uses to talk to the game and the outside world.
//
//   import { deck } from '/sdk/deckpad.js';
//
//   deck.on('game', (g) => ...)        // {running, variant, foreground, host}: the game started, stopped, came to front
//   deck.on('lines', (lines, {reset}) => ...)  // new log lines; reset: these are the whole recent history, start over
//   deck.on('clipboard', (text) => ...)        // text copied in the game that matches the pack's clipboard filter
//   deck.on('button', (action, {button}) => ...)  // a Deck button the pack takes in pack.json "buttons" was pressed
//   await deck.press('ctrl+c')         // press keys on the gaming PC (pack.json "press"), while the game is in front
//   await deck.paste(text, ['ctrl+f', 'ctrl+v', 'enter'])  // text onto the PC's clipboard, press these, clipboard back ("paste": true)
//   await deck.fetch(url, init)        // like fetch(), for the hosts the pack declares in pack.json "network"
//   await deck.store.get(key)          // small JSON storage on the Mac, kept across sessions (null if unset)
//   await deck.store.set(key, value)
//   await deck.keys('{ctrl+d}')        // type on the host through DeckPad's USB keyboard (see the README)
//   deck.on('wealth', (w) => …)          // the wealth service: {busy, progress, error, updated}
//   deck.onTap(element, fn)            // a touch on the Deck's screen (not a trackpad acting as a mouse)
//
// A page also works in a desktop browser at http://127.0.0.1:8766/packs/<id>/ while you build it.

const packId = location.pathname.split('/')[2];
const api = `/api/packs/${packId}`;

class Deck {
  constructor() {
    this.pack = null;       // the pack's manifest
    this.game = { running: false };
    this.connected = false;
    this._handlers = {};
    this._connect();
    // Presses of the Deck buttons the pack takes come from DeckPad's screen, the page around this one.
    window.addEventListener('message', (e) => {
      if (e.source !== window.parent || e.data?.deckpad !== 'button') return;
      this._emit('button', String(e.data.action), { button: String(e.data.button) });
    });
  }

  on(event, fn) {
    (this._handlers[event] ??= []).push(fn);
    if (event === 'game' && this.pack) fn(this.game);
    return this;
  }

  _emit(event, ...args) {
    for (const fn of this._handlers[event] ?? []) {
      try { fn(...args); } catch (e) { console.error(`deckpad: ${event} handler`, e); }
    }
  }

  _connect() {
    const es = new EventSource(`${api}/events`);
    es.addEventListener('open', () => { this.connected = true; this._emit('connection', true); });
    es.addEventListener('error', () => { this.connected = false; this._emit('connection', false); });
    es.addEventListener('hello', (e) => {
      const m = JSON.parse(e.data);
      this.pack = m.pack;
      this.game = m.game;
      this._emit('hello', m);
      this._emit('game', this.game);
      if (m.clipboard) this._emit('clipboard', m.clipboard.text, { at: new Date(m.clipboard.at), replay: true });
    });
    es.addEventListener('game', (e) => { this.game = JSON.parse(e.data); this._emit('game', this.game); });
    es.addEventListener('log', (e) => {
      const m = JSON.parse(e.data);
      this._emit('lines', m.lines, { reset: m.backlog, file: m.file });
    });
    es.addEventListener('clipboard', (e) => {
      const m = JSON.parse(e.data);
      this._emit('clipboard', m.text, { at: new Date(m.at), replay: false });
    });
    // Hub services' news: wealth (a stash snapshot started, progressed, finished or failed).
    es.addEventListener('wealth', (e) => this._emit('wealth', JSON.parse(e.data)));
  }

  async fetch(url, init = {}) {
    const body = init.body === undefined || init.body === null ? null
      : typeof init.body === 'string' ? init.body : JSON.stringify(init.body);
    return fetch(`${api}/fetch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body }),
    });
  }

  async keys(macro) {
    const r = await fetch(`${api}/keys`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys: macro }),
    });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? r.statusText);
  }

  // Throws with the reason when it wasn't pressed (the game isn't in front, not declared…).
  async press(chord) {
    const r = await fetch(`${api}/press`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys: chord }),
    });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? r.statusText);
  }

  async paste(text, chords) {
    const r = await fetch(`${api}/paste`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, chords }),
    });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? r.statusText);
  }

  store = {
    get: async (key) => {
      const r = await fetch(`${api}/store/${key}`);
      return r.ok ? r.json() : null;
    },
    set: async (key, value) => {
      const r = await fetch(`${api}/store/${key}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
      });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? r.statusText);
    },
  };

  // The Deck's web view turns touches into mouse clicks, and Steam Input can make a trackpad a
  // mouse too. Inside the Deck's screen, the parent page knows which is which; for now a pack
  // gets every click (the trackpads are usually busy playing).
  onTap(el, fn) {
    el.addEventListener('click', fn);
  }
}

export const deck = new Deck();
