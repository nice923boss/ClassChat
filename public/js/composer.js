// LINE-style input bar: attach / photo buttons, auto-growing textarea, reply bar, and the
// teacher's "提示詞模式" toggle. Enter sends on desktop; on phones Enter is a newline (LINE does the same).
import { h, icon, iconBtn } from './ui.js';

const COARSE = matchMedia('(pointer: coarse)');

/** Short text for a message in the reply bar and in quotes. */
export function snippetOf(m) {
  if (!m) return '';
  if (m.deleted) return '（已收回的訊息）';
  if (m.kind === 'image') return '[圖片]';
  if (m.kind === 'video') return '[影片]';
  if (m.kind === 'audio') return '[語音]';
  if (m.kind === 'file') return `[檔案] ${m.file?.name ?? ''}`.trim();
  if (m.kind === 'prompt') return `[提示詞] ${m.body}`;
  return m.body;
}

/**
 * onSend(kind, body, replyTo) → Promise (rejects to keep the text), onFiles(files[], replyTo).
 * Returns { el, setReply(message|null), focus() }.
 */
export function createComposer({ isAdmin, onSend, onFiles }) {
  let reply = null;
  let promptMode = false;
  let sending = false;

  const ta = h('textarea', { rows: 1, placeholder: '輸入訊息', maxLength: 20000, attrs: { 'aria-label': '輸入訊息', enterkeyhint: 'send' } });
  const replyText = h('div.grow.ellipsis');
  const replyBar = h('div.reply-bar', { hidden: true }, icon('reply'), replyText, iconBtn('close', '取消回覆', () => setReply(null)));
  const modeTip = h('div.mode-tip', { hidden: true }, '提示詞模式：送出後以「講師提示詞」卡片顯示，學員可以一鍵複製。');

  const pickAny = h('input', { type: 'file', multiple: true, hidden: true });
  const pickMedia = h('input', { type: 'file', multiple: true, hidden: true, accept: 'image/*,video/*' });
  for (const input of [pickAny, pickMedia]) {
    input.addEventListener('change', () => {
      const files = [...input.files];
      input.value = '';
      if (files.length) takeFiles(files);
    });
  }

  const bulb = isAdmin ? iconBtn('bulb', '提示詞模式', () => setPromptMode(!promptMode)) : null;
  const sendBtn = iconBtn('send', '傳送', () => send(), { class: 'send' });

  const el = h('div.composer',
    replyBar,
    modeTip,
    h('div.bar',
      iconBtn('attach', '傳送檔案', () => pickAny.click()),
      iconBtn('image', '傳送照片或影片', () => pickMedia.click()),
      bulb,
      ta,
      sendBtn,
    ),
    pickAny,
    pickMedia,
  );

  function grow() {
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight + 2, 160)}px`;
  }

  function setPromptMode(on) {
    promptMode = on;
    el.classList.toggle('prompt-mode', on);
    bulb?.classList.toggle('on', on);
    modeTip.hidden = !on;
    ta.placeholder = on ? '輸入要給學員的提示詞' : '輸入訊息';
    ta.focus();
  }

  function setReply(m) {
    reply = m;
    replyBar.hidden = !m;
    replyText.textContent = m ? `回覆 ${m.name}：${snippetOf(m)}` : '';
    if (m) ta.focus();
  }

  function takeFiles(files) {
    onFiles(files, reply?.id ?? null);
    setReply(null);
  }

  async function send() {
    const body = ta.value.trim();
    if (!body || sending) return;
    sending = true;
    sendBtn.disabled = true;
    try {
      await onSend(promptMode ? 'prompt' : 'text', body, reply?.id ?? null);
      ta.value = '';
      grow();
      setReply(null);
      if (promptMode) setPromptMode(false);
    } catch {
      /* the caller shows the error; keep the text so nothing is lost */
    } finally {
      sending = false;
      sendBtn.disabled = false;
      ta.focus();
    }
  }

  ta.addEventListener('input', grow);
  ta.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
    if (COARSE.matches) return;
    e.preventDefault();
    send();
  });
  ta.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files ?? [])];
    if (!files.length) return;
    e.preventDefault();
    takeFiles(files);
  });

  return {
    el,
    setReply,
    takeFiles,
    focus: () => ta.focus(),
  };
}
