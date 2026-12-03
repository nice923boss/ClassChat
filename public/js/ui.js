// DOM helpers, icons, dialogs, menus, toasts and formatters. No innerHTML for user data anywhere.

/** h('div.cls', {on:{click}, attrs, ...props}, ...children) */
export function h(tag, props, ...children) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (props && (typeof props !== 'object' || props instanceof Node || Array.isArray(props))) {
    children.unshift(props);
    props = null;
  }
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
      else if (k === 'class') el.className = [el.className, v].filter(Boolean).join(' ');
      else if (k === 'text') el.textContent = v;
      else if (k === 'attrs') for (const [a, av] of Object.entries(v)) av != null && av !== false && el.setAttribute(a, av === true ? '' : av);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k === 'style') el.setAttribute('style', v);
      else el[k] = v;
    }
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function clear(el, ...children) {
  el.replaceChildren();
  append(el, children);
  return el;
}

const PATHS = {
  send: 'M2.01 21 23 12 2.01 3 2 10l15 2-15 2z',
  attach: 'M16.5 6v11.5a4 4 0 0 1-8 0V5a2.5 2.5 0 0 1 5 0v10.5a1 1 0 0 1-2 0V6H10v9.5a2.5 2.5 0 0 0 5 0V5a4 4 0 0 0-8 0v12.5a5.5 5.5 0 0 0 11 0V6z',
  image: 'M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5z',
  close: 'M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z',
  back: 'M15.41 7.41 14 6l-6 6 6 6 1.41-1.41L10.83 12z',
  plus: 'M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z',
  more: 'M12 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4zm0 2a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm0 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
  gear: 'M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.48.48 0 0 0-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.48.48 0 0 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61zM12 15.6A3.6 3.6 0 1 1 12 8.4a3.6 3.6 0 0 1 0 7.2z',
  copy: 'M16 1H4a2 2 0 0 0-2 2v14h2V3h12zm3 4H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2zm0 16H8V7h11z',
  reply: 'M10 9V5l-7 7 7 7v-4.1c5 0 8.5 1.6 11 5.1-1-5-4-10-11-11z',
  open: 'M19 19H5V5h7V3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14c1.1 0 2-.9 2-2v-7h-2zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3z',
  download: 'M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2z',
  upload: 'M9 16h6v-6h4l-7-7-7 7h4zm-4 2h14v2H5z',
  folder: 'M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8z',
  folderOpen: 'M20 6h-8l-2-2H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm0 12H4V8h16z',
  newFolder: 'M20 6h-8l-2-2H4c-1.11 0-1.99.89-1.99 2L2 18c0 1.11.89 2 2 2h16c1.11 0 2-.89 2-2V8c0-1.11-.89-2-2-2zm-1 8h-3v3h-2v-3h-3v-2h3V9h2v3h3z',
  move: 'M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm-6 12v-3h-4v-4h4V8l5 5z',
  file: 'M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8zm2 16H8v-2h8zm0-4H8v-2h8zm-3-5V3.5L18.5 9z',
  people: 'M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5s-3 1.34-3 3 1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z',
  invite: 'M15 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm-9-2V7H4v3H1v2h3v3h2v-3h3v-2zm9 4c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z',
  megaphone: 'M18 11v2h4v-2zm-2 6.61c.96.71 2.21 1.65 3.2 2.39.4-.53.8-1.07 1.2-1.6-.99-.74-2.24-1.68-3.2-2.4-.4.54-.8 1.08-1.2 1.61zM20.4 5.6c-.4-.53-.8-1.07-1.2-1.6-.99.74-2.24 1.68-3.2 2.4.4.53.8 1.07 1.2 1.6.96-.72 2.21-1.65 3.2-2.4zM4 9c-1.1 0-2 .9-2 2v2c0 1.1.9 2 2 2h1v4h2v-4h1l5 3V6L8 9zm11.5 3c0-1.33-.58-2.53-1.5-3.35v6.69c.92-.81 1.5-2.01 1.5-3.34z',
  play: 'M8 5v14l11-7z',
  logout: 'M17 7l-1.41 1.41L18.17 11H8v2h10.17l-2.58 2.58L17 17l5-5zM4 5h8V3H4c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h8v-2H4z',
  sparkle: 'M19 9l1.25-2.75L23 5l-2.75-1.25L19 1l-1.25 2.75L15 5l2.75 1.25zm-7.5.5L9 4 6.5 9.5 1 12l5.5 2.5L9 20l2.5-5.5L17 12zM19 15l-1.25 2.75L15 19l2.75 1.25L19 23l1.25-2.75L23 19l-2.75-1.25z',
  link: 'M3.9 12c0-1.71 1.39-3.1 3.1-3.1h4V7H7c-2.76 0-5 2.24-5 5s2.24 5 5 5h4v-1.9H7c-1.71 0-3.1-1.39-3.1-3.1zM8 13h8v-2H8zm9-6h-4v1.9h4c1.71 0 3.1 1.39 3.1 3.1s-1.39 3.1-3.1 3.1h-4V17h4c2.76 0 5-2.24 5-5s-2.24-5-5-5z',
  edit: 'M3 17.25V21h3.75L17.81 9.94l-3.75-3.75zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75z',
  trash: 'M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6zM19 4h-3.5l-1-1h-5l-1 1H5v2h14z',
  lock: 'M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm-6 9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm3.1-9H8.9V6c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1z',
  bulb: 'M9 21c0 .55.45 1 1 1h4c.55 0 1-.45 1-1v-1H9zm3-19C8.14 2 5 5.14 5 9c0 2.38 1.19 4.47 3 5.74V17c0 .55.45 1 1 1h6c.55 0 1-.45 1-1v-2.26c1.81-1.27 3-3.36 3-5.74 0-3.86-3.14-7-7-7z',
  check: 'M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z',
  chat: 'M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z',
};

const SVG = 'http://www.w3.org/2000/svg';
export function icon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'i');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(SVG, 'path');
  p.setAttribute('d', PATHS[name] || PATHS.file);
  svg.append(p);
  return svg;
}

export function iconBtn(name, title, onClick, extra = {}) {
  return h('button.icon-btn', { type: 'button', title, attrs: { 'aria-label': title }, on: { click: onClick }, ...extra }, icon(name));
}

export function btn(label, onClick, cls = '', iconName) {
  return h(`button.btn${cls ? '.' + cls.split(' ').join('.') : ''}`, { type: 'button', on: { click: onClick } }, iconName ? icon(iconName) : null, label);
}

// ---------- toasts ----------
export function toast(text, kind = '') {
  const box = document.getElementById('toasts');
  const t = h('div.toast', { class: kind }, text);
  box.append(t);
  setTimeout(() => t.remove(), kind === 'error' ? 4200 : 2400);
}
export const toastError = (err) => toast(err?.message || String(err), 'error');

// ---------- dialogs ----------
let openDialogs = 0;
/** Opens a modal. Returns { el, body, foot, close }. onClose fires once. */
export function dialog({ title, wide = false, onClose, dismissable = true } = {}) {
  const body = h('div.db');
  const foot = h('div.df');
  const box = h('div.dialog', { class: wide ? 'wide' : '', attrs: { role: 'dialog', 'aria-modal': 'true' } },
    h('div.dh', h('h2', title || ''), dismissable ? iconBtn('close', '關閉', () => close()) : null),
    body, foot);
  const overlay = h('div.overlay', box);
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    openDialogs -= 1;
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
    onClose?.();
  }
  function onKey(e) {
    if (e.key === 'Escape' && dismissable) {
      e.stopPropagation();
      close();
    }
  }
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay && dismissable) close();
  });
  document.addEventListener('keydown', onKey, true);
  document.body.append(overlay);
  openDialogs += 1;
  return { el: box, body, foot, close };
}
export const dialogOpen = () => openDialogs > 0;

export function confirmDialog({ title, message, ok = '確定', danger = false, note }) {
  return new Promise((resolve) => {
    let result = false;
    const d = dialog({ title, onClose: () => resolve(result) });
    d.body.append(h('p', message));
    if (note) d.body.append(h('div.note', note));
    d.foot.append(
      btn('取消', () => d.close()),
      btn(ok, () => {
        result = true;
        d.close();
      }, danger ? 'danger solid' : 'primary'),
    );
    d.foot.lastChild.focus();
  });
}

/** Single text field prompt. Resolves the trimmed value or null. */
export function promptDialog({ title, label, value = '', ok = '確定', maxLength = 120, placeholder = '' }) {
  return new Promise((resolve) => {
    let result = null;
    const d = dialog({ title, onClose: () => resolve(result) });
    const input = h('input', { value, maxLength, placeholder, attrs: { autocomplete: 'off' } });
    const submit = () => {
      const v = input.value.trim();
      if (!v) return input.focus();
      result = v;
      d.close();
    };
    input.addEventListener('keydown', (e) => e.key === 'Enter' && !e.isComposing && submit());
    d.body.append(h('label.field', h('span', label), input));
    d.foot.append(btn('取消', () => d.close()), btn(ok, submit, 'primary'));
    setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
  });
}

// ---------- context menu ----------
let currentMenu = null;
export function closeMenu() {
  currentMenu?.remove();
  currentMenu = null;
}
/** items: [{label, icon, onClick, danger}] (falsy entries skipped). at: {x, y} or an element. */
export function showMenu(at, items) {
  closeMenu();
  const list = items.filter(Boolean);
  if (!list.length) return;
  const menu = h('div.menu', { attrs: { role: 'menu' } },
    list.map((it) => h('button', {
      type: 'button',
      class: it.danger ? 'danger' : '',
      on: { click: () => { closeMenu(); it.onClick(); } },
    }, icon(it.icon || 'check'), it.label)));
  document.body.append(menu);
  let x;
  let y;
  if (at instanceof Element) {
    const r = at.getBoundingClientRect();
    x = r.right - menu.offsetWidth;
    y = r.bottom + 4;
  } else {
    ({ x, y } = at);
  }
  x = Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8));
  if (y + menu.offsetHeight > innerHeight - 8) y = Math.max(8, y - menu.offsetHeight);
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  currentMenu = menu;
}
document.addEventListener('pointerdown', (e) => currentMenu && !currentMenu.contains(e.target) && closeMenu(), true);
document.addEventListener('keydown', (e) => e.key === 'Escape' && closeMenu());
window.addEventListener('blur', closeMenu);

// ---------- formatters ----------
export function fmtSize(n) {
  if (n == null) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}
export function fmtDur(sec) {
  if (!sec && sec !== 0) return '';
  const s = Math.round(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
const pad = (n) => String(n).padStart(2, '0');
export const fmtTime = (ts) => {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
export function fmtDay(ts) {
  const d = new Date(ts);
  const today = new Date();
  const y = new Date(today);
  y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return '今天';
  if (d.toDateString() === y.toDateString()) return '昨天';
  return `${d.getMonth() + 1}/${d.getDate()}（${WEEK[d.getDay()]}）`;
}
export function fmtShort(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return d.toDateString() === new Date().toDateString() ? fmtTime(ts) : `${d.getMonth() + 1}/${d.getDate()}`;
}
export function fmtDate(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${fmtTime(ts)}`;
}

// ---------- avatars ----------
const COLORS = ['#3faf5a', '#e48b3b', '#4a90d9', '#c0699f', '#8a6fd1', '#2fa7a0', '#d9644a', '#6f8f2f', '#b5884b', '#5b7bb5'];
export function avatar(name, role, seed) {
  const s = String(seed ?? name ?? '');
  let hash = 0;
  for (const ch of s) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  const first = [...String(name || '？').trim()][0] || '？';
  return h('div.avatar', {
    class: role === 'teacher' ? 'teacher' : '',
    style: `background:${role === 'teacher' ? 'var(--green-d)' : COLORS[hash % COLORS.length]}`,
    title: name,
  }, first);
}

// ---------- text ----------
const URL_RE = /\bhttps?:\/\/[^\s<>"'）」』，。！？]+/g;
/** Plain text → nodes with clickable links (opened in a new tab without opener). */
export function linkify(text) {
  const out = [];
  let last = 0;
  for (const m of String(text).matchAll(URL_RE)) {
    let url = m[0].replace(/[.,;:!?)\]]+$/, '');
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, url));
    last = m.index + url.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = h('textarea', { value: text, style: 'position:fixed;opacity:0' });
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (!ok) throw new Error('無法複製，請手動選取文字');
  }
  toast('已複製');
}

export function fileExt(name) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(name || '');
  return m ? m[1].toUpperCase() : 'FILE';
}

/** Opens a sandboxed /v/ page (HTML, SVG), or /p/ for a page in 課程資料夾, in a new tab, never on this origin's document. */
export function openView(file) {
  if (!file?.view) return;
  window.open(file.view, '_blank', 'noopener');
}

export function credit() {
  return h('div.credit', '製作者：黃政文');
}
