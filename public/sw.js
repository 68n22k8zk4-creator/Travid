/* Минимальный service worker: нужен для установки PWA.
   Кэширует только статику оформления; страницы и Socket.IO всегда идут в сеть. */
const CACHE = 'neon-triviador-v4';
const ASSETS = ['/styles.css', '/socket-client.js', '/sfx.js', '/map.js', '/admin.js', '/maps/russia.json', '/manifest.json', '/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/socket.io')) return;
  // сеть в приоритете, кэш — запасной вариант
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok && ASSETS.includes(url.pathname)) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request).then((r) => r || caches.match('/styles.css')))
  );
});
