// Upload pipeline: client-side JPEG thumbnail + dimensions, then 8 MB chunks with progress.
import { getToken, post, del } from './api.js';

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

function probeVideo(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      URL.revokeObjectURL(url);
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
    v.src = url;
  });
}

/** Best effort: formats the browser cannot decode (HEIC, some codecs) upload without a preview. */
export async function probe(file) {
  try {
    if (file.type.startsWith('image/') && file.type !== 'image/svg+xml') return await probeImage(file);
    if (file.type.startsWith('video/')) return await probeVideo(file);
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

/**
 * Uploads one file. dest 'chat' posts a message (returns {message}); 'drive' returns {driveItemId}.
 * onProgress(fraction). Network drops retry each chunk up to 4 times.
 */
export async function uploadFile({ gid, file, dest = 'chat', parentId = null, replyTo = null, onProgress, signal }) {
  const meta = await probe(file);
  const start = await post(`/api/groups/${gid}/uploads`, {
    name: file.name || '檔案',
    size: file.size,
    mime: file.type || '',
    dest,
    parentId,
  });
  const { id, chunkSize, chunks } = start;
  let sent = 0;
  try {
    for (let i = 0; i < chunks; i += 1) {
      const blob = file.slice(i * chunkSize, Math.min(file.size, (i + 1) * chunkSize));
      for (let attempt = 0; ; attempt += 1) {
        try {
          await putChunk(id, i, blob, (b) => onProgress?.((sent + b) / file.size), signal);
          break;
        } catch (err) {
          if (err.name === 'AbortError' || err.status > 0 || attempt >= 4) throw err;
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        }
      }
      sent += blob.size;
      onProgress?.(sent / file.size);
    }
    const done = await post(`/api/uploads/${id}/complete`, {
      thumb: meta.thumb ?? null,
      width: meta.width ?? null,
      height: meta.height ?? null,
      duration: meta.duration ?? null,
      replyTo,
    });
    return { fileId: id, ...done };
  } catch (err) {
    del(`/api/uploads/${id}`).catch(() => {});
    throw err;
  }
}

