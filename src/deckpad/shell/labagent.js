// The lab agent: runs inside poelab.com pages in the screen app's off-screen lab view (screen.qml), on the
// browser profile, so poelab's browser check is passed as it is in the browser view. It reads what the
// page offers and nothing more: the daily notes links from the site's menu, and on a notes page, the
// day's layout image (and its points-of-interest version and Lab Compass JSON), fetched from the page's
// own origin. screen.qml drives it with dpLab.state() and dpLab.grab(lab).
(() => {
  if (!/(^|\.)poelab\.com$/.test(location.hostname) || window.dpLab) return;
  const LABS = ['normal', 'cruel', 'merciless', 'uber'];
  const IMG = /\/wp-content\/labfiles\/(\d{4}-\d\d-\d\d)_\d+_(normal|cruel|merciless|uber)\.jpg$/;
  let result = null;
  let error = null;
  let busy = false;

  // "Normal Labyrinth Daily Notes" → its page, for each lab (the menu is on every page).
  function notes() {
    const out = {};
    for (const a of document.querySelectorAll('a[href]')) {
      const m = /^(normal|cruel|merciless|uber) labyrinth daily notes$/i.exec(a.textContent.trim());
      if (m && /^https:\/\/www\.poelab\.com\//.test(a.href)) out[m[1].toLowerCase()] ??= a.href;
    }
    return out;
  }

  const dataUrl = async (url) => {
    const r = await fetch(url, { credentials: 'same-origin' });
    if (!r.ok || !/^image\//.test(r.headers.get('content-type') || '')) throw new Error(`${r.status} for ${url.split('/').pop()}`);
    const b = await r.blob();
    return new Promise((res, rej) => { const f = new FileReader(); f.onload = () => res(f.result); f.onerror = rej; f.readAsDataURL(b); });
  };

  async function grab(lab) {
    const img = [document.querySelector('#notesImg'), ...document.images].map((i) => i?.src).find((s) => s && IMG.test(s) && IMG.exec(s)[2] === lab);
    if (!img) throw new Error(`no ${lab} layout on ${location.pathname}`);
    const [, date] = IMG.exec(img);
    const image = await dataUrl(img);
    const poi = await dataUrl(img.replace(/\.jpg$/, '-poi.jpg')).catch(() => null);
    const jsonUrl = [...document.querySelectorAll('a[href*="/labfiles/"]')].map((a) => a.href).find((h) => h.endsWith('.json'));
    let compass = null;
    if (jsonUrl) compass = await fetch(jsonUrl, { credentials: 'same-origin' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    return { lab, date, image, poi, imageUrl: img, page: location.href, compass, at: new Date().toISOString() };
  }

  window.dpLab = {
    state: () => JSON.stringify({ url: location.href, check: /just a moment/i.test(document.title), notes: notes(), busy, error, done: !!result }),
    grab(lab) {
      if (busy || result || !LABS.includes(lab)) return;
      busy = true;
      grab(lab).then((r) => { result = r; }, (e) => { error = String(e.message || e); }).finally(() => { busy = false; });
    },
    result: () => (result ? JSON.stringify(result) : null),
  };
})();
