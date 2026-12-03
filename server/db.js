// SQLite persistence (node:sqlite). All SQL lives here; callers get plain JSON-ready objects.
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  password_hash TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  announcement_id INTEGER,
  created_at INTEGER NOT NULL,
  closed_at INTEGER,
  export_dir TEXT
);
CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY,
  group_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  token_hash TEXT UNIQUE,
  last_read_id INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  kicked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  group_id INTEGER NOT NULL,
  member_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  ext TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT,
  pieces TEXT,
  has_thumb INTEGER NOT NULL DEFAULT 0,
  width INTEGER,
  height INTEGER,
  duration REAL,
  status TEXT NOT NULL DEFAULT 'uploading',
  created_at INTEGER NOT NULL,
  src_path TEXT,
  src_mtime INTEGER
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  group_id INTEGER NOT NULL,
  member_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  file_id TEXT,
  reply_to INTEGER,
  created_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_messages_group ON messages(group_id, id);
CREATE INDEX IF NOT EXISTS idx_messages_reply ON messages(reply_to);
CREATE INDEX IF NOT EXISTS idx_members_group ON members(group_id);
CREATE INDEX IF NOT EXISTS idx_files_group ON files(group_id);
CREATE INDEX IF NOT EXISTS idx_files_src ON files(group_id, src_path);
-- 課程資料夾: a per-group tree the teacher manages; files reuse the files table (P2P pieces).
CREATE TABLE IF NOT EXISTS drive_items (
  id INTEGER PRIMARY KEY,
  group_id INTEGER NOT NULL,
  parent_id INTEGER,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  file_id TEXT,
  member_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_drive_group ON drive_items(group_id, parent_id);
`;

// No 0/O/1/I/L so codes survive being read aloud or typed from a projector.
export const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const CODE_RE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/;

const MESSAGE_SELECT = `
SELECT m.id, m.group_id, m.member_id, m.kind, m.body, m.file_id, m.reply_to, m.created_at, m.deleted,
  mb.name AS m_name, mb.role AS m_role,
  f.name AS f_name, f.mime AS f_mime, f.ext AS f_ext, f.size AS f_size, f.has_thumb AS f_thumb,
  f.width AS f_w, f.height AS f_h, f.duration AS f_dur,
  r.kind AS r_kind, r.body AS r_body, r.deleted AS r_deleted, r.file_id AS r_file, rmb.name AS r_name,
  rf.has_thumb AS r_thumb, rf.name AS r_fname,
  CASE WHEN m.kind = 'prompt'
    THEN (SELECT COUNT(*) FROM messages x WHERE x.reply_to = m.id AND x.deleted = 0) ELSE 0 END AS reply_count
FROM messages m
JOIN members mb ON mb.id = m.member_id
LEFT JOIN files f ON f.id = m.file_id
LEFT JOIN messages r ON r.id = m.reply_to
LEFT JOIN members rmb ON rmb.id = r.member_id
LEFT JOIN files rf ON rf.id = r.file_id
`;

export function fileJson(f) {
  if (!f) return null;
  return {
    id: f.id,
    name: f.name,
    mime: f.mime,
    size: f.size,
    w: f.width ?? null,
    h: f.height ?? null,
    dur: f.duration ?? null,
    url: `/f/${f.id}.${f.ext}`,
    view: VIEW_EXTS.has(f.ext) ? `/v/${f.id}.${f.ext}` : null,
    thumb: f.has_thumb ? `/t/${f.id}.jpg` : null,
    linked: !!f.src_path,
  };
}

/** Extensions that can be opened as a web page in a new tab (served sandboxed via /v/). */
export const VIEW_EXTS = new Set(['html', 'htm', 'svg']);

function snippet(kind, body, fname) {
  if (kind === 'image') return '[圖片]';
  if (kind === 'video') return '[影片]';
  if (kind === 'audio') return '[語音]';
  if (kind === 'file') return `[檔案] ${fname ?? ''}`.trim();
  return String(body ?? '').slice(0, 80);
}

function rowToMessage(r) {
  const deleted = !!r.deleted;
  return {
    id: r.id,
    gid: r.group_id,
    mid: r.member_id,
    name: r.m_name,
    role: r.m_role,
    kind: r.kind,
    body: deleted ? '' : r.body,
    at: r.created_at,
    deleted,
    replyTo: r.reply_to ?? null,
    reply:
      r.reply_to && r.r_kind
        ? {
            id: r.reply_to,
            name: r.r_name,
            kind: r.r_kind,
            text: r.r_deleted ? '（已收回的訊息）' : snippet(r.r_kind, r.r_body, r.r_fname),
            thumb: !r.r_deleted && r.r_thumb ? `/t/${r.r_file}.jpg` : null,
          }
        : null,
    file:
      !deleted && r.file_id && r.f_name
        ? fileJson({
            id: r.file_id,
            name: r.f_name,
            mime: r.f_mime,
            ext: r.f_ext,
            size: r.f_size,
            has_thumb: r.f_thumb,
            width: r.f_w,
            height: r.f_h,
            duration: r.f_dur,
          })
        : null,
    replies: Number(r.reply_count) || 0,
  };
}

function groupJson(g) {
  if (!g) return null;
  return {
    id: g.id,
    code: g.code,
    name: g.name,
    description: g.description,
    hasPassword: !!g.password_hash,
    status: g.status,
    announcementId: g.announcement_id ?? null,
    createdAt: g.created_at,
    closedAt: g.closed_at ?? null,
    exportDir: g.export_dir ?? null,
  };
}

function driveJson(d, withPaths = false) {
  return {
    id: d.id,
    parentId: d.parent_id ?? null,
    kind: d.kind,
    name: d.name,
    createdAt: d.created_at,
    file:
      d.kind === 'file' && d.f_name
        ? fileJson({
            id: d.file_id,
            name: d.f_name,
            mime: d.f_mime,
            ext: d.f_ext,
            size: d.f_size,
            has_thumb: d.f_thumb,
            width: d.f_w,
            height: d.f_h,
            duration: d.f_dur,
            src_path: d.f_src,
          })
        : null,
    // The teacher sees where a linked file lives on this PC; students never get the path.
    ...(withPaths && d.f_src ? { srcPath: d.f_src } : {}),
  };
}

/** "報告.pdf" → "報告 (2).pdf" until it doesn't clash with a sibling. */
export function uniqueName(name, taken) {
  const lower = new Set([...taken].map((t) => t.toLowerCase()));
  if (!lower.has(name.toLowerCase())) return name;
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let i = 2; ; i += 1) {
    const candidate = `${stem} (${i})${ext}`;
    if (!lower.has(candidate.toLowerCase())) return candidate;
  }
}

function memberJson(m) {
  if (!m) return null;
  return {
    id: m.id,
    gid: m.group_id,
    name: m.name,
    role: m.role,
    lastRead: m.last_read_id,
    joinedAt: m.joined_at,
    lastSeenAt: m.last_seen_at,
    kicked: !!m.kicked,
  };
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(pw), salt, 32);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

export function verifyPassword(pw, stored) {
  const [algo, saltHex, keyHex] = String(stored ?? '').split('$');
  if (algo !== 'scrypt' || !saltHex || !keyHex) return false;
  const key = crypto.scryptSync(String(pw), Buffer.from(saltHex, 'hex'), 32);
  const expected = Buffer.from(keyHex, 'hex');
  return expected.length === key.length && crypto.timingSafeEqual(expected, key);
}

export function openStore(dbPath, defaults = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;');
  db.exec(SCHEMA);

  const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(defaults)) insertSetting.run(k, String(v));

  const q = {
    settingsAll: db.prepare('SELECT key, value FROM settings'),
    settingUpsert: db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ),
    groupInsert: db.prepare(
      'INSERT INTO groups (code, name, description, password_hash, created_at) VALUES (?, ?, ?, ?, ?)',
    ),
    groupById: db.prepare('SELECT * FROM groups WHERE id = ?'),
    groupByCode: db.prepare('SELECT * FROM groups WHERE code = ?'),
    groupList: db.prepare(`
      SELECT g.*,
        (SELECT COUNT(*) FROM members m WHERE m.group_id = g.id AND m.role = 'student' AND m.kicked = 0) AS student_count,
        (SELECT COUNT(*) FROM messages x WHERE x.group_id = g.id AND x.deleted = 0) AS message_count,
        (SELECT MAX(created_at) FROM messages x WHERE x.group_id = g.id) AS last_at
      FROM groups g ORDER BY g.status = 'closed', COALESCE(last_at, g.created_at) DESC`),
    memberInsert: db.prepare(
      'INSERT INTO members (group_id, name, role, token_hash, joined_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
    ),
    memberById: db.prepare('SELECT * FROM members WHERE id = ?'),
    memberByToken: db.prepare('SELECT * FROM members WHERE token_hash = ?'),
    teacherOf: db.prepare("SELECT * FROM members WHERE group_id = ? AND role = 'teacher' ORDER BY id LIMIT 1"),
    membersOf: db.prepare('SELECT * FROM members WHERE group_id = ? AND kicked = 0 ORDER BY role DESC, id'),
    memberTouch: db.prepare('UPDATE members SET last_seen_at = ? WHERE id = ?'),
    memberKick: db.prepare('UPDATE members SET kicked = 1, token_hash = NULL WHERE id = ? AND role = ?'),
    memberRevoke: db.prepare('UPDATE members SET token_hash = NULL WHERE id = ?'),
    memberRead: db.prepare('UPDATE members SET last_read_id = ? WHERE id = ? AND last_read_id < ?'),
    teacherRename: db.prepare("UPDATE members SET name = ? WHERE role = 'teacher'"),
    messageInsert: db.prepare(
      'INSERT INTO messages (group_id, member_id, kind, body, file_id, reply_to, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ),
    messageById: db.prepare(`${MESSAGE_SELECT} WHERE m.id = ?`),
    messageRaw: db.prepare('SELECT * FROM messages WHERE id = ?'),
    messagesBefore: db.prepare(`${MESSAGE_SELECT} WHERE m.group_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`),
    messagesAfter: db.prepare(`${MESSAGE_SELECT} WHERE m.group_id = ? AND m.id > ? ORDER BY m.id ASC LIMIT ?`),
    messagesAll: db.prepare(`${MESSAGE_SELECT} WHERE m.group_id = ? ORDER BY m.id ASC`),
    messageDelete: db.prepare('UPDATE messages SET deleted = 1 WHERE id = ?'),
    fileInsert: db.prepare(
      'INSERT INTO files (id, group_id, member_id, name, mime, ext, size, created_at, src_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    fileBySrc: db.prepare("SELECT * FROM files WHERE group_id = ? AND src_path = ? AND status = 'ready' LIMIT 1"),
    fileRefresh: db.prepare('UPDATE files SET size = ?, sha256 = ?, pieces = ?, src_mtime = ? WHERE id = ?'),
    fileSrcMtime: db.prepare('UPDATE files SET src_mtime = ? WHERE id = ?'),
    fileById: db.prepare('SELECT * FROM files WHERE id = ?'),
    fileReady: db.prepare(
      "UPDATE files SET status = 'ready', sha256 = ?, pieces = ?, has_thumb = ?, width = ?, height = ?, duration = ? WHERE id = ?",
    ),
    filesOf: db.prepare(`
      SELECT f.*, m.id AS message_id, m.created_at AS sent_at, mb.name AS uploader
      FROM messages m JOIN files f ON f.id = m.file_id JOIN members mb ON mb.id = m.member_id
      WHERE m.group_id = ? AND m.deleted = 0 ORDER BY m.id DESC`),
    fileIdsOfGroup: db.prepare('SELECT id, ext, has_thumb FROM files WHERE group_id = ?'),
    staleUploads: db.prepare("SELECT id, ext FROM files WHERE status = 'uploading' AND created_at < ?"),
    fileDelete: db.prepare('DELETE FROM files WHERE id = ?'),
    fileRefs: db.prepare(
      'SELECT (SELECT COUNT(*) FROM messages WHERE file_id = ?1 AND deleted = 0) + (SELECT COUNT(*) FROM drive_items WHERE file_id = ?1) AS n',
    ),
    driveList: db.prepare(`
      SELECT d.*, f.name AS f_name, f.mime AS f_mime, f.ext AS f_ext, f.size AS f_size, f.has_thumb AS f_thumb,
        f.width AS f_w, f.height AS f_h, f.duration AS f_dur, f.src_path AS f_src
      FROM drive_items d LEFT JOIN files f ON f.id = d.file_id
      WHERE d.group_id = ? ORDER BY d.kind = 'file', d.name COLLATE NOCASE`),
    driveById: db.prepare('SELECT * FROM drive_items WHERE id = ?'),
    driveInsert: db.prepare(
      'INSERT INTO drive_items (group_id, parent_id, kind, name, file_id, member_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ),
    driveSiblings: db.prepare('SELECT id, name FROM drive_items WHERE group_id = ? AND parent_id IS ?'),
    driveFileIn: db.prepare('SELECT 1 FROM drive_items WHERE group_id = ? AND parent_id IS ? AND file_id = ?'),
    driveRename: db.prepare('UPDATE drive_items SET name = ? WHERE id = ?'),
    driveMove: db.prepare('UPDATE drive_items SET parent_id = ? WHERE id = ?'),
    driveDelete: db.prepare('DELETE FROM drive_items WHERE id = ?'),
  };

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function newCode() {
    for (let i = 0; i < 200; i++) {
      const bytes = crypto.randomBytes(4);
      const code = Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
      if (!q.groupByCode.get(code)) return code;
    }
    throw new Error('無法產生不重複的群組代碼');
  }

  const store = {
    db,
    close: () => db.close(),

    getSettings() {
      return Object.fromEntries(q.settingsAll.all().map((r) => [r.key, r.value]));
    },
    setSettings(patch) {
      tx(() => {
        for (const [k, v] of Object.entries(patch)) q.settingUpsert.run(k, String(v));
        if (typeof patch.teacher_name === 'string') q.teacherRename.run(patch.teacher_name);
      });
      return store.getSettings();
    },

    createGroup({ name, description = '', password = '' }) {
      const now = Date.now();
      const teacherName = store.getSettings().teacher_name || '講師';
      return tx(() => {
        const code = newCode();
        const pw = password ? hashPassword(password) : null;
        const { lastInsertRowid } = q.groupInsert.run(code, name, description, pw, now);
        const gid = Number(lastInsertRowid);
        q.memberInsert.run(gid, teacherName, 'teacher', null, now, now);
        return groupJson(q.groupById.get(gid));
      });
    },
    listGroups() {
      return q.groupList.all().map((g) => ({
        ...groupJson(g),
        studentCount: Number(g.student_count),
        messageCount: Number(g.message_count),
        lastAt: g.last_at ?? null,
      }));
    },
    getGroup: (id) => groupJson(q.groupById.get(id)),
    getGroupByCode: (code) => groupJson(q.groupByCode.get(String(code).toUpperCase())),
    groupPasswordHash: (id) => q.groupById.get(id)?.password_hash ?? null,
    updateGroup(id, patch) {
      const cols = {
        name: 'name',
        description: 'description',
        status: 'status',
        announcementId: 'announcement_id',
        closedAt: 'closed_at',
        exportDir: 'export_dir',
      };
      const sets = [];
      const vals = [];
      for (const [k, col] of Object.entries(cols)) {
        if (k in patch) {
          sets.push(`${col} = ?`);
          vals.push(patch[k]);
        }
      }
      if ('password' in patch) {
        sets.push('password_hash = ?');
        vals.push(patch.password ? hashPassword(patch.password) : null);
      }
      if (sets.length) db.prepare(`UPDATE groups SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
      return store.getGroup(id);
    },
    deleteGroup(id) {
      return tx(() => {
        const files = q.fileIdsOfGroup.all(id);
        db.prepare('DELETE FROM messages WHERE group_id = ?').run(id);
        db.prepare('DELETE FROM drive_items WHERE group_id = ?').run(id);
        db.prepare('DELETE FROM files WHERE group_id = ?').run(id);
        db.prepare('DELETE FROM members WHERE group_id = ?').run(id);
        db.prepare('DELETE FROM groups WHERE id = ?').run(id);
        return files;
      });
    },

    teacherOf: (gid) => memberJson(q.teacherOf.get(gid)),
    addStudent(gid, name, tokenHash) {
      const now = Date.now();
      const { lastInsertRowid } = q.memberInsert.run(gid, name, 'student', tokenHash, now, now);
      return memberJson(q.memberById.get(Number(lastInsertRowid)));
    },
    getMember: (id) => memberJson(q.memberById.get(id)),
    memberByToken: (hash) => memberJson(q.memberByToken.get(hash)),
    listMembers: (gid) => q.membersOf.all(gid).map(memberJson),
    touchMember: (id) => q.memberTouch.run(Date.now(), id),
    kickStudent: (id) => q.memberKick.run(id, 'student').changes > 0,
    revokeToken: (id) => q.memberRevoke.run(id),
    setRead: (mid, lastId) => q.memberRead.run(lastId, mid, lastId).changes > 0,

    insertMessage({ gid, mid, kind, body = '', fileId = null, replyTo = null }) {
      const { lastInsertRowid } = q.messageInsert.run(gid, mid, kind, body, fileId, replyTo, Date.now());
      return store.getMessage(Number(lastInsertRowid));
    },
    getMessage(id) {
      const r = q.messageById.get(id);
      return r ? rowToMessage(r) : null;
    },
    rawMessage: (id) => q.messageRaw.get(id) ?? null,
    listMessages(gid, { before, after, limit = 100 } = {}) {
      const lim = Math.min(Math.max(Number(limit) || 100, 1), 500);
      if (after != null) return q.messagesAfter.all(gid, Number(after), lim).map(rowToMessage);
      const rows = q.messagesBefore.all(gid, before != null ? Number(before) : Number.MAX_SAFE_INTEGER, lim);
      return rows.reverse().map(rowToMessage);
    },
    allMessages: (gid) => q.messagesAll.all(gid).map(rowToMessage),
    deleteMessage: (id) => q.messageDelete.run(id).changes > 0,

    /** srcPath set = a link to a file elsewhere on this PC (nothing is copied into data/files). */
    createFile({ gid, mid, name, mime, ext, size, srcPath = null }) {
      const id = crypto.randomBytes(12).toString('base64url');
      q.fileInsert.run(id, gid, mid, name, mime, ext, size, Date.now(), srcPath);
      return q.fileById.get(id);
    },
    fileBySrc: (gid, srcPath) => q.fileBySrc.get(gid, srcPath) ?? null,
    refreshFile(id, { size, sha256, pieces, mtime }) {
      q.fileRefresh.run(size, sha256, JSON.stringify(pieces), mtime, id);
      return q.fileById.get(id);
    },
    setSrcMtime: (id, mtime) => q.fileSrcMtime.run(mtime, id),
    getFileRow: (id) => q.fileById.get(id) ?? null,
    markFileReady(id, { sha256, pieces, hasThumb, width, height, duration }) {
      q.fileReady.run(sha256, JSON.stringify(pieces), hasThumb ? 1 : 0, width ?? null, height ?? null, duration ?? null, id);
      return q.fileById.get(id);
    },
    listFiles: (gid) =>
      q.filesOf.all(gid).map((f) => ({ ...fileJson(f), messageId: f.message_id, sentAt: f.sent_at, uploader: f.uploader })),
    staleUploads: (olderThan) => q.staleUploads.all(olderThan),
    fileRefCount: (id) => Number(q.fileRefs.get(id).n),

    listDrive: (gid, { withPaths = false } = {}) => q.driveList.all(gid).map((d) => driveJson(d, withPaths)),
    driveHasFile: (gid, parentId, fileId) => !!q.driveFileIn.get(gid, parentId, fileId),
    findDriveFolder(gid, parentId, name) {
      const hit = q.driveSiblings.all(gid, parentId).find((r) => r.name === name);
      const d = hit && q.driveById.get(hit.id);
      return d?.kind === 'folder' ? d.id : null;
    },
    getDriveItem(id) {
      const d = q.driveById.get(id);
      return d ? { id: d.id, gid: d.group_id, parentId: d.parent_id ?? null, kind: d.kind, name: d.name, fileId: d.file_id } : null;
    },
    /** Insert a folder or file under parentId (null = root); clashing names get " (2)". */
    addDriveItem({ gid, parentId = null, kind, name, fileId = null, mid }) {
      const taken = q.driveSiblings.all(gid, parentId).map((r) => r.name);
      const { lastInsertRowid } = q.driveInsert.run(gid, parentId, kind, uniqueName(name, taken), fileId, mid, Date.now());
      return Number(lastInsertRowid);
    },
    renameDriveItem(id, name) {
      const d = q.driveById.get(id);
      const taken = q.driveSiblings.all(d.group_id, d.parent_id).filter((r) => r.id !== id).map((r) => r.name);
      q.driveRename.run(uniqueName(name, taken), id);
    },
    moveDriveItem(id, parentId) {
      const d = q.driveById.get(id);
      const taken = q.driveSiblings.all(d.group_id, parentId).map((r) => r.name);
      tx(() => {
        q.driveMove.run(parentId, id);
        q.driveRename.run(uniqueName(d.name, taken), id);
      });
    },
    /** Ids of the item and all its descendants. */
    driveSubtree(id) {
      const d = q.driveById.get(id);
      if (!d) return [];
      const all = q.driveList.all(d.group_id);
      const out = [id];
      for (let i = 0; i < out.length; i += 1) for (const c of all) if (c.parent_id === out[i]) out.push(c.id);
      return out;
    },
    /** Delete item + descendants; returns file rows no longer referenced anywhere. */
    deleteDriveItem(id) {
      const ids = store.driveSubtree(id);
      return tx(() => {
        const fileIds = ids.map((i) => q.driveById.get(i)?.file_id).filter(Boolean);
        for (const i of ids) q.driveDelete.run(i);
        const orphans = [];
        for (const fid of new Set(fileIds)) {
          if (Number(q.fileRefs.get(fid).n) > 0) continue;
          const row = q.fileById.get(fid);
          if (row) orphans.push({ id: row.id, ext: row.ext, has_thumb: row.has_thumb });
          q.fileDelete.run(fid);
        }
        return orphans;
      });
    },
    deleteFileRow: (id) => q.fileDelete.run(id),
    /** After an unsend: drops the file row once no live message or folder entry uses it; returns it. */
    releaseFile(fid) {
      return tx(() => {
        if (Number(q.fileRefs.get(fid).n) > 0) return null;
        const row = q.fileById.get(fid);
        if (row) q.fileDelete.run(fid);
        return row ? { id: row.id, ext: row.ext, has_thumb: row.has_thumb } : null;
      });
    },
  };
  return store;
}
