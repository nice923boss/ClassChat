// 課程資料夾: a cloud-drive-like view that lives inside one course group. The teacher puts files in
// (upload, save from chat, or link files on this PC by path without copying); students browse and
// download through the swarm.
import { get, post, patch, del } from './api.js';
import { uploadFile } from './media.js';
import { openViewer, canPreview } from './viewer.js';
import {
  h, clear, icon, iconBtn, btn, toast, toastError, dialog, confirmDialog, promptDialog, showMenu,
  fmtSize, fmtShort, fileExt, openView,
} from './ui.js';

const collator = new Intl.Collator('zh-Hant', { numeric: true, sensitivity: 'base' });
const byKindThenName = (a, b) => (a.kind === b.kind ? collator.compare(a.name, b.name) : a.kind === 'folder' ? -1 : 1);

function childrenOf(items, parentId) {
  return items.filter((i) => i.parentId === parentId).sort(byKindThenName);
}

/** Folder chooser. Resolves a folder id, null for the top level, or undefined when cancelled. */
export async function chooseFolder(gid, { title = '選擇資料夾', ok = '放到這裡', exclude = null } = {}) {
  let items;
  try {
    ({ items } = await get(`/api/groups/${gid}/drive`));
  } catch (err) {
    toastError(err);
    return undefined;
  }
  const folders = items.filter((i) => i.kind === 'folder');
  const blocked = new Set();
  if (exclude != null) {
    const stack = [exclude];
    while (stack.length) {
      const id = stack.pop();
      blocked.add(id);
      for (const f of folders) if (f.parentId === id) stack.push(f.id);
    }
  }
  return new Promise((resolve) => {
    let result;
    let selected = null;
    const d = dialog({ title, onClose: () => resolve(result) });
    const list = h('ul.items');
    const rows = [];
    const row = (id, name, depth) => {
      const li = h('li.item', {
        style: `padding-left:${14 + depth * 22}px;cursor:pointer`,
        on: {
          click: () => {
            selected = id;
            for (const r of rows) r.el.style.background = r.id === id ? 'var(--green-l)' : '';
          },
          dblclick: () => {
            result = id;
            d.close();
          },
        },
      }, h('div.thumb.folder', icon(id == null ? 'folderOpen' : 'folder')), h('div.meta', h('div.nm', name)));
      rows.push({ id, el: li });
      list.append(li);
    };
    row(null, '課程資料夾（最上層）', 0);
    const walk = (parentId, depth) => {
      for (const f of childrenOf(folders, parentId)) {
        if (blocked.has(f.id)) continue;
        row(f.id, f.name, depth);
        walk(f.id, depth + 1);
      }
    };
    walk(null, 1);
    rows[0].el.style.background = 'var(--green-l)';
    d.body.append(list);
    d.foot.append(btn('取消', () => d.close()), btn(ok, () => {
      result = selected;
      d.close();
    }, 'primary'));
  });
}

/** Renders the drive into el (a .pane). Returns { refresh, destroy }. */
export function renderDrive(el, { gid, isAdmin, swarm }) {
  let items = [];
  let cwd = null;
  let destroyed = false;
  const uploads = h('ul.items');
  const crumbs = h('div.crumbs');
  const list = h('ul.items');
  const toolbar = h('div.toolbar', crumbs);
  const pane = h('div.list-pane', toolbar);

  if (isAdmin) {
    const pickUpload = h('input', { type: 'file', multiple: true, hidden: true });
    pickUpload.addEventListener('change', () => {
      const files = [...pickUpload.files];
      pickUpload.value = '';
      uploadAll(files);
    });
    toolbar.append(
      btn('新資料夾', newFolder, 'sm', 'newFolder'),
      btn('上傳', () => pickUpload.click(), 'sm', 'upload'),
      btn('從電腦加入', (e) => showMenu(e.currentTarget, [
        { label: '選擇檔案（不複製）', icon: 'file', onClick: () => pick('files') },
        { label: '選擇整個資料夾（不複製）', icon: 'folder', onClick: () => pick('folder') },
        { label: '貼上檔案路徑…', icon: 'link', onClick: pastePaths },
      ]), 'sm primary', 'link'),
      pickUpload,
    );
    pane.append(h('div.note', { style: 'margin:10px 14px 0' },
      '「從電腦加入」只記錄檔案在這台電腦的位置，不會複製檔案；從資料夾移除也不會刪除原始檔。「上傳」則會在 ClassChat 存一份。'));
  }
  pane.append(uploads, list);
  clear(el, pane);

  async function refresh() {
    try {
      ({ items } = await get(`/api/groups/${gid}/drive`));
    } catch (err) {
      if (!destroyed) toastError(err);
      return;
    }
    if (destroyed) return;
    if (cwd != null && !items.some((i) => i.id === cwd && i.kind === 'folder')) cwd = null;
    render();
  }

  function pathTo(id) {
    const chain = [];
    let cur = items.find((i) => i.id === id);
    while (cur) {
      chain.unshift(cur);
      cur = cur.parentId != null ? items.find((i) => i.id === cur.parentId) : null;
    }
    return chain;
  }

  function go(id) {
    cwd = id;
    render();
    pane.scrollTop = 0;
  }

  function render() {
    const chain = pathTo(cwd);
    clear(crumbs,
      chain.length ? h('button', { type: 'button', on: { click: () => go(null) } }, '課程資料夾') : h('span.cur', '課程資料夾'),
      chain.map((f, i) => [
        h('span.muted', '›'),
        i === chain.length - 1 ? h('span.cur', f.name) : h('button', { type: 'button', on: { click: () => go(f.id) } }, f.name),
      ]),
    );
    const kids = childrenOf(items, cwd);
    if (!kids.length) {
      clear(list, h('li.list-empty',
        h('img', { src: '/img/empty-folder.webp', alt: '' }),
        h('p', '這個資料夾是空的'),
        isAdmin ? h('p.small', '用上方的「上傳」或「從電腦加入」放入課程資料。') : h('p.small', '講師放入資料後會出現在這裡。'),
      ));
      return;
    }
    clear(list, kids.map((it) => (it.kind === 'folder' ? folderRow(it) : fileRow(it))));
  }

  function folderRow(it) {
    const count = items.filter((i) => i.parentId === it.id).length;
    const enter = { click: () => go(it.id) };
    return h('li.item',
      h('div.thumb.folder', { on: enter }, icon('folder')),
      h('div.meta', { on: enter }, h('div.nm', it.name), h('div.sub', `${count} 個項目`)),
      isAdmin ? h('div.acts', iconBtn('more', '更多', (e) => adminMenu(e.currentTarget, it))) : null,
    );
  }

  function fileRow(it) {
    const f = it.file;
    if (!f) {
      return h('li.item', h('div.thumb', icon('file')), h('div.meta', h('div.nm', it.name), h('div.sub', '檔案已不存在')),
        isAdmin ? h('div.acts', iconBtn('trash', '移除', () => remove(it))) : null);
    }
    const open = () => {
      if (canPreview(f)) openViewer(f, { onDownload: (x) => swarm.download(x) });
      else if (f.view) openView(f);
      else swarm.download(f);
    };
    return h('li.item',
      h('div.thumb', { on: { click: open } }, f.thumb ? h('img', { src: f.thumb, alt: '', loading: 'lazy' }) : fileExt(f.name)),
      h('div.meta', { on: { click: open } },
        h('div.nm', it.name),
        h('div.sub', [fmtSize(f.size), fmtShort(it.createdAt)].filter(Boolean).join('・')),
        isAdmin && it.srcPath ? h('div.path', `連結：${it.srcPath}`) : null,
      ),
      h('div.acts',
        f.view ? iconBtn('open', '開啟網頁', () => openView(f)) : null,
        iconBtn('download', '下載', () => swarm.download(f)),
        isAdmin ? iconBtn('more', '更多', (e) => adminMenu(e.currentTarget, it)) : null,
      ),
    );
  }

  function adminMenu(anchor, it) {
    showMenu(anchor, [
      { label: '重新命名', icon: 'edit', onClick: () => rename(it) },
      { label: '移動到…', icon: 'move', onClick: () => move(it) },
      { label: it.kind === 'folder' ? '刪除資料夾' : '從資料夾移除', icon: 'trash', danger: true, onClick: () => remove(it) },
    ]);
  }

  async function act(fn, okText) {
    try {
      await fn();
      if (okText) toast(okText);
      await refresh();
    } catch (err) {
      toastError(err);
    }
  }

  async function newFolder() {
    const name = await promptDialog({ title: '新增資料夾', label: '資料夾名稱', maxLength: 100, ok: '建立' });
    if (name) act(() => post(`/api/admin/groups/${gid}/drive/folders`, { name, parentId: cwd }));
  }

  async function rename(it) {
    const name = await promptDialog({ title: '重新命名', label: '名稱', value: it.name, maxLength: 200 });
    if (name && name !== it.name) act(() => patch(`/api/admin/drive/${it.id}`, { name }));
  }

  async function move(it) {
    const target = await chooseFolder(gid, { title: `移動「${it.name}」`, ok: '移到這裡', exclude: it.kind === 'folder' ? it.id : null });
    if (target === undefined || target === it.parentId) return;
    act(() => patch(`/api/admin/drive/${it.id}`, { parentId: target }), '已移動');
  }

  async function remove(it) {
    const isFolder = it.kind === 'folder';
    const ok = await confirmDialog({
      title: isFolder ? '刪除資料夾' : '從資料夾移除',
      message: isFolder ? `確定刪除「${it.name}」和裡面的所有項目？` : `確定把「${it.name}」從課程資料夾移除？`,
      note: '連結進來的原始檔案仍留在你的電腦裡，不會被刪除；上傳到 ClassChat 的檔案若沒有其他地方使用，會一併刪除。',
      ok: isFolder ? '刪除' : '移除',
      danger: true,
    });
    if (ok) act(() => del(`/api/admin/drive/${it.id}`), '已移除');
  }

  function showSkipped(res) {
    if (res.cancelled) return;
    if (res.added) toast(`已加入 ${res.added} 個檔案`);
    if (!res.skipped?.length) return;
    const d = dialog({ title: `有 ${res.skipped.length} 個項目沒有加入`, wide: true });
    d.body.append(h('ul.items', res.skipped.map((s) => h('li.item', h('div.meta', h('div.nm', s.path), h('div.sub', s.reason))))));
    d.foot.append(btn('知道了', () => d.close(), 'primary'));
  }

  async function pick(mode) {
    toast(mode === 'folder' ? '請在跳出的視窗選擇資料夾' : '請在跳出的視窗選擇檔案');
    try {
      const res = await post(`/api/admin/groups/${gid}/drive/pick`, { mode, parentId: cwd });
      showSkipped(res);
      await refresh();
    } catch (err) {
      toastError(err);
    }
  }

  function pastePaths() {
    const d = dialog({ title: '貼上檔案路徑' });
    const ta = h('textarea', { rows: 6, placeholder: 'D:\\課程\\講義.pdf\nD:\\課程\\範例資料夾', attrs: { spellcheck: 'false' } });
    const err = h('div.err');
    d.body.append(
      h('p.small.muted', '在檔案總管選取檔案或資料夾，按 Ctrl+Shift+C（複製路徑）後貼上。一行一個，最多 50 個。'),
      h('label.field', h('span', '路徑'), ta),
      err,
    );
    const submit = async () => {
      const paths = ta.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (!paths.length) return ta.focus();
      try {
        const res = await post(`/api/admin/groups/${gid}/drive/link`, { paths, parentId: cwd });
        d.close();
        showSkipped(res);
        await refresh();
      } catch (e) {
        err.textContent = e.message;
      }
    };
    d.foot.append(btn('取消', () => d.close()), btn('加入', submit, 'primary'));
    setTimeout(() => ta.focus(), 0);
  }

  async function uploadAll(files) {
    const parentId = cwd;
    for (const file of files) {
      const bar = h('i');
      const li = h('li.item.uploading',
        h('div.thumb', icon('upload')),
        h('div.meta', h('div.nm', file.name), h('div.sub', fmtSize(file.size)), h('div.bar', bar)),
      );
      uploads.append(li);
      try {
        await uploadFile({ gid, file, dest: 'drive', parentId, onProgress: (p) => { bar.style.width = `${Math.round(p * 100)}%`; } });
      } catch (err) {
        toastError(new Error(`${file.name}：${err.message}`));
      } finally {
        li.remove();
      }
    }
    refresh();
  }

  refresh();
  return {
    refresh,
    destroy() {
      destroyed = true;
    },
  };
}
