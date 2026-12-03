// WebSocket hub: live chat fan-out, presence, read marks, and the P2P swarm tracker/signaling.
// One connection is bound to one group (admin may also open a "lobby" connection with gid 0).
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { adminOrigins, hasTunnelHeaders, clientIp } from './auth.js';
import { hashToken } from './db.js';
import { log } from './log.js';

const HELLO_TIMEOUT_MS = 10_000;
const HEARTBEAT_MS = 25_000; // Cloudflare drops idle WebSockets after ~100 s
const MAX_PEERS_RETURNED = 8;

export function createHub({ config, store }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
  const admins = adminOrigins(config);
  const rooms = new Map(); // gid → Set<conn>
  const conns = new Map(); // connId → conn
  const swarms = new Map(); // fileId → Map<connId, { complete:boolean }>
  const fileGroup = new Map(); // fileId → gid (cache)
  const readTimers = new Map(); // gid → timeout (throttle read broadcasts)
  let closed = false; // after closeAll the store may already be closed: close events must not touch it

  function send(conn, obj) {
    if (conn.ws.readyState === 1) conn.ws.send(JSON.stringify(obj));
  }

  function broadcast(gid, obj, except = null) {
    const room = rooms.get(gid);
    if (!room) return;
    const data = JSON.stringify(obj);
    for (const c of room) if (c !== except && c.ws.readyState === 1) c.ws.send(data);
  }

  function broadcastLobby(obj) {
    broadcast(0, obj);
  }

  function online(gid) {
    const ids = new Set();
    for (const c of rooms.get(gid) ?? []) if (c.member) ids.add(c.member.id);
    return [...ids];
  }

  function readMarks(gid) {
    return store.listMembers(gid).map((m) => [m.id, m.lastRead]);
  }

  function pushPresence(gid) {
    broadcast(gid, { t: 'presence', online: online(gid) });
    broadcastLobby({ t: 'lobby', gid, online: online(gid).length });
  }

  function scheduleReads(gid) {
    if (readTimers.has(gid)) return;
    readTimers.set(
      gid,
      setTimeout(() => {
        readTimers.delete(gid);
        broadcast(gid, { t: 'reads', marks: readMarks(gid) });
      }, 800),
    );
  }

  function groupOfFile(fid) {
    if (fileGroup.has(fid)) return fileGroup.get(fid);
    const row = store.getFileRow(fid);
    const gid = row && row.status === 'ready' ? row.group_id : null;
    if (gid != null) fileGroup.set(fid, gid);
    return gid;
  }

  function leaveSwarms(conn) {
    for (const fid of conn.swarms) {
      const s = swarms.get(fid);
      if (!s) continue;
      s.delete(conn.id);
      if (s.size === 0) swarms.delete(fid);
    }
    conn.swarms.clear();
  }

  function swarmJoin(conn, fid, complete) {
    let s = swarms.get(fid);
    if (!s) swarms.set(fid, (s = new Map()));
    const prev = s.get(conn.id);
    s.set(conn.id, { complete: complete || !!prev?.complete });
    conn.swarms.add(fid);
    return s;
  }

  function peersFor(conn, fid) {
    const s = swarms.get(fid) ?? new Map();
    const list = [];
    for (const [id, info] of s) {
      if (id === conn.id) continue;
      const other = conns.get(id);
      if (!other) continue;
      list.push({ id, complete: info.complete, near: other.ip === conn.ip });
    }
    // Same public IP (same classroom NAT) first, then seeders, then random.
    list.sort((a, b) => Number(b.near) - Number(a.near) || Number(b.complete) - Number(a.complete) || Math.random() - 0.5);
    const picked = list.slice(0, MAX_PEERS_RETURNED);
    // The teacher's browser on the server PC reads every group file from localhost, so it can seed
    // any of them over the classroom LAN instead of through the tunnel.
    for (const c of rooms.get(conn.gid) ?? []) {
      if (c.isAdmin && c !== conn && !s.has(c.id)) picked.push({ id: c.id, complete: true, near: false, teacher: true });
    }
    return picked;
  }

  function onSwarm(conn, msg) {
    const fid = typeof msg.f === 'string' ? msg.f : '';
    if (msg.t === 'sig') {
      const target = conns.get(String(msg.to));
      if (!target || target.gid !== conn.gid || target === conn) return;
      send(target, { t: 'sig', from: conn.id, d: msg.d });
      return;
    }
    if (!/^[A-Za-z0-9_-]{16}$/.test(fid) || groupOfFile(fid) !== conn.gid) return;
    if (msg.t === 'want') {
      swarmJoin(conn, fid, false);
      send(conn, { t: 'peers', f: fid, peers: peersFor(conn, fid) });
    } else if (msg.t === 'have') {
      swarmJoin(conn, fid, !!msg.done);
    } else if (msg.t === 'drop') {
      swarms.get(fid)?.delete(conn.id);
      conn.swarms.delete(fid);
    }
  }

  function onHello(conn, msg) {
    const gid = Number(msg.gid);
    if (conn.isAdmin) {
      if (gid === 0) {
        conn.gid = 0;
      } else {
        const group = store.getGroup(gid);
        if (!group) return conn.ws.close(4004, 'group not found');
        conn.gid = gid;
        conn.member = store.teacherOf(gid);
      }
    } else {
      const token = typeof msg.token === 'string' ? msg.token : '';
      const hash = token ? hashToken(token) : null;
      const member = hash ? store.memberByToken(hash) : null;
      if (!member || member.kicked || member.gid !== gid) return conn.ws.close(4001, 'unauthorized');
      conn.gid = gid;
      conn.member = member;
      conn.tokenHash = hash;
      store.touchMember(member.id);
    }
    if (!rooms.has(conn.gid)) rooms.set(conn.gid, new Set());
    rooms.get(conn.gid).add(conn);
    if (conn.gid === 0) {
      send(conn, { t: 'welcome', conn: conn.id });
      return;
    }
    send(conn, {
      t: 'welcome',
      conn: conn.id,
      me: conn.member?.id ?? null,
      online: online(conn.gid),
      marks: readMarks(conn.gid),
    });
    pushPresence(conn.gid);
  }

  function onConnection(ws, req, isAdmin) {
    const conn = {
      id: crypto.randomBytes(6).toString('hex'),
      ws,
      isAdmin,
      gid: null,
      member: null,
      ip: clientIp(req),
      alive: true,
      swarms: new Set(),
    };
    conns.set(conn.id, conn);
    const helloTimer = setTimeout(() => conn.gid == null && ws.close(4000, 'hello timeout'), HELLO_TIMEOUT_MS);

    ws.on('pong', () => {
      conn.alive = true;
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg.t !== 'string') return;
      if (conn.gid == null) {
        if (msg.t === 'hello') onHello(conn, msg);
        return;
      }
      if (msg.t === 'ping') return send(conn, { t: 'pong' });
      if (conn.gid === 0) return;
      if (msg.t === 'want' || msg.t === 'have' || msg.t === 'drop' || msg.t === 'sig') onSwarm(conn, msg);
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      conns.delete(conn.id);
      if (closed) return;
      leaveSwarms(conn);
      const room = rooms.get(conn.gid);
      if (room) {
        room.delete(conn);
        if (room.size === 0) rooms.delete(conn.gid);
        if (conn.gid) pushPresence(conn.gid);
      }
      if (conn.member) store.touchMember(conn.member.id);
    });
    ws.on('error', (err) => log.warn('ws error', err.message));
  }

  const heartbeat = setInterval(() => {
    for (const conn of conns.values()) {
      if (!conn.alive) {
        conn.ws.terminate();
        continue;
      }
      conn.alive = false;
      conn.ws.ping();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  /** Attach to an http.Server. isAdmin is fixed per listener. */
  function attach(server, isAdmin) {
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url, 'http://x');
      if (url.pathname !== '/ws') return socket.destroy();
      if (isAdmin) {
        // Cross-site WebSocket hijacking guard: the admin socket has no token, so Origin must match.
        const origin = req.headers.origin;
        if (hasTunnelHeaders(req) || (origin && !admins.has(origin))) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          return socket.destroy();
        }
      }
      wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, req, isAdmin));
    });
  }

  function kickMember(mid) {
    for (const conn of conns.values()) if (conn.member?.id === mid) conn.ws.close(4003, 'removed');
  }

  /** One device signed out: close only the sockets opened with that token. */
  function kickToken(hash) {
    for (const conn of conns.values()) if (conn.tokenHash === hash) conn.ws.close(4003, 'removed');
  }

  function closeAll() {
    closed = true;
    clearInterval(heartbeat);
    for (const t of readTimers.values()) clearTimeout(t);
    for (const conn of conns.values()) conn.ws.terminate();
    wss.close();
  }

  return {
    attach,
    broadcast,
    broadcastLobby,
    online,
    scheduleReads,
    kickMember,
    kickToken,
    closeAll,
    forgetFile: (fid) => {
      fileGroup.delete(fid);
      swarms.delete(fid);
    },
    stats: () => ({ conns: conns.size, swarms: swarms.size }),
  };
}
