// The Live tab: live searches on the trade site, followed on the Deck. Any search Awakened PoE Trade ran
// (a copied item, or a guide's item from Character → Gear) can be made live with "⚡ Live" in the Item
// tab. The searches run in DeckPad's screen app (tradeagent.js in a hidden page of the trade site), so
// they use your sign-in from the Web tab, as the site's own live search does; new listings come here with
// a toast and a buzz of the Deck. Tap one to open its search on the trade site in the Web tab and buy.
//
// Travel to Hideout (instant buyout listings): the Travel button on a hit, or the Deck's travel button
// (pack.json "buttons", L4) for the newest hit. Each press sends the site's own request once; nothing
// travels by itself (GGG's policy: one action per press). A seller in demand turns the same button into
// "Teleport anyway?" in the same place, and the next press confirms.
//
// Searches are kept in the hub's store (live-<game>); at most 5 run at once (as on the trade site).

import { deck } from '/sdk/deckpad.js';
import * as prefs from './prefs.js';

const $ = (s, root = document) => root.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const MAX_ON = 5;
const KEEP = 60; // hits kept per search
const TRAVEL_SLACK = 5; // s: a hideout token this close to expiring counts as expired

let root = null;
let game = 'poe1';
let searches = [];      // {key, label, api, scope, search, query, on, created}
const status = {};      // key → {state, error, hits: [], unseen}
let sel = null;         // the search whose hits show (null: all)
let note = () => {};
let goto = () => {};
let visible = false;
let started = false;

export async function init(el, { variant, toast, show } = {}) {
  root = el;
  game = variant === 'poe2' ? 'poe2' : 'poe1';
  note = toast ?? note;
  goto = show ?? goto;
  root.addEventListener('click', onClick);
  window.addEventListener('message', onMessage);
  searches = (await deck.store.get(`live-${game}`).catch(() => null)) ?? [];
  render();
  for (const s of searches) if (s.on) start(s);
}

export function shown(on) {
  visible = on;
  if (on) {
    for (const st of Object.values(status)) st.unseen = 0;
    badge();
    render();
  }
}

const save = () => deck.store.set(`live-${game}`, searches.map(({ key, label, api, scope, search, query, on, created }) => ({ key, label, api, scope, search, query, on, created })))
  .catch((e) => console.error('saving live searches', e));

const send = (cmd) => window.parent.postMessage({ deckpad: 'trade', cmd }, '*');

function start(s) {
  status[s.key] ??= { state: 'starting', error: null, hits: [], unseen: 0 };
  status[s.key].state = 'starting';
  status[s.key].error = null;
  started = true;
  send({ op: 'live', key: s.key, api: s.api, scope: s.scope, search: s.search, query: s.search ? undefined : s.query });
}

// A search APT ran ({api, scope, id, query}), made live.
export async function add(search, label) {
  const same = searches.find((s) => s.search === search.id);
  if (same) {
    if (!same.on) { same.on = true; start(same); save(); }
    note(`Already live: ${same.label}`);
    return;
  }
  const on = searches.filter((s) => s.on).length < MAX_ON;
  const s = { key: `l${Date.now().toString(36)}`, label: label || 'Trade search', api: search.api, scope: search.scope, search: search.id, query: search.query, on, created: Date.now() };
  searches.unshift(s);
  await save();
  if (on) start(s);
  note(on ? `Live: ${s.label}` : `Saved ${s.label}: ${MAX_ON} searches are live already, pause one to start it`);
  render();
}

function onMessage(e) {
  if (e.source !== window.parent || e.data?.deckpad !== 'trade' || !Array.isArray(e.data.events)) return;
  for (const ev of e.data.events) {
    if (ev.type === 'ready') {
      // The agent's page (re)loaded: it has no searches.
      if (started) for (const s of searches) if (s.on) start(s);
      continue;
    }
    const s = searches.find((x) => x.key === ev.key);
    if (!s) continue;
    const st = (status[s.key] ??= { state: 'starting', error: null, hits: [], unseen: 0 });
    if (ev.type === 'info') {
      // What the feed says: signed in or not, listings seen, a failed fetch.
      if (ev.auth !== undefined) st.auth = ev.auth;
      if (ev.seen !== undefined) st.seen = ev.seen;
      if (ev.error) st.error = ev.error;
    } else if (ev.type === 'state') {
      st.state = ev.state;
      st.error = ev.error ?? (ev.state === 'open' ? null : st.error);
      if (ev.search && ev.search !== s.search) { s.search = ev.search; save(); }
    } else if (ev.type === 'travel') {
      const h = st.hits.find((x) => x.id === ev.id);
      if (!h) continue;
      // A buzz says how it went without looking: one for sent, two for "in demand, press again".
      if (ev.ok) { h.travel = 'sent'; h.cont = null; note(`Teleporting to ${h.seller || 'the seller'}'s hideout…`); buzz(1); }
      else if (ev.inDemand) { h.travel = 'demand'; h.cont = ev.inDemand; note('In demand: press again to teleport anyway'); buzz(2); }
      else { h.travel = ev.expired ? 'expired' : null; h.cont = null; note(ev.expired ? 'That listing has expired: refresh the search' : `Travel: ${ev.error}`); }
    } else if (ev.type === 'hits') {
      const fresh = ev.items.filter((it) => !st.hits.some((h) => h.id === it.id)).map((it) => ({ ...it, at: Date.now() }));
      if (!fresh.length) continue;
      st.hits = [...fresh, ...st.hits].slice(0, KEEP);
      if (!visible) st.unseen += fresh.length;
      const it = fresh[0];
      note(`⚡ ${s.label}: ${it.name || it.type} for ${price(it)}`);
      if (prefs.get('liveRumble')) window.parent.postMessage({ deckpad: 'rumble', left: prefs.get('liveStrength'), right: prefs.get('liveStrength'), ms: 180 }, '*');
      badge();
    }
  }
  render();
}

function buzz(times) {
  if (!prefs.get('liveRumble')) return;
  const v = prefs.get('liveStrength');
  for (let i = 0; i < times; i++) setTimeout(() => window.parent.postMessage({ deckpad: 'rumble', left: v, right: v, ms: 120 }, '*'), i * 260);
}

function badge() {
  const n = Object.values(status).reduce((a, st) => a + st.unseen, 0);
  const b = document.querySelector('.rail button[data-tab=live]');
  if (b) b.dataset.badge = n ? String(Math.min(n, 99)) : '';
}

const price = (it) => (it.price ? `${it.price.amount} ${it.price.currency}` : 'no price');

function ago(t) {
  if (!t) return '';
  const s = Math.round((Date.now() - new Date(t).getTime()) / 1000);
  return s < 60 ? `${Math.max(s, 0)} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`;
}

const siteUrl = (s) => `https://www.pathofexile.com/${s.api === 'trade2' ? 'trade2' : 'trade'}/search/${s.scope}/${s.search}`;

const STATE = { open: 'live', connecting: 'connecting', reconnecting: 'reconnecting', starting: 'starting', error: 'stopped', stopped: 'paused' };

function render() {
  if (!root) return;
  if (!searches.length) {
    root.innerHTML = `<div class="item-empty"><b>No live searches yet</b>
      <span>Run a search in the Item tab (price check a copied item, or Character → Gear → Search on trade for your guide's gear), then tap <span class="key">⚡ Live</span>. New listings show here, with a buzz of the Deck.</span>
      <span class="muted">Live search uses your sign-in to pathofexile.com in the Web tab.</span></div>`;
    return;
  }
  sel = searches.some((s) => s.key === sel) ? sel : null;
  const hits = (sel ? [searches.find((s) => s.key === sel)] : searches)
    .flatMap((s) => (status[s.key]?.hits ?? []).map((h) => ({ ...h, s })))
    .sort((a, b) => b.at - a.at).slice(0, 9);
  root.innerHTML = `<div class="lv2">
    <aside class="lv2-list">${searches.map((s) => {
      const st = status[s.key] ?? {};
      const state = s.on ? STATE[st.state] ?? 'starting' : 'paused';
      return `<div class="lv2-s" data-key="${esc(s.key)}" aria-pressed="${sel === s.key}">
        <button class="lv2-main" data-sel="${esc(s.key)}"><b>${esc(s.label)}</b>
          <span data-state="${esc(state)}">${esc(state)}${st.auth === false ? ' · not signed in' : ''}${st.hits?.length ? ` · ${st.hits.length} new` : st.seen ? ` · ${st.seen} seen` : ''}${st.error ? ` · ${esc(st.error)}` : ''}</span></button>
        <button class="lv2-btn" data-toggle="${esc(s.key)}">${s.on ? 'Pause' : 'Start'}</button>
        <button class="lv2-btn" data-open="${esc(s.key)}">Site</button>
        <button class="lv2-btn x" data-del="${esc(s.key)}">✕</button></div>`;
    }).join('')}</aside>
    <section class="lv2-hits">${hits.length ? hits.map((h) => `<div class="lv2-hit">
        <button class="lv2-hit-main" data-hit="${esc(h.s.key)}">
        <div class="lv2-hit-head"><b data-rarity="${esc(String(h.rarity ?? '').toLowerCase())}">${esc(h.name || h.type)}</b>${h.name ? `<small>${esc(h.type)}</small>` : ''}
          <span class="lv2-price">${esc(price(h))}</span></div>
        <div class="lv2-mods">${h.mods.slice(0, 4).map((m) => `<span>${esc(m)}</span>`).join('')}</div>
        <div class="lv2-meta">${esc(h.s.label)} · ${esc(h.seller)}${h.online ? ' · online' : ''} · listed ${esc(ago(h.indexed))} ago${h.corrupted ? ' · corrupted' : ''}</div>
        </button>${travelButton(h)}
      </div>`).join('') : `<div class="item-empty"><b>Waiting for new listings</b><span>${sel ? esc(searches.find((s) => s.key === sel).label) : 'All live searches'}: anything listed from now on shows here.</span></div>`}</section>
  </div>`;
}

// The Travel button: always the same size and place, whatever it says, so a second press lands.
function travelButton(h) {
  if (!h.hideout) return '';
  const state = canTravel(h) ? h.travel ?? 'ready' : 'expired';
  const label = { ready: 'Travel', sending: 'Sending…', sent: 'Teleporting', demand: 'In demand: teleport anyway?', expired: 'Expired' }[state];
  return `<button class="lv2-travel" data-travel="${esc(h.s.key)}|${esc(h.id)}" data-tstate="${state}" ${state === 'expired' || state === 'sent' || state === 'sending' ? 'disabled' : ''}>${esc(label)}</button>`;
}

const canTravel = (h) => !!h.hideout && h.travel !== 'expired' && (!h.expires || h.expires - TRAVEL_SLACK > Date.now() / 1000);

function travel(s, h) {
  if (!canTravel(h) || h.travel === 'sending' || h.travel === 'sent') return false;
  h.travel = 'sending';
  send({ op: 'travel', key: s.key, api: s.api, id: h.id, token: h.hideout, cont: h.cont ?? undefined });
  render();
  return true;
}

// The Deck's travel button: the newest hit you can still travel to (one in demand first: that press
// confirms it). One press, one request.
export function travelNewest() {
  const all = searches.flatMap((s) => (status[s.key]?.hits ?? []).map((h) => ({ s, h }))).sort((a, b) => b.h.at - a.h.at);
  const pick = all.find(({ h }) => h.travel === 'demand' && canTravel(h)) ?? all.find(({ h }) => canTravel(h) && !h.travel);
  if (!pick) { note(all.length ? 'No listing to travel to: the newest have expired or were sent' : 'No live search hits yet'); return; }
  note(`Travelling to ${pick.h.seller || 'the seller'}: ${pick.h.name || pick.h.type}, ${price(pick.h)}`);
  travel(pick.s, pick.h);
}

function onClick(e) {
  const b = e.target.closest('button');
  if (!b || !root.contains(b)) return;
  const d = b.dataset;
  const find = (k) => searches.find((s) => s.key === k);
  if (d.travel) {
    const [k, id] = d.travel.split('|');
    const s = find(k);
    const h = status[k]?.hits.find((x) => x.id === id);
    if (s && h) travel(s, h);
    return;
  }
  if (d.sel) { sel = sel === d.sel ? null : d.sel; render(); }
  else if (d.toggle) {
    const s = find(d.toggle);
    if (!s) return;
    if (!s.on && searches.filter((x) => x.on).length >= MAX_ON) { note(`${MAX_ON} searches are live already: pause one first`); return; }
    s.on = !s.on;
    if (s.on) start(s); else { send({ op: 'stop', key: s.key }); status[s.key] && (status[s.key].state = 'stopped'); }
    save();
    render();
  } else if (d.del) {
    send({ op: 'stop', key: d.del });
    searches = searches.filter((s) => s.key !== d.del);
    delete status[d.del];
    save();
    render();
  } else if (d.open || d.hit) {
    // The search on the trade site, in the Web tab (signed in there): buy from it.
    const s = find(d.open || d.hit);
    if (s) window.open(siteUrl(s));
  }
}
