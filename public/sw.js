/* Service Worker：应用壳缓存 + 接口只走网络 */
const CACHE = 'infogather-shell-v7';
const SHELL = [
  '/pwa/',
  '/pwa/app.js',
  '/pwa/app.css',
  '/pwa/form.js',
  '/pwa/idb.js',
  '/pwa/watermark.js',
  '/shared.css',
  '/common.js',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/favicon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => Promise.allSettled(SHELL.map((u) => cache.add(u))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== location.origin) return;

  // 接口只走网络：离线时由页面从 IndexedDB 兜底
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(fetch(req).catch(() => new Response(
      JSON.stringify({ error: '离线状态，接口不可用' }),
      { status: 503, headers: { 'Content-Type': 'application/json; charset=utf-8' } }
    )));
    return;
  }

  // 页面导航：网络优先，失败回退应用壳
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(() => caches.match('/pwa/').then((r) => r || new Response('离线且无缓存', { status: 503 })))
    );
    return;
  }

  // 静态资源：stale-while-revalidate
  event.respondWith(
    caches.match(req).then((cached) => {
      const network = fetch(req).then((res) => {
        if (res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      }).catch(() => cached || Response.error());
      return cached || network;
    })
  );
});
