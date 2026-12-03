// Chunked uploads, piece hashing for the P2P swarm, and safe file serving.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { HttpError } from './auth.js';
import { log } from './log.js';
import { SITE_EXTS, VIEW_EXTS } from './db.js';

// Served inline; everything else is forced to download (an uploaded .html/.svg must never
// run on our origin). All responses also carry CSP sandbox + nosniff.
const INLINE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'audio/mpeg',
  'audio/mp4',
  'audio/aac',
  'audio/ogg',
  'audio/wav',
  'audio/webm',
  'application/pdf',
]);

const FILE_NAME_RE = /^([A-Za-z0-9_-]{16})\.([a-z0-9]{1,8})$/;

// /v/: open an uploaded .html/.svg as a page in a new tab (LINE desktop can't do this).
// The CSP sandbox without allow-same-origin gives the page an opaque origin, so its scripts
// cannot read our localStorage token, call our API with credentials, or open our admin WS.
const VIEW_MAX = 20 * 1024 * 1024;
const SUMMARY_MARK = Buffer.from('<meta name="generator" content="ClassChat course summary');
const VIEW_CSP =
  'sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads';

// Opaque-origin pages throw on localStorage/sessionStorage/cookie access, which breaks many
// student-made HTML apps. Swap in an in-memory store (not persisted across reloads).
const STORAGE_SHIM =
  '<script>(function(){function m(){var d=Object.create(null);return{getItem:function(k){k=String(k);return k in d?d[k]:null},' +
  'setItem:function(k,v){d[String(k)]=String(v)},removeItem:function(k){delete d[String(k)]},clear:function(){d=Object.create(null)},' +
  'key:function(i){var a=Object.keys(d);return i<a.length?a[i]:null},get length(){return Object.keys(d).length}}}' +
  "['localStorage','sessionStorage'].forEach(function(n){try{window[n].length}catch(e){try{Object.defineProperty(window,n,{value:m(),configurable:true})}catch(_){}}});" +
  "try{document.cookie}catch(e){try{var c='';Object.defineProperty(document,'cookie',{get:function(){return c},set:function(v){c=String(v).split(';')[0]},configurable:true})}catch(_){}}" +
  '})();</script>';

function isUtf8(buf) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf, { stream: true });
    return true;
  } catch {
    return false;
  }
}

/** Insert the shim right after <head> (or the doctype) so the page stays in standards mode. */
export function injectShim(buf) {
  if ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)) return buf; // UTF-16: leave as is
  const text = buf.toString('latin1'); // byte-preserving for any 8-bit encoding
  const at = (re) => {
    const m = re.exec(text);
    return m ? m.index + m[0].length : -1;
  };
  let i = at(/<head\b[^>]*>/i);
  if (i < 0) i = at(/<!doctype[^>]*>/i);
  if (i < 0) i = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  return Buffer.concat([buf.subarray(0, i), Buffer.from(STORAGE_SHIM, 'latin1'), buf.subarray(i)]);
}

export function safeName(name) {
  const cleaned = String(name ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 200);
  return cleaned || 'file';
}

export function extOf(name) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(name);
  return m ? m[1].toLowerCase() : 'bin';
}

// Linked files come from disk with no browser-supplied type.
const MIME_BY_EXT = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  pdf: 'application/pdf',
  html: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  wasm: 'application/wasm',
  xml: 'application/xml',
  vtt: 'text/vtt',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  ico: 'image/x-icon',
  htm: 'text/html',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export const mimeForExt = (ext) => MIME_BY_EXT[ext] ?? 'application/octet-stream';

// Skipped when linking a whole folder.
export const JUNK_NAME = /^(\.|~\$|desktop\.ini$|thumbs\.db$|\$recycle\.bin$|system volume information$)/i;
export const LINK_MAX_FILES = 1000;
export const LINK_MAX_DEPTH = 10;

export function safeMime(mime) {
  const m = String(mime ?? '').toLowerCase().trim();
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(m) ? m : 'application/octet-stream';
}

export function kindForMime(mime) {
  if (mime.startsWith('image/') && mime !== 'image/svg+xml') return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'file';
}

export function contentDisposition(type, name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** Decode a client-made JPEG thumbnail (data URL). Returns a Buffer or null. */
export function decodeThumb(dataUrl, maxBytes) {
  if (typeof dataUrl !== 'string') return null;
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) return null;
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length < 100 || buf.length > maxBytes) return null;
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  return buf;
}

const num = (v, max) => (Number.isFinite(Number(v)) && Number(v) > 0 && Number(v) < max ? Number(v) : null);

/** Width, height and duration as the browser measured them; implausible values are dropped. */
function mediaMeta(meta) {
  return {
    width: num(meta.width, 100000) && Math.round(meta.width),
    height: num(meta.height, 100000) && Math.round(meta.height),
    duration: num(meta.duration, 864000),
  };
}

export function createFileService({ config, store }) {
  fs.mkdirSync(config.filesDir, { recursive: true });
  fs.mkdirSync(config.thumbsDir, { recursive: true });

  /**
   * In-flight uploads: fileId → { gid, mid, size, ext, chunkSize, chunks, dest, parentId, received:Set }.
   * A cache of the upload_jobs/upload_parts rows, rebuilt from them after a restart.
   */
  const uploads = new Map();
  const refreshing = new Map(); // fileId → Promise (one re-hash at a time per linked file)
  let onChanged = () => {};

  const filePath = (id, ext) => path.join(config.filesDir, `${id}.${ext}`);
  const thumbPath = (id) => path.join(config.thumbsDir, `${id}.jpg`);
  /** Where the bytes live: our own copy, or the teacher's original for a linked file. */
  const pathOf = (row) => row.src_path || filePath(row.id, row.ext);

  function removeFromDisk(id, ext) {
    fs.rm(filePath(id, ext), { force: true }, () => {});
    fs.rm(thumbPath(id), { force: true }, () => {});
  }

  // Abandoned uploads (browser closed mid-way) older than a day are cleaned at boot.
  for (const f of store.staleUploads(Date.now() - 24 * 3600 * 1000)) {
    removeFromDisk(f.id, f.ext);
    store.deleteFileRow(f.id);
  }
  store.dropOrphanUploadJobs();

  function startUpload({ gid, mid, name, size, mime, dest = 'chat', parentId = null }) {
    const n = Number(size);
    if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(400, '檔案大小不正確');
    if (n > config.maxFileSize) {
      throw new HttpError(413, `檔案超過上限 ${Math.round(config.maxFileSize / 1024 / 1024)} MB`);
    }
    const clean = safeName(name);
    const ext = extOf(clean);
    const row = store.createFile({ gid, mid, name: clean, mime: safeMime(mime), ext, size: n });
    const fd = fs.openSync(filePath(row.id, ext), 'w');
    try {
      fs.ftruncateSync(fd, n);
    } finally {
      fs.closeSync(fd);
    }
    const chunkSize = config.chunkSize;
    store.addUploadJob({ fileId: row.id, chunkSize, dest, parentId });
    const chunks = Math.ceil(n / chunkSize);
    uploads.set(row.id, { gid, mid, size: n, ext, chunkSize, chunks, dest, parentId, received: new Set() });
    return { id: row.id, chunkSize, chunks, received: [] };
  }

  /** The upload owned by member mid, from memory or (after a restart) from the database. */
  function job(id, mid) {
    let u = uploads.get(id);
    if (!u) {
      const row = store.getFileRow(id);
      const saved = row?.status === 'uploading' ? store.uploadJob(id) : null;
      if (!saved) throw new HttpError(404, '找不到上傳工作');
      const { chunkSize, dest, parentId, received } = saved;
      u = {
        gid: row.group_id,
        mid: row.member_id,
        size: row.size,
        ext: row.ext,
        chunkSize,
        chunks: Math.ceil(row.size / chunkSize),
        dest,
        parentId,
        received: new Set(received),
      };
      uploads.set(id, u);
    }
    if (u.mid !== mid) throw new HttpError(404, '找不到上傳工作');
    return u;
  }

  /** For resuming: which chunks the server already has. */
  function uploadStatus(id, mid) {
    const u = job(id, mid);
    return {
      id,
      chunkSize: u.chunkSize,
      chunks: u.chunks,
      received: [...u.received].sort((a, b) => a - b),
      dest: u.dest,
      parentId: u.parentId,
    };
  }

  async function writeChunk(id, index, body, mid) {
    const u = job(id, mid);
    const i = Number(index);
    if (!Number.isInteger(i) || i < 0 || i >= u.chunks) throw new HttpError(400, '分段編號不正確');
    const expected = i < u.chunks - 1 ? u.chunkSize : u.size - u.chunkSize * (u.chunks - 1);
    if (!Buffer.isBuffer(body) || body.length !== expected) {
      throw new HttpError(400, `分段大小不符（收到 ${body?.length ?? 0}，應為 ${expected}）`);
    }
    const fh = await fsp.open(filePath(id, u.ext), 'r+');
    try {
      await fh.write(body, 0, body.length, i * u.chunkSize);
    } finally {
      await fh.close();
    }
    store.addUploadPart(id, i);
    u.received.add(i);
    return { received: u.received.size, chunks: u.chunks };
  }

  async function hashPieces(p, size) {
    const pieces = [];
    const whole = crypto.createHash('sha256');
    const fh = await fsp.open(p, 'r');
    try {
      const buf = Buffer.allocUnsafe(config.pieceSize);
      for (let off = 0; off < size; off += config.pieceSize) {
        const len = Math.min(config.pieceSize, size - off);
        let got = 0;
        while (got < len) {
          const { bytesRead } = await fh.read(buf, got, len - got, off + got);
          if (bytesRead === 0) throw new Error(`檔案提早結束 ${p}`);
          got += bytesRead;
        }
        const slice = buf.subarray(0, len);
        whole.update(slice);
        pieces.push(crypto.createHash('sha256').update(slice).digest('hex'));
      }
    } finally {
      await fh.close();
    }
    return { sha256: whole.digest('hex'), pieces };
  }

  async function completeUpload(id, mid, meta = {}) {
    const u = job(id, mid);
    if (u.received.size !== u.chunks) throw new HttpError(409, `尚有 ${u.chunks - u.received.size} 段未上傳`);
    const { sha256, pieces } = await hashPieces(filePath(id, u.ext), u.size);
    const thumb = decodeThumb(meta.thumb, config.maxThumbBytes);
    if (thumb) await fsp.writeFile(thumbPath(id), thumb);
    const row = store.markFileReady(id, { sha256, pieces, hasThumb: !!thumb, ...mediaMeta(meta) });
    store.dropUploadJob(id);
    uploads.delete(id);
    return row;
  }

  function checkLinkSize(size) {
    if (size <= 0) throw new HttpError(400, '檔案是空的');
    if (size > config.maxFileSize) {
      throw new HttpError(413, `檔案超過上限 ${Math.round(config.maxFileSize / 1024 / 1024)} MB`);
    }
  }

  /**
   * Link a file on this PC into a group without copying it: the row records the path and the
   * pieces are hashed from the original. Linking the same path twice in a group reuses the row.
   */
  async function linkFile({ gid, mid, src, name }) {
    const abs = path.resolve(src);
    const rel = path.relative(config.dataDir, abs);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) throw new HttpError(400, '不能連結 ClassChat 自己的資料檔');
    const existing = store.fileBySrc(gid, abs);
    if (existing) return (await ensureFresh(existing)).row;
    const st = await fsp.stat(abs);
    if (!st.isFile()) throw new HttpError(400, '這不是檔案');
    checkLinkSize(st.size);
    const clean = safeName(name ?? path.basename(abs));
    const ext = extOf(clean);
    const row = store.createFile({ gid, mid, name: clean, mime: mimeForExt(ext), ext, size: st.size, srcPath: abs });
    try {
      const { sha256, pieces } = await hashPieces(abs, st.size);
      store.setSrcMtime(row.id, Math.floor(st.mtimeMs));
      return store.markFileReady(row.id, { sha256, pieces, hasThumb: false, width: null, height: null, duration: null });
    } catch (err) {
      store.deleteFileRow(row.id);
      throw err;
    }
  }

  /**
   * Link files and folders (recursively, mirrored as drive folders) under parentId. Each folder
   * is recorded in drive_sync so the sync service keeps it in step with the PC afterwards.
   * Returns { added, synced, skipped:[{path, reason}] }; one bad file never aborts the rest.
   */
  async function linkPaths({ gid, mid, parentId, paths }) {
    const skipped = [];
    let added = 0;
    let synced = 0;
    async function visit(p, parent, depth, rootId = null) {
      let st;
      try {
        st = await fsp.stat(p);
      } catch {
        skipped.push({ path: p, reason: '找不到這個路徑' });
        return;
      }
      if (st.isDirectory()) {
        if (depth >= LINK_MAX_DEPTH) {
          skipped.push({ path: p, reason: `資料夾超過 ${LINK_MAX_DEPTH} 層` });
          return;
        }
        const name = path.basename(p) || p;
        // Linking the same folder again reuses it; a same-named folder synced elsewhere does not.
        const same = store.findDriveFolder(gid, parent, name);
        const syncedTo = same == null ? null : store.driveSyncOf(same)?.srcPath;
        const folderId =
          same != null && (!syncedTo || syncedTo === p)
            ? same
            : store.addDriveItem({ gid, parentId: parent, kind: 'folder', name, mid });
        store.setDriveSync({ folderId, gid, rootId: rootId ?? folderId, srcPath: p });
        if (rootId == null) synced += 1;
        const entries = (await fsp.readdir(p)).filter((n) => !JUNK_NAME.test(n)).sort((a, b) => a.localeCompare(b, 'zh-Hant'));
        for (const n of entries) await visit(path.join(p, n), folderId, depth + 1, rootId ?? folderId);
        return;
      }
      if (added >= LINK_MAX_FILES) {
        skipped.push({ path: p, reason: `一次最多連結 ${LINK_MAX_FILES} 個檔案` });
        return;
      }
      try {
        const row = await linkFile({ gid, mid, src: p });
        if (!store.driveHasFile(gid, parent, row.id)) {
          store.addDriveItem({ gid, parentId: parent, kind: 'file', name: row.name, fileId: row.id, mid });
        }
        added += 1;
      } catch (err) {
        skipped.push({ path: p, reason: err instanceof HttpError ? err.message : `無法讀取（${err.code ?? err.message}）` });
      }
    }
    for (const p of paths) await visit(path.resolve(p), parentId, 0);
    return { added, synced, skipped };
  }

  /**
   * A linked original may have been edited, moved or deleted since it was hashed.
   * Re-hash when size/mtime changed; onChanged lets the swarm drop peers holding old pieces.
   */
  async function ensureFresh(row) {
    if (!row.src_path) return { row, changed: false };
    let st;
    try {
      st = await fsp.stat(row.src_path);
    } catch {
      throw new HttpError(410, '講師電腦上的原始檔案已移動或刪除');
    }
    const mtime = Math.floor(st.mtimeMs);
    if (st.size === row.size && mtime === row.src_mtime) return { row, changed: false };
    if (!refreshing.has(row.id)) {
      const job = (async () => {
        checkLinkSize(st.size);
        const { sha256, pieces } = await hashPieces(row.src_path, st.size);
        const updated = store.refreshFile(row.id, { size: st.size, sha256, pieces, mtime });
        await fsp.rm(thumbPath(row.id), { force: true });
        log.info(`linked file changed, re-hashed: ${row.src_path}`);
        onChanged(row.id);
        return updated;
      })().finally(() => refreshing.delete(row.id));
      refreshing.set(row.id, job);
    }
    return { row: await refreshing.get(row.id), changed: true };
  }

  /** A thumbnail the teacher's console made afterwards, for a linked image or video. */
  async function saveThumb(id, meta = {}) {
    const thumb = decodeThumb(meta.thumb, config.maxThumbBytes);
    if (!thumb) throw new HttpError(400, '縮圖格式不正確');
    await fsp.writeFile(thumbPath(id), thumb);
    store.setFileThumb(id, mediaMeta(meta));
    return store.getFileRow(id);
  }

  function cancelUpload(id, mid) {
    const u = job(id, mid);
    uploads.delete(id);
    removeFromDisk(id, u.ext);
    store.dropUploadJob(id);
    store.deleteFileRow(id);
    return true;
  }

  /** Our own copies only: a linked original on the teacher's PC is never touched. */
  function deleteFiles(rows) {
    for (const f of rows) removeFromDisk(f.id, f.ext);
  }

  /** GET /f/:name — capability URL (unguessable id), Range-capable, edge-cacheable. */
  async function serveFile(req, res) {
    const m = FILE_NAME_RE.exec(req.params.name || '');
    let row = m && store.getFileRow(m[1]);
    if (!row || row.status !== 'ready' || row.ext !== m[2]) return res.status(404).end();
    try {
      ({ row } = await ensureFresh(row));
    } catch (err) {
      return res.status(err.status || 500).type('text/plain; charset=utf-8').send(err.message);
    }
    const inline = INLINE_TYPES.has(row.mime) && req.query.dl == null;
    res.sendFile(
      pathOf(row),
      {
        acceptRanges: true,
        cacheControl: false,
        headers: {
          'Content-Type': row.mime,
          // A linked original can change under the same URL, so keep it out of shared caches.
          'Cache-Control': row.src_path ? 'private, no-cache' : 'public, max-age=86400',
          'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', row.name),
          'Content-Security-Policy': 'sandbox',
          'X-Content-Type-Options': 'nosniff',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Referrer-Policy': 'no-referrer',
        },
      },
      (err) => {
        if (err && !res.headersSent) res.status(err.status || 500).end();
        else if (err && err.code !== 'ECONNABORTED' && err.code !== 'ECONNRESET') log.warn('serveFile', row.id, err.message);
      },
    );
  }

  /** GET /v/:name — the same file, rendered as a sandboxed page for "開啟網頁". */
  async function serveView(req, res) {
    const m = FILE_NAME_RE.exec(req.params.name || '');
    let row = m && store.getFileRow(m[1]);
    if (!row || row.status !== 'ready' || row.ext !== m[2] || !VIEW_EXTS.has(row.ext)) return res.status(404).end();
    ({ row } = await ensureFresh(row));
    if (row.size > VIEW_MAX) {
      return res.status(413).type('text/plain; charset=utf-8').send('檔案太大，無法直接開啟，請改用下載。');
    }
    const raw = await fsp.readFile(pathOf(row));
    const svg = row.ext === 'svg';
    const body = svg ? raw : injectShim(raw);
    const charset = isUtf8(raw) ? '; charset=utf-8' : '';
    res.set({
      'Content-Type': (svg ? 'image/svg+xml' : 'text/html') + charset,
      'Content-Disposition': contentDisposition('inline', row.name),
      'Content-Security-Policy': VIEW_CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer', // the URL is a capability; don't leak it to CDNs the page loads
      'Cache-Control': row.src_path ? 'private, no-cache' : 'private, max-age=300',
    });
    res.send(body);
  }

  /**
   * GET /p/:fid/:iid/<path> — a page in 課程資料夾 together with the files around it, so
   * <link href="css/style.css"> and fetch('data.json') work. :fid is the page's own
   * unguessable file id; <path> is looked up by name from the page's folder downwards only.
   */
  async function serveSite(req, res) {
    const entry = /^\d+$/.test(req.params.iid) && store.getDriveItem(Number(req.params.iid));
    const page = entry?.kind === 'file' && entry.fileId === req.params.fid && store.getFileRow(entry.fileId);
    if (!page || !SITE_EXTS.has(page.ext)) return res.status(404).end();
    const rel = req.params[0];
    let cur = { kind: 'folder', id: entry.parentId };
    for (const part of rel.split('/')) {
      if (part === '') continue;
      if (cur.kind !== 'folder' || part === '.' || part === '..') return res.status(404).end();
      cur = store.driveChild(entry.gid, cur.id, part);
      if (!cur) return res.status(404).end();
    }
    if (cur.kind === 'folder') {
      // "第二頁/" → 第二頁/index.html, like any web server.
      cur = store.driveChild(entry.gid, cur.id, 'index.html') ?? store.driveChild(entry.gid, cur.id, 'index.htm');
      if (cur?.kind !== 'file') return res.status(404).end();
      if (rel !== '' && !rel.endsWith('/')) {
        // Without the slash, links inside that index page would resolve one folder too high.
        const [p, qs] = req.originalUrl.split(/\?(.*)/s);
        return res.redirect(302, `${p}/${qs ? `?${qs}` : ''}`);
      }
    } else if (rel.endsWith('/')) {
      return res.status(404).end();
    }
    let row = store.getFileRow(cur.fileId);
    if (!row || row.status !== 'ready') return res.status(404).end();
    try {
      ({ row } = await ensureFresh(row));
    } catch (err) {
      return res.status(err.status || 500).type('text/plain; charset=utf-8').send(err.message);
    }
    const headers = {
      'Content-Security-Policy': VIEW_CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      // The page runs in an opaque (sandboxed) origin: fetch(), module scripts and fonts need this.
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'private, no-cache',
    };
    if (SITE_EXTS.has(row.ext)) {
      if (row.size > VIEW_MAX) {
        return res.status(413).type('text/plain; charset=utf-8').send('檔案太大，無法直接開啟，請改用下載。');
      }
      const raw = await fsp.readFile(pathOf(row));
      // A course summary carries its own attachments and switches to the app's URLs only when
      // opened on its own, so it is not served as part of the folder around it.
      if (raw.includes(SUMMARY_MARK)) return res.redirect(302, `/v/${row.id}.${row.ext}`);
      res.set({ ...headers, 'Content-Type': `text/html${isUtf8(raw) ? '; charset=utf-8' : ''}` });
      return res.send(injectShim(raw));
    }
    res.sendFile(
      pathOf(row),
      { acceptRanges: true, cacheControl: false, headers: { ...headers, 'Content-Type': MIME_BY_EXT[row.ext] ?? row.mime } },
      (err) => {
        if (err && !res.headersSent) res.status(err.status || 500).end();
        else if (err && err.code !== 'ECONNABORTED' && err.code !== 'ECONNRESET') log.warn('serveSite', row.id, err.message);
      },
    );
  }

  function serveThumb(req, res) {
    const m = /^([A-Za-z0-9_-]{16})\.jpg$/.exec(req.params.name || '');
    const row = m && store.getFileRow(m[1]);
    if (!row || !row.has_thumb) return res.status(404).end();
    res.sendFile(thumbPath(row.id), {
      cacheControl: false,
      headers: {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'same-origin',
      },
    });
  }

  return {
    startUpload,
    uploadStatus,
    writeChunk,
    completeUpload,
    linkFile,
    linkPaths,
    ensureFresh,
    saveThumb,
    onFileChanged: (fn) => {
      onChanged = fn;
    },
    cancelUpload,
    deleteFiles,
    serveFile,
    serveView,
    serveSite,
    serveThumb,
    pathOf,
    thumbPath,
  };
}
