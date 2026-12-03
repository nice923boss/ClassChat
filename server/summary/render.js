// Renders the course handout. Layout and section order are fixed by framework.js; the LLM
// result only fills prose fields. Everything is escaped; only http(s) URLs become links.
// The page is a single self-contained file: thumbnails are embedded as data URIs and
// original files are linked relatively (素材/...), or via the app when opened through /v/.
import { SECTIONS, FRAMEWORK_VERSION, usableMessages } from './framework.js';

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

const URL_RE = /https?:\/\/[^\s<>"'，。、；！？）」』】]+/g;
const trimUrl = (u) => u.replace(/[.,;:!?)\]}]+$/, '');

export function extractUrls(text) {
  return [...String(text ?? '').matchAll(URL_RE)].map((m) => trimUrl(m[0]));
}

function linkify(text) {
  const s = String(text ?? '');
  let out = '';
  let last = 0;
  for (const m of s.matchAll(URL_RE)) {
    const url = trimUrl(m[0]);
    out += esc(s.slice(last, m.index));
    out += `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`;
    last = m.index + url.length;
  }
  return out + esc(s.slice(last));
}

const para = (text) => linkify(text).replace(/\n/g, '<br>');
const pad = (n) => String(n).padStart(2, '0');
const WEEK = '日一二三四五六';

export function fmtDay(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}（${WEEK[d.getDay()]}）`;
}

const clock = (ts) => {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

const fmtDur = (s) => (s ? `${Math.floor(s / 60)}:${pad(Math.round(s % 60))}` : '');

function snippet(m, max = 40) {
  const t = { image: '[圖片]', video: '[影片]', audio: '[語音]', file: `[檔案] ${m.file?.name ?? ''}` }[m.kind];
  const s = t ?? String(m.body ?? '').replace(/\s+/g, ' ');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** Link to an original file: relative 素材/ path, swapped to the app URL when viewed via /v/. */
function assetLink(a, label, cls = '') {
  return `<a class="${cls}" href="${esc(a.local)}" data-online="${esc(a.online)}" target="_blank" rel="noopener">${label}</a>`;
}

function mediaHtml(m, assets) {
  const a = m.file && assets.get(m.file.id);
  if (!a) return `<span class="muted">（檔案已不存在）</span>`;
  if (m.kind === 'image' || m.kind === 'video') {
    const img = a.thumbData
      ? `<img src="${a.thumbData}" alt="${esc(a.name)}" loading="lazy">`
      : m.kind === 'image'
        ? `<img src="${esc(a.local)}" data-online-src="${esc(a.online)}" alt="${esc(a.name)}" loading="lazy">`
        : `<span class="noimg">🎬</span>`;
    const badge = m.kind === 'video' ? `<span class="play">▶ ${esc(fmtDur(a.duration))}</span>` : '';
    return assetLink(a, `${img}${badge}`, `thumb ${m.kind}`);
  }
  const icon = m.kind === 'audio' ? '🔊' : a.view ? '🌐' : '📄';
  const open = a.view
    ? ` ${`<a class="btn" href="${esc(a.local)}" data-online="${esc(a.view)}" target="_blank" rel="noopener">開啟網頁</a>`}`
    : '';
  return `<span class="filechip">${icon} ${assetLink(a, esc(a.name))} <span class="muted">${esc(fmtSize(a.size))}</span>${open}</span>`;
}

function contentHtml(m, assets) {
  if (m.kind === 'text' || m.kind === 'prompt' || m.kind === 'system') return `<div class="text">${para(m.body)}</div>`;
  return mediaHtml(m, assets);
}

function refChips(ids, byId) {
  if (!ids?.length) return '';
  return `<div class="refs">${ids
    .map((id) => byId.get(id))
    .filter(Boolean)
    .map((m) => `<a class="ref" href="#m${m.id}" title="${esc(snippet(m, 80))}">#${m.id} ${esc(m.name)}</a>`)
    .join('')}</div>`;
}

const tag = (source) =>
  source === 'llm'
    ? '<span class="src ai">AI 整理</span>'
    : source === 'mixed'
      ? '<span class="src mix">原文＋AI 摘要</span>'
      : '<span class="src raw">原始紀錄</span>';

const emptyNote = (text) => `<p class="empty">${esc(text)}</p>`;

// ---- sections -------------------------------------------------------------------------------

function sectionOverview(ctx) {
  const { result, ai } = ctx;
  if (!ai.used) return emptyNote('這次匯出沒有使用 AI 整理，以下各節為原始紀錄。');
  const overview = result.overview
    .split(/\n{2,}/)
    .map((p) => `<p>${para(p)}</p>`)
    .join('');
  const points = result.key_points.length
    ? `<ol class="points">${result.key_points.map((p) => `<li>${para(p)}</li>`).join('')}</ol>`
    : '';
  return overview || points ? overview + points : emptyNote('AI 沒有產生摘要。');
}

function sectionPrompts(ctx) {
  const { usable, byId, result, assets } = ctx;
  const prompts = usable.filter((m) => m.kind === 'prompt');
  if (!prompts.length) return emptyNote('本堂課沒有發布提示詞。');
  const notes = new Map(result.prompts.map((p) => [p.id, p]));
  return prompts
    .map((p, i) => {
      const note = notes.get(p.id);
      const title = note?.title || String(p.body).split('\n')[0].slice(0, 30);
      const replies = usable.filter((m) => m.replyTo === p.id);
      const replyHtml = replies.length
        ? `<h4>學員回覆（${replies.length}）</h4><div class="replies">${replies
            .map(
              (r) =>
                `<div class="reply" id="r${r.id}"><div class="who">${esc(r.name)} <a class="mid" href="#m${r.id}">#${r.id}</a></div>${contentHtml(r, assets)}</div>`,
            )
            .join('')}</div>`
        : '<p class="muted">沒有學員回覆這則提示詞。</p>';
      return `<article class="prompt" id="p${p.id}">
  <header><span class="badge">提示詞 ${i + 1}</span><h3>${esc(title)}</h3><span class="muted">${esc(clock(p.at))}</span></header>
  ${note?.purpose ? `<p class="purpose">${para(note.purpose)}</p>` : ''}
  <div class="promptbox"><pre id="pt${p.id}">${esc(p.body)}</pre><button type="button" class="copy" data-copy="pt${p.id}">複製提示詞</button></div>
  ${note?.feedback ? `<div class="feedback"><h4>反饋重點 <span class="src ai">AI 整理</span></h4><p>${para(note.feedback)}</p></div>` : ''}
  ${replyHtml}
</article>`;
    })
    .join('\n');
}

function sectionTopics({ result, byId }) {
  if (!result.topics.length) return emptyNote('沒有主題整理。');
  return `<div class="cards">${result.topics
    .map((t) => `<div class="card"><h3>${esc(t.title)}</h3><p>${para(t.summary)}</p>${refChips(t.ids, byId)}</div>`)
    .join('')}</div>`;
}

function sectionQa({ result, byId }) {
  if (!result.qa.length) return emptyNote('沒有整理出問答。');
  return result.qa
    .map(
      (q) => `<details class="qa" open><summary>Q：${esc(q.question)}</summary>
  <div class="answer">A：${para(q.answer || '待補充')}</div>${refChips(q.ids, byId)}</details>`,
    )
    .join('\n');
}

function sectionHighlights({ result, byId, assets }) {
  const items = result.highlights.map((h) => ({ h, m: byId.get(h.id) })).filter((x) => x.m && !x.m.deleted);
  if (!items.length) return emptyNote('沒有精選分享。');
  return `<div class="cards">${items
    .map(
      ({ h, m }) => `<div class="card">
  <div class="who">${esc(m.name)} <a class="mid" href="#m${m.id}">#${m.id}</a></div>
  ${contentHtml(m, assets)}
  <p class="why">入選原因：${para(h.reason)}</p></div>`,
    )
    .join('')}</div>`;
}

function sectionWorks({ usable, assets }) {
  const withFile = usable.filter((m) => m.file && assets.has(m.file.id));
  if (!withFile.length) return emptyNote('本堂課沒有分享檔案。');
  const byPerson = new Map();
  for (const m of withFile) {
    const key = `${m.role}:${m.mid}`;
    if (!byPerson.has(key)) byPerson.set(key, { name: m.name, role: m.role, items: [] });
    byPerson.get(key).items.push(m);
  }
  const people = [...byPerson.values()].sort((a, b) => (a.role === b.role ? 0 : a.role === 'teacher' ? -1 : 1));
  return people
    .map((p) => {
      const visual = p.items.filter((m) => m.kind === 'image' || m.kind === 'video');
      const other = p.items.filter((m) => m.kind !== 'image' && m.kind !== 'video');
      return `<div class="person"><h3>${esc(p.name)}${p.role === 'teacher' ? ' <span class="badge">講師</span>' : ''} <span class="muted">${p.items.length} 個檔案</span></h3>
  ${visual.length ? `<div class="grid">${visual.map((m) => mediaHtml(m, assets)).join('')}</div>` : ''}
  ${other.length ? `<ul class="files">${other.map((m) => `<li>${mediaHtml(m, assets)}</li>`).join('')}</ul>` : ''}</div>`;
    })
    .join('\n');
}

function sectionLinks({ usable, group }) {
  const seen = new Map();
  for (const m of usable) {
    if (m.kind !== 'text' && m.kind !== 'prompt') continue;
    for (const url of extractUrls(m.body)) if (!seen.has(url)) seen.set(url, m);
  }
  if (!seen.size) return emptyNote('對話中沒有分享網址。');
  return `<table class="links"><thead><tr><th>網址</th><th>分享者</th><th>時間</th></tr></thead><tbody>${[...seen]
    .map(
      ([url, m]) =>
        `<tr><td><a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a></td><td>${esc(m.name)}</td><td><a href="#m${m.id}">${esc(clock(m.at))}</a></td></tr>`,
    )
    .join('')}</tbody></table>`;
}

function sectionTodos({ result }) {
  if (!result.todos.length) return emptyNote('沒有待辦事項。');
  return `<ul class="todos">${result.todos.map((t) => `<li><label><input type="checkbox"> ${para(t)}</label></li>`).join('')}</ul>`;
}

function sectionTranscript({ messages, byId, assets }) {
  const list = messages.filter((m) => !m.deleted);
  if (!list.length) return emptyNote('沒有對話紀錄。');
  let lastDay = '';
  return `<div class="transcript">${list
    .map((m) => {
      const day = fmtDay(m.at);
      const divider = day !== lastDay ? `<div class="day">${esc(day)}</div>` : '';
      lastDay = day;
      if (m.kind === 'system') return `${divider}<div class="sys" id="m${m.id}">${esc(clock(m.at))} ${esc(m.body)}</div>`;
      const q = m.replyTo && byId.get(m.replyTo);
      const quote = q ? `<a class="quote" href="#m${q.id}">↩ ${esc(q.name)}：${esc(snippet(q))}</a>` : '';
      return `${divider}<div class="msg ${m.role}${m.kind === 'prompt' ? ' isprompt' : ''}" id="m${m.id}">
  <div class="meta"><span class="who">${esc(m.name)}</span>${m.role === 'teacher' ? '<span class="badge">講師</span>' : ''}${m.kind === 'prompt' ? '<span class="badge p">提示詞</span>' : ''}<span class="muted">${esc(clock(m.at))}</span><a class="mid" href="#m${m.id}">#${m.id}</a></div>
  ${quote}${contentHtml(m, assets)}</div>`;
    })
    .join('\n')}</div>`;
}

const RENDERERS = {
  overview: sectionOverview,
  prompts: sectionPrompts,
  topics: sectionTopics,
  qa: sectionQa,
  highlights: sectionHighlights,
  works: sectionWorks,
  links: sectionLinks,
  todos: sectionTodos,
  transcript: sectionTranscript,
};

const CSS = `
:root{--ink:#1f2933;--muted:#6b7785;--line:#e3e8ee;--bg:#f6f8fa;--card:#fff;--accent:#0b8a5c;--accent-bg:#e7f6ef;--warn:#9a5b00;--warn-bg:#fff4e0}
*{box-sizing:border-box}
body{margin:0;font-family:"Noto Sans TC","Microsoft JhengHei","PingFang TC",system-ui,sans-serif;color:var(--ink);background:var(--bg);line-height:1.75;font-size:16px}
a{color:var(--accent)}
.wrap{max-width:980px;margin:0 auto;padding:24px 20px 80px}
header.top{background:linear-gradient(135deg,#0b8a5c,#127a9c);color:#fff;border-radius:16px;padding:28px 28px 22px;margin-bottom:20px}
header.top h1{margin:0 0 6px;font-size:28px;line-height:1.35}
header.top .sub{opacity:.92}
header.top .facts{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}
header.top .facts span{background:rgba(255,255,255,.18);border-radius:999px;padding:2px 12px;font-size:14px}
header.top a{color:#fff;font-weight:600}
.notice{background:var(--warn-bg);color:var(--warn);border-radius:10px;padding:10px 14px;margin:0 0 16px;font-size:14px}
nav.toc{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 18px;margin-bottom:20px}
nav.toc ol{margin:0;padding-left:22px;columns:2;column-gap:28px}
section{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px 22px;margin-bottom:18px}
section>h2{margin:0 0 14px;font-size:21px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.src{font-size:12px;font-weight:500;border-radius:999px;padding:1px 9px;vertical-align:middle}
.src.ai{background:#eef0ff;color:#4651b8}.src.mix{background:#f3ecff;color:#6a3fb5}.src.raw{background:#eef2f5;color:#52606d}
.muted{color:var(--muted);font-size:14px}
.empty{color:var(--muted);font-style:italic;margin:0}
.points li{margin:4px 0}
.badge{display:inline-block;font-size:12px;background:var(--accent-bg);color:var(--accent);border-radius:6px;padding:0 7px;margin-left:6px;font-weight:600;vertical-align:middle}
.badge.p{background:#fff1d6;color:#8a5a00}
.prompt{border:1px solid var(--line);border-radius:12px;padding:16px;margin:0 0 16px}
.prompt header{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.prompt header .badge{margin:0}
.prompt h3{margin:0;font-size:18px;flex:1}
.purpose{margin:8px 0;color:#3e4c59}
.promptbox{position:relative;background:#0f1720;color:#e6edf3;border-radius:10px;padding:14px 14px 44px;margin:10px 0}
.promptbox pre{margin:0;white-space:pre-wrap;word-break:break-word;font-family:Consolas,"Noto Sans Mono CJK TC",monospace;font-size:14.5px;line-height:1.65}
.copy{position:absolute;right:10px;bottom:10px;border:0;border-radius:8px;padding:5px 12px;background:#2ea043;color:#fff;cursor:pointer;font-size:13px}
.feedback{background:var(--accent-bg);border-radius:10px;padding:10px 14px;margin:10px 0}
.feedback h4{margin:0 0 4px}
.feedback p{margin:0}
.replies{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:10px}
.reply,.card{border:1px solid var(--line);border-radius:10px;padding:10px 12px;background:#fff;min-width:0}
.who{font-weight:600;font-size:14px;margin-bottom:4px}
.mid{color:var(--muted);font-weight:400;font-size:12px;text-decoration:none;margin-left:6px}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:12px}
.card h3{margin:0 0 6px;font-size:17px}
.card p{margin:0 0 6px}
.why{color:#3e4c59;font-size:14px}
.refs{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
.ref{font-size:12.5px;background:var(--bg);border:1px solid var(--line);border-radius:999px;padding:0 9px;text-decoration:none;color:#3e4c59}
.qa{border:1px solid var(--line);border-radius:10px;padding:10px 14px;margin-bottom:10px}
.qa summary{font-weight:600;cursor:pointer}
.answer{margin-top:6px}
.thumb{position:relative;display:inline-block;border-radius:10px;overflow:hidden;background:#dfe5ea;line-height:0}
.thumb img{display:block;width:100%;height:100%;object-fit:cover}
.reply .thumb,.card .thumb{width:100%;max-height:220px}
.reply .thumb img,.card .thumb img{max-height:220px}
.thumb .play{position:absolute;left:8px;bottom:8px;background:rgba(0,0,0,.65);color:#fff;font-size:12px;line-height:1.6;border-radius:6px;padding:0 7px}
.noimg{display:flex;align-items:center;justify-content:center;width:100%;height:120px;font-size:36px;line-height:1}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px;margin:8px 0}
.grid .thumb{aspect-ratio:1/1}
.person{border-top:1px dashed var(--line);padding-top:12px;margin-top:12px}
.person:first-child{border-top:0;margin-top:0;padding-top:0}
.person h3{margin:0 0 6px;font-size:17px}
.files{margin:6px 0;padding-left:0;list-style:none}
.files li{margin:4px 0}
.filechip{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;word-break:break-all}
.btn{display:inline-block;font-size:13px;border:1px solid var(--accent);border-radius:999px;padding:0 10px;text-decoration:none}
table.links{width:100%;border-collapse:collapse;font-size:14.5px}
table.links th,table.links td{border-bottom:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}
table.links td:first-child{word-break:break-all}
.todos{list-style:none;padding-left:0}
.todos li{margin:6px 0}
.transcript .day{text-align:center;color:var(--muted);font-size:13px;margin:16px 0 8px}
.transcript .sys{text-align:center;color:var(--muted);font-size:13px;margin:6px 0}
.msg{border-left:3px solid var(--line);padding:4px 0 8px 12px;margin:8px 0}
.msg.teacher{border-left-color:var(--accent)}
.msg.isprompt{background:#fffaf0}
.meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.meta .who{margin:0}
.quote{display:block;font-size:13px;color:var(--muted);text-decoration:none;border-left:2px solid var(--line);padding-left:8px;margin:2px 0 4px}
.text{white-space:normal;word-break:break-word}
.msg .thumb{width:220px;max-width:100%;max-height:240px}
.msg .thumb img{max-height:240px}
footer{color:var(--muted);font-size:13px;text-align:center;margin-top:28px}
:target{outline:3px solid #f5c542;outline-offset:3px;border-radius:8px}
@media (max-width:640px){nav.toc ol{columns:1}.wrap{padding:12px 10px 60px}section{padding:16px 14px}header.top{padding:20px 18px}header.top h1{font-size:23px}}
@media print{body{background:#fff}.copy,.btn{display:none}section,nav.toc{break-inside:auto;border-color:#ccc}header.top{color:#000;background:none;border:1px solid #ccc}header.top a{color:#000}}
`;

// Picks where attachments load from:
//   opened inside ClassChat (/v/...)        → the app's /f/ and /v/ URLs on the same host
//   opened from disk with the 素材 folder   → the relative 素材/ files
//   opened from disk without it (only the HTML was downloaded) → the course's public URL
// Also provides the copy button (clipboard API may be blocked in a sandboxed page).
const SCRIPT = `
(function(){
  function useOnline(base){
    document.querySelectorAll('[data-online]').forEach(function(a){ a.setAttribute('href', base + a.getAttribute('data-online')); });
    document.querySelectorAll('[data-online-src]').forEach(function(i){ i.setAttribute('src', base + i.getAttribute('data-online-src')); });
  }
  var base = document.documentElement.getAttribute('data-online-base') || '';
  if (location.pathname.indexOf('/v/') === 0) useOnline('');
  else if (location.protocol === 'file:' && base) {
    var probe = new Image();
    probe.onerror = function(){ useOnline(base); };
    probe.src = '素材/_check.gif';
  }
  function fallback(text){
    var t=document.createElement('textarea'); t.value=text; t.style.position='fixed'; t.style.opacity='0';
    document.body.appendChild(t); t.select(); var ok=false; try{ ok=document.execCommand('copy'); }catch(e){}
    document.body.removeChild(t); return ok;
  }
  document.addEventListener('click', function(e){
    var b = e.target.closest && e.target.closest('button.copy'); if (!b) return;
    var text = document.getElementById(b.getAttribute('data-copy')).textContent;
    var done = function(ok){ var old=b.textContent; b.textContent = ok ? '已複製' : '請手動選取複製'; setTimeout(function(){ b.textContent = old; }, 1600); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(function(){ done(true); }, function(){ done(fallback(text)); });
    else done(fallback(text));
  });
})();
`;

/**
 * @param {object} p
 * @param {object} p.group           group JSON
 * @param {string} p.teacherName
 * @param {Array}  p.messages        all messages (message JSON), ascending
 * @param {Map}    p.assets          fileId → { name, size, local, online, view, thumbData, duration }
 * @param {object} p.result          sanitized LLM result (EMPTY_RESULT when AI not used)
 * @param {object} p.ai              { used, model, warnings: string[] }
 * @param {number} p.generatedAt
 * @param {string} [p.publicBase]    https://host used when the HTML is opened without 素材/
 */
export function renderSummary({ group, teacherName, messages, assets, result, ai, generatedAt, publicBase = '' }) {
  const usable = usableMessages(messages);
  const byId = new Map(messages.map((m) => [m.id, m]));
  const ctx = { group, messages, usable, byId, assets, result, ai };
  const students = new Set(usable.filter((m) => m.role === 'student').map((m) => m.mid));
  const count = (k) => usable.filter((m) => m.kind === k).length;
  const facts = [
    `講師：${teacherName}`,
    `參與學員 ${students.size} 人`,
    `訊息 ${usable.length} 則`,
    `提示詞 ${count('prompt')}`,
    `圖片 ${count('image')}`,
    `影片 ${count('video')}`,
    `檔案 ${count('file') + count('audio')}`,
  ];
  const title = result.title || group.name;
  const sections = SECTIONS.map(
    (s, i) => `<section id="${s.key}"><h2>${i + 1}. ${esc(s.title)} ${tag(s.key === 'overview' && !ai.used ? 'code' : s.source)}</h2>
${RENDERERS[s.key](ctx)}
</section>`,
  ).join('\n');
  const notice = [
    !ai.used && ai.requested ? 'AI 整理沒有完成，以下為原始紀錄整理。' : '',
    ...ai.warnings,
  ].filter(Boolean);
  return `<!DOCTYPE html>
<html lang="zh-Hant"${publicBase ? ` data-online-base="${esc(publicBase)}"` : ''}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="ClassChat course summary framework ${FRAMEWORK_VERSION}">
<title>${esc(group.name)}｜課程整理 ${esc(fmtDay(group.createdAt))}</title>
<style>${CSS}</style>
</head>
<body>
<div class="wrap">
<header class="top">
  <h1>${esc(title)}</h1>
  <div class="sub">${esc(group.name)}・${esc(fmtDay(group.createdAt))}${group.description ? `・${esc(group.description)}` : ''}</div>
  <div class="facts">${facts.map((f) => `<span>${esc(f)}</span>`).join('')}</div>
</header>
${notice.length ? `<div class="notice">${notice.map(esc).join('<br>')}</div>` : ''}
<nav class="toc"><strong>目錄</strong><ol>${SECTIONS.map((s) => `<li><a href="#${s.key}">${esc(s.title)}</a></li>`).join('')}</ol></nav>
${sections}
<footer>
  ${esc(fmtDay(generatedAt))} ${esc(clock(generatedAt))} 由 ClassChat 產生・整理框架 v${FRAMEWORK_VERSION}${ai.used ? `・AI 模型 ${esc(ai.model)}（AI 摘要可能有誤，請以原始紀錄為準）` : ''}<br>
  原始檔案位於本檔旁的「素材」資料夾；只下載這個網頁時，附件會改從課程網址讀取。
</footer>
</div>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
