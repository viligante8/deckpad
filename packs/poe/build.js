// Your build (the guide you follow, usually with trees and skill sets by level): one per game, shared by
// every tab that works from it. The Character tab calculates it (Guide, and Me inside it), the Leveling tab
// follows it. Picking a build anywhere (the Character tab's Builds…, the Leveling tab, a copied link)
// changes it everywhere.
//
//   {title, file: {root, path, host}}   a PoB file on the gaming PC (pack.json "files")
//   {title, code}                       a PoB code or a link PoB imports from (pobb.in, maxroll, poe.ninja…)

import { deck } from '/sdk/deckpad.js';
import * as pob from './pob.js';

let game = 'poe1';
let current = null;
const subs = [];

export async function load(variant) {
  game = variant === 'poe2' ? 'poe2' : 'poe1';
  current = await deck.store.get(`build-${game}`);
  if (!current) {
    // Before builds were shared, the Character tab's guide was the build.
    const old = (await deck.store.get(`pob-source-${game}`))?.build;
    if (old) current = old.code ? { title: old.title, code: old.code } : { title: old.title, file: { root: old.root, path: old.path, host: old.host } };
  }
  return current;
}

export const get = () => current;

export function on(fn) {
  subs.push(fn);
}

export function set(b) {
  current = b;
  for (const fn of subs) {
    try { fn(b); } catch (e) { console.error('build listener', e); }
  }
  // Kept on the Mac for the next time (the tabs don't wait for it).
  return deck.store.set(`build-${game}`, b).catch((e) => console.error('saving the build', e));
}

export const same = (a, b) => !!a && !!b && (a.code ? a.code === b.code : a.file?.path === b.file?.path && a.file?.root === b.file?.root);

export const shortTitle = (b) => (b?.title ?? '').replace(/\.xml$/, '').split('/').pop();

// The source the PoB service takes: {xml} for a file (read from the PC now, so edits in PoB count), {code}.
export async function source(b = current) {
  if (!b) throw new Error('No build: pick one');
  if (b.code) return { code: b.code };
  const f = b.file;
  const r = await fetch(`/api/packs/${deck.pack?.id ?? 'poe'}/files/${f.root}/${f.path.split('/').map(encodeURIComponent).join('/')}${f.host ? `?host=${encodeURIComponent(f.host)}` : ''}`);
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `couldn't read ${f.path}`);
  return { xml: await r.text() };
}

// PoB's XML for the build (links through PoB's own download).
export async function xml(b = current) {
  const s = await source(b);
  return s.xml ?? (await pob.call('decode', { code: s.code }, game)).xml;
}

export function fileBuild(path, host) {
  return { title: path.split('/').pop(), file: { root: game === 'poe2' ? 'pob2' : 'pob', path, host: host || null } };
}
