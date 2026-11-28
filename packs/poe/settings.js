// Settings (the gear at the bottom of the rail): one place for the pack's options, sections on the left.
// Each row says where its value is kept. Options that belong to a tool's own screen (APT's settings,
// the stash tabs Wealth reads, your account and builds) are a tap away from here.

import { deck } from '/sdk/deckpad.js';
import * as prefs from './prefs.js';
import * as workspaces from './workspaces.js';

const $ = (s, root = document) => root.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

let root = null;
let game = 'poe1';
let section = 'workspaces';
let go = () => {};
let account = null;
let navButton = 'L5'; // the Deck's hold-to-control button (the screen page tells us)

const SECTIONS = [
  ['workspaces', 'Workspaces'],
  ['account', 'Game & account'],
  ['trade', 'Trade & live search'],
  ['screen', 'Screen'],
  ['about', 'About'],
];

export function init(el, { variant, open } = {}) {
  root = el;
  game = variant === 'poe2' ? 'poe2' : 'poe1';
  go = open ?? go;
  root.addEventListener('click', onClick);
  prefs.on(() => render());
  window.addEventListener('message', (e) => {
    if (e.source === window.parent && e.data?.deckpad === 'deckstate') { navButton = e.data.nav_button; render(); }
  });
  if (window.parent !== window) window.parent.postMessage({ deckpad: 'state?' }, '*');
  deck.store.get(`account-${game}`).then((a) => { account = a; render(); }, () => {});
  render();
}

export const refresh = () => render();

function row(label, where, control) {
  return `<div class="st-row"><div class="st-l"><b>${label}</b>${where ? `<small>${where}</small>` : ''}</div><div class="st-c">${control}</div></div>`;
}
const toggle = (key, on) => `<button class="st-tog" data-toggle="${key}" aria-pressed="${on}">${on ? 'On' : 'Off'}</button>`;
const seg = (key, value, options) => `<div class="st-seg">${options.map(([v, l]) => `<button data-seg="${key}" data-v="${esc(JSON.stringify(v))}" aria-pressed="${value === v}">${l}</button>`).join('')}</div>`;

function render() {
  if (!root) return;
  const s = workspaces.settings();
  const p = prefs.all();
  const body = {
    workspaces: () => `
      ${row('Follow the game', 'Switches to the workspace set for maps, towns, your hideout or the campaign. Kept on the Mac.', toggle('auto', s.auto.enabled))}
      ${row('Wait after a touch', 'No switching this long after you touched the screen', seg('hold', s.auto.hold, [[10, '10 s'], [20, '20 s'], [30, '30 s'], [60, '1 min']]))}
      ${row('Which workspace for which area', s.workspaces.map((w) => `${esc(w.name)}: ${(w.auto ?? []).join(', ') || '–'}`).join(' · '), '<span class="muted">Edit a layout: tap its rail button again</span>')}
      ${row('Reset every layout', 'Back to the starting workspaces', '<button class="st-btn" data-act="reset-layouts">Reset</button>')}`,
    account: () => `
      ${row('Path of Exile account', 'For importing your character (public profile). Kept on the Mac.', `<button class="st-btn" data-go="builds">${esc(account ?? 'Set account')}</button>`)}
      ${row('Your character and your guide', 'Character → Builds…', '<button class="st-btn" data-go="builds">Open</button>')}
      ${row('League', 'The Economy tab\'s league picker, and Awakened PoE Trade\'s own', '<button class="st-btn" data-go="economy">Economy</button>')}
      ${game === 'poe1' ? row('Stash value', 'Sign-in and which stash tabs: in the Stash workspace', '<button class="st-btn" data-go="wealth">Open</button>') : ''}`,
    trade: () => `
      ${row('Buzz on a live search hit', 'The Deck rumbles when a new listing comes in. Kept on the Mac.', toggle('liveRumble', p.liveRumble))}
      ${row('Buzz strength', '', seg('liveStrength', p.liveStrength, [[0.25, 'Light'], [0.45, 'Medium'], [0.8, 'Strong']]))}
      ${row('Awakened PoE Trade', 'Its own settings: the gear at the top left of the Item view', '<button class="st-btn" data-go="item">Open</button>')}`,
    screen: () => `
      ${row('Clock', '', seg('clock24', p.clock24, [[true, '14:05'], [false, '2:05 PM']]))}
      ${row('Hold to control the screen', 'While held, the d-pad moves a highlight (A taps, B goes back), the right trackpad points and clicks, L1/R1 change workspace. The game gets nothing meanwhile. Kept on the Deck. (L4 is also Travel to Hideout for the newest live-search hit: as the hold button, it only holds.)', `<div class="st-seg">${['L4', 'L5', 'off'].map((b) => `<button data-navbtn="${b}" aria-pressed="${navButton === b}">${b === 'off' ? 'Off' : b}</button>`).join('')}</div>`)}
      ${row('Send input to the host', 'DeckPad\'s own Status screen: the controller only reaches the host while DeckPad is open', '<span class="muted">Status tab</span>')}`,
    about: () => `
      ${row('Pack', esc(deck.pack?.id ?? 'poe'), `<span class="muted">${esc(game === 'poe2' ? 'Path of Exile 2' : 'Path of Exile')}</span>`)}
      ${row('Fonts', 'Barlow (SIL Open Font License)', '')}
      ${row('Icons', 'Phosphor Icons (MIT)', '')}
      ${row('Not affiliated', 'This product isn\'t affiliated with or endorsed by Grinding Gear Games in any way.', '')}`,
  }[section]();
  root.innerHTML = `<div class="st">
    <nav class="st-nav">${SECTIONS.map(([id, label]) => `<button data-sec="${id}" aria-current="${id === section}">${label}</button>`).join('')}</nav>
    <div class="st-body"><h2>${esc(SECTIONS.find(([id]) => id === section)[1])}</h2>${body}</div>
  </div>`;
}

async function onClick(e) {
  const b = e.target.closest('button');
  if (!b || !root.contains(b)) return;
  const d = b.dataset;
  if (d.sec) { section = d.sec; render(); return; }
  if (d.navbtn) { navButton = d.navbtn; window.parent.postMessage({ deckpad: 'set', nav_button: d.navbtn }, '*'); render(); return; }
  if (d.go) { go(d.go); return; }
  if (d.toggle === 'auto') { workspaces.update((s) => { s.auto.enabled = !s.auto.enabled; }); render(); return; }
  if (d.toggle) { prefs.set(d.toggle, !prefs.get(d.toggle)); return; }
  if (d.seg === 'hold') { workspaces.update((s) => { s.auto.hold = JSON.parse(d.v); }); render(); return; }
  if (d.seg) { prefs.set(d.seg, JSON.parse(d.v)); return; }
  if (d.act === 'reset-layouts') {
    if (b.dataset.armed) { workspaces.update((s) => { const fresh = workspaces.defaults(); s.workspaces = fresh.workspaces; s.auto = fresh.auto; }); render(); }
    else { b.dataset.armed = '1'; b.textContent = 'Tap again to reset'; }
    return;
  }
}
