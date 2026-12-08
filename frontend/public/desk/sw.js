const prefix = `field-notebook:${self.registration.scope}:`;
const cacheName = prefix + '9b31f6a2c7d4e510';
const assets = [
  './index.html',
  './desk.css',
  './main.js',
  './client.js',
  './store.js',
  './drafts.js',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
];

// ── 安装：预缓存核心资源 ──
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(cacheName)
      .then((cache) => cache.addAll(assets))
      .then(() => self.skipWaiting()),
  );
});

// ── 激活：清理旧缓存 ──
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(prefix) && key !== cacheName)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

const coreUrls = new Set(
  assets.map((p) => new URL(p, self.registration.scope).href),
);

// ── 消息处理：允许页面触发缓存清理和更新 ──
self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') {
    self.skipWaiting();
  }
  if (event.data === 'CLEAR_CACHES') {
    event.waitUntil(
      caches.keys().then((keys) => Promise.all(keys.map((key) => caches.delete(key)))),
    );
  }
});

// ── 请求拦截：精智的缓存策略 ──
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);

  // 对 API 请求：网络优先，失败时回退缓存
  if (url.pathname.includes('/api/') || url.pathname.includes('/.netlify/')) {
    event.respondWith(networkFirst(event.request));
    return;
  }

  // 对核心资源：缓存优先
  const cleanUrl = new URL(url.href);
  cleanUrl.search = '';
  if (cleanUrl.href === self.registration.scope) cleanUrl.pathname += 'index.html';

  if (coreUrls.has(cleanUrl.href)) {
    event.respondWith(cacheFirst(event.request, cleanUrl.href));
    return;
  }

  // 其他资源：网络优先，动态缓存
  event.respondWith(networkFirstWithCache(event.request));
});

// ── 网络优先（带缓存回退） ──
async function networkFirst(request) {
  try {
    const response = await fetch(request);
    return response;
  } catch {
    const cached = await caches.match(request);
    return cached || new Response(JSON.stringify({ error: '离线不可用' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}

// ── 缓存优先 ──
async function cacheFirst(request, assetUrl) {
  const cache = await caches.open(cacheName);
  // The precache contains one representation for each bundled desk asset.
  const cached = await cache.match(assetUrl, { ignoreVary: true });
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response.ok) {
      await cache.put(assetUrl, response.clone());
    }
    return response;
  } catch {
    return new Response('离线不可用', { status: 503 });
  }
}

// ── 网络优先并动态缓存 ──
async function networkFirstWithCache(request) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(cacheName);
      cache.put(request, response.clone());
    }
    return response;
  } catch {
    const cached = await caches.match(request);
    if (cached) return cached;
    // 对 HTML 请求返回离线提示页
    if (request.headers.get('Accept')?.includes('text/html')) {
      return new Response(
        '<html><body style="font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#f3f4f6"><div style="text-align:center"><h1 style="color:#1f2937">离线模式</h1><p style="color:#6b7280">当前无网络连接，请恢复网络后重试</p></div></body></html>',
        { status: 200, headers: { 'Content-Type': 'text/html' } },
      );
    }
    return new Response('离线不可用', { status: 503 });
  }
}