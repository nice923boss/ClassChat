// Student entry pages: course code entry, join form (name + optional password), and error pages.
import { get, post, saveToken, setToken, ApiError } from './api.js';
import { h, clear, btn, credit } from './ui.js';
import { installBox } from './pwa.js';

const NAME_KEY = 'cc.name';

function landing(app, card) {
  clear(app, h('div.landing', card, credit()));
}

function brand() {
  return h('div.brand', h('img', { src: '/img/logo.png', alt: '' }), 'ClassChat 課堂群組');
}

/** "/" without a code: one box for the 4-character code shown by the teacher. */
export function renderCodeEntry(app, onCode) {
  const input = h('input.code-input', {
    maxLength: 4,
    placeholder: 'ABCD',
    attrs: { autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', 'aria-label': '課程代碼' },
  });
  const err = h('div.err');
  const submit = () => {
    const code = input.value.trim().toUpperCase();
    if (!/^[2-9A-Z]{4}$/.test(code)) {
      err.textContent = '請輸入講師提供的 4 碼課程代碼';
      input.focus();
      return;
    }
    onCode(code);
  };
  input.addEventListener('keydown', (e) => e.key === 'Enter' && !e.isComposing && submit());
  landing(app, h('div.join-card',
    h('img.hero', { src: '/img/hero.webp', alt: '' }),
    h('div.body',
      brand(),
      h('p.muted', '輸入講師提供的課程代碼，或直接開啟講師給的網址。'),
      h('label.field', h('span', '課程代碼'), input),
      err,
      btn('前往課程', submit, 'primary big block'),
    ),
  ));
  input.focus();
}

/** Course not found, closed, deleted, or signed out. */
export function renderLost(app, { title, message, retry, action }) {
  landing(app, h('div.join-card',
    h('div.lost',
      h('img', { src: '/img/lost.webp', alt: '' }),
      h('h1', title),
      h('p.muted', message),
      retry ? btn('重新整理', retry, 'primary') : null,
      action ? btn(action.label, action.onClick, 'primary') : null,
    ),
  ));
}

/** Join form for /CODE. Calls onJoined(group) after the token is stored. */
export async function renderJoin(app, code, onJoined) {
  let info;
  try {
    info = await get(`/api/public/groups/${encodeURIComponent(code)}`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      renderLost(app, { title: '找不到這個課程', message: '請確認網址是否正確，或向講師索取新的網址。' });
    } else {
      renderLost(app, { title: '暫時無法開啟', message: err.message, retry: () => renderJoin(app, code, onJoined) });
    }
    return;
  }
  const { group, teacherName } = info;
  document.title = `${group.name}｜ClassChat`;
  if (group.status === 'closed') {
    renderLost(app, { title: '課程已結束', message: `「${group.name}」已經結束，無法再加入。如需課程資料，請聯絡講師。` });
    return;
  }

  const name = h('input', {
    value: localStorage.getItem(NAME_KEY) || '',
    maxLength: 20,
    placeholder: '例如：王小明',
    attrs: { autocomplete: 'nickname', enterkeyhint: 'go' },
  });
  const password = group.hasPassword
    ? h('input', { type: 'password', maxLength: 100, attrs: { autocomplete: 'off', enterkeyhint: 'go' } })
    : null;
  const publicPc = h('input', { type: 'checkbox' });
  const err = h('div.err');
  const submitBtn = btn('加入群組', () => submit(), 'primary big block');

  async function submit() {
    const n = name.value.trim();
    if (!n) {
      err.textContent = '請輸入名字';
      name.focus();
      return;
    }
    if (password && !password.value) {
      err.textContent = '請輸入入群密碼';
      password.focus();
      return;
    }
    err.textContent = '';
    submitBtn.disabled = true;
    try {
      const res = await post('/api/join', { code, name: n, password: password?.value ?? '' });
      localStorage.setItem(NAME_KEY, n);
      saveToken(code, res.token, publicPc.checked);
      setToken(res.token);
      onJoined(res.group);
    } catch (e) {
      err.textContent = e.message;
      submitBtn.disabled = false;
    }
  }
  for (const el of [name, password]) el?.addEventListener('keydown', (e) => e.key === 'Enter' && !e.isComposing && submit());

  landing(app, h('div.join-card',
    h('img.hero', { src: '/img/hero.webp', alt: '' }),
    h('div.body',
      h('h1', group.name),
      h('div.teacher', `講師：${teacherName}`),
      group.description ? h('p.desc', group.description) : null,
      installBox(),
      h('label.field', h('span', '你的名字（群組內顯示）'), name),
      password ? h('label.field', h('span', '入群密碼（講師提供）'), password) : null,
      h('label.check', publicPc, h('span', '這是公用電腦（關閉瀏覽器後自動登出）')),
      err,
      submitBtn,
      h('p.muted.small', '不需要註冊帳號。這個網址只能加入這堂課的群組。'),
    ),
  ));
  (name.value ? password ?? name : name).focus();
}
