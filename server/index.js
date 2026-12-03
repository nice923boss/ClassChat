// Two listeners on 127.0.0.1:
//   ADMIN  (28490) — the teacher's browser on this PC. No login: being local IS the credential,
//                    so tunnel traffic is refused here (adminGuard) and cloudflared never points here.
//   PUBLIC (28491) — students, reached through Cloudflare Tunnel. Token auth.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { loadConfig, getPublicUrl, readLlmDefaults } from './config.js';
import { openStore } from './db.js';
import { adminGuard, requireJsonBody, adminIdentity, tokenIdentity, HttpError } from './auth.js';
import { createFileService } from './files.js';
import { createZipService } from './zip.js';
import { createSyncService } from './sync.js';
import { createHub } from './hub.js';
import { chatRoutes, publicRoutes, adminRoutes, wrap } from './routes.js';
import { createSummaryService } from './summary/index.js';
import { ADMIN_MANIFEST_PATH, MANIFEST_TYPE, adminManifest, groupManifestPath, withManifest } from './pwa.js';
import { log } from './log.js';

const PAGE_CSP = [
  "default-src 'self'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  "connect-src 'self' ws: wss:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

function pageHeaders(req, res, next) {
  res.set({
    'Content-Security-Policy': PAGE_CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
  });
  next();
}

// Chunk uploads are raw bytes; every other write must be JSON (blocks form-post CSRF).
// Mounted under '/api', so req.path has no '/api' prefix here.
function jsonUnlessChunk(req, res, next) {
  if (req.method === 'PUT' && req.path.startsWith('/uploads/')) return next();
  return requireJsonBody(req, res, next);
}

function errorHandler(err, req, res, _next) {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: '資料太大' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON 格式不正確' });
  log.error(`${req.method} ${req.originalUrl}`, err);
  res.status(500).json({ error: '伺服器發生錯誤，請稍後再試' });
}

function buildApp({ mode, config, store, files, zips, hub, summary, sync }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  const isAdmin = mode === 'admin';
  if (isAdmin) app.use(adminGuard(config));

  // File routes first: they must not get the page CSP (they carry their own sandbox CSP).
  app.get('/f/:name', wrap(files.serveFile));
  app.get('/v/:name', wrap(files.serveView));
  app.get('/p/:fid/:iid/*', wrap(files.serveSite));
  app.get('/t/:name', files.serveThumb);
  app.get('/z/:ticket', wrap(zips.serve));

  app.use('/api', express.json({ limit: '1mb' }), jsonUnlessChunk);
  app.get('/api/mode', (req, res) => res.json({ mode, publicUrl: isAdmin ? getPublicUrl(config) : undefined }));
  if (isAdmin) {
    app.use(adminRoutes({ config, store, files, hub, summary }));
    app.use(chatRoutes({ store, files, zips, hub, sync, config, identity: adminIdentity(store) }));
  } else {
    const identity = tokenIdentity(store);
    app.use(publicRoutes({ store, hub, identity }));
    app.use(chatRoutes({ store, files, zips, hub, sync, config, identity }));
  }
  app.use('/api', (req, res) => res.status(404).json({ error: '找不到這個 API' }));
  if (isAdmin) {
    app.get(ADMIN_MANIFEST_PATH, (req, res) =>
      res.type(MANIFEST_TYPE).set('Cache-Control', 'no-cache').send(JSON.stringify(adminManifest())));
  }

  app.use(pageHeaders);
  app.use(express.static(config.publicDir, { index: false, maxAge: 0 }));
  const index = path.join(config.publicDir, 'index.html');
  // Teacher pages install as the teacher console; "/<CODE>" installs as that course's app.
  const manifestFor = (req) => {
    if (isAdmin) return ADMIN_MANIFEST_PATH;
    return req.params.code ? groupManifestPath(req.params.code.toUpperCase()) : null;
  };
  // SPA entry: "/" and the short invite link "/<CODE>".
  app.get(['/', '/:code([2-9A-Za-z]{4})', '/g/:gid(\\d+)'], wrap(async (req, res) => {
    const html = await fs.promises.readFile(index, 'utf8');
    res.type('html').set('Cache-Control', 'no-cache').send(withManifest(html, manifestFor(req)));
  }));
  app.use((req, res) => res.status(404).type('text/plain; charset=utf-8').send('找不到頁面'));
  app.use(errorHandler);
  return app;
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

export async function startServer(overrides = {}) {
  const config = loadConfig(overrides);
  for (const d of [config.dataDir, config.filesDir, config.thumbsDir, config.exportsDir]) fs.mkdirSync(d, { recursive: true });
  const llm = readLlmDefaults(config);
  const store = openStore(config.dbPath, {
    teacher_name: '講師',
    llm_base_url: llm.baseUrl,
    llm_api_key: llm.apiKey,
    llm_model: llm.model,
  });
  const files = createFileService({ config, store });
  const hub = createHub({ config, store });
  // A linked original was edited on this PC: peers must not keep serving the old pieces.
  files.onFileChanged((id) => hub.forgetFile(id));
  const summary = createSummaryService({ config, store, files });
  const zips = createZipService({ store, files });
  // Folders linked from this PC keep following it (new, edited and deleted files).
  const sync = createSyncService({ store, files, hub });

  const deps = { config, store, files, zips, hub, summary, sync };
  const adminServer = http.createServer(buildApp({ ...deps, mode: 'admin' }));
  const publicServer = http.createServer(buildApp({ ...deps, mode: 'public' }));
  hub.attach(adminServer, true);
  hub.attach(publicServer, false);
  // Slow phone uploads of an 8 MB chunk can exceed Node's default 5 min request timeout.
  for (const s of [adminServer, publicServer]) {
    s.requestTimeout = 15 * 60 * 1000;
    s.headersTimeout = 60 * 1000;
  }
  const adminPort = await listen(adminServer, config.adminPort, config.host);
  const publicPort = await listen(publicServer, config.publicPort, config.host);

  async function close() {
    hub.closeAll();
    await sync.stop();
    await Promise.all([adminServer, publicServer].map((s) => new Promise((r) => s.close(() => r()))));
    adminServer.closeAllConnections?.();
    publicServer.closeAllConnections?.();
    store.close?.();
  }
  return { config, store, files, hub, summary, sync, adminPort, publicPort, close };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startServer()
    .then((s) => {
      log.info(`ClassChat 講師端：http://localhost:${s.adminPort}`);
      log.info(`ClassChat 學員端（Tunnel 目標）：http://127.0.0.1:${s.publicPort}`);
      log.info(`學員網址：${getPublicUrl(s.config)}`);
      const stop = () => s.close().finally(() => process.exit(0));
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    })
    .catch((err) => {
      log.error(err.code === 'EADDRINUSE' ? `連接埠被占用：${err.message}（ClassChat 是否已在執行？）` : '啟動失敗', err);
      process.exit(1);
    });
}
