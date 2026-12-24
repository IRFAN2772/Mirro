const CACHE = 'mirro-static-v1';

async function cacheApp() {
  const response = await fetch('/', { cache: 'reload' });
  if (!response.ok) throw new Error(`Unable to cache app: ${response.status}`);
  const html = await response.clone().text();
  const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]);
  if (!assets.length) throw new Error('App assets were not found');
  const cache = await caches.open(CACHE);
  await cache.addAll(assets);
  await cache.put('/', response);
}

self.addEventListener('install', (event) => {
  event.waitUntil(cacheApp().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin ||
    (url.pathname !== '/' && !url.pathname.startsWith('/assets/'))) return;
  event.respondWith(fetch(request).then((response) => {
    if (response.ok && url.pathname === '/') {
      event.waitUntil(cacheApp().catch((error) => console.error('Unable to update offline app', error)));
    }
    return response;
  }).catch(async (error) => {
    const cached = await caches.match(request);
    if (cached) return cached;
    console.error('Offline app resource unavailable', error);
    return Response.error();
  }));
});
