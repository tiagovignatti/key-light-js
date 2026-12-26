'use strict';

// Bump when the list of files changes. Contents refresh on their own (network first).
const CACHE = 'key-light-v5';
const ASSETS = [
  './',
  'index.html',
  'style.css',
  'effects.js',
  'trim.js',
  'takes.js',
  'vendor/mediabunny.min.mjs',
  'app.js',
  'manifest.webmanifest',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(ASSETS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

// Network first, so edits show up on the next load; the cache is the offline fallback.
// Libraries are large and only change along with CACHE, so for them the cache comes
// first. Those not in ASSETS are kept the first time they're used.
self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || !request.url.startsWith(self.location.origin)) return;

  event.respondWith((async () => {
    if (new URL(request.url).pathname.includes('/vendor/')) {
      const kept = await caches.match(request);
      if (kept) return kept;
    }
    try {
      const response = await fetch(request);
      if (response.ok) {
        const cache = await caches.open(CACHE);
        event.waitUntil(cache.put(request, response.clone()));
      }
      return response;
    } catch {
      return (await caches.match(request, { ignoreSearch: true })) || Response.error();
    }
  })());
});
