// Awakened PoE Trade inside the Item tab (apt.html in a frame), with DeckPad as its "main process": web
// requests go through the hub (pack.json "network"), its settings are kept in the hub's store, items come
// from the price-check button or a copy in the game, and the game's log lines are forwarded.

import { deck } from '/sdk/deckpad.js';
import { PACK } from './shared.js';

let frame = null;
let ready = null;
let onError = null;
let onSearch = null;

// Every search APT runs on the trade site ({api, scope, id, query, total}): the Item tab offers it as a
// live search (live.js).
export function onTradeSearch(fn) {
  onSearch = fn;
}

const SEARCH = /^www\.pathofexile\.com\/api\/(trade2?)\/search\/([^?#]+?)\/?(?:\?.*)?$/;

// Errors from what APT asked the PC to do (the game not in front, say), for the pack to show.
export function onHostError(fn) {
  onError = fn;
}

export function start(container) {
  frame = document.createElement('iframe');
  frame.className = 'apt-frame';
  frame.src = PACK.apt ?? new URL('./apt.html', import.meta.url).href; // PoE 2: its Exiled Exchange 2 frame
  container.append(frame);
  ready = new Promise((resolve) => {
    frame.addEventListener('load', () => {
      const w = frame.contentWindow;
      const go = () => resolve(w.startApt(host()));
      if (w.startApt) go(); else w.addEventListener('apt-ready', go, { once: true });
    });
  });
  return ready;
}

function host() {
  return {
    // APT asks for "www.pathofexile.com/api/…", "poe.ninja/…": always https.
    proxy: async (url, init = {}) => {
      const r = await deck.fetch(`https://${url}`, {
        method: init.method ?? 'GET',
        headers: Object.fromEntries(new Headers(init.headers ?? {})),
        body: init.body ?? null,
      });
      const m = SEARCH.exec(url);
      if (m && (init.method ?? 'GET').toUpperCase() === 'POST' && r.ok && onSearch) {
        r.clone().json().then((d) => {
          if (d?.id) onSearch({ api: m[1], scope: m[2], id: d.id, total: d.total ?? null, query: JSON.parse(init.body ?? 'null') });
        }).catch(() => {});
      }
      return r;
    },
    getConfig: async () => {
      const saved = await deck.store.get('apt-config');
      return typeof saved === 'string' ? saved : null;
    },
    sendEvent: (event) => {
      if (event.name === 'CLIENT->MAIN::save-config' && !event.payload.isTemporary) {
        deck.store.set('apt-config', event.payload.contents).catch((e) => console.error('saving APT settings', e));
      } else if (event.name === 'CLIENT->MAIN::user-action' && event.payload.action === 'stash-search') {
        // APT's main process: text on the clipboard, Ctrl+F, Ctrl+V, Enter, clipboard back.
        deck.paste(event.payload.text, ['ctrl+f', 'ctrl+v', 'enter']).catch((e) => onError?.(e));
      }
    },
  };
}

// target: 'price-check' (its price check window) or 'item-check' (item info, map check).
export async function check(text, target = 'price-check') {
  await ready;
  frame.contentWindow.check(text, target);
}

export async function log(lines) {
  if (!ready) return;
  await ready;
  frame.contentWindow.log(lines);
}
