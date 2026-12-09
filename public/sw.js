/* FamilyCircle service worker — offline app shell + safe caching.
 * Never caches API responses or WebSocket traffic. Location data always hits the network.
 */
/*
 * Bump this whenever the shell changes.
 *
 * Assets are cache-first, so a client that already has the old app.js keeps
 * running it until the cache name changes. That made a fixed bug look unfixed
 * in the browser long after the deploy — the page being tested was served from
 * a stale cache, not from the new deployment.
 */
const VERSION = 'fc-v1.43.0';
const SHELL_CACHE = `${VERSION}-shell`;
const RUNTIME_CACHE = `${VERSION}-runtime`;
const MAX_RUNTIME_ITEMS = 60;

const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/styles/app.css',
  '/styles/home.css',
  '/styles/fonts.css',
  '/js/app.js',
  '/js/api.js',
  '/js/data.js',
  '/js/geo.js',
  '/js/hero.js',
  '/js/tilt.js',
  '/js/depth.js',
  '/js/orrery.js',
  '/js/icons.js',
  '/js/install.js',
  '/js/maps.js',
  '/js/drawer.js',
  '/js/route-ui.js',
  '/js/map-detail.js',
  '/js/realtime.js',
  '/js/store.js',
  '/js/theme.js',
  '/js/theme-boot.js',
  '/js/ui.js',
  '/js/views.js',
  '/vendor/leaflet/leaflet.js',
  '/vendor/leaflet/leaflet.css',
  '/vendor/maplibre/maplibre-gl.js',
  '/vendor/maplibre/maplibre-gl.css',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/favicon.png',
  '/offline.html',
];

const isMapTile = (url) =>
  /tile\.openstreetmap\.org|server\.arcgisonline\.com|tiles\.openfreemap\.org|maptiler\.com/.test(url.hostname);

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // addAll fails wholesale if one asset 404s — add individually for resilience
      await Promise.allSettled(SHELL_ASSETS.map((asset) => cache.add(new Request(asset, { cache: 'reload' }))));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => !k.startsWith(VERSION)).map((k) => caches.delete(k)));
      await self.clients.claim();
    })(),
  );
});

async function trimCache(name, maxItems) {
  const cache = await caches.open(name);
  const keys = await cache.keys();
  if (keys.length <= maxItems) return;
  await Promise.all(keys.slice(0, keys.length - maxItems).map((req) => cache.delete(req)));
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  // Never intercept API, WebSocket handshakes or auth traffic.
  if (url.pathname.startsWith('/api/') || url.pathname === '/ws') return;

  // Map tiles: cache-first so returning to a neighbourhood is instant.
  if (isMapTile(url)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(RUNTIME_CACHE);
        const hit = await cache.match(request);
        if (hit) return hit;
        try {
          const response = await fetch(request);
          if (response.ok) {
            cache.put(request, response.clone()).then(() => trimCache(RUNTIME_CACHE, MAX_RUNTIME_ITEMS));
          }
          return response;
        } catch {
          return new Response('', { status: 504, statusText: 'Offline' });
        }
      })(),
    );
    return;
  }

  // Navigations: network-first, fall back to the cached shell.
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(request);
          const cache = await caches.open(SHELL_CACHE);
          cache.put('/index.html', fresh.clone());
          return fresh;
        } catch {
          const cache = await caches.open(SHELL_CACHE);
          return (await cache.match('/index.html')) || (await cache.match('/offline.html')) || Response.error();
        }
      })(),
    );
    return;
  }

  // Static assets: cache-first with background refresh.
  event.respondWith(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      const hit = await cache.match(request);
      if (hit) {
        fetch(request).then((response) => {
          if (response.ok) cache.put(request, response.clone());
        }).catch(() => {});
        return hit;
      }
      try {
        const response = await fetch(request);
        if (response.ok && (url.origin === self.location.origin)) cache.put(request, response.clone());
        return response;
      } catch {
        return new Response('/* offline */', { status: 504, headers: { 'Content-Type': 'text/css' } });
      }
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('push', (event) => {
  let payload = { title: 'FamilyCircle', body: 'New family activity' };
  try { if (event.data) payload = { ...payload, ...event.data.json() }; } catch { /* plain text */ }
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: '/icons/icon-192.png',
      badge: '/icons/favicon-64.png',
      tag: payload.tag || 'familycircle',
      data: { url: payload.url || '/' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data?.url || '/';
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clients) {
        if (client.url.includes(self.location.origin)) {
          client.focus();
          client.postMessage({ type: 'notification-click', url });
          return;
        }
      }
      await self.clients.openWindow(url);
    })(),
  );
});
