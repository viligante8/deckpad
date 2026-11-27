// Prices from poe.ninja, fetched through the hub (the Deck has no internet of its own).
//   PoE 1: one "dense overviews" request has every category, values in chaos.
//   PoE 2: one "exchange overview" per category, values in divines (with exalted and chaos rates).
// Leagues come from poe.ninja's index, so we always use a league it has prices for.

import { deck } from '/sdk/deckpad.js';

const TTL = 10 * 60_000;
const cache = new Map(); // url -> {at, data}

async function getJSON(url) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < TTL) return hit.data;
  const r = await deck.fetch(url, { headers: { Accept: 'application/json' } });
  if (r.status === 429) {
    // poe.ninja asked for a pause and the hub has no copy yet (it keeps one: see host/ninjacache.go).
    const wait = Number(r.headers.get('Retry-After')) || 60;
    throw Object.assign(new Error(`poe.ninja is busy: trying again in ${wait} s`), { retry: wait });
  }
  if (!r.ok) throw new Error(`poe.ninja: ${r.status}`);
  const data = await r.json();
  cache.set(url, { at: Date.now(), data });
  return data;
}

export async function leagues(game) {
  const ix = await getJSON(`https://poe.ninja/${game}/api/data/index-state`);
  return (ix.economyLeagues ?? []).filter((l) => !l.isPrivate).map((l) => ({ name: l.name, hardcore: !!l.hardcore, indexed: l.indexed !== false }));
}

// The challenge league (softcore, with prices), else the first one, else Standard.
export function defaultLeague(list) {
  const challenge = list.find((l) => l.indexed && !l.hardcore && !/standard|ssf|ruthless/i.test(l.name));
  return (challenge ?? list.find((l) => l.indexed) ?? { name: 'Standard' }).name;
}

export const POE2_TYPES = ['Currency', 'Fragments', 'Runes', 'SoulCores', 'Omens', 'Essences', 'Abyss', 'Idols', 'UncutGems',
  'Expedition', 'Breach', 'Delirium', 'Ritual'];

export const POE1_GROUPS = [
  ['Currency', ['Currency']], ['Fragments', ['Fragment']], ['Scarabs', ['Scarab']], ['Div cards', ['DivinationCard']],
  ['Essences', ['Essence']], ['Omens', ['Omen']], ['Oils', ['Oil']], ['Fossils', ['Fossil']], ['Tattoos', ['Tattoo']],
  ['Runes', ['KalguuranRune']], ['Maps', ['Map']], ['Uniques', ['UniqueWeapon', 'UniqueArmour', 'UniqueAccessory', 'UniqueJewel', 'UniqueFlask']],
];

// A price list: {league, game, unit, divine (in chaos), rows: [{name, variant, value, change, type}]}
export async function prices(game, league) {
  if (game === 'poe2') {
    const rows = [];
    let rates = null;
    await Promise.all(POE2_TYPES.map(async (type) => {
      try {
        const d = await getJSON(`https://poe.ninja/poe2/api/economy/exchange/current/overview?league=${encodeURIComponent(league)}&type=${type}`);
        rates ??= d.core?.rates;
        const names = new Map((d.items ?? []).map((i) => [i.id, i.name]));
        for (const l of d.lines ?? []) {
          rows.push({ name: names.get(l.id) ?? l.id, value: l.primaryValue, change: l.sparkline?.totalChange ?? null,
            spark: l.sparkline?.data ?? [], type });
        }
      } catch { /* a category poe.ninja doesn't have for this league */ }
    }));
    return { game, league, unit: 'div', rates, rows };
  }
  const d = await getJSON(`https://poe.ninja/poe1/api/economy/current/dense/overviews?league=${encodeURIComponent(league)}&language=en`);
  const rows = [];
  const seen = new Set();
  for (const sec of ['currencyOverviews', 'itemOverviews']) {
    for (const o of d[sec] ?? []) {
      for (const l of o.lines ?? []) {
        const key = `${o.type}|${l.name}|${l.variant ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const g = (l.graph ?? []).filter((x) => x !== null);
        rows.push({ name: l.name, variant: l.variant ?? null, value: l.chaos, change: g.length ? g[g.length - 1] : null, spark: l.graph ?? [], type: o.type });
      }
    }
  }
  const divine = rows.find((r) => r.type === 'Currency' && r.name === 'Divine Orb')?.value ?? null;
  return { game, league, unit: 'chaos', divine, rows };
}

// The price of a parsed item (item.js), from a price list. null when poe.ninja doesn't track it.
const INFLUENCE_ORDER = ['Shaper', 'Elder', 'Crusader', 'Redeemer', 'Warlord', 'Hunter'];

export function priceItem(list, item) {
  if (!list || !item) return null;
  const rows = list.rows;
  const byName = (name) => rows.filter((r) => r.name === name);
  let hits = [];
  if (item.rarity === 'Unique') hits = byName(item.name);
  else if (item.rarity === 'Gem') {
    hits = byName(item.name ?? item.base);
    if (hits.some((r) => r.variant)) {
      const lvl = item.gemLevel ?? 1, q = item.quality ?? 0;
      const want = `${lvl}${q ? `/${q}` : ''}${item.corrupted ? 'c' : ''}`;
      hits = hits.filter((r) => r.variant === want).concat(hits.filter((r) => r.variant !== want)).slice(0, 1);
    }
  } else if (item.ilvl && ['Rare', 'Magic', 'Normal'].includes(item.rarity) && item.base) {
    // Gear: poe.ninja prices bases by item level band and influence ("85", "86+, Shaper/Crusader").
    // That's the base's worth to a crafter, not the item's.
    if (item.ilvl < 82) return null;
    const infl = INFLUENCE_ORDER.filter((i) => item.influences?.includes(i));
    const want = `${item.ilvl >= 86 ? '86+' : item.ilvl}${infl.length ? `, ${infl.join('/')}` : ''}`;
    const hit = rows.find((r) => r.name === item.base && r.variant === want);
    return hit ? { each: hit, total: hit.value, others: [], base: true } : null;
  } else hits = byName(item.name ?? item.base).concat(item.base ? byName(item.base) : []);
  if (!hits.length) return null;
  hits.sort((a, b) => (b.value ?? 0) - (a.value ?? 0));
  const each = hits[0];
  return { each, total: each.value * (item.stack ?? 1), others: hits.slice(1, 4) };
}

export function fmtValue(list, v) {
  if (v === null || v === undefined) return '–';
  if (list.unit === 'div') {
    return v >= 1 ? `${trim(v)} div` : `${trim(v * (list.rates?.exalted ?? 0))} ex`;
  }
  if (list.divine && v >= list.divine) return `${trim(v / list.divine)} div`;
  return `${trim(v)} c`;
}

function trim(v) {
  return v >= 100 ? Math.round(v).toLocaleString() : v >= 10 ? v.toFixed(1).replace(/\.0$/, '') : v.toFixed(2).replace(/0$/, '').replace(/\.0$/, '');
}
