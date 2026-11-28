// The trade agent: live searches on the Path of Exile trade site, run inside a hidden page of the site
// itself (screen.qml's tradeView), so they use your own sign-in from the browser view as the site does.
// No password or session cookie ever leaves the browser: the page opens the site's live feed
// (wss://www.pathofexile.com/api/trade/live/<league>/<search>) and fetches new listings
// (/api/trade/fetch/<ids>?query=<search>) the way the trade site's own live search does.
//
// screen.qml calls window.dpTrade.cmd({...}) and drains window.dpTrade.drain() for events:
//   {op: 'live', key, api, scope, search}         follow a search (its id, as in the site's URL)
//   {op: 'live', key, api, scope, query}          or run a query first (a trade query JSON) and follow that
// api: 'trade' (PoE 1) or 'trade2' (PoE 2); scope: the league as the site's URLs have it, encoded
// ("Covens", "poe2/Rise%20of%20the%20Abyssal").
//   {op: 'stop', key}
//   {op: 'stopAll'}
// events: {type: 'state', key, state, search, error?}, {type: 'hits', key, items: [...]}
//
// The same limits as poe-trade-mcp's live search (~/dev/poe-trade-mcp/src/live.ts): at most 5 feeds,
// newest listings fetched first, 10 per request, reconnects with backoff. Fetches are spaced out and a
// 429's Retry-After is honoured, and GGG's rate-limit headers slow it before a limit: they count against
// your account's trade limits. (The browser's own traffic can't go through deckhost's gate, poegate.go.)
(() => {
  if (window.dpTrade) return;
  const MAX_FEEDS = 5;
  const RECONNECT = [1000, 5000, 15000, 60000];
  const FETCH_GAP = 1500;
  const out = [];
  const feeds = new Map();
  const queue = []; // {key, hashes}
  let pumping = false;
  let waitUntil = 0;

  const emit = (e) => { out.push(e); if (out.length > 200) out.splice(0, out.length - 200); };
  // GGG's own count, from each answer: a window one request from full waits until it has emptied, so a
  // limit is never reached (its X-Rate-Limit-<Ip|Account> rules "max:period:restrict" and -State counts).
  function paceFrom(h) {
    let wait = 0;
    for (const fam of (h.get('X-Rate-Limit-Rules') || '').split(',').map((x) => x.trim()).filter(Boolean)) {
      const rules = (h.get(`X-Rate-Limit-${fam}`) || '').split(',');
      const state = (h.get(`X-Rate-Limit-${fam}-State`) || '').split(',');
      rules.forEach((r, i) => {
        const [max, period] = r.split(':').map(Number);
        const [count, , restricted] = (state[i] || '').split(':').map(Number);
        if (restricted > 0) wait = Math.max(wait, restricted);
        else if (max && count >= max - 1) wait = Math.max(wait, period);
      });
    }
    return wait * 1000;
  }
  const SAFE = /^[A-Za-z0-9 _'().-]{1,64}$/;
  const SCOPE = /^[A-Za-z0-9%._~'()-]{1,80}(\/[A-Za-z0-9%._~'()-]{1,80})?$/;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const base = (f) => `/api/${f.api === 'trade2' ? 'trade2' : 'trade'}`;

  function state(f, s, error) {
    f.state = s;
    emit({ type: 'state', key: f.key, state: s, search: f.search, error: error ?? null });
  }

  function connect(f) {
    if (f.stopped) return;
    const ws = new WebSocket(`wss://${location.host}${base(f)}/live/${f.scope}/${f.search}`);
    f.ws = ws;
    state(f, 'connecting');
    ws.onopen = () => { f.attempt = 0; state(f, 'open'); };
    ws.onmessage = (m) => {
      let d;
      try { d = JSON.parse(m.data); } catch { return; }
      if (d.auth !== undefined) emit({ type: 'info', key: f.key, auth: !!d.auth });
      if (d.auth === false) { state(f, 'error', 'Sign in to pathofexile.com in the Web tab: live search needs it'); f.stopped = true; ws.close(); return; }
      if (d.error) { state(f, 'error', String(d.error.message ?? d.error)); return; }
      const fresh = (Array.isArray(d.new) ? d.new : []).filter((h) => typeof h === 'string' && !f.seen.has(h));
      for (const h of fresh) f.seen.add(h);
      if (fresh.length) { emit({ type: 'info', key: f.key, seen: f.seen.size }); queue.push({ key: f.key, hashes: fresh.reverse() }); pump(); }
    };
    ws.onclose = (e) => {
      if (f.stopped) return;
      state(f, 'reconnecting', e.code !== 1000 && e.code !== 1001 ? `closed (${e.code}${e.reason ? `: ${e.reason}` : ''})` : null);
      setTimeout(() => connect(f), RECONNECT[Math.min(f.attempt++, RECONNECT.length - 1)]);
    };
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (queue.length) {
        const job = queue.shift();
        const f = feeds.get(job.key);
        if (!f || f.stopped) continue;
        for (let i = 0; i < job.hashes.length; i += 10) {
          const wait = Math.max(waitUntil - Date.now(), 0);
          if (wait) await sleep(wait);
          const r = await fetch(`${base(f)}/fetch/${job.hashes.slice(i, i + 10).join(',')}?query=${f.search}`, { credentials: 'include' });
          if (r.status === 429) {
            const after = Number(r.headers.get('Retry-After')) || 60;
            waitUntil = Date.now() + after * 1000;
            emit({ type: 'state', key: f.key, state: f.state, search: f.search, error: `trade limit: waiting ${after} s` });
            i -= 10;
            continue;
          }
          waitUntil = Date.now() + Math.max(FETCH_GAP, paceFrom(r.headers));
          if (!r.ok) { emit({ type: 'info', key: f.key, error: `fetching listings: ${r.status}` }); continue; }
          const d = await r.json().catch(() => null);
          const items = (d?.result ?? []).filter(Boolean).map(summary);
          if (items.length) emit({ type: 'hits', key: f.key, items });
        }
      }
    } catch (e) {
      for (const f of feeds.values()) emit({ type: 'info', key: f.key, error: `fetching listings: ${String(e?.message ?? e)}` });
    } finally {
      pumping = false;
    }
  }

  function summary(r) {
    const it = r.item ?? {};
    const l = r.listing ?? {};
    return {
      id: r.id,
      name: it.name || '',
      type: it.typeLine || it.baseType || '',
      ilvl: it.ilvl ?? null,
      icon: it.icon ?? null,
      rarity: it.rarity ?? (it.frameType === 3 ? 'Unique' : null),
      corrupted: !!it.corrupted,
      price: l.price ? { amount: l.price.amount, currency: l.price.currency, type: l.price.type } : null,
      seller: l.account?.lastCharacterName || l.account?.name || '',
      online: !!l.account?.online,
      indexed: l.indexed ?? null,
      mods: [...(it.enchantMods ?? []), ...(it.implicitMods ?? []), ...(it.fracturedMods ?? []), ...(it.explicitMods ?? []), ...(it.craftedMods ?? [])].slice(0, 10),
      hideout: l.hideout_token || null,   // "Travel to Hideout" (an instant buyout in the seller's hideout)
      expires: tokenExp(l.hideout_token), // when that token stops working (s), as the site reads it
    };
  }

  function tokenExp(t) {
    try { return JSON.parse(atob(String(t).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).exp || 0; } catch { return 0; }
  }

  // Travel to Hideout: what the site's own button sends (POST whisper with the listing's hideout token, and
  // its "continue" token when the seller is in demand), once per call. DeckPad calls it only on a tap or
  // a Deck button press: one press, one travel, never on its own (GGG's policy for tools).
  let travelUntil = 0;
  async function travel(c) {
    if (!SAFE.test(String(c.key)) || typeof c.token !== 'string' || c.token.length > 4096) return;
    const done = (e) => emit({ type: 'travel', key: c.key, id: c.id, ...e });
    if (Date.now() < travelUntil) { done({ error: `trade limit: wait ${Math.ceil((travelUntil - Date.now()) / 1000)} s` }); return; }
    try {
      const r = await fetch(`${base(c)}/whisper`, {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: c.token, ...(c.cont ? { continue: c.cont } : {}) }),
      });
      const after = Number(r.headers.get('Retry-After')) || 0;
      travelUntil = Date.now() + (r.status === 429 ? (after || 60) * 1000 : paceFrom(r.headers));
      const d = await r.json().catch(() => null);
      if (r.status === 429) { done({ error: `trade limit: wait ${after || 60} s` }); return; }
      if (d?.success) done({ ok: true });
      else if (d?.continue) done({ inDemand: d.continue });
      else done({ error: d?.error?.message || `the trade site said ${r.status}`, expired: d?.error?.code === 1 });
    } catch (e) {
      done({ error: String(e?.message ?? e) });
    }
  }

  async function live(c) {
    if (!SAFE.test(String(c.key)) || !SCOPE.test(String(c.scope))) throw new Error('bad search');
    if (feeds.has(c.key)) stop(c.key);
    if ([...feeds.values()].filter((f) => !f.stopped).length >= MAX_FEEDS) throw new Error(`at most ${MAX_FEEDS} live searches at once: pause one first`);
    let search = c.search;
    const f = { key: c.key, api: c.api, scope: c.scope, search: null, seen: new Set(), attempt: 0, stopped: false, state: 'starting' };
    if (!search && c.query) {
      const r = await fetch(`${base(f)}/search/${f.scope}`, {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c.query),
      });
      const d = await r.json().catch(() => null);
      if (r.status === 429) { waitUntil = Date.now() + (Number(r.headers.get('Retry-After')) || 60) * 1000; throw new Error(`trade limit: try again in ${r.headers.get('Retry-After') || 60} s`); }
      waitUntil = Math.max(waitUntil, Date.now() + paceFrom(r.headers));
      if (!r.ok || !d?.id) throw new Error(d?.error?.message ?? `the trade site said ${r.status}`);
      search = d.id;
    }
    if (!/^[A-Za-z0-9_-]{4,512}$/.test(String(search))) throw new Error('bad search id');
    f.search = search;
    feeds.set(c.key, f);
    connect(f);
  }

  function stop(key) {
    const f = feeds.get(key);
    if (!f) return;
    f.stopped = true;
    try { f.ws?.close(1000); } catch { /* closed */ }
    feeds.delete(key);
    emit({ type: 'state', key, state: 'stopped', search: f.search });
  }

  window.dpTrade = {
    cmd(c) {
      if (!c || typeof c !== 'object') return;
      if (c.op === 'live') live(c).catch((e) => emit({ type: 'state', key: c.key, state: 'error', error: String(e?.message ?? e) }));
      else if (c.op === 'stop') stop(c.key);
      else if (c.op === 'stopAll') for (const k of [...feeds.keys()]) stop(k);
      else if (c.op === 'travel') travel(c);
    },
    drain() {
      if (!out.length) return null;
      return JSON.stringify(out.splice(0));
    },
  };
  emit({ type: 'ready' });
})();
