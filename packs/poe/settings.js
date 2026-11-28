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
// The Deck's back buttons, as the screen page reports them: the hold-to-control button, and which
// button does each of the pack's actions ({button: action}, after the daemon's checks).
let deckButtons = null; // {nav, lent, defaults}
let pending = null;     // a change sent, shown until the Deck answers
let buttonNote = '';    // what a swap did, said once
const BUTTONS = ['L4', 'L5', 'R4', 'R5'];
const ACTIONS = {
  nav: ['Hold to control the screen', 'While held: the d-pad moves a highlight, A taps, B goes back, the right trackpad points and clicks, L1/R1 change workspace. The game gets nothing meanwhile.'],
  price: ['Price check', 'The PC copies the item under your cursor; Awakened PoE Trade prices it in the Item view.'],
  info: ['Item check', 'The same copy, shown as Awakened PoE Trade\'s item check (map mods, crafting).'],
  travel: ['Travel to hideout', 'The newest live-search hit. When the seller is in demand, press again to go anyway.'],
};

const SECTIONS = [
  ['workspaces', 'Workspaces'],
  ['account', 'Game & account'],
  ['trade', 'Trade & live search'],
  ['buttons', 'Deck buttons'],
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
    if (e.source === window.parent && e.data?.deckpad === 'deckstate') {
      deckButtons = { nav: e.data.nav_button ?? 'L5', lent: e.data.lent ?? {}, defaults: e.data.pack_buttons ?? {} };
      pending = null;
      render();
    }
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

// What each row's button is now: {nav: 'L5', price: 'R4', …, travel: 'off'}.
function assigned() {
  if (pending) return pending;
  const out = { nav: deckButtons.nav };
  for (const a of actionsOf()) out[a] = Object.keys(deckButtons.lent).find((b) => deckButtons.lent[b] === a) ?? 'off';
  return out;
}
// The pack's actions, in the order Settings lists them (known ones first, then any other the pack has).
const actionsOf = () => {
  const have = new Set(Object.values(deckButtons?.defaults ?? {}));
  return [...Object.keys(ACTIONS).filter((a) => have.has(a)), ...[...have].filter((a) => !ACTIONS[a])];
};
const labelOf = (a) => ACTIONS[a]?.[0] ?? a;

function buttonsHTML() {
  if (window.parent === window) return row('Deck buttons', 'Open DeckPad on the Deck to set them', '');
  if (!deckButtons) return '<div class="muted">Asking the Deck…</div>';
  const now = assigned();
  const defaultOf = (a) => (a === 'nav' ? 'L5' : Object.keys(deckButtons.defaults).find((b) => deckButtons.defaults[b] === a));
  const free = BUTTONS.filter((b) => !Object.values(now).includes(b));
  return `<p class="st-intro">The four back buttons. Each does one thing: pick a button another action has and the two swap. A button with nothing on it goes to the game as usual. Kept on the Deck.</p>
    ${['nav', ...actionsOf()].map((a) => row(labelOf(a), `${ACTIONS[a]?.[1] ?? ''}${defaultOf(a) ? ` Default: ${defaultOf(a)}.` : ''}`,
      `<div class="st-seg">${[...BUTTONS, 'off'].map((b) => `<button data-btnrow="${esc(a)}" data-btn="${b}" aria-pressed="${now[a] === b}">${b === 'off' ? 'Off' : b}</button>`).join('')}</div>`)).join('')}
    <div class="st-note" ${buttonNote ? '' : 'hidden'}>${esc(buttonNote)}</div>
    ${row('Free for the game', free.length ? free.join(', ') : 'none', '<button class="st-btn" data-act="reset-buttons">Defaults</button>')}`;
}

// Put row on button b: whoever had b gets row's old button (or nothing); the Deck checks it all together.
function placeButton(rowId, b) {
  const now = assigned();
  if (now[rowId] === b) return;
  const next = { ...now, [rowId]: b };
  const other = b === 'off' ? null : Object.keys(now).find((k) => k !== rowId && now[k] === b);
  if (other) next[other] = now[rowId];
  buttonNote = other ? `${labelOf(other)} ${now[rowId] === 'off' ? 'is off now' : `moved to ${now[rowId]}`} (${b} is ${labelOf(rowId)} now)` : '';
  sendButtons(next);
}

function sendButtons(next) {
  pending = next;
  const actions = Object.fromEntries(actionsOf().map((a) => [a, next[a] ?? 'off']));
  window.parent.postMessage({ deckpad: 'set', nav_button: next.nav, button_actions: actions }, '*');
  render();
}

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
      ${row('Send input to the host', 'DeckPad\'s own Status screen: the controller only reaches the host while DeckPad is open', '<span class="muted">Status tab</span>')}`,
    buttons: () => buttonsHTML(),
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
  if (d.btnrow) { placeButton(d.btnrow, d.btn); return; }
  if (d.act === 'reset-buttons') {
    const def = { nav: 'L5' };
    for (const [b, a] of Object.entries(deckButtons?.defaults ?? {})) def[a] = b === 'L5' ? 'off' : b;
    buttonNote = 'Back to the defaults';
    sendButtons(def);
    return;
  }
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
