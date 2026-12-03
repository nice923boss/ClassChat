// 課程資料夾: a cloud-drive-like view that lives inside one course group. The teacher puts files in
// (upload, save from chat, or link files on this PC by path without copying); students browse and
// download through the swarm.
import { get, post, patch, put, del } from './api.js';
import { uploadFile, abandonUpload, probeUrl } from './media.js';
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
  const blocked = new Set(folders.filter((f) => f.synced).map((f) => f.id)); // only the PC adds there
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
  const zipBtn = btn('打包下載', () => downloadZip(cwd), 'sm', 'download');
  const toolbar = h('div.toolbar', crumbs, zipBtn);
  const pane = h('div.list-pane', toolbar);
  const adminBtns = []; // hidden inside a synced folder, with the note that explains them
  const syncNote = h('div.note', { style: 'margin:10px 14px 0', hidden: true });

  if (isAdmin) {
    const pickUpload = h('input', { type: 'file', multiple: true, hidden: true });
    pickUpload.addEventListener('change', () => {
      const files = [...pickUpload.files];
      pickUpload.value = '';
      uploadAll(files);
    });
    adminBtns.push(
      btn('新資料夾', newFolder, 'sm', 'newFolder'),
      btn('上傳', () => pickUpload.click(), 'sm', 'upload'),
      btn('從電腦加入', (e) => showMenu(e.currentTarget, [
        { label: '選擇檔案（不複製）', icon: 'file', onClick: () => pick('files') },
        { label: '選擇整個資料夾（不複製）', icon: 'folder', onClick: () => pick('folder') },
        { label: '貼上檔案路徑…', icon: 'link', onClick: pastePaths },
      ]), 'sm primary', 'link'),
    );
    toolbar.append(...adminBtns, pickUpload);
    const linkNote = h('div.note', { style: 'margin:10px 14px 0' },
      '「從電腦加入」只記錄檔案在這台電腦的位置，不會複製檔案；從資料夾移除也不會刪除原始檔。'
      + '加入整個資料夾後，電腦上那個資料夾新增、修改、刪除的檔案會自動跟著更新。「上傳」則會在 ClassChat 存一份。');
    adminBtns.push(linkNote);
    pane.append(linkNote, syncNote);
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
    backfillThumbs();
  }

  // Files linked from this PC arrive without a thumbnail (the server can't decode images or
  // video), so the teacher's browser makes them, current folder first, one at a time.
  const thumbTried = new Set();
  let thumbing = false;
  const wantsThumb = (it) => {
    const f = it.file;
    return !!f && f.linked && !f.thumb && /^(image|video)\//.test(f.mime) && f.mime !== 'image/svg+xml'
      && !thumbTried.has(`${f.id}:${f.size}`);
  };
  async function backfillThumbs() {
    if (!isAdmin || thumbing) return;
    thumbing = true;
    try {
      for (;;) {
        if (destroyed) return;
        const todo = items.filter(wantsThumb);
        const it = todo.find((i) => i.parentId === cwd) ?? todo[0];
        if (!it) return;
        const f = it.file;
        thumbTried.add(`${f.id}:${f.size}`);
        const meta = await probeUrl(f.url, f.mime); // {} when this browser can't decode it (HEIC…)
        if (!meta.thumb || destroyed) continue;
        try {
          await put(`/api/admin/files/${f.id}/thumb`, meta); // the server tells everyone to refresh
        } catch (err) {
          console.warn('thumbnail', f.name, err);
        }
      }
    } finally {
      thumbing = false;
    }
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
    zipBtn.hidden = !hasFiles(cwd);
    // A synced folder mirrors the PC: new items go into the folder there, not here.
    const here = items.find((i) => i.id === cwd);
    const synced = !!here?.synced;
    for (const b of adminBtns) b.hidden = synced;
    const root = synced ? syncRootOf(here) : null;
    syncNote.hidden = !synced;
    if (synced) {
      syncNote.textContent = `這個資料夾跟電腦上的「${root?.srcPath ?? here.name}」同步，在電腦上新增、修改或刪除檔案，約 30 秒內會反映到這裡。`;
    }
    const kids = childrenOf(items, cwd);
    if (!kids.length) {
      let hint = '講師放入資料後會出現在這裡。';
      if (isAdmin) hint = synced ? '把檔案放進電腦上的原資料夾，就會出現在這裡。' : '用上方的「上傳」或「從電腦加入」放入課程資料。';
      clear(list, h('li.list-empty',
        h('img', { src: '/img/empty-folder.webp', alt: '' }),
        h('p', '這個資料夾是空的'),
        h('p.small', hint),
      ));
      return;
    }
    clear(list, kids.map((it) => (it.kind === 'folder' ? folderRow(it) : fileRow(it))));
  }

  /** The folder that was linked ("從電腦加入") that this synced folder belongs to. */
  function syncRootOf(it) {
    let cur = it;
    while (cur?.locked) cur = items.find((i) => i.id === cur.parentId);
    return cur;
  }

  /** True when the folder (null = top level) has at least one file anywhere below it. */
  function hasFiles(folderId) {
    return items.some((i) => i.parentId === folderId && (i.kind === 'folder' ? hasFiles(i.id) : i.file));
  }

  function folderRow(it) {
    const count = items.filter((i) => i.parentId === it.id).length;
    const enter = { click: () => go(it.id) };
    return h('li.item',
      h('div.thumb.folder', { on: enter }, icon('folder')),
      h('div.meta', { on: enter },
        h('div.nm', it.name, isAdmin && it.synced ? [' ', h('span.badge.green', { title: '跟電腦上的資料夾同步' }, '同步')] : null),
        h('div.sub', `${count} 個項目`),
        isAdmin && it.synced && !it.locked && it.srcPath ? h('div.path', `同步：${it.srcPath}`) : null,
      ),
      h('div.acts',
        hasFiles(it.id) ? iconBtn('download', '打包下載', () => downloadZip(it.id)) : null,
        isAdmin && !it.locked ? iconBtn('more', '更多', (e) => adminMenu(e.currentTarget, it)) : null,
      ),
    );
  }

  // The whole folder as one .zip, built by the teacher's PC (not shared between classmates).
  async function downloadZip(folderId) {
    try {
      const z = await post(`/api/groups/${gid}/drive/zip`, { folderId });
      const a = h('a', { href: z.url, download: z.name });
      document.body.append(a);
      a.click();
      a.remove();
      toast(`開始下載「${z.name}」（${z.files} 個檔案，${fmtSize(z.size)}）`);
    } catch (err) {
      toastError(err);
    }
  }

  function fileRow(it) {
    const f = it.file;
    if (!f) {
      return h('li.item', h('div.thumb', icon('file')), h('div.meta', h('div.nm', it.name), h('div.sub', '檔案已不存在')),
        isAdmin && !it.locked ? h('div.acts', iconBtn('trash', '移除', () => remove(it))) : null);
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
        isAdmin && !it.locked ? iconBtn('more', '更多', (e) => adminMenu(e.currentTarget, it)) : null,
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
    if (res.added) toast(res.synced ? `已加入 ${res.added} 個檔案，資料夾會持續跟電腦同步` : `已加入 ${res.added} 個檔案`);
    else if (res.synced) toast('資料夾已加入，會持續跟電腦同步');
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
      const job = { file, parentId, uploadId: null, progress: 0, bar: h('i'), note: h('div.up-note'), acts: h('div.acts') };
      job.li = h('li.item.uploading',
        h('div.thumb', icon('upload')),
        h('div.meta', h('div.nm', file.name), h('div.sub', fmtSize(file.size)), h('div.bar', job.bar), job.note, job.acts),
      );
      uploads.append(job.li);
      await uploadOne(job);
    }
    refresh();
  }

  // Network drops and server restarts leave the row with 續傳 / 放棄; the chunks stay on the server.
  async function uploadOne(job) {
    try {
      await uploadFile({
        gid,
        file: job.file,
        dest: 'drive',
        parentId: job.parentId,
        resumeId: job.uploadId,
        onStart: (id) => {
          job.uploadId = id;
        },
        onProgress: (p) => {
          job.progress = p;
          job.bar.style.width = `${Math.round(p * 100)}%`;
        },
      });
      job.li.remove();
    } catch (err) {
      if (err.resumable && !destroyed) {
        job.uploadId = err.uploadId;
        job.li.classList.add('stalled');
        job.note.textContent = `上傳中斷（已傳 ${Math.round(job.progress * 100)}%）`;
        clear(job.acts,
          btn('續傳', async () => {
            job.li.classList.remove('stalled');
            job.note.textContent = '';
            clear(job.acts);
            await uploadOne(job);
            refresh();
          }, 'sm primary'),
          btn('放棄', () => {
            abandonUpload(job.uploadId);
            job.li.remove();
          }, 'sm'),
        );
        return;
      }
      toastError(new Error(`${job.file.name}：${err.message}`));
      job.li.remove();
    }
  }

  refresh();
  return {
    refresh,
    destroy() {
      destroyed = true;
    },
  };
}
