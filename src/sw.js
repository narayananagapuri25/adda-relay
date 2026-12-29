// Generated into public/sw.js by tools/build.py.
const BUILD = '__BUILD__';
const PAGES = 'adda-pages-' + BUILD;
const SOUNDS = 'adda-audio';
const SHELL = ['/', '/manifest.webmanifest', '/icon.svg', '/icon-192.png'];
const AUDIO = new Set(__AUDIO__);

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(PAGES).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (key !== PAGES && key !== SOUNDS) await caches.delete(key);
      const sounds = await caches.open(SOUNDS);
      for (const request of await sounds.keys()) {
        if (!AUDIO.has(new URL(request.url).pathname)) await sounds.delete(request);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  if (AUDIO.has(url.pathname)) {
    event.respondWith(
      caches.open(SOUNDS).then(async (cache) => {
        const hit = await cache.match(request);
        if (hit) return hit;
        const response = await fetch(request);
        if (response.ok) await cache.put(request, response.clone());
        return response;
      }),
    );
    return;
  }
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches.open(PAGES).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(async () => (await caches.match(request, { ignoreSearch: true })) || (request.mode === 'navigate' && (await caches.match('/'))) || Response.error()),
  );
});
