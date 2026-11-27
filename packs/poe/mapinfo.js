// Exile-UI's map-info panel for a copied map: its short names for the map's mods, grouped by type (player,
// monsters, bosses, area) and coloured by how dangerous you've ranked each one for your build (tap a mod to
// rank it, 0-4; kept on the Mac). The mod list is Exile-UI's (exileui/mapinfo.json from its map-info.txt);
// the parsing follows its Mapinfo_Parse and Mapinfo_Lineparse (modules/map-info.ahk), which are AutoHotkey,
// so this is their rules in JavaScript.

import { deck } from '/sdk/deckpad.js';
import { EUI } from './shared.js';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

let data = null;
let ranks = {};      // mod ID → 0-4 (Exile-UI's defaults: 0, the unknown-mods line 3)
let game = 'poe1';

export async function init(variant) {
  game = variant === 'poe2' ? 'poe2' : 'poe1';
  [data, ranks] = await Promise.all([
    fetch(`${EUI}mapinfo.json`).then((r) => r.json()),
    deck.store.get(`mapinfo-ranks-${game}`).then((r) => r ?? {}),
  ]);
}

export const isMap = (text) => /^Item Class: (Maps|Waystones)\b/m.test(text);

export const rankOf = (id) => ranks[id] ?? (id === '000' ? 3 : 0);

export async function bump(id) {
  ranks[id] = (rankOf(id) + 1) % 5;
  await deck.store.set(`mapinfo-ranks-${game}`, ranks);
}

// Mapinfo_Lineparse: the letters (with spaces, commas, apostrophes and a hyphen before a letter) are the
// text, the digits and dots the value.
function lineparse(line) {
  let text = '';
  let value = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (/[A-Za-z ]/.test(c) || c === ',' || c === "'" || (c === '-' && /[A-Za-z]/.test(line[i + 1] ?? ''))) text += c;
    else if (/[0-9.]/.test(c)) value += c;
  }
  return { text: text.replace(/ {2,}/g, ' ').trim(), value };
}

// Iteminfo_ModRangeRemove: "18(15-20)%" → "18%" (the roll ranges advanced copies show).
const rangeRemove = (s) => s.replace(/\([^)]*\d[^)]*\)/g, '');

export function parse(text) {
  if (!data) return null;
  const db = data[game];
  const L = data.lang;
  const mods = new Map(Object.entries(db.mods).map(([k, v]) => [k.toLowerCase(), v]));
  const found = new Map(); // key → value
  let unknown = 0;
  const header = {};
  for (const block of text.replace(/\r/g, '').split('\n--------\n')) {
    for (const part of block.split(/\n(?=\{ )/)) {
      if (part.startsWith('{ ') && [...L.items_prefix, ...L.items_suffix, ...L.items_rareonly].some((p) => part.split('\n')[0].includes(p))) {
        const texts = [];
        const values = [];
        for (const [i, line] of part.split('\n').entries()) {
          if (i === 0 || line.startsWith('(') || L.items_deliriumreward.some((p) => line.includes(p))) continue;
          const { text: t, value: v } = lineparse(rangeRemove(line).replace(' (augmented)', ''));
          texts.push(t.toLowerCase());
          values.push(v !== '' && !Number.isNaN(Number(v)) ? v : '');
        }
        let check = '';
        let value = '';
        texts.forEach((t, i) => {
          if (mods.has(t) && !mods.has(`${t}|${texts[i + 1]}`) && !mods.has(`${texts[i - 1]}|${t}`)) {
            const prev = found.get(t);
            found.set(t, prev !== undefined && prev !== '' ? String(Number(prev) + Number(values[i] || 0)) : values[i]);
          } else {
            check = check ? `${check}|${t}` : t;
            if (values[i] !== '' && !value.endsWith(values[i])) value = value ? `${value}/${values[i]}` : values[i];
          }
        });
        if (check && mods.has(check)) found.set(check, value);
        else if (check && !check.includes('also apply to rarity')) unknown += 1;
      } else {
        for (const line of part.split('\n')) {
          for (const [k, label] of [['items_maptier', 'tier'], ['items_mapquantity', 'quantity'], ['items_maprarity', 'rarity'], ['items_mappacksize', 'pack'],
            ['items_mapatlasdrops', 'atlas'], ['items_mapmaps', 'maps'], ['items_mapcurrency', 'currency'], ['items_mapthreads', 'threads']]) {
            const p = L[k].find((x) => line.startsWith(x));
            if (p) header[label] = line.slice(p.length).replace(' (augmented)', '').trim();
          }
        }
      }
    }
  }
  if (unknown) found.set('unknown mod', String(unknown));

  // The text Exile-UI shows: "label: value" for a label ending in ":", else the value in place of % or after ": +".
  const out = [];
  for (const [key, value] of found) {
    const m = mods.get(key);
    if (!m) continue;
    let t = m.text;
    if (t.endsWith(':')) t = `${t} ${value}`;
    else if (t.includes(': +') || t.includes(': -')) t = t.replace(': -', `: -${value}`).replace(': +', `: +${value}`);
    else if (t.includes('%')) t = t.replace('%', `${value}%`);
    out.push({ type: m.type, text: t.replaceAll('(n)', ' '), id: m.id, rank: rankOf(m.id) });
  }
  const lines = text.split('\n');
  return { name: lines[2] ?? '', base: lines[3] ?? '', header, mods: out, types: db.types };
}

const COLORS = ['#b3a796', '#e6d35a', '#e0a83a', '#e0533f', '#ff4fd8']; // rank 0-4

// The compact strip: the worst mods first.
export function stripHTML(info) {
  const top = [...info.mods].sort((a, b) => b.rank - a.rank).filter((m) => m.rank > 0).slice(0, 3);
  const h = info.header;
  return `<span class="pv-k">Map info</span>${[h.quantity && `Q ${h.quantity}`, h.pack && `pack ${h.pack}`].filter(Boolean).map((x) => `<span class="pv-l">${esc(x)}</span>`).join('')}
    ${top.length ? top.map((m) => `<span class="pv-l" style="color:${COLORS[m.rank]}">${esc(m.text)}</span>`).join('') : `<span class="pv-more">${info.mods.length} mods · tap to rank</span>`}`;
}

// The panel: Exile-UI's groups, worst first in each; a tap on a mod ranks it.
export function panelHTML(info) {
  const h = info.header;
  const groups = info.types.map((t) => [t, info.mods.filter((m) => m.type === t).sort((a, b) => b.rank - a.rank)]).filter(([, ms]) => ms.length);
  return `<div class="pv-title">${esc(info.name)} <small>${esc(info.base)}</small></div>
    <div class="mi-head">${Object.entries(h).map(([k, v]) => `<span><small>${esc(k)}</small>${esc(v)}</span>`).join('')}</div>
    <div class="mi-groups">${groups.map(([t, ms]) => `<div class="mi-group"><h4>${esc(t)}</h4>${ms.map((m) => `<button class="mi-mod" data-mod="${esc(m.id)}" style="color:${COLORS[m.rank]}"><span>${esc(m.text)}</span><b>${m.rank}</b></button>`).join('')}</div>`).join('')}</div>
    <div class="pv-close">Tap a mod to rank it (0-4) for your build · Exile-UI's map-info · tap here to close</div>`;
}
