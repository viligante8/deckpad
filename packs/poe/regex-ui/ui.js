// The Regex tool's screens for the Deck: map rolling and flask crafting, on poe.re's own logic (engine.ts,
// built into ../regexui/engine.js). Finger-sized, paged instead of scrolled (Game Mode turns touches into
// mouse events, so drags don't scroll), nothing on hover. Settings are kept in the hub's store
// (regex-settings-<game>) in poe.re's own shapes, so its generators read them as poe.re does.
//
// This folder is AGPL-3.0, as poe.re is (LICENSE here); the rest of DeckPad is MIT.
//
//   mount(el, {store: {get, set}, keyboard, save({text, page}), paste(text, name)})

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const MAX_LEN = 250; // the game's search box

const YIELD = [['quantity', 'Item quantity'], ['packsize', 'Pack size'], ['itemRarity', 'Item rarity'], ['currency', 'More currency'],
  ['scarab', 'More scarabs'], ['divination', 'More div cards'], ['mapDropChance', 'More maps']];
const QUALITY = [['regular', 'Quality'], ['currency', 'Currency quality'], ['divination', 'Div card quality'], ['rarity', 'Rarity quality'],
  ['packSize', 'Pack size quality'], ['scarab', 'Scarab quality']];
const MAP_TYPES = [['shaper', 'Shaper'], ['elder', 'Elder'], ['conqueror', 'Conqueror'], ['originator', 'Originator'], ['blighted', 'Blighted'], ['blightRavaged', 'Blight-ravaged']];

let el = null;
let api = null;
let engine = null;   // the built module
let maps = null;     // {tokens, defaults, generate, rewardText}
let flasks = null;   // {prefix, suffix, defaults, generate, minLevel}
let settings = null; // {maps, flasks}: poe.re's MapSettings and FlaskSettings
let tool = 'maps';   // maps | flasks
let tab = 'avoid';   // maps: avoid | want | numbers | filters; flasks: prefix | suffix | options
let query = '';
let filter = 'all';  // a list's chip: maps all | picked | deadly | hard | mild | nm; flasks all | picked | rolls
// poe.re's "scary" rating of a map mod (0 to 1001; its Nightmare mods sit at the top), in three bands.
const danger = (t) => (t.options.nm ? 'nm' : (t.options.scary ?? 0) >= 600 ? 'deadly' : (t.options.scary ?? 0) >= 300 ? 'hard' : 'mild');
let page = 0;
let perPage = 8;
let error = null;
let saveTimer = 0;

export async function mount(root, options) {
  el = root;
  api = options;
  el.addEventListener('click', onClick);
  draw();
  try {
    engine = await import(new URL('../regexui/engine.js', import.meta.url).href);
  } catch {
    error = 'build';
    draw();
    return;
  }
  const saved = (await api.store.get().catch(() => null)) ?? {};
  flasks = engine.flasks();
  settings = { maps: null, flasks: { ...flasks.defaults, ...(saved.flasks ?? {}) } };
  settings.savedMaps = saved.maps ?? null;
  draw();
  try {
    maps = await engine.maps();
    settings.maps = { ...maps.defaults, ...(settings.savedMaps ?? {}) };
  } catch (e) {
    error = `poe.re's map data didn't load: ${e.message}`;
  }
  draw();
}

function keep() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => api.store.set({ maps: settings.maps, flasks: settings.flasks }).catch(() => {}), 600);
}

// ---- the result -----------------------------------------------------------------------------------------

function result() {
  try {
    if (tool === 'maps') return maps && settings.maps ? maps.generate(settings.maps) : '';
    return flasks ? flasks.generate(settings.flasks) : '';
  } catch (e) {
    return '';
  }
}

function resultHTML() {
  const r = result();
  const warn = tool === 'flasks' && flasks ? flasks.minLevel(settings.flasks) : null;
  return `<div class="rg-result">
    <div class="rg-text"><code>${r ? esc(r) : '<span class="muted">Pick mods below: the regex shows here</span>'}</code>
      <small class="${r.length > MAX_LEN ? 'bad' : ''}">${r.length} / ${MAX_LEN}${r.length > MAX_LEN ? ' · too long for the game' : ''}${warn ? ` · ${esc(warn)}` : ''}</small></div>
    <button class="chip btn" data-rg="paste" ${r && r.length <= MAX_LEN ? '' : 'disabled'}>Paste in game</button>
    <button class="chip btn primary" data-rg="save" ${r && r.length <= MAX_LEN ? '' : 'disabled'}>Save</button>
    <button class="chip btn" data-rg="reset">Reset</button>
  </div>`;
}

// ---- drawing --------------------------------------------------------------------------------------------

function draw() {
  if (!el) return;
  if (error === 'build') {
    el.innerHTML = `<div class="item-empty"><b>The regex engine isn't built on the Mac yet</b>
      <span>It's poe.re's own logic (open source, AGPL), built from your checkout rather than shipped with DeckPad:</span>
      <span class="muted">git clone https://github.com/veiset/poe.re ~/dev/poe-vendor-string · corepack pnpm install there · node packs/poe/regex-ui/build.mjs</span></div>`;
    return;
  }
  const tabs = tool === 'maps'
    ? [['avoid', `Avoid${settings?.maps?.badIds.length ? ` · ${settings.maps.badIds.length}` : ''}`], ['want', `Want${settings?.maps?.goodIds.length ? ` · ${settings.maps.goodIds.length}` : ''}`], ['numbers', 'Numbers'], ['filters', 'Map filters']]
    : [['prefix', `Prefixes${settings?.flasks?.selectedPrefix.length ? ` · ${settings.flasks.selectedPrefix.length}` : ''}`], ['suffix', `Suffixes${settings?.flasks?.selectedSuffix.length ? ` · ${settings.flasks.selectedSuffix.length}` : ''}`], ['options', 'Options']];
  const body = !settings ? '<div class="muted rg-wait">Loading poe.re\'s logic…</div>'
    : tool === 'maps' && !maps ? `<div class="muted rg-wait">${error ? esc(error) : 'Loading the map mods…'}</div>`
    : ({ avoid: () => modsHTML('badIds'), want: () => modsHTML('goodIds'), numbers: numbersHTML, filters: filtersHTML,
      prefix: () => flaskHTML('selectedPrefix'), suffix: () => flaskHTML('selectedSuffix'), options: flaskOptionsHTML })[tab]();
  el.innerHTML = `<div class="rg">
    <div class="rg-tools">
      <div class="seg">${[['maps', 'Maps'], ['flasks', 'Flasks']].map(([t, l]) => `<button data-rg-tool="${t}" aria-pressed="${tool === t}">${l}</button>`).join('')}</div>
      <nav class="rg-tabs">${tabs.map(([t, l]) => `<button data-rg-tab="${t}" aria-selected="${tab === t}">${l}</button>`).join('')}</nav>
    </div>
    ${settings ? resultHTML() : ''}
    <div class="rg-body">${body}</div>
  </div>`;
  fitPage();
}

// Rows per page from the room there is (once, then whenever it changes).
// Rows per page from the room there is, in as many columns as fit (fewer pages to step through).
function fitPage() {
  const list = el.querySelector('.rg-list');
  if (!list) return;
  const row = list.querySelector('.rg-row');
  const h = row ? row.getBoundingClientRect().height + 6 : 62;
  const cols = getComputedStyle(list).gridTemplateColumns.split(' ').filter(Boolean).length || 1;
  const fit = Math.max(3, Math.floor((list.clientHeight + 6) / h)) * cols;
  if (fit !== perPage) { perPage = fit; draw(); }
}

// One tap narrows a list: the chips over it, with how many each leaves.
function chipsHTML(options) {
  return `<div class="rg-chips">${options.map(([id, label, n]) => `<button class="chip btn" data-rg-filter="${id}" aria-pressed="${filter === id}" ${n === 0 && filter !== id ? 'disabled' : ''}>${esc(label)}<small>${n}</small></button>`).join('')}</div>`;
}

// The map mods a list shows: search and chip applied, the picked ones first.
function mapList(key, q = query, f = filter) {
  const s = settings.maps;
  const chosen = new Set(s[key]);
  const byChip = f === 'all' ? () => true : f === 'picked' ? (t) => chosen.has(t.id) : (t) => danger(t) === f;
  const text = q.toLowerCase();
  const list = maps.tokens.filter((t) => byChip(t) && (!text || t.rawText.toLowerCase().includes(text)));
  return [...list.filter((t) => chosen.has(t.id)), ...list.filter((t) => !chosen.has(t.id))];
}

function flaskList(key, q = query, f = filter) {
  const s = settings.flasks;
  const chosen = new Set(s[key]);
  const il = Number(s.ilevel) || 100;
  const byChip = { all: () => true, picked: (g) => chosen.has(g.description), rolls: (g) => g.minLevel <= il }[f] ?? (() => true);
  const text = q.toLowerCase();
  const list = (key === 'selectedPrefix' ? flasks.prefix : flasks.suffix)
    .filter((g) => byChip(g) && (!text || g.description.toLowerCase().includes(text) || g.mods.some((m) => m.name.toLowerCase().includes(text))));
  return [...list.filter((g) => chosen.has(g.description)), ...list.filter((g) => !chosen.has(g.description))];
}

const pager = (total) => {
  const pages = Math.max(1, Math.ceil(total / perPage));
  page = Math.min(page, pages - 1);
  return pages <= 1 ? '' : `<div class="pager rg-pager"><button data-rg-page="-1" ${page === 0 ? 'disabled' : ''}>▲ Back</button>
    <span>${page + 1} / ${pages}</span><button data-rg-page="1" ${page >= pages - 1 ? 'disabled' : ''}>▼ More</button></div>`;
};

function searchBar(placeholder, extra = '', chips = '') {
  return `<div class="rg-search"><button class="chip btn rg-q" data-rg="search">${query ? `“${esc(query)}”` : esc(placeholder)}</button>
    ${query ? '<button class="chip btn" data-rg="clear-search">✕</button>' : ''}${extra}${chips}</div>`;
}

// Map mods to avoid (badIds) or want (goodIds): tap to pick; the chosen ones first.
function modsHTML(key) {
  const s = settings.maps;
  const chosen = new Set(s[key]);
  const other = new Set(s[key === 'badIds' ? 'goodIds' : 'badIds']);
  const list = mapList(key);
  const shown = list.slice(page * perPage, (page + 1) * perPage);
  const n = (f) => mapList(key, query, f).length;
  const extra = key === 'goodIds'
    ? `<button class="chip btn" data-rg="all-good" aria-pressed="${s.allGoodMods}">${s.allGoodMods ? 'Needs all of them' : 'Any of them'}</button>` : '';
  return `${searchBar(key === 'badIds' ? 'Search mods to avoid…' : 'Search mods you want…', extra, chipsHTML([['all', 'All', n('all')], ['picked', key === 'badIds' ? 'Avoiding' : 'Wanted', chosen.size], ['deadly', 'Deadly', n('deadly')], ['hard', 'Hard', n('hard')], ['mild', 'Mild', n('mild')], ['nm', 'Nightmare', n('nm')]]))}
    <div class="rg-list">${shown.map((t) => `<button class="rg-row" data-rg-mod="${t.id}" data-key="${key}" aria-pressed="${chosen.has(t.id)}" data-danger="${danger(t)}" ${other.has(t.id) ? 'data-other="1"' : ''}>
        <span class="rg-mark">${chosen.has(t.id) ? (key === 'badIds' ? '✕' : '✓') : ''}</span>
        <span class="rg-name">${esc(t.rawText)}${t.options.nm ? ' <small>Nightmare</small>' : ''}${t.options.rewards?.length ? ` <small>${esc(t.options.rewards.map(maps.rewardText).join(', '))}</small>` : ''}</span>
        ${other.has(t.id) ? `<small class="rg-also">${key === 'badIds' ? 'in Want' : 'in Avoid'}</small>` : ''}
      </button>`).join('') || '<div class="muted">No mod matches</div>'}</div>
    ${pager(list.length)}`;
}

const stepper = (group, key, label, value) => `<div class="rg-num"><span>${esc(label)}</span>
  <button class="chip btn" data-rg-step="${group}|${key}|-10">−10</button><button class="chip btn" data-rg-step="${group}|${key}|-1">−1</button>
  <b>${value ? `${esc(value)}%` : '–'}</b>
  <button class="chip btn" data-rg-step="${group}|${key}|1">+1</button><button class="chip btn" data-rg-step="${group}|${key}|10">+10</button>
  <button class="chip btn" data-rg-step="${group}|${key}|clear" ${value ? '' : 'disabled'}>Off</button></div>`;

function numbersHTML() {
  const s = settings.maps;
  return `<div class="rg-cols"><div class="rg-col"><h3>At least</h3>${YIELD.map(([k, l]) => stepper('map', k, l, s[k])).join('')}
      <button class="chip btn rg-wide" data-rg="any-yield" aria-pressed="${s.anyYield}">${s.anyYield ? 'Any one of these is enough' : 'All of these at once'}</button></div>
    <div class="rg-col"><h3>Quality at least</h3>${QUALITY.map(([k, l]) => stepper('quality', k, l, s.quality[k])).join('')}
      <button class="chip btn rg-wide" data-rg="any-quality" aria-pressed="${s.anyQuality}">${s.anyQuality ? 'Any quality type' : 'All of these at once'}</button>
      <button class="chip btn rg-wide" data-rg="optimize" aria-pressed="${s.optimizeQuant}">${s.optimizeQuant ? 'Rounded to 10s: shorter regex' : 'Exact numbers'}</button></div></div>`;
}

const tri = (key, label, v) => `<div class="rg-num"><span>${esc(label)}</span>
  ${[['off', 'Any'], ['inc', 'Only'], ['exc', 'Never']].map(([m, l]) => `<button class="chip btn" data-rg-tri="${key}|${m}" aria-pressed="${(!v.enabled && m === 'off') || (v.enabled && v.include && m === 'inc') || (v.enabled && !v.include && m === 'exc')}">${l}</button>`).join('')}</div>`;

function filtersHTML() {
  const s = settings.maps;
  const r = s.rarity;
  return `<div class="rg-cols"><div class="rg-col"><h3>Rarity</h3>
      <div class="rg-num"><span>Maps that are</span>${[['normal', 'Normal'], ['magic', 'Magic'], ['rare', 'Rare']].map(([k, l]) => `<button class="chip btn" data-rg-rarity="${k}" aria-pressed="${r[k]}">${l}</button>`).join('')}
        <button class="chip btn" data-rg="rarity-include" aria-pressed="${!r.include}">${r.include ? 'Keep these' : 'Skip these'}</button></div>
      ${tri('corrupted', 'Corrupted', s.corrupted)}${tri('unidentified', 'Unidentified', s.unidentified)}</div>
    <div class="rg-col"><h3>Map types</h3>${MAP_TYPES.map(([k, l]) => tri(`type.${k}`, l, s.mapTypes[k])).join('')}
      <button class="chip btn rg-wide" data-rg="types-in-regex" aria-pressed="${s.mapTypesInRegex}">${s.mapTypesInRegex ? 'Map types are in the regex' : 'Map types left out of the regex'}</button></div></div>`;
}

// Flask mod groups (poe.re's descriptions), with the best tier your item level can roll.
function flaskHTML(key) {
  const s = settings.flasks;
  const chosen = new Set(s[key]);
  const il = Number(s.ilevel) || 100;
  const list = flaskList(key);
  const shown = list.slice(page * perPage, (page + 1) * perPage);
  const max = key === 'selectedPrefix' ? 'onlyMaxPrefixTierMod' : 'onlyMaxSuffixTierMod';
  const n = (f) => flaskList(key, query, f).length;
  return `${searchBar('Search flask mods…', `<button class="chip btn" data-rg-flag="${max}" aria-pressed="${s[max]}">${s[max] ? 'Best tier only' : 'Any tier'}</button>`,
    chipsHTML([['all', 'All', n('all')], ['picked', 'Picked', chosen.size], ['rolls', `Rolls at ilvl ${il}`, n('rolls')]]))}
    <div class="rg-list">${shown.map((g) => {
      const best = g.mods.filter((m) => m.level <= il).sort((a, b) => b.level - a.level)[0];
      return `<button class="rg-row" data-rg-flask="${esc(g.description)}" data-key="${key}" aria-pressed="${chosen.has(g.description)}" ${g.minLevel > il ? 'data-out="1"' : ''}>
        <span class="rg-mark">${chosen.has(g.description) ? '✓' : ''}</span>
        <span class="rg-name">${esc(g.description)} <small>${best ? `${esc(best.name)} ${esc(best.value)} · ilvl ${best.level}` : `needs ilvl ${g.minLevel}`}</small></span>
      </button>`;
    }).join('') || '<div class="muted">No mod matches</div>'}</div>
    ${pager(list.length)}`;
}

function flaskOptionsHTML() {
  const s = settings.flasks;
  const flag = (k, on, off) => `<button class="chip btn rg-wide" data-rg-flag="${k}" aria-pressed="${s[k]}">${s[k] ? on : off}</button>`;
  return `<div class="rg-cols"><div class="rg-col"><h3>Flask</h3>${stepper('flask', 'ilevel', 'Item level', s.ilevel).replace('%</b>', '</b>')}</div>
    <div class="rg-col"><h3>Matching</h3>
      ${flag('matchBothPrefixAndSuffix', 'Needs a prefix and a suffix you picked', 'A prefix or a suffix is enough')}
      ${flag('matchOpenPrefixSuffix', 'An open prefix or suffix counts', 'Open affixes don\'t count')}
      ${flag('ignoreEffectTiers', 'Any tier of increased effect (Mageblood)', 'Increased effect by tier')}</div></div>`;
}

// ---- search: what the keyboard shows while you type -----------------------------------------------------

// The best matches for what's typed (the chosen ones first), and how many match in all.
function matches(text) {
  if (tool === 'maps') {
    const key = tab === 'want' ? 'goodIds' : 'badIds';
    const s = settings.maps;
    const all = mapList(key, text);
    const items = all.slice(0, 6).map((t) => ({ label: t.rawText, value: { pick: t.id, key },
      hint: s.badIds.includes(t.id) ? 'avoiding' : s.goodIds.includes(t.id) ? 'wanted' : t.options.nm ? 'nightmare' : '' }));
    return { items, note: text ? `${all.length} match` : '' };
  }
  const key = tab === 'suffix' ? 'selectedSuffix' : 'selectedPrefix';
  const all = flaskList(key, text);
  return { items: all.slice(0, 6).map((g) => ({ label: g.description, value: { pick: g.description, key }, hint: settings.flasks[key].includes(g.description) ? 'picked' : '' })),
    note: text ? `${all.length} match` : '' };
}

// A match tapped in the keyboard: picked as a tap on its row would.
function pick({ pick: id, key }) {
  if (tool === 'maps') {
    const m = settings.maps;
    m[key] = m[key].includes(id) ? m[key].filter((x) => x !== id) : [...m[key], id];
    const other = key === 'badIds' ? 'goodIds' : 'badIds';
    m[other] = m[other].filter((x) => x !== id);
  } else {
    const f = settings.flasks;
    f[key] = f[key].includes(id) ? f[key].filter((x) => x !== id) : [...f[key], id];
  }
}

// ---- taps -----------------------------------------------------------------------------------------------

async function onClick(e) {
  const b = e.target.closest('button');
  if (!b || !el.contains(b) || b.disabled) return;
  const d = b.dataset;
  const m = settings?.maps;
  const f = settings?.flasks;
  if (d.rgTool) { tool = d.rgTool; tab = tool === 'maps' ? 'avoid' : 'prefix'; page = 0; query = ''; filter = 'all'; }
  else if (d.rgTab) { tab = d.rgTab; page = 0; query = ''; filter = 'all'; }
  else if (d.rgFilter) { filter = filter === d.rgFilter ? 'all' : d.rgFilter; page = 0; }
  else if (d.rgPage) page += Number(d.rgPage);
  else if (d.rgMod) {
    const id = Number(d.rgMod);
    const list = m[d.key];
    m[d.key] = list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
    const other = d.key === 'badIds' ? 'goodIds' : 'badIds'; // a mod is avoided or wanted, not both
    m[other] = m[other].filter((x) => x !== id);
  } else if (d.rgFlask) {
    const list = f[d.key];
    f[d.key] = list.includes(d.rgFlask) ? list.filter((x) => x !== d.rgFlask) : [...list, d.rgFlask];
  } else if (d.rgStep) {
    const [group, key, step] = d.rgStep.split('|');
    const obj = group === 'quality' ? m.quality : group === 'flask' ? f : m;
    if (step === 'clear') obj[key] = group === 'flask' ? '85' : '';
    else obj[key] = String(Math.max(0, Math.min(group === 'flask' ? 100 : 999, (Number(obj[key]) || 0) + Number(step))) || '');
  } else if (d.rgTri) {
    const [key, mode] = d.rgTri.split('|');
    const v = key.startsWith('type.') ? m.mapTypes[key.slice(5)] : m[key];
    v.enabled = mode !== 'off';
    if (mode !== 'off') v.include = mode === 'inc';
  } else if (d.rgRarity) m.rarity[d.rgRarity] = !m.rarity[d.rgRarity];
  else if (d.rgFlag) f[d.rgFlag] = !f[d.rgFlag];
  else if (d.rg === 'rarity-include') m.rarity.include = !m.rarity.include;
  else if (d.rg === 'all-good') m.allGoodMods = !m.allGoodMods;
  else if (d.rg === 'any-yield') m.anyYield = !m.anyYield;
  else if (d.rg === 'any-quality') m.anyQuality = !m.anyQuality;
  else if (d.rg === 'optimize') { m.optimizeQuant = !m.optimizeQuant; m.optimizePacksize = m.optimizeQuant; m.optimizeQuality = m.optimizeQuant; }
  else if (d.rg === 'types-in-regex') m.mapTypesInRegex = !m.mapTypesInRegex;
  else if (d.rg === 'search') {
    // The keyboard covers the list, so it shows the matches itself: tap one to pick it.
    const r = await api.keyboard({ title: 'Search', value: query, wide: true, suggest: matches, live: (v) => { query = v; page = 0; draw(); } });
    if (r && typeof r === 'object') { pick(r); }
    else if (r !== null) { query = r; page = 0; }
  } else if (d.rg === 'clear-search') { query = ''; page = 0; }
  else if (d.rg === 'reset') {
    if (tool === 'maps' && maps) settings.maps = structuredClone(maps.defaults);
    else if (tool === 'flasks') settings.flasks = structuredClone(flasks.defaults);
  } else if (d.rg === 'paste') { api.paste(result(), tool === 'maps' ? 'Maps' : 'Flasks'); return; }
  else if (d.rg === 'save') { api.save({ text: result(), page: tool }); return; }
  else return;
  keep();
  draw();
}
