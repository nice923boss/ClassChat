// Navigation-only service worker. When the ClassChat server (the teacher's PC) is off or the
// device has no network, the installed app shows offline.html instead of a browser or Cloudflare
// error page. It caches nothing else and never touches API calls, uploads, file links or the
// WebSocket, so live data always comes from the server.
const CACHE = 'classchat-offline-v1';
const OFFLINE = '/offline.html';
const LOGO = '/img/logo.png';
const APP_PAGE = /^\/(?:[2-9A-Za-z]{4}\/?|g\/\d+)?$/;
// 502/504: cloudflared up, ClassChat down. 52x/530: Cloudflare cannot reach the tunnel.
const SERVER_DOWN = new Set([502, 503, 504, 520, 521, 522, 523, 524, 530]);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll([OFFLINE, LOGO])).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

const offlinePage = () => caches.match(OFFLINE).then((res) =>
  res || new Response('目前連不上 ClassChat 伺服器，請稍後再試。', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  }));

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.mode === 'navigate') {
    if (!APP_PAGE.test(url.pathname)) return;
    event.respondWith(
      fetch(req).then((res) => (SERVER_DOWN.has(res.status) ? offlinePage() : res)).catch(offlinePage),
    );
  } else if (url.pathname === LOGO) {
    // The offline page's only image.
    event.respondWith(fetch(req).catch(() => caches.match(LOGO)));
  }
});
