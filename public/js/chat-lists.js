// The 檔案 and 成員 tabs of a group, and the "N 則回覆" dialog of a prompt card.
import { get, post } from './api.js';
import { snippetOf } from './composer.js';
import { h, clear, iconBtn, btn, toast, toastError, dialog, confirmDialog, fmtSize, fmtShort, avatar, fileExt, openView } from './ui.js';

const spinnerRow = () => h('li.list-empty', h('div.spinner', { style: 'margin:0 auto' }));

/**
 * Fills listEl with every file sent in the chat. Resolves false when loading failed (an error row
 * with 重試 is shown). ctx: { gid, isAdmin, openFile(f), download(f), onJump(id), onSave(messageId), alive() }
 */
export async function renderFiles(listEl, ctx) {
  if (!listEl.childElementCount) clear(listEl, spinnerRow());
  let files;
  try {
    ({ files } = await get(`/api/groups/${ctx.gid}/files`));
  } catch (err) {
    if (ctx.alive()) clear(listEl, h('li.list-empty', h('p', err.message), btn('重試', () => renderFiles(listEl, ctx), 'sm')));
    return false;
  }
  if (!ctx.alive()) return true;
  if (!files.length) {
    clear(listEl, h('li.list-empty',
      h('img', { src: '/img/empty-folder.webp', alt: '' }),
      h('p', '聊天室裡還沒有檔案'),
      h('p.small', '大家在聊天室傳的照片、影片和檔案都會整理在這裡。'),
    ));
    return true;
  }
  clear(listEl, files.map((f) => h('li.item',
    h('div.thumb', { on: { click: () => ctx.openFile(f) } }, f.thumb ? h('img', { src: f.thumb, alt: '', loading: 'lazy' }) : fileExt(f.name)),
    h('div.meta', { on: { click: () => ctx.openFile(f) } },
      h('div.nm', f.name),
      h('div.sub', [f.uploader, fmtSize(f.size), fmtShort(f.sentAt)].filter(Boolean).join('・')),
    ),
    h('div.acts',
      f.view ? iconBtn('open', '開啟網頁', () => openView(f)) : null,
      iconBtn('download', '下載', () => ctx.download(f)),
      iconBtn('chat', '在聊天室中顯示', () => ctx.onJump(f.messageId)),
      ctx.isAdmin ? iconBtn('folder', '存到課程資料夾', () => ctx.onSave(f.messageId)) : null,
    ),
  )));
  return true;
}

async function kick(m) {
  const ok = await confirmDialog({
    title: '移出學員',
    message: `確定把「${m.name}」移出群組？對方會立刻離開聊天室，之後可以用網址重新加入。`,
    ok: '移出',
    danger: true,
  });
  if (!ok) return;
  try {
    await post(`/api/admin/members/${m.id}/kick`);
    toast(`已移出 ${m.name}`);
  } catch (err) {
    toastError(err);
  }
}

/** members: [{id, name, role}], online: Set of member ids. */
export function renderMembers(el, { members, online, myId, isAdmin }) {
  const row = (m) => h('li.item.member',
    avatar(m.name, m.role, m.id),
    h('div.meta', { style: 'cursor:default' },
      h('div.nm', m.name, m.id === myId ? '（你）' : '', online.has(m.id) ? h('span.online', { title: '在線' }) : null),
      h('div.sub', online.has(m.id) ? '在線' : '離線'),
    ),
    isAdmin && m.role !== 'teacher' ? btn('移出', () => kick(m), 'sm danger') : null,
  );
  const teachers = members.filter((m) => m.role === 'teacher');
  const students = members
    .filter((m) => m.role !== 'teacher')
    .sort((a, b) => Number(online.has(b.id)) - Number(online.has(a.id)));
  clear(el,
    h('div.section-title', '講師'),
    h('ul.items', teachers.map(row)),
    h('div.section-title', `學員（${students.length}）`),
    students.length ? h('ul.items', students.map(row)) : h('div.list-empty.small', '還沒有學員加入'),
  );
}

/** Lists the loaded replies to a prompt; clicking one jumps to it in the chat. */
export function showReplies(replies, onJump) {
  const d = dialog({ title: `提示詞的回覆（${replies.length}）`, wide: true });
  d.body.append(h('ul.items', replies.map((r) => {
    const jump = {
      click: () => {
        d.close();
        onJump(r.id);
      },
    };
    return h('li.item',
      avatar(r.name, r.role, r.mid),
      h('div.meta', { on: jump }, h('div.nm', r.name), h('div.sub', `${fmtShort(r.at)}・${snippetOf(r)}`)),
      r.file?.thumb ? h('div.thumb', { on: jump }, h('img', { src: r.file.thumb, alt: '' })) : null,
    );
  })));
  d.foot.append(btn('關閉', () => d.close()));
}
