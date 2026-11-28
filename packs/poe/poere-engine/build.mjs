// poe.re (https://poe.re, veiset/poe.re, AGPL-3.0) for the Deck: its own app, built unchanged from your
// checkout, to be served by the hub inside the pack's Regex tool (tools.js, regex.js). Two things differ
// from poe.re's own build, both made in memory by the plugin below (no file of poe.re's is written), and
// its data comes through the hub (VITE_DATA_URL, its own setting):
//   - the router's basename, since the hub serves it under /packs/<pack>/poere/
//   - a hook on its Copy button (navigator.clipboard.writeText, which an http origin like the hub's
//     doesn't even have): the regex goes to the pack, which saves it and pastes it into the game
// The output is gitignored and never committed: DeckPad doesn't distribute poe.re, you build it here.
//
//   cd packs/poe/poere-engine && node build.mjs                 PoE 1 → packs/poe/poere
//   GAME=poe2 node build.mjs                                    PoE 2 → packs/poe2/poere
//   POERE_DIR=~/dev/poe-vendor-string (default)                 run `corepack pnpm install` there first

import { existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const game = process.env.GAME === 'poe2' ? 'poe2' : 'poe';
const pack = game === 'poe2' ? 'poe2' : 'poe';
const dir = (process.env.POERE_DIR || path.join(homedir(), 'dev', 'poe-vendor-string')).replace(/^~/, homedir());
const out = path.resolve(here, '..', '..', pack, 'poere');
const base = `/packs/${pack}/poere/`;

const vitePath = path.join(dir, 'node_modules', 'vite', 'dist', 'node', 'index.js');
if (!existsSync(vitePath)) throw new Error(`no vite in ${dir}: run \`corepack pnpm install\` there first`);
const { build } = await import(pathToFileURL(vitePath).href);

// Its Copy (and auto-copy) hands the regex to the pack, with the page it came from; the page's own
// "copied" state follows as on poe.re.
const HOOK = `
{
  const send = (text) => {
    try { window.parent.postMessage({ deckpad: 'regex', text: String(text), page: location.pathname.slice(${JSON.stringify(base.length)}).split('/')[0] || '' }, '*'); } catch {}
    return Promise.resolve();
  };
  if (navigator.clipboard) navigator.clipboard.writeText = send;
  else Object.defineProperty(navigator, 'clipboard', { value: { writeText: send, readText: () => Promise.resolve('') }, configurable: true });
}
`;

const entry = path.join(dir, game, 'src', 'index.tsx');
const deckpad = {
  name: 'deckpad',
  enforce: 'pre',
  transform(code, id) {
    if (path.resolve(id.split('?')[0]) !== entry) return null;
    if (!code.includes('<BrowserRouter>')) throw new Error(`poe.re's ${game}/src/index.tsx changed: no <BrowserRouter> to give a basename`);
    return HOOK + code.replace('<BrowserRouter>', `<BrowserRouter basename=${JSON.stringify(base.replace(/\/$/, ''))}>`);
  },
};

process.chdir(dir); // its config's root ('poe') is relative to the checkout
// Its game data through the hub (host/poeredata.go): data.poe.re only lets poe.re's own sites read it from a
// browser. VITE_DATA_URL is poe.re's own setting for where its data is.
process.env.VITE_DATA_URL = '/poere-data';
process.env.VITE_CONFIG_NATIVE_IGNORE_WARNING ??= 'true';
await build({
  configFile: path.join(dir, `vite.config.${game}.ts`),
  base,
  plugins: [deckpad],
  logLevel: 'warn',
  build: { outDir: out, emptyOutDir: true },
});
writeFileSync(path.join(out, 'DECKPAD.txt'), `poe.re (${game}), built ${new Date().toISOString()} from ${dir}\nAGPL-3.0: https://github.com/veiset/poe.re\nNot part of DeckPad's sources; rebuild with packs/poe/poere-engine/build.mjs.\n`);
console.log(`poe.re (${game}) → ${out}`);
