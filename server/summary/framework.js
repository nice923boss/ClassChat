// The fixed framework the LLM fills in. Section order, rules and the JSON schema are defined
// here so every course export has the same shape; the LLM only writes the prose and picks
// message ids. Anything verbatim (prompts, files, links, transcript) is rendered by code.
import { z } from 'zod';

export const FRAMEWORK_VERSION = '1.0';

/** Sections of the exported HTML, in order. source: llm = written by the model, code = deterministic. */
export const SECTIONS = [
  { key: 'overview', title: '本堂重點', source: 'llm', rule: '3 到 5 句總結本堂課做了什麼、學到什麼；再列 3 到 7 點可帶走的重點。' },
  { key: 'prompts', title: '課程提示詞與學員反饋', source: 'mixed', rule: '講師發布的提示詞原文照錄；模型只補標題、用途與「反饋重點」。' },
  { key: 'topics', title: '主題整理', source: 'llm', rule: '把討論依主題分 2 到 8 類，每類寫摘要並標出相關訊息編號。' },
  { key: 'qa', title: '問答集', source: 'llm', rule: '學員提問與講師／同學的回答，改寫成一問一答；沒有回答的問題標示「待補充」。' },
  { key: 'highlights', title: '精選分享', source: 'llm', rule: '挑出值得留存的作品或發言（最多 8 則），說明入選原因。' },
  { key: 'works', title: '作品牆與檔案', source: 'code', rule: '所有圖片、影片、檔案依上傳者分組，附原檔連結。' },
  { key: 'links', title: '連結與資源', source: 'code', rule: '訊息中出現的網址彙整。' },
  { key: 'todos', title: '後續待辦', source: 'llm', rule: '講師交代的作業、下次課前準備、未解決的問題。' },
  { key: 'transcript', title: '附錄：完整對話紀錄', source: 'code', rule: '依時間排序的原始紀錄。' },
];

export const LLM_JSON_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', description: '本堂課一句話標題，20 字內' },
    overview: { type: 'string', description: '3 到 5 句總結' },
    key_points: { type: 'array', items: { type: 'string' }, description: '3 到 7 點重點' },
    prompts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: '提示詞訊息編號' },
          title: { type: 'string', description: '10 字內短標題' },
          purpose: { type: 'string', description: '這個提示詞的用途，一句話' },
          feedback: { type: 'string', description: '學員回覆這則提示詞的反饋重點；沒有回覆就寫空字串' },
        },
        required: ['id', 'title', 'purpose', 'feedback'],
      },
    },
    topics: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          summary: { type: 'string' },
          ids: { type: 'array', items: { type: 'integer' } },
        },
        required: ['title', 'summary', 'ids'],
      },
    },
    qa: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          answer: { type: 'string' },
          ids: { type: 'array', items: { type: 'integer' } },
        },
        required: ['question', 'answer', 'ids'],
      },
    },
    highlights: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'integer' }, reason: { type: 'string' } },
        required: ['id', 'reason'],
      },
    },
    todos: { type: 'array', items: { type: 'string' } },
  },
  required: ['title', 'overview', 'key_points', 'prompts', 'topics', 'qa', 'highlights', 'todos'],
};

const str = (max) => z.string().catch('').transform((s) => s.trim().slice(0, max));
const ids = z.array(z.number().int()).catch([]);

/** Lenient parse: bad fields become empty instead of failing the whole export. */
export const LlmResult = z.object({
  title: str(60),
  overview: str(2000),
  key_points: z.array(str(300)).catch([]),
  prompts: z.array(z.object({ id: z.number().int(), title: str(40), purpose: str(300), feedback: str(1200) })).catch([]),
  topics: z.array(z.object({ title: str(60), summary: str(1500), ids })).catch([]),
  qa: z.array(z.object({ question: str(500), answer: str(1500), ids })).catch([]),
  highlights: z.array(z.object({ id: z.number().int(), reason: str(300) })).catch([]),
  todos: z.array(str(300)).catch([]),
});

export const EMPTY_RESULT = Object.freeze({
  title: '',
  overview: '',
  key_points: [],
  prompts: [],
  topics: [],
  qa: [],
  highlights: [],
  todos: [],
});

export function systemPrompt() {
  const rules = SECTIONS.filter((s) => s.source !== 'code')
    .map((s, i) => `${i + 1}. ${s.title}：${s.rule}`)
    .join('\n');
  return [
    '你是課程整理助理，負責把一堂課的群組對話整理成課後講義。',
    '輸出必須是符合指定 JSON 結構的物件，不要輸出其他文字。',
    '全部使用繁體中文（台灣用語）。',
    '',
    '整理框架：',
    rules,
    '',
    '規則：',
    '- 只根據對話內容整理，不要編造對話裡沒有的事實、數字、網址或人名。',
    '- 訊息編號（#數字）必須是對話裡真的存在的編號。',
    '- prompts 只能列出標記為 [提示詞] 的訊息，id 用該訊息編號。',
    '- 提到學員時用對話中的名字；不要評分或比較學員優劣，反饋用正向、具體的描述。',
    '- [圖片]、[影片]、[檔案] 你看不到內容，只能依檔名與前後文字描述，不要猜測畫面細節。',
    '- 系統訊息（加入群組等）不必整理。',
    '- 沒有內容的區塊回傳空陣列或空字串。',
  ].join('\n');
}

function clock(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** One line per message, the only view of the course the LLM gets. */
export function transcriptLine(m) {
  const who = `${m.role === 'teacher' ? '講師' : '學員'} ${m.name}`;
  const reply = m.replyTo ? `（回覆 #${m.replyTo}）` : '';
  let content;
  if (m.kind === 'prompt') content = `[提示詞] ${m.body}`;
  else if (m.kind === 'image') content = `[圖片 ${m.file?.name ?? ''}]`;
  else if (m.kind === 'video') content = `[影片 ${m.file?.name ?? ''}]`;
  else if (m.kind === 'audio') content = `[語音 ${m.file?.name ?? ''}]`;
  else if (m.kind === 'file') content = `[檔案 ${m.file?.name ?? ''}]`;
  else content = m.body;
  return `#${m.id} ${clock(m.at)} ${who}${reply}：${String(content).replace(/\s*\n\s*/g, ' ⏎ ')}`;
}

export function usableMessages(messages) {
  return messages.filter((m) => !m.deleted && m.kind !== 'system');
}

/** Split transcript lines into segments that fit the model context comfortably. */
export function segment(lines, maxChars = 16000) {
  const out = [];
  let cur = [];
  let size = 0;
  for (const line of lines) {
    const l = line.length > maxChars ? `${line.slice(0, maxChars - 20)}…（截斷）` : line;
    if (size + l.length > maxChars && cur.length) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(l);
    size += l.length + 1;
  }
  if (cur.length) out.push(cur);
  return out;
}

/** Keep only ids that exist; prompt entries must point at real prompt messages. */
export function sanitizeResult(result, messages) {
  const byId = new Map(messages.map((m) => [m.id, m]));
  const keep = (list) => [...new Set(list)].filter((id) => byId.has(id));
  const seenPrompt = new Set();
  return {
    ...result,
    prompts: result.prompts.filter((p) => {
      if (byId.get(p.id)?.kind !== 'prompt' || seenPrompt.has(p.id)) return false;
      seenPrompt.add(p.id);
      return true;
    }),
    topics: result.topics.map((t) => ({ ...t, ids: keep(t.ids) })).filter((t) => t.title || t.summary),
    qa: result.qa.map((q) => ({ ...q, ids: keep(q.ids) })).filter((q) => q.question),
    highlights: result.highlights.filter((h) => byId.has(h.id)).slice(0, 8),
  };
}

/** Merge per-segment results (long courses). Overview/title come from a separate merge call. */
export function mergeResults(parts) {
  return {
    title: parts.find((p) => p.title)?.title ?? '',
    overview: parts.map((p) => p.overview).filter(Boolean).join('\n\n'),
    key_points: parts.flatMap((p) => p.key_points).slice(0, 10),
    prompts: parts.flatMap((p) => p.prompts),
    topics: parts.flatMap((p) => p.topics),
    qa: parts.flatMap((p) => p.qa),
    highlights: parts.flatMap((p) => p.highlights),
    todos: [...new Set(parts.flatMap((p) => p.todos))],
  };
}
