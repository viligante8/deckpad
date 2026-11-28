// Builds ../leveling/: exile-leveling's own code (its route, PoB import, gem and tree state, components and
// data) with a Deck layout (deck/), for the PoE pack's Leveling tab. Run after updating the checkout:
//
//   cd packs/poe/leveling-engine && npm install && npm run build        (EL_DIR=… for another checkout)
//
// Only the passive-tree data is generated here, the way exile-leveling's own seeding does it
// (seeding/src/build-tree: buildSkillTree on GGG's skilltree-export, from its pinned URLs), for the
// newest TREE_VERSIONS versions; downloads are cached in .cache/.

import { build as viteBuild } from 'vite'
import react from '@vitejs/plugin-react'
import { build as esbuild } from 'esbuild'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const EL = path.resolve(process.env.EL_DIR ?? path.join(os.homedir(), 'dev', 'exile-leveling'))
const WEB = path.join(EL, 'web')
const OUT = path.resolve(here, '..', 'leveling')
const TREE_VERSIONS = Number(process.env.TREE_VERSIONS ?? 3)

if (!fs.existsSync(path.join(WEB, 'src'))) throw new Error(`No exile-leveling checkout at ${EL} (set EL_DIR)`)
const git = (...a) => execFileSync('git', ['-C', EL, ...a], { encoding: 'utf8' }).trim()
const commit = git('rev-parse', 'HEAD')
const date = git('log', '-1', '--format=%cs')

// ---- passive trees: exile-leveling's buildSkillTree, newest versions only ------------------------------
{
  const urls = {}
  const src = fs.readFileSync(path.join(EL, 'seeding', 'src', 'build-tree', 'index.ts'), 'utf8')
  for (const m of src.matchAll(/"(\d+_\d+)"\s*:\s*"(https:[^"]+)"/g)) urls[m[1]] = m[2]
  const versions = Object.keys(urls).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).slice(-TREE_VERSIONS)
  if (!versions.length) throw new Error('no tree versions in seeding/src/build-tree/index.ts')

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'el-tree-'))
  const treeJs = path.join(stage, 'tree.mjs')
  await esbuild({ entryPoints: [path.join(EL, 'seeding', 'src', 'build-tree', 'tree.ts')], bundle: true, platform: 'node', format: 'esm', outfile: treeJs, logLevel: 'error' })
  const { buildSkillTree } = await import(pathToFileURL(treeJs).href)

  const cache = path.join(here, '.cache')
  const treeDir = path.join(EL, 'common', 'data', 'tree') // exile-leveling's own (gitignored) seed output
  fs.mkdirSync(cache, { recursive: true })
  fs.mkdirSync(treeDir, { recursive: true })
  for (const f of fs.readdirSync(treeDir)) if (f.endsWith('.json') && !versions.includes(f.slice(0, -5))) fs.rmSync(path.join(treeDir, f))
  for (const v of versions) {
    const raw = path.join(cache, `${v}-${urls[v].split('/').at(-2).slice(0, 12)}.json`)
    if (!fs.existsSync(raw)) {
      console.log(`fetching the ${v} passive tree (GGG skilltree-export)`)
      const r = await fetch(urls[v])
      if (!r.ok) throw new Error(`${urls[v]}: ${r.status}`)
      fs.writeFileSync(raw, await r.text())
    }
    const export_ = JSON.parse(fs.readFileSync(raw, 'utf8'))
    const tree = buildSkillTree(export_)
    // The nodes next to each class's start (buildSkillTree leaves the starts out): where the Deck's tree
    // (deck/DeckTree.tsx) begins counting your next points. Keyed by classStartIndex, the class byte of a tree link.
    tree.deckStarts = {}
    for (const n of Object.values(export_.nodes)) {
      if (typeof n.classStartIndex !== 'number') continue
      tree.deckStarts[n.classStartIndex] = [...(n.out ?? []), ...(n.in ?? [])].map(String).filter((id) => tree.graphs[tree.graphIndex].nodes[id])
    }
    fs.writeFileSync(path.join(treeDir, `${v}.json`), JSON.stringify(tree))
  }
  fs.rmSync(stage, { recursive: true, force: true })
  console.log(`passive trees: ${versions.join(', ')}`)
}

// ---- code: Vite with exile-leveling's web/ as the root (its globs are relative to it) ---------------------
fs.rmSync(OUT, { recursive: true, force: true })
await viteBuild({
  configFile: false,
  root: WEB,
  base: './',
  publicDir: false, // its favicons and PWA files aren't needed in a frame
  logLevel: 'warn',
  plugins: [
    {
      name: 'el-deck',
      enforce: 'pre',
      async resolveId (source, importer) {
        if (source === 'common') return path.join(EL, 'common', 'src', 'index.ts')
        // The checkout has no node_modules: package imports resolve from ours.
        if (importer && (importer.startsWith(EL) || importer.startsWith(here)) && /^[a-z@][^:]*$/i.test(source) && !source.startsWith('@el/')) {
          return this.resolve(source, path.join(here, 'deck', 'main.tsx'), { skipSelf: true })
        }
        return null
      },
    },
    react(),
  ],
  resolve: { alias: [{ find: /^@el\//, replacement: `${path.join(WEB, 'src')}/` }] },
  css: {
    // Readable CSS-module names (el-TaskList-listItem), so deck/deck.css can restyle them.
    modules: { generateScopedName: (local, filename) => `el-${path.basename(path.dirname(filename.split('?')[0]))}-${local}` },
  },
  define: { 'process.env.NODE_ENV': '"production"' },
  build: {
    target: 'chrome101',
    outDir: OUT,
    emptyOutDir: true,
    assetsInlineLimit: 0,
    cssCodeSplit: false,
    sourcemap: false,
    rollupOptions: {
      input: { leveling: path.join(here, 'deck', 'main.tsx'), tree: path.join(here, 'deck', 'tree.tsx') },
      output: {
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name]-[hash].js',
        assetFileNames: 'assets/[name][extname]',
        banner: (chunk) => chunk.isEntry ? `// exile-leveling ${commit.slice(0, 10)} (${date}), MIT: see LICENSE. Built by packs/poe/leveling-engine/build.mjs; do not edit.` : '',
      },
    },
  },
})

// One stylesheet for both entries (cssCodeSplit off): the leveling frame's and the tree frame's.
fs.renameSync(path.join(OUT, 'assets', 'style.css'), path.join(OUT, 'assets', 'leveling.css'))
fs.copyFileSync(path.join(EL, 'LICENSE'), path.join(OUT, 'LICENSE'))
fs.writeFileSync(path.join(OUT, 'VERSION'), `exile-leveling ${commit} ${date}\n`)
let total = 0
const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else total += fs.statSync(p).size } }
walk(OUT)
console.log(`leveling/ ${(total / 1024 / 1024).toFixed(1)} MB, from exile-leveling ${commit.slice(0, 10)} (${date}): ${fs.readdirSync(path.join(OUT, 'assets')).filter((f) => f.endsWith('.css')).join(', ')}`)
