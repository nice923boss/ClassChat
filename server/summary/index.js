// End-of-course export: copy files → (optional) LLM pass over the transcript → render the
// fixed-framework HTML into exports/<date>_<name>_<code>/課程整理.html.
// Jobs run in-process; the admin UI polls status(gid).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from '../auth.js';
import { log } from '../log.js';
import { safeName } from '../files.js';
import { getPublicUrl } from '../config.js';
import { chatJson, testConnection } from './llm.js';
import {
  LLM_JSON_SCHEMA,
  LlmResult,
  EMPTY_RESULT,
  systemPrompt,
  transcriptLine,
  usableMessages,
  segment,
  sanitizeResult,
  mergeResults,
} from './framework.js';
import { renderSummary, fmtDay } from './render.js';

export const HTML_NAME = '課程整理.html';
export const ASSET_DIR = '素材';
const CHECK_GIF = '_check.gif';
const PIXEL_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

/** https://host of the tunnel URL, or '' while no public URL is configured. */
function publicBase(config) {
  try {
    const u = new URL(getPublicUrl(config) || '');
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : '';
  } catch {
    return '';
  }
}

const pad = (n) => String(n).padStart(2, '0');
const dateStamp = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

export function exportDirFor(config, group) {
  const name = safeName(group.name).replace(/\s+/g, ' ').slice(0, 60);
  return path.join(config.exportsDir, `${dateStamp(group.createdAt)}_${name}_${group.code}`);
}

const MERGE_SCHEMA = {
  type: 'object',
  properties: {
    title: LLM_JSON_SCHEMA.properties.title,
    overview: LLM_JSON_SCHEMA.properties.overview,
    key_points: LLM_JSON_SCHEMA.properties.key_points,
  },
  required: ['title', 'overview', 'key_points'],
};

function courseHeader(group, teacherName) {
  return [
    `課程名稱：${group.name}`,
    group.description ? `課程說明：${group.description}` : '',
    `講師：${teacherName}`,
    `日期：${fmtDay(group.createdAt)}`,
  ]
    .filter(Boolean)
    .join('\n');
}

export function createSummaryService({ config, store, files }) {
  const jobs = new Map(); // gid → job (replaced, never mutated)

  const set = (gid, patch) => {
    const next = { ...jobs.get(gid), ...patch };
    jobs.set(gid, next);
    return next;
  };

  /** Copy every file still referenced by a visible message into 素材/ with readable names. */
  async function copyAssets(dir, messages, onProgress) {
    const assetDir = path.join(dir, ASSET_DIR);
    await fsp.mkdir(assetDir, { recursive: true });
    const assets = new Map();
    const used = new Set();
    const withFiles = messages.filter((m) => !m.deleted && m.file);
    let n = 0;
    for (const m of withFiles) {
      n += 1;
      const row = store.getFileRow(m.file.id);
      if (!row || row.status !== 'ready' || assets.has(row.id)) continue;
      const base = `${pad(n)}_${safeName(m.name)}_${row.name}`;
      let fname = base;
      for (let i = 2; used.has(fname.toLowerCase()); i += 1) fname = `${i}_${base}`;
      used.add(fname.toLowerCase());
      // A linked file is read from the teacher's original location (pathOf), not data/files.
      const src = files.pathOf(row);
      if (!fs.existsSync(src)) continue;
      await fsp.copyFile(src, path.join(assetDir, fname));
      let thumbData = null;
      if (row.has_thumb && fs.existsSync(files.thumbPath(row.id))) {
        thumbData = `data:image/jpeg;base64,${(await fsp.readFile(files.thumbPath(row.id))).toString('base64')}`;
      }
      assets.set(row.id, {
        name: row.name,
        size: row.size,
        duration: row.duration,
        local: `${ASSET_DIR}/${encodeURIComponent(fname)}`,
        online: `/f/${row.id}.${row.ext}`,
        view: m.file.view,
        thumbData,
      });
      onProgress(n, withFiles.length);
    }
    return assets;
  }

  async function runLlm(gid, group, teacherName, messages) {
    const s = store.getSettings();
    const llm = { baseUrl: s.llm_base_url, apiKey: s.llm_api_key, model: s.llm_model, timeoutMs: config.llmTimeoutMs };
    if (!llm.baseUrl || !llm.model) throw new Error('尚未設定 LLM 的 Base URL 或模型');
    const usable = usableMessages(messages);
    if (!usable.length) return { result: EMPTY_RESULT, model: llm.model };
    const parts = segment(usable.map(transcriptLine), 12000);
    const header = courseHeader(group, teacherName);
    const results = [];
    for (let i = 0; i < parts.length; i += 1) {
      set(gid, { step: `AI 整理中（第 ${i + 1}/${parts.length} 段）`, chars: 0 });
      const raw = await chatJson({
        ...llm,
        schema: LLM_JSON_SCHEMA,
        maxTokens: 6000,
        messages: [
          { role: 'system', content: systemPrompt() },
          {
            role: 'user',
            content: `${header}\n${parts.length > 1 ? `（對話第 ${i + 1}/${parts.length} 段）\n` : ''}\n以下是群組對話紀錄，每行格式為「#編號 時間 身分 名字：內容」，⏎ 代表換行：\n\n${parts[i].join('\n')}`,
          },
        ],
        onChars: (chars) => set(gid, { chars }),
      });
      results.push(LlmResult.parse(raw));
    }
    let merged = results.length === 1 ? results[0] : mergeResults(results);
    if (results.length > 1) {
      set(gid, { step: 'AI 合併各段重點', chars: 0 });
      const raw = await chatJson({
        ...llm,
        schema: MERGE_SCHEMA,
        maxTokens: 2000,
        messages: [
          { role: 'system', content: systemPrompt() },
          {
            role: 'user',
            content: `${header}\n\n下面是同一堂課分段整理的摘要與重點，請合併成整堂課的 title、overview（3 到 5 句）與 key_points（3 到 7 點）：\n\n${results
              .map((r, i) => `第 ${i + 1} 段摘要：${r.overview}\n重點：${r.key_points.join('；')}`)
              .join('\n\n')}`,
          },
        ],
        onChars: (chars) => set(gid, { chars }),
      });
      const top = LlmResult.pick({ title: true, overview: true, key_points: true }).parse(raw);
      merged = { ...merged, ...top };
    }
    return { result: sanitizeResult(merged, messages), model: llm.model };
  }

  async function run(gid, useLlm) {
    const group = store.getGroup(gid);
    const teacherName = store.getSettings().teacher_name || '講師';
    const messages = store.allMessages(gid);
    const dir = group.exportDir && fs.existsSync(group.exportDir) ? group.exportDir : exportDirFor(config, group);
    await fsp.mkdir(dir, { recursive: true });

    set(gid, { step: '複製檔案', dir });
    const assets = await copyAssets(dir, messages, (i, n) => set(gid, { step: `複製檔案 ${i}/${n}` }));

    let result = EMPTY_RESULT;
    const ai = { used: false, requested: useLlm, model: '', warnings: [] };
    if (useLlm) {
      try {
        const out = await runLlm(gid, group, teacherName, messages);
        result = out.result;
        ai.used = true;
        ai.model = out.model;
      } catch (err) {
        log.warn('summary: LLM failed', gid, err.message);
        ai.warnings.push(`AI 整理失敗：${err.message}`);
      }
    }

    set(gid, { step: '產生 HTML' });
    // Lets a downloaded copy without its 素材 folder fall back to the online files.
    await fsp.writeFile(path.join(dir, ASSET_DIR, CHECK_GIF), PIXEL_GIF);
    const html = renderSummary({
      group,
      teacherName,
      messages,
      assets,
      result,
      ai,
      generatedAt: Date.now(),
      publicBase: publicBase(config),
    });
    const file = path.join(dir, HTML_NAME);
    await fsp.writeFile(file, html, 'utf8');
    await fsp.writeFile(
      path.join(dir, '整理資料.json'),
      JSON.stringify({ group: { name: group.name, code: group.code }, ai, result }, null, 2),
      'utf8',
    );
    store.updateGroup(gid, { exportDir: dir });
    return { file, dir, ai, assets: assets.size };
  }

  function start(gid, { useLlm = true } = {}) {
    if (jobs.get(gid)?.state === 'running') throw new HttpError(409, '整理正在進行中');
    jobs.set(gid, {
      gid,
      state: 'running',
      step: '準備資料',
      chars: 0,
      useLlm,
      startedAt: Date.now(),
      finishedAt: null,
      dir: null,
      file: null,
      aiUsed: false,
      warnings: [],
      error: null,
    });
    run(gid, useLlm)
      .then(({ file, dir, ai, assets }) => {
        set(gid, { state: 'done', step: '完成', file, dir, aiUsed: ai.used, model: ai.model, warnings: ai.warnings, assets, finishedAt: Date.now() });
        log.info(`summary done: ${file}`);
      })
      .catch((err) => {
        log.error('summary failed', gid, err);
        set(gid, { state: 'error', step: '失敗', error: err.message, finishedAt: Date.now() });
      });
    return jobs.get(gid);
  }

  /** In-memory job, or the last export on disk (survives restarts). */
  function status(gid) {
    const job = jobs.get(gid);
    if (job) return job;
    const g = store.getGroup(gid);
    const file = g?.exportDir ? path.join(g.exportDir, HTML_NAME) : null;
    if (!file || !fs.existsSync(file)) return null;
    return { gid, state: 'done', step: '完成（先前的整理）', dir: g.exportDir, file, finishedAt: fs.statSync(file).mtimeMs, warnings: [] };
  }

  return { start, status, testLlm: testConnection };
}
