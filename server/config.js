// ClassChat runtime configuration. Everything is overridable for tests.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// File names are Chinese on purpose (the instructor reads them in Explorer).
export const PUBLIC_URL_FILE = '公網網址.txt';
export const LLM_LOCAL_FILE = 'llm.local.json';

export function loadConfig(overrides = {}) {
  const root = overrides.root ?? ROOT;
  const dataDir = overrides.dataDir ?? process.env.CLASSCHAT_DATA_DIR ?? path.join(root, 'data');
  return Object.freeze({
    root,
    host: '127.0.0.1',
    adminPort: overrides.adminPort ?? (Number(process.env.CLASSCHAT_ADMIN_PORT) || 28490),
    publicPort: overrides.publicPort ?? (Number(process.env.CLASSCHAT_PUBLIC_PORT) || 28491),
    dataDir,
    filesDir: path.join(dataDir, 'files'),
    thumbsDir: path.join(dataDir, 'thumbs'),
    dbPath: path.join(dataDir, 'classchat.db'),
    exportsDir: overrides.exportsDir ?? path.join(root, 'exports'),
    publicDir: path.join(root, 'public'),
    // Cloudflare (free plan) rejects request bodies over 100 MB, so uploads are chunked.
    chunkSize: 8 * 1024 * 1024,
    // P2P swarm piece size; every piece gets a SHA-256 so peers can be verified.
    pieceSize: 1024 * 1024,
    maxFileSize: overrides.maxFileSize ?? 2 * 1024 * 1024 * 1024,
    maxThumbBytes: 512 * 1024,
    publicUrlFile: path.join(root, PUBLIC_URL_FILE),
    llmLocalFile: path.join(root, LLM_LOCAL_FILE),
    llmTimeoutMs: overrides.llmTimeoutMs ?? 10 * 60 * 1000,
  });
}

/** Public base URL (no trailing slash). Read lazily so tunnel-setup can write it while running. */
export function getPublicUrl(config) {
  try {
    const raw = fs.readFileSync(config.publicUrlFile, 'utf8').replace(/^﻿/, '').trim();
    if (/^https?:\/\/\S+$/.test(raw)) return raw.replace(/\/+$/, '');
  } catch {
    // no tunnel configured yet: fall through to the local address
  }
  return `http://localhost:${config.publicPort}`;
}

/** LLM defaults live in a git-ignored local file so the API key never lands in source control. */
export function readLlmDefaults(config) {
  const base = { baseUrl: 'http://127.0.0.1:8080/v1', apiKey: '', model: 'qwen3.6-35b-a3b' };
  try {
    const raw = JSON.parse(fs.readFileSync(config.llmLocalFile, 'utf8').replace(/^﻿/, ''));
    return {
      baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : base.baseUrl,
      apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : base.apiKey,
      model: typeof raw.model === 'string' ? raw.model : base.model,
    };
  } catch {
    return base;
  }
}
