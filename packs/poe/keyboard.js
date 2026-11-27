// A touch keyboard for the few things the pack needs typed (an account name, a wiki search, a search
// string). The Deck has no keyboard in Game Mode, and Steam's needs a button chord: this is finger-sized
// keys on the page itself.
//
//   const text = await keyboard({ title: 'Account name', value: 'name#1234' });   // null if cancelled

const ROWS = [
  '1234567890'.split(''),
  'qwertyuiop'.split(''),
  'asdfghjkl'.split(''),
  ['⇧', ...'zxcvbnm'.split(''), '⌫'],
  ['#', '_', '-', '.', '"', '|', "'", ':', 'space'],
];

let el = null;

function build() {
  el = document.createElement('div');
  el.className = 'kb';
  el.hidden = true;
  el.innerHTML = `<div class="kb-box">
    <div class="kb-head"><span class="kb-title"></span><b class="kb-value"></b></div>
    <div class="kb-keys">${ROWS.map((r) => `<div class="kb-row">${r.map((k) => `<button data-k="${k}" class="${k.length > 1 ? 'wide' : ''}">${k === 'space' ? 'Space' : k}</button>`).join('')}</div>`).join('')}</div>
    <div class="kb-actions"><button data-a="cancel">Cancel</button><button data-a="clear">Clear</button><button data-a="ok" class="primary">Done</button></div>
  </div>`;
  document.body.append(el);
}

export function keyboard({ title = '', value = '' } = {}) {
  if (!el) build();
  let text = value;
  let shift = false;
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
  return new Promise((resolve) => {
    const onClick = (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      const k = b.dataset.k;
      const a = b.dataset.a;
      if (k === '⇧') shift = !shift;
      else if (k === '⌫') text = text.slice(0, -1);
      else if (k === 'space') text += ' ';
      else if (k) { text += shift ? k.toUpperCase() : k; shift = false; }
      else if (a === 'clear') text = '';
      else if (a) {
        el.hidden = true;
        el.removeEventListener('click', onClick);
        resolve(a === 'ok' ? text.trim() : null);
        return;
      }
      show();
    };
    el.addEventListener('click', onClick);
  });
}
