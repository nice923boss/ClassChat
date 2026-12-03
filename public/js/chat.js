// One course group, LINE style: message list + composer, and the 資料夾 / 檔案 / 成員 tabs.
// Used by the student page and the teacher console. Returns { switchTab, destroy }.
import { get, post, patch, del, getToken } from './api.js';
import { connectWs } from './ws.js';
import { createSwarm } from './swarm.js';
import { uploadFile, interruptedUploads, isSameFile, abandonUpload } from './media.js';
import { createComposer, snippetOf } from './composer.js';
import { openViewer, canPreview } from './viewer.js';
import { renderDrive, chooseFolder } from './drive.js';
import { createMessageView, emptyChat, readCount } from './chat-msg.js';
import { renderFiles, renderMembers, showReplies } from './chat-lists.js';
import { h, clear, icon, iconBtn, btn, toast, toastError, confirmDialog, fmtSize, fileExt, openView, copyText } from './ui.js';

const PAGE = 60;
const TABS = [
  ['chat', '聊天', 'chat'],
  ['drive', '資料夾', 'folder'],
  ['files', '檔案', 'file'],
  ['members', '成員', 'people'],
];
const spinner = () => h('div.spinner', { style: 'margin:0 auto' });

export function openChat(container, { gid, isAdmin, headerActions, onBack, onGroup, onFatal }) {
  let state = null; // { group, me, members, announcement }
  let messages = []; // ascending by id, contiguous from the oldest loaded one to the newest
  const entries = new Map(); // message id → { m, el, readEl, repliesBtn }
  let hasMore = false;
  let loadingOlder = false;
  let online = new Set();
  let reads = []; // other members' lastRead, sorted ascending
  let lastReadSent = 0;
  let readTimer = null;
  let pinned = true;
  let unseen = 0;
  let tab = 'chat';
  let chatFromBottom = 0;
  let welcomed = false;
  let destroyed = false;
  let fatalFired = false;
  let wsConn = null;
  let drive = null;
  let filesStale = true;
  const queue = [];
  let uploading = false;

  const swarm = createSwarm({ gid, isTeacher: isAdmin });
  const isOpen = () => state?.group.status === 'open';
  const myId = () => state?.me.id;
  const download = (f) => swarm.download(f);

  function openFile(f) {
    if (canPreview(f)) openViewer(f, { onDownload: download });
    else if (f.view) openView(f);
    else download(f);
  }

  // ---------- layout ----------
  const titleName = h('b', '載入中…');
  const titleSub = h('div.sub.ellipsis');
  const headActs = h('div.row', { style: 'flex-wrap:nowrap;gap:2px' });
  const head = h('div.chat-head',
    onBack ? iconBtn('back', '返回', onBack, { class: 'back' }) : null,
    h('div.title', h('div.ellipsis', titleName), titleSub),
    headActs,
  );

  const tabBtns = new Map();
  const tabsEl = h('div.tabs', TABS.map(([key, label, ic]) => {
    const b = h('button.tab', { type: 'button', on: { click: () => switchTab(key) } }, icon(ic), h('span', label));
    tabBtns.set(key, b);
    return b;
  }));

  const announceText = h('div.text.ellipsis');
  const announceEl = h('div.announce', {
    hidden: true,
    title: '點一下跳到這則訊息',
    on: { click: () => state?.announcement && jumpTo(state.announcement.id) },
  },
  icon('megaphone'),
  announceText,
  isAdmin ? iconBtn('close', '取消公告', (e) => {
    e.stopPropagation();
    setAnnouncement(null);
  }) : null);
  const closedBar = h('div.closed-bar', { hidden: true }, '課程已結束，群組僅供瀏覽');

  const moreEl = h('div.more', { hidden: true }, spinner());
  const listEl = h('div');
  const pendingEl = h('div');
  const messagesEl = h('div.messages', moreEl, listEl, pendingEl);
  const jumpBtn = h('button.jump', { type: 'button', hidden: true, on: { click: () => scrollToBottom(true) } });
  const dropHint = h('div.drop-hint', { hidden: true }, '放開即可傳送檔案');
  const composer = createComposer({
    isAdmin,
    onSend: sendText,
    onFiles,
    getMembers: () => (state?.members ?? []).filter((m) => m.id !== myId()),
  });
  composer.el.hidden = true;
  const chatArea = h('div.pane', messagesEl, jumpBtn, dropHint);
  const chatPane = h('div.pane', chatArea, composer.el);

  const drivePane = h('div.pane', { hidden: true });
  const filesList = h('ul.items');
  const filesPane = h('div.pane', { hidden: true }, h('div.list-pane', filesList));
  const membersList = h('div');
  const membersPane = h('div.pane', { hidden: true }, h('div.list-pane', membersList));
  const panes = { chat: chatPane, drive: drivePane, files: filesPane, members: membersPane };

  clear(container, head, tabsEl, announceEl, closedBar, chatPane, drivePane, filesPane, membersPane);
  tabBtns.get('chat').classList.add('active');
  clear(listEl, h('div.chat-empty', spinner()));

  // ---------- header / group ----------
  function updateHeader() {
    if (!state) return;
    titleName.textContent = state.group.name;
    titleSub.textContent = `${state.members.length} 位成員・${online.size} 人在線`;
  }

  function applyGroup() {
    updateHeader();
    const closed = state.group.status !== 'open';
    closedBar.hidden = !closed;
    composer.el.hidden = closed;
    if (closed) composer.setReply(null);
    const a = state.announcement;
    announceEl.hidden = !a;
    announceText.textContent = a ? `${a.name}：${snippetOf(a)}` : '';
  }

  async function setAnnouncement(id) {
    try {
      await patch(`/api/admin/groups/${gid}`, { announcementId: id });
      toast(id ? '已設為公告' : '已取消公告');
    } catch (err) {
      toastError(err);
    }
  }

  // ---------- message list ----------
  const view = createMessageView({
    myId,
    isAdmin,
    isOpen,
    memberNames: () => (state?.members ?? []).map((m) => m.name),
    myName: () => state?.members.find((m) => m.id === myId())?.name ?? null,
    readLabel: (m) => {
      const n = readCount(reads, m.id);
      return n ? `已讀 ${n}` : '';
    },
    onReply: (m) => composer.setReply(m),
    onJump: (id) => jumpTo(id),
    onShowReplies: (id) => showReplies(messages.filter((x) => x.replyTo === id && !x.deleted), jumpTo),
    openFile,
    download,
    menuItems,
    onMediaLoad: () => {
      if (pinned && tab === 'chat') messagesEl.scrollTop = messagesEl.scrollHeight;
    },
  });

  function nodesFor(m, prev) {
    const { nodes, entry } = view.nodesFor(m, prev);
    entries.set(m.id, entry);
    return nodes;
  }

  /** Rebuilds the list. keep = keep the distance from the bottom (prepending older pages). */
  function renderAll(keep) {
    const fromBottom = messagesEl.scrollHeight - messagesEl.scrollTop;
    entries.clear();
    const nodes = [];
    let prev = null;
    for (const m of messages) {
      nodes.push(...nodesFor(m, prev));
      prev = m;
    }
    clear(listEl, messages.length ? nodes : emptyChat(isAdmin));
    if (keep) messagesEl.scrollTop = messagesEl.scrollHeight - fromBottom;
  }

  function addMessage(m) {
    if (entries.has(m.id) || messages.some((x) => x.id === m.id)) return;
    const mine = m.mid === myId();
    const stick = pinned || mine;
    const last = messages.at(-1);
    if (last && m.id < last.id) {
      messages = [...messages, m].sort((a, b) => a.id - b.id);
      renderAll(true);
    } else if (!messages.length) {
      messages = [m];
      renderAll(false);
    } else {
      messages = [...messages, m];
      listEl.append(...nodesFor(m, last));
    }
    if (m.replyTo) bumpReplies(m.replyTo, 1);
    if (m.file) filesChanged();
    if (stick && tab === 'chat') scrollToBottom();
    else if (!mine) {
      unseen += 1;
      updateJump();
    }
    maybeMarkRead();
  }

  function bumpReplies(parentId, delta) {
    const e = entries.get(parentId);
    if (!e || e.m.kind !== 'prompt') return;
    const updated = { ...e.m, replies: Math.max(0, (e.m.replies || 0) + delta) };
    messages = messages.map((x) => (x.id === parentId ? updated : x));
    e.m = updated;
    if (e.repliesBtn) {
      e.repliesBtn.hidden = !updated.replies;
      e.repliesBtn.textContent = `${updated.replies} 則回覆`;
    }
  }

  /** Unsent or deleted: the message leaves the list for everyone, no "已收回訊息" left behind. */
  function markDeleted(id) {
    const e = entries.get(id);
    if (!e) return;
    messages = messages
      .filter((x) => x.id !== id)
      .map((x) => (x.replyTo === id && x.reply ? { ...x, reply: { ...x.reply, text: '（已刪除的訊息）', thumb: null } } : x));
    if (e.m.replyTo) bumpReplies(e.m.replyTo, -1);
    renderAll(true);
    if (e.m.file) filesChanged();
  }

  function setMarks(marks) {
    const mine = marks.find(([id]) => id === myId());
    if (mine && mine[1] > lastReadSent) lastReadSent = mine[1];
    reads = marks.filter(([id]) => id !== myId()).map(([, r]) => r || 0).sort((a, b) => a - b);
    for (const e of entries.values()) {
      if (!e.readEl) continue;
      const n = readCount(reads, e.m.id);
      e.readEl.textContent = n ? `已讀 ${n}` : '';
    }
  }

  // ---------- message actions ----------
  function menuItems(m) {
    if (m.kind === 'system') {
      return [isAdmin && { label: '刪除', icon: 'trash', danger: true, onClick: () => unsend(m, true) }];
    }
    const f = m.file;
    const open = isOpen();
    return [
      open && { label: '回覆', icon: 'reply', onClick: () => composer.setReply(m) },
      (m.kind === 'text' || m.kind === 'prompt') && { label: '複製', icon: 'copy', onClick: () => copyText(m.body).catch(toastError) },
      f?.view && { label: '開啟網頁', icon: 'open', onClick: () => openView(f) },
      f && { label: '下載', icon: 'download', onClick: () => download(f) },
      isAdmin && { label: '設為公告', icon: 'megaphone', onClick: () => setAnnouncement(m.id) },
      isAdmin && f && { label: '存到課程資料夾', icon: 'folder', onClick: () => saveToDrive(m.id) },
      m.mid === myId() && (open || isAdmin) && { label: '收回', icon: 'trash', danger: true, onClick: () => unsend(m) },
      isAdmin && m.mid !== myId() && { label: '刪除', icon: 'trash', danger: true, onClick: () => unsend(m, true) },
    ];
  }

  /** remove = the teacher deletes someone else's message or a notice: it vanishes for everyone. */
  async function unsend(m, remove = false) {
    const ok = await confirmDialog(
      remove
        ? { title: '刪除訊息', message: '確定刪除這則訊息？所有人的聊天室都會移除它。', ok: '刪除', danger: true }
        : { title: '收回訊息', message: '確定收回這則訊息？所有人的聊天室都會移除它。', ok: '收回', danger: true },
    );
    if (!ok) return;
    try {
      await del(`/api/messages/${m.id}`);
      markDeleted(m.id);
    } catch (err) {
      toastError(err);
    }
  }

  async function saveToDrive(messageId) {
    const parentId = await chooseFolder(gid, { title: '存到課程資料夾' });
    if (parentId === undefined) return;
    try {
      await post(`/api/admin/groups/${gid}/drive/from-message`, { messageId, parentId });
      toast('已存到課程資料夾');
    } catch (err) {
      toastError(err);
    }
  }

  // ---------- scrolling, paging, read marks ----------
  const distanceFromBottom = () => messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;

  function scrollToBottom(smooth = false) {
    messagesEl.scrollTo({ top: messagesEl.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    pinned = true;
    unseen = 0;
    updateJump();
  }

  function updateJump() {
    jumpBtn.hidden = !(unseen > 0 || distanceFromBottom() > 400);
    jumpBtn.textContent = unseen > 0 ? `有 ${unseen} 則新訊息 ↓` : '回到最新 ↓';
  }

  async function loadOlder() {
    if (loadingOlder || !hasMore || !messages.length) return;
    loadingOlder = true;
    moreEl.hidden = false;
    try {
      const { messages: older } = await get(`/api/groups/${gid}/messages?before=${messages[0].id}&limit=${PAGE}`);
      if (destroyed) return;
      hasMore = older.length === PAGE;
      messages = [...older.filter((m) => !entries.has(m.id)), ...messages];
      renderAll(true);
    } catch (err) {
      toastError(err);
    } finally {
      loadingOlder = false;
      moreEl.hidden = true;
    }
  }

  async function jumpTo(id) {
    switchTab('chat');
    for (let i = 0; !entries.has(id) && hasMore && i < 20; i += 1) await loadOlder();
    const e = entries.get(id);
    if (!e) {
      toast('找不到這則訊息');
      return;
    }
    e.el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    e.el.classList.remove('flash');
    void e.el.offsetWidth; // restart the animation
    e.el.classList.add('flash');
    setTimeout(() => e.el.classList.remove('flash'), 1500);
  }

  function maybeMarkRead() {
    if (readTimer || tab !== 'chat' || document.visibilityState !== 'visible' || distanceFromBottom() > 80) return;
    if ((messages.at(-1)?.id ?? 0) <= lastReadSent) return;
    readTimer = setTimeout(() => {
      readTimer = null;
      const id = messages.at(-1)?.id ?? 0;
      if (destroyed || id <= lastReadSent) return;
      lastReadSent = id;
      post(`/api/groups/${gid}/read`, { id }).catch(() => {
        lastReadSent = 0; // try again on the next scroll or message
      });
    }, 1000);
  }

  messagesEl.addEventListener('scroll', () => {
    pinned = distanceFromBottom() < 60;
    if (pinned) unseen = 0;
    if (messagesEl.scrollTop < 150) loadOlder();
    updateJump();
    maybeMarkRead();
  });
  const onVisible = () => maybeMarkRead();
  document.addEventListener('visibilitychange', onVisible);
  // A phone keyboard opening shrinks the list: keep the newest message in view if we were at the bottom.
  const resizeObs = new ResizeObserver(() => pinned && tab === 'chat' && scrollToBottom());
  resizeObs.observe(messagesEl);

  // ---------- sending ----------
  async function sendText(kind, body, replyTo) {
    try {
      const { message } = await post(`/api/groups/${gid}/messages`, { kind, body, replyTo });
      addMessage(message);
      scrollToBottom();
    } catch (err) {
      toastError(err);
      throw err;
    }
  }

  // A pending upload card. job: {file, replyTo, uploadId, ctrl, started, progress, el, bar, note, acts}
  function uploadCard(job, name, size) {
    job.bar = h('i');
    job.note = h('div.up-note');
    job.acts = h('div.acts');
    job.el = h('div.msg.mine.uploading',
      h('div.col', h('div.file-card',
        h('div.ficon', fileExt(name)),
        h('div.grow', h('div.fname', name), h('div.fsize', fmtSize(size)), h('div.bar', job.bar), job.note, job.acts),
        iconBtn('close', '取消傳送', () => dropJob(job)),
      )),
    );
    pendingEl.append(job.el);
    return job;
  }

  function dropJob(job) {
    if (job.started) {
      job.ctrl.abort(); // uploadFile frees the server copy, pump removes the card
      return;
    }
    const i = queue.indexOf(job);
    if (i >= 0) queue.splice(i, 1);
    if (job.uploadId) abandonUpload(job.uploadId);
    job.el.remove();
  }

  function stall(job, text, ...acts) {
    job.started = false;
    job.ctrl = new AbortController();
    job.el.classList.add('stalled');
    job.note.textContent = text;
    clear(job.acts, acts);
  }

  function requeue(job) {
    job.el.classList.remove('stalled');
    job.note.textContent = '';
    clear(job.acts);
    queue.push(job);
    pump();
  }

  function onFiles(files, replyTo) {
    if (!isOpen()) {
      toast('課程已結束，無法傳送檔案', 'error');
      return;
    }
    for (const file of files) {
      queue.push(uploadCard({ file, replyTo, uploadId: null, ctrl: new AbortController(), started: false }, file.name, file.size));
    }
    if (tab === 'chat') scrollToBottom();
    pump();
  }

  // Uploads cut off on an earlier visit (page closed, phone slept): the browser can't reopen
  // the file by itself, so ask for it again and carry on from the chunks the server kept.
  function restoreInterrupted() {
    if (!isOpen()) return;
    for (const rec of interruptedUploads(gid, 'chat')) {
      const job = uploadCard({ file: null, replyTo: rec.replyTo, uploadId: rec.id, ctrl: new AbortController(), started: false }, rec.name, rec.size);
      const pick = h('input', { type: 'file', hidden: true });
      pick.addEventListener('change', async () => {
        const file = pick.files[0];
        pick.value = '';
        if (!file) return;
        if (!(await isSameFile(file, rec))) {
          toast('這不是當初上傳的那個檔案，請選同一個檔案', 'error');
          return;
        }
        job.file = file;
        requeue(job);
      });
      stall(job, '上傳中斷了，選擇同一個檔案即可接著傳', btn('選擇檔案續傳', () => pick.click(), 'sm primary'), pick);
    }
  }

  async function pump() {
    if (uploading) return;
    uploading = true;
    while (queue.length && !destroyed) {
      const job = queue.shift();
      job.started = true;
      let keep = false;
      try {
        const res = await uploadFile({
          gid,
          file: job.file,
          replyTo: job.replyTo,
          resumeId: job.uploadId,
          signal: job.ctrl.signal,
          onStart: (id) => {
            job.uploadId = id;
          },
          onProgress: (p) => {
            job.progress = p;
            job.bar.style.width = `${Math.round(p * 100)}%`;
          },
        });
        if (res.message) {
          addMessage(res.message);
          // A student's own upload is already in memory: offer it to classmates right away.
          if (!isAdmin && res.message.file) swarm.addSeed(res.message.file.id, job.file);
        }
      } catch (err) {
        keep = err.resumable && !destroyed;
        if (keep) {
          job.uploadId = err.uploadId;
          const pct = Math.round((job.progress ?? 0) * 100);
          stall(job, `上傳中斷（已傳 ${pct}%），連線恢復後按續傳`, btn('續傳', () => requeue(job), 'sm primary'));
        } else if (err.name !== 'AbortError') {
          toastError(new Error(`${job.file.name}：${err.message}`));
        }
      } finally {
        if (!keep) job.el.remove();
      }
    }
    uploading = false;
  }

  // Drag files onto the chat (desktop), like dropping into a LINE chat window.
  let dragDepth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
  chatArea.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth += 1;
    dropHint.hidden = !isOpen();
  });
  chatArea.addEventListener('dragover', (e) => hasFiles(e) && e.preventDefault());
  chatArea.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) dropHint.hidden = true;
  });
  chatArea.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    dropHint.hidden = true;
    const files = [...e.dataTransfer.files];
    if (files.length) composer.takeFiles(files);
  });
  // Files dropped anywhere else must not make the browser navigate away from the chat.
  const blockDrop = (e) => hasFiles(e) && e.preventDefault();
  window.addEventListener('dragover', blockDrop);
  window.addEventListener('drop', blockDrop);

  // ---------- tabs ----------
  async function loadFiles() {
    filesStale = false;
    const ok = await renderFiles(filesList, {
      gid,
      isAdmin,
      openFile,
      download,
      onJump: jumpTo,
      onSave: saveToDrive,
      alive: () => !destroyed,
    });
    if (!ok) filesStale = true;
  }

  function filesChanged() {
    filesStale = true;
    if (tab === 'files') loadFiles();
  }

  function showMembers() {
    if (state) renderMembers(membersList, { members: state.members, online, myId: myId(), isAdmin });
  }

  function switchTab(key) {
    if (key === tab) return;
    if (tab === 'chat') chatFromBottom = pinned ? 0 : messagesEl.scrollHeight - messagesEl.scrollTop;
    tab = key;
    for (const [k, b] of tabBtns) b.classList.toggle('active', k === key);
    for (const [k, p] of Object.entries(panes)) p.hidden = k !== key;
    if (key === 'chat') {
      messagesEl.scrollTop = chatFromBottom ? messagesEl.scrollHeight - chatFromBottom : messagesEl.scrollHeight;
      updateJump();
      maybeMarkRead();
    } else if (key === 'drive') {
      if (!drive) drive = renderDrive(drivePane, { gid, isAdmin, swarm });
      else drive.refresh();
    } else if (key === 'files') {
      if (filesStale) loadFiles();
    } else if (key === 'members') {
      showMembers();
    }
  }

  // ---------- live updates ----------
  function fatal(code) {
    if (fatalFired || destroyed) return;
    fatalFired = true;
    onFatal?.(code);
  }

  function setMembers(members) {
    state = { ...state, members };
    updateHeader();
    if (tab === 'members') showMembers();
  }

  function onWs(msg) {
    if (swarm.onMessage(msg)) return;
    switch (msg.t) {
      case 'presence':
        online = new Set(msg.online);
        updateHeader();
        if (tab === 'members') showMembers();
        break;
      case 'reads':
        setMarks(msg.marks);
        break;
      case 'msg':
        addMessage(msg.m);
        break;
      case 'del':
        markDeleted(msg.id);
        break;
      case 'member':
        if (state) setMembers([...state.members.filter((m) => m.id !== msg.member.id), msg.member]);
        break;
      case 'kicked':
        if (state) setMembers(state.members.filter((m) => m.id !== msg.id));
        break;
      case 'group':
        if (!state) break;
        state = { ...state, group: { ...state.group, ...msg.group }, announcement: msg.announcement ?? null };
        applyGroup();
        renderAll(true); // reply buttons depend on open / closed
        onGroup?.(state.group);
        break;
      case 'gone':
        fatal(4004);
        break;
      case 'drive':
        drive?.refresh();
        break;
      default:
        break;
    }
  }

  /** After a reconnect: reload what is on screen (catches deletions) plus anything new. */
  async function catchUp() {
    const reloadAll = messages.length > 0 && messages.length <= 400;
    const from = reloadAll ? messages[0].id - 1 : (messages.at(-1)?.id ?? 0);
    try {
      const [st, { messages: fresh }] = await Promise.all([
        get(`/api/groups/${gid}/state`),
        get(`/api/groups/${gid}/messages?after=${from}&limit=500`),
      ]);
      if (destroyed) return;
      state = st;
      applyGroup();
      if (reloadAll) {
        messages = fresh;
        renderAll(true);
        if (pinned) scrollToBottom();
      } else {
        for (const m of fresh) addMessage(m);
      }
      if (tab === 'members') showMembers();
      drive?.refresh();
      filesChanged();
    } catch (err) {
      toastError(err);
    }
  }

  async function init() {
    try {
      const [st, { messages: first }] = await Promise.all([
        get(`/api/groups/${gid}/state`),
        get(`/api/groups/${gid}/messages?limit=${PAGE}`),
      ]);
      if (destroyed) return;
      state = st;
      online = new Set(st.online);
      messages = first;
      hasMore = first.length === PAGE;
    } catch (err) {
      if (destroyed) return;
      titleName.textContent = '無法載入群組';
      clear(listEl, h('div.chat-empty', h('p', err.message), btn('重試', init, 'primary')));
      return;
    }
    applyGroup();
    clear(headActs, headerActions?.({ getGroup: () => state?.group, switchTab }) ?? []);
    renderAll(false);
    restoreInterrupted();
    scrollToBottom();
    wsConn = connectWs({
      gid,
      token: getToken(),
      onOpen: (w) => {
        swarm.attach((o) => wsConn?.send(o) ?? false, w.conn);
        online = new Set(w.online ?? []);
        setMarks(w.marks ?? []);
        updateHeader();
        if (welcomed) catchUp();
        welcomed = true;
        maybeMarkRead();
      },
      onMessage: (msg) => msg.t !== 'welcome' && onWs(msg),
      onFatal: fatal,
    });
  }

  init();

  return {
    switchTab,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      wsConn?.close();
      swarm.close();
      drive?.destroy();
      clearTimeout(readTimer);
      resizeObs.disconnect();
      for (const job of queue.splice(0)) job.ctrl.abort();
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('dragover', blockDrop);
      window.removeEventListener('drop', blockDrop);
    },
  };
}
