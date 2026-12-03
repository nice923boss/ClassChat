// Who is calling? The admin listener (127.0.0.1:ADMIN_PORT) is only reachable from this PC;
// cloudflared forwards the internet to the public listener. Both run on loopback, so the
// decision is made by which socket the request arrived on, never by remote address alone.
import { hashToken } from './db.js';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const TUNNEL_HEADERS = ['cf-connecting-ip', 'cf-ray', 'cf-ipcountry', 'x-forwarded-for', 'cdn-loop'];

export function hasTunnelHeaders(req) {
  return TUNNEL_HEADERS.some((h) => req.headers[h] != null);
}

export function clientIp(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.length < 64) return cf;
  return req.socket.remoteAddress || 'unknown';
}

export function adminOrigins(config) {
  return new Set([`http://localhost:${config.adminPort}`, `http://127.0.0.1:${config.adminPort}`]);
}

/**
 * Guard for every request on the admin listener.
 * - must arrive on the admin socket, with no tunnel headers (cloudflared misrouting)
 * - Host must be localhost/127.0.0.1 (DNS rebinding)
 * - state-changing requests: Origin, if sent, must be the admin origin (CSRF)
 */
export function adminGuard(config) {
  const origins = adminOrigins(config);
  const hosts = new Set([`localhost:${config.adminPort}`, `127.0.0.1:${config.adminPort}`]);
  return (req, res, next) => {
    if (req.socket.localPort !== config.adminPort) return res.status(404).end();
    if (hasTunnelHeaders(req)) return res.status(403).json({ error: '管理介面僅限本機使用' });
    if (!hosts.has(String(req.headers.host || '').toLowerCase())) {
      return res.status(403).json({ error: '請用 http://localhost 開啟管理介面' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin;
      if (origin && !origins.has(origin)) return res.status(403).json({ error: '來源不符' });
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin' && site !== 'none') return res.status(403).json({ error: '來源不符' });
    }
    next();
  };
}

/** Reject JSON-less bodies on mutating API calls so a plain HTML form can never post. */
export function requireJsonBody(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'DELETE') return next();
  if (!req.is('application/json')) return res.status(415).json({ error: '需要 JSON 內容' });
  next();
}

export function bearerToken(req) {
  const h = String(req.headers.authorization || '');
  const m = /^Bearer\s+([A-Za-z0-9_-]{20,100})$/.exec(h);
  return m ? m[1] : null;
}

/**
 * Identity resolvers. Each returns { member, group, isAdmin } for a group id or throws HttpError.
 * Admin listener → the group's teacher member. Public listener → member owning the bearer token.
 */
export function adminIdentity(store) {
  return (req, gid) => {
    const group = store.getGroup(gid);
    if (!group) throw new HttpError(404, '找不到群組');
    const member = store.teacherOf(gid);
    return { member, group, isAdmin: true };
  };
}

export function tokenIdentity(store) {
  return (req, gid) => {
    const token = bearerToken(req);
    if (!token) throw new HttpError(401, '請先加入群組');
    const member = store.memberByToken(hashToken(token));
    if (!member || member.kicked) throw new HttpError(401, '身分已失效，請重新加入');
    if (gid != null && member.gid !== gid) throw new HttpError(403, '不是這個群組的成員');
    const group = store.getGroup(member.gid);
    if (!group) throw new HttpError(404, '找不到群組');
    return { member, group, isAdmin: false };
  };
}

/**
 * Fixed-window counter of *failed* attempts keyed by string (IP, IP+group …).
 * Only failures count: a whole classroom shares one public IP, so counting successful
 * joins would lock the class out after a few dozen students.
 */
export function rateLimiter({ windowMs, max }) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
  }, windowMs).unref();
  const current = (key) => {
    const cur = hits.get(key);
    return cur && cur.reset > Date.now() ? cur : null;
  };
  return {
    blocked: (key) => (current(key)?.count ?? 0) >= max,
    fail(key) {
      const cur = current(key);
      if (cur) cur.count += 1;
      else hits.set(key, { count: 1, reset: Date.now() + windowMs });
    },
    reset(key) {
      hits.delete(key);
    },
  };
}
