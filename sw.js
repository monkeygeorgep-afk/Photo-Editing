/* 光影工坊網頁版 service worker
 * 1. 為所有回應加上 COOP / COEP 標頭 → 頁面成為「跨來源隔離」，可使用 SharedArrayBuffer
 *    （RAW 解碼與 AI 多執行緒需要；GitHub Pages 無法自訂標頭，所以由這裡補上）
 * 2. 離線快取：程式本體網路優先、vendor 大檔快取優先；AI 模型由程式自行存在 Cache Storage
 */
const VERSION = 'lumen-web-mx2mpotb';
const SHELL = ['./', './index.html', './style.css', './app.js', './engine.js', './lens.js', './ai.js', './boot.js', './manifest.webmanifest', './icons/icon-192.png'];

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).catch(() => {}));
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('lumen-web-') && k !== VERSION) await caches.delete(k);
    await self.clients.claim();
  })());
});

// 被切塊的大檔（網頁上傳模式）：讀取時自動拼回
let splitMap = null;
async function getSplit() {
  if (splitMap) return splitMap;
  try { const r = await fetch(new URL('split.json', self.registration.scope), { cache: 'no-cache' }); splitMap = r.ok ? await r.json() : {}; }
  catch { splitMap = {}; }
  return splitMap;
}
const TYPES = { wasm: 'application/wasm', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', onnx: 'application/octet-stream' };
async function joined(rel, info, cache, req) {
  const hit = await cache.match(req);
  if (hit) return hit;
  const parts = [];
  for (let i = 0; i < info.parts; i++) {
    const r = await fetch(new URL(rel + '.part' + i, self.registration.scope));
    if (!r.ok) throw new Error('missing part ' + i);
    parts.push(await r.blob());
  }
  const res = new Response(new Blob(parts), { headers: { 'Content-Type': TYPES[rel.split('.').pop()] || 'application/octet-stream', 'Content-Length': String(info.size) } });
  await cache.put(req, res.clone());
  return res;
}

function isolate(res) {
  if (!res || res.status === 0 || res.type === 'opaque') return res;
  const h = new Headers(res.headers);
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (/\/models\/[^/]+\.(onnx|part\d+)$/.test(url.pathname)) return; // 模型檔由程式自己快取，避免存兩份
  const staticAsset = url.pathname.includes('/vendor/') || url.pathname.includes('/icons/');
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const rel = url.pathname.slice(new URL(self.registration.scope).pathname.length);
    const sp = (await getSplit())[rel];
    if (sp) return isolate(await joined(rel, sp, cache, req));
    if (staticAsset) {
      const hit = await cache.match(req);
      if (hit) return isolate(hit);
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return isolate(res);
    }
    try {
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return isolate(res);
    } catch (err) {
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return isolate(hit);
      throw err;
    }
  })());
});
