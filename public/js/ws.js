// Live connection: one socket per open group (gid 0 = teacher lobby). Reconnects with backoff.
// Close codes: 4001 unauthorized, 4003 removed (kicked or logged out), 4004 group deleted.

const STALE_MS = 35_000; // longer than the 30 s ping: nothing heard for this long means the tab slept
const PROBE_MS = 3_000;

export function connectWs({ gid, token, onMessage, onOpen, onFatal, onState }) {
  let ws = null;
  let stopped = false;
  let retry = 0;
  let timer = null;
  let ping = null;
  let lastSeen = 0;

  function open() {
    if (stopped) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}/ws`);
    onState?.('connecting');
    ws.onopen = () => {
      ws.send(JSON.stringify(token ? { t: 'hello', gid, token } : { t: 'hello', gid }));
    };
    ws.onmessage = (ev) => {
      lastSeen = Date.now();
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.t === 'welcome') {
        retry = 0;
        onState?.('online');
        clearInterval(ping);
        // App-level ping keeps idle sockets alive through proxies that ignore protocol pings.
        ping = setInterval(() => send({ t: 'ping' }), 30_000);
        onOpen?.(msg);
      }
      onMessage(msg);
    };
    ws.onclose = (ev) => {
      clearInterval(ping);
      if (stopped) return;
      if (ev.code === 4001 || ev.code === 4003 || ev.code === 4004) {
        stopped = true;
        onState?.('closed');
        onFatal?.(ev.code);
        return;
      }
      onState?.('offline');
      const wait = Math.min(15_000, 800 * 2 ** retry) + Math.random() * 500;
      retry += 1;
      timer = setTimeout(open, wait);
    };
  }

  function send(obj) {
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  function close() {
    stopped = true;
    clearTimeout(timer);
    clearInterval(ping);
    ws?.close();
  }

  function reconnectNow() {
    clearTimeout(timer);
    clearInterval(ping);
    retry = 0;
    if (ws) {
      ws.onclose = null;
      ws.onmessage = null;
      ws.close();
    }
    open();
  }

  // Phones suspend background tabs: reconnect right away when the page comes back. A socket that
  // slept can still claim to be open while the server already dropped it, so probe it first.
  const onVisible = () => {
    if (document.visibilityState !== 'visible' || stopped || !ws) return;
    if (ws.readyState > 1) {
      reconnectNow();
      return;
    }
    if (ws.readyState !== 1 || Date.now() - lastSeen < STALE_MS) return;
    const probed = ws;
    send({ t: 'ping' });
    setTimeout(() => {
      if (!stopped && probed === ws && Date.now() - lastSeen > PROBE_MS) reconnectNow();
    }, PROBE_MS);
  };
  document.addEventListener('visibilitychange', onVisible);

  open();
  return {
    send,
    close: () => {
      document.removeEventListener('visibilitychange', onVisible);
      close();
    },
  };
}
