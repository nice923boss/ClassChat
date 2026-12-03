// OpenAI-compatible chat client (llama.cpp server). Spike-verified on the default endpoint:
// chat_template_kwargs.enable_thinking=false + response_format json_schema returns valid JSON.
import { log } from '../log.js';

function endpoint(baseUrl) {
  return `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`;
}

function headers(apiKey) {
  const h = { 'Content-Type': 'application/json' };
  if (apiKey) h.Authorization = `Bearer ${apiKey}`;
  return h;
}

function describeFetchError(err, baseUrl) {
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return 'LLM 回應逾時';
  const code = err.cause?.code;
  if (code === 'ECONNREFUSED') return `無法連線到 ${baseUrl}（連線被拒）`;
  if (code === 'ENOTFOUND') return `找不到主機 ${baseUrl}`;
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return `連線 ${baseUrl} 逾時（Tailscale 是否已連線？）`;
  return `${err.message}${code ? ` (${code})` : ''}`;
}

export function extractJson(text) {
  const t = String(text ?? '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(t);
  const body = fenced ? fenced[1] : t;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('LLM 沒有回傳 JSON');
  return JSON.parse(body.slice(start, end + 1));
}

async function readStream(res, onChars) {
  const decoder = new TextDecoder();
  let buf = '';
  let content = '';
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return content;
      try {
        const delta = JSON.parse(data).choices?.[0]?.delta?.content;
        if (delta) {
          content += delta;
          onChars?.(content.length);
        }
      } catch {
        // keep-alive or partial line from the server; ignore
      }
    }
  }
  return content;
}

/**
 * Ask for JSON that follows `schema`. Streams so the UI can show progress.
 * Falls back to plain prompting if the server rejects response_format.
 */
export async function chatJson({ baseUrl, apiKey, model, messages, schema, maxTokens = 4096, timeoutMs, onChars }) {
  const base = {
    model,
    messages,
    temperature: 0.3,
    max_tokens: maxTokens,
    stream: true,
    chat_template_kwargs: { enable_thinking: false },
  };
  const attempts = [{ ...base, response_format: { type: 'json_schema', json_schema: { name: 'course_summary', schema } } }, base];
  let lastErr;
  for (const body of attempts) {
    let res;
    try {
      res = await fetch(endpoint(baseUrl), {
        method: 'POST',
        headers: headers(apiKey),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new Error(describeFetchError(err, baseUrl));
    }
    if (res.status === 401 || res.status === 403) throw new Error('API Key 無效或沒有權限');
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 300);
      lastErr = new Error(`LLM 回應 ${res.status}：${text}`);
      if (res.status === 400 && body.response_format) {
        log.warn('LLM rejected json_schema, retrying without it', text);
        continue;
      }
      throw lastErr;
    }
    const content = await readStream(res, onChars);
    return extractJson(content);
  }
  throw lastErr;
}

export async function testConnection({ baseUrl, apiKey, model }) {
  const t0 = Date.now();
  try {
    const res = await fetch(endpoint(baseUrl), {
      method: 'POST',
      headers: headers(apiKey),
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: '只回覆兩個字：正常' }],
        max_tokens: 16,
        temperature: 0,
        chat_template_kwargs: { enable_thinking: false },
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 200);
      return { ok: false, error: res.status === 401 ? 'API Key 無效' : `HTTP ${res.status} ${text}` };
    }
    const j = await res.json();
    return {
      ok: true,
      ms: Date.now() - t0,
      model: j.model ?? model,
      reply: String(j.choices?.[0]?.message?.content ?? '').trim().slice(0, 50),
    };
  } catch (err) {
    return { ok: false, error: describeFetchError(err, baseUrl) };
  }
}
