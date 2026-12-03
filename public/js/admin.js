// Teacher console (admin listener only): LINE-style group list on the left, the open group's chat on
// the right. A gid-0 "lobby" WebSocket keeps unread dots, last lines and online counts current.
import { get, post, del } from './api.js';
import { connectWs } from './ws.js';
import { openChat } from './chat.js';
import { createGroupDialog, inviteDialog, editGroupDialog, settingsDialog, summaryDialog } from './admin-dialogs.js';
import { h, clear, iconBtn, btn, toast, toastError, confirmDialog, showMenu, avatar, fmtShort, copyText, credit } from './ui.js';
import { canInstall, install, onInstallChange } from './pwa.js';

const GROUP_PATH = /^\/g\/(\d+)\/?$/;
const REFRESH_DEBOUNCE_MS = 400;

export function renderAdmin(app) {
  const groups = new Map();
  const unread = new Set();
  let activeId = null;
  let chat = null;
  let refreshTimer = null;
  document.title = 'ClassChat 講師端';

  const list = h('div.group-list');
  const urlBox = h('div.side-url');
  // Shown only while Chrome/Edge offers to install the console as its own window.
  const installBtn = iconBtn('download', '安裝成 App（沒有網址列與分頁）', () => install());
  const syncInstall = () => { installBtn.hidden = !canInstall(); };
  onInstallChange(syncInstall);
  syncInstall();
  const side = h('aside.side',
    h('div.side-head',
      h('div.brand', h('img', { src: '/img/logo.png', alt: '' }), 'ClassChat 講師端'),
      installBtn,
      iconBtn('gear', '設定', () => settingsDialog()),
    ),
    h('div.side-actions', btn('建立課程群組', create, 'primary block', 'plus')),
    list,
    urlBox,
    credit(),
  );
  const main = h('div.main');
  const shell = h('div.shell', side, main);
  clear(app, shell);

  // ---------- group list ----------
  const sortKey = (g) => g.lastAt || g.createdAt;
  function sorted() {
    return [...groups.values()].sort((a, b) =>
      Number(a.status === 'closed') - Number(b.status === 'closed') || sortKey(b) - sortKey(a));
  }

  function itemFor(g) {
    return h('button.group-item', {
      type: 'button',
      class: g.id === activeId ? 'active' : '',
      on: { click: () => openGroup(g.id) },
    },
    avatar(g.name, 'student', g.id),
    h('div.meta',
      h('div.top',
        h('span.name.ellipsis', g.name),
        g.status === 'closed' ? h('span.badge.gray', '已結束') : null,
        h('span.time', fmtShort(sortKey(g))),
      ),
      h('div.last.ellipsis', g.last || '還沒有訊息'),
      h('div.last.small', `${g.studentCount} 位學員・${g.online || 0} 人在線`),
    ),
    unread.has(g.id) ? h('span.dot', { title: '有新訊息' }) : null);
  }

  function renderList() {
    const items = sorted();
    if (!items.length) {
      clear(list, h('div.side-empty',
        h('img', { src: '/img/empty-chat.webp', alt: '' }),
        h('p', '還沒有課程群組'),
        h('p.small', '按上方「建立課程群組」開始第一堂課。'),
      ));
      return;
    }
    clear(list, items.map(itemFor));
  }

  function renderUrl(publicUrl, tunnelConfigured) {
    clear(urlBox,
      h('div.grow',
        h('div.small.muted', tunnelConfigured ? '學員入口' : '學員入口（尚未設定 Tunnel，只限本機）'),
        h('div.ellipsis', publicUrl),
      ),
      iconBtn('copy', '複製學員入口網址', () => copyText(publicUrl).catch(toastError)),
    );
  }

  async function refresh() {
    clearTimeout(refreshTimer);
    const data = await get('/api/admin/overview');
    groups.clear();
    for (const g of data.groups) groups.set(g.id, g);
    renderUrl(data.publicUrl, data.tunnelConfigured);
    renderList();
    return data;
  }

  const refreshSoon = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => refresh().catch(toastError), REFRESH_DEBOUNCE_MS);
  };

  /** Merges a group object from the server (PATCH / WS 'group' / close) into the list. */
  function mergeGroup(group) {
    const old = groups.get(group.id);
    if (!old) return refreshSoon();
    groups.set(group.id, { ...old, ...group });
    renderList();
  }

  function removeGroup(gid) {
    if (!groups.delete(gid)) return;
    unread.delete(gid);
    if (activeId === gid) closeGroup();
    else renderList();
  }

  // ---------- lobby ----------
  function onLobby(msg) {
    if (msg.t !== 'lobby') return;
    const g = groups.get(msg.gid);
    if (!g || msg.joined) {
      refreshSoon();
      if (!g) return;
    }
    const next = { ...g };
    if (msg.online != null) next.online = msg.online;
    if (msg.unsent) {
      next.last = msg.last;
      next.messageCount = Math.max(0, (g.messageCount || 0) - 1);
    } else if (msg.last != null) {
      next.last = msg.last;
      next.lastAt = msg.at;
      next.messageCount = (g.messageCount || 0) + 1;
      if (msg.gid !== activeId || document.hidden) unread.add(msg.gid);
    }
    groups.set(msg.gid, next);
    renderList();
  }

  connectWs({
    gid: 0,
    token: null,
    onMessage: onLobby,
    // After a reconnect, counts may have changed while we were away.
    onOpen: () => groups.size && refreshSoon(),
    onFatal: (code) => toast(`即時更新已中斷（${code}），請重新整理頁面`, 'error'),
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && activeId && unread.delete(activeId)) renderList();
  });

  // ---------- chat pane ----------
  function emptyMain() {
    clear(main, h('div.main-empty',
      h('img', { src: '/img/hero.webp', alt: '' }),
      h('p', '選擇左側的課程群組，或建立新群組。'),
    ));
  }

  function closeGroup() {
    chat?.destroy();
    chat = null;
    activeId = null;
    shell.classList.remove('has-group');
    emptyMain();
    renderList();
    if (location.pathname !== '/') history.pushState(null, '', '/');
  }

  function openGroup(gid, { push = true } = {}) {
    if (!groups.has(gid)) {
      toast('找不到這個群組', 'error');
      closeGroup();
      return;
    }
    unread.delete(gid);
    if (gid === activeId && chat) {
      renderList();
      return;
    }
    chat?.destroy();
    activeId = gid;
    shell.classList.add('has-group');
    renderList();
    if (push && location.pathname !== `/g/${gid}`) history.pushState(null, '', `/g/${gid}`);
    chat = openChat(main, {
      gid,
      isAdmin: true,
      headerActions: (ctx) => headerActions(gid, ctx),
      onBack: closeGroup,
      onGroup: mergeGroup,
      onFatal: (code) => {
        if (code === 4004) {
          toast('群組已刪除');
          removeGroup(gid);
        } else {
          toast(`與群組的連線已中斷（${code}）`, 'error');
        }
      },
    });
  }

  function headerActions(gid, ctx) {
    const summaryCtx = { getGroup: ctx.getGroup, switchTab: ctx.switchTab, onClosed: mergeGroup };
    return [
      iconBtn('invite', '邀請學員', () => inviteDialog(gid)),
      iconBtn('sparkle', '課程整理', () => summaryDialog(gid, summaryCtx)),
      iconBtn('more', '更多', (e) => showMenu(e.currentTarget, moreItems(gid, ctx.getGroup()))),
    ];
  }

  function moreItems(gid, group) {
    if (!group) return [];
    const run = (fn) => fn().catch(toastError);
    return [
      {
        label: '編輯群組資訊',
        icon: 'edit',
        onClick: async () => {
          const updated = await editGroupDialog(group);
          if (updated) mergeGroup(updated);
        },
      },
      { label: '開啟輸出資料夾', icon: 'folder', onClick: () => run(() => post(`/api/admin/groups/${gid}/reveal`)) },
      group.status === 'open'
        ? {
          label: '結束課程',
          icon: 'lock',
          onClick: async () => {
            const ok = await confirmDialog({
              title: '結束課程',
              message: `結束「${group.name}」後，學員只能瀏覽與下載，不能再發言或上傳。之後可以重新開放。`,
              note: '建議先按「課程整理」輸出 HTML，再結束課程。',
              ok: '結束課程',
              danger: true,
            });
            if (ok) run(async () => mergeGroup((await post(`/api/admin/groups/${gid}/close`)).group));
          },
        }
        : {
          label: '重新開放',
          icon: 'check',
          onClick: () => run(async () => mergeGroup((await post(`/api/admin/groups/${gid}/reopen`)).group)),
        },
      {
        label: '刪除群組',
        icon: 'trash',
        danger: true,
        onClick: async () => {
          const ok = await confirmDialog({
            title: '刪除群組',
            message: `確定刪除「${group.name}」？聊天紀錄、成員與學員上傳的檔案都會永久刪除，無法復原。`,
            note: '資料夾裡「連結」進來的原始檔案仍保留在你的電腦上；課程整理輸出的 HTML 也不會被刪除。',
            ok: '永久刪除',
            danger: true,
          });
          if (!ok) return;
          run(async () => {
            const r = await del(`/api/admin/groups/${gid}`);
            toast(`已刪除群組（${r.files} 個檔案）`);
            removeGroup(gid);
          });
        },
      },
    ];
  }

  async function create() {
    const group = await createGroupDialog();
    if (!group) return;
    try {
      await refresh();
    } catch (e) {
      toastError(e);
      return;
    }
    openGroup(group.id);
    inviteDialog(group.id);
  }

  // ---------- routing ----------
  function route() {
    const m = GROUP_PATH.exec(location.pathname);
    if (m) openGroup(Number(m[1]), { push: false });
    else if (activeId) closeGroup();
    else emptyMain();
  }
  window.addEventListener('popstate', route);

  emptyMain();
  refresh()
    .then(route)
    .catch((e) => {
      clear(list, h('div.side-empty', h('p', `無法載入群組：${e.message}`), btn('重試', () => refresh().then(route).catch(toastError), 'sm')));
    });

}
