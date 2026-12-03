// REST API. chatRoutes is shared by both listeners; identity() decides who the caller is.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import QRCode from 'qrcode';
import { z } from 'zod';
import { HttpError, clientIp, rateLimiter, bearerToken } from './auth.js';
import { CODE_RE, hashToken, verifyPassword } from './db.js';
import { kindForMime } from './files.js';
import { getPublicUrl } from './config.js';
import { revealFolder } from './reveal.js';
import { pickPaths } from './pick.js';
import { MANIFEST_TYPE, groupManifest } from './pwa.js';

export const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function parse(schema, data) {
  const r = schema.safeParse(data ?? {});
  if (!r.success) throw new HttpError(400, r.error.issues[0]?.message ?? '資料格式不正確');
  return r.data;
}

function intParam(v, label) {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(400, `${label}不正確`);
  return n;
}

function snippetOf(m) {
  if (m.deleted) return `${m.name} 已收回訊息`;
  if (m.kind === 'system') return m.body;
  if (m.kind === 'image') return `${m.name}：[圖片]`;
  if (m.kind === 'video') return `${m.name}：[影片]`;
  if (m.kind === 'audio') return `${m.name}：[語音]`;
  if (m.kind === 'file') return `${m.name}：[檔案]`;
  if (m.kind === 'prompt') return `${m.name}：[提示詞] ${m.body.slice(0, 40)}`;
  return `${m.name}：${m.body.slice(0, 50)}`;
}

function studentGroupView(g) {
  const { exportDir, ...rest } = g;
  return rest;
}

const NameField = z
  .string({ required_error: '請輸入名字' })
  .trim()
  .min(1, '請輸入名字')
  .max(20, '名字最多 20 個字')
  .refine((s) => !/[\u0000-\u001f<>]/.test(s), '名字含有不允許的字元');

const DriveName = z
  .string({ required_error: '請輸入名稱' })
  .trim()
  .min(1, '請輸入名稱')
  .max(120, '名稱最多 120 個字')
  .refine((s) => !/[\\/:*?"<>|\u0000-\u001f]/.test(s), '名稱不能包含 \\ / : * ? " < > |');

const ParentId = z.number().int().positive().nullable().optional().default(null);

/** The folder a new item goes into: null (root) or a folder of the same group. */
function driveParent(store, gid, parentId) {
  if (parentId == null) return null;
  const p = store.getDriveItem(parentId);
  if (!p || p.gid !== gid || p.kind !== 'folder') throw new HttpError(400, '目標資料夾不存在');
  return p.id;
}

export function chatRoutes({ store, files, hub, identity, config }) {
  const r = express.Router();

  function post(gid, member, { kind, body = '', fileId = null, replyTo = null }) {
    const m = store.insertMessage({ gid, mid: member.id, kind, body, fileId, replyTo });
    store.setRead(member.id, m.id);
    hub.broadcast(gid, { t: 'msg', m });
    hub.broadcastLobby({ t: 'lobby', gid, at: m.at, last: snippetOf(m) });
    hub.scheduleReads(gid);
    return m;
  }

  function assertOpen(group) {
    if (group.status === 'closed') throw new HttpError(403, '課程已結束，群組僅供瀏覽');
  }

  function checkReply(gid, replyTo) {
    if (replyTo == null) return null;
    const raw = store.rawMessage(replyTo);
    if (!raw || raw.group_id !== gid) throw new HttpError(400, '回覆的訊息不存在');
    return replyTo;
  }

  r.get(
    '/api/groups/:gid/state',
    wrap((req, res) => {
      const gid = intParam(req.params.gid, '群組編號');
      const { member, group, isAdmin } = identity(req, gid);
      const ann = group.announcementId ? store.getMessage(group.announcementId) : null;
      res.json({
        group: isAdmin ? group : studentGroupView(group),
        me: { id: member.id, name: member.name, role: member.role },
        isAdmin,
        members: store.listMembers(gid).map((m) => ({ id: m.id, name: m.name, role: m.role })),
        announcement: ann && !ann.deleted ? ann : null,
        online: hub.online(gid),
        pieceSize: config.pieceSize,
      });
    }),
  );

  r.get(
    '/api/groups/:gid/messages',
    wrap((req, res) => {
      const gid = intParam(req.params.gid, '群組編號');
      identity(req, gid);
      const { before, after, limit } = req.query;
      res.json({ messages: store.listMessages(gid, { before, after, limit }) });
    }),
  );

  const MessageIn = z.object({
    kind: z.enum(['text', 'prompt'], { message: '訊息類型不正確' }),
    body: z.string().trim().min(1, '訊息不能是空的').max(20000, '訊息太長（上限 20000 字）'),
    replyTo: z.number().int().positive().nullable().optional(),
  });

  r.post(
    '/api/groups/:gid/messages',
    wrap((req, res) => {
      const gid = intParam(req.params.gid, '群組編號');
      const { member, group, isAdmin } = identity(req, gid);
      assertOpen(group);
      const input = parse(MessageIn, req.body);
      if (input.kind === 'prompt' && !isAdmin) throw new HttpError(403, '只有講師可以發布提示詞');
      const m = post(gid, member, { kind: input.kind, body: input.body, replyTo: checkReply(gid, input.replyTo) });
      res.status(201).json({ message: m });
    }),
  );

  r.delete(
    '/api/messages/:id',
    wrap((req, res) => {
      const id = intParam(req.params.id, '訊息編號');
      const raw = store.rawMessage(id);
      if (!raw) throw new HttpError(404, '找不到訊息');
      const { member, group, isAdmin } = identity(req, raw.group_id);
      if (!isAdmin && raw.member_id !== member.id) throw new HttpError(403, '只能收回自己的訊息');
      if (!isAdmin) assertOpen(group);
      store.deleteMessage(id);
      // Like LINE, an unsent file is gone for everyone, unless the course folder still lists it.
      const orphan = raw.file_id ? store.releaseFile(raw.file_id) : null;
      if (orphan) {
        hub.forgetFile(orphan.id);
        files.deleteFiles([orphan]);
      }
      if (group.announcementId === id) {
        const g = store.updateGroup(group.id, { announcementId: null });
        hub.broadcast(group.id, { t: 'group', group: studentGroupView(g), announcement: null });
      }
      hub.broadcast(group.id, { t: 'del', id });
      res.json({ ok: true });
    }),
  );

  r.post(
    '/api/groups/:gid/read',
    wrap((req, res) => {
      const gid = intParam(req.params.gid, '群組編號');
      const { member } = identity(req, gid);
      const id = Number(req.body?.id);
      if (Number.isSafeInteger(id) && id > 0 && store.setRead(member.id, id)) hub.scheduleReads(gid);
      res.json({ ok: true });
    }),
  );

  r.get(
    '/api/groups/:gid/files',
    wrap((req, res) => {
      const gid = intParam(req.params.gid, '群組編號');
      identity(req, gid);
      res.json({ files: store.listFiles(gid) });
    }),
  );

  // 課程資料夾: lives inside the group, so only this group's members can list it.
  r.get(
    '/api/groups/:gid/drive',
    wrap((req, res) => {
      const gid = intParam(req.params.gid, '群組編號');
      const { isAdmin } = identity(req, gid);
      res.json({ items: store.listDrive(gid, { withPaths: isAdmin }) });
    }),
  );

  r.get(
    '/api/files/:id/meta',
    wrap(async (req, res) => {
      let row = store.getFileRow(String(req.params.id));
      if (!row || row.status !== 'ready') throw new HttpError(404, '找不到檔案');
      identity(req, row.group_id);
      ({ row } = await files.ensureFresh(row));
      res.json({
        id: row.id,
        gid: row.group_id,
        name: row.name,
        mime: row.mime,
        size: row.size,
        sha256: row.sha256,
        pieceSize: config.pieceSize,
        pieces: JSON.parse(row.pieces || '[]'),
        url: `/f/${row.id}.${row.ext}`,
      });
    }),
  );

  const UploadIn = z.object({
    name: z.string().min(1, '缺少檔名').max(255, '檔名太長'),
    size: z.number().int().positive('檔案是空的'),
    mime: z.string().max(120).optional().default(''),
    dest: z.enum(['chat', 'drive']).optional().default('chat'),
    parentId: ParentId,
  });

  /** Uploads headed for the 課程資料夾 instead of the chat: fileId → parentId. */
  const driveUploads = new Map();

  r.post(
    '/api/groups/:gid/uploads',
    wrap((req, res) => {
      const gid = intParam(req.params.gid, '群組編號');
      const { member, group, isAdmin } = identity(req, gid);
      const { dest, parentId, ...input } = parse(UploadIn, req.body);
      if (dest === 'drive') {
        // The teacher keeps adding material after the course ends, so no assertOpen here.
        if (!isAdmin) throw new HttpError(403, '只有講師可以放檔案到課程資料夾');
        const parent = driveParent(store, gid, parentId);
        const up = files.startUpload({ gid, mid: member.id, ...input });
        driveUploads.set(up.id, parent);
        return res.status(201).json(up);
      }
      assertOpen(group);
      res.status(201).json(files.startUpload({ gid, mid: member.id, ...input }));
    }),
  );

  function uploadOwner(req) {
    const row = store.getFileRow(String(req.params.id));
    if (!row || row.status !== 'uploading') throw new HttpError(404, '找不到上傳工作');
    return { row, ...identity(req, row.group_id) };
  }

  r.put(
    '/api/uploads/:id/:index',
    express.raw({ type: () => true, limit: config.chunkSize + 64 * 1024 }),
    wrap(async (req, res) => {
      const { row, member } = uploadOwner(req);
      res.json(await files.writeChunk(row.id, req.params.index, req.body, member.id));
    }),
  );

  const CompleteIn = z.object({
    thumb: z.string().max(800_000).nullable().optional(),
    width: z.number().nullable().optional(),
    height: z.number().nullable().optional(),
    duration: z.number().nullable().optional(),
    replyTo: z.number().int().positive().nullable().optional(),
  });

  r.post(
    '/api/uploads/:id/complete',
    wrap(async (req, res) => {
      const { row, member, group } = uploadOwner(req);
      const input = parse(CompleteIn, req.body);
      if (driveUploads.has(row.id)) {
        const parent = driveUploads.get(row.id);
        const ready = await files.completeUpload(row.id, member.id, input);
        driveUploads.delete(row.id);
        // The folder may have been deleted while the upload ran: fall back to the root.
        const stillThere = parent == null || store.getDriveItem(parent)?.kind === 'folder';
        const id = store.addDriveItem({
          gid: group.id,
          parentId: stillThere ? parent : null,
          kind: 'file',
          name: ready.name,
          fileId: ready.id,
          mid: member.id,
        });
        hub.broadcast(group.id, { t: 'drive' });
        return res.status(201).json({ driveItemId: id });
      }
      assertOpen(group);
      const replyTo = checkReply(group.id, input.replyTo);
      const ready = await files.completeUpload(row.id, member.id, input);
      const m = post(group.id, member, { kind: kindForMime(ready.mime), fileId: ready.id, replyTo });
      res.status(201).json({ message: m });
    }),
  );

  r.delete(
    '/api/uploads/:id',
    wrap((req, res) => {
      const { row, member } = uploadOwner(req);
      driveUploads.delete(row.id);
      res.json({ ok: files.cancelUpload(row.id, member.id) });
    }),
  );

  return r;
}

export function publicRoutes({ store, hub, identity }) {
  const r = express.Router();
  const lookupLimit = rateLimiter({ windowMs: 10 * 60 * 1000, max: 40 });
  const passwordLimit = rateLimiter({ windowMs: 15 * 60 * 1000, max: 20 });

  // Only wrong codes count toward the limit (students in one room share a public IP).
  function findGroup(req, code) {
    const ip = clientIp(req);
    if (lookupLimit.blocked(ip)) throw new HttpError(429, '輸入錯誤的代碼太多次，請 10 分鐘後再試');
    const c = String(code ?? '').trim().toUpperCase();
    const group = CODE_RE.test(c) ? store.getGroupByCode(c) : null;
    if (!group) {
      lookupLimit.fail(ip);
      throw new HttpError(404, '找不到這個課程，請確認講師提供的網址');
    }
    return group;
  }

  r.get(
    '/api/public/groups/:code',
    wrap((req, res) => {
      const g = findGroup(req, req.params.code);
      res.json({
        group: { code: g.code, name: g.name, description: g.description, status: g.status, hasPassword: g.hasPassword },
        teacherName: store.getSettings().teacher_name || '講師',
      });
    }),
  );

  // Install-as-app manifest for /CODE (same lookup and wrong-code limit as above).
  r.get(
    '/manifest/:code.webmanifest',
    wrap((req, res) => {
      const g = findGroup(req, req.params.code);
      res.type(MANIFEST_TYPE).set('Cache-Control', 'no-cache').send(JSON.stringify(groupManifest(g)));
    }),
  );

  const JoinIn = z.object({
    code: z.string().min(1, '請輸入群組代碼'),
    name: NameField,
    password: z.string().max(100).optional().default(''),
  });

  r.post(
    '/api/join',
    wrap((req, res) => {
      const input = parse(JoinIn, req.body);
      const group = findGroup(req, input.code);
      if (group.status === 'closed') throw new HttpError(403, '這堂課已經結束，無法再加入');
      if (group.hasPassword) {
        const key = `${clientIp(req)}|${group.id}`;
        if (passwordLimit.blocked(key)) throw new HttpError(429, '密碼錯誤太多次，請 15 分鐘後再試');
        if (!input.password) throw new HttpError(403, '這個群組需要入群密碼');
        if (!verifyPassword(input.password, store.groupPasswordHash(group.id))) {
          passwordLimit.fail(key);
          throw new HttpError(403, '入群密碼不正確');
        }
      }
      const token = crypto.randomBytes(24).toString('base64url');
      const member = store.addStudent(group.id, input.name, hashToken(token));
      const m = store.insertMessage({ gid: group.id, mid: member.id, kind: 'system', body: `${member.name} 加入群組` });
      hub.broadcast(group.id, { t: 'member', member: { id: member.id, name: member.name, role: member.role } });
      hub.broadcast(group.id, { t: 'msg', m });
      hub.broadcastLobby({ t: 'lobby', gid: group.id, at: m.at, last: m.body, joined: true });
      res.status(201).json({ token, member: { id: member.id, name: member.name, role: member.role }, group: studentGroupView(group) });
    }),
  );

  r.get(
    '/api/me',
    wrap((req, res) => {
      const { member, group } = identity(req, null);
      res.json({ member: { id: member.id, name: member.name, role: member.role }, group: studentGroupView(group) });
    }),
  );

  // "登出這台裝置"：revokes the token so a public PC can't be reused under this name.
  r.post(
    '/api/logout',
    wrap((req, res) => {
      if (bearerToken(req)) {
        const { member } = identity(req, null);
        store.revokeToken(member.id);
        hub.kickMember(member.id);
      }
      res.json({ ok: true });
    }),
  );

  return r;
}

export function adminRoutes({ config, store, files, hub, summary }) {
  const r = express.Router();
  const gidOf = (req) => {
    const gid = intParam(req.params.gid, '群組編號');
    const g = store.getGroup(gid);
    if (!g) throw new HttpError(404, '找不到群組');
    return g;
  };

  function settingsView() {
    const s = store.getSettings();
    return {
      teacherName: s.teacher_name || '講師',
      llmBaseUrl: s.llm_base_url || '',
      llmApiKey: s.llm_api_key || '',
      llmModel: s.llm_model || '',
    };
  }

  function announce(g) {
    const ann = g.announcementId ? store.getMessage(g.announcementId) : null;
    hub.broadcast(g.id, { t: 'group', group: studentGroupView(g), announcement: ann && !ann.deleted ? ann : null });
  }

  function systemMessage(g, body) {
    const teacher = store.teacherOf(g.id);
    const m = store.insertMessage({ gid: g.id, mid: teacher.id, kind: 'system', body });
    hub.broadcast(g.id, { t: 'msg', m });
    hub.broadcastLobby({ t: 'lobby', gid: g.id, at: m.at, last: body });
  }

  r.get('/api/admin/overview', (req, res) => {
    res.json({
      groups: store.listGroups().map((g) => {
        const [m] = store.listMessages(g.id, { limit: 1 });
        return { ...g, online: hub.online(g.id).length, last: m ? snippetOf(m) : '' };
      }),
      settings: settingsView(),
      publicUrl: getPublicUrl(config),
      tunnelConfigured: fs.existsSync(config.publicUrlFile),
      exportsDir: config.exportsDir,
    });
  });

  const GroupIn = z.object({
    name: z.string().trim().min(1, '請輸入課程名稱').max(60, '課程名稱最多 60 個字'),
    description: z.string().trim().max(500, '說明最多 500 字').optional().default(''),
    password: z.string().max(100).optional().default(''),
  });

  r.post(
    '/api/admin/groups',
    wrap((req, res) => {
      const input = parse(GroupIn, req.body);
      const g = store.createGroup(input);
      systemMessage(g, `${settingsView().teacherName} 建立了群組「${g.name}」`);
      res.status(201).json({ group: g });
    }),
  );

  const GroupPatch = z.object({
    name: z.string().trim().min(1, '請輸入課程名稱').max(60).optional(),
    description: z.string().trim().max(500).optional(),
    password: z.string().max(100).optional(),
    announcementId: z.number().int().positive().nullable().optional(),
  });

  r.patch(
    '/api/admin/groups/:gid',
    wrap((req, res) => {
      const g = gidOf(req);
      const input = parse(GroupPatch, req.body);
      if (input.announcementId != null) {
        const raw = store.rawMessage(input.announcementId);
        if (!raw || raw.group_id !== g.id || raw.deleted) throw new HttpError(400, '要設為公告的訊息不存在');
      }
      const updated = store.updateGroup(g.id, input);
      announce(updated);
      res.json({ group: updated });
    }),
  );

  r.post(
    '/api/admin/groups/:gid/close',
    wrap((req, res) => {
      const g = gidOf(req);
      if (g.status !== 'closed') {
        systemMessage(g, '本堂課程已結束，群組改為唯讀。課程資料請到群組的「資料夾」查看。');
      }
      const updated = store.updateGroup(g.id, { status: 'closed', closedAt: Date.now() });
      announce(updated);
      res.json({ group: updated });
    }),
  );

  r.post(
    '/api/admin/groups/:gid/reopen',
    wrap((req, res) => {
      const g = gidOf(req);
      const updated = store.updateGroup(g.id, { status: 'open', closedAt: null });
      if (g.status === 'closed') systemMessage(updated, '講師重新開放了群組');
      announce(updated);
      res.json({ group: updated });
    }),
  );

  r.delete(
    '/api/admin/groups/:gid',
    wrap((req, res) => {
      const g = gidOf(req);
      hub.broadcast(g.id, { t: 'gone' });
      const removed = store.deleteGroup(g.id);
      for (const f of removed) hub.forgetFile(f.id);
      files.deleteFiles(removed);
      res.json({ ok: true, files: removed.length });
    }),
  );

  r.get(
    '/api/admin/groups/:gid/members',
    wrap((req, res) => {
      const g = gidOf(req);
      const on = new Set(hub.online(g.id));
      res.json({ members: store.listMembers(g.id).map((m) => ({ ...m, online: on.has(m.id) })) });
    }),
  );

  r.post(
    '/api/admin/members/:mid/kick',
    wrap((req, res) => {
      const mid = intParam(req.params.mid, '成員編號');
      const m = store.getMember(mid);
      if (!m || m.role !== 'student') throw new HttpError(404, '找不到學員');
      store.kickStudent(mid);
      hub.kickMember(mid);
      hub.broadcast(m.gid, { t: 'kicked', id: mid });
      res.json({ ok: true });
    }),
  );

  r.get(
    '/api/admin/groups/:gid/invite',
    wrap(async (req, res) => {
      const g = gidOf(req);
      const base = getPublicUrl(config);
      // LINE opens links (and its QR scanner's results) in its own browser, which cannot install the
      // app; LINE's openExternalBrowser parameter hands them to the phone's browser. The page drops it.
      const url = `${base}/${g.code}?openExternalBrowser=1`;
      const qrSvg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
      res.json({ url, base, code: g.code, qrSvg, tunnelConfigured: fs.existsSync(config.publicUrlFile) });
    }),
  );

  r.get('/api/admin/settings', (req, res) => res.json({ settings: settingsView() }));

  const SettingsIn = z.object({
    teacherName: NameField.optional(),
    llmBaseUrl: z
      .string()
      .trim()
      .max(300)
      .refine((s) => /^https?:\/\/\S+$/.test(s), 'Base URL 需以 http:// 或 https:// 開頭')
      .optional(),
    llmApiKey: z.string().trim().max(500).optional(),
    llmModel: z.string().trim().min(1, '請輸入模型名稱').max(200).optional(),
  });

  r.put(
    '/api/admin/settings',
    wrap((req, res) => {
      const input = parse(SettingsIn, req.body);
      const patch = {};
      if (input.teacherName != null) patch.teacher_name = input.teacherName;
      if (input.llmBaseUrl != null) patch.llm_base_url = input.llmBaseUrl.replace(/\/+$/, '');
      if (input.llmApiKey != null) patch.llm_api_key = input.llmApiKey;
      if (input.llmModel != null) patch.llm_model = input.llmModel;
      store.setSettings(patch);
      res.json({ settings: settingsView() });
    }),
  );

  r.post(
    '/api/admin/llm/test',
    wrap(async (req, res) => {
      const s = settingsView();
      const input = parse(SettingsIn, req.body);
      const result = await summary.testLlm({
        baseUrl: (input.llmBaseUrl ?? s.llmBaseUrl).replace(/\/+$/, ''),
        apiKey: input.llmApiKey ?? s.llmApiKey,
        model: input.llmModel ?? s.llmModel,
      });
      res.json(result);
    }),
  );

  r.post(
    '/api/admin/groups/:gid/summary',
    wrap((req, res) => {
      const g = gidOf(req);
      const useLlm = req.body?.useLlm !== false;
      res.status(202).json({ job: summary.start(g.id, { useLlm }) });
    }),
  );

  r.get(
    '/api/admin/groups/:gid/summary',
    wrap((req, res) => {
      const g = gidOf(req);
      res.json({ job: summary.status(g.id) });
    }),
  );

  const driveChanged = (gid) => hub.broadcast(gid, { t: 'drive' });

  function driveItemOf(req) {
    const item = store.getDriveItem(intParam(req.params.id, '項目編號'));
    if (!item) throw new HttpError(404, '找不到這個項目');
    return item;
  }

  r.post(
    '/api/admin/groups/:gid/drive/folders',
    wrap((req, res) => {
      const g = gidOf(req);
      const input = parse(z.object({ name: DriveName, parentId: ParentId }), req.body);
      const id = store.addDriveItem({
        gid: g.id,
        parentId: driveParent(store, g.id, input.parentId),
        kind: 'folder',
        name: input.name,
        mid: store.teacherOf(g.id).id,
      });
      driveChanged(g.id);
      res.status(201).json({ id });
    }),
  );

  r.patch(
    '/api/admin/drive/:id',
    wrap((req, res) => {
      const item = driveItemOf(req);
      const input = parse(z.object({ name: DriveName.optional(), parentId: z.number().int().positive().nullable().optional() }), req.body);
      if (input.parentId !== undefined && input.parentId !== item.parentId) {
        const target = driveParent(store, item.gid, input.parentId);
        if (target != null && store.driveSubtree(item.id).includes(target)) {
          throw new HttpError(400, '不能把資料夾移到它自己裡面');
        }
        store.moveDriveItem(item.id, target);
      }
      if (input.name) store.renameDriveItem(item.id, input.name);
      driveChanged(item.gid);
      res.json({ ok: true });
    }),
  );

  // Removes the entry (and a folder's contents) from the course folder only. Our own uploaded
  // copy is deleted once nothing references it; a linked original on this PC is never touched.
  r.delete(
    '/api/admin/drive/:id',
    wrap((req, res) => {
      const item = driveItemOf(req);
      const orphans = store.deleteDriveItem(item.id);
      for (const f of orphans) hub.forgetFile(f.id);
      files.deleteFiles(orphans);
      driveChanged(item.gid);
      res.json({ ok: true });
    }),
  );

  // "存到課程資料夾" on a chat file: a second pointer to the same stored file, no copy.
  r.post(
    '/api/admin/groups/:gid/drive/from-message',
    wrap((req, res) => {
      const g = gidOf(req);
      const input = parse(z.object({ messageId: z.number().int().positive(), parentId: ParentId }), req.body);
      const raw = store.rawMessage(input.messageId);
      const row = raw?.file_id ? store.getFileRow(raw.file_id) : null;
      if (!raw || raw.group_id !== g.id || raw.deleted || row?.status !== 'ready') {
        throw new HttpError(404, '找不到這則訊息的檔案');
      }
      const parent = driveParent(store, g.id, input.parentId);
      if (store.driveHasFile(g.id, parent, row.id)) throw new HttpError(409, '這個檔案已經在這個資料夾裡');
      const id = store.addDriveItem({ gid: g.id, parentId: parent, kind: 'file', name: row.name, fileId: row.id, mid: store.teacherOf(g.id).id });
      driveChanged(g.id);
      res.status(201).json({ id });
    }),
  );

  async function linkInto(g, parentId, paths) {
    const result = await files.linkPaths({
      gid: g.id,
      mid: store.teacherOf(g.id).id,
      parentId: driveParent(store, g.id, parentId),
      paths,
    });
    if (result.added || result.skipped.length < paths.length) driveChanged(g.id);
    return result;
  }

  // "從電腦加入": native picker on this PC, then link by path (nothing is copied).
  r.post(
    '/api/admin/groups/:gid/drive/pick',
    wrap(async (req, res) => {
      const g = gidOf(req);
      const input = parse(z.object({ mode: z.enum(['files', 'folder']), parentId: ParentId }), req.body);
      driveParent(store, g.id, input.parentId);
      const paths = await pickPaths(config, input.mode);
      if (!paths.length) return res.json({ cancelled: true, added: 0, skipped: [] });
      res.json(await linkInto(g, input.parentId, paths));
    }),
  );

  // Fallback when the picker can't be used: paths pasted from Explorer ("複製路徑" adds quotes).
  const PathField = z
    .string()
    .max(1000, '路徑太長')
    .transform((s) => s.trim().replace(/^"(.*)"$/, '$1'))
    .refine((s) => path.isAbsolute(s), '請輸入完整路徑，例如 D:\\課程\\講義.pdf');

  r.post(
    '/api/admin/groups/:gid/drive/link',
    wrap(async (req, res) => {
      const g = gidOf(req);
      const input = parse(
        z.object({ paths: z.array(PathField).min(1, '請輸入路徑').max(50, '一次最多 50 個路徑'), parentId: ParentId }),
        req.body,
      );
      res.json(await linkInto(g, input.parentId, input.paths));
    }),
  );

  const SUMMARY_FOLDER = '課程整理';

  // Put the exported handout into the course folder (default) or post it in the chat.
  // Either way it is a link to exports/…/課程整理.html, re-hashed if the export is redone.
  r.post(
    '/api/admin/groups/:gid/summary/share',
    wrap(async (req, res) => {
      const g = gidOf(req);
      const { target } = parse(z.object({ target: z.enum(['drive', 'chat']).optional().default('drive') }), req.body);
      const job = summary.status(g.id);
      if (job?.state !== 'done' || !fs.existsSync(job.file)) throw new HttpError(409, '請先完成課程整理');
      const teacher = store.teacherOf(g.id);
      const f = await files.linkFile({ gid: g.id, mid: teacher.id, src: job.file, name: `${g.name}_課程整理.html` });
      if (target === 'drive') {
        const folder =
          store.findDriveFolder(g.id, null, SUMMARY_FOLDER) ??
          store.addDriveItem({ gid: g.id, parentId: null, kind: 'folder', name: SUMMARY_FOLDER, mid: teacher.id });
        if (!store.driveHasFile(g.id, folder, f.id)) {
          store.addDriveItem({ gid: g.id, parentId: folder, kind: 'file', name: f.name, fileId: f.id, mid: teacher.id });
        }
        driveChanged(g.id);
        return res.status(201).json({ folderId: folder });
      }
      const m = store.insertMessage({ gid: g.id, mid: teacher.id, kind: 'file', fileId: f.id });
      store.setRead(teacher.id, m.id);
      hub.broadcast(g.id, { t: 'msg', m });
      hub.broadcastLobby({ t: 'lobby', gid: g.id, at: m.at, last: snippetOf(m) });
      hub.scheduleReads(g.id);
      res.status(201).json({ message: m });
    }),
  );

  r.post(
    '/api/admin/groups/:gid/reveal',
    wrap((req, res) => {
      const g = gidOf(req);
      const dir = g.exportDir && fs.existsSync(g.exportDir) ? g.exportDir : config.exportsDir;
      fs.mkdirSync(dir, { recursive: true });
      revealFolder(config, dir);
      res.json({ ok: true, dir });
    }),
  );

  return r;
}
