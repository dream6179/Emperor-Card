/**
 * 《皇帝牌》PWA Service Worker (sw.js)
 *
 * Cache-First 策略快取核心靜態資源（HTML / CSS / JS / Manifest / 圖標），
 * 並明確排除 WebSocket 升級請求與 /ws/、/api/ 動態連線請求。
 */

const CACHE_NAME = 'emperor-card-v2';
const CORE_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './audio.js',
  './cards.js',
  './ai.js',
  './network.js',
  './app.js',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './og-cover.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Exclude non-GET requests and WebSocket upgrade requests
  if (request.method !== 'GET') return;
  if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') return;

  const url = new URL(request.url);

  // Exclude non-http(s), WebSocket endpoints, Worker API routes, and large lazy-loaded BGM files
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (url.pathname.startsWith('/ws/') || url.pathname.startsWith('/api/')) return;
  if (url.pathname.endsWith('.mp3')) return;

  // Cache-First for same-origin static assets
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (response && response.status === 200 && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        });
      })
    );
  }
});
