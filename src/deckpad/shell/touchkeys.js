// A finger-sized keyboard for web pages in DeckPad's browser view (screen.qml injects it): the Deck has
// no keyboard in Game Mode and Steam's needs a button chord. It opens when a text field is tapped (a
// sign-in form, a site's search box) and types into it the way a real keyboard would, so the page's own
// scripts (React, Vue) see input events. It lives in a shadow root, so the page's styles don't reach it.
(() => {
  if (window.top !== window || window.__deckKeys) return;
  window.__deckKeys = true;

  const ROWS = [
    '1234567890'.split(''),
    'qwertyuiop'.split(''),
    'asdfghjkl'.split(''),
    ['⇧', ...'zxcvbnm'.split(''), '⌫'],
    ['@', '.', '-', '_', '#', ':', '/', 'space', '⏎'],
  ];
  const host = document.createElement('div');
  host.style.cssText = 'all: initial; position: fixed; left: 0; right: 0; bottom: 0; z-index: 2147483647; display: none;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `<style>
    .kb { background: #17181c; border-top: 1px solid #34353c; padding: 8px 10px 10px; font: 600 22px system-ui, sans-serif; color: #eee;
          display: flex; flex-direction: column; gap: 6px; box-shadow: 0 -8px 30px #000a; }
    .row { display: flex; gap: 6px; justify-content: center; }
    button { all: unset; box-sizing: border-box; width: 96px; height: 58px; border-radius: 10px; background: #2a2b31; border: 1px solid #3a3b42;
             display: flex; align-items: center; justify-content: center; }
    button:active { background: #44454d; }
    button.wide { width: 150px; font-size: 18px; }
    button.space { width: 300px; font-size: 18px; }
    button.go { background: #c8a96a; color: #1a1408; border-color: #c8a96a; }
    button[aria-pressed=true] { border-color: #c8a96a; color: #c8a96a; }
    .bar { display: flex; gap: 8px; align-items: center; }
    .bar span { flex: 1; color: #8d8a85; font-size: 15px; }
  </style>
  <div class="kb">
    <div class="bar"><span></span><button class="wide" data-a="hide">Hide ▾</button></div>
    ${ROWS.map((r) => `<div class="row">${r.map((k) => `<button data-k="${k}" class="${k === 'space' ? 'space' : k === '⏎' ? 'wide go' : k.length > 1 ? 'wide' : ''}">${k === 'space' ? 'Space' : k === '⏎' ? 'Enter' : k}</button>`).join('')}</div>`).join('')}
  </div>`;
  (document.body || document.documentElement).append(host);

  let field = null;
  let shift = false;
  const label = root.querySelector('.bar span');

  const isText = (t) => (t instanceof HTMLInputElement && /^(text|search|email|url|password|tel|)$/.test(t.type) && !t.readOnly && !t.disabled)
    || (t instanceof HTMLTextAreaElement && !t.readOnly) || t?.isContentEditable;

  const paint = () => {
    for (const b of root.querySelectorAll('[data-k]')) if (b.dataset.k.length === 1) b.textContent = shift ? b.dataset.k.toUpperCase() : b.dataset.k;
    root.querySelector('[data-k="⇧"]').setAttribute('aria-pressed', String(shift));
  };
  const show = (t) => {
    field = t;
    label.textContent = t.type === 'password' ? 'Password: copy it in your password manager (Mac or phone), then tap 📋 Paste up top'
      : `${t.getAttribute('aria-label') || t.placeholder || t.name || 'Typing'} · 📋 Paste up top puts in what you copied on the Mac`;
    host.style.display = 'block';
    paint();
    setTimeout(() => t.scrollIntoView({ block: 'center' }), 50);
  };
  const hide = () => { host.style.display = 'none'; field = null; };

  // Type the way a keyboard does: the native value setter (so React notices), then input events.
  const put = (fn) => {
    const t = field;
    if (!t) return;
    if (t.isContentEditable) { fn === '⌫' ? document.execCommand('delete') : document.execCommand('insertText', false, fn); return; }
    const proto = t instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const set = Object.getOwnPropertyDescriptor(proto, 'value').set;
    let start = t.value.length, end = start;
    try { if (t.selectionStart !== null) { start = t.selectionStart; end = t.selectionEnd; } } catch { /* email fields have no selection */ }
    let v = t.value;
    if (fn === '⌫') { if (start === end && start > 0) start -= 1; v = v.slice(0, start) + v.slice(end); }
    else { v = v.slice(0, start) + fn + v.slice(end); start += fn.length; }
    set.call(t, v);
    try { t.setSelectionRange(start, start); } catch { /* not every type has a selection */ }
    t.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: fn === '⌫' ? 'deleteContentBackward' : 'insertText', data: fn === '⌫' ? null : fn }));
  };
  const enter = () => {
    const t = field;
    if (!t) return;
    const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    const go = t.dispatchEvent(new KeyboardEvent('keydown', opts));
    t.dispatchEvent(new KeyboardEvent('keyup', opts));
    if (t instanceof HTMLTextAreaElement) { put('\n'); return; }
    if (go && t.form) { t.form.requestSubmit ? t.form.requestSubmit() : t.form.submit(); }
    hide();
    t.blur();
  };

  root.addEventListener('pointerdown', (e) => e.preventDefault()); // keep the field focused
  root.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const { k, a } = b.dataset;
    if (a === 'hide') { const t = field; hide(); t?.blur(); return; }
    if (k === '⇧') shift = !shift;
    else if (k === '⌫') put('⌫');
    else if (k === 'space') put(' ');
    else if (k === '⏎') { enter(); return; }
    else if (k) { put(shift ? k.toUpperCase() : k); shift = false; }
    paint();
    field?.focus();
  });
  document.addEventListener('focusin', (e) => { if (isText(e.target)) show(e.target); }, true);
  document.addEventListener('focusout', () => setTimeout(() => { if (field && !isText(document.activeElement)) hide(); }, 150), true);
})();
