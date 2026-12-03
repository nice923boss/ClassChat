// Upload pipeline: client-side JPEG thumbnail + dimensions, then 8 MB chunks with progress.
// A cut-off upload (network drop, teacher's PC restarted) keeps its chunks on the server and a
// record here, so it can carry on from where it stopped instead of starting over.
import { getToken, get, post, del } from './api.js';

const THUMB_MAX = 480;
const THUMB_MIN_BYTES = 100;
const THUMB_MAX_BYTES = 512 * 1024;

function canvasThumb(source, w, h) {
  const scale = Math.min(1, THUMB_MAX / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * scale));
  c.height = Math.max(1, Math.round(h * scale));
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(source, 0, 0, c.width, c.height);
  for (const q of [0.8, 0.6, 0.4]) {
    const url = c.toDataURL('image/jpeg', q);
    const bytes = Math.floor((url.length - 23) * 0.75);
    if (bytes < THUMB_MIN_BYTES) return null;
    if (bytes <= THUMB_MAX_BYTES) return url;
  }
  return null;
}

async function probeImage(file) {
  const bmp = await createImageBitmap(file);
  try {
    return { width: bmp.width, height: bmp.height, thumb: canvasThumb(bmp, bmp.width, bmp.height) };
  } finally {
    bmp.close?.();
  }
}

/** src is a blob: URL made for this call (revoked afterwards) or a same-origin /f/ URL. */
function probeVideo(src) {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (src.startsWith('blob:')) URL.revokeObjectURL(src);
      v.removeAttribute('src');
      v.load();
      resolve(r);
    };
    const timer = setTimeout(() => finish({ duration: Number.isFinite(v.duration) ? v.duration : null }), 8000);
    v.onerror = () => finish({});
    v.onloadedmetadata = () => {
      v.currentTime = Math.min(1, (v.duration || 2) / 10);
    };
    v.onseeked = () => {
      const w = v.videoWidth;
      const hgt = v.videoHeight;
      finish({
        width: w || null,
        height: hgt || null,
        duration: Number.isFinite(v.duration) ? v.duration : null,
        thumb: w && hgt ? canvasThumb(v, w, hgt) : null,
      });
    };
    v.src = src;
  });
}

/** Best effort: formats the browser cannot decode (HEIC, some codecs) upload without a preview. */
export async function probe(file) {
  try {
    if (file.type.startsWith('image/') && file.type !== 'image/svg+xml') return await probeImage(file);
    if (file.type.startsWith('video/')) return await probeVideo(URL.createObjectURL(file));
  } catch {
    /* no preview */
  }
  return {};
}

/** Same as probe(), for a file that is already on the server (linked from the teacher's PC). */
export async function probeUrl(url, mime = '') {
  try {
    if (mime.startsWith('image/') && mime !== 'image/svg+xml') {
      const res = await fetch(url);
      if (!res.ok) return {};
      return await probeImage(await res.blob());
    }
    if (mime.startsWith('video/')) return await probeVideo(url);
  } catch {
    /* no preview */
  }
  return {};
}

function putChunk(id, index, blob, onBytes, signal) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/uploads/${id}/${index}`);
    const t = getToken();
    if (t) xhr.setRequestHeader('authorization', `Bearer ${t}`);
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => onBytes(e.loaded);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      let msg = `上傳失敗（${xhr.status}）`;
      try {
        msg = JSON.parse(xhr.responseText).error || msg;
      } catch {
        /* keep status text */
      }
      const err = new Error(msg);
      err.status = xhr.status;
      reject(err);
    };
    xhr.onerror = () => reject(Object.assign(new Error('網路中斷'), { status: 0 }));
    const onAbort = () => xhr.abort();
    xhr.onabort = () => reject(new DOMException('已取消', 'AbortError'));
    signal?.addEventListener('abort', onAbort, { once: true });
    xhr.send(blob);
  });
}

// ---------- interrupted uploads ----------
const RECORDS = 'cc.uploads';
const RECORD_TTL = 24 * 3600 * 1000; // the server drops unfinished uploads after a day
const FP_BYTES = 1024 * 1024;
const active = new Set(); // uploads running in this page right now

function readRecords() {
  try {
    return JSON.parse(localStorage.getItem(RECORDS)) || {};
  } catch {
    return {};
  }
}
const writeRecords = (recs) => localStorage.setItem(RECORDS, JSON.stringify(recs));
const saveRecord = (id, rec) => writeRecords({ ...readRecords(), [id]: rec });
function dropRecord(id) {
  const { [id]: _gone, ...rest } = readRecords();
  writeRecords(rest);
}

/** Uploads to this group that stopped part-way on an earlier visit, newest first. */
export function interruptedUploads(gid, dest) {
  const all = readRecords();
  const fresh = Object.fromEntries(Object.entries(all).filter(([, r]) => Date.now() - r.at < RECORD_TTL));
  if (Object.keys(fresh).length !== Object.keys(all).length) writeRecords(fresh);
  return Object.entries(fresh)
    .filter(([id, r]) => r.gid === gid && r.dest === dest && !active.has(id))
    .map(([id, r]) => ({ id, ...r }))
    .sort((a, b) => b.at - a.at);
}

/** Hash of the first and last 1 MB: tells "the same file picked again" apart from a namesake. */
async function fingerprint(file) {
  if (!globalThis.crypto?.subtle) return null; // plain-HTTP page: fall back to name/size/date
  const tail = file.size > FP_BYTES ? file.slice(Math.max(FP_BYTES, file.size - FP_BYTES)) : new Blob();
  const buf = await new Blob([file.slice(0, FP_BYTES), tail]).arrayBuffer();
  const d = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function isSameFile(file, rec) {
  if (file.name !== rec.name || file.size !== rec.size) return false;
  return rec.fp ? (await fingerprint(file)) === rec.fp : file.lastModified === rec.lastModified;
}

/** Gives up on an unfinished upload: frees its space on the server and forgets the record. */
export function abandonUpload(id) {
  dropRecord(id);
  del(`/api/uploads/${id}`).catch(() => {});
}

/** Worth trying again later: no answer, or the server / tunnel is down (5xx). */
const resumable = (err) => err.name !== 'AbortError' && (err.status === 0 || err.status >= 500);

// About 75 seconds in total, enough to ride out the teacher restarting ClassChat.
const BACKOFF = [1, 2, 4, 8, 15, 15, 15, 15];

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new DOMException('已取消', 'AbortError'));
      },
      { once: true },
    );
  });
}

async function withRetry(fn, signal) {
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    try {
      return await fn();
    } catch (err) {
      if (!resumable(err) || attempt >= BACKOFF.length) throw err;
      await pause(BACKOFF[attempt] * 1000, signal);
    }
  }
}

/**
 * Uploads one file. dest 'chat' posts a message (returns {message}); 'drive' returns {driveItemId}.
 * onProgress(fraction). resumeId continues an earlier upload of the same file; onStart(id) gets
 * the upload id as soon as there is one. Network drops and server restarts retry for about a
 * minute; after that the error carries resumable = true and uploadId, and the chunks stay on the
 * server for resumeId.
 */
export async function uploadFile({ gid, file, dest = 'chat', parentId = null, replyTo = null, resumeId = null, onStart, onProgress, signal }) {
  const meta = await probe(file);
  let job = null;
  if (resumeId) {
    try {
      job = await withRetry(() => get(`/api/uploads/${resumeId}`), signal);
    } catch (err) {
      if (resumable(err)) throw Object.assign(err, { resumable: true, uploadId: resumeId });
      if (err.name === 'AbortError') {
        abandonUpload(resumeId); // cancelled by the user
        throw err;
      }
      dropRecord(resumeId); // expired or already finished: start over
    }
  }
  if (!job) {
    job = await post(`/api/groups/${gid}/uploads`, {
      name: file.name || '檔案',
      size: file.size,
      mime: file.type || '',
      dest,
      parentId,
    });
    saveRecord(job.id, {
      gid,
      dest,
      parentId,
      replyTo,
      name: file.name,
      size: file.size,
      lastModified: file.lastModified,
      fp: await fingerprint(file),
      at: Date.now(),
    });
  }
  const { id, chunkSize, chunks } = job;
  active.add(id);
  onStart?.(id);
  const have = new Set(job.received);
  const sizeOf = (i) => Math.min(file.size, (i + 1) * chunkSize) - i * chunkSize;
  let sent = [...have].reduce((n, i) => n + sizeOf(i), 0);
  onProgress?.(sent / file.size);
  try {
    for (let i = 0; i < chunks; i += 1) {
      if (have.has(i)) continue;
      const blob = file.slice(i * chunkSize, i * chunkSize + sizeOf(i));
      await withRetry(() => putChunk(id, i, blob, (b) => onProgress?.((sent + b) / file.size), signal), signal);
      sent += blob.size;
      onProgress?.(sent / file.size);
    }
    const done = await withRetry(
      () =>
        post(`/api/uploads/${id}/complete`, {
          thumb: meta.thumb ?? null,
          width: meta.width ?? null,
          height: meta.height ?? null,
          duration: meta.duration ?? null,
          replyTo,
        }),
      signal,
    );
    dropRecord(id);
    return { fileId: id, ...done };
  } catch (err) {
    if (resumable(err)) {
      onProgress?.(sent / file.size); // only what the server confirmed, not the chunk that failed
      throw Object.assign(err, { resumable: true, uploadId: id });
    }
    abandonUpload(id);
    throw err;
  } finally {
    active.delete(id);
  }
}
