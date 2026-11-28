// Web pages inside a tab: DeckPad's browser panel (screen.qml's panelView) placed over an element of
// this page, loaded with an address. The screen page around the pack turns the element's place into
// screen coordinates. One panel at a time; it keeps its page while hidden, so coming back to the tab
// finds it where you left it. (The Web tab has its own view: app.js's dockBrowser.)
//
//   webpanel.show(el, 'https://www.poelab.com/')   over el, with that page (only a new address reloads)
//   webpanel.hide()     webpanel.hide(el): only if el's panel is the one showing

let current = null; // {el, url}
const observer = new ResizeObserver(() => send());

function send() {
  if (window.parent === window) return;
  const r = current?.el.getBoundingClientRect();
  const on = !!current && !!r?.width && !!r?.height;
  window.parent.postMessage({ deckpad: 'browser', panel: true, show: on, url: current?.url ?? null,
    rect: on ? { x: r.left, y: r.top, w: r.width, h: r.height } : null }, '*');
}

export function show(el, url) {
  if (current?.el !== el) {
    if (current) observer.unobserve(current.el);
    observer.observe(el);
  }
  current = { el, url };
  requestAnimationFrame(send);
}

export function hide(el) {
  if (!current || (el && current.el !== el)) return;
  observer.unobserve(current.el);
  current = null;
  send();
}

export const showing = () => current;
