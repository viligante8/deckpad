// The Tools tab: references that are a tap away instead of a browser away. Exile-UI's data (exileui/,
// from exileui-sync.mjs) for Betrayal, timeless jewels and search strings; poewiki.net for everything else.
//
//   Wiki      search poewiki (touch keyboard with its title suggestions, or one tap for your zone, the item you
//             copied, your main skill, a recent search);
//             a page's opening section shows here, the whole page in the Deck's browser view
//   Betrayal  each syndicate member's reward per division (Exile-UI's sheet; normal leagues, not Ruthless)
//   Jewels    copy a timeless jewel: what it turns each notable into, socket by socket (Exile-UI's seed explorer)
//   Search    search strings (Exile-UI's, and yours): tap one and the PC pastes it into the game's search
//   Lab       poelab.com right in the tab (the browser panel: poelab is behind a browser check, so no data API)
//   Sites     the Deck's browser view on the hub's Sites page: the packs' bookmarks (pack.json)

import { deck } from '/sdk/deckpad.js';
import { keyboard } from './keyboard.js';
import { EUI, PACK } from './shared.js';
import * as webpanel from './webpanel.js';

const $ = (s, root = document) => root.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const title = (s) => String(s).replace(/\b\w/g, (c) => c.toUpperCase());
const WIKI = PACK.wiki ?? 'https://www.poewiki.net';   // PoE 2: poe2wiki.net (same MediaWiki API)
const VIEWS = PACK.tools ?? ['Wiki', 'Betrayal', 'Jewels', 'Search', 'Lab'];

let root = null;
let game = 'poe1';
let view = 'wiki';
let note = () => {};
let context = () => ({});

// ---- start -------------------------------------------------------------------------------------------

export function init(el, { variant, toast, ctx }) {
  root = el;
  game = variant === 'poe2' ? 'poe2' : 'poe1';
  note = toast ?? note;
  context = ctx ?? context;
  root.innerHTML = `<nav class="ch-nav" id="tl-nav">${VIEWS.map((v) => `<button data-v="${v.toLowerCase()}">${v}</button>`).join('')}<button data-act="sites">Sites</button></nav>
    <div class="tl-body" id="tl-body"></div>`;
  root.addEventListener('click', onClick);
  render();
  deck.store.get(`wiki-recent-${game}`).then((r) => { recent ??= r ?? []; if (view === 'wiki' && !wResults && !wPage) render(); }, () => {});
}

export function open(v = view) {
  view = v;
  render();
}

// The Tools tab went out of sight: the lab's panel goes too (it keeps its page for next time).
export function close() {
  const el = root && $('.tl-panel', root);
  if (el) webpanel.hide(el);
}

function render() {
  if (!root) return;
  for (const b of root.querySelectorAll('#tl-nav button')) b.setAttribute('aria-selected', String(b.dataset.v === view));
  const body = $('#tl-body', root);
  body.dataset.view = view;
  if (view !== 'lab') webpanel.hide();
  ({ wiki: renderWiki, betrayal: renderBetrayal, jewels: renderJewels, search: renderSearch, lab: renderLab })[view](body);
}

// ---- wiki --------------------------------------------------------------------------------------------

let wq = '';
let wResults = null;   // [{title, url}]
let wPage = null;      // {title, html, url}
let wScroll = 0;

let recent = null;     // the last wiki searches, newest first (hub store, per game)

// Suggestions while typing: poewiki's own title search (prefix match, redirects included); before any
// typing, what you're likely after: your zone, item, skill, then recent searches.
async function wikiSuggest(q) {
  if (!q) {
    recent ??= (await deck.store.get(`wiki-recent-${game}`).catch(() => null)) ?? [];
    const c = context();
    const now = [c.zone && { value: c.zone, hint: 'zone' }, c.item && { value: c.item, hint: 'item' }, c.skill && { value: c.skill, hint: 'skill' }].filter(Boolean);
    return [...now, ...recent.filter((r) => !now.some((n) => n.value === r)).map((r) => ({ value: r, hint: 'recent' }))];
  }
  const r = await deck.fetch(`${WIKI}/w/api.php?action=opensearch&search=${encodeURIComponent(q)}&namespace=0&limit=6&redirects=resolve&format=json`);
  const [, titles] = await r.json();
  return titles;
}

function remember(q) {
  recent = [q, ...(recent ?? []).filter((r) => r.toLowerCase() !== q.toLowerCase())].slice(0, 8);
  deck.store.set(`wiki-recent-${game}`, recent).catch(() => {});
}

async function wikiSearch(q) {
  wq = q;
  remember(q);
  wPage = null;
  wResults = 'loading';
  render();
  try {
    const r = await deck.fetch(`${WIKI}/w/api.php?action=opensearch&search=${encodeURIComponent(q)}&limit=8&format=json`);
    const [, titles, , urls] = await r.json();
    wResults = titles.map((t, i) => ({ title: t, url: urls[i] }));
    if (wResults.length === 1 || wResults[0]?.title.toLowerCase() === q.toLowerCase()) return wikiPage(wResults[0]);
  } catch (e) {
    wResults = [];
    note(`Wiki: ${e.message}`);
  }
  render();
}

// The page's opening section (infobox and summary), as text: the Deck has no internet for its images.
async function wikiPage(res) {
  wPage = { title: res.title, url: res.url, html: 'loading' };
  wScroll = 0;
  render();
  try {
    const r = await deck.fetch(`${WIKI}/w/api.php?action=parse&page=${encodeURIComponent(res.title)}&prop=text&section=0&redirects=1&format=json&formatversion=2`);
    const data = await r.json();
    const doc = new DOMParser().parseFromString(data.parse?.text ?? '', 'text/html');
    for (const el of doc.querySelectorAll('img, script, style, .mw-editsection, .reference, sup, .navbox, .hatnote, .mw-empty-elt')) el.remove();
    for (const a of doc.querySelectorAll('a')) a.replaceWith(...a.childNodes);
    for (const el of doc.querySelectorAll('[style]')) el.removeAttribute('style');
    wPage.html = doc.body.innerHTML.trim() || '<p class="muted">Nothing above the first heading: open the full page.</p>';
  } catch (e) {
    wPage.html = `<p class="muted">${esc(e.message)}</p>`;
  }
  render();
}

function renderWiki(body) {
  const c = context();
  const chips = [c.zone && ['Zone', c.zone], c.item && ['Item', c.item], c.skill && ['Skill', c.skill]].filter(Boolean);
  body.innerHTML = `<div class="wk-head">
      <button class="wk-q" data-act="type">${wq ? esc(wq) : 'Search the wiki…'}</button>
      ${chips.map(([k, v]) => `<button class="chip btn" data-q="${esc(v)}"><small>${k}</small>&nbsp;${esc(v)}</button>`).join('')}
    </div>
    ${wPage ? `<div class="wk-page"><div class="wk-title"><b>${esc(wPage.title)}</b><button class="chip btn" data-act="full">Open full page</button>
        ${wResults?.length > 1 ? '<button class="chip btn" data-act="back">Results</button>' : ''}</div>
        <div class="wk-text" id="wk-text">${wPage.html === 'loading' ? '<p class="muted">Loading…</p>' : wPage.html}</div>
        <div class="wk-pager"><button data-scroll="-1">▲</button><button data-scroll="1">▼</button></div></div>`
      : wResults === 'loading' ? '<div class="muted">Searching…</div>'
      : wResults ? `<div class="plist">${wResults.map((r, i) => `<button class="prow" data-res="${i}"><b>${esc(r.title)}</b></button>`).join('') || '<div class="muted">Nothing found</div>'}</div>`
      : `<div class="item-empty"><b>The wiki, a tap away</b><span>Tap the search: a few letters and the wiki's own suggestions. Or tap the zone you're in, the item you copied or your main skill.</span>
          ${recent?.length ? `<div class="wk-recent">${recent.map((r) => `<button class="chip btn" data-q="${esc(r)}">${esc(r)}</button>`).join('')}</div>` : ''}</div>`}`;
  const t = $('#wk-text', body);
  if (t) t.scrollTop = wScroll;
}

// ---- betrayal ----------------------------------------------------------------------------------------

let betrayal = null;
let member = null;
const DIVISIONS = ['transportation', 'fortification', 'research', 'intervention'];

async function renderBetrayal(body) {
  betrayal ??= await fetch(`${EUI}betrayal.json`).then((r) => r.json()).catch(() => ({}));
  const names = Object.keys(betrayal).filter((k) => !k.startsWith('_'));
  member = names.includes(member) ? member : names[0];
  const m = betrayal[member];
  body.innerHTML = `<div class="bt">
    <div class="bt-members">${names.map((n) => `<button class="chip btn" data-member="${n}" aria-pressed="${n === member}">${title(n)}</button>`).join('')}</div>
    <div class="bt-cards">${DIVISIONS.map((d) => `<div class="bt-card"><h4>${d}</h4><p>${esc(m?.rewards?.[d]?.[0] ?? '').replace(/\n/g, '<br>')}</p></div>`).join('')}</div>
    <div class="muted">Exile-UI's Betrayal sheet, ${esc(betrayal._timestamp ?? '')} (normal leagues; Ruthless differs).</div>
  </div>`;
}

// ---- timeless jewels (Exile-UI's seed explorer) ------------------------------------------------------------

let legion = null;      // {data, leaders}
let jewel = null;       // {type, leader, seed, row: Map(notable → outcome)}
let socket = null;

export async function timeless(text) {
  legion ??= await Promise.all([fetch(`${EUI}timeless-jewels.json`).then((r) => r.json()), fetch(`${EUI}legion/leaders.json`).then((r) => r.json())])
    .then(([data, leaders]) => ({ data, leaders }));
  const low = text.toLowerCase();
  for (const [type, leaders] of Object.entries(legion.leaders)) {
    for (const leader of leaders) {
      const line = low.split('\n').find((l) => l.includes(leader));
      if (!line || !low.includes(type)) continue;
      const seed = /\d+/.exec(line.replace(/,/g, ''))?.[0];
      if (!seed) continue;
      jewel = { type, leader, seed, row: await seedRow(type, seed) };
      socket = null;
      return jewel;
    }
  }
  return null;
}

export const isTimeless = (text) => /^Rarity: Unique/m.test(text) && /Glorious Vanity|Lethal Pride|Brutal Restraint|Militant Faith|Elegant Hubris/.test(text);

async function seedRow(type, seed) {
  const r = await fetch(`${EUI}legion/${type.replace(/ /g, '-')}.csv.gz`);
  const csv = await new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).text();
  const nl = csv.indexOf('\n');
  const header = csv.slice(0, nl).replace(/\r$/, '').split(',');
  const at = csv.indexOf(`\n${seed},`);
  if (at < 0) throw new Error(`seed ${seed} isn't in Exile-UI's ${type} table`);
  const cells = csv.slice(at + 1, csv.indexOf('\n', at + 1)).replace(/\r$/, '').split(',');
  const decoder = legion.data.jewels[type]._decoder;
  const row = new Map();
  header.forEach((notable, i) => {
    if (i < 2 || !notable || cells[i] === '' || cells[i] === undefined) return;
    row.set(notable, decoder[Number(cells[i]) - 1] ?? cells[i]); // AutoHotkey arrays count from 1
  });
  return row;
}

function renderJewels(body) {
  if (!jewel) {
    body.innerHTML = '<div class="item-empty"><b>Copy a timeless jewel</b><span>Ctrl+C or <span class="key">R5</span> over it in the game: this shows what it would turn each notable into, around every jewel socket (Exile-UI\'s seed explorer).</span></div>';
    return;
  }
  const sockets = Object.entries(legion.data.sockets).map(([name, s]) => {
    const outs = s.nodes.map((n) => [n, jewel.row.get(n)]).filter(([, o]) => o);
    return { name, outs };
  }).sort((a, b) => a.name.localeCompare(b.name));
  const cur = sockets.find((s) => s.name === socket) ?? null;
  const desc = (o) => (legion.data.jewels.descriptions[o] ?? []).join(' · ');
  body.innerHTML = `<div class="jw">
    <div class="jw-head"><b>${title(jewel.type)}</b><span>${title(jewel.leader)} · seed ${esc(jewel.seed)}</span></div>
    ${cur ? `<div class="jw-detail"><div class="jw-title"><b>Socket near ${esc(cur.name)}</b><button class="chip btn" data-socket="">All sockets</button></div>
        <div class="jw-list">${cur.outs.map(([n, o]) => `<div class="jw-row"><span>${esc(n)}</span><b>${esc(o)}</b><small>${esc(desc(o))}</small></div>`).join('') || '<div class="muted">No notables change here.</div>'}</div></div>`
      : `<div class="jw-sockets">${sockets.map((s) => {
        const counts = {};
        for (const [, o] of s.outs) counts[o] = (counts[o] ?? 0) + 1;
        const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([o, n]) => `${n}× ${o}`).join(', ');
        return `<button class="prow" data-socket="${esc(s.name)}"><b>${esc(s.name)}</b><span>${esc(top || '–')}</span></button>`;
      }).join('')}</div>`}
  </div>`;
}

// ---- search strings ----------------------------------------------------------------------------------------

let searches = null;    // {group: [{name, text}]}
let editing = false;

async function loadSearches() {
  if (searches) return searches;
  searches = await deck.store.get(`searches-${game}`);
  if (!searches) searches = (await fetch(`${EUI}searches.json`).then((r) => r.json()).catch(() => ({})))[game] ?? {};
  return searches;
}

async function renderSearch(body) {
  await loadSearches();
  const groups = Object.entries(searches);
  body.innerHTML = `<div class="ss">
    <div class="ss-bar"><span class="muted">Tap one with the game's search box open (stash, vendor…): the PC pastes it in.</span>
      <button class="chip btn" data-act="add">+ New</button><button class="chip btn" data-act="edit" aria-pressed="${editing}">Edit</button></div>
    <div class="ss-groups">${groups.map(([g, list]) => `<div class="ss-group"><h4>${esc(g)}</h4>${list.map((s, i) => `<div class="ss-row">
        <button class="ss-btn" data-paste="${esc(g)}|${i}"><b>${esc(s.name)}</b><small>${esc(s.text)}</small></button>
        ${editing ? `<button class="ss-del" data-del="${esc(g)}|${i}">✕</button>` : ''}</div>`).join('')}</div>`).join('') || '<div class="muted">No search strings yet: + New.</div>'}</div>
  </div>`;
}

async function saveSearches() {
  await deck.store.set(`searches-${game}`, searches);
}

// ---- lab -------------------------------------------------------------------------------------------------

// poelab.com in the tab itself: the browser panel over this area, through the Mac like the Web tab.
function renderLab(body) {
  if (!$('.tl-panel', body)) body.innerHTML = '<div class="tl-panel"><span>Loading poelab.com…</span></div>';
  webpanel.show($('.tl-panel', body), 'https://www.poelab.com/');
}

// ---- taps -------------------------------------------------------------------------------------------------

async function onClick(e) {
  const b = e.target.closest('button');
  if (!b || !root.contains(b)) return;
  const d = b.dataset;
  if (d.v) { view = d.v; render(); return; }
  // wiki
  if (d.act === 'type') {
    const q = await keyboard({ title: `Search ${WIKI.replace(/^https?:\/\/(www\.)?/, '')}`, value: '', suggest: wikiSuggest });
    if (q) wikiSearch(q);
  } else if (d.q) wikiSearch(d.q);
  else if (d.res) wikiPage(wResults[Number(d.res)]);
  else if (d.act === 'full' && wPage) window.open(wPage.url);
  else if (d.act === 'back') { wPage = null; render(); }
  else if (d.scroll) {
    const t = $('#wk-text', root);
    if (t) { t.scrollTop += Number(d.scroll) * (t.clientHeight - 60); wScroll = t.scrollTop; }
  }
  // betrayal, jewels
  else if (d.member) { member = d.member; render(); }
  else if (d.socket !== undefined) { socket = d.socket || null; render(); }
  // search strings
  else if (d.paste) {
    const [g, i] = d.paste.split('|');
    const s = searches[g][Number(i)];
    deck.paste(s.text, ['ctrl+f', 'ctrl+v']).then(() => note(`Searched: ${s.name}`), (err) => note(err.message === 'the game isn\'t in front' ? 'Path of Exile isn\'t in front on the PC' : err.message));
  } else if (d.del) {
    const [g, i] = d.del.split('|');
    searches[g].splice(Number(i), 1);
    if (!searches[g].length) delete searches[g];
    await saveSearches();
    render();
  } else if (d.act === 'edit') { editing = !editing; render(); }
  else if (d.act === 'add') {
    const text = await keyboard({ title: 'Search string (what the PC pastes)', value: '' });
    if (!text) return;
    const name = await keyboard({ title: 'Name for it', value: text }) || text;
    const group = await keyboard({ title: 'Group', value: '', suggest: (q) => Object.keys(searches).filter((g) => g.toLowerCase().includes(q.toLowerCase())) }) || 'mine';
    (searches[group] ??= []).push({ name, text });
    await saveSearches();
    render();
  }
  // lab
  else if (d.act === 'poelab') window.open('https://www.poelab.com/');
  // the browser view, on the hub's Sites page (the packs' bookmarks)
  else if (d.act === 'sites') window.open(`${location.origin}/sites`);
}
