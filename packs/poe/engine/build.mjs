// Builds ../apt/: Awakened PoE Trade's own TypeScript bundled into apt.js, and its data with the index
// files its build makes. Run after updating the Awakened PoE Trade checkout:
//
//   cd packs/poe/engine && npm install && npm run build          (APT_DIR=… for another checkout)
//
// Built with APT's own toolchain (Vite, its Vue plugin, Tailwind with its config), so its components come
// with their templates and CSS. Only IPC.ts (its Electron link) is replaced (shims/IPC.ts), and
// DeckHost.vue stands in for its overlay window.

import { build as viteBuild } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from 'tailwindcss'
import tailwindNesting from 'tailwindcss/nesting/index.js'
import autoprefixer from 'autoprefixer'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const APT = path.resolve(process.env.APT_DIR ?? path.join(os.homedir(), 'dev', 'awakened-poe-trade'))
const SRC = path.join(APT, 'renderer', 'src')
// Exiled Exchange 2 (Awakened PoE Trade's PoE 2 fork) builds the same way, into the poe2 pack:
//   APT_DIR=~/dev/Exiled-Exchange-2 OUT_DIR=../../poe2/apt npm run build
const OUT = path.resolve(here, process.env.OUT_DIR ?? path.join('..', 'apt'))
const LANGS = ['en'] // the pack's language; APT ships ru, cmn-Hant, ko as well

if (!fs.existsSync(SRC)) throw new Error(`No Awakened PoE Trade checkout at ${APT} (set APT_DIR)`)
const commit = execFileSync('git', ['-C', APT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const APP = /exiled-exchange/i.test(APT) ? 'Exiled Exchange 2' : 'Awakened PoE Trade'
const date = execFileSync('git', ['-C', APT, 'log', '-1', '--format=%cs'], { encoding: 'utf8' }).trim()

fs.rmSync(OUT, { recursive: true, force: true })
fs.mkdirSync(path.join(OUT, 'data'), { recursive: true })

// ---- data: APT's files, plus the index files its make-index-files.mjs writes ---------------------
{
  const stage = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'apt-data-'))) // the script compares its own path
  fs.cpSync(path.join(APT, 'renderer', 'public', 'data'), path.join(stage, 'public', 'data'), { recursive: true })
  // make-index-files.mjs reads and writes ../../public/data from where it sits, and imports
  // @sindresorhus/fnv1a: run a copy at src/assets/ in the stage, with our node_modules beside it.
  fs.mkdirSync(path.join(stage, 'src', 'assets'), { recursive: true })
  fs.copyFileSync(path.join(SRC, 'assets', 'make-index-files.mjs'), path.join(stage, 'src', 'assets', 'make-index-files.mjs'))
  fs.symlinkSync(path.join(here, 'node_modules'), path.join(stage, 'node_modules'))
  execFileSync(process.execPath, [path.join(stage, 'src', 'assets', 'make-index-files.mjs')], { cwd: stage, stdio: 'inherit' })
  for (const f of ['item-drop.json', 'patrons.json']) fs.copyFileSync(path.join(stage, 'public', 'data', f), path.join(OUT, 'data', f))
  for (const lang of LANGS) fs.cpSync(path.join(stage, 'public', 'data', lang), path.join(OUT, 'data', lang), { recursive: true })
  fs.rmSync(stage, { recursive: true, force: true })
}

// ---- code and styles: Vite with APT's own plugins (Vue SFCs, Tailwind, CSS modules) ------------------
const require = createRequire(import.meta.url)
// (CommonJS; Exiled Exchange 2's package says "type": "module", so load a .cjs copy)
const twCopy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'apt-tw-')), 'tailwind.config.cjs')
fs.copyFileSync(path.join(APT, 'renderer', 'tailwind.config.js'), twCopy)
const tailwindConfig = require(twCopy)
const IPC_SHIM = path.join(here, 'shims', 'IPC.ts')
const DECK_GRAYS = {
  100: '#f5f1e8', 200: '#ebe6da', 300: '#c9cbc9', 400: '#aab0b5', 500: '#7f878e',
  600: '#4d5862', 700: '#222a32', 800: '#11151a', 900: '#0b0d10',
}

await viteBuild({
  configFile: false,
  root: here,
  logLevel: 'error', // the /images/ URLs warn by design
  plugins: [
    {
      name: 'apt-deck',
      enforce: 'pre',
      async resolveId (source, importer) {
        // APT's IPC module, however it's imported (the alias, an absolute path, ./IPC from its folder)
        const bg = path.join(SRC, 'web', 'background')
        const target = source.startsWith('.') && importer ? path.resolve(path.dirname(importer), source) : source
        if (target.replace(/\.ts$/, '') === path.join(bg, 'IPC') || source === '@/web/background/IPC') return IPC_SHIM
        // APT's checkout has no node_modules: its package imports resolve from ours.
        if (importer?.startsWith(APT) && /^[a-z@][^:]*$/i.test(source) && !source.startsWith('@/') && !source.startsWith('@ipc/')) {
          return this.resolve(source, path.join(here, 'entry.ts'), { skipSelf: true })
        }
        return null
      },
      // A Deck template for an APT component: templates/<path under renderer/src>.html replaces the
      // component's <template>; its script (the logic) and styles stay APT's.
      load (id) {
        if (!id.startsWith(SRC) || !id.endsWith('.vue')) return null
        const override = path.join(here, 'templates', path.relative(SRC, id).replace(/\.vue$/, '.html'))
        if (!fs.existsSync(override)) return null
        const source = fs.readFileSync(id, 'utf8')
        const start = source.search(/^<template>/m)
        const end = source.lastIndexOf('\n</template>') + '\n</template>'.length
        if (start < 0 || end < start) throw new Error(`no <template> in ${id}`)
        return source.slice(0, start) + `<template>\n${fs.readFileSync(override, 'utf8')}\n</template>` + source.slice(end)
      },
      transform (code, id) {
        // APT finds its data under Vite's base URL; on the Deck that's the pack's apt/ folder, known at runtime.
        if (id.startsWith(SRC) && code.includes('import.meta.env.BASE_URL')) return code.replaceAll('import.meta.env.BASE_URL', 'globalThis.__APT_BASE__')
        return null
      },
    },
    // Absolute URLs (/images/…) are APT's public files: left as URLs, copied below.
    vue({ template: { compilerOptions: { isCustomElement: (tag) => tag === 'webview' }, transformAssetUrls: { includeAbsolute: false } } }),
  ],
  resolve: {
    alias: [
      { find: /^@\/web\/background\/IPC(\.ts)?$/, replacement: IPC_SHIM },
      { find: /^@\//, replacement: `${SRC}/` },
      { find: /^@ipc\//, replacement: `${path.join(APT, 'ipc')}/` },
      // CSS @imports of packages (App.vue's global styles)
      { find: /^@fortawesome\//, replacement: `${path.join(here, 'node_modules', '@fortawesome')}/` },
      { find: /^animate\.css\//, replacement: `${path.join(here, 'node_modules', 'animate.css')}/` },
    ],
  },
  css: {
    // Readable CSS-module names (apt-FilterModifier-checkbox, not a hash), so deck.css can restyle them.
    modules: {
      generateScopedName: (local, filename) => `apt-${path.basename(filename.split('?')[0], '.vue')}-${local}`,
    },
    postcss: {
      plugins: [
        tailwindNesting(),
        tailwindcss({
          ...tailwindConfig,
          content: [`${SRC}/**/*.{ts,vue}`, `${here}/*.vue`, `${here}/templates/**/*.html`],
          // APT's cool greys become the pack's warm dark palette (see ../style.css), so it looks like one app.
          theme: { ...tailwindConfig.theme, colors: { ...tailwindConfig.theme.colors, gray: DECK_GRAYS } },
        }),
        autoprefixer(),
      ],
    },
  },
  define: {
    __VUE_OPTIONS_API__: 'true',
    __VUE_PROD_DEVTOOLS__: 'false',
    __VUE_I18N_FULL_INSTALL__: 'true',
    __VUE_I18N_LEGACY_API__: 'false',
    __INTLIFY_PROD_DEVTOOLS__: 'false',
    'process.env.NODE_ENV': '"production"',
  },
  build: {
    target: 'chrome101',
    outDir: OUT,
    emptyOutDir: false,
    assetsInlineLimit: 0,
    cssCodeSplit: false,
    minify: true,
    sourcemap: false,
    lib: { entry: path.join(here, 'entry.ts'), formats: ['es'], fileName: () => 'apt.js' },
    rollupOptions: { output: { assetFileNames: 'assets/[name][extname]', banner: `// ${APP} ${commit.slice(0, 10)} (${date}), MIT: see LICENSE. Built by packs/poe/engine/build.mjs; do not edit.` } },
  },
})

// APT's public images: the page is /packs/poe/, the stylesheet /packs/poe/apt/assets/apt.css.
fs.cpSync(path.join(APT, 'renderer', 'public', 'images'), path.join(OUT, 'images'), { recursive: true })
fs.renameSync(path.join(OUT, 'assets', 'style.css'), path.join(OUT, 'assets', 'apt.css'))
const rewrite = (f, from, to) => fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(from, to))
rewrite(path.join(OUT, 'apt.js'), /(["'`])\/images\//g, '$1./apt/images/')
rewrite(path.join(OUT, 'assets', 'apt.css'), /url\((["']?)\/images\//g, 'url($1../images/')
fs.copyFileSync(path.join(APT, 'LICENSE'), path.join(OUT, 'LICENSE'))
fs.writeFileSync(path.join(OUT, 'VERSION'), `${path.basename(APT)} ${commit} ${date}\n`)
const kb = (f) => (fs.statSync(path.join(OUT, f)).size / 1024).toFixed(0)
console.log(`apt/apt.js ${kb('apt.js')} KB, apt.css ${kb('assets/apt.css')} KB, from ${APP} ${commit.slice(0, 10)} (${date})`)
