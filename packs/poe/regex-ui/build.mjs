// Builds engine.ts with poe.re's own code from your checkout into ../regexui/engine.js (gitignored: it's
// poe.re's code, AGPL-3.0, and DeckPad doesn't distribute it). Its game data is read through the hub
// (VITE_DATA_URL, poe.re's own setting; host/poeredata.go).
//
//   node packs/poe/regex-ui/build.mjs        POERE_DIR=~/dev/poe-vendor-string (default; `corepack pnpm install` there first)

import { existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = (process.env.POERE_DIR || path.join(homedir(), 'dev', 'poe-vendor-string')).replace(/^~/, homedir());
const out = path.resolve(here, '..', 'regexui');
const vitePath = path.join(dir, 'node_modules', 'vite', 'dist', 'node', 'index.js');
if (!existsSync(vitePath)) throw new Error(`no vite in ${dir}: run \`corepack pnpm install\` there first`);
const { build } = await import(pathToFileURL(vitePath).href);

process.env.VITE_DATA_URL = '/poere-data';
await build({
  configFile: false,
  root: dir,
  envDir: dir,
  logLevel: 'warn',
  resolve: {
    alias: {
      '@shared': path.join(dir, 'shared'),
      '@poe': path.join(dir, 'poe', 'src'),
      '@poe2': path.join(dir, 'poe2', 'src'),
    },
  },
  build: {
    outDir: out,
    emptyOutDir: true,
    lib: { entry: path.join(here, 'engine.ts'), formats: ['es'], fileName: () => 'engine.js' },
  },
});
writeFileSync(path.join(out, 'DECKPAD.txt'), `poe.re's regex logic (AGPL-3.0, https://github.com/veiset/poe.re), built ${new Date().toISOString()} from ${dir}\nby packs/poe/regex-ui/build.mjs. Not part of DeckPad's sources.\n`);
console.log(`regex engine → ${out}`);
