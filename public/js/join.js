// Student entry pages: course code entry, join form (name + optional password), and error pages.
import { get, post, saveToken, setToken, ApiError } from './api.js';
import { h, clear, btn, credit, dialog } from './ui.js';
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
  const signedIn = (res) => {
    saveToken(code, res.token, publicPc.checked);
    setToken(res.token);
    onJoined(res.group);
  };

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
      signedIn(res);
    } catch (e) {
      err.textContent = e.message;
      submitBtn.disabled = false;
    }
  }
  for (const el of [name, password]) el?.addEventListener('keydown', (e) => e.key === 'Enter' && !e.isComposing && submit());

  // Already joined on another device (or in Safari before adding to the iPhone home screen):
  // a 6-digit number from that device signs this one in as the same member.
  const linkCode = h('input.code-input', {
    maxLength: 6,
    placeholder: '000000',
    attrs: { inputmode: 'numeric', autocomplete: 'one-time-code', enterkeyhint: 'go', 'aria-label': '登入號碼' },
  });
  const linkErr = h('div.err');
  const linkBtn = btn('登入', () => link(), 'primary big block');
  async function link() {
    const n = linkCode.value.replace(/\D/g, '');
    if (n.length !== 6) {
      linkErr.textContent = '請輸入 6 位數字的登入號碼';
      linkCode.focus();
      return;
    }
    linkErr.textContent = '';
    linkBtn.disabled = true;
    try {
      signedIn(await post('/api/link', { code, linkCode: n }));
    } catch (e) {
      linkErr.textContent = e.message;
      linkBtn.disabled = false;
    }
  }
  linkCode.addEventListener('keydown', (e) => e.key === 'Enter' && !e.isComposing && link());

  const joinForm = h('div',
    h('label.field', h('span', '你的名字（群組內顯示）'), name),
    password ? h('label.field', h('span', '入群密碼（講師提供）'), password) : null,
    h('label.check', publicPc, h('span', '這是公用電腦（關閉瀏覽器後自動登出）')),
    err,
    submitBtn,
  );
  const linkForm = h('div', { hidden: true },
    h('p.muted.small', '在已經加入的裝置上，點聊天室右上角「更多」→「在其他裝置登入」，把畫面上的 6 位數字輸入這裡。'),
    h('label.field', h('span', '登入號碼'), linkCode),
    linkErr,
    linkBtn,
  );
  const toggle = h('button.text-btn', { type: 'button' }, '已經在其他裝置加入過？輸入登入號碼');
  const showLink = (on) => {
    joinForm.hidden = on;
    linkForm.hidden = !on;
    toggle.textContent = on ? '第一次加入？改填名字' : '已經在其他裝置加入過？輸入登入號碼';
    (on ? linkCode : name).focus();
  };
  toggle.addEventListener('click', () => showLink(linkForm.hidden));

  landing(app, h('div.join-card',
    h('img.hero', { src: '/img/hero.webp', alt: '' }),
    h('div.body',
      h('h1', group.name),
      h('div.teacher', `講師：${teacherName}`),
      group.description ? h('p.desc', group.description) : null,
      installBox(),
      joinForm,
      linkForm,
      h('div.center', toggle),
      h('p.muted.small', '不需要註冊帳號。這個網址只能加入這堂課的群組。'),
    ),
  ));
  (name.value ? password ?? name : name).focus();
}

/**
 * Shows a one-time 6-digit number that signs another device in as this student, e.g. the iPhone
 * home-screen app, which keeps its sign-in apart from Safari.
 */
export function linkCodeDialog() {
  let timer = 0;
  const d = dialog({ title: '在其他裝置登入', onClose: () => clearInterval(timer) });
  const number = h('div.link-code', '……');
  const left = h('div.muted.small.center');
  const again = btn('重新產生', () => make(), 'sm');
  d.body.append(
    h('ol.install-steps',
      h('li', '在另一台裝置（或 iPhone 主畫面的圖示）開啟同一個課程網址。'),
      h('li', '點加入頁下方的「已經在其他裝置加入過？輸入登入號碼」。'),
      h('li', '輸入下面的 6 位數字。'),
    ),
    number,
    left,
    h('p.muted.small', '號碼只能用一次，10 分鐘內有效。登入後兩台裝置都是你，群組裡不會多出一個同名的人。'),
  );
  d.foot.append(again, btn('完成', () => d.close(), 'primary'));

  async function make() {
    clearInterval(timer);
    again.disabled = true;
    try {
      const res = await post('/api/link-code');
      number.textContent = `${res.code.slice(0, 3)} ${res.code.slice(3)}`;
      number.classList.remove('expired');
      const tick = () => {
        const s = Math.max(0, Math.round((res.expiresAt - Date.now()) / 1000));
        if (s > 0) {
          left.textContent = `剩下 ${Math.floor(s / 60)} 分 ${String(s % 60).padStart(2, '0')} 秒`;
          return;
        }
        clearInterval(timer);
        number.classList.add('expired');
        left.textContent = '號碼已過期，請按「重新產生」。';
      };
      tick();
      timer = setInterval(tick, 1000);
    } catch (e) {
      number.textContent = '……';
      left.textContent = e.message;
    } finally {
      again.disabled = false;
    }
  }
  make();
}
