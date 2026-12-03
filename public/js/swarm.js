// P2P downloads in the style of a BitTorrent swarm, over WebRTC DataChannels on the classroom LAN.
//
// - Files are split into 1 MB pieces; every piece is checked against the server's SHA-256 list.
// - The server always runs alongside as an HTTP Range fallback, pulling pieces from the far end
//   while peers fill from the front, so a download never waits on a slow or missing peer.
// - No STUN/TURN servers are configured: only host candidates, so peers connect inside one LAN.
// - Downloaded pieces go to the origin private file system (OPFS) when the browser can write there,
//   so a large video does not sit in a phone's memory; otherwise they stay in memory.
// - Downloaders and uploaders seed their copy until they leave the group or close the page.
// - The teacher's browser runs on the server PC and seeds any file of the open group from localhost.
import { get } from './api.js';
import { h, icon, fmtSize, toast } from './ui.js';

const P2P_MIN_BYTES = 1024 * 1024 + 1;
const CHUNK = 64 * 1024;
const BUFFER_HIGH = 1024 * 1024;
const CONNECT_TIMEOUT_MS = 5000;
const REQUEST_TIMEOUT_MS = 15_000;
const WANT_EVERY_MS = 10_000;
const MAX_PEERS_PER_TASK = 5;
const PEER_RETRY_AFTER_MS = 60_000;
const HTTP_WORKERS = 1;

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** Browser support for the P2P path. Plain-HTTP pages (no secure context) lack crypto.subtle. */
export const p2pSupported = () => typeof RTCPeerConnection === 'function' && !!globalThis.crypto?.subtle;

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name || 'download' });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// ---------------------------------------------------------------------------------------------
// Where the pieces of one download live. Each download gets its own OPFS folder of 1 MB files,
// guarded by a Web Lock while this page uses it; folders whose lock nobody holds (left by a closed
// tab) are swept when a group opens. Browsers without OPFS writes (Safari before 26, Firefox
// private windows) or a full disk keep the pieces in memory instead.
// ---------------------------------------------------------------------------------------------
const DISK_DIR = 'cc-downloads';
const LOCK_PREFIX = 'cc-download:';
const KEEP_AFTER_LEAVE_MS = 60_000; // a save started just before leaving still reads these files

const canUseDisk = () =>
  typeof navigator.storage?.getDirectory === 'function' &&
  typeof globalThis.FileSystemFileHandle?.prototype.createWritable === 'function' &&
  typeof navigator.locks?.request === 'function';

async function downloadsDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(DISK_DIR, { create: true });
}

/** Removes download folders that no open page is using. */
async function sweepDisk() {
  if (!canUseDisk()) return;
  try {
    const held = new Set((await navigator.locks.query()).held.map((l) => l.name));
    const dir = await downloadsDir();
    const names = [];
    for await (const name of dir.keys()) names.push(name);
    for (const name of names) {
      if (!held.has(LOCK_PREFIX + name)) await dir.removeEntry(name, { recursive: true }).catch(() => {});
    }
  } catch {
    /* storage not available in this window: nothing was written either */
  }
}

class PieceStore {
  constructor(fid) {
    this.name = `${Date.now()}-${fid}`;
    this.onDisk = canUseDisk();
    this.unlock = null;
    this.ready = this.onDisk ? this.open() : Promise.resolve(null);
  }

  async open() {
    try {
      // Lock first, so another tab's sweep cannot remove the folder between creating and locking.
      await new Promise((locked, failed) => {
        navigator.locks
          .request(LOCK_PREFIX + this.name, () => {
            locked();
            return new Promise((release) => {
              this.unlock = release;
            });
          })
          .catch(failed);
      });
      return await (await downloadsDir()).getDirectoryHandle(this.name, { create: true });
    } catch {
      this.unlock?.();
      return null;
    }
  }

  /** Keeps piece i; resolves to a Blob (a file on disk when possible) holding its bytes. */
  async put(i, buf) {
    const dir = this.onDisk && (await this.ready);
    if (dir) {
      try {
        const handle = await dir.getFileHandle(`p${i}`, { create: true });
        const out = await handle.createWritable();
        await out.write(buf);
        await out.close();
        return await handle.getFile();
      } catch {
        this.onDisk = false; // quota reached or storage blocked: keep the remaining pieces in memory
      }
    }
    return new Blob([buf]);
  }

  async remove() {
    const dir = await this.ready;
    if (dir) await (await downloadsDir()).removeEntry(this.name, { recursive: true }).catch(() => {});
    this.unlock?.();
  }
}

/** Direct server download with the original filename (Content-Disposition: attachment). */
export function directDownload(file) {
  const a = h('a', { href: `${file.url}?dl=1`, download: file.name || '' });
  document.body.append(a);
  a.click();
  a.remove();
}

// ---------------------------------------------------------------------------------------------
// One RTCPeerConnection + DataChannel per remote socket. Either side may request pieces.
// Wire format: request  → '{"q":"get","f":id,"i":n}'
//              response → '{"f":id,"i":n,"n":bytes}' then binary chunks, or '{"f":id,"i":n,"miss":1}'
// Each side keeps at most one outstanding request and serves one piece at a time per peer.
// ---------------------------------------------------------------------------------------------
class Peer {
  constructor(swarm, id, initiator) {
    this.swarm = swarm;
    this.id = id;
    this.dc = null;
    this.closed = false;
    this.pendingIce = [];
    this.remoteSet = false;
    this.pending = null; // our outstanding request
    this.incoming = null; // response being received
    this.serveQueue = [];
    this.serving = false;
    this.readyPromise = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.readyPromise.catch(() => {});
    this.connectTimer = setTimeout(() => this.close('連線逾時'), CONNECT_TIMEOUT_MS);
    this.makePc(initiator);
  }

  makePc(initiator) {
    const pc = new RTCPeerConnection({ iceServers: [] });
    this.pc = pc;
    this.remoteSet = false;
    pc.onicecandidate = (e) => {
      if (e.candidate && this.pc === pc) this.signal({ k: 'ice', c: e.candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.close('連線中斷');
    };
    pc.ondatachannel = (e) => this.attach(e.channel);
    if (initiator) {
      this.attach(pc.createDataChannel('cc', { ordered: true }));
      pc.createOffer()
        .then((offer) => pc.setLocalDescription(offer))
        .then(() => this.signal({ k: 'offer', sdp: pc.localDescription.toJSON() }))
        .catch(() => this.close('無法建立連線'));
    }
  }

  signal(d) {
    this.swarm.send({ t: 'sig', to: this.id, d });
  }

  async onSignal(d) {
    try {
      if (d.k === 'offer') {
        await this.pc.setRemoteDescription(d.sdp);
        this.remoteSet = true;
        await this.flushIce();
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        this.signal({ k: 'answer', sdp: this.pc.localDescription.toJSON() });
      } else if (d.k === 'answer') {
        if (this.pc.signalingState !== 'have-local-offer') return;
        await this.pc.setRemoteDescription(d.sdp);
        this.remoteSet = true;
        await this.flushIce();
      } else if (d.k === 'ice' && d.c) {
        if (this.remoteSet) await this.pc.addIceCandidate(d.c).catch(() => {});
        else this.pendingIce.push(d.c);
      }
    } catch {
      this.close('無法建立連線');
    }
  }

  async flushIce() {
    const list = this.pendingIce;
    this.pendingIce = [];
    for (const c of list) await this.pc.addIceCandidate(c).catch(() => {});
  }

  /** Both sides offered at once: the side with the larger socket id yields and answers instead. */
  restartAsAnswerer() {
    const old = this.pc;
    this.pc = null;
    old.close();
    this.dc = null;
    this.pendingIce = [];
    this.makePc(false);
  }

  attach(dc) {
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = 256 * 1024;
    dc.onopen = () => {
      if (this.closed) return;
      this.dc = dc;
      clearTimeout(this.connectTimer);
      this.resolveReady(this);
    };
    dc.onclose = () => {
      if (this.dc === dc) this.close('連線中斷');
    };
    dc.onmessage = (e) => this.onData(e.data);
  }

  ready() {
    return this.readyPromise;
  }

  onData(data) {
    if (typeof data === 'string') {
      let m;
      try {
        m = JSON.parse(data);
      } catch {
        return;
      }
      if (m.q === 'get') {
        this.serveQueue.push(m);
        this.pumpServe();
        return;
      }
      const p = this.pending;
      if (!p || m.f !== p.f || m.i !== p.i) return;
      if (m.miss || !(m.n > 0) || m.n > 64 * 1024 * 1024) return this.finish(null);
      this.incoming = { buf: new Uint8Array(m.n), at: 0 };
      return;
    }
    const inc = this.incoming;
    if (!inc) return;
    const chunk = new Uint8Array(data);
    if (inc.at + chunk.length > inc.buf.length) return this.close('資料錯誤');
    inc.buf.set(chunk, inc.at);
    inc.at += chunk.length;
    if (inc.at === inc.buf.length) {
      this.incoming = null;
      this.finish(inc.buf.buffer);
    }
  }

  finish(result) {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    clearTimeout(p.timer);
    p.resolve(result);
  }

  /** Resolves to the piece bytes, or null when the peer does not have it. Rejects on timeout. */
  request(f, i) {
    return new Promise((resolve, reject) => {
      if (this.closed || !this.dc) return reject(new Error('closed'));
      const timer = setTimeout(() => {
        reject(new Error('timeout'));
        this.close('回應逾時');
      }, REQUEST_TIMEOUT_MS);
      this.pending = { f, i, resolve, reject, timer };
      this.dc.send(JSON.stringify({ q: 'get', f, i }));
    });
  }

  async pumpServe() {
    if (this.serving) return;
    this.serving = true;
    try {
      while (this.serveQueue.length && !this.closed) {
        const { f, i } = this.serveQueue.shift();
        const buf = await this.swarm.readPiece(f, i).catch(() => null);
        if (this.closed || !this.dc) break;
        if (!buf) {
          this.dc.send(JSON.stringify({ f, i, miss: 1 }));
          continue;
        }
        this.dc.send(JSON.stringify({ f, i, n: buf.byteLength }));
        const size = Math.min(CHUNK, this.pc.sctp?.maxMessageSize || CHUNK);
        for (let at = 0; at < buf.byteLength; at += size) {
          if (this.closed || !this.dc) return;
          if (this.dc.bufferedAmount > BUFFER_HIGH) await this.drained();
          this.dc.send(new Uint8Array(buf, at, Math.min(size, buf.byteLength - at)));
        }
        this.swarm.addServed(buf.byteLength);
      }
    } catch {
      this.close('傳送失敗');
    } finally {
      this.serving = false;
    }
  }

  drained() {
    return new Promise((resolve) => {
      const dc = this.dc;
      const done = () => {
        dc.removeEventListener('bufferedamountlow', done);
        resolve();
      };
      dc.addEventListener('bufferedamountlow', done);
      setTimeout(done, 5000);
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.connectTimer);
    this.rejectReady(new Error('closed'));
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(new Error('closed'));
      this.pending = null;
    }
    try {
      this.pc?.close();
    } catch {
      /* already closed */
    }
    this.swarm.peerClosed(this);
  }
}

// ---------------------------------------------------------------------------------------------
// One download: pieces come from peers (front first) and the server (back first) at the same time.
// ---------------------------------------------------------------------------------------------
class Task {
  constructor(swarm, file, meta) {
    this.swarm = swarm;
    this.file = file;
    this.meta = meta;
    this.n = meta.pieces.length;
    this.state = new Uint8Array(this.n); // 0 missing, 1 in flight, 2 done
    this.blobs = new Array(this.n);
    this.pieces = new PieceStore(meta.id);
    this.doneCount = 0;
    this.bytesP2p = 0;
    this.bytesSrv = 0;
    this.started = performance.now();
    this.workers = new Map(); // peer id → running
    this.failedPeers = new Map(); // peer id → retry-after timestamp
    this.abort = new AbortController();
    this.finished = false;
    this.cancelled = false;
    this.promise = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    this.ui = swarm.tray.add(this);
  }

  pieceLen(i) {
    const ps = this.meta.pieceSize;
    return Math.min(ps, this.meta.size - i * ps);
  }

  start() {
    this.swarm.send({ t: 'want', f: this.meta.id });
    this.wantTimer = setInterval(() => this.swarm.send({ t: 'want', f: this.meta.id }), WANT_EVERY_MS);
    for (let k = 0; k < HTTP_WORKERS; k += 1) this.httpWorker();
    return this.promise;
  }

  /** Next missing piece: peers take from the front, the server from the back. */
  claim(fromBack, skip) {
    if (fromBack) {
      for (let i = this.n - 1; i >= 0; i -= 1) if (this.state[i] === 0) return (this.state[i] = 1), i;
    } else {
      for (let i = 0; i < this.n; i += 1) if (this.state[i] === 0 && !skip?.has(i)) return (this.state[i] = 1), i;
    }
    return -1;
  }

  async verify(i, buf) {
    if (buf.byteLength !== this.pieceLen(i)) return false;
    return hex(await crypto.subtle.digest('SHA-256', buf)) === this.meta.pieces[i];
  }

  /** The piece stays "in flight" until it is written, so peers are never offered half a piece. */
  async store(i, buf, viaPeer) {
    if (this.finished || this.state[i] === 2) return;
    const blob = await this.pieces.put(i, buf);
    if (this.finished || this.state[i] === 2) return;
    this.state[i] = 2;
    this.blobs[i] = blob;
    this.doneCount += 1;
    if (viaPeer) this.bytesP2p += buf.byteLength;
    else this.bytesSrv += buf.byteLength;
    this.ui.update();
    if (this.doneCount === this.n) this.complete();
  }

  async httpWorker() {
    let failures = 0;
    while (!this.finished) {
      const i = this.claim(true);
      if (i < 0) {
        // Remaining pieces are in flight with peers; stay around in case a peer drops out.
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      const start = i * this.meta.pieceSize;
      try {
        const res = await fetch(this.meta.url, {
          headers: { range: `bytes=${start}-${start + this.pieceLen(i) - 1}` },
          signal: this.abort.signal,
          cache: 'no-store',
        });
        if (res.status !== 206) throw new Error(`HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        if (!(await this.verify(i, buf))) throw new Error('驗證失敗');
        failures = 0;
        await this.store(i, buf, false);
      } catch (err) {
        if (this.state[i] === 1) this.state[i] = 0;
        if (this.finished) return;
        failures += 1;
        if (failures >= 6) return this.fail(new Error('伺服器下載失敗，請稍後再試'));
        await new Promise((r) => setTimeout(r, 1000 * failures));
      }
    }
  }

  onPeers(list) {
    if (this.finished) return;
    const now = Date.now();
    for (const p of list) {
      if (this.workers.size >= MAX_PEERS_PER_TASK) break;
      if (this.workers.has(p.id) || (this.failedPeers.get(p.id) ?? 0) > now) continue;
      this.peerWorker(p.id);
    }
  }

  async peerWorker(id) {
    this.workers.set(id, true);
    const misses = new Set();
    try {
      const peer = await this.swarm.connect(id).ready();
      while (!this.finished && !peer.closed) {
        const i = this.claim(false, misses);
        if (i < 0) break;
        let buf;
        try {
          buf = await peer.request(this.meta.id, i);
        } catch {
          if (this.state[i] === 1) this.state[i] = 0;
          throw new Error('peer lost');
        }
        if (!buf) {
          // Peer is still downloading and lacks this piece; give up on it after a few misses.
          if (this.state[i] === 1) this.state[i] = 0;
          misses.add(i);
          if (misses.size >= Math.min(8, this.n)) break;
          continue;
        }
        if (!(await this.verify(i, buf))) {
          if (this.state[i] === 1) this.state[i] = 0;
          peer.close('資料驗證失敗');
          throw new Error('bad piece');
        }
        await this.store(i, buf, true);
      }
    } catch {
      this.failedPeers.set(id, Date.now() + PEER_RETRY_AFTER_MS);
    } finally {
      this.workers.delete(id);
    }
  }

  complete() {
    if (this.finished) return;
    this.finished = true;
    this.stop();
    const blob = new Blob(this.blobs, { type: this.meta.mime || 'application/octet-stream' });
    this.blobs = null;
    saveBlob(blob, this.meta.name);
    this.swarm.addSeed(this.meta.id, blob, this.meta, this.pieces);
    this.ui.done();
    this.resolve(blob);
  }

  fail(err) {
    if (this.finished) return;
    this.finished = true;
    this.stop();
    this.blobs = null;
    this.pieces.remove();
    this.swarm.send({ t: 'drop', f: this.meta.id });
    this.ui.failed(err.message);
    this.reject(err);
  }

  cancel() {
    if (this.finished) return;
    this.cancelled = true;
    this.fail(new Error('已取消下載'));
  }

  stop() {
    clearInterval(this.wantTimer);
    this.abort.abort();
    this.swarm.tasks.delete(this.meta.id);
  }
}

// ---------------------------------------------------------------------------------------------
// Download tray (bottom right): name, a two-colour bar (peers vs server) and live stats.
// ---------------------------------------------------------------------------------------------
class Tray {
  constructor() {
    this.el = null;
  }

  root() {
    if (!this.el || !this.el.isConnected) {
      this.el = h('div.tray', { attrs: { 'aria-live': 'polite' } });
      document.body.append(this.el);
    }
    return this.el;
  }

  add(task) {
    const p2p = h('i.p2p', { style: 'width:0%' });
    const srv = h('i.srv', { style: 'width:0%' });
    const stat = h('div.stat', '準備中…');
    const cancel = h('button.icon-btn', { type: 'button', title: '取消下載', attrs: { 'aria-label': '取消下載' }, on: { click: () => task.cancel() } }, icon('close'));
    const box = h('div.dl',
      h('div.row', h('span.nm.grow', { title: task.meta.name }, task.meta.name), cancel),
      h('div.bar', p2p, srv),
      stat,
      h('div.stat.legend', h('i', { style: 'background:var(--green)' }), '同學分享', h('i', { style: 'background:#8fb4e3' }), '伺服器'),
    );
    this.root().append(box);
    const total = task.meta.size || 1;
    let last = 0;
    const render = () => {
      p2p.style.width = `${(task.bytesP2p / total) * 100}%`;
      srv.style.width = `${(task.bytesSrv / total) * 100}%`;
      const got = task.bytesP2p + task.bytesSrv;
      const secs = (performance.now() - task.started) / 1000;
      const speed = secs > 0.5 ? got / secs : 0;
      const share = got ? Math.round((task.bytesP2p / got) * 100) : 0;
      stat.textContent = `${fmtSize(got)} / ${fmtSize(total)}，${fmtSize(speed)}/秒，同學分享 ${share}%`;
    };
    const remove = (after) => setTimeout(() => {
      box.remove();
      if (this.el && !this.el.childElementCount) this.el.remove();
    }, after);
    return {
      update() {
        const now = performance.now();
        if (now - last < 200) return;
        last = now;
        render();
      },
      done() {
        render();
        cancel.remove();
        const share = task.meta.size ? Math.round((task.bytesP2p / task.meta.size) * 100) : 0;
        stat.textContent = `下載完成（${fmtSize(task.meta.size)}，同學分享 ${share}%），繼續分享給其他同學`;
        remove(6000);
      },
      failed(msg) {
        cancel.remove();
        stat.textContent = msg;
        remove(task.cancelled ? 800 : 6000);
      },
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Swarm: owns peers, tasks and seeds for one open group.
// ---------------------------------------------------------------------------------------------
export function createSwarm({ gid, isTeacher }) {
  if (!isTeacher) sweepDisk();
  const swarm = {
    gid,
    isTeacher,
    myId: null,
    sendFn: () => false,
    peers: new Map(),
    tasks: new Map(),
    seeds: new Map(), // file id → { blob, meta? }
    metaCache: new Map(),
    tray: new Tray(),
    served: 0,

    send(msg) {
      return swarm.sendFn(msg);
    },

    /** Call on every 'welcome': the socket id changes after a reconnect, so announce again. */
    attach(sendFn, myId) {
      swarm.sendFn = sendFn;
      swarm.myId = myId;
      for (const id of swarm.seeds.keys()) sendFn({ t: 'have', f: id, done: true });
      for (const id of swarm.tasks.keys()) sendFn({ t: 'want', f: id });
    },

    connect(id) {
      let peer = swarm.peers.get(id);
      if (!peer || peer.closed) {
        peer = new Peer(swarm, id, true);
        swarm.peers.set(id, peer);
      }
      return peer;
    },

    peerClosed(peer) {
      if (swarm.peers.get(peer.id) === peer) swarm.peers.delete(peer.id);
    },

    /** WS messages for the swarm: 'peers' and 'sig'. */
    onMessage(msg) {
      if (msg.t === 'peers') {
        swarm.tasks.get(msg.f)?.onPeers(Array.isArray(msg.peers) ? msg.peers : []);
        return true;
      }
      if (msg.t === 'sig' && msg.d && typeof msg.from === 'string') {
        const d = msg.d;
        let peer = swarm.peers.get(msg.from);
        if (d.k === 'offer') {
          if (peer && !peer.closed && !peer.dc && peer.pc?.signalingState === 'have-local-offer') {
            // Glare: the smaller socket id keeps its own offer.
            if (swarm.myId && swarm.myId < msg.from) return true;
            peer.restartAsAnswerer();
          } else if (!peer || peer.closed || peer.dc) {
            peer?.close();
            if (!p2pSupported()) return true;
            peer = new Peer(swarm, msg.from, false);
            swarm.peers.set(msg.from, peer);
          }
        }
        if (peer && !peer.closed) peer.onSignal(d);
        return true;
      }
      return false;
    },

    async meta(fid) {
      if (!swarm.metaCache.has(fid)) {
        const p = get(`/api/files/${fid}/meta`);
        swarm.metaCache.set(fid, p);
        p.catch(() => swarm.metaCache.delete(fid));
      }
      return swarm.metaCache.get(fid);
    },

    /** Bytes of piece i, or null when this browser cannot provide it. */
    async readPiece(fid, i) {
      if (typeof fid !== 'string' || !Number.isInteger(i) || i < 0) return null;
      const seed = swarm.seeds.get(fid);
      if (seed) {
        const meta = seed.meta ?? (seed.meta = await swarm.meta(fid));
        const start = i * meta.pieceSize;
        if (start >= seed.blob.size) return null;
        return seed.blob.slice(start, Math.min(seed.blob.size, start + meta.pieceSize)).arrayBuffer();
      }
      const task = swarm.tasks.get(fid);
      if (task?.state[i] === 2) return task.blobs[i].arrayBuffer();
      if (swarm.isTeacher) {
        // The server PC reads its own files over localhost, but only for the group open here.
        const meta = await swarm.meta(fid);
        if (meta.gid !== swarm.gid || i >= meta.pieces.length) return null;
        const start = i * meta.pieceSize;
        const end = Math.min(meta.size, start + meta.pieceSize) - 1;
        const res = await fetch(meta.url, { headers: { range: `bytes=${start}-${end}` }, cache: 'no-store' });
        return res.status === 206 ? res.arrayBuffer() : null;
      }
      return null;
    },

    addSeed(fid, blob, meta = null, pieces = null) {
      swarm.seeds.set(fid, { blob, meta, pieces });
      swarm.send({ t: 'have', f: fid, done: true });
    },

    addServed(n) {
      swarm.served += n;
    },

    /**
     * Downloads a file ({id, name, size, url}). Large files go through the swarm when the browser
     * supports it; small files, the teacher (local server) and unsupported browsers download directly.
     */
    async download(file) {
      const seed = swarm.seeds.get(file.id);
      if (seed) return saveBlob(seed.blob, file.name);
      if (swarm.isTeacher || file.size < P2P_MIN_BYTES || !p2pSupported()) return directDownload(file);
      if (swarm.tasks.has(file.id)) return toast('這個檔案正在下載中');
      let meta;
      try {
        meta = await swarm.meta(file.id);
      } catch {
        return directDownload(file);
      }
      if (!meta.pieces?.length || !meta.pieceSize) return directDownload(file);
      const task = new Task(swarm, file, meta);
      swarm.tasks.set(file.id, task);
      try {
        await task.start();
      } catch (err) {
        if (!task.cancelled) toast(`${file.name}：${err.message}`, 'error');
      }
    },

    /** Leaving the group: stop downloads and close every connection. Seeds are dropped too. */
    close() {
      for (const t of [...swarm.tasks.values()]) t.cancel();
      for (const p of [...swarm.peers.values()]) p.close();
      const stores = [...swarm.seeds.values()].map((s) => s.pieces).filter(Boolean);
      if (stores.length) setTimeout(() => stores.forEach((s) => s.remove()), KEEP_AFTER_LEAVE_MS);
      swarm.seeds.clear();
      swarm.metaCache.clear();
      swarm.sendFn = () => false;
    },
  };
  return swarm;
}
