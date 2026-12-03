// LINE-style input bar: attach / photo buttons, auto-growing textarea, reply bar, and the
// teacher's "提示詞模式" toggle. Enter sends on desktop; on phones Enter is a newline (LINE does the same).
import { h, icon, iconBtn, avatar } from './ui.js';

const COARSE = matchMedia('(pointer: coarse)');

/** Short text for a message in the reply bar and in quotes. */
export function snippetOf(m) {
  if (!m) return '';
  if (m.deleted) return '（已刪除的訊息）';
  if (m.kind === 'image') return '[圖片]';
  if (m.kind === 'video') return '[影片]';
  if (m.kind === 'audio') return '[語音]';
  if (m.kind === 'file') return `[檔案] ${m.file?.name ?? ''}`.trim();
  if (m.kind === 'prompt') return `[提示詞] ${m.body}`;
  return m.body;
}

/**
 * onSend(kind, body, replyTo) → Promise (rejects to keep the text), onFiles(files[], replyTo).
 * getMembers() → [{ id, name, role }] who can be @-mentioned (everyone but me).
 * Returns { el, setReply(message|null), focus() }.
 */
export function createComposer({ isAdmin, onSend, onFiles, getMembers = () => [] }) {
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

  const mentionPop = h('div.mention-pop', { hidden: true, attrs: { role: 'listbox', 'aria-label': '提及成員' } });
  let mention = null; // { start, items, index } while the @ list is open

  const el = h('div.composer',
    mentionPop,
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

  // ---------- @ mentions ----------
  /** The "@xxx" being typed right before the caret, if any. */
  function mentionQuery() {
    const caret = ta.selectionStart;
    if (caret !== ta.selectionEnd) return null;
    const m = /(?:^|\s)@([^\s@]{0,20})$/.exec(ta.value.slice(0, caret));
    return m ? { start: caret - m[1].length - 1, q: m[1].toLowerCase() } : null;
  }

  function updateMention() {
    const q = mentionQuery();
    const items = q ? getMembers().filter((m) => m.name.toLowerCase().includes(q.q)).slice(0, 8) : [];
    if (!items.length) return closeMention();
    mention = { start: q.start, items, index: 0 };
    renderMention();
  }

  function renderMention() {
    mentionPop.replaceChildren(...mention.items.map((m, i) => h('button', {
      type: 'button',
      class: i === mention.index ? 'on' : '',
      attrs: { role: 'option' },
      // mousedown would move focus off the textarea and lose the caret.
      on: { mousedown: (e) => e.preventDefault(), click: () => pickMention(m) },
    }, avatar(m.name, m.role, m.id), h('span', m.role === 'teacher' ? `${m.name}（講師）` : m.name))));
    mentionPop.hidden = false;
  }

  function closeMention() {
    mention = null;
    mentionPop.hidden = true;
  }

  function pickMention(m) {
    const text = `@${m.name} `;
    ta.value = ta.value.slice(0, mention.start) + text + ta.value.slice(ta.selectionStart);
    const pos = mention.start + text.length;
    ta.setSelectionRange(pos, pos);
    closeMention();
    grow();
    ta.focus();
  }

  /** Arrow keys, Enter / Tab and Esc drive the open @ list; returns true when the key was used. */
  function mentionKey(e) {
    if (!mention || e.isComposing || e.keyCode === 229) return false;
    const n = mention.items.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      mention.index = (mention.index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
      renderMention();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      pickMention(mention.items[mention.index]);
    } else if (e.key === 'Escape') {
      closeMention();
    } else {
      return false;
    }
    e.preventDefault();
    return true;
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

  ta.addEventListener('input', () => {
    grow();
    updateMention();
  });
  ta.addEventListener('click', updateMention);
  ta.addEventListener('blur', closeMention);
  ta.addEventListener('keydown', (e) => {
    if (mentionKey(e)) return;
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
