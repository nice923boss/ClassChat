// Message rendering for the chat list: bubbles, prompt cards, media, file cards, day separators,
// LINE-style grouping of consecutive messages, and the right-click / long-press menu.
import { h, icon, btn, showMenu, fmtSize, fmtDur, fmtTime, fmtDay, avatar, linkify, copyText, fileExt, openView, toastError } from './ui.js';

const GROUP_GAP_MS = 3 * 60 * 1000;

export const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();

/** CSS size that keeps the image's aspect ratio inside maxW × maxH, so layout does not jump on load. */
function boxStyle(f, maxW = 260, maxH = 320) {
  if (!f?.w || !f?.h) return null;
  const s = Math.min(1, maxW / f.w, maxH / f.h);
  return `width:${Math.round(f.w * s)}px;aspect-ratio:${f.w}/${f.h}`;
}

/** How many of the sorted lastRead values are ≥ id (binary search). */
export function readCount(sortedReads, id) {
  let lo = 0;
  let hi = sortedReads.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sortedReads[mid] >= id) hi = mid;
    else lo = mid + 1;
  }
  return sortedReads.length - lo;
}

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let mentionCache = { key: null, re: null };

/** RegExp matching "@name" for the given member names, longest name first ("@小明明" before "@小明"). */
function mentionRe(names) {
  const key = names.join('\n');
  if (mentionCache.key !== key) {
    const sorted = [...names].filter(Boolean).sort((a, b) => b.length - a.length);
    mentionCache = { key, re: sorted.length ? new RegExp(`@(${sorted.map(escRe).join('|')})`, 'g') : null };
  }
  return mentionCache.re;
}

/** Wraps "@成員名字" in the linkified text in a highlight; a mention of me stands out more. */
function mentionify(parts, names, myName) {
  const re = mentionRe(names);
  if (!re) return parts;
  return parts.flatMap((p) => {
    if (typeof p !== 'string') return [p];
    const out = [];
    let last = 0;
    for (const m of p.matchAll(re)) {
      if (m.index > last) out.push(p.slice(last, m.index));
      out.push(h('span.mention', { class: m[1] === myName ? 'me' : '' }, m[0]));
      last = m.index + m[0].length;
    }
    if (last < p.length) out.push(p.slice(last));
    return out;
  });
}

export function emptyChat(isAdmin) {
  return h('div.chat-empty',
    h('img', { src: '/img/empty-chat.webp', alt: '' }),
    h('p', isAdmin ? '發第一則訊息，或按燈泡切到提示詞模式，發布提示詞給學員。' : '還沒有訊息，跟大家打聲招呼吧！'),
  );
}

/** Right click on desktop, 500 ms press on touch screens. getItems() is evaluated when the menu opens. */
function attachMenu(el, getItems) {
  let timer = null;
  let start = null;
  let fired = false;
  // The menu opens under the finger; the release must not "click" the item that is now under it.
  const blockClick = (e) => {
    e.stopPropagation();
    e.preventDefault();
    document.removeEventListener('click', blockClick, true);
  };
  const cancel = () => {
    clearTimeout(timer);
    timer = null;
    if (!fired) return;
    fired = false;
    setTimeout(() => document.removeEventListener('click', blockClick, true), 350);
  };
  el.addEventListener('contextmenu', (e) => {
    if (e.target.closest('a, audio, video')) return;
    e.preventDefault();
    showMenu({ x: e.clientX, y: e.clientY }, getItems());
  });
  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch') return;
    start = { x: e.clientX, y: e.clientY };
    timer = setTimeout(() => {
      timer = null;
      fired = true;
      document.addEventListener('click', blockClick, true);
      showMenu(start, getItems());
    }, 500);
  });
  el.addEventListener('pointermove', (e) => {
    if (timer && start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) cancel();
  });
  el.addEventListener('pointerup', cancel);
  el.addEventListener('pointercancel', cancel);
}

/**
 * ctx: { myId(), isOpen(), readLabel(m), onReply(m), onJump(id), onShowReplies(id),
 *        openFile(f), download(f), menuItems(m), onMediaLoad() }
 * nodesFor(m, prev) → { nodes, entry } where entry = { m, el, readEl, repliesBtn }.
 */
export function createMessageView(ctx) {
  function startsBlock(prev, m) {
    if (!prev || prev.kind === 'system' || prev.deleted || m.kind === 'prompt' || prev.kind === 'prompt') return true;
    return prev.mid !== m.mid || m.at - prev.at > GROUP_GAP_MS || !sameDay(prev.at, m.at);
  }

  const richText = (body) => mentionify(linkify(body), ctx.memberNames(), ctx.myName());

  function quoteEl(m) {
    if (!m.reply) return null;
    return h('div.quote', {
      on: {
        click: (e) => {
          e.stopPropagation();
          ctx.onJump(m.reply.id);
        },
      },
    },
    m.reply.thumb ? h('img', { src: m.reply.thumb, alt: '' }) : null,
    h('div.grow', h('b', m.reply.name), h('div.ellipsis', m.reply.text)));
  }

  function promptCard(m, entry) {
    const repliesBtn = h('button.btn.sm', { type: 'button', hidden: !m.replies, on: { click: () => ctx.onShowReplies(m.id) } }, `${m.replies} 則回覆`);
    entry.repliesBtn = repliesBtn;
    return h('div.prompt-card',
      h('div.ph', icon('bulb'), '講師提示詞'),
      h('div.pb', richText(m.body)),
      h('div.pf',
        btn('複製提示詞', () => copyText(m.body).catch(toastError), 'sm primary', 'copy'),
        ctx.isOpen() ? btn('回覆', () => ctx.onReply(m), 'sm', 'reply') : null,
        repliesBtn,
      ),
    );
  }

  function contentFor(m, entry) {
    const f = m.file;
    if (m.kind === 'prompt') return promptCard(m, entry);
    if (m.kind === 'text') return h('div.bubble', quoteEl(m), richText(m.body));
    if (!f) return h('div.bubble.deleted', '檔案已不存在');
    const onLoad = { load: ctx.onMediaLoad };
    if (m.kind === 'image' && f.mime !== 'image/svg+xml') {
      const img = h('img', { src: f.thumb || f.url, alt: f.name, style: boxStyle(f), on: onLoad });
      return h('div.bubble.media', { on: { click: () => ctx.openFile(f) } }, quoteEl(m), img);
    }
    if (m.kind === 'video') {
      const still = f.thumb
        ? h('img', { src: f.thumb, alt: f.name, style: boxStyle(f), on: onLoad })
        : h('div', { style: 'width:220px;height:124px;background:#2f3437' });
      return h('div.bubble.media', quoteEl(m),
        h('div.vthumb', { on: { click: () => ctx.openFile(f) } }, still, h('div.play', icon('play')), f.dur ? h('span.dur', fmtDur(f.dur)) : null));
    }
    if (m.kind === 'audio') {
      return h('div.bubble', quoteEl(m), h('audio', { src: f.url, controls: true, preload: 'none' }));
    }
    const card = h('div.file-card',
      h('div.ficon', fileExt(f.name)),
      h('div.grow',
        h('div.fname', f.name),
        h('div.fsize', fmtSize(f.size)),
        h('div.acts',
          f.view ? btn('開啟網頁', () => openView(f), 'sm primary', 'open') : null,
          btn('下載', () => ctx.download(f), 'sm', 'download'),
        ),
      ),
    );
    return m.reply ? h('div', quoteEl(m), card) : card;
  }

  function nodesFor(m, prev) {
    const nodes = [];
    if (!prev || !sameDay(prev.at, m.at)) nodes.push(h('div.day', h('span', fmtDay(m.at))));
    const entry = { m, el: null, readEl: null, repliesBtn: null };
    const mine = m.mid === ctx.myId();
    if (m.kind === 'system') {
      entry.el = h('div.sys', { dataset: { id: m.id } }, h('span', m.body));
    } else {
      const cont = !startsBlock(prev, m);
      const classes = [mine && 'mine', cont && 'cont', m.kind === 'prompt' && 'prompt'].filter(Boolean).join(' ');
      if (mine) entry.readEl = h('div', ctx.readLabel(m));
      entry.el = h('div.msg', { class: classes, dataset: { id: m.id } },
        mine ? null : avatar(m.name, m.role, m.mid),
        h('div.col',
          mine ? null : h('div.who', m.role === 'teacher' ? `${m.name}（講師）` : m.name),
          h('div.line', contentFor(m, entry), h('div.stamp', entry.readEl, fmtTime(m.at))),
        ),
      );
      attachMenu(entry.el, () => ctx.menuItems(entry.m));
    }
    // System notices ("加入群組"…): only the teacher gets a menu, to delete them.
    if (ctx.isAdmin && m.kind === 'system') attachMenu(entry.el, () => ctx.menuItems(entry.m));
    nodes.push(entry.el);
    return { nodes, entry };
  }

  return { nodesFor };
}
