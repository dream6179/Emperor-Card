/**
 * 《皇帝牌》PWA Service Worker (sw.js)
 *
 * - Precache 僅快取 "/" 與靜態資源（移除 /index.html，避開 Cloudflare Pages 308 轉址衝突）
 * - 頁面導覽請求 (mode === 'navigate') 採 Network-First，離線時退回快取的 "/"
 * - 所有快取寫入前皆嚴格檢查 response.ok && !response.redirected
 * - 明確排除 WebSocket 升級、/ws/、/api/ 與延遲載入的 .mp3 音檔
 */

const CACHE_NAME = 'emperor-card-v6';
const CORE_ASSETS = [
  '/',
  '/styles.css',
  '/audio.js',
  '/cards.js',
  '/ai.js',
  '/network.js',
  '/app.js',
  '/manifest.json',
  '/icon-192.png',
  '/icon-512.png',
  '/og-cover.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          CORE_ASSETS.map(async (assetUrl) => {
            try {
              const resp = await fetch(new Request(assetUrl, { cache: 'reload' }));
              if (resp && resp.ok && !resp.redirected) {
                await cache.put(assetUrl, resp);
              }
            } catch (_) {
              // 單一資源暫時失敗不阻擋安裝流程
            }
          })
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))
      )
      .then(() => self.clients.claim())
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
  if (url.origin !== self.location.origin) return;

  // 頁面導覽請求：Network-First（優先連網取得最新頁面，斷網時退回快取的 "/"）
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok && !response.redirected && url.pathname === '/') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('/', copy));
          }
          return response;
        })
        .catch(() => caches.match('/'))
    );
    return;
  }

  // 其他同源靜態資源：Cache-First，寫入快取前嚴格檢查 response.ok && !response.redirected
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response && response.ok && !response.redirected && response.status === 200 && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      });
    })
  );
});
