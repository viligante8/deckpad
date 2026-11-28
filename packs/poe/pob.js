// Path of Building, through the hub's "pob" service (host/pob.go): PoB's own calculations on the Mac.
// Every number and line here is PoB's; this file only carries them and turns PoB's colour codes into HTML.

const packId = location.pathname.split('/')[2];

// slot: "me" (your character, the default) or "guide" (the build you follow): two PoB workers, both kept.
export async function call(cmd, fields = {}, game = 'poe1', slot = 'me') {
  const r = await fetch(`/api/packs/${packId}/pob/${cmd}?game=${game}&slot=${slot}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields),
  });
  const data = await r.json().catch(() => ({ error: r.statusText }));
  if (!r.ok || data?.error) throw new Error(data?.error ?? r.statusText);
  return data;
}

// PoB's console colours (SimpleGraphic): ^0-^9, ^xRRGGBB.
const DIGITS = ['#000000', '#ff3333', '#33ff33', '#6a6aff', '#ffff00', '#ff00ff', '#00ffff', '#ece4d8', '#a0a0a0', '#606060'];
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// PoB's text with its colour codes → HTML spans (the default colour is the page's text colour).
export function colorize(text) {
  let out = '';
  let open = false;
  const re = /\^(x[0-9a-fA-F]{6}|[0-9])/g;
  let last = 0;
  let m;
  const s = String(text ?? '');
  while ((m = re.exec(s))) {
    out += esc(s.slice(last, m.index));
    if (open) out += '</span>';
    const c = m[1][0] === 'x' ? `#${m[1].slice(1)}` : DIGITS[+m[1]];
    open = c !== DIGITS[7];
    if (open) out += `<span style="color:${c}">`;
    last = re.lastIndex;
  }
  out += esc(s.slice(last));
  if (open) out += '</span>';
  return out;
}

export const plain = (text) => String(text ?? '').replace(/\^(x[0-9a-fA-F]{6}|[0-9])/g, '');

// PoB's item tooltip lines ({size, text} or {sep}) → HTML.
export function tooltipHTML(lines, { from = 0, skipTips = true } = {}) {
  return lines.slice(from).map((l) => {
    if (l.sep) return '<hr>';
    if (skipTips && /^\^?\d?Tip: /.test(plain(l.text))) return '';
    return `<div class="tl" data-size="${l.size ?? 18}">${colorize(l.text)}</div>`;
  }).join('');
}

// What equipping a copied item would change, as PoB says it: one block per slot it fits.
export function comparisons(result) {
  const blocks = [];
  let cur = null;
  for (const l of result.lines ?? []) {
    const t = plain(l.text ?? '');
    if (/^Equipping this item in /.test(t)) {
      cur = { slot: t.replace(/^Equipping this item in (.+?) will give you:.*$/s, '$1'), header: l.text, lines: [] };
      blocks.push(cur);
    } else if (cur && l.text && !/^Tip: /.test(t)) {
      if (/^\(replacing /.test(t)) cur.replacing = l.text;
      else if (/^No changes/.test(t)) cur.none = true;
      else cur.lines.push(l.text);
    } else if (l.sep) {
      cur = null;
    }
  }
  return blocks;
}

// The few changes worth a glance: DPS first, then life, ES, EHP.
const KEY = [/(Full|Combined|Total|Hit) DPS/, /Total Life|^.*Life$/, /Energy Shield/, /Effective Hit Pool/];
export function headline(block) {
  const picked = [];
  for (const re of KEY) {
    const l = block.lines.find((x) => re.test(plain(x)) && !picked.includes(x));
    if (l) picked.push(l);
  }
  return picked;
}

// Better or worse, by PoB's own colours (it knows which stats are lower-is-better).
export function tone(line) {
  const m = /^\^x([0-9a-fA-F]{6})/.exec(String(line ?? ''));
  if (!m) return '';
  const [r, g] = [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16)];
  return g > r ? 'up' : r > g ? 'down' : '';
}
