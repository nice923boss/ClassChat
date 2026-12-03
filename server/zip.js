// 課程資料夾 → one .zip download, streamed from disk with a known Content-Length.
// Entries are stored, not compressed: course material is mostly video, images, PDF and Office
// files that are compressed already, and the teacher's PC should not spend CPU on it.
// Each entry's CRC-32 is worked out before its header is written, so there are no data
// descriptors (some unzip tools mishandle them on stored entries). Zip64 fields are added only
// when a size, offset or entry count no longer fits the classic format.
import fs from 'node:fs';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { HttpError } from './auth.js';
import { contentDisposition } from './files.js';
import { uniqueName } from './db.js';
import { log } from './log.js';

const TICKET_TTL = 10 * 60 * 1000;
const MAX16 = 0xffff;
const MAX32 = 0xffffffff;
const UTF8_NAMES = 0x0800;
const MISSING_NOTE = '（無法打包的檔案）.txt';

/** One path segment that extracts safely on Windows and macOS: no separators, no "..". */
export function zipSegment(name) {
  const s = String(name).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/[. ]+$/, '');
  return s || '_';
}

function dosDateTime(ms) {
  const d = new Date(Math.max(Number(ms) || 0, new Date(1980, 0, 1).getTime()));
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

function zip64Extra(values) {
  const b = Buffer.alloc(4 + values.length * 8);
  b.writeUInt16LE(0x0001, 0);
  b.writeUInt16LE(values.length * 8, 2);
  values.forEach((v, i) => b.writeBigUInt64LE(BigInt(v), 4 + i * 8));
  return b;
}

const big = (e) => e.size >= MAX32;
const localSize = (e) => 30 + e.nameBuf.length + (big(e) ? 20 : 0);
const centralFields = (e) => [...(big(e) ? [e.size, e.size] : []), ...(e.offset >= MAX32 ? [e.offset] : [])];
const centralSize = (e) => {
  const n = centralFields(e).length;
  return 46 + e.nameBuf.length + (n ? 4 + n * 8 : 0);
};

function localHeader(e, crc) {
  const extra = big(e) ? zip64Extra([e.size, e.size]) : Buffer.alloc(0);
  const b = Buffer.alloc(30);
  b.writeUInt32LE(0x04034b50, 0);
  b.writeUInt16LE(big(e) ? 45 : 20, 4);
  b.writeUInt16LE(UTF8_NAMES, 6);
  b.writeUInt16LE(0, 8); // stored
  b.writeUInt16LE(e.time, 10);
  b.writeUInt16LE(e.date, 12);
  b.writeUInt32LE(crc, 14);
  b.writeUInt32LE(Math.min(e.size, MAX32), 18);
  b.writeUInt32LE(Math.min(e.size, MAX32), 22);
  b.writeUInt16LE(e.nameBuf.length, 26);
  b.writeUInt16LE(extra.length, 28);
  return Buffer.concat([b, e.nameBuf, extra]);
}

function centralHeader(e, crc) {
  const fields = centralFields(e);
  const extra = fields.length ? zip64Extra(fields) : Buffer.alloc(0);
  const version = fields.length ? 45 : 20;
  const b = Buffer.alloc(46);
  b.writeUInt32LE(0x02014b50, 0);
  b.writeUInt16LE(version, 4); // made by: MS-DOS attributes
  b.writeUInt16LE(version, 6);
  b.writeUInt16LE(UTF8_NAMES, 8);
  b.writeUInt16LE(0, 10);
  b.writeUInt16LE(e.time, 12);
  b.writeUInt16LE(e.date, 14);
  b.writeUInt32LE(crc, 16);
  b.writeUInt32LE(Math.min(e.size, MAX32), 20);
  b.writeUInt32LE(Math.min(e.size, MAX32), 24);
  b.writeUInt16LE(e.nameBuf.length, 28);
  b.writeUInt16LE(extra.length, 30);
  b.writeUInt32LE(e.dir ? 0x10 : 0, 38); // MS-DOS directory bit
  b.writeUInt32LE(Math.min(e.offset, MAX32), 42);
  return Buffer.concat([b, e.nameBuf, extra]);
}

const needsZip64End = (count, cdOffset, cdSize) => count >= MAX16 || cdOffset >= MAX32 || cdSize >= MAX32;

function endRecords(count, cdOffset, cdSize) {
  const parts = [];
  if (needsZip64End(count, cdOffset, cdSize)) {
    const r = Buffer.alloc(56);
    r.writeUInt32LE(0x06064b50, 0);
    r.writeBigUInt64LE(44n, 4);
    r.writeUInt16LE(45, 12);
    r.writeUInt16LE(45, 14);
    r.writeBigUInt64LE(BigInt(count), 24);
    r.writeBigUInt64LE(BigInt(count), 32);
    r.writeBigUInt64LE(BigInt(cdSize), 40);
    r.writeBigUInt64LE(BigInt(cdOffset), 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeBigUInt64LE(BigInt(cdOffset + cdSize), 8);
    loc.writeUInt32LE(1, 16);
    parts.push(r, loc);
  }
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0);
  e.writeUInt16LE(Math.min(count, MAX16), 8);
  e.writeUInt16LE(Math.min(count, MAX16), 10);
  e.writeUInt32LE(Math.min(cdSize, MAX32), 12);
  e.writeUInt32LE(Math.min(cdOffset, MAX32), 16);
  parts.push(e);
  return Buffer.concat(parts);
}

export function createZipService({ store, files }) {
  const tickets = new Map(); // ticket → { gid, folderId, fileName, exp }
  const crcBySha = new Map(); // same bytes, same CRC: worked out once per content

  /** Folders and files under folderId (null = top level) as zip paths, each folder before its contents. */
  function tree(gid, folderId) {
    const items = store.listDrive(gid);
    const out = [];
    const walk = (parentId, prefix) => {
      const used = []; // names that clash once cleaned ("a." and "a") get " (2)", as in the drive itself
      for (const it of items) {
        if (it.parentId !== parentId || (it.kind !== 'folder' && !it.file)) continue;
        const seg = uniqueName(zipSegment(it.name), used);
        used.push(seg);
        const name = prefix + seg;
        if (it.kind === 'folder') {
          out.push({ dir: true, name: `${name}/`, at: it.createdAt });
          walk(it.id, `${name}/`);
        } else {
          out.push({ fileId: it.file.id, name, at: it.createdAt, size: it.file.size });
        }
      }
    };
    walk(folderId, '');
    return out;
  }

  /** Checks the folder and hands out a short-lived download URL (a plain link can't send the token). */
  function prepare(group, folderId) {
    let name = group.name;
    if (folderId != null) {
      const f = store.getDriveItem(folderId);
      if (!f || f.gid !== group.id || f.kind !== 'folder') throw new HttpError(404, '找不到這個資料夾');
      name = f.name;
    }
    const filesIn = tree(group.id, folderId).filter((e) => !e.dir);
    if (!filesIn.length) throw new HttpError(400, '這個資料夾沒有檔案');
    const now = Date.now();
    for (const [k, v] of tickets) if (v.exp < now) tickets.delete(k);
    const ticket = crypto.randomBytes(18).toString('base64url');
    const fileName = `${zipSegment(name)}.zip`;
    tickets.set(ticket, { gid: group.id, folderId, fileName, exp: now + TICKET_TTL });
    return { url: `/z/${ticket}`, name: fileName, files: filesIn.length, size: filesIn.reduce((n, e) => n + e.size, 0) };
  }

  async function crcOf(e) {
    if (e.sha && crcBySha.has(e.sha)) return crcBySha.get(e.sha);
    let crc = 0;
    if (e.size > 0) for await (const chunk of fs.createReadStream(e.path, { end: e.size - 1 })) crc = zlib.crc32(chunk, crc);
    if (e.sha) crcBySha.set(e.sha, crc);
    return crc;
  }

  /** Files that can't be read (original moved on the teacher's PC) are listed in a note instead. */
  async function resolve(gid, folderId) {
    const entries = [];
    const missing = [];
    for (const e of tree(gid, folderId)) {
      if (e.dir) {
        entries.push({ ...e, size: 0 });
        continue;
      }
      try {
        let row = store.getFileRow(e.fileId);
        if (!row || row.status !== 'ready') throw new Error('檔案已不存在');
        ({ row } = await files.ensureFresh(row));
        entries.push({ ...e, size: row.size, path: files.pathOf(row), sha: row.sha256, at: row.src_mtime ?? row.created_at });
      } catch (err) {
        missing.push(`${e.name}：${err.message}`);
      }
    }
    if (missing.length) {
      const data = Buffer.from(`﻿以下檔案沒有放進壓縮檔：\r\n${missing.join('\r\n')}\r\n`, 'utf8');
      entries.push({ name: MISSING_NOTE, data, size: data.length, at: Date.now() });
    }
    return entries;
  }

  /** GET /z/:ticket */
  async function serve(req, res) {
    const t = tickets.get(req.params.ticket);
    const gone = (msg) => res.status(404).type('text/plain; charset=utf-8').send(msg);
    if (!t || t.exp < Date.now()) return gone('下載連結已過期，請回到課程資料夾再按一次下載。');
    if (t.folderId != null && store.getDriveItem(t.folderId)?.gid !== t.gid) return gone('這個資料夾已被刪除。');

    let offset = 0;
    const laid = (await resolve(t.gid, t.folderId)).map((e) => {
      const item = { ...e, ...dosDateTime(e.at), nameBuf: Buffer.from(e.name, 'utf8'), offset };
      offset += localSize(item) + item.size;
      return item;
    });
    const cdSize = laid.reduce((n, e) => n + centralSize(e), 0);
    const endSize = (needsZip64End(laid.length, offset, cdSize) ? 76 : 0) + 22;

    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': String(offset + cdSize + endSize),
      'Content-Disposition': contentDisposition('attachment', t.fileName),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    if (req.method === 'HEAD') return res.end();

    const crcs = [];
    async function* body() {
      for (const e of laid) {
        let crc = 0;
        if (e.data) crc = zlib.crc32(e.data);
        else if (!e.dir) crc = await crcOf(e);
        crcs.push(crc);
        yield localHeader(e, crc);
        if (e.data) yield e.data;
        if (!e.path || e.size === 0) continue;
        let got = 0;
        let check = 0;
        for await (const chunk of fs.createReadStream(e.path, { end: e.size - 1 })) {
          got += chunk.length;
          check = zlib.crc32(chunk, check);
          yield chunk;
        }
        // Cut the download rather than hand out a zip that fails to extract.
        if (got !== e.size || check !== crc) throw new Error(`檔案在打包途中被修改：${e.name}`);
      }
      yield Buffer.concat(laid.map((e, i) => centralHeader(e, crcs[i])));
      yield endRecords(laid.length, offset, cdSize);
    }
    try {
      await pipeline(body, res);
    } catch (err) {
      if (err.code !== 'ERR_STREAM_PREMATURE_CLOSE') log.warn('zip', t.fileName, err.message);
    }
  }

  return { prepare, serve };
}
