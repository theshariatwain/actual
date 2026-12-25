// The app shell is cached per build, so the app opens without a connection.
const SHELL = 'homevault-shell-__BUILD__';
const FILES = 'homevault-files';
const ASSETS = ['/', '/app.js', '/app.css', '/manifest.webmanifest', '/icon.svg', '/icon-180.png', '/icon-192.png'];
const MAX_FILES = 300;

self.addEventListener('install', e => {
  e.waitUntil(
    caches
      .open(SHELL)
      .then(c => c.addAll(ASSETS.map(url => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches
      .keys()
      .then(keys => Promise.all(keys.filter(k => k !== SHELL && k !== FILES).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function image(request) {
  const cache = await caches.open(FILES);
  try {
    const res = await fetch(request);
    if (res.status === 200) {
      await cache.put(request, res.clone());
      const keys = await cache.keys();
      await Promise.all(keys.slice(0, Math.max(0, keys.length - MAX_FILES)).map(k => cache.delete(k)));
    }
    return res;
  } catch (err) {
    const hit = await cache.match(request);
    if (hit) return hit;
    throw err;
  }
}

self.addEventListener('fetch', e => {
  const { request } = e;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/files/')) {
    if (request.destination === 'image') e.respondWith(image(request));
    return;
  }
  if (ASSETS.includes(url.pathname)) {
    e.respondWith(
      caches.open(SHELL).then(c => c.match(url.pathname)).then(hit => hit ?? fetch(request)),
    );
  }
});
