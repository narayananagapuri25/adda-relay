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
  if (request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/') ||
      url.pathname === '/admin' || url.pathname.startsWith('/admin/')) return;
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
        if (response.ok && response.type === 'basic' && !url.search) {
          const copy = response.clone();
          caches.open(PAGES).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(async () => (await caches.match(request, { ignoreSearch: true })) || (request.mode === 'navigate' && (await caches.match('/'))) || Response.error()),
  );
});

// New-work alerts. The server sends {title, body, job, lang}; tapping opens that job.
const JOB_ID = /^[\w-]{6,40}$/;
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data?.json() || {};
  } catch {
    data = {};
  }
  const job = typeof data.job === 'string' && JOB_ID.test(data.job) ? data.job : '';
  const title = typeof data.title === 'string' && data.title ? data.title.slice(0, 80) : 'Adda Relay';
  const body = typeof data.body === 'string' ? data.body.slice(0, 200) : '';
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      lang: ['te', 'hi', 'en'].includes(data.lang) ? data.lang : 'en',
      icon: '/icon-192.png',
      tag: job || 'adda-relay',
      data: { job, url: job ? '/?job=' + job : '/' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { job = '', url = '/' } = event.notification.data || {};
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const open = windows.find((client) => {
        const page = new URL(client.url);
        return page.origin === location.origin && (page.pathname === '/' || page.pathname === '/index.html');
      });
      if (!open) return self.clients.openWindow(url);
      try {
        await open.focus();
      } catch {
        // Focus may be refused; the message still opens the job.
      }
      if (job) open.postMessage({ job });
    })(),
  );
});
