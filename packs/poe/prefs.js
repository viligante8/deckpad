// The pack's own preferences (hub store prefs-<game>), read by the views and set in Settings.

import { deck } from '/sdk/deckpad.js';

const DEFAULTS = {
  liveRumble: true,      // a buzz of the Deck on a live search hit
  liveStrength: 0.45,    // 0..1
  clock24: true,         // times as 14:05 or 2:05 PM
};

let game = 'poe1';
let values = { ...DEFAULTS };
const subs = [];

export async function load(variant) {
  game = variant === 'poe2' ? 'poe2' : 'poe1';
  try {
    values = { ...DEFAULTS, ...((await deck.store.get(`prefs-${game}`)) ?? {}) };
  } catch (e) {
    console.error('prefs', e);
  }
  for (const fn of subs) fn(values);
  return values;
}

export const get = (k) => values[k];
export const all = () => values;

export function set(k, v) {
  values = { ...values, [k]: v };
  for (const fn of subs) fn(values);
  return deck.store.set(`prefs-${game}`, values).catch((e) => console.error('saving prefs', e));
}

export function on(fn) {
  subs.push(fn);
}
