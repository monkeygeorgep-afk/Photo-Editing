/* 光影工坊 — AI 主體分割（ISNet / DIS，經 ONNX Runtime 執行）與遮罩邊緣細修 */
(() => {
'use strict';
const SIZE = 1024;
const MEAN = [0.485, 0.456, 0.406];
const MODEL_URL = {
  isnet: 'models/isnet-general-use.onnx',
  lama: 'models/inpainting_lama_2025jan.onnx',
  faceparse: 'models/face-parsing-resnet18.onnx',
  yunet: 'vendor/models/face_detection_yunet_2023mar.onnx',
  ffdnet: 'vendor/models/ffdnet_color.onnx',
  esrgan: 'vendor/models/realesr-general-x4v3.onnx',
};
let ort = null, ortPromise = null, gpuOK = null, backend = '';
const sessions = {};
async function loadOrt() {
  if (ort) return ort;
  if (!ortPromise) ortPromise = (async () => {
    const m = await import('./vendor/ort/ort.webgpu.min.mjs');
    m.env.wasm.wasmPaths = new URL('./vendor/ort/', location.href).href;
    // 沒有跨來源隔離時（部分手機瀏覽器）只能單執行緒
    m.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, Math.max(1, (navigator.hardwareConcurrency || 4) - 1)) : 1;
    m.env.logLevel = 'error';
    try { gpuOK = !!(navigator.gpu && (await navigator.gpu.requestAdapter())); } catch { gpuOK = false; }
    ort = m;
    return m;
  })();
  return ortPromise;
}
async function getSession(name = 'isnet') {
  if (sessions[name]) return sessions[name];
  const o = await loadOrt();
  // 網頁版：大型模型從 Cache Storage 讀出；桌面版與內建小模型直接用網址
  const url = !window.api.isDesktop && MODEL_URL[name].startsWith('models/')
    ? await window.api.modelBuffer(name)
    : new URL('./' + MODEL_URL[name], location.href).href;
  const opts = (eps) => ({ executionProviders: eps, graphOptimizationLevel: 'all', logSeverityLevel: 3 });
  let s = null;
  if (gpuOK) { try { s = await o.InferenceSession.create(url, opts(['webgpu'])); backend = 'WebGPU'; } catch (e) { console.warn('WebGPU 失敗，改用 CPU', name, e); } }
  if (!s) { s = await o.InferenceSession.create(url, opts(['wasm'])); backend = 'CPU'; }
  sessions[name] = s;
  return s;
}
/** 執行模型：feeds 為 { 名稱: [Float32Array, 維度] }，回傳 { 輸出名稱: { data, dims } } */
async function run(name, feeds) {
  const s = await getSession(name);
  const o = await loadOrt();
  const f = {};
  for (const [k, [data, dims]] of Object.entries(feeds)) f[k] = new o.Tensor('float32', data, dims);
  const out = await s.run(f);
  const r = {};
  for (const k of s.outputNames) r[k] = { data: out[k].data, dims: out[k].dims };
  r._first = r[s.outputNames[0]];
  return r;
}

/** rgba：SIZE×SIZE 的 Uint8 RGBA → 回傳 0–1 的前景機率圖（Float32，SIZE×SIZE） */
async function segment(rgba) {
  const n = SIZE * SIZE;
  let mx = 1;
  for (let i = 0; i < n * 4; i += 4) mx = Math.max(mx, rgba[i], rgba[i + 1], rgba[i + 2]);
  const x = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    x[i] = rgba[i * 4] / mx - MEAN[0];
    x[n + i] = rgba[i * 4 + 1] / mx - MEAN[1];
    x[2 * n + i] = rgba[i * 4 + 2] / mx - MEAN[2];
  }
  const s = await getSession('isnet');
  const pred = (await run('isnet', { [s.inputNames[0]]: [x, [1, 3, SIZE, SIZE]] }))._first.data;
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < n; i++) { const v = pred[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
  const r = new Float32Array(n), k = hi > lo ? 1 / (hi - lo) : 0;
  for (let i = 0; i < n; i++) r[i] = (pred[i] - lo) * k;
  return r;
}

// 盒狀濾波（可分離、O(N)）
function boxFilter(src, w, h, r, out, tmp) {
  for (let y = 0; y < h; y++) {
    const o = y * w;
    let acc = 0;
    for (let x = -r; x <= r; x++) acc += src[o + Math.min(w - 1, Math.max(0, x))];
    for (let x = 0; x < w; x++) {
      tmp[o + x] = acc / (2 * r + 1);
      acc += src[o + Math.min(w - 1, x + r + 1)] - src[o + Math.max(0, x - r)];
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let y = -r; y <= r; y++) acc += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = acc / (2 * r + 1);
      acc += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
    }
  }
  return out;
}

/** 導向濾波：以原圖亮度為導引，讓遮罩邊緣貼齊影像邊緣（髮絲、輪廓） */
function guidedFilter(I, p, w, h, r, eps) {
  const n = w * h;
  const F = () => new Float32Array(n);
  const tmp = F(), mI = F(), mP = F(), cII = F(), cIP = F(), t = F();
  boxFilter(I, w, h, r, mI, tmp);
  boxFilter(p, w, h, r, mP, tmp);
  for (let i = 0; i < n; i++) t[i] = I[i] * I[i];
  boxFilter(t, w, h, r, cII, tmp);
  for (let i = 0; i < n; i++) t[i] = I[i] * p[i];
  boxFilter(t, w, h, r, cIP, tmp);
  const a = cII, b = cIP; // 重複利用記憶體
  for (let i = 0; i < n; i++) {
    const v = cII[i] - mI[i] * mI[i], cv = cIP[i] - mI[i] * mP[i];
    const ai = cv / (v + eps);
    a[i] = ai; b[i] = mP[i] - ai * mI[i];
  }
  boxFilter(a, w, h, r, mI, tmp);
  boxFilter(b, w, h, r, mP, tmp);
  const q = t;
  for (let i = 0; i < n; i++) q[i] = Math.min(1, Math.max(0, mI[i] * I[i] + mP[i]));
  return q;
}

window.LumenAI = { SIZE, segment, guidedFilter, boxFilter, getSession, run, get backend() { return backend; } };
})();
