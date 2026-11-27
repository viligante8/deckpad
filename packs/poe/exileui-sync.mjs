// Copies what the PoE pack uses from Exile-UI (github.com/Lailloken/Exile-UI, MIT) into exileui/: its data
// files and images, unchanged, with an index the pages read. Run after updating the checkout:
//
//   node packs/poe/exileui-sync.mjs          (EXILEUI_DIR=… for another checkout)
//
// Act-Decoder zone layouts (img/GUI/act-decoder/zones, "zones 2" for PoE 2): for each area id, its layout
// starts ("<area> N.jpg", matched against the minimap), each start's full layout parts ("<area> N_M.jpg"),
// and its instruction cards ("x.jpg" before choosing, "x_x.jpg" after).

import { execFileSync } from 'node:child_process';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const EUI = path.resolve(process.env.EXILEUI_DIR ?? path.join(os.homedir(), 'dev', 'Exile-UI'));
const OUT = path.join(here, 'exileui');
if (!fs.existsSync(path.join(EUI, 'Exile UI.ahk'))) throw new Error(`No Exile-UI checkout at ${EUI} (set EXILEUI_DIR)`);
const git = (...a) => execFileSync('git', ['-C', EUI, ...a], { encoding: 'utf8' }).trim();

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

// ---- zone layouts ---------------------------------------------------------------------------------
const zones = {};
for (const [game, dir] of [['poe1', 'zones'], ['poe2', 'zones 2']]) {
  const src = path.join(EUI, 'img', 'GUI', 'act-decoder', dir);
  // Exile-UI's own list of current files (anything else in the folder is stale, its loader deletes it).
  const listed = JSON.parse(fs.readFileSync(path.join(EUI, 'img', 'GUI', 'act-decoder', `file-list${game === 'poe2' ? ' 2' : ''}.json`), 'utf8'));
  const dst = path.join(OUT, 'zones', game);
  fs.mkdirSync(dst, { recursive: true });
  const areas = {};
  for (const file of Object.keys(listed).sort()) {
    const m = /^(\S+) (.+)\.jpg$/.exec(file);
    if (!m || !fs.existsSync(path.join(src, file))) continue;
    fs.copyFileSync(path.join(src, file), path.join(dst, file));
    const [, area, name] = m;
    const a = (areas[area] ??= { starts: [], parts: {}, notes: [], partNotes: [] });
    if (name === 'x') a.notes.push(file);
    else if (name === 'x_x') a.partNotes.push(file);
    else if (/^\d+$/.test(name)) a.starts.push({ id: name, file });
    else if (/^\d+_\d+$/.test(name)) (a.parts[name.split('_')[0]] ??= []).push(file);
  }
  for (const a of Object.values(areas)) {
    a.starts.sort((x, y) => x.id - y.id);
    for (const k of Object.keys(a.parts)) a.parts[k].sort((x, y) => x.localeCompare(y, 'en', { numeric: true }));
  }
  zones[game] = areas;
  for (const extra of ['explanation.jpg']) if (fs.existsSync(path.join(src, extra))) fs.copyFileSync(path.join(src, extra), path.join(dst, extra));
}
fs.writeFileSync(path.join(OUT, 'zones.json'), JSON.stringify(zones));

// ---- map tracking: what its map tracker reads from the log ----------------------------------------------
// The strings (data/english/client.txt, key = "value" lines; a key may repeat), and from its map tracker
// (modules/map tracker.ahk): which mechanics it finds in dialogue (type 1; type 2 are screen checks), and
// which side areas count as content of the map you're running.
const lang = {};
for (const line of fs.readFileSync(path.join(EUI, 'data', 'english', 'client.txt'), 'utf8').split(/\r?\n/)) {
  const m = /^\s*([a-z0-9_][a-z0-9_ '-]*?)\s*=\s*"(.*)"/i.exec(line.replace(/\s;##.*$/, ''));
  if (m) (lang[m[1]] ??= []).push(m[2].replace(/""/g, '"'));
}
const tracker = fs.readFileSync(path.join(EUI, 'modules', 'map tracker.ahk'), 'utf8');
const mech = [...tracker.matchAll(/"mechanics": (\{[^}]*\})/g)].map((m) => JSON.parse(m[1]));
if (mech.length < 2) throw new Error('map tracker.ahk: mechanics list not found (Exile-UI changed?)');
const sideSrc = /side_areas := \{(.*)\}/.exec(tracker)?.[1];
if (!sideSrc) throw new Error('map tracker.ahk: side_areas not found (Exile-UI changed?)');
const side = { poe1: {}, poe2: {} };
for (const m of sideSrc.matchAll(/"([^"]+)": (?:\(vars\.poe_version \? "([^"]+)" : "([^"]+)"\)|"([^"]+)")/g)) {
  side.poe2[m[1]] = m[2] ?? m[4];
  side.poe1[m[1]] = m[3] ?? m[4];
}
const skip = /LLK_PatternMatch\(vars\.log\.areaID, "", \[([^\]]+)\]/.exec(tracker.slice(tracker.indexOf('Maptracker_ParseDialogue(line)')))?.[1];
const patterns = (name, game) => lang[`log_${name}${name === 'expedition' && game === 'poe2' ? '2' : ''}`] ?? [];
const mapping = {};
for (const [game, mechanics] of [['poe1', mech[0]], ['poe2', mech[1]]]) {
  const dialogue = {};
  for (const [name, type] of Object.entries(mechanics)) if (type === 1 && patterns(name, game).length) dialogue[name] = patterns(name, game);
  mapping[game] = { dialogue, sideAreas: side[game], skipAreas: JSON.parse(`[${skip ?? ''}]`) };
}
mapping.killed = lang.log_killed?.[0] ?? null;      // "You have killed # monsters", the /kills answer
fs.writeFileSync(path.join(OUT, 'mapping.json'), JSON.stringify(mapping, null, 1));
fs.mkdirSync(path.join(OUT, 'icons'), { recursive: true });
for (const f of fs.readdirSync(path.join(EUI, 'img', 'GUI', 'mapping tracker'))) {
  if (f.endsWith('.png')) fs.copyFileSync(path.join(EUI, 'img', 'GUI', 'mapping tracker', f), path.join(OUT, 'icons', f));
}

// ---- map-info: its map mod list (data/english/map-info.txt, "map-info 2.txt" for PoE 2), loaded the way its
// DB_Load("mapinfo") does: [section] = the mod's text with "# " and " #" removed (lines joined with |),
// then type / text / ID lines; [mod types], [Map Names] (short names) and the expedition lists.
const mapinfo = {};
for (const [game, file] of [['poe1', 'map-info.txt'], ['poe2', 'map-info 2.txt']]) {
  const db = { localization: {}, mods: {}, types: [], expeditionAreas: [], expeditionGroups: {} };
  let section = null;
  for (const raw of fs.readFileSync(path.join(EUI, 'data', 'english', file), 'utf8').replace(/\t/g, '').split(/\r?\n/)) {
    if (raw.startsWith('[')) section = raw.slice(1, raw.indexOf(']')).replaceAll('# ', '').replaceAll(' #', '');
    if (!raw || raw.startsWith(';') || raw.startsWith('[')) continue;
    const line = raw.includes(';##') ? raw.slice(0, raw.indexOf(';##')) : raw;
    const eq = line.indexOf('=');
    const key = eq >= 0 ? line.slice(0, eq) : '';
    const val = eq >= 0 ? line.slice(eq + 1) : '';
    if (section === 'Map Names' && eq >= 0) db.localization[key] = val;
    else if (section === 'mod types') db.types.push(line.trim());
    else if (section === 'expedition areas') db.expeditionAreas.push(line.trim());
    else if (section === 'expedition groups') db.expeditionGroups[key.trim()] = val.trim();
    else if (['type', 'text', 'ID'].includes(key.trim())) (db.mods[section] ??= {})[key.trim().toLowerCase()] = val.trim();
  }
  mapinfo[game] = db;
}
mapinfo.lang = Object.fromEntries(['items_prefix', 'items_suffix', 'items_rareonly', 'items_deliriumreward', 'items_maptier', 'items_mapquantity',
  'items_maprarity', 'items_mappacksize', 'items_mapatlasdrops', 'items_mapmaps', 'items_mapcurrency', 'items_mapthreads', 'items_mapname'].map((k) => [k, lang[k] ?? []]));
fs.writeFileSync(path.join(OUT, 'mapinfo.json'), JSON.stringify(mapinfo));

// ---- reference data: Betrayal (rewards per member and division: [normal, ruthless]) and timeless jewels
// (its seed explorer: per jewel a CSV with one row per seed and one column per notable, each cell an index
// into that jewel's "_decoder"; "sockets" lists the notables around each jewel socket). The CSVs are
// gzipped here (25 MB raw); the page unpacks the one it needs.
for (const f of ['Betrayal.json', 'timeless jewels.json']) fs.copyFileSync(path.join(EUI, 'data', 'english', f), path.join(OUT, f.replace(' ', '-').toLowerCase()));
fs.mkdirSync(path.join(OUT, 'legion'), { recursive: true });
for (const f of fs.readdirSync(path.join(EUI, 'data', 'global'))) {
  const m = /^\[legion\] (.+)\.csv$/.exec(f);
  if (m) fs.writeFileSync(path.join(OUT, 'legion', `${m[1].replace(/ /g, '-')}.csv.gz`), zlib.gzipSync(fs.readFileSync(path.join(EUI, 'data', 'global', f)), { level: 9 }));
}
const seeds = {};
for (const [k, v] of Object.entries(lang)) if (k.startsWith('seed_') && k !== 'seed_conquerors') seeds[k.slice(5)] = v;
fs.writeFileSync(path.join(OUT, 'legion', 'leaders.json'), JSON.stringify(seeds));

// ---- search strings: the defaults it writes on first start (modules/search-strings.ahk), per game
const searches = { poe1: {}, poe2: {} };
const ss = fs.readFileSync(path.join(EUI, 'modules', 'search-strings.ahk'), 'utf8');
for (const m of ss.matchAll(/IniWrite, "([^"]*)", ini\\search-strings\.ini, ([^,]+), ([^\n]+)/g)) {
  (searches.poe1[m[2].trim()] ??= []).push({ name: m[3].trim().replace(/^\d+-/, ''), text: `"${m[1]}"` });
}
fs.writeFileSync(path.join(OUT, 'searches.json'), JSON.stringify(searches));

// ---- leveling guide (its act-tracker): the default guides (PoE 2 now; PoE 1 for later), the areas with their
// recommended levels, and the icons the guides use ((img:name) → leveling/name.png)
fs.mkdirSync(path.join(OUT, 'leveling'), { recursive: true });
for (const [f, to] of [['[leveltracker] default guide 2.json', 'guide-poe2.json'], ['[leveltracker] areas 2.json', 'areas-poe2.json'],
  ['[leveltracker] default guide.json', 'guide-poe1.json'], ['[leveltracker] areas.json', 'areas-poe1.json']]) {
  fs.copyFileSync(path.join(EUI, 'data', 'english', f), path.join(OUT, 'leveling', to));
}
for (const f of fs.readdirSync(path.join(EUI, 'img', 'GUI', 'leveling tracker'))) {
  if (f.endsWith('.png')) fs.copyFileSync(path.join(EUI, 'img', 'GUI', 'leveling tracker', f), path.join(OUT, 'leveling', f));
}
const ui = {}; // its UI strings (data/english/UI.txt), where the guide's keywords are
for (const line of fs.readFileSync(path.join(EUI, 'data', 'english', 'UI.txt'), 'utf8').split(/\r?\n/)) {
  const m = /^\s*([a-z0-9_][a-z0-9_ '-]*?)\s*=\s*"(.*)"/i.exec(line.replace(/\s;##.*$/, ''));
  if (m) (ui[m[1]] ??= []).push(m[2]);
}
const guideWords = Object.fromEntries(['lvltracker_format_kill', 'lvltracker_format_optional', 'lvltracker_format_league', 'lvltracker_format_twink'].map((k) => [k.replace('lvltracker_format_', ''), ui[k]?.[0] ?? null]));
fs.writeFileSync(path.join(OUT, 'leveling', 'words.json'), JSON.stringify(guideWords));

fs.copyFileSync(path.join(EUI, 'LICENSE.md'), path.join(OUT, 'LICENSE.md'));
fs.writeFileSync(path.join(OUT, 'VERSION'), `Exile-UI ${git('rev-parse', 'HEAD')} ${git('log', '-1', '--format=%cs')}\n`);
const count = (g) => Object.keys(zones[g]).length;
console.log(`exileui/: zone layouts for ${count('poe1')} PoE 1 and ${count('poe2')} PoE 2 areas; map tracking: ${Object.keys(mapping.poe1.dialogue).join(', ')} (PoE 1), ${Object.keys(mapping.poe2.dialogue).join(', ')} (PoE 2)`);
