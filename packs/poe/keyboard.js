// A touch keyboard for the few things the pack needs typed (an account name, a wiki search, a search
// string). The Deck has no keyboard in Game Mode, and Steam's needs a button chord: this is finger-sized
// keys on the page itself, with a row of suggestions so a few letters and one tap are enough.
//
//   const text = await keyboard({ title: 'Account name', value: 'name#1234' });   // null if cancelled
//
// Options:
//   suggest(text)  async, returns up to ~6 suggestions for what's typed so far (also called with '' when
//                  the keyboard opens, for recent or likely entries): strings, or {label, value, hint}.
//                  Tapping one finishes with its value.
//   live(text)     called on every key, for a field that should follow the typing (APT's own filters)

const ROWS = [
  '1234567890'.split(''),
  'qwertyuiop'.split(''),
  'asdfghjkl'.split(''),
  ['⇧', ...'zxcvbnm'.split(''), '⌫'],
  ['#', '_', '-', '.', '"', '|', "'", ':', '%', 'space'],
];

let el = null;

function build() {
  el = document.createElement('div');
  el.className = 'kb';
  el.hidden = true;
  el.innerHTML = `<div class="kb-box">
    <div class="kb-head"><span class="kb-title"></span><b class="kb-value"></b></div>
    <div class="kb-sugg"></div>
    <div class="kb-keys">${ROWS.map((r) => `<div class="kb-row">${r.map((k) => `<button data-k="${k}" class="${k.length > 1 ? 'wide' : ''}">${k === 'space' ? 'Space' : k}</button>`).join('')}</div>`).join('')}</div>
    <div class="kb-actions"><button data-a="cancel">Cancel</button><button data-a="clear">Clear</button><button data-a="ok" class="primary">Done</button></div>
  </div>`;
  document.body.append(el);
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const norm = (s) => (typeof s === 'string' ? { label: s, value: s } : { label: s.label ?? s.value, value: s.value ?? s.label, hint: s.hint });

export function keyboard({ title = '', value = '', suggest = null, live = null } = {}) {
  if (!el) build();
  let text = value;
  let shift = false;
  let list = [];
  let asked = 0;      // the newest suggest() call: older answers are dropped
  let timer = 0;
  const box = el.querySelector('.kb-sugg');
  box.hidden = !suggest;
  const paintSugg = () => {
    box.innerHTML = list.length
      ? list.map((s, i) => `<button data-s="${i}">${esc(s.label)}${s.hint ? `<small>${esc(s.hint)}</small>` : ''}</button>`).join('')
      : `<span class="muted">${text ? 'No suggestions' : 'Start typing'}</span>`;
  };
  const ask = () => {
    if (!suggest) return;
    clearTimeout(timer);
    const n = ++asked;
    const q = text;
    timer = setTimeout(async () => {
      try {
        const r = await suggest(q.trim());
        if (n === asked && !el.hidden) { list = (r ?? []).slice(0, 6).map(norm); paintSugg(); }
      } catch { /* keep the last list */ }
    }, q ? 160 : 0);
  };
  const show = () => {
    el.querySelector('.kb-value').textContent = text || '–';
    for (const b of el.querySelectorAll('.kb-keys button')) {
      const k = b.dataset.k;
      if (k.length === 1) b.textContent = shift ? k.toUpperCase() : k;
    }
    el.querySelector('[data-k="⇧"]').setAttribute('aria-pressed', String(shift));
  };
  el.querySelector('.kb-title').textContent = title;
  el.hidden = false;
  show();
  paintSugg();
  ask();
  return new Promise((resolve) => {
    const finish = (result) => {
      el.hidden = true;
      clearTimeout(timer);
      el.removeEventListener('click', onClick);
      resolve(result);
    };
    const onClick = (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      const { k, a, s } = b.dataset;
      const before = text;
      if (s !== undefined) { const v = list[Number(s)]?.value ?? ''; live?.(v); finish(v); return; }
      if (k === '⇧') shift = !shift;
      else if (k === '⌫') text = text.slice(0, -1);
      else if (k === 'space') text += ' ';
      else if (k) { text += shift ? k.toUpperCase() : k; shift = false; }
      else if (a === 'clear') text = '';
      else if (a) { if (a !== 'ok') live?.(value); finish(a === 'ok' ? text.trim() : null); return; }
      show();
      if (text !== before) { live?.(text); ask(); }
    };
    el.addEventListener('click', onClick);
  });
}
