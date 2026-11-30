/* 光影工坊 — 介面、狀態、工具 */
(() => {
'use strict';
const { Engine, M3, Geo, curveLUT, BLEND_MODES, isIdentityCurves } = window.LumenEngine;
const LensMod = window.LumenLens;

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const deep = (o) => JSON.parse(JSON.stringify(o));
function h(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null) e.append(c instanceof Node ? c : document.createTextNode(c));
  return e;
}

// ======================================================================
// 瀏覽器備援（直接以瀏覽器開啟 index.html 時使用；桌面版由 preload 提供）
// ======================================================================
if (!window.api) {
  const pick = (accept, multi) => new Promise((res) => {
    const i = h('input', { type: 'file', accept: accept || null, multiple: multi || null, style: 'display:none' });
    document.body.append(i);
    i.onchange = async () => { const r = await Promise.all(Array.from(i.files).map(async (f) => ({ name: f.name, path: f.name, data: new Uint8Array(await f.arrayBuffer()) }))); i.remove(); res(r); };
    i.addEventListener('cancel', () => { i.remove(); res([]); });
    i.click();
  });
  // 模型：從同網域的 models/ 下載（大檔分割），存在 Cache Storage
  const MODEL_FILES = { isnet: 'isnet-general-use.onnx', lama: 'inpainting_lama_2025jan.onnx', faceparse: 'face-parsing-resnet18.onnx' };
  const MCACHE = 'lumen-models-v1';
  const progressCbs = [];
  window.api = {
    isDesktop: false,
    openImages: (o = {}) => pick('image/*,.dng,.cr2,.cr3,.nef,.arw,.orf,.rw2,.raf,.pef,.srw', o.multi),
    openProject: async () => { const f = (await pick(null))[0]; return f ? { name: f.name, path: f.name, text: new TextDecoder().decode(f.data) } : null; },
    saveDialog: async ({ defaultName }) => defaultName,
    chooseFolder: async () => '下載資料夾',
    writeFile: async (p, data) => saveOrShare(p.split(/[\\/]/).pop(), new Blob([data], { type: mimeOf(p) })),
    writeText: async (p, text) => saveOrShare(p.split(/[\\/]/).pop(), new Blob([text], { type: 'application/octet-stream' })),
    joinPath: async (...p) => p[p.length - 1],
    exists: async () => false,
    loadPresets: async () => { try { return JSON.parse(localStorage.getItem('lumen.presets') || '[]'); } catch { return []; } },
    savePresets: async (l) => { try { localStorage.setItem('lumen.presets', JSON.stringify(l)); } catch {} return true; },
    confirmClose: async () => true,
    showItem: async () => {},
    onMenu: () => {}, onOpenPath: () => {}, onBeforeClose: () => {},
    aiModelStatus: async (name) => {
      if (!MODEL_FILES[name] || !self.caches) return { exists: false };
      try { return { exists: !!(await (await caches.open(MCACHE)).match('models/' + MODEL_FILES[name])) }; } catch { return { exists: false }; }
    },
    aiDownloadModel: async (name) => {
      const man = await (await fetch('models/manifest.json', { cache: 'no-cache' })).json();
      const m = man[name];
      if (!m) throw new Error('伺服器上沒有這個模型');
      const parts = m.parts || [m.file];
      const chunks = [];
      let got = 0;
      for (const part of parts) {
        const res = await fetch('models/' + part);
        if (!res.ok) throw new Error('下載失敗：HTTP ' + res.status);
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value); got += value.length;
          progressCbs.forEach((cb) => cb({ name, got, total: m.size }));
        }
      }
      if (got < m.size * 0.99) throw new Error('下載不完整，請再試一次');
      await (await caches.open(MCACHE)).put('models/' + m.file, new Response(new Blob(chunks), { headers: { 'Content-Type': 'application/octet-stream' } }));
      return true;
    },
    modelBuffer: async (name) => {
      const r = await (await caches.open(MCACHE)).match('models/' + MODEL_FILES[name]);
      if (!r) throw new Error('模型尚未下載');
      return new Uint8Array(await r.arrayBuffer());
    },
    onAiProgress: (cb) => progressCbs.push(cb),
  };
}
const api = window.api;

// ======================================================================
// 調整參數定義
// ======================================================================
const HSL_NAMES = ['紅', '橙', '黃', '綠', '青', '藍', '紫', '洋紅'];
const HSL_COLORS = ['#e84a4a', '#ee8a3a', '#e8d13a', '#4cc35a', '#3ac6d0', '#3a6fe8', '#8a4ae8', '#d84ac0'];
const ID_CURVE = () => [[0, 0], [1, 1]];

function defaultAdj() {
  return {
    temp: 0, tint: 0, exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0,
    clarity: 0, dehaze: 0, vibrance: 0, saturation: 0,
    curves: { rgb: ID_CURVE(), r: ID_CURVE(), g: ID_CURVE(), b: ID_CURVE() },
    hsl: { h: Array(8).fill(0), s: Array(8).fill(0), l: Array(8).fill(0) },
    hiHue: 40, hiSat: 0, balance: 0, shHue: 215, shSat: 0,
    sharpen: 0, noise: 0, vignette: 0, vigMid: 50, grain: 0, grainSize: 1.5,
  };
}
const DEF = defaultAdj();

const SECTIONS = [
  { id: 'smart', title: '✦ 智慧修圖', custom: 'smart' },
  { id: 'basic', title: '基本', auto: true, items: [
    ['temp', '色溫', -100, 100, 1, 'g-temp'], ['tint', '色調', -100, 100, 1, 'g-tint'], '-',
    ['exposure', '曝光', -5, 5, 0.01, 'g-exp'], ['contrast', '對比', -100, 100, 1],
    ['highlights', '亮部', -100, 100, 1], ['shadows', '陰影', -100, 100, 1],
    ['whites', '白色', -100, 100, 1], ['blacks', '黑色', -100, 100, 1], '-',
    ['clarity', '清晰度', -100, 100, 1], ['dehaze', '去朦朧', -100, 100, 1],
    ['vibrance', '自然飽和度', -100, 100, 1], ['saturation', '飽和度', -100, 100, 1],
  ] },
  { id: 'curve', title: '色調曲線', custom: 'curve' },
  { id: 'hsl', title: 'HSL / 色彩', custom: 'hsl' },
  { id: 'split', title: '色調分離', items: [
    ['hiHue', '亮部色相', 0, 360, 1, 'g-hue'], ['hiSat', '亮部飽和', 0, 100, 1], ['balance', '平衡', -100, 100, 1],
    ['shHue', '陰影色相', 0, 360, 1, 'g-hue'], ['shSat', '陰影飽和', 0, 100, 1],
  ] },
  { id: 'lens', title: '鏡頭校正', custom: 'lens' },
  { id: 'detail', title: '細節', items: [['sharpen', '銳利化', 0, 100, 1], ['noise', '雜訊減少', 0, 100, 1]] },
  { id: 'effects', title: '效果', items: [
    ['vignette', '暈影', -100, 100, 1], ['vigMid', '暈影中點', 0, 100, 1],
    ['grain', '顆粒', 0, 100, 1], ['grainSize', '顆粒大小', 0.5, 6, 0.1],
  ] },
];

const C = (pts) => pts;
const BUILTIN_PRESETS = [
  { name: '鮮明風景', adj: { contrast: 18, highlights: -35, shadows: 25, clarity: 22, dehaze: 12, vibrance: 35, sharpen: 25 } },
  { name: '日系清新', adj: { exposure: 0.3, contrast: -22, highlights: -30, shadows: 30, blacks: 12, temp: -8, vibrance: 12, saturation: -15,
    curves: { rgb: C([[0, 0.07], [0.5, 0.54], [1, 0.97]]), r: ID_CURVE(), g: ID_CURVE(), b: C([[0, 0.04], [1, 1]]) }, hsl: { h: [0, 0, -15, -20, 0, -10, 0, 0], s: [0, -10, -20, -25, 0, -10, 0, 0], l: [0, 12, 0, 10, 0, 0, 0, 0] } } },
  { name: '溫暖夕陽', adj: { temp: 32, tint: 8, vibrance: 22, highlights: -20, hiHue: 38, hiSat: 25, shHue: 220, shSat: 10, vignette: -22 } },
  { name: '冷調電影', adj: { temp: -14, contrast: 16, saturation: -18, shHue: 195, shSat: 32, hiHue: 38, hiSat: 18, balance: 10,
    curves: { rgb: C([[0, 0.04], [0.25, 0.2], [0.75, 0.8], [1, 0.96]]), r: ID_CURVE(), g: ID_CURVE(), b: ID_CURVE() }, vignette: -15 } },
  { name: '底片褪色', adj: { contrast: -10, saturation: -12, grain: 25, shHue: 190, shSat: 14, hiHue: 45, hiSat: 14,
    curves: { rgb: C([[0, 0.1], [0.25, 0.27], [0.75, 0.78], [1, 0.93]]), r: ID_CURVE(), g: ID_CURVE(), b: ID_CURVE() } } },
  { name: '經典黑白', adj: { saturation: -100, contrast: 25, clarity: 15, grain: 12 } },
  { name: '高反差黑白', adj: { saturation: -100, contrast: 50, blacks: -20, whites: 20, clarity: 30, vignette: -25 } },
  { name: '人像柔膚', adj: { clarity: -25, noise: 30, vibrance: 8, highlights: -12, hsl: { h: [0, 0, 0, 0, 0, 0, 0, 0], s: [0, -12, 0, 0, 0, 0, 0, 0], l: [0, 12, 0, 0, 0, 0, 0, 0] } } },
  { name: '夜景', adj: { highlights: -45, shadows: 25, noise: 35, temp: -10, clarity: 15, dehaze: 8 } },
  { name: '美食暖調', adj: { temp: 12, exposure: 0.2, contrast: 10, vibrance: 28, clarity: 10, shadows: 15, sharpen: 20 } },
];

function mergeAdj(partial) {
  const a = defaultAdj();
  for (const [k, v] of Object.entries(partial || {})) a[k] = deep(v);
  return a;
}
// 依強度內插：預設 → 預設集
function blendAdj(base, target, t) {
  if (t === 1) return deep(target);
  const out = defaultAdj();
  for (const k of Object.keys(out)) {
    if (k === 'curves') {
      out.curves = {};
      for (const ch of ['rgb', 'r', 'g', 'b']) out.curves[ch] = target.curves[ch].map(([x, y]) => [x, clamp(x + (y - x) * t, 0, 1)]);
    } else if (k === 'hsl') {
      for (const c of ['h', 's', 'l']) out.hsl[c] = target.hsl[c].map((v) => v * t);
    } else if (['hiHue', 'shHue', 'vigMid', 'grainSize'].includes(k)) out[k] = target[k];
    else out[k] = DEF[k] + (target[k] - DEF[k]) * t;
  }
  return out;
}

// ======================================================================
// 狀態
// ======================================================================
const glCanvas = $('#gl'), ov = $('#ov'), ovx = ov.getContext('2d');
let engine;
try { engine = new Engine(glCanvas); } catch (e) { alert('無法初始化繪圖引擎：' + e.message); }

let doc = null;                 // { W, H, name, layers, sel, geo }
const sources = new Map();      // srcId → { tex, w, h, bytes, mime, name, thumb, sample }
const masks = new Map();        // layerId → { canvas, ctx, tex, ver, dirty, snap }
const liq = new Map();          // layerId → { data(Float32 uv 位移), fw, fh, tex, ver, dirty, snap }
let verCounter = 1;
let uid = 1;
const nid = (p) => p + (uid++).toString(36) + Date.now().toString(36).slice(-3);
const view = { zoom: 1, panX: 0, panY: 0 };
const ui = {
  tool: 'hand', prevTool: null, spaceHand: false,
  before: false, overlay: false, dirty: false, projectPath: null,
  brush: { size: 150, hard: 40, flow: 50, mode: 'add' },
  grad: { mode: 'replace' },
  heal: { mode: 'heal', size: 60, feather: 55, opacity: 100 }, spotSel: -1,
  erase: { size: 60 }, smart: null,
  liq: { mode: 'push', size: 300, strength: 50 },
  clipAdj: null, previewAdj: null, curveCh: 'rgb', hslTab: 'h',
  closedSecs: new Set(['split', 'detail', 'effects']),
  presets: [], presetAmount: 100,
};
let acc = null, lastScale = 0, needComposite = true, rafPending = false;
let histData = null;

// ======================================================================
// 小工具：提示、對話框
// ======================================================================
let toastTimer;
function toast(msg, action) {
  const t = $('#toast');
  t.replaceChildren(h('span', {}, msg));
  if (action) t.append(h('button', { onclick: () => { action.fn(); t.classList.remove('show'); } }, action.label));
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), action ? 6000 : 2600);
}
function status(msg) { $('#stMsg').textContent = msg || ''; }

function modal(title, body, buttons) {
  return new Promise((resolve) => {
    const root = $('#modalRoot');
    const close = (v) => { root.replaceChildren(); resolve(v); };
    const foot = h('div', { class: 'mf' }, buttons.map((b) => h('button', { class: b.primary ? 'primary' : '', onclick: () => { const r = b.value ? b.value() : b.ret; if (r !== false) close(r); } }, b.label)));
    const box = h('div', { class: 'modal' }, h('h2', {}, title), h('div', { class: 'mb' }, body), foot);
    const bd = h('div', { class: 'backdrop', onmousedown: (e) => { if (e.target === bd) close(null); } }, box);
    bd.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') close(null);
      if (e.key === 'Enter' && e.target.tagName === 'INPUT') { const p = buttons.find((b) => b.primary); if (p) { const r = p.value ? p.value() : p.ret; if (r !== false) close(r); } }
    });
    root.replaceChildren(bd);
    const first = box.querySelector('input,select,button.primary');
    if (first) setTimeout(() => { first.focus(); first.select && first.select(); }, 30);
  });
}
async function askText(title, def = '') {
  const inp = h('input', { type: 'text', value: def });
  return modal(title, [inp], [{ label: '取消', ret: null }, { label: '確定', primary: true, value: () => inp.value.trim() || false }]);
}

// 網頁版存檔：手機用「分享」（可存到相簿 / 檔案 / LINE…），電腦直接下載
const isTouchDevice = () => matchMedia('(pointer: coarse)').matches;
async function saveOrShare(name, blob) {
  const download = () => { const a = h('a', { href: URL.createObjectURL(blob), download: name }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 10000); };
  const file = new File([blob], name, { type: blob.type || 'application/octet-stream' });
  const canShare = !!(navigator.canShare && navigator.canShare({ files: [file] }));
  if (!isTouchDevice() || !canShare) { download(); return; }
  const mb = (blob.size / 1048576).toFixed(1);
  // 分享必須由使用者點擊觸發，所以先顯示「已完成」視窗
  await modal('檔案已準備好', [h('p', {}, `${name}（${mb} MB）`), h('p', { class: 'hint' }, '按「儲存 / 分享」後選「儲存影像」即可存到相簿。')], [
    { label: '下載', value: () => { download(); return true; } },
    { label: '儲存 / 分享', primary: true, value: () => { navigator.share({ files: [file], title: name }).catch((e) => { if (e.name !== 'AbortError') download(); }); return true; } },
  ]);
}

// ======================================================================
// 影像解碼（含 RAW 內嵌預覽擷取）
// ======================================================================
const RAW_RE = /\.(dng|cr2|cr3|nef|nrw|arw|srf|sr2|orf|rw2|raf|pef|srw|3fr|iiq|erf|kdc|mrw|x3f)$/i;
function mimeOf(name) {
  const e = (name.split('.').pop() || '').toLowerCase();
  return { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', gif: 'image/gif' }[e] || 'image/jpeg';
}
// 依 JPEG 區段結構找出完整的 JPEG，回傳 {start,end,w,h}；略過無損 JPEG（RAW 資料本體）
function scanJpeg(b, i) {
  let p = i + 2, w = 0, hh = 0;
  while (p + 4 < b.length) {
    if (b[p] !== 0xFF) return null;
    const m = b[p + 1];
    if (m === 0xD8 || (m >= 0xD0 && m <= 0xD7) || m === 0x01) { p += 2; continue; }
    const len = (b[p + 2] << 8) | b[p + 3];
    if (m === 0xC3 || m === 0xC7 || m === 0xCB || m === 0xCF) return null;
    if (m === 0xC0 || m === 0xC1 || m === 0xC2) { hh = (b[p + 5] << 8) | b[p + 6]; w = (b[p + 7] << 8) | b[p + 8]; }
    if (m === 0xDA) {
      let q = p + 2 + len;
      while (q + 1 < b.length) {
        if (b[q] === 0xFF && b[q + 1] === 0xD9) return w && hh ? { start: i, end: q + 2, w, h: hh } : null;
        q++;
      }
      return null;
    }
    p += 2 + len;
  }
  return null;
}
function extractRawPreview(bytes) {
  const found = [];
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === 0xFF && bytes[i + 1] === 0xD8 && bytes[i + 2] === 0xFF) {
      const r = scanJpeg(bytes, i);
      if (r) { found.push(r); i = r.end - 1; }
    }
  }
  found.sort((a, b) => b.w * b.h - a.w * a.h);
  return found.map((r) => bytes.subarray(r.start, r.end));
}
// ---- 真正的 RAW 解碼（LibRaw WebAssembly，16-bit）----
let librawMod = null;
async function decodeRawFull(bytes) {
  if (!self.crossOriginIsolated) throw new Error('目前環境不支援 RAW 解碼');
  if (!librawMod) librawMod = await import('./vendor/libraw/index.js');
  const raw = new librawMod.default();
  try {
    await raw.open(bytes.slice(), { useCameraWb: true, outputBps: 16, userQual: 3, highlight: 0 });
    const full = await raw.metadata(true).catch(() => ({}));
    const ln = full.lens || {};
    const meta = {
      make: full.camera_make, model: full.camera_model, iso: full.iso_speed, shutter: full.shutter, aperture: full.aperture,
      focal: full.focal_len, f35: ln.FocalLengthIn35mmFormat, lens: (ln.Lens || (ln.makernotes && ln.makernotes.Lens) || '').trim(),
      lensMin: ln.MinFocal, lensMax: ln.MaxFocal,
    };
    const img = await raw.imageData();
    if (!img || img.colors !== 3 || !img.width) throw new Error('LibRaw 無法解碼此檔案');
    let data = img.data;
    if (img.bits !== 16) { const d16 = new Uint16Array(data.length); for (let i = 0; i < data.length; i++) d16[i] = data[i] * 257; data = d16; }
    return { w: img.width, h: img.height, data, meta };
  } finally { raw.dispose(); }
}
async function decodeImage(bytes, name, opts = {}) {
  const tries = [];
  if (RAW_RE.test(name)) {
    if (!opts.previewOnly) {
      try {
        status('RAW 解碼中…');
        const r = await decodeRawFull(bytes);
        if (Math.max(r.w, r.h) <= engine.maxTex) return { raw16: r, bytes, mime: 'image/x-raw', raw: 'full', decodeName: name };
      } catch (e) { console.warn('LibRaw 失敗，改用內嵌預覽：', e); toast('RAW 解碼失敗，改用相機內嵌預覽'); }
    }
    const c = extractRawPreview(bytes);
    if (!c.length) throw new Error('此 RAW 檔無法解碼，也沒有內嵌預覽影像');
    for (const j of c.slice(0, 3)) tries.push({ data: j.slice(), mime: 'image/jpeg', raw: 'preview' });
  } else tries.push({ data: bytes, mime: mimeOf(name), raw: false });
  let lastErr;
  for (const t of tries) {
    try {
      let bmp = await createImageBitmap(new Blob([t.data], { type: t.mime }), { imageOrientation: 'from-image', premultiplyAlpha: 'none', colorSpaceConversion: 'default' });
      const max = Math.min(engine.maxTex, 16384);
      if (bmp.width > max || bmp.height > max) {
        const k = max / Math.max(bmp.width, bmp.height);
        const b2 = await createImageBitmap(bmp, { resizeWidth: Math.round(bmp.width * k), resizeHeight: Math.round(bmp.height * k), resizeQuality: 'high' });
        bmp.close(); bmp = b2;
        toast(`影像超過顯示卡上限，已縮小為 ${bmp.width}×${bmp.height}`);
      }
      return { bmp, bytes: t.data, mime: t.mime, raw: t.raw, decodeName: t.raw ? name.replace(RAW_RE, '.jpg') : name };
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('無法解碼影像');
}
function makeThumb(img, size) {
  const k = size / Math.max(img.width, img.height);
  const c = h('canvas', { width: Math.max(1, Math.round(img.width * k)), height: Math.max(1, Math.round(img.height * k)) });
  const x = c.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingQuality = 'high';
  x.drawImage(img, 0, 0, c.width, c.height);
  return c;
}
// 16-bit RGB → 8-bit 縮圖（區塊平均）
function thumbFromRGB16(w, H, data, size) {
  const k = Math.min(1, size / Math.max(w, H));
  const tw = Math.max(1, Math.round(w * k)), th = Math.max(1, Math.round(H * k));
  const c = h('canvas', { width: tw, height: th });
  const x = c.getContext('2d', { willReadFrequently: true });
  const id = x.createImageData(tw, th);
  const bx = w / tw, by = H / th;
  const st = Math.max(1, Math.floor(Math.min(bx, by) / 3));
  for (let j = 0; j < th; j++) {
    const y0 = Math.floor(j * by), y1 = Math.max(y0 + 1, Math.floor((j + 1) * by));
    for (let i = 0; i < tw; i++) {
      const x0 = Math.floor(i * bx), x1 = Math.max(x0 + 1, Math.floor((i + 1) * bx));
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y0; yy < y1; yy += st) for (let xx = x0; xx < x1; xx += st) {
        const o = (yy * w + xx) * 3; r += data[o]; g += data[o + 1]; b += data[o + 2]; n++;
      }
      const o = (j * tw + i) * 4;
      id.data[o] = r / n / 257; id.data[o + 1] = g / n / 257; id.data[o + 2] = b / n / 257; id.data[o + 3] = 255;
    }
  }
  x.putImageData(id, 0, 0);
  return c;
}
async function addSource(bytes, name, opts) {
  const d = await decodeImage(bytes, name, opts);
  const id = nid('s');
  let src;
  if (d.raw16) {
    const { w, h: hh, data, meta } = d.raw16;
    const sample = thumbFromRGB16(w, hh, data, 1024);
    src = {
      tex: engine.createSourceRGB16(w, hh, data), w, h: hh, float: true,
      bytes: d.bytes, mime: d.mime, name, decodeName: d.decodeName, raw: 'full', meta,
      thumb: makeThumb(sample, 72), sample,
    };
  } else {
    src = {
      tex: engine.createSource(d.bmp), w: d.bmp.width, h: d.bmp.height, float: false,
      bytes: d.bytes, mime: d.mime, name, decodeName: d.decodeName, raw: d.raw,
      thumb: makeThumb(d.bmp, 72), sample: makeThumb(d.bmp, 1024),
      meta: LensMod.parseExif(d.bytes) || {},
    };
    d.bmp.close();
  }
  sources.set(id, src);
  return id;
}
// ---- 鏡頭校正 ----
async function autoLensProfile(L, s) {
  const m = s.meta || {};
  if (!m.lens || !m.focal) return;
  await LensMod.loadDB();
  const cam = LensMod.findCamera(m.make, m.model);
  const lens = LensMod.matchLens(m.lens, cam && cam.mount, m.lensMin, m.lensMax);
  if (!lens) return;
  L.lens = Object.assign({}, LensMod.DEFAULT_LENS, { profile: s.raw === 'full', lensName: lens.n });
  if (s.raw === 'full') toast('已套用鏡頭描述檔：' + lens.m + ' ' + lens.n);
}
const lensCache = new Map();
function lensModel(L, s) {
  if (!L.lens || !LensMod.isActive(L.lens) || !s) return null;
  const key = JSON.stringify([L.lens, s.w, s.h, s.meta && s.meta.focal, s.meta && s.meta.aperture, !!LensMod.db]);
  const c = lensCache.get(L.id);
  if (c && c.key === key) return c.M;
  const M = LensMod.buildModel(L.lens, s);
  lensCache.set(L.id, { key, M });
  return M;
}
// 圖層（校正後）像素 ↔ 原始影像像素
function layerToSrc(L, x, y) {
  const M = lensModel(L, sources.get(L.srcId));
  return M && M.on ? LensMod.mapPx(M, x, y) : [x, y];
}
function srcToLayer(L, x, y) {
  const M = lensModel(L, sources.get(L.srcId));
  return M && M.on ? LensMod.unmapPx(M, x, y) : [x, y];
}

function rawStatus(s) {
  const m = s.meta || {};
  const parts = [];
  if (s.raw === 'full') parts.push('RAW 16-bit（LibRaw）');
  else if (s.raw === 'preview') parts.push('RAW 內嵌預覽（8-bit）');
  const cam = [m.make, m.model].filter(Boolean).join(' ');
  if (cam) parts.push(cam);
  if (m.lens) parts.push(m.lens);
  if (m.focal) parts.push(Math.round(m.focal) + 'mm');
  if (m.iso) parts.push('ISO ' + Math.round(m.iso));
  if (m.shutter) parts.push((m.shutter < 1 ? '1/' + Math.round(1 / m.shutter) : +m.shutter.toFixed(1)) + 's');
  if (m.aperture) parts.push('f/' + (+m.aperture).toFixed(1));
  return parts.join('・');
}

// ======================================================================
// 文件 / 圖層
// ======================================================================
function defaultGeo(W, H) {
  return { angle: 0, rot90: 0, flipH: false, flipV: false, keyV: 0, keyH: 0, aspect: 'free', crop: { x: 0, y: 0, w: W, h: H } };
}
function imageLayer(srcId, name, W, H) {
  const s = sources.get(srcId);
  const scale = Math.min(W / s.w, H / s.h);
  return { id: nid('L'), name, type: 'image', srcId, visible: true, opacity: 100, blend: 'normal', hasMask: false,
    adj: defaultAdj(), tx: { x: W / 2, y: H / 2, scale, rot: 0 } };
}
function adjustLayer(name) {
  return { id: nid('L'), name, type: 'adjust', visible: true, opacity: 100, blend: 'normal', hasMask: true, adj: defaultAdj() };
}
const selLayer = () => doc && doc.layers.find((l) => l.id === doc.sel);

function maskRes() { return Math.min(1, 3000 / Math.max(doc.W, doc.H)); }
function createMask(layerId, fill = 255, copyFrom = null) {
  const k = maskRes();
  const c = h('canvas', { width: Math.max(1, Math.round(doc.W * k)), height: Math.max(1, Math.round(doc.H * k)) });
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (copyFrom) ctx.drawImage(copyFrom, 0, 0);
  else { ctx.fillStyle = `rgb(${fill},${fill},${fill})`; ctx.fillRect(0, 0, c.width, c.height); }
  const m = { canvas: c, ctx, tex: engine.createMaskTex(c), ver: verCounter++, dirty: false, snap: null, k };
  masks.set(layerId, m);
  return m;
}
function ensureMask(L) {
  if (!L.hasMask) return null;
  return masks.get(L.id) || createMask(L.id);
}
function touchMask(m) { m.ver = verCounter++; m.dirty = true; requestRender(); }
function ensureLiquify(L) {
  let f = liq.get(L.id);
  if (f) return f;
  const s = sources.get(L.srcId);
  const k = Math.min(1, 800 / Math.max(s.w, s.h));
  const fw = Math.max(2, Math.round(s.w * k)), fh = Math.max(2, Math.round(s.h * k));
  const data = new Float32Array(fw * fh * 2);
  f = { data, fw, fh, tex: engine.createDispTex(fw, fh, data), ver: verCounter++, dirty: false, snap: null };
  liq.set(L.id, f);
  L.hasLiquify = true;
  return f;
}

function clearDoc() {
  for (const s of sources.values()) engine.deleteTex(s.tex);
  for (const m of masks.values()) engine.deleteTex(m.tex);
  for (const f of liq.values()) engine.deleteTex(f.tex);
  engine.dropRetouch();
  sources.clear(); masks.clear(); liq.clear();
  hist.stack = []; hist.idx = -1;
}

async function openImageFile(file) {
  try {
    status('讀取中…');
    if (/\.lumen$/i.test(file.name)) return await loadProject(new TextDecoder().decode(file.data), file.path);
    if (doc && ui.dirty) {
      const ok = await modal('開啟新影像', [h('p', {}, '目前的編輯尚未儲存為專案，開啟新影像會取代它。')], [{ label: '取消', ret: false }, { label: '開啟', primary: true, ret: true }]);
      if (!ok) { status(''); return; }
    }
    clearDoc();
    const data = file.data instanceof Uint8Array ? file.data : new Uint8Array(file.data);
    const srcId = await addSource(data, file.name);
    const s = sources.get(srcId);
    doc = { W: s.w, H: s.h, name: file.name.replace(/\.[^.]+$/, ''), layers: [], sel: null, geo: defaultGeo(s.w, s.h) };
    const L = imageLayer(srcId, '背景', s.w, s.h);
    doc.layers.push(L); doc.sel = L.id;
    await autoLensProfile(L, s);
    ui.projectPath = null;
    afterDocLoad();
    snapshot('開啟影像');
    ui.dirty = false;
    status(rawStatus(s));
  } catch (e) {
    console.error(e);
    status('');
    toast('無法開啟：' + e.message);
  }
}
function afterDocLoad() {
  $('#welcome').style.display = 'none';
  if (document.body.classList.contains('mobile')) setMobileTab(mobileTab || 'adjust', true);
  if (ui.tool === 'crop') ui.tool = 'hand';
  buildToolbar(); buildOptions();
  refreshAll();
  fitView();
}

async function addImageLayerFromFile() {
  if (!doc) return openFiles();
  const files = await api.openImages({ title: '置入影像為圖層' });
  if (!files.length) return;
  try {
    const srcId = await addSource(files[0].data, files[0].name);
    const L = imageLayer(srcId, files[0].name.replace(/\.[^.]+$/, ''), doc.W, doc.H);
    insertLayerAboveSel(L);
    snapshot('置入影像');
  } catch (e) { toast('無法置入：' + e.message); }
}
function insertLayerAboveSel(L) {
  const i = doc.layers.findIndex((l) => l.id === doc.sel);
  doc.layers.splice(i + 1, 0, L);
  doc.sel = L.id;
  if (L.hasMask) ensureMask(L);
  refreshAll();
  requestRender();
}
function addAdjustLayer() {
  if (!doc) return;
  const n = doc.layers.filter((l) => l.type === 'adjust').length + 1;
  const L = adjustLayer('調整 ' + n);
  insertLayerAboveSel(L);
  snapshot('新增調整圖層');
  toast('已新增調整圖層。用「筆刷」或「漸層」工具在遮罩上畫出要調整的範圍（可先按「填黑」）');
}
function dupLayer() {
  const L = selLayer(); if (!L) return;
  const c = deep(L); c.id = nid('L'); c.name = L.name + ' 拷貝';
  if (L.hasMask) createMask(c.id, 255, masks.get(L.id).canvas);
  if (L.hasLiquify) { const f = ensureLiquify(L); const g = ensureLiquify(c); g.data.set(f.data); g.dirty = true; }
  insertLayerAboveSel(c);
  snapshot('複製圖層');
}
function delLayer() {
  if (!doc) return;
  if (doc.layers.length <= 1) return toast('至少要保留一個圖層');
  const i = doc.layers.findIndex((l) => l.id === doc.sel);
  doc.layers.splice(i, 1);
  doc.sel = doc.layers[Math.max(0, i - 1)].id;
  refreshAll(); requestRender();
  snapshot('刪除圖層');
}
function moveLayer(d) {
  const i = doc.layers.findIndex((l) => l.id === doc.sel), j = i + d;
  if (j < 0 || j >= doc.layers.length) return;
  [doc.layers[i], doc.layers[j]] = [doc.layers[j], doc.layers[i]];
  refreshAll(); requestRender();
  snapshot(d > 0 ? '圖層上移' : '圖層下移');
}
function toggleMask() {
  const L = selLayer(); if (!L) return;
  if (L.type === 'adjust') return toast('調整圖層一定有遮罩；可用「填白」讓效果作用於全圖');
  L.hasMask = !L.hasMask;
  if (L.hasMask) ensureMask(L);
  refreshAll(); requestRender();
  snapshot(L.hasMask ? '新增遮罩' : '移除遮罩');
}
function maskOp(op) {
  const L = selLayer(); if (!L) return;
  if (!L.hasMask) { if (L.type === 'image') { L.hasMask = true; } else return; }
  const m = ensureMask(L);
  const { ctx, canvas } = m;
  if (op === 'invert') {
    ctx.globalCompositeOperation = 'difference'; ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.globalCompositeOperation = 'source-over';
  } else { ctx.fillStyle = op === 'white' ? '#fff' : '#000'; ctx.fillRect(0, 0, canvas.width, canvas.height); }
  touchMask(m); refreshLayers();
  snapshot({ invert: '反轉遮罩', white: '遮罩填白', black: '遮罩填黑' }[op]);
}

// ======================================================================
// 歷程（復原 / 重做）
// ======================================================================
const hist = { stack: [], idx: -1, max: 80 };
let pendingLabel = null, pendingTimer = null;
function snapshot(label) {
  if (!doc) return;
  if (pendingLabel && pendingLabel !== label) { const l = pendingLabel; pendingLabel = null; clearTimeout(pendingTimer); snapshot(l); }
  if (pendingLabel === label) { pendingLabel = null; clearTimeout(pendingTimer); }
  const m = {};
  for (const L of doc.layers) {
    if (!L.hasMask) continue;
    const mk = ensureMask(L);
    if (!mk.snap || mk.snap.ver !== mk.ver) mk.snap = { ver: mk.ver, data: mk.ctx.getImageData(0, 0, mk.canvas.width, mk.canvas.height) };
    m[L.id] = mk.snap;
  }
  const lq = {};
  for (const L of doc.layers) {
    if (!L.hasLiquify) continue;
    const f = ensureLiquify(L);
    if (!f.snap || f.snap.ver !== f.ver) f.snap = { ver: f.ver, data: f.data.slice() };
    lq[L.id] = f.snap;
  }
  hist.stack.splice(hist.idx + 1);
  hist.stack.push({ label, st: JSON.stringify({ layers: doc.layers, sel: doc.sel, geo: doc.geo }), m, lq, time: new Date() });
  if (hist.stack.length > hist.max) hist.stack.shift();
  hist.idx = hist.stack.length - 1;
  ui.dirty = true;
  renderHistory();
}
function restore(i) {
  if (i < 0 || i >= hist.stack.length) return;
  hist.idx = i;
  const e = hist.stack[i];
  const o = JSON.parse(e.st);
  doc.layers = o.layers; doc.sel = o.sel; doc.geo = o.geo;
  for (const L of doc.layers) {
    if (!L.hasMask) continue;
    const snap = e.m[L.id];
    let mk = masks.get(L.id);
    if (!mk) mk = createMask(L.id);
    if (snap && mk.ver !== snap.ver) {
      if (mk.canvas.width !== snap.data.width) { mk.canvas.width = snap.data.width; mk.canvas.height = snap.data.height; }
      mk.ctx.putImageData(snap.data, 0, 0);
      mk.ver = snap.ver; mk.snap = snap; mk.dirty = true;
    }
  }
  for (const L of doc.layers) {
    if (!L.hasLiquify) {
      const f = liq.get(L.id);
      if (f && f.data.some((v) => v !== 0)) { f.data.fill(0); f.ver = verCounter++; f.snap = null; f.dirty = true; }
      continue;
    }
    const f = ensureLiquify(L), snap = e.lq && e.lq[L.id];
    if (snap && f.ver !== snap.ver) { f.data.set(snap.data); f.ver = snap.ver; f.snap = snap; f.dirty = true; }
  }
  ui.spotSel = -1;
  ui.dirty = true;
  refreshAll(); requestRender();
  if (ui.tool === 'crop') updateCropOpts();
}
const undo = () => restore(hist.idx - 1);
const redo = () => restore(hist.idx + 1);

// 連續操作（拖曳滑桿）合併成一筆歷程
function commitSoon(label, delay = 450) {
  if (pendingLabel && pendingLabel !== label) flushCommit();
  pendingLabel = label;
  clearTimeout(pendingTimer);
  pendingTimer = setTimeout(flushCommit, delay);
}
function flushCommit() {
  clearTimeout(pendingTimer);
  if (pendingLabel) { const l = pendingLabel; pendingLabel = null; snapshot(l); }
}

// ======================================================================
// 視圖與座標
// ======================================================================
const dpr = () => window.devicePixelRatio || 1;
function outSpace() {
  const G = Geo.forward(doc.geo, doc.W, doc.H), Gi = M3.inv(G);
  if (ui.tool === 'crop') {
    const b = Geo.bounds(G, doc.W, doc.H);
    return { x: b.x, y: b.y, w: b.w, h: b.h, G, Gi, outToDoc: M3.mul(Gi, M3.T(b.x, b.y)), quad: b.quad };
  }
  const c = doc.geo.crop;
  return { x: c.x, y: c.y, w: c.w, h: c.h, G, Gi, outToDoc: M3.mul(Gi, M3.T(c.x, c.y)) };
}
const screenToOut = (sx, sy) => [(sx - view.panX) / view.zoom, (sy - view.panY) / view.zoom];
function screenToDoc(sx, sy, os = outSpace()) { const [ox, oy] = screenToOut(sx, sy); return M3.apply(os.outToDoc, ox, oy); }
function docToScreen(x, y, os = outSpace()) {
  const [tx, ty] = M3.apply(os.G, x, y);
  return [(tx - os.x) * view.zoom + view.panX, (ty - os.y) * view.zoom + view.panY];
}
function stageSize() { const r = $('#stage').getBoundingClientRect(); return { w: r.width, h: r.height }; }
function fitView() {
  if (!doc) return;
  const os = outSpace(), s = stageSize();
  view.zoom = Math.min((s.w - 48) / os.w, (s.h - 48) / os.h);
  view.panX = (s.w - os.w * view.zoom) / 2;
  view.panY = (s.h - os.h * view.zoom) / 2;
  ui.fitted = true;
  requestRender(false);
}
function zoomAt(z, sx, sy) {
  z = clamp(z, 0.02, 32);
  const [ox, oy] = screenToOut(sx, sy);
  view.zoom = z;
  view.panX = sx - ox * z;
  view.panY = sy - oy * z;
  ui.fitted = false;
  requestRender(false);
}
function zoomCenter(f) { const s = stageSize(); zoomAt(view.zoom * f, s.w / 2, s.h / 2); }
function zoom100() { const s = stageSize(); zoomAt(1 / dpr(), s.w / 2, s.h / 2); }

function resizeCanvases() {
  const s = stageSize(), d = dpr();
  for (const c of [glCanvas, ov]) { c.width = Math.round(s.w * d); c.height = Math.round(s.h * d); }
  requestRender(false);
}
new ResizeObserver(() => { resizeCanvases(); if (doc && ui.fitted) fitView(); }).observe($('#stage'));

// ======================================================================
// 渲染
// ======================================================================
function previewScale() {
  const m = Math.max(doc.W, doc.H);
  let s = Math.max(2048 / m, view.zoom * dpr() * 1.05);
  s = Math.pow(2, Math.ceil(Math.log2(s) * 2) / 2); // 以半階量化，減少重算
  return Math.min(1, s, Math.min(engine.maxTex, 12000) / m);
}
function engineLayers(overrideAdj) {
  return doc.layers.map((L) => {
    const s = L.type === 'image' ? sources.get(ui.before ? rootSourceId(L.srcId) : L.srcId) : null;
    if (s) ensureTex(s);
    return {
      type: L.type, visible: L.visible, opacity: L.opacity, blend: L.blend,
      adj: overrideAdj && L.id === doc.sel ? overrideAdj : L.adj,
      tex: s && s.tex, w: s && s.w, h: s && s.h, tx: L.tx,
      maskTex: L.hasMask ? ensureMask(L).tex : null,
      retouchTex: s && L.spots && L.spots.length && !ui.before ? engine.retouch(L.id, s, L.spots) : null,
      dispTex: s && L.hasLiquify ? ensureLiquify(L).tex : null,
      lens: s ? lensModel(L, s) : null,
    };
  });
}
function requestRender(full = true) {
  if (full) needComposite = true;
  if (!rafPending) { rafPending = true; requestAnimationFrame(frame); }
}
function frame() {
  rafPending = false;
  if (!doc || !engine) return;
  for (const m of masks.values()) if (m.dirty) { engine.updateMaskTex(m.tex, m.canvas); m.dirty = false; }
  for (const f of liq.values()) if (f.dirty) { engine.updateDispTex(f.tex, f.fw, f.fh, f.data); f.dirty = false; }
  const s = previewScale();
  if (needComposite || s !== lastScale || !acc) {
    acc = engine.composite(engineLayers(ui.previewAdj), doc.W, doc.H, s, { bypass: ui.before });
    lastScale = s; needComposite = false;
    scheduleHistogram();
  }
  const os = outSpace();
  const L = selLayer();
  const d = dpr();
  engine.present(acc, {
    W: doc.W, H: doc.H, outW: os.w, outH: os.h, outToDoc: os.outToDoc,
    toOut: M3.mul(M3.S(1 / view.zoom), M3.T(-view.panX, -view.panY), M3.S(1 / d)),
    bg: [0.102, 0.106, 0.118],
    overlayTex: ui.overlay && L && L.hasMask ? ensureMask(L).tex : null,
  });
  drawOverlay(os);
  $('#stZoom').textContent = `縮放 ${Math.round(view.zoom * d * 100)}%`;
  const c = doc.geo.crop;
  $('#stSize').textContent = `${doc.W}×${doc.H}` + (Math.round(c.w) !== doc.W || Math.round(c.h) !== doc.H ? ` → 裁切 ${Math.round(c.w)}×${Math.round(c.h)}` : '');
}

let histTimer = null;
function scheduleHistogram() {
  if (histTimer) return;
  histTimer = setTimeout(() => { histTimer = null; computeHistogram(); }, 90);
}
function computeHistogram() {
  if (!doc || !acc) return;
  const c = doc.geo.crop;
  const k = 360 / Math.max(c.w, c.h);
  const ow = Math.max(1, Math.round(c.w * k)), oh = Math.max(1, Math.round(c.h * k));
  const Gi = M3.inv(Geo.forward(doc.geo, doc.W, doc.H));
  const px = engine.readOut(acc, { W: doc.W, H: doc.H, outW: ow, outH: oh, outToDoc: M3.mul(Gi, M3.T(c.x, c.y), M3.S(1 / k)), name: 'hist' });
  const r = new Uint32Array(256), g = new Uint32Array(256), b = new Uint32Array(256), l = new Uint32Array(256);
  let n = 0, clipHi = 0, clipLo = 0;
  for (let i = 0; i < px.length; i += 4) {
    if (px[i + 3] < 8) continue;
    r[px[i]]++; g[px[i + 1]]++; b[px[i + 2]]++;
    const y = Math.round(px[i] * 0.2126 + px[i + 1] * 0.7152 + px[i + 2] * 0.0722);
    l[y]++; n++;
    if (px[i] > 253 || px[i + 1] > 253 || px[i + 2] > 253) clipHi++;
    if (px[i] < 2 && px[i + 1] < 2 && px[i + 2] < 2) clipLo++;
  }
  histData = { r, g, b, l, n };
  drawHistogram();
  $('#histInfo').textContent = n ? `暗部裁剪 ${(clipLo / n * 100).toFixed(1)}%　亮部裁剪 ${(clipHi / n * 100).toFixed(1)}%` : '';
  if (curveCtl) curveCtl.draw();
}
function drawHistogram() {
  const cv = $('#histCanvas'), d = dpr();
  const W = cv.clientWidth * d, H = cv.clientHeight * d;
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  const x = cv.getContext('2d');
  x.clearRect(0, 0, W, H);
  if (!histData || !histData.n) return;
  const { r, g, b, l } = histData;
  let max = 1;
  for (let i = 2; i < 254; i++) max = Math.max(max, r[i], g[i], b[i]);
  const path = (arr, color) => {
    x.beginPath(); x.moveTo(0, H);
    for (let i = 0; i < 256; i++) x.lineTo(i / 255 * W, H - Math.min(1, Math.sqrt(arr[i] / max)) * H * 0.95);
    x.lineTo(W, H); x.closePath(); x.fillStyle = color; x.fill();
  };
  x.globalCompositeOperation = 'lighter';
  path(r, 'rgba(220,60,60,.55)'); path(g, 'rgba(60,200,80,.5)'); path(b, 'rgba(70,110,240,.6)');
  x.globalCompositeOperation = 'source-over';
  path(l, 'rgba(200,200,200,.18)');
}

// ======================================================================
// 疊加層（裁切框、筆刷游標、漸層線）
// ======================================================================
let cursorPos = null, gradDrag = null;
function drawOverlay(os) {
  const d = dpr();
  ovx.setTransform(d, 0, 0, d, 0, 0);
  ovx.clearRect(0, 0, ov.width, ov.height);
  if (!doc) return;
  if (ui.tool === 'crop') {
    const c = doc.geo.crop;
    const x = (c.x - os.x) * view.zoom + view.panX, y = (c.y - os.y) * view.zoom + view.panY;
    const w = c.w * view.zoom, hh = c.h * view.zoom;
    ovx.fillStyle = 'rgba(10,10,12,.62)';
    ovx.beginPath(); ovx.rect(0, 0, ov.width / d, ov.height / d); ovx.rect(x, y, w, hh); ovx.fill('evenodd');
    ovx.strokeStyle = 'rgba(255,255,255,.35)'; ovx.lineWidth = 1;
    ovx.beginPath();
    for (let i = 1; i < 3; i++) {
      ovx.moveTo(x + w * i / 3, y); ovx.lineTo(x + w * i / 3, y + hh);
      ovx.moveTo(x, y + hh * i / 3); ovx.lineTo(x + w, y + hh * i / 3);
    }
    ovx.stroke();
    ovx.strokeStyle = '#fff'; ovx.lineWidth = 1.5; ovx.strokeRect(x, y, w, hh);
    ovx.fillStyle = '#fff';
    for (const [hx, hy] of cropHandles(x, y, w, hh)) ovx.fillRect(hx - 4, hy - 4, 8, 8);
  }
  if (gradDrag) {
    const [ax, ay] = docToScreen(gradDrag.a[0], gradDrag.a[1], os);
    const [bx, by] = docToScreen(gradDrag.b[0], gradDrag.b[1], os);
    ovx.strokeStyle = '#fff'; ovx.lineWidth = 1.5; ovx.setLineDash([6, 4]);
    ovx.beginPath();
    if (gradDrag.type === 'rgrad') ovx.arc(ax, ay, Math.hypot(bx - ax, by - ay), 0, Math.PI * 2);
    else { ovx.moveTo(ax, ay); ovx.lineTo(bx, by); }
    ovx.stroke(); ovx.setLineDash([]);
    ovx.fillStyle = '#fff';
    ovx.beginPath(); ovx.arc(ax, ay, 4, 0, Math.PI * 2); ovx.fill();
    ovx.beginPath(); ovx.arc(bx, by, 4, 0, Math.PI * 2); ovx.stroke();
  }
  if (ui.tool === 'heal') {
    const L = selLayer();
    if (L && L.type === 'image' && L.spots) {
      const F = layerFwd(L);
      L.spots.forEach((sp, i) => {
        const [dx, dy] = docToScreen(...M3.apply(F, ...srcToLayer(L, sp.x, sp.y)), os);
        const [qx, qy] = docToScreen(...M3.apply(F, ...srcToLayer(L, sp.sx, sp.sy)), os);
        const rs = sp.r * L.tx.scale * view.zoom;
        const selC = i === ui.spotSel;
        ovx.lineWidth = selC ? 2 : 1.2;
        ovx.strokeStyle = 'rgba(0,0,0,.6)';
        ovx.beginPath(); ovx.arc(dx, dy, rs + 1, 0, Math.PI * 2); ovx.stroke();
        ovx.strokeStyle = selC ? '#f2c27a' : '#fff';
        ovx.beginPath(); ovx.arc(dx, dy, rs, 0, Math.PI * 2); ovx.stroke();
        if (selC) {
          ovx.setLineDash([4, 3]);
          ovx.beginPath(); ovx.arc(qx, qy, rs, 0, Math.PI * 2); ovx.stroke();
          const dd = Math.hypot(qx - dx, qy - dy);
          if (dd > rs * 2) {
            const ux = (dx - qx) / dd, uy = (dy - qy) / dd;
            ovx.beginPath(); ovx.moveTo(qx + ux * rs, qy + uy * rs); ovx.lineTo(dx - ux * rs, dy - uy * rs); ovx.stroke();
          }
          ovx.setLineDash([]);
        }
      });
    }
  }
  if (ui.tool === 'erase') {
    if (erasePts && erasePts.length) {
      ovx.save();
      ovx.strokeStyle = 'rgba(255,60,90,.5)'; ovx.fillStyle = 'rgba(255,60,90,.5)';
      ovx.lineCap = 'round'; ovx.lineJoin = 'round'; ovx.lineWidth = ui.erase.size * view.zoom;
      ovx.beginPath();
      erasePts.forEach((q, i) => { const [x, y] = docToScreen(q[0], q[1], os); i ? ovx.lineTo(x, y) : ovx.moveTo(x, y); });
      if (erasePts.length === 1) { const [x, y] = docToScreen(erasePts[0][0], erasePts[0][1], os); ovx.arc(x, y, ui.erase.size / 2 * view.zoom, 0, Math.PI * 2); ovx.fill(); } else ovx.stroke();
      ovx.restore();
    }
    if (cursorPos && !ui.spaceHand) {
      ovx.lineWidth = 1; ovx.strokeStyle = 'rgba(255,120,140,.9)';
      ovx.beginPath(); ovx.arc(cursorPos[0], cursorPos[1], ui.erase.size / 2 * view.zoom, 0, Math.PI * 2); ovx.stroke();
    }
  }
  if ((ui.tool === 'heal' || ui.tool === 'liquify') && cursorPos && !ui.spaceHand && !drag) {
    const L = selLayer();
    if (L && L.type === 'image') {
      const r = (ui.tool === 'heal' ? ui.heal.size : ui.liq.size) / 2 * view.zoom;
      ovx.lineWidth = 1;
      ovx.strokeStyle = 'rgba(0,0,0,.7)'; ovx.beginPath(); ovx.arc(cursorPos[0], cursorPos[1], r + 1, 0, Math.PI * 2); ovx.stroke();
      ovx.strokeStyle = ui.tool === 'heal' ? 'rgba(255,255,255,.75)' : '#9fd3ff';
      ovx.beginPath(); ovx.arc(cursorPos[0], cursorPos[1], r, 0, Math.PI * 2); ovx.stroke();
    }
  }
  if (ui.tool === 'liquify' && cursorPos && drag && drag.kind === 'liq') {
    const r = ui.liq.size / 2 * view.zoom;
    ovx.strokeStyle = '#9fd3ff'; ovx.lineWidth = 1;
    ovx.beginPath(); ovx.arc(cursorPos[0], cursorPos[1], r, 0, Math.PI * 2); ovx.stroke();
  }
  if (ui.tool === 'brush' && cursorPos && !ui.spaceHand) {
    const r = ui.brush.size / 2 * view.zoom;
    ovx.lineWidth = 1;
    ovx.strokeStyle = 'rgba(0,0,0,.7)';
    ovx.beginPath(); ovx.arc(cursorPos[0], cursorPos[1], r + 1, 0, Math.PI * 2); ovx.stroke();
    ovx.strokeStyle = ui.brush.mode === 'add' ? '#fff' : '#ff8a8a';
    ovx.beginPath(); ovx.arc(cursorPos[0], cursorPos[1], r, 0, Math.PI * 2); ovx.stroke();
    const ri = r * (0.15 + ui.brush.hard / 100 * 0.85);
    if (ri < r - 2) { ovx.setLineDash([3, 3]); ovx.beginPath(); ovx.arc(cursorPos[0], cursorPos[1], ri, 0, Math.PI * 2); ovx.stroke(); ovx.setLineDash([]); }
  }
}
function cropHandles(x, y, w, hh) {
  return [[x, y], [x + w / 2, y], [x + w, y], [x + w, y + hh / 2], [x + w, y + hh], [x + w / 2, y + hh], [x, y + hh], [x, y + hh / 2]];
}
const HANDLE_NAMES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

// ======================================================================
// 工具列與選項列
// ======================================================================
const ICONS = {
  hand: '<path d="M8 12V5.5a1.5 1.5 0 0 1 3 0V11M11 10V4.5a1.5 1.5 0 0 1 3 0V11M14 10.5V6a1.5 1.5 0 0 1 3 0v7c0 4-2.5 7-6 7-2.5 0-4-1.2-5.3-3.3L3.5 13a1.4 1.4 0 0 1 2.3-1.6L8 14"/>',
  move: '<path d="M12 3v18M3 12h18M12 3l-3 3M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3"/>',
  crop: '<path d="M6 2v16h16M2 6h16v16"/>',
  brush: '<path d="M14.5 4.5l5 5L10 19l-5-5zM5 14c-2 0-3 1.5-3 4v2h2c2.5 0 4-1 4-3"/>',
  lgrad: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18" stroke-dasharray="2 2"/>',
  rgrad: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4.5" stroke-dasharray="2 2"/>',
  wb: '<path d="M14 4l6 6-2 2-6-6zM13 7l-8 8-1 5 5-1 8-8"/>',
  heal: '<rect x="2.5" y="8" width="19" height="8" rx="4" transform="rotate(-40 12 12)"/><path d="M10.5 10.5h.01M13.5 13.5h.01M13.5 10.5h.01M10.5 13.5h.01"/>',
  erase: '<path d="M7 21h10M5.5 15.5l7-7 5 5-5.5 5.5H9z"/><path d="M17 3l.8 1.7L19.5 5.5l-1.7.8L17 8l-.8-1.7L14.5 5.5l1.7-.8z"/>',
  liquify: '<path d="M3 8c3-3 6 3 9 0s6 3 9 0M3 14c3-3 6 3 9 0s6 3 9 0"/><circle cx="12" cy="19" r="2"/>',
};
const TOOLS = [
  ['hand', '平移 (H，或按住空白鍵)'], ['move', '移動影像圖層 (V)'], ['crop', '裁切 / 拉直 / 透視 (C)'],
  ['brush', '遮罩筆刷 (B)'], ['lgrad', '線性漸層遮罩 (G)'], ['rgrad', '放射漸層遮罩 (R)'], ['heal', '修復筆刷：去斑、去雜物 (J)'], ['erase', 'AI 消除：塗抹要移除的物件 (E)'], ['liquify', '液化：推移、膨脹、縮攏 (L)'], ['wb', '白平衡滴管 (W)'],
];
function buildToolbar() {
  const t = $('#tools');
  t.replaceChildren(...TOOLS.map(([id, tip]) => {
    const b = h('button', { title: tip, class: ui.tool === id ? 'on' : '', onclick: () => setTool(id) });
    b.innerHTML = `<svg viewBox="0 0 24 24">${ICONS[id]}</svg>`;
    return b;
  }));
}
function setTool(id) {
  if (!doc) return;
  const wasCrop = ui.tool === 'crop';
  flushCommit();
  ui.tool = id;
  buildToolbar(); buildOptions(); updateCursor();
  if (document.body.classList.contains('mobile') && id !== 'hand' && mobileTab !== 'tools') setMobileTab('tools', true);
  if (wasCrop !== (id === 'crop')) { fitView(); requestRender(true); scheduleHistogram(); }
  if (['brush', 'lgrad', 'rgrad'].includes(id)) {
    const L = selLayer();
    if (L && L.type === 'image' && !L.hasMask) status('提示：在影像圖層上繪製會自動建立遮罩（黑色＝隱藏）');
  }
  requestRender(false);
}
function updateCursor() {
  const c = { hand: 'grab', move: 'move', crop: 'default', brush: 'none', lgrad: 'crosshair', rgrad: 'crosshair', wb: 'crosshair', heal: 'crosshair', liquify: 'none', erase: 'none' };
  ov.style.cursor = ui.spaceHand ? 'grab' : c[ui.tool] || 'default';
}

function optRange(label, min, max, step, get, set, onEnd, fmt = (v) => v) {
  const out = h('output', {}, fmt(get()));
  const r = h('input', { type: 'range', min, max, step, value: get() });
  r.addEventListener('input', () => { set(+r.value); out.textContent = fmt(+r.value); });
  if (onEnd) r.addEventListener('change', onEnd);
  r.addEventListener('dblclick', () => { r.value = r.defaultValue; r.dispatchEvent(new Event('input')); onEnd && onEnd(); });
  return h('label', {}, label, r, out);
}
const ASPECTS = [['free', '自由'], ['orig', '原始比例'], ['1:1', '1:1'], ['4:3', '4:3'], ['3:4', '3:4'], ['3:2', '3:2'], ['2:3', '2:3'],
  ['16:9', '16:9'], ['9:16', '9:16'], ['4:5', '4:5'], ['5:4', '5:4']];
function aspectRatio() {
  const g = doc.geo;
  if (g.aspect === 'free') return g.crop.w / g.crop.h;
  if (g.aspect === 'orig') return g.rot90 % 2 ? doc.H / doc.W : doc.W / doc.H;
  const [a, b] = g.aspect.split(':').map(Number);
  return a / b;
}
function refitCrop() { doc.geo.crop = Geo.fitCrop(doc.geo, doc.W, doc.H, aspectRatio()); }

function buildOptions() {
  const o = $('#opts');
  o.replaceChildren();
  if (!doc) return;
  const t = ui.tool;
  if (t === 'brush') {
    const B = ui.brush;
    const modeBtn = h('button', { class: 'on', onclick: () => { B.mode = B.mode === 'add' ? 'sub' : 'add'; buildOptions(); requestRender(false); } }, B.mode === 'add' ? '模式：顯示效果（白）' : '模式：隱藏效果（黑）');
    o.append(modeBtn, h('span', { class: 'sep' }),
      optRange('大小', 2, 2000, 1, () => B.size, (v) => { B.size = v; requestRender(false); }, null),
      optRange('硬度', 0, 100, 1, () => B.hard, (v) => (B.hard = v)),
      optRange('流量', 1, 100, 1, () => B.flow, (v) => (B.flow = v)),
      h('span', { class: 'hint' }, 'X 切換模式　[ ] 調整大小'));
  } else if (t === 'lgrad' || t === 'rgrad') {
    const sel = h('select', { onchange: (e) => (ui.grad.mode = e.target.value) },
      h('option', { value: 'replace', selected: ui.grad.mode === 'replace' }, '取代遮罩'),
      h('option', { value: 'add', selected: ui.grad.mode === 'add' }, '加入（取較亮）'),
      h('option', { value: 'sub', selected: ui.grad.mode === 'sub' }, '減去（取較暗）'));
    o.append(h('label', {}, '方式', sel), h('span', { class: 'hint' }, t === 'lgrad' ? '從效果最強處拖曳到效果消失處' : '從中心向外拖曳，圓內為效果範圍'));
  } else if (t === 'crop') {
    o.append(h('span', { id: 'cropOpts', style: 'display:flex;gap:10px;align-items:center' }));
    updateCropOpts();
  } else if (t === 'move') {
    const L = selLayer();
    if (!L || L.type !== 'image') { o.append(h('span', { class: 'hint' }, '選取一個影像圖層後即可拖曳移動')); return; }
    const s = sources.get(L.srcId);
    const commit = () => snapshot('變形圖層');
    o.append(
      optRange('縮放', 1, 400, 1, () => Math.round(L.tx.scale * 100), (v) => { L.tx.scale = v / 100; requestRender(); }, commit, (v) => v + '%'),
      optRange('旋轉', -180, 180, 0.5, () => L.tx.rot, (v) => { L.tx.rot = v; requestRender(); }, commit, (v) => v + '°'),
      h('button', { onclick: () => { L.tx = { x: doc.W / 2, y: doc.H / 2, scale: Math.min(doc.W / s.w, doc.H / s.h), rot: 0 }; buildOptions(); requestRender(); commit(); } }, '置中符合'),
      h('button', { onclick: () => { L.tx = { x: doc.W / 2, y: doc.H / 2, scale: Math.max(doc.W / s.w, doc.H / s.h), rot: 0 }; buildOptions(); requestRender(); commit(); } }, '填滿畫布'));
  } else if (t === 'heal') {
    const HL = ui.heal, L = selLayer();
    if (!L || L.type !== 'image') { o.append(h('span', { class: 'hint' }, '請在圖層面板選取影像圖層')); return; }
    const sel = () => (L.spots && L.spots[ui.spotSel]) || null;
    const setSel = (k, v) => { const p = sel(); if (p) { p[k] = v; requestRender(); commitSoon('修復點設定'); } else requestRender(false); };
    const mode = h('select', { onchange: (e) => { HL.mode = e.target.value; setSel('mode', HL.mode); } },
      h('option', { value: 'heal', selected: HL.mode === 'heal' }, '修復（融合周圍色調）'),
      h('option', { value: 'clone', selected: HL.mode === 'clone' }, '仿製（原樣複製）'));
    o.append(h('label', {}, '模式', mode),
      optRange('大小', 4, 1000, 1, () => HL.size, (v) => { HL.size = v; setSel('r', v / 2 / L.tx.scale); }, null),
      optRange('羽化', 0, 100, 1, () => HL.feather, (v) => { HL.feather = v; setSel('feather', v); }),
      optRange('不透明', 1, 100, 1, () => HL.opacity, (v) => { HL.opacity = v; setSel('opacity', v); }),
      h('button', { onclick: () => deleteSpot() }, '刪除選取點'),
      h('button', { onclick: () => { if (!L.spots || !L.spots.length) return; L.spots = []; ui.spotSel = -1; requestRender(); refreshLayers(); snapshot('清除修復點'); } }, '清除全部'),
      h('span', { class: 'hint' }, '點擊瑕疵自動找來源；按住拖曳可指定來源；拖曳圓圈可微調'));
  } else if (t === 'erase') {
    const L = selLayer();
    if (!L || L.type !== 'image') { o.append(h('span', { class: 'hint' }, '請在圖層面板選取影像圖層')); return; }
    o.append(optRange('筆刷大小', 4, 1500, 1, () => ui.erase.size, (v) => { ui.erase.size = v; requestRender(false); }),
      h('span', { class: 'hint' }, document.body.classList.contains('mobile') ? '用手指塗抹要移除的物件（含影子），放開後 AI 自動補上；雙指可縮放' : '塗抹要移除的物件（含它的影子），放開滑鼠後 AI 自動補上；[ ] 調整大小'));
  } else if (t === 'liquify') {
    const Q = ui.liq, L = selLayer();
    if (!L || L.type !== 'image') { o.append(h('span', { class: 'hint' }, '請在圖層面板選取影像圖層')); return; }
    const modes = [['push', '推移'], ['bloat', '膨脹'], ['pucker', '縮攏'], ['reconstruct', '還原']];
    o.append(...modes.map(([v, n]) => h('button', { class: Q.mode === v ? 'on' : '', onclick: () => { Q.mode = v; buildOptions(); } }, n)),
      h('span', { class: 'sep' }),
      optRange('大小', 10, 3000, 1, () => Q.size, (v) => { Q.size = v; requestRender(false); }),
      optRange('強度', 1, 100, 1, () => Q.strength, (v) => (Q.strength = v)),
      h('button', { onclick: () => { const f = liq.get(L.id); if (!f) return; f.data.fill(0); f.ver = verCounter++; f.dirty = true; requestRender(); snapshot('液化全部還原'); } }, '全部還原'));
  } else if (t === 'wb') {
    o.append(h('span', { class: 'hint' }, '在照片中應該是白色或灰色的地方點一下，自動校正色溫與色調'));
  } else {
    o.append(h('span', { class: 'hint' }, document.body.classList.contains('mobile') ? '雙指縮放、單指拖曳平移、雙擊放大 / 符合畫面；按住「原圖」看修圖前' : '滾輪縮放、拖曳平移；Ctrl+0 符合視窗、Ctrl+1 實際像素'));
  }
}
function updateCropOpts() {
  const box = $('#cropOpts'); if (!box) return;
  const g = doc.geo;
  const commit = () => { commitSoon('裁切與拉直', 10); fitView(); };
  const sel = h('select', { onchange: (e) => { g.aspect = e.target.value; if (g.aspect !== 'free') refitCrop(); requestRender(false); snapshot('裁切比例'); } },
    ASPECTS.map(([v, n]) => h('option', { value: v, selected: g.aspect === v }, n)));
  const geoChange = () => { refitCrop(); requestRender(false); };
  box.replaceChildren(
    h('label', {}, '比例', sel),
    optRange('拉直', -45, 45, 0.1, () => g.angle, (v) => { g.angle = v; geoChange(); }, commit, (v) => (+v).toFixed(1) + '°'),
    optRange('垂直透視', -100, 100, 1, () => g.keyV, (v) => { g.keyV = v; geoChange(); }, commit),
    optRange('水平透視', -100, 100, 1, () => g.keyH, (v) => { g.keyH = v; geoChange(); }, commit),
    h('button', { title: '向左旋轉 90°', onclick: () => rot90(-1) }, '⟲'),
    h('button', { title: '向右旋轉 90°', onclick: () => rot90(1) }, '⟳'),
    h('button', { title: '水平翻轉', onclick: () => { g.flipH = !g.flipH; requestRender(false); snapshot('水平翻轉'); } }, '⇋'),
    h('button', { title: '垂直翻轉', onclick: () => { g.flipV = !g.flipV; requestRender(false); snapshot('垂直翻轉'); } }, '⇵'),
    h('button', { onclick: () => { doc.geo = defaultGeo(doc.W, doc.H); updateCropOpts(); fitView(); requestRender(); snapshot('重設裁切'); } }, '重設'),
    h('button', { class: 'primary', onclick: () => setTool('hand') }, '完成 (Enter)'));
}
function rot90(d) {
  const g = doc.geo;
  g.rot90 = (g.rot90 + d + 4) % 4;
  if (g.aspect.includes(':')) { const [a, b] = g.aspect.split(':'); const inv = `${b}:${a}`; g.aspect = ASPECTS.some(([v]) => v === inv) ? inv : 'free'; }
  const r = g.aspect === 'free' ? g.crop.h / g.crop.w : aspectRatio();
  g.crop = Geo.fitCrop(g, doc.W, doc.H, r);
  updateCropOpts(); fitView(); requestRender();
  snapshot('旋轉 90°');
}

// ======================================================================
// 畫布互動
// ======================================================================
let drag = null;
ov.addEventListener('wheel', (e) => {
  if (!doc) return;
  e.preventDefault();
  const r = ov.getBoundingClientRect();
  const f = Math.pow(1.0015, -e.deltaY * (e.deltaMode ? 30 : 1));
  zoomAt(view.zoom * f, e.clientX - r.left, e.clientY - r.top);
}, { passive: false });

ov.addEventListener('pointerdown', (e) => {
  if (!doc) return;
  ov.setPointerCapture(e.pointerId);
  const r = ov.getBoundingClientRect();
  const sx = e.clientX - r.left, sy = e.clientY - r.top;
  const os = outSpace();
  if (e.button === 1 || ui.spaceHand || ui.tool === 'hand') {
    drag = { kind: 'pan', sx, sy, px: view.panX, py: view.panY };
    ov.style.cursor = 'grabbing';
    return;
  }
  if (e.button !== 0) return;
  const t = ui.tool;
  const L = selLayer();
  if (t === 'move') {
    if (!L || L.type !== 'image') return toast('請先在圖層面板選取影像圖層');
    drag = { kind: 'move', start: screenToDoc(sx, sy, os), tx: { ...L.tx } };
  } else if (t === 'brush') {
    if (!L) return;
    if (!L.hasMask) { L.hasMask = true; ensureMask(L); refreshLayers(); }
    const m = ensureMask(L);
    const p = screenToDoc(sx, sy, os);
    drag = { kind: 'brush', m, last: p, carry: 0, base: e.pointerType === 'touch' ? m.ctx.getImageData(0, 0, m.canvas.width, m.canvas.height) : null };
    dab(m, p[0], p[1]);
    touchMask(m);
  } else if (t === 'lgrad' || t === 'rgrad') {
    if (!L) return;
    if (!L.hasMask) { L.hasMask = true; ensureMask(L); refreshLayers(); }
    const m = ensureMask(L);
    const p = screenToDoc(sx, sy, os);
    gradDrag = { type: t, a: p, b: p, m, base: m.ctx.getImageData(0, 0, m.canvas.width, m.canvas.height) };
    drag = { kind: 'grad' };
  } else if (t === 'crop') {
    const c = doc.geo.crop;
    const x = (c.x - os.x) * view.zoom + view.panX, y = (c.y - os.y) * view.zoom + view.panY;
    const w = c.w * view.zoom, hh = c.h * view.zoom;
    const hs = cropHandles(x, y, w, hh);
    let hit = hs.findIndex(([hx, hy]) => Math.abs(hx - sx) < 10 && Math.abs(hy - sy) < 10);
    let kind = hit >= 0 ? HANDLE_NAMES[hit] : (sx > x && sx < x + w && sy > y && sy < y + hh ? 'inside' : 'rotate');
    const [cx, cy] = [x + w / 2, y + hh / 2];
    drag = { kind: 'crop', mode: kind, sx, sy, crop: { ...c }, angle: doc.geo.angle, a0: Math.atan2(sy - cy, sx - cx), cx, cy };
  } else if (t === 'heal') {
    if (!L || L.type !== 'image') return toast('修復筆刷要用在影像圖層上');
    const s = sources.get(L.srcId);
    const Fi = M3.inv(layerFwd(L));
    const p = screenToDoc(sx, sy, os);
    const [lx, ly] = layerToSrc(L, ...M3.apply(Fi, p[0], p[1]));
    L.spots = L.spots || [];
    const hit = hitSpot(L, sx, sy, os);
    if (hit) {
      const sp = L.spots[hit.i];
      ui.spotSel = hit.i;
      drag = { kind: 'spot', i: hit.i, part: hit.part, Fi, orig: { ...sp }, ox: lx - (hit.part === 'dst' ? sp.x : sp.sx), oy: ly - (hit.part === 'dst' ? sp.y : sp.sy) };
      ui.heal.mode = sp.mode; ui.heal.feather = sp.feather; ui.heal.opacity = sp.opacity; ui.heal.size = Math.round(sp.r * 2 * L.tx.scale);
      buildOptions(); requestRender(false);
      return;
    }
    if (lx < 0 || ly < 0 || lx > s.w || ly > s.h) return;
    const r = Math.max(2, ui.heal.size / 2 / L.tx.scale);
    const [qx, qy] = autoSource(L, lx, ly, r);
    L.spots.push({ x: lx, y: ly, sx: qx, sy: qy, r, feather: ui.heal.feather, opacity: ui.heal.opacity, mode: ui.heal.mode });
    ui.spotSel = L.spots.length - 1;
    drag = { kind: 'spot', i: ui.spotSel, part: 'new', Fi, sx0: sx, sy0: sy };
    requestRender();
  } else if (t === 'erase') {
    if (!L || L.type !== 'image') return toast('AI 消除要用在影像圖層上');
    erasePts = [screenToDoc(sx, sy, os)];
    drag = { kind: 'erase' };
    requestRender(false);
  } else if (t === 'liquify') {
    if (!L || L.type !== 'image') return toast('液化要用在影像圖層上');
    const s = sources.get(L.srcId);
    const f = ensureLiquify(L);
    const Fi = M3.inv(layerFwd(L));
    const p = screenToDoc(sx, sy, os);
    const [lx, ly] = M3.apply(Fi, p[0], p[1]);
    const uv = [lx / s.w, ly / s.h];
    drag = { kind: 'liq', f, s, Fi, last: uv, cur: uv, timer: null, base: e.pointerType === 'touch' ? f.data.slice() : null };
    if (ui.liq.mode !== 'push') {
      liqDab(drag, uv, [0, 0]);
      const d = drag;
      d.timer = setInterval(() => liqDab(d, d.cur, [0, 0]), 40);
    }
  } else if (t === 'wb') {
    pickWhiteBalance(screenToDoc(sx, sy, os));
  }
});

ov.addEventListener('pointermove', (e) => {
  if (!doc) return;
  const r = ov.getBoundingClientRect();
  const sx = e.clientX - r.left, sy = e.clientY - r.top;
  cursorPos = [sx, sy];
  const os = outSpace();
  const p = screenToDoc(sx, sy, os);
  $('#stPos').textContent = p[0] >= 0 && p[1] >= 0 && p[0] <= doc.W && p[1] <= doc.H ? `X ${Math.round(p[0])}  Y ${Math.round(p[1])}` : '';
  if (ui.tool === 'crop' && !drag) {
    const c = doc.geo.crop;
    const x = (c.x - os.x) * view.zoom + view.panX, y = (c.y - os.y) * view.zoom + view.panY;
    const w = c.w * view.zoom, hh = c.h * view.zoom;
    const hit = cropHandles(x, y, w, hh).findIndex(([hx, hy]) => Math.abs(hx - sx) < 10 && Math.abs(hy - sy) < 10);
    const curs = ['nwse-resize', 'ns-resize', 'nesw-resize', 'ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize', 'ew-resize'];
    ov.style.cursor = hit >= 0 ? curs[hit] : sx > x && sx < x + w && sy > y && sy < y + hh ? 'move' : 'alias';
  }
  if (!drag) { if (['brush', 'heal', 'liquify', 'erase'].includes(ui.tool)) requestRender(false); return; }
  if (drag.kind === 'pan') {
    view.panX = drag.px + sx - drag.sx; view.panY = drag.py + sy - drag.sy;
    if (Math.abs(sx - drag.sx) + Math.abs(sy - drag.sy) > 3) ui.fitted = false;
    requestRender(false);
  } else if (drag.kind === 'move') {
    const L = selLayer();
    L.tx.x = drag.tx.x + p[0] - drag.start[0];
    L.tx.y = drag.tx.y + p[1] - drag.start[1];
    requestRender();
  } else if (drag.kind === 'brush') {
    strokeTo(drag, p);
    touchMask(drag.m);
  } else if (drag.kind === 'grad') {
    gradDrag.b = p;
    paintGradient(gradDrag);
    touchMask(gradDrag.m);
  } else if (drag.kind === 'crop') {
    cropDrag(sx, sy, e.shiftKey);
  } else if (drag.kind === 'spot') {
    const sp = selLayer().spots[drag.i];
    const [lx, ly] = layerToSrc(selLayer(), ...M3.apply(drag.Fi, p[0], p[1]));
    if (drag.part === 'dst') { sp.x = lx - drag.ox; sp.y = ly - drag.oy; }
    else if (drag.part === 'src') { sp.sx = lx - drag.ox; sp.sy = ly - drag.oy; }
    else if (Math.hypot(sx - drag.sx0, sy - drag.sy0) > 6) { sp.sx = lx; sp.sy = ly; }
    requestRender();
  } else if (drag.kind === 'erase') {
    erasePts.push(p);
    requestRender(false);
  } else if (drag.kind === 'liq') {
    const [lx, ly] = M3.apply(drag.Fi, p[0], p[1]);
    const uv = [lx / drag.s.w, ly / drag.s.h];
    drag.cur = uv;
    if (ui.liq.mode === 'push') {
      const dl = [uv[0] - drag.last[0], uv[1] - drag.last[1]];
      if (Math.abs(dl[0]) + Math.abs(dl[1]) > 1e-5) liqDab(drag, uv, dl);
      drag.last = uv;
    }
  }
});

function endDrag() {
  if (!drag) return;
  const k = drag.kind;
  if (k === 'pan') updateCursor();
  if (k === 'move') { buildOptions(); snapshot('移動圖層'); }
  if (k === 'brush') { refreshLayers(); snapshot('遮罩筆刷'); }
  if (k === 'grad') { gradDrag = null; refreshLayers(); snapshot('漸層遮罩'); requestRender(false); }
  if (k === 'spot') { refreshLayers(); snapshot(drag.part === 'new' ? '修復點' : '調整修復點'); }
  if (k === 'erase') { const pts = erasePts, L = selLayer(); erasePts = null; drag = null; requestRender(false); if (pts && L) runErase(L, pts, ui.erase.size); return; }
  if (k === 'liq') { clearInterval(drag.timer); refreshLayers(); snapshot('液化'); }
  if (k === 'crop') { if (drag.mode === 'rotate') updateCropOpts(); snapshot(drag.mode === 'rotate' ? '拉直' : '裁切'); scheduleHistogram(); }
  drag = null;
}
ov.addEventListener('pointerup', endDrag);
ov.addEventListener('pointercancel', endDrag);

// ---- 觸控手勢：雙指縮放 / 平移、雙擊切換縮放 ----
// 第二根手指放下時，取消第一根手指剛開始的筆畫，改為手勢
function abortDrag() {
  const d = drag;
  if (!d) return;
  const L = selLayer();
  if (d.kind === 'brush' && d.base) { d.m.ctx.putImageData(d.base, 0, 0); touchMask(d.m); }
  else if (d.kind === 'grad' && gradDrag) { gradDrag.m.ctx.putImageData(gradDrag.base, 0, 0); touchMask(gradDrag.m); gradDrag = null; }
  else if (d.kind === 'erase') erasePts = null;
  else if (d.kind === 'liq') { clearInterval(d.timer); if (d.base) { d.f.data.set(d.base); d.f.dirty = true; } }
  else if (d.kind === 'spot' && L && L.spots) {
    if (d.part === 'new') { L.spots.splice(d.i, 1); ui.spotSel = -1; }
    else if (d.orig) Object.assign(L.spots[d.i], d.orig);
  }
  else if (d.kind === 'move' && L) L.tx = { ...d.tx };
  else if (d.kind === 'crop') { doc.geo.crop = { ...d.crop }; doc.geo.angle = d.angle; }
  drag = null;
  requestRender();
}
const touches = new Map();
let gesture = null, ignoreTouch = false, lastTap = null, tapStart = null;
const ovPos = (e) => { const r = ov.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
ov.addEventListener('pointerdown', (e) => {
  if (e.pointerType !== 'touch') return;
  const p = ovPos(e);
  touches.set(e.pointerId, p);
  if (touches.size === 1) { ignoreTouch = false; tapStart = { p, t: performance.now() }; }
  if (touches.size === 2 && doc) {
    abortDrag();
    const [a, b] = [...touches.values()];
    gesture = { d0: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, m0: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], z0: view.zoom, px: view.panX, py: view.panY };
    tapStart = null;
  }
  if (gesture || touches.size > 2 || ignoreTouch) e.stopImmediatePropagation();
}, { capture: true });
ov.addEventListener('pointermove', (e) => {
  if (e.pointerType !== 'touch') return;
  if (touches.has(e.pointerId)) touches.set(e.pointerId, ovPos(e));
  if (gesture && touches.size >= 2) {
    const [a, b] = [...touches.values()];
    const d = Math.hypot(a[0] - b[0], a[1] - b[1]), m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const z = clamp(gesture.z0 * d / gesture.d0, 0.02, 32);
    const ox = (gesture.m0[0] - gesture.px) / gesture.z0, oy = (gesture.m0[1] - gesture.py) / gesture.z0;
    view.zoom = z; view.panX = m[0] - ox * z; view.panY = m[1] - oy * z;
    ui.fitted = false;
    requestRender(false);
  }
  if (gesture || ignoreTouch) e.stopImmediatePropagation();
}, { capture: true });
const touchEnd = (e) => {
  if (e.pointerType !== 'touch') return;
  touches.delete(e.pointerId);
  const wasGesture = !!gesture;
  if (gesture && touches.size < 2) { gesture = null; ignoreTouch = touches.size > 0; }
  if (touches.size === 0) {
    // 雙擊：在符合畫面與放大之間切換（平移 / 移動工具時）
    if (!wasGesture && tapStart && e.type === 'pointerup' && ['hand', 'move'].includes(ui.tool)) {
      const p = ovPos(e), now = performance.now();
      if (now - tapStart.t < 250 && Math.hypot(p[0] - tapStart.p[0], p[1] - tapStart.p[1]) < 10) {
        if (lastTap && now - lastTap.t < 320 && Math.hypot(p[0] - lastTap.p[0], p[1] - lastTap.p[1]) < 40) {
          if (ui.fitted) zoomAt(Math.max(view.zoom * 2.5, 1 / dpr()), p[0], p[1]); else fitView();
          lastTap = null;
        } else lastTap = { p, t: now };
      }
    }
    if (ignoreTouch) { ignoreTouch = false; e.stopImmediatePropagation(); }
    tapStart = null;
  }
  if (wasGesture || ignoreTouch) e.stopImmediatePropagation();
};
ov.addEventListener('pointerup', touchEnd, { capture: true });
ov.addEventListener('pointercancel', touchEnd, { capture: true });
ov.addEventListener('pointerleave', () => { cursorPos = null; if (['brush', 'heal', 'liquify', 'erase'].includes(ui.tool)) requestRender(false); });
ov.addEventListener('dblclick', () => { if (ui.tool === 'crop') setTool('hand'); });

// ---- 圖層座標 ----
function layerFwd(L) {
  const s = sources.get(L.srcId), t = L.tx;
  return M3.mul(M3.T(t.x, t.y), M3.R(t.rot * Math.PI / 180), M3.S(t.scale), M3.T(-s.w / 2, -s.h / 2));
}
// ---- 修復筆刷 ----
function sampleData(s) {
  if (!s.sampleData) s.sampleData = s.sample.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, s.sample.width, s.sample.height);
  return s.sampleData;
}
// 自動找來源：比較邊界環的色差一致性與內部紋理，挑最自然的位置
function autoSource(L, x, y, r) {
  const s = sources.get(L.srcId), d = sampleData(s), k = d.width / s.w;
  const px = (X, Y) => {
    const i = (Math.min(d.height - 1, Math.max(0, Math.round(Y * k))) * d.width + Math.min(d.width - 1, Math.max(0, Math.round(X * k)))) * 4;
    return [d.data[i], d.data[i + 1], d.data[i + 2]];
  };
  const N = 24, ring = [], inner = [];
  for (let i = 0; i < N; i++) { const a = i / N * Math.PI * 2; ring.push([Math.cos(a) * r * 1.1, Math.sin(a) * r * 1.1]); }
  for (let i = 0; i < 12; i++) { const a = i / 12 * Math.PI * 2; inner.push([Math.cos(a) * r * 0.55, Math.sin(a) * r * 0.55]); }
  inner.push([0, 0]);
  const dstRing = ring.map(([ox, oy]) => px(x + ox, y + oy));
  let best = null;
  for (const f of [2.2, 3, 4]) for (let a = 0; a < 16; a++) {
    const ang = a / 16 * Math.PI * 2;
    const cx = x + Math.cos(ang) * r * f, cy = y + Math.sin(ang) * r * f;
    if (cx - r * 1.1 < 0 || cy - r * 1.1 < 0 || cx + r * 1.1 > s.w || cy + r * 1.1 > s.h) continue;
    const diffs = ring.map(([ox, oy], i) => { const q = px(cx + ox, cy + oy), p0 = dstRing[i]; return [p0[0] - q[0], p0[1] - q[1], p0[2] - q[2]]; });
    let cost = 0;
    for (let c = 0; c < 3; c++) { const m = diffs.reduce((acc, v) => acc + v[c], 0) / N; cost += diffs.reduce((acc, v) => acc + (v[c] - m) ** 2, 0) / N; }
    const lum = inner.map(([ox, oy]) => { const q = px(cx + ox, cy + oy); return q[0] * 0.3 + q[1] * 0.59 + q[2] * 0.11; });
    const lm = lum.reduce((a2, v) => a2 + v, 0) / lum.length;
    cost += lum.reduce((a2, v) => a2 + (v - lm) ** 2, 0) / lum.length * 0.6;
    cost *= 1 + (f - 2.2) * 0.08;
    if (!best || cost < best.cost) best = { cost, cx, cy };
  }
  return best ? [best.cx, best.cy] : [clamp(x + r * 2.2, r, s.w - r), y];
}
function hitSpot(L, sx, sy, os) {
  if (!L.spots) return null;
  const F = layerFwd(L);
  for (let i = L.spots.length - 1; i >= 0; i--) {
    const sp = L.spots[i];
    const rs = Math.max(6, sp.r * L.tx.scale * view.zoom);
    const [dx, dy] = docToScreen(...M3.apply(F, ...srcToLayer(L, sp.x, sp.y)), os);
    if (Math.hypot(sx - dx, sy - dy) < rs) return { i, part: 'dst' };
    if (i !== ui.spotSel) continue;
    const [qx, qy] = docToScreen(...M3.apply(F, ...srcToLayer(L, sp.sx, sp.sy)), os);
    if (Math.hypot(sx - qx, sy - qy) < rs) return { i, part: 'src' };
  }
  return null;
}
function deleteSpot() {
  const L = selLayer();
  if (!L || !L.spots || ui.spotSel < 0 || !L.spots[ui.spotSel]) return;
  L.spots.splice(ui.spotSel, 1); ui.spotSel = -1;
  requestRender(); refreshLayers(); snapshot('刪除修復點');
}
// ---- 液化 ----
function liqDab(d, c, delta) {
  const f = d.f, s = d.s, L = selLayer();
  const fw = f.fw, fh = f.fh, D = f.data;
  const R = Math.max(1.5, ui.liq.size / 2 / L.tx.scale * fw / s.w);
  const st = ui.liq.strength / 100, mode = ui.liq.mode;
  const cx = c[0] * fw, cy = c[1] * fh;
  const x0 = Math.max(0, Math.floor(cx - R)), x1 = Math.min(fw - 1, Math.ceil(cx + R));
  const y0 = Math.max(0, Math.floor(cy - R)), y1 = Math.min(fh - 1, Math.ceil(cy + R));
  if (x1 < x0 || y1 < y0) return;
  const old = D.slice();
  const samp = (qx, qy) => {
    qx = clamp(qx - 0.5, 0, fw - 1); qy = clamp(qy - 0.5, 0, fh - 1);
    const ix = Math.min(fw - 2, Math.floor(qx)), iy = Math.min(fh - 2, Math.floor(qy));
    const tx = qx - ix, ty = qy - iy;
    const o00 = (iy * fw + ix) * 2, o10 = o00 + 2, o01 = o00 + fw * 2, o11 = o01 + 2;
    return [
      (old[o00] * (1 - tx) + old[o10] * tx) * (1 - ty) + (old[o01] * (1 - tx) + old[o11] * tx) * ty,
      (old[o00 + 1] * (1 - tx) + old[o10 + 1] * tx) * (1 - ty) + (old[o01 + 1] * (1 - tx) + old[o11 + 1] * tx) * ty,
    ];
  };
  const R2 = R * R;
  for (let j = y0; j <= y1; j++) for (let i = x0; i <= x1; i++) {
    const px = i + 0.5, py = j + 0.5, dx = px - cx, dy = py - cy, d2 = dx * dx + dy * dy;
    if (d2 >= R2) continue;
    const t = 1 - d2 / R2, w = t * t * st;
    const o = (j * fw + i) * 2;
    if (mode === 'push') {
      const [ox, oy] = samp(px - w * delta[0] * fw, py - w * delta[1] * fh);
      D[o] = ox - w * delta[0]; D[o + 1] = oy - w * delta[1];
    } else if (mode === 'bloat' || mode === 'pucker') {
      const k = mode === 'bloat' ? 1 - w * 0.06 : 1 + w * 0.06;
      const qx = cx + dx * k, qy = cy + dy * k;
      const [ox, oy] = samp(qx, qy);
      D[o] = (qx - px) / fw + ox; D[o + 1] = (qy - py) / fh + oy;
    } else {
      D[o] = old[o] * (1 - w * 0.25); D[o + 1] = old[o + 1] * (1 - w * 0.25);
    }
  }
  f.ver = verCounter++; f.dirty = true;
  requestRender();
}

// ---- 筆刷 ----
function dab(m, x, y) {
  const B = ui.brush, k = m.k;
  const r = Math.max(0.5, B.size / 2 * k);
  const cx = x * k, cy = y * k;
  const g = m.ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
  const col = B.mode === 'add' ? '255,255,255' : '0,0,0';
  const a = B.flow / 100 * 0.35;
  const inner = 0.1 + (B.hard / 100) * 0.88;
  g.addColorStop(0, `rgba(${col},${a})`);
  g.addColorStop(inner, `rgba(${col},${a})`);
  g.addColorStop(1, `rgba(${col},0)`);
  m.ctx.fillStyle = g;
  m.ctx.beginPath(); m.ctx.arc(cx, cy, r, 0, Math.PI * 2); m.ctx.fill();
}
function strokeTo(d, p) {
  const step = Math.max(1, ui.brush.size * 0.12);
  const dx = p[0] - d.last[0], dy = p[1] - d.last[1];
  const dist = Math.hypot(dx, dy);
  let t = step - d.carry;
  while (t <= dist) {
    dab(d.m, d.last[0] + dx * t / dist, d.last[1] + dy * t / dist);
    t += step;
  }
  d.carry = dist - (t - step);
  d.last = p;
}
// ---- 漸層遮罩 ----
function paintGradient(gd) {
  const { m } = gd, k = m.k, x = m.ctx, W = m.canvas.width, H = m.canvas.height;
  const [ax, ay] = [gd.a[0] * k, gd.a[1] * k], [bx, by] = [gd.b[0] * k, gd.b[1] * k];
  x.putImageData(gd.base, 0, 0);
  const mode = ui.grad.mode;
  let g;
  if (gd.type === 'rgrad') {
    const R = Math.max(1, Math.hypot(bx - ax, by - ay));
    g = x.createRadialGradient(ax, ay, 0, ax, ay, R);
    g.addColorStop(0, '#fff'); g.addColorStop(0.45, '#fff'); g.addColorStop(1, '#000');
  } else {
    g = x.createLinearGradient(ax, ay, bx, by);
    g.addColorStop(0, '#fff'); g.addColorStop(1, '#000');
  }
  x.globalCompositeOperation = mode === 'add' ? 'lighten' : mode === 'sub' ? 'darken' : 'source-over';
  x.fillStyle = g; x.fillRect(0, 0, W, H);
  x.globalCompositeOperation = 'source-over';
}
// ---- 裁切拖曳 ----
function cropDrag(sx, sy, shift) {
  const g = doc.geo, d = drag;
  const dx = (sx - d.sx) / view.zoom, dy = (sy - d.sy) / view.zoom;
  if (d.mode === 'rotate') {
    const a = Math.atan2(sy - d.cy, sx - d.cx);
    g.angle = clamp(d.angle + (a - d.a0) * 180 / Math.PI, -45, 45);
    refitCrop();
    requestRender(false);
    const r = $('#cropOpts input[type=range]'); if (r) { r.value = g.angle; r.nextSibling.textContent = g.angle.toFixed(1) + '°'; }
    return;
  }
  const o = d.crop;
  let n = { ...o };
  if (d.mode === 'inside') { n.x = o.x + dx; n.y = o.y + dy; }
  else {
    const m = d.mode;
    let x0 = o.x, y0 = o.y, x1 = o.x + o.w, y1 = o.y + o.h;
    if (m.includes('w')) x0 += dx; if (m.includes('e')) x1 += dx;
    if (m.includes('n')) y0 += dy; if (m.includes('s')) y1 += dy;
    const min = 16;
    if (x1 - x0 < min) { if (m.includes('w')) x0 = x1 - min; else x1 = x0 + min; }
    if (y1 - y0 < min) { if (m.includes('n')) y0 = y1 - min; else y1 = y0 + min; }
    n = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    const locked = g.aspect !== 'free' || shift;
    if (locked) {
      const ar = g.aspect !== 'free' ? aspectRatio() : o.w / o.h;
      if (m.length === 2) { // 角落
        const w = Math.max(n.w, n.h * ar), hh = w / ar;
        n.w = w; n.h = hh;
        if (m.includes('w')) n.x = o.x + o.w - w; else n.x = o.x;
        if (m.includes('n')) n.y = o.y + o.h - hh; else n.y = o.y;
      } else if (m === 'n' || m === 's') { n.w = n.h * ar; n.x = o.x + (o.w - n.w) / 2; }
      else { n.h = n.w / ar; n.y = o.y + (o.h - n.h) / 2; }
    }
  }
  // 限制在影像內：在原本與新框之間二分搜尋可行的最大移動量
  const Gi = M3.inv(Geo.forward(g, doc.W, doc.H));
  if (Geo.rectInside(Gi, n, doc.W, doc.H)) g.crop = n;
  else {
    let lo = 0, hi = 1;
    const lerp = (t) => ({ x: o.x + (n.x - o.x) * t, y: o.y + (n.y - o.y) * t, w: o.w + (n.w - o.w) * t, h: o.h + (n.h - o.h) * t });
    if (Geo.rectInside(Gi, o, doc.W, doc.H)) {
      for (let i = 0; i < 20; i++) { const t = (lo + hi) / 2; if (Geo.rectInside(Gi, lerp(t), doc.W, doc.H)) lo = t; else hi = t; }
      g.crop = lerp(lo);
    } else g.crop = n;
  }
  requestRender(false);
}
// ---- 白平衡滴管 ----
function pickWhiteBalance(p) {
  const L = selLayer();
  if (!L) return;
  let rgb = null;
  if (L.type === 'image') {
    const s = sources.get(L.srcId);
    const t = L.tx;
    const fwd = M3.mul(M3.T(t.x, t.y), M3.R(t.rot * Math.PI / 180), M3.S(t.scale), M3.T(-s.w / 2, -s.h / 2));
    const [lx, ly] = layerToSrc(L, ...M3.apply(M3.inv(fwd), p[0], p[1]));
    const k = s.sample.width / s.w;
    const x = Math.round(lx * k), y = Math.round(ly * k);
    if (x < 0 || y < 0 || x >= s.sample.width || y >= s.sample.height) return;
    const d = s.sample.getContext('2d', { willReadFrequently: true }).getImageData(Math.max(0, x - 2), Math.max(0, y - 2), 5, 5).data;
    let R = 0, G = 0, B = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) { R += d[i]; G += d[i + 1]; B += d[i + 2]; n++; }
    rgb = [R / n / 255, G / n / 255, B / n / 255];
  } else {
    const prev = L.adj; L.adj = deep(prev); L.adj.temp = 0; L.adj.tint = 0;
    const a = engine.composite(engineLayers(), doc.W, doc.H, lastScale, {});
    rgb = engine.samplePixel(a, doc.W, doc.H, p[0], p[1]);
    L.adj = prev;
  }
  if (!rgb) return;
  const lin = rgb.map((c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
  const [r, g, b] = lin;
  if (r + g + b < 0.01) return toast('取樣點太暗，請選較亮的灰色區域');
  const t = (b - r) / (0.32 * (r + b));
  const rr = r * (1 + 0.32 * t), bb = b * (1 - 0.32 * t);
  const ti = (1 - ((rr + bb) / 2) / g) / 0.28;
  L.adj.temp = Math.round(clamp(t * 100, -100, 100));
  L.adj.tint = Math.round(clamp(ti * 100, -100, 100));
  refreshAdjust(); requestRender();
  snapshot('白平衡滴管');
  status(`白平衡：色溫 ${L.adj.temp}、色調 ${L.adj.tint}`);
}

// ======================================================================
// 調整面板
// ======================================================================
let sliderRefs = [];
let curveCtl = null;
function buildAdjustPanel() {
  const p = $('#adjPanel');
  p.replaceChildren();
  sliderRefs = [];
  for (const sec of SECTIONS) {
    const tools = h('span', { class: 'sec-tools' });
    if (sec.auto) tools.append(h('button', { onclick: (e) => { e.stopPropagation(); autoTone(); } }, '自動'));
    tools.append(h('button', { title: '重設此區', onclick: (e) => { e.stopPropagation(); resetSection(sec); } }, '重設'));
    const head = h('div', { class: 'sec-h', onclick: () => { box.classList.toggle('closed'); ui.closedSecs[box.classList.contains('closed') ? 'add' : 'delete'](sec.id); } },
      h('span', {}, h('span', { class: 'tw' }, '▾ '), sec.title), tools);
    const body = h('div', { class: 'sec-b' });
    const box = h('div', { class: 'sec' + (ui.closedSecs.has(sec.id) ? ' closed' : '') }, head, body);
    if (sec.items) for (const it of sec.items) {
      if (it === '-') { body.append(h('div', { class: 'sl-sep' })); continue; }
      const [key, label, min, max, step, cls] = it;
      body.append(slider(label, min, max, step, cls, () => curAdj()[key], (v) => (curAdj()[key] = v), () => DEF[key]));
    }
    if (sec.custom === 'curve') body.append(buildCurveEditor());
    if (sec.custom === 'hsl') body.append(buildHSL());
    if (sec.custom === 'lens') body.append(buildLensPanel());
    if (sec.custom === 'smart') body.append(buildSmartPanel());
    p.append(box);
  }
}
const curAdj = () => { const L = selLayer(); return L ? L.adj : DEF; };
function slider(label, min, max, step, cls, get, set, def) {
  const range = h('input', { type: 'range', min, max, step, class: cls || '' });
  const num = h('input', { type: 'number', min, max, step });
  const lab = h('label', { title: '雙擊重設' }, label);
  const row = h('div', { class: 'sl' }, lab, range, num);
  const fmt = (v) => (step < 1 ? (+v).toFixed(2) : Math.round(v));
  const apply = (v, commit) => {
    if (!selLayer()) return;
    v = clamp(+v, min, max);
    set(v);
    range.value = v; num.value = fmt(v);
    row.classList.toggle('changed', Math.abs(v - def()) > 1e-6);
    requestRender();
    if (commit) commitSoon(label);
  };
  range.addEventListener('pointerdown', () => { if (pendingLabel && pendingLabel !== label) flushCommit(); });
  range.addEventListener('input', () => apply(range.value, true));
  num.addEventListener('change', () => apply(num.value, true));
  lab.addEventListener('dblclick', () => apply(def(), true));
  range.addEventListener('dblclick', () => apply(def(), true));
  const ref = { sync: () => { const v = get(); range.value = v; num.value = fmt(v); row.classList.toggle('changed', Math.abs(v - def()) > 1e-6); } };
  sliderRefs.push(ref);
  ref.sync();
  return row;
}
function refreshAdjust() {
  for (const r of sliderRefs) r.sync();
  if (curveCtl) curveCtl.draw();
  if (lensCtl) lensCtl.sync();
  if (smartCtl) smartCtl.sync();
  const L = selLayer();
  const hd = $('#adjHeader');
  if (!L) { hd.replaceChildren(); return; }
  hd.replaceChildren(
    h('span', {}, '調整對象：', h('b', {}, L.name), L.type === 'adjust' ? '（調整圖層：作用於下方，依遮罩範圍）' : ''),
    h('button', { title: '複製調整 (Ctrl+Shift+C)', onclick: copyAdj }, '複製'),
    h('button', { title: '貼上調整 (Ctrl+Shift+V)', onclick: pasteAdj }, '貼上'));
}
function resetSection(sec) {
  const a = curAdj();
  if (sec.items) for (const it of sec.items) if (it !== '-') a[it[0]] = DEF[it[0]];
  if (sec.custom === 'curve') a.curves = deep(DEF.curves);
  if (sec.custom === 'hsl') a.hsl = deep(DEF.hsl);
  if (sec.custom === 'lens') { const L = selLayer(); if (L && L.lens) L.lens = Object.assign({}, LensMod.DEFAULT_LENS, { lensName: L.lens.lensName }); }
  refreshAdjust(); requestRender(); snapshot('重設 ' + sec.title);
}
function resetAll() { const L = selLayer(); if (!L) return; L.adj = defaultAdj(); refreshAdjust(); requestRender(); snapshot('重設調整'); }
function copyAdj() { const L = selLayer(); if (!L) return; ui.clipAdj = deep(L.adj); toast('已複製調整設定'); }
function pasteAdj() { const L = selLayer(); if (!L || !ui.clipAdj) return; L.adj = deep(ui.clipAdj); refreshAdjust(); requestRender(); snapshot('貼上調整'); }

// 自動色調：依原始亮度分佈估算
function autoTone() {
  const L = selLayer(); if (!L) return;
  const saved = L.adj;
  L.adj = defaultAdj();
  const a = engine.composite(engineLayers(), doc.W, doc.H, Math.min(lastScale, 0.5), { prefix: 'au' });
  const c = doc.geo.crop, k = 256 / Math.max(c.w, c.h);
  const Gi = M3.inv(Geo.forward(doc.geo, doc.W, doc.H));
  const px = engine.readOut(a, { W: doc.W, H: doc.H, outW: Math.max(1, Math.round(c.w * k)), outH: Math.max(1, Math.round(c.h * k)), outToDoc: M3.mul(Gi, M3.T(c.x, c.y), M3.S(1 / k)), name: 'auout' });
  ['auA', 'auB', 'auT', 'auout'].forEach((n) => engine.releaseTarget(n));
  const hist = new Uint32Array(256); let n = 0;
  for (let i = 0; i < px.length; i += 4) { if (px[i + 3] < 8) continue; hist[Math.round(px[i] * 0.2126 + px[i + 1] * 0.7152 + px[i + 2] * 0.0722)]++; n++; }
  const pct = (q) => { let s = 0; for (let i = 0; i < 256; i++) { s += hist[i]; if (s >= n * q) return i / 255; } return 1; };
  const lo = pct(0.005), med = pct(0.5), hi = pct(0.995);
  const toLin = (v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  const p95 = pct(0.95);
  let ev = Math.log2(0.18 / Math.max(0.01, toLin(Math.max(med, 0.08)))) * 0.5;
  ev = Math.min(ev, Math.log2(toLin(0.96) / Math.max(0.02, toLin(p95))));  // 避免亮部大量過曝
  ev = clamp(ev, -1.5, 1.5);
  const next = deep(saved);
  Object.assign(next, {
    exposure: +ev.toFixed(2),
    contrast: Math.round(clamp((0.75 - (hi - lo)) * 40, -10, 25)),
    highlights: Math.round(hi > 0.97 ? -45 : hi > 0.9 ? -25 : -5),
    shadows: Math.round(lo < 0.03 ? 30 : lo < 0.08 ? 15 : 0),
    whites: Math.round(clamp((0.97 - hi) * 120, -20, 40)),
    blacks: Math.round(clamp((0.02 - lo) * 250 - 5, -30, 15)),
    vibrance: Math.max(saved.vibrance, 15),
  });
  L.adj = next;
  refreshAdjust(); requestRender(); snapshot('自動色調');
}

// ---- 曲線編輯器 ----
function buildCurveEditor() {
  const cv = h('canvas', { id: 'curveCanvas' });
  const chs = [['rgb', 'RGB'], ['r', '紅'], ['g', '綠'], ['b', '藍']];
  const bar = h('div', { class: 'curve-ch' }, chs.map(([k, n]) => h('button', { 'data-ch': k, class: ui.curveCh === k ? 'on' : '', onclick: (e) => {
    ui.curveCh = k; $$('button', bar).forEach((b) => b.classList.toggle('on', b.dataset.ch === k)); ctl.draw();
  } }, n)));
  const resetBtn = h('button', { onclick: () => { curAdj().curves[ui.curveCh] = ID_CURVE(); ctl.draw(); requestRender(); snapshot('重設曲線'); } }, '重設此色版');
  const presetSel = h('select', { onchange: (e) => {
    const v = e.target.value; if (!v) return;
    const P = { s: [[0, 0], [0.25, 0.18], [0.75, 0.82], [1, 1]], ss: [[0, 0], [0.25, 0.13], [0.75, 0.87], [1, 1]], fade: [[0, 0.1], [0.5, 0.52], [1, 0.95]], lin: ID_CURVE(), inv: [[0, 1], [1, 0]] };
    curAdj().curves[ui.curveCh] = deep(P[v]); e.target.value = ''; ctl.draw(); requestRender(); snapshot('曲線預設');
  } }, h('option', { value: '' }, '曲線預設…'), h('option', { value: 's' }, '中等對比 S 曲線'), h('option', { value: 'ss' }, '強對比 S 曲線'), h('option', { value: 'fade' }, '褪色（提升黑階）'), h('option', { value: 'lin' }, '線性'), h('option', { value: 'inv' }, '負片反轉'));
  const ctl = {
    draw() {
      const d = dpr(), W = cv.clientWidth * d || 280 * d, H = W;
      if (cv.width !== W) { cv.width = W; cv.height = H; }
      const x = cv.getContext('2d');
      x.clearRect(0, 0, W, H);
      const ch = ui.curveCh;
      if (histData && histData.n) {
        const arr = ch === 'rgb' ? histData.l : histData[ch];
        let mx = 1; for (let i = 2; i < 254; i++) mx = Math.max(mx, arr[i]);
        x.beginPath(); x.moveTo(0, H);
        for (let i = 0; i < 256; i++) x.lineTo(i / 255 * W, H - Math.min(1, Math.sqrt(arr[i] / mx)) * H * 0.9);
        x.lineTo(W, H); x.fillStyle = 'rgba(255,255,255,.07)'; x.fill();
      }
      x.strokeStyle = 'rgba(255,255,255,.08)'; x.lineWidth = 1;
      x.beginPath();
      for (let i = 1; i < 4; i++) { x.moveTo(W * i / 4, 0); x.lineTo(W * i / 4, H); x.moveTo(0, H * i / 4); x.lineTo(W, H * i / 4); }
      x.stroke();
      x.strokeStyle = 'rgba(255,255,255,.15)'; x.beginPath(); x.moveTo(0, H); x.lineTo(W, 0); x.stroke();
      const col = { rgb: '#e6e6e6', r: '#ff6a6a', g: '#5ce07a', b: '#6a9aff' }[ch];
      const pts = curAdj().curves[ch];
      const lut = curveLUT(pts);
      x.strokeStyle = col; x.lineWidth = 2 * d; x.beginPath();
      for (let i = 0; i < 256; i++) { const px = i / 255 * W, py = (1 - lut[i]) * H; i ? x.lineTo(px, py) : x.moveTo(px, py); }
      x.stroke();
      for (const [px, py] of pts) {
        x.fillStyle = '#111'; x.strokeStyle = col; x.lineWidth = 1.5 * d;
        x.beginPath(); x.arc(px * W, (1 - py) * H, 4.5 * d, 0, Math.PI * 2); x.fill(); x.stroke();
      }
    },
  };
  curveCtl = ctl;
  let dragI = -1, moved = false;
  const pos = (e) => { const r = cv.getBoundingClientRect(); return [clamp((e.clientX - r.left) / r.width, 0, 1), clamp(1 - (e.clientY - r.top) / r.height, 0, 1), (e.clientY - r.top) / r.height]; };
  cv.addEventListener('pointerdown', (e) => {
    if (!selLayer()) return;
    cv.setPointerCapture(e.pointerId);
    moved = false;
    const [px, py] = pos(e);
    const pts = curAdj().curves[ui.curveCh];
    const r = cv.getBoundingClientRect();
    dragI = pts.findIndex(([x, y]) => Math.hypot((x - px) * r.width, (y - py) * r.height) < 9);
    if (dragI < 0) {
      pts.push([px, py]); pts.sort((a, b) => a[0] - b[0]);
      dragI = pts.findIndex((p) => p[0] === px && p[1] === py);
      moved = true;
      ctl.draw(); requestRender();
    }
  });
  cv.addEventListener('pointermove', (e) => {
    if (dragI < 0) return;
    moved = true;
    const [px, py, rawY] = pos(e);
    const pts = curAdj().curves[ui.curveCh];
    const isEnd = dragI === 0 || dragI === pts.length - 1;
    if (!isEnd && (rawY < -0.12 || rawY > 1.12)) { pts.splice(dragI, 1); dragI = -1; ctl.draw(); requestRender(); return; }
    const lo = dragI > 0 ? pts[dragI - 1][0] + 0.01 : 0, hi = dragI < pts.length - 1 ? pts[dragI + 1][0] - 0.01 : 1;
    pts[dragI] = [clamp(px, lo, hi), py];
    ctl.draw(); requestRender();
  });
  const up = () => { if (moved) snapshot('曲線'); moved = false; dragI = -1; };
  cv.addEventListener('pointerup', up);
  cv.addEventListener('dblclick', (e) => {
    const [px, py] = pos(e);
    const pts = curAdj().curves[ui.curveCh];
    const r = cv.getBoundingClientRect();
    const i = pts.findIndex(([x, y]) => Math.hypot((x - px) * r.width, (y - py) * r.height) < 9);
    if (i > 0 && i < pts.length - 1) { pts.splice(i, 1); ctl.draw(); requestRender(); snapshot('刪除曲線點'); }
  });
  setTimeout(() => ctl.draw(), 0);
  return h('div', { class: 'curve-wrap' }, bar, cv, h('div', { class: 'row', style: 'gap:6px' }, presetSel, resetBtn),
    h('p', { class: 'hint', style: 'margin:0' }, '點擊新增控制點、拖曳調整；雙擊或拖出框外刪除。'));
}
// ---- HSL ----
function buildHSL() {
  const wrap = h('div');
  const tabs = h('div', { class: 'hsl-tabs' });
  const body = h('div', { style: 'display:flex;flex-direction:column;gap:3px' });
  const render = () => {
    tabs.replaceChildren(...[['h', '色相'], ['s', '飽和度'], ['l', '明亮度']].map(([k, n]) => h('button', { class: ui.hslTab === k ? 'on' : '', onclick: () => { ui.hslTab = k; render(); } }, n)));
    const before = sliderRefs.length;
    body.replaceChildren(...HSL_NAMES.map((name, i) => {
      const lab = h('span', {}, h('span', { class: 'swatch', style: `background:${HSL_COLORS[i]}` }), name);
      const row = slider(`HSL ${name}`, -100, 100, 1, '', () => curAdj().hsl[ui.hslTab][i], (v) => (curAdj().hsl[ui.hslTab][i] = v), () => 0);
      row.firstChild.replaceChildren(lab);
      return row;
    }));
    // 移除舊的 HSL 滑桿參照，避免累積
    hslRefs.forEach((r) => { const j = sliderRefs.indexOf(r); if (j >= 0) sliderRefs.splice(j, 1); });
    hslRefs = sliderRefs.slice(sliderRefs.length - 8);
  };
  let hslRefs = [];
  render();
  wrap.append(tabs, body);
  return wrap;
}

// ---- 鏡頭校正面板 ----
let lensCtl = null;
function buildLensPanel() {
  const wrap = h('div', { style: 'display:flex;flex-direction:column;gap:4px' });
  let refs = [];
  const opt = () => { const L = selLayer(); return (L && L.lens) || LensMod.DEFAULT_LENS; };
  const own = () => { const L = selLayer(); if (!L.lens) L.lens = Object.assign({}, LensMod.DEFAULT_LENS); return L.lens; };
  const chk = (label, key, title) => {
    const c = h('input', { type: 'checkbox' });
    c.checked = !!opt()[key];
    c.addEventListener('change', () => { own()[key] = c.checked; requestRender(); snapshot(label); if (key === 'profile') sync(); });
    return h('label', { class: 'row', style: 'gap:6px', title: title || '' }, c, label);
  };
  const sl = (label, key, min, max, def) => slider(label, min, max, 1, '', () => opt()[key], (v) => (own()[key] = v), () => def);
  function render() {
    const L = selLayer();
    if (!L || L.type !== 'image') return [h('p', { class: 'hint' }, '鏡頭校正只用於影像圖層。')];
    const src = sources.get(L.srcId), m = src.meta || {};
    const o = opt();
    const out = [];
    const info = [m.make && m.model ? m.make + ' ' + m.model : '', m.focal ? Math.round(m.focal) + 'mm' : '', m.aperture ? 'f/' + (+m.aperture).toFixed(1) : ''].filter(Boolean).join('・');
    out.push(h('div', { class: 'hint', style: 'margin:0' }, info ? '拍攝資訊：' + info : '此影像沒有相機 / 鏡頭資訊，只能使用手動校正'));
    out.push(chk('啟用鏡頭描述檔校正', 'profile', '依 lensfun 資料庫自動校正變形、色差與暗角'));
    const cam = LensMod.db ? LensMod.findCamera(m.make, m.model) : null;
    const listId = 'lensList';
    let dl = document.getElementById(listId);
    if (!dl) { dl = h('datalist', { id: listId }); document.body.append(dl); }
    dl.replaceChildren(...LensMod.lensList(cam && cam.mount).map((n) => h('option', { value: n })));
    const inp = h('input', { type: 'text', list: listId, value: o.lensName || '', placeholder: m.lens ? m.lens + '（未找到描述檔）' : '搜尋鏡頭型號…' });
    inp.addEventListener('change', () => {
      const lens = LensMod.lensByName(inp.value);
      if (!lens) { toast('資料庫中沒有這支鏡頭'); inp.value = o.lensName || ''; return; }
      const lo = own(); lo.lensName = lens.n; lo.profile = true;
      requestRender(); snapshot('選擇鏡頭'); sync();
    });
    out.push(h('div', { class: 'row' }, h('span', {}, '鏡頭'), inp));
    const M = lensModel(L, src);
    if (o.profile) {
      let msg;
      if (!o.lensName) msg = '請選擇鏡頭';
      else if (!m.focal) msg = '缺少焦距資訊，無法套用描述檔';
      else if (M && M.lens) msg = '已套用：' + [M.dModel ? '變形' : '', M.tca ? '色差' : '', M.vigOn ? '暗角' : ''].filter(Boolean).join('・') + (M.scale < 0.999 ? `（自動放大 ${(1 / M.scale * 100).toFixed(1)}%）` : '');
      else msg = '描述檔載入中…';
      out.push(h('div', { class: 'hint', style: 'margin:0;color:var(--accent2)' }, msg));
      out.push(sl('變形校正', 'dist', 0, 200, 100), sl('暗角校正', 'vig', 0, 200, 100), chk('色差校正', 'ca'));
    }
    out.push(h('div', { class: 'sub-title' }, '手動校正'));
    out.push(sl('變形', 'mDist', -100, 100, 0), sl('暗角', 'mVig', -100, 100, 0), sl('暗角中點', 'mVigMid', 0, 100, 50),
      sl('紅 / 青邊', 'caR', -100, 100, 0), sl('藍 / 黃邊', 'caB', -100, 100, 0));
    out.push(chk('限制裁切（自動放大，避免黑邊）', 'constrain'));
    return out;
  }
  function sync() {
    refs.forEach((r) => { const j = sliderRefs.indexOf(r); if (j >= 0) sliderRefs.splice(j, 1); });
    const before = sliderRefs.length;
    wrap.replaceChildren(...render());
    refs = sliderRefs.slice(before);
  }
  lensCtl = { sync };
  sync();
  LensMod.loadDB().then(() => sync());
  return wrap;
}

// ---- AI 選取主體 / 背景 ----
let currentPM = null;
function progressModal(title, indeterminate) {
  const bar = h('div');
  const txt = h('div', { class: 'hint', style: 'margin:0' }, indeterminate ? '請稍候…' : '');
  const prog = h('div', { class: 'progress' + (indeterminate ? ' indet' : '') }, bar);
  $('#modalRoot').replaceChildren(h('div', { class: 'backdrop' }, h('div', { class: 'modal' }, h('h2', {}, title), h('div', { class: 'mb' }, prog, txt))));
  const pm = {
    set(f, t) { bar.style.width = Math.round(clamp(f, 0, 1) * 100) + '%'; if (t) txt.textContent = t; },
    text(t) { txt.textContent = t; },
    close() { if (currentPM === pm) currentPM = null; $('#modalRoot').replaceChildren(); },
  };
  currentPM = pm;
  return pm;
}
if (api.onAiProgress) api.onAiProgress((p) => { if (currentPM) currentPM.set(p.got / p.total, `${(p.got / 1048576).toFixed(0)} / ${(p.total / 1048576).toFixed(0)} MB`); });

const MODEL_INFO = {
  isnet: ['主體分割模型（ISNet）', 170, 'AI 選取主體 / 背景'],
  lama: ['影像修補模型（LaMa）', 88, 'AI 消除'],
  faceparse: ['臉部分割模型', 51, 'AI 人像美化'],
};
async function ensureModel(name) {
  if (!api.aiModelStatus) { toast('AI 功能需要桌面版'); return false; }
  if (!MODEL_INFO[name]) return true; // 內建模型
  const st = await api.aiModelStatus(name);
  if (st.exists) return true;
  const [label, mb, feature] = MODEL_INFO[name];
  const ok = await modal('下載 AI 模型', [
    h('p', {}, `第一次使用「${feature}」需要下載${label}，約 ${mb} MB。`),
    h('p', { class: 'hint' }, api.isDesktop ? '模型會存在電腦裡，之後離線也能使用。' : '模型會存在這個瀏覽器裡，之後離線也能使用（建議連 Wi-Fi 下載）。'),
  ], [{ label: '取消', ret: false }, { label: '下載', primary: true, ret: true }]);
  if (!ok) return false;
  const pm = progressModal('下載' + label + '…');
  try { await api.aiDownloadModel(name); return true; }
  catch (e) { toast('下載失敗：' + e.message); return false; }
  finally { pm.close(); }
}
const ensureAIModel = () => ensureModel('isnet');

async function aiSelect(invert) {
  const L = selLayer();
  if (!L) return;
  flushCommit();
  if (!(await ensureAIModel())) return;
  const pm = progressModal(invert ? 'AI 選取背景' : 'AI 選取主體', true);
  pm.text('載入模型…');
  const t0 = performance.now();
  try {
    await LumenAI.getSession();
    pm.text('分析影像中…');
    await new Promise((r) => setTimeout(r, 30));
    const { W, H } = doc;
    const idx = doc.layers.findIndex((l) => l.id === L.id);
    const all = engineLayers();
    const layers = all.slice(0, L.type === 'image' ? idx + 1 : idx).map((x, i) => (i === idx ? Object.assign({}, x, { maskTex: null, opacity: 100, blend: 'normal', visible: true }) : x));
    if (!layers.length) throw new Error('下方沒有可分析的影像');
    const S = LumenAI.SIZE;
    let a = engine.composite(layers, W, H, Math.min(1, 1400 / Math.max(W, H)), { prefix: 'ai' });
    const px = engine.readOut(a, { W, H, outW: S, outH: S, outToDoc: M3.S(W / S, H / S), name: 'aiout' });
    const k = Math.min(1, 2048 / Math.max(W, H));
    const gw = Math.max(1, Math.round(W * k)), gh = Math.max(1, Math.round(H * k));
    a = engine.composite(layers, W, H, k, { prefix: 'ai' });
    const gpx = engine.readOut(a, { W, H, outW: gw, outH: gh, outToDoc: M3.S(W / gw, H / gh), name: 'aiguide' });
    ['aiA', 'aiB', 'aiT', 'aiout', 'aiguide'].forEach((n) => engine.releaseTarget(n));
    needComposite = true;

    const prob = await LumenAI.segment(px);
    pm.text('細修邊緣…');
    await new Promise((r) => setTimeout(r, 10));
    // 機率圖放大到導引解析度
    const pc = h('canvas', { width: S, height: S });
    const pid = pc.getContext('2d').createImageData(S, S);
    for (let i = 0; i < S * S; i++) { const v = prob[i] * 255; pid.data[i * 4] = pid.data[i * 4 + 1] = pid.data[i * 4 + 2] = v; pid.data[i * 4 + 3] = 255; }
    pc.getContext('2d').putImageData(pid, 0, 0);
    const uc = h('canvas', { width: gw, height: gh });
    const ux = uc.getContext('2d', { willReadFrequently: true });
    ux.imageSmoothingQuality = 'high';
    ux.drawImage(pc, 0, 0, gw, gh);
    const ud = ux.getImageData(0, 0, gw, gh);
    const n = gw * gh, P = new Float32Array(n), I = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      P[i] = ud.data[i * 4] / 255;
      I[i] = (gpx[i * 4] * 0.299 + gpx[i * 4 + 1] * 0.587 + gpx[i * 4 + 2] * 0.114) / 255;
    }
    const q = LumenAI.guidedFilter(I, P, gw, gh, Math.max(2, Math.round(Math.max(gw, gh) / 400)), 2e-3);
    for (let i = 0; i < n; i++) {
      let v = clamp((q[i] - 0.06) / 0.88, 0, 1);
      if (invert) v = 1 - v;
      const b = Math.round(v * 255);
      ud.data[i * 4] = ud.data[i * 4 + 1] = ud.data[i * 4 + 2] = b; ud.data[i * 4 + 3] = 255;
    }
    ux.putImageData(ud, 0, 0);
    L.hasMask = true;
    const m = ensureMask(L);
    m.ctx.save();
    m.ctx.globalCompositeOperation = 'copy';
    m.ctx.imageSmoothingQuality = 'high';
    m.ctx.drawImage(uc, 0, 0, m.canvas.width, m.canvas.height);
    m.ctx.restore();
    touchMask(m);
    refreshLayers();
    snapshot(invert ? 'AI 選取背景' : 'AI 選取主體');
    const sec = ((performance.now() - t0) / 1000).toFixed(1);
    toast(L.type === 'image' && !invert ? `已去背（${LumenAI.backend}，${sec} 秒）— 可用遮罩筆刷修補邊緣` : `已完成 AI 選取（${LumenAI.backend}，${sec} 秒）`);
  } catch (e) {
    console.error(e);
    toast('AI 選取失敗：' + e.message);
  } finally {
    pm.close();
    requestRender();
  }
}

// ======================================================================
// 智慧修圖：衍生來源（AI 修改後的像素）管理
// ======================================================================
const tick = () => new Promise((r) => setTimeout(r, 0));
function ensureTex(s) {
  if (!s || s.tex) return;
  if (s.derived) {
    const root = sources.get(s.derived.base);
    ensureTex(root);
    s.tex = engine.createDerived(root.tex, s.w, s.h, s.derived.patches);
  } else if (s.pixels) {
    s.tex = engine.createSourceFromU16(s.w, s.h, s.pixels.data, 4);
  }
}
function rootSourceId(id) {
  let s = sources.get(id);
  while (s && s.derived) { id = s.derived.base; s = sources.get(id); }
  return id;
}
function sampleFromTex(s) {
  const k = Math.min(1, 1024 / Math.max(s.w, s.h));
  const ow = Math.max(1, Math.round(s.w * k)), oh = Math.max(1, Math.round(s.h * k));
  const f = engine.readRegion(s.tex, s.w, s.h, 0, 0, s.w, s.h, ow, oh);
  const c = h('canvas', { width: ow, height: oh });
  const x = c.getContext('2d', { willReadFrequently: true });
  const id = x.createImageData(ow, oh);
  for (let i = 0; i < f.length; i += 4) { id.data[i] = f[i] * 255; id.data[i + 1] = f[i + 1] * 255; id.data[i + 2] = f[i + 2] * 255; id.data[i + 3] = 255; }
  x.putImageData(id, 0, 0);
  s.sample = c; s.thumb = makeThumb(c, 72); s.sampleData = null;
}
let patchSeq = 1;
// Float32 RGBA（0–1）→ 修補塊（Uint16 RGBA）
function makePatch(x, y, w, h, f32) {
  const d = new Uint16Array(w * h * 4);
  for (let i = 0; i < d.length; i++) { const v = f32[i]; d[i] = v <= 0 ? 0 : v >= 1 ? 65535 : Math.round(v * 65535); }
  return { pid: 'p' + (patchSeq++).toString(36) + Date.now().toString(36), x, y, w, h, data: d };
}
function makeDerived(baseId, newPatches) {
  const b = sources.get(baseId);
  ensureTex(b);
  const root = b.derived ? b.derived.base : baseId;
  const patches = (b.derived ? b.derived.patches : []).concat(newPatches);
  const s = { tex: engine.createDerived(b.tex, b.w, b.h, newPatches), w: b.w, h: b.h, float: true, meta: b.meta, name: b.name, raw: b.raw, derived: { base: root, patches } };
  sampleFromTex(s);
  const id = nid('s');
  sources.set(id, s);
  return id;
}
// GPU 記憶體回收：目前沒用到的衍生來源先釋放貼圖（需要時會從修補塊重建）
function gcSources() {
  const used = new Set(doc.layers.filter((l) => l.type === 'image').map((l) => l.srcId));
  for (const [id, s] of sources) if (s.derived && s.tex && !used.has(id)) { engine.deleteTex(s.tex); s.tex = null; }
}
function applyDerived(L, newId, label) {
  L.srcId = newId;
  refreshLayers(); refreshAdjust(); requestRender();
  snapshot(label);
  gcSources();
}
function revertSource() {
  const L = selLayer();
  if (!L || L.type !== 'image') return;
  const root = rootSourceId(L.srcId);
  if (root === L.srcId) return toast('這個圖層沒有 AI 修改');
  applyDerived(L, root, '還原原始影像');
}
// 讀取圖層來源的區塊（來源像素座標，1:1 或縮放）
function readSrc(s, x, y, w, h, ow = w, oh = h) { ensureTex(s); return engine.readRegion(s.tex, s.w, s.h, x, y, w, h, ow, oh); }
function needImageLayer() {
  const L = selLayer();
  if (!L || L.type !== 'image') { toast('請先在圖層面板選取影像圖層'); return null; }
  return L;
}
// 雜訊估計（Immerkær 1996），回傳 0–255 尺度的 σ
function estimateNoise(s) {
  const T = Math.min(384, s.w - 2, s.h - 2);
  const spots = [[0.5, 0.5], [0.3, 0.35], [0.7, 0.65]];
  const est = [];
  for (const [fx, fy] of spots) {
    const x = Math.round(s.w * fx - T / 2), y = Math.round(s.h * fy - T / 2);
    const f = readSrc(s, Math.max(0, x), Math.max(0, y), T, T);
    const L = new Float32Array(T * T);
    for (let i = 0; i < T * T; i++) L[i] = (f[i * 4] * 0.299 + f[i * 4 + 1] * 0.587 + f[i * 4 + 2] * 0.114) * 255;
    let sum = 0;
    for (let j = 1; j < T - 1; j++) for (let i = 1; i < T - 1; i++) {
      const o = j * T + i;
      const v = L[o - T - 1] - 2 * L[o - T] + L[o - T + 1] - 2 * L[o - 1] + 4 * L[o] - 2 * L[o + 1] + L[o + T - 1] - 2 * L[o + T] + L[o + T + 1];
      sum += Math.abs(v);
    }
    est.push(sum * Math.sqrt(Math.PI / 2) / (6 * (T - 2) * (T - 2)));
  }
  est.sort((a, b) => a - b);
  return est[0]; // 取最小值，避免把細節誤判成雜訊
}

// ======================================================================
// 一鍵智慧調整
// ======================================================================
function smartAnalyze(L) {
  const saved = L.adj;
  L.adj = defaultAdj();
  const a = engine.composite(engineLayers(), doc.W, doc.H, Math.min(lastScale || 0.5, 0.5), { prefix: 'sm' });
  const c = doc.geo.crop, k = 480 / Math.max(c.w, c.h);
  const Gi = M3.inv(Geo.forward(doc.geo, doc.W, doc.H));
  const ow = Math.max(1, Math.round(c.w * k)), oh = Math.max(1, Math.round(c.h * k));
  const px = engine.readOut(a, { W: doc.W, H: doc.H, outW: ow, outH: oh, outToDoc: M3.mul(Gi, M3.T(c.x, c.y), M3.S(1 / k)), name: 'smout' });
  ['smA', 'smB', 'smT', 'smout'].forEach((n) => engine.releaseTarget(n));
  L.adj = saved;
  needComposite = true;
  const toLin = (v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  const hist = new Uint32Array(256);
  let n = 0, sumL = 0, sumL2 = 0, sumSat = 0;
  const wbC = [];
  for (let i = 0; i < px.length; i += 4) {
    if (px[i + 3] < 8) continue;
    const r = px[i] / 255, g = px[i + 1] / 255, b = px[i + 2] / 255;
    const Lp = r * 0.2126 + g * 0.7152 + b * 0.0722;
    hist[Math.round(Lp * 255)]++; n++; sumL += Lp; sumL2 += Lp * Lp;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    const sat = mx > 0 ? (mx - mn) / mx : 0;
    sumSat += sat;
    if (Lp > 0.3 && Lp < 0.97 && sat < 0.25) wbC.push([Lp, toLin(r), toLin(g), toLin(b)]);
  }
  if (!n) return null;
  // 暗通道（霧度）：8×8 區塊內 RGB 最小值的平均
  let dc = 0, dcn = 0;
  for (let by = 0; by + 8 <= oh; by += 8) for (let bx = 0; bx + 8 <= ow; bx += 8) {
    let m = 1;
    for (let y = by; y < by + 8; y++) for (let x = bx; x < bx + 8; x++) { const o = (y * ow + x) * 4; m = Math.min(m, px[o] / 255, px[o + 1] / 255, px[o + 2] / 255); }
    dc += m; dcn++;
  }
  dc = dcn ? dc / dcn : 0;
  const pct = (q) => { let s2 = 0; for (let i = 0; i < 256; i++) { s2 += hist[i]; if (s2 >= n * q) return i / 255; } return 1; };
  const lo = pct(0.005), med = pct(0.5), hi = pct(0.995), p95 = pct(0.95);
  const mean = sumL / n, std = Math.sqrt(Math.max(0, sumL2 / n - mean * mean)), satM = sumSat / n;
  const out = {}, notes = [];
  // 白平衡（灰色世界，只取低飽和中間調，並保留部分原始氛圍）
  // 白平衡：只看「亮的中性色」（白牆、白杯、雲），取最亮的兩成；找不到就保留原本氛圍
  wbC.sort((a2, b2) => b2[0] - a2[0]);
  const top = wbC.slice(0, Math.max(1, Math.floor(wbC.length * 0.2)));
  if (wbC.length > n * 0.01) {
    let r = 0, g = 0, b = 0;
    for (const q of top) { r += q[1]; g += q[2]; b += q[3]; }
    r /= top.length; g /= top.length; b /= top.length;
    const t = (b - r) / (0.32 * (r + b));
    const rr = r * (1 + 0.32 * t), bb = b * (1 - 0.32 * t);
    const ti = (1 - ((rr + bb) / 2) / g) / 0.28;
    out.temp = Math.round(clamp(t * 100 * 0.6, -35, 35));
    out.tint = Math.round(clamp(ti * 100 * 0.6, -25, 25));
    if (Math.abs(out.temp) > 4 || Math.abs(out.tint) > 4) notes.push('白平衡');
  }
  // 曝光與色階
  let ev = Math.log2(0.18 / Math.max(0.01, toLin(Math.max(med, 0.06)))) * 0.5;
  ev = Math.min(ev, Math.log2(toLin(0.96) / Math.max(0.02, toLin(p95))));
  out.exposure = +clamp(ev, -1.5, 1.5).toFixed(2);
  if (Math.abs(out.exposure) > 0.1) notes.push('曝光');
  out.highlights = Math.round(hi > 0.97 ? -50 : hi > 0.9 ? -25 : -8);
  out.shadows = Math.round(lo < 0.03 ? 35 : lo < 0.08 ? 18 : 5);
  out.whites = Math.round(clamp((0.97 - hi) * 120, -15, 35));
  out.blacks = Math.round(clamp((0.02 - lo) * 250 - 5, -25, 15));
  out.contrast = Math.round(clamp((0.2 - std) * 150, -10, 25));
  notes.push('亮部 / 陰影');
  // 霧度
  if (dc > 0.22) { out.dehaze = Math.round(clamp((dc - 0.22) * 140, 0, 35)); notes.push('去朦朧'); }
  // 色彩
  out.vibrance = Math.round(clamp((0.38 - satM) * 110, 0, 35));
  if (out.vibrance > 5) notes.push('色彩');
  out.clarity = 10;
  // 細節：依雜訊量決定降噪與銳化
  if (L.type === 'image') {
    const sigma = estimateNoise(sources.get(L.srcId));
    out.noise = Math.round(clamp((sigma - 1.5) * 9, 0, 60));
    out.sharpen = Math.round(clamp(30 - sigma * 2.5, 8, 30));
    if (out.noise > 10) notes.push('降噪');
  }
  return { adj: out, notes };
}
function smartApply(fromUI) {
  const L = selLayer();
  if (!L) return;
  flushCommit();
  const r = smartAnalyze(L);
  if (!r) return toast('無法分析這張影像');
  const prev = ui.smart && ui.smart.layerId === L.id ? ui.smart : null;
  const base = deep(L.adj);
  if (prev) for (const k of Object.keys(prev.target)) base[k] = prev.base[k];
  ui.smart = { layerId: L.id, base, target: r.adj, amount: 100 };
  smartSetAmount(100);
  snapshot('一鍵智慧調整');
  if (lensCtl) lensCtl.sync();
  if (smartCtl) smartCtl.sync();
  if (fromUI !== false) toast('智慧調整：' + r.notes.join('、'));
}
function smartSetAmount(v) {
  const L = selLayer(), S = ui.smart;
  if (!L || !S || S.layerId !== L.id) return;
  S.amount = v;
  const t = v / 100;
  for (const [k, val] of Object.entries(S.target)) L.adj[k] = +(S.base[k] + (val - DEF[k]) * t).toFixed(k === 'exposure' ? 2 : 0);
  refreshAdjust(); requestRender();
}

// ======================================================================
// AI 消除
// ======================================================================
let erasePts = null;
async function runErase(L, docPts, sizeDoc) {
  const s = sources.get(L.srcId);
  const Fi = M3.inv(layerFwd(L));
  const pts = docPts.map((p) => layerToSrc(L, ...M3.apply(Fi, p[0], p[1])));
  const r = Math.max(2, sizeDoc / 2 / L.tx.scale);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  x0 = Math.max(0, Math.floor(x0 - r - 6)); y0 = Math.max(0, Math.floor(y0 - r - 6));
  x1 = Math.min(s.w, Math.ceil(x1 + r + 6)); y1 = Math.min(s.h, Math.ceil(y1 + r + 6));
  if (x1 <= x0 || y1 <= y0) return;
  if (!(await ensureModel('lama'))) return;
  const pm = progressModal('AI 消除', true);
  try {
    pm.text('載入模型…');
    await LumenAI.getSession('lama');
    pm.text('分析周圍內容並補上…');
    await tick();
    // 取周圍足夠的上下文（遮罩約占 40%）
    const bw = x1 - x0, bh = y1 - y0;
    let side = Math.max(bw, bh) * 2.2, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    side = Math.max(side, Math.min(256, Math.max(s.w, s.h)));
    const rw = Math.round(Math.min(side, s.w)), rh = Math.round(Math.min(side, s.h));
    const rx = Math.round(clamp(cx - rw / 2, 0, s.w - rw)), ry = Math.round(clamp(cy - rh / 2, 0, s.h - rh));
    const N = 512;
    const img = readSrc(s, rx, ry, rw, rh, N, N);
    // 遮罩（512 解析度，略為擴張）
    const mc = h('canvas', { width: N, height: N });
    const mx = mc.getContext('2d', { willReadFrequently: true });
    const strokeOn = (ctx, sx, sy, ox, oy, lw) => {
      ctx.strokeStyle = '#fff'; ctx.fillStyle = '#fff'; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.lineWidth = lw;
      ctx.beginPath();
      pts.forEach(([x, y], i) => { const X = (x - ox) * sx, Y = (y - oy) * sy; i ? ctx.lineTo(X, Y) : ctx.moveTo(X, Y); });
      if (pts.length === 1) { ctx.arc((pts[0][0] - ox) * sx, (pts[0][1] - oy) * sy, lw / 2, 0, Math.PI * 2); ctx.fill(); } else ctx.stroke();
    };
    strokeOn(mx, N / rw, N / rh, rx, ry, 2 * r * N / Math.max(rw, rh) + 8);
    const md = mx.getImageData(0, 0, N, N).data;
    const x = new Float32Array(3 * N * N), m = new Float32Array(N * N);
    for (let i = 0; i < N * N; i++) {
      x[i] = img[i * 4]; x[N * N + i] = img[i * 4 + 1]; x[2 * N * N + i] = img[i * 4 + 2];
      m[i] = md[i * 4] > 20 ? 1 : 0;
    }
    const o = (await LumenAI.run('lama', { image: [x, [1, 3, N, N]], mask: [m, [1, 1, N, N]] }))._first.data;
    pm.text('合成結果…');
    await tick();
    // 原解析度合成：只替換塗抹範圍（邊緣羽化）
    const pw = x1 - x0, ph = y1 - y0;
    const orig = readSrc(s, x0, y0, pw, ph);
    const fc = h('canvas', { width: pw, height: ph });
    const fx = fc.getContext('2d', { willReadFrequently: true });
    fx.filter = `blur(${Math.max(1, r * 0.12)}px)`;
    strokeOn(fx, 1, 1, x0, y0, 2 * r + 2);
    const fd = fx.getImageData(0, 0, pw, ph).data;
    const sx = N / rw, sy = N / rh;
    for (let j = 0; j < ph; j++) for (let i = 0; i < pw; i++) {
      const a = fd[(j * pw + i) * 4] / 255;
      if (a <= 0) continue;
      // LaMa 輸出雙線性取樣
      const u = clamp((x0 + i + 0.5 - rx) * sx - 0.5, 0, N - 1), v = clamp((y0 + j + 0.5 - ry) * sy - 0.5, 0, N - 1);
      const iu = Math.min(N - 2, Math.floor(u)), iv = Math.min(N - 2, Math.floor(v)), tu = u - iu, tv = v - iv;
      const q = (j * pw + i) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const P = ch * N * N, k00 = P + iv * N + iu;
        const val = ((o[k00] * (1 - tu) + o[k00 + 1] * tu) * (1 - tv) + (o[k00 + N] * (1 - tu) + o[k00 + N + 1] * tu) * tv) / 255;
        orig[q + ch] = orig[q + ch] * (1 - a) + clamp(val, 0, 1) * a;
      }
    }
    const id = makeDerived(L.srcId, [makePatch(x0, y0, pw, ph, orig)]);
    applyDerived(L, id, 'AI 消除');
  } catch (e) { console.error(e); toast('AI 消除失敗：' + e.message); }
  finally { pm.close(); }
}

// ======================================================================
// AI 人像美化
// ======================================================================
async function detectFaces(s) {
  const S = 640, k = S / Math.max(s.w, s.h);
  const fw = Math.max(1, Math.round(s.w * k)), fh = Math.max(1, Math.round(s.h * k));
  const f = readSrc(s, 0, 0, s.w, s.h, fw, fh);
  const x = new Float32Array(3 * S * S);
  for (let j = 0; j < fh; j++) for (let i = 0; i < fw; i++) {
    const o = (j * fw + i) * 4, p = j * S + i;
    x[p] = f[o + 2] * 255; x[S * S + p] = f[o + 1] * 255; x[2 * S * S + p] = f[o] * 255; // BGR
  }
  const out = await LumenAI.run('yunet', { input: [x, [1, 3, S, S]] });
  const faces = [];
  for (const st of [8, 16, 32]) {
    const cols = S / st, cls = out['cls_' + st].data, obj = out['obj_' + st].data, bb = out['bbox_' + st].data, kp = out['kps_' + st].data;
    for (let i = 0; i < cls.length; i++) {
      const sc = Math.sqrt(clamp(cls[i], 0, 1) * clamp(obj[i], 0, 1));
      if (sc < 0.6) continue;
      const r = Math.floor(i / cols), c = i % cols;
      const cx = (c + bb[i * 4]) * st, cy = (r + bb[i * 4 + 1]) * st, w = Math.exp(bb[i * 4 + 2]) * st, hh = Math.exp(bb[i * 4 + 3]) * st;
      const kps = [];
      for (let j = 0; j < 5; j++) kps.push([(kp[i * 10 + 2 * j] + c) * st / k, (kp[i * 10 + 2 * j + 1] + r) * st / k]);
      faces.push({ score: sc, x: (cx - w / 2) / k, y: (cy - hh / 2) / k, w: w / k, h: hh / k, kps });
    }
  }
  faces.sort((a, b) => b.score - a.score);
  const keep = [];
  const iou = (a, b) => {
    const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)), iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    const I = ix * iy; return I / (a.w * a.h + b.w * b.h - I);
  };
  for (const f2 of faces) if (keep.every((k2) => iou(k2, f2) < 0.3)) keep.push(f2);
  return keep;
}
function blurMask(m, w, h, r, passes = 2) {
  const tmp = new Float32Array(w * h);
  let src = m;
  for (let p = 0; p < passes; p++) src = LumenAI.boxFilter(src, w, h, r, new Float32Array(w * h), tmp);
  return src;
}
async function beautifyFace(s, face, o) {
  // 取臉部周圍區域
  const side = Math.max(face.w, face.h) * 2.0;
  const cx = face.x + face.w / 2, cy = face.y + face.h * 0.45;
  const rw = Math.round(Math.min(side, s.w)), rh = Math.round(Math.min(side, s.h));
  const rx = Math.round(clamp(cx - rw / 2, 0, s.w - rw)), ry = Math.round(clamp(cy - rh / 2, 0, s.h - rh));
  // 臉部分割（512×512）
  const N = 512;
  const pimg = readSrc(s, rx, ry, rw, rh, N, N);
  const MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];
  const px = new Float32Array(3 * N * N);
  for (let i = 0; i < N * N; i++) for (let c = 0; c < 3; c++) px[c * N * N + i] = (pimg[i * 4 + c] - MEAN[c]) / STD[c];
  const logits = (await LumenAI.run('faceparse', { input: [px, [1, 3, N, N]] }))._first;
  const C = logits.dims[1], LH = logits.dims[2], LW = logits.dims[3], ld = logits.data;
  const lab = new Uint8Array(LW * LH);
  for (let i = 0; i < LW * LH; i++) { let b = 0, bv = -Infinity; for (let c = 0; c < C; c++) { const v = ld[c * LW * LH + i]; if (v > bv) { bv = v; b = c; } } lab[i] = b; }
  // 處理解析度
  const kp = Math.min(1, 1400 / Math.max(rw, rh));
  const pw = Math.max(8, Math.round(rw * kp)), ph = Math.max(8, Math.round(rh * kp));
  const img = readSrc(s, rx, ry, rw, rh, pw, ph);
  const n = pw * ph;
  const skin = new Float32Array(n), eyes = new Float32Array(n), teeth = new Float32Array(n);
  const faceW = face.w * kp;
  const eyeR = face.w * 0.11 * kp;
  const eyePts = face.kps.slice(0, 2).map(([x, y]) => [(x - rx) * kp, (y - ry) * kp]);
  const R = new Float32Array(n), G = new Float32Array(n), B = new Float32Array(n), Lm = new Float32Array(n);
  for (let j = 0; j < ph; j++) for (let i = 0; i < pw; i++) {
    const p = j * pw + i;
    const l = lab[Math.min(LH - 1, Math.floor(j / ph * LH)) * LW + Math.min(LW - 1, Math.floor(i / pw * LW))];
    R[p] = img[p * 4]; G[p] = img[p * 4 + 1]; B[p] = img[p * 4 + 2];
    Lm[p] = R[p] * 0.299 + G[p] * 0.587 + B[p] * 0.114;
    if (l === 1 || l === 10 || l === 14) skin[p] = 1;
    if (l === 4 || l === 5 || l === 6) for (const [ex, ey] of eyePts) if ((i - ex) ** 2 + (j - ey) ** 2 < eyeR * eyeR) eyes[p] = 1;
    if (l === 11 && Lm[p] > 0.3) teeth[p] = 1;
  }
  const fr = Math.max(1, Math.round(faceW / 120));
  const skinF = blurMask(skin, pw, ph, fr), eyesF = blurMask(eyes, pw, ph, Math.max(1, Math.round(eyeR / 5))), teethF = blurMask(teeth, pw, ph, Math.max(1, Math.round(faceW / 200)));
  const oR = R.slice(), oG = G.slice(), oB = B.slice();
  // 1) 去瑕疵：比周圍暗的小點拉回局部平均亮度
  if (o.blemish > 0) {
    const rb = Math.max(2, Math.round(faceW / 30));
    // 只在皮膚範圍內求局部平均色（避免把眉毛、鏡框的顏色帶進來）
    const wS = new Float32Array(n), wR = new Float32Array(n), wG = new Float32Array(n), wB = new Float32Array(n);
    for (let p = 0; p < n; p++) { wS[p] = skin[p]; wR[p] = R[p] * skin[p]; wG[p] = G[p] * skin[p]; wB[p] = B[p] * skin[p]; }
    const bS = blurMask(wS, pw, ph, rb, 2), bR = blurMask(wR, pw, ph, rb, 2), bG = blurMask(wG, pw, ph, rb, 2), bB = blurMask(wB, pw, ph, rb, 2);
    for (let p = 0; p < n; p++) {
      if (skinF[p] <= 0 || bS[p] < 0.05) continue;
      const mR = bR[p] / bS[p], mG = bG[p] / bS[p], mB = bB[p] / bS[p];
      const d = (mR * 0.299 + mG * 0.587 + mB * 0.114) - Lm[p];
      const w = clamp((d - 0.01) / 0.04, 0, 1) * skinF[p] * Math.min(1, o.blemish * 1.3);
      if (w <= 0) continue;
      // 保留一點原本的細紋理，避免變成色塊
      const tR = mR + (R[p] - mR) * 0.25, tG = mG + (G[p] - mG) * 0.25, tB = mB + (B[p] - mB) * 0.25;
      oR[p] += (tR - oR[p]) * w; oG[p] += (tG - oG[p]) * w; oB[p] += (tB - oB[p]) * w;
    }
  }
  // 2) 磨皮：以亮度為導引的邊緣保留平滑，保留部分紋理
  if (o.smooth > 0) {
    const r = Math.max(2, Math.round(faceW / 22)), eps = 0.002 + 0.03 * o.smooth * o.smooth;
    const L2 = new Float32Array(n);
    for (let p = 0; p < n; p++) L2[p] = oR[p] * 0.299 + oG[p] * 0.587 + oB[p] * 0.114;
    const qR = LumenAI.guidedFilter(L2, oR, pw, ph, r, eps).slice();
    const qG = LumenAI.guidedFilter(L2, oG, pw, ph, r, eps).slice();
    const qB = LumenAI.guidedFilter(L2, oB, pw, ph, r, eps).slice();
    const keep = 0.28 - 0.18 * o.smooth;
    for (let p = 0; p < n; p++) {
      const w = skinF[p] * Math.min(1, o.smooth * 1.1);
      if (w <= 0) continue;
      oR[p] += ((qR[p] + keep * (oR[p] - qR[p])) - oR[p]) * w;
      oG[p] += ((qG[p] + keep * (oG[p] - qG[p])) - oG[p]) * w;
      oB[p] += ((qB[p] + keep * (oB[p] - qB[p])) - oB[p]) * w;
    }
  }
  const lin = (v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  const srgb = (v) => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);
  const gainAt = (p, g) => { oR[p] = srgb(lin(oR[p]) * g); oG[p] = srgb(lin(oG[p]) * g); oB[p] = srgb(lin(oB[p]) * g); };
  // 3) 膚色提亮
  // 濾色提亮：色相不變、略降飽和，膚色更通透
  if (o.glow > 0) for (let p = 0; p < n; p++) {
    const k2 = 0.22 * o.glow * skinF[p];
    if (k2 <= 0) continue;
    oR[p] = 1 - (1 - oR[p]) * (1 - k2); oG[p] = 1 - (1 - oG[p]) * (1 - k2); oB[p] = 1 - (1 - oB[p]) * (1 - k2);
  }
  // 4) 亮眼：提亮並加一點局部對比
  if (o.eyes > 0) {
    const mb = blurMask(Lm, pw, ph, Math.max(1, Math.round(eyeR / 3)), 1);
    for (let p = 0; p < n; p++) {
      const w = eyesF[p] * o.eyes;
      if (w <= 0) continue;
      const k2 = 1 + 0.6 * w;
      oR[p] = mb[p] + (oR[p] - mb[p]) * k2; oG[p] = mb[p] + (oG[p] - mb[p]) * k2; oB[p] = mb[p] + (oB[p] - mb[p]) * k2;
      gainAt(p, 1 + 0.45 * w);
    }
  }
  // 5) 美白牙齒：降低黃色並提亮
  if (o.teeth > 0) for (let p = 0; p < n; p++) {
    const w = teethF[p] * o.teeth;
    if (w <= 0) continue;
    const l = oR[p] * 0.299 + oG[p] * 0.587 + oB[p] * 0.114;
    const yel = clamp(((oR[p] + oG[p]) / 2 - oB[p]) * 4, 0, 1);
    const d = 0.75 * w * yel;
    oR[p] += (l - oR[p]) * d; oG[p] += (l - oG[p]) * d; oB[p] += (l - oB[p]) * d;
    gainAt(p, 1 + 0.3 * w);
  }
  // 以「差值」放大回原解析度，保留原始細節
  const orig = readSrc(s, rx, ry, rw, rh);
  for (let j = 0; j < rh; j++) for (let i = 0; i < rw; i++) {
    const u = clamp((i + 0.5) * pw / rw - 0.5, 0, pw - 1), v = clamp((j + 0.5) * ph / rh - 0.5, 0, ph - 1);
    const iu = Math.min(pw - 2, Math.floor(u)), iv = Math.min(ph - 2, Math.floor(v)), tu = u - iu, tv = v - iv;
    const a = iv * pw + iu;
    const bil = (A, Bq) => ((A[a] - Bq[a]) * (1 - tu) + (A[a + 1] - Bq[a + 1]) * tu) * (1 - tv) + ((A[a + pw] - Bq[a + pw]) * (1 - tu) + (A[a + pw + 1] - Bq[a + pw + 1]) * tu) * tv;
    const q = (j * rw + i) * 4;
    orig[q] = clamp(orig[q] + bil(oR, R), 0, 1);
    orig[q + 1] = clamp(orig[q + 1] + bil(oG, G), 0, 1);
    orig[q + 2] = clamp(orig[q + 2] + bil(oB, B), 0, 1);
  }
  return makePatch(rx, ry, rw, rh, orig);
}
let lastBeauty = { smooth: 50, blemish: 60, glow: 25, eyes: 35, teeth: 40 };
async function portraitDialog() {
  const L = needImageLayer(); if (!L) return;
  flushCommit();
  const o = { ...lastBeauty };
  const rows = [['smooth', '磨皮'], ['blemish', '去瑕疵'], ['glow', '膚色提亮'], ['eyes', '亮眼'], ['teeth', '美白牙齒']].map(([k, n]) => {
    const r = h('input', { type: 'range', min: 0, max: 100, value: o[k] });
    const out = h('output', {}, o[k]);
    r.oninput = () => { o[k] = +r.value; out.textContent = r.value; };
    return h('div', { class: 'row' }, h('span', {}, n), r, out);
  });
  const go = await modal('AI 人像美化', [h('p', { class: 'hint', style: 'margin:0' }, '自動偵測臉部並分割皮膚、眼睛、嘴巴，只修飾該區域。套用後可用「復原」或「還原原始影像」。'), ...rows],
    [{ label: '取消', ret: false }, { label: '套用', primary: true, ret: true }]);
  if (!go) return;
  lastBeauty = o;
  if (!(await ensureModel('faceparse'))) return;
  const pm = progressModal('AI 人像美化', true);
  try {
    const s = sources.get(L.srcId);
    pm.text('偵測臉部…'); await tick();
    const faces = await detectFaces(s);
    if (!faces.length) { toast('找不到臉部（臉需正面或接近正面、且不能太小）'); return; }
    const opts = Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v / 100]));
    const patches = [];
    for (let i = 0; i < faces.length && i < 12; i++) {
      pm.text(`修飾第 ${i + 1} / ${faces.length} 張臉…`); await tick();
      patches.push(await beautifyFace(s, faces[i], opts));
    }
    applyDerived(L, makeDerived(L.srcId, patches), 'AI 人像美化');
    toast(`已美化 ${faces.length} 張臉（${LumenAI.backend}）`);
  } catch (e) { console.error(e); toast('人像美化失敗：' + e.message); }
  finally { pm.close(); }
}

// ======================================================================
// AI 降噪
// ======================================================================
async function denoiseDialog() {
  const L = needImageLayer(); if (!L) return;
  flushCommit();
  const s = sources.get(L.srcId);
  const sigma = estimateNoise(s);
  const o = { strength: 60, detail: 15 };
  const mk = (k, n) => { const r = h('input', { type: 'range', min: 0, max: 100, value: o[k] }); const out = h('output', {}, o[k]); r.oninput = () => { o[k] = +r.value; out.textContent = r.value; }; return h('div', { class: 'row' }, h('span', {}, n), r, out); };
  const mp = (s.w * s.h / 1e6).toFixed(1);
  const go = await modal('AI 降噪', [
    h('p', { class: 'hint', style: 'margin:0' }, `偵測到的雜訊量：${sigma.toFixed(1)}（${sigma < 2 ? '很低，可能不需要降噪' : sigma < 5 ? '中等' : '偏高'}）。影像 ${mp} MP，處理時間依電腦效能約數十秒到數分鐘。`),
    mk('strength', '強度'), mk('detail', '細節保留'),
  ], [{ label: '取消', ret: false }, { label: '開始降噪', primary: true, ret: true }]);
  if (!go) return;
  const pm = progressModal('AI 降噪');
  try {
    await LumenAI.getSession('ffdnet');
    const sig = clamp(Math.max(sigma, 1.5) * (0.6 + o.strength / 100 * 1.8), 1, 75) / 255;
    const keep = o.detail / 100;
    const T = 384, O = 16;
    const out = new Float32Array(0); // 佔位
    const res = new Uint16Array(s.w * s.h * 4);
    const tiles = [];
    for (let y = 0; y < s.h; y += T) for (let x = 0; x < s.w; x += T) tiles.push([x, y]);
    const t0 = performance.now();
    for (let ti = 0; ti < tiles.length; ti++) {
      const [x, y] = tiles[ti];
      const cw = Math.min(T, s.w - x), chh = Math.min(T, s.h - y);
      let rx = Math.max(0, x - O), ry = Math.max(0, y - O);
      let rx2 = Math.min(s.w, x + cw + O), ry2 = Math.min(s.h, y + chh + O);
      if ((rx2 - rx) % 2) { if (rx > 0) rx--; else rx2--; }
      if ((ry2 - ry) % 2) { if (ry > 0) ry--; else ry2--; }
      const rw = rx2 - rx, rh = ry2 - ry;
      const f = readSrc(s, rx, ry, rw, rh);
      const n = rw * rh, x3 = new Float32Array(3 * n);
      for (let i = 0; i < n; i++) { x3[i] = f[i * 4]; x3[n + i] = f[i * 4 + 1]; x3[2 * n + i] = f[i * 4 + 2]; }
      const d = (await LumenAI.run('ffdnet', { input: [x3, [1, 3, rh, rw]], sigma: [new Float32Array([sig]), [1, 1, 1, 1]] }))._first.data;
      for (let j = y; j < y + chh; j++) for (let i = x; i < x + cw; i++) {
        if (i >= rx + rw || j >= ry + rh) continue;
        const lp = (j - ry) * rw + (i - rx), q = (j * s.w + i) * 4;
        for (let c = 0; c < 3; c++) {
          const orig = f[lp * 4 + c], den = d[c * n + lp];
          res[q + c] = Math.round(clamp(den + keep * (orig - den), 0, 1) * 65535);
        }
        res[q + 3] = Math.round(clamp(f[lp * 4 + 3], 0, 1) * 65535);
      }
      const el = (performance.now() - t0) / 1000, left = el / (ti + 1) * (tiles.length - ti - 1);
      pm.set((ti + 1) / tiles.length, `${ti + 1} / ${tiles.length} 區塊・剩餘約 ${Math.ceil(left)} 秒（${LumenAI.backend}）`);
      await tick();
    }
    void out;
    const patch = { pid: 'p' + (patchSeq++).toString(36) + Date.now().toString(36), x: 0, y: 0, w: s.w, h: s.h, data: res };
    applyDerived(L, makeDerived(L.srcId, [patch]), 'AI 降噪');
    toast(`AI 降噪完成（${((performance.now() - t0) / 1000).toFixed(0)} 秒）`);
  } catch (e) { console.error(e); toast('AI 降噪失敗：' + e.message); }
  finally { pm.close(); }
}

// ======================================================================
// AI 放大（Real-ESRGAN，開新文件）
// ======================================================================
async function upscaleDialog() {
  if (!doc) return;
  flushCommit();
  const c = doc.geo.crop;
  const iw = Math.round(c.w), ih = Math.round(c.h);
  const MAXPX = 64e6, MAXS = Math.min(engine.maxTex, 16384);
  const can = (k) => iw * k * ih * k <= MAXPX && Math.max(iw, ih) * k <= MAXS;
  const sel = h('select', {}, [2, 4].map((k) => h('option', { value: k, disabled: !can(k) || null }, `${k}×（${iw * k}×${ih * k}）${can(k) ? '' : '— 太大'}`)));
  if (!can(2)) return toast('影像太大，無法再放大（上限約 6400 萬像素）。可先裁切或縮小後再放大。');
  sel.value = can(4) && Math.max(iw, ih) <= 1600 ? '4' : '2';
  const go = await modal('AI 放大', [
    h('p', { class: 'hint', style: 'margin:0' }, '把目前畫面（含所有圖層、調整與裁切）用 AI 放大，結果會開成新文件。適合小圖、舊照片、網路圖片。'),
    h('div', { class: 'row' }, h('span', {}, '倍率'), sel),
    ui.dirty ? h('p', { class: 'hint', style: 'margin:0;color:var(--accent2)' }, '提醒：目前的編輯尚未存成專案，放大後會被新文件取代。') : null,
  ], [{ label: '取消', ret: false }, { label: '開始放大', primary: true, ret: true }]);
  if (!go) return;
  const K = +sel.value;
  const pm = progressModal(`AI 放大 ${K}×`);
  try {
    await LumenAI.getSession('esrgan');
    // 扁平化輸入（8-bit）
    const G = Geo.forward(doc.geo, doc.W, doc.H), Gi = M3.inv(G);
    const a = engine.composite(engineLayers(), doc.W, doc.H, 1, { prefix: 'x' });
    const px = engine.readOut(a, { W: doc.W, H: doc.H, outW: iw, outH: ih, outToDoc: M3.mul(Gi, M3.T(c.x, c.y)), name: 'xout' });
    ['xA', 'xB', 'xT', 'xout'].forEach((n) => engine.releaseTarget(n));
    const OW = iw * K, OH = ih * K;
    const res = new Uint16Array(OW * OH * 4);
    const T = 160, O = 10;
    const tiles = [];
    for (let y = 0; y < ih; y += T) for (let x = 0; x < iw; x += T) tiles.push([x, y]);
    const t0 = performance.now();
    for (let ti = 0; ti < tiles.length; ti++) {
      const [x, y] = tiles[ti];
      const cw = Math.min(T, iw - x), chh = Math.min(T, ih - y);
      // 每個區塊四周都多取 O 像素；超出影像的部分以鏡像補齊，避免邊緣出現色線
      const rx = x - O, ry = y - O, rw = cw + 2 * O, rh = chh + 2 * O;
      const mir = (v, n2) => (v < 0 ? Math.min(n2 - 1, -v - 1) : v >= n2 ? Math.max(0, 2 * n2 - v - 1) : v);
      const n = rw * rh, x3 = new Float32Array(3 * n);
      for (let j = 0; j < rh; j++) for (let i = 0; i < rw; i++) {
        const sp = (mir(ry + j, ih) * iw + mir(rx + i, iw)) * 4, p = j * rw + i;
        x3[p] = px[sp] / 255; x3[n + p] = px[sp + 1] / 255; x3[2 * n + p] = px[sp + 2] / 255;
      }
      const out = (await LumenAI.run('esrgan', { input: [x3, [1, 3, rh, rw]] }))._first.data;
      const W4 = rw * 4, N4 = rw * 4 * rh * 4, d = 4 / K;
      for (let j = y * K; j < (y + chh) * K; j++) for (let i = x * K; i < (x + cw) * K; i++) {
        const q = (j * OW + i) * 4;
        // 4× 輸出座標；2× 時取 2×2 平均
        const bx = (i - rx * K) * d, by = (j - ry * K) * d;
        for (let ch = 0; ch < 3; ch++) {
          let v = 0;
          for (let yy = 0; yy < d; yy++) for (let xx = 0; xx < d; xx++) v += out[ch * N4 + (by + yy) * W4 + bx + xx];
          res[q + ch] = Math.round(clamp(v / (d * d), 0, 1) * 65535);
        }
        res[q + 3] = px[((Math.floor(j / K)) * iw + Math.floor(i / K)) * 4 + 3] * 257;
      }
      const el = (performance.now() - t0) / 1000, left = el / (ti + 1) * (tiles.length - ti - 1);
      pm.set((ti + 1) / tiles.length, `${ti + 1} / ${tiles.length} 區塊・剩餘約 ${Math.ceil(left)} 秒（${LumenAI.backend}）`);
      await tick();
    }
    // 開成新文件
    const name = doc.name + `_${K}x`;
    const meta = (() => { const L0 = doc.layers.find((l) => l.type === 'image'); return L0 ? sources.get(L0.srcId).meta : {}; })();
    clearDoc();
    const id = nid('s');
    const src = { tex: engine.createSourceFromU16(OW, OH, res, 4), w: OW, h: OH, float: true, pixels: { data: res }, name: name + '.png', meta, raw: false };
    sampleFromTex(src);
    sources.set(id, src);
    doc = { W: OW, H: OH, name, layers: [], sel: null, geo: defaultGeo(OW, OH) };
    const L = imageLayer(id, '背景', OW, OH);
    doc.layers.push(L); doc.sel = L.id;
    ui.projectPath = null;
    afterDocLoad();
    snapshot(`AI 放大 ${K}×`);
    toast(`已放大為 ${OW}×${OH}（${((performance.now() - t0) / 1000).toFixed(0)} 秒）`);
  } catch (e) { console.error(e); toast('AI 放大失敗：' + e.message); }
  finally { pm.close(); }
}

// ---- 智慧修圖面板 ----
let smartCtl = null;
function buildSmartPanel() {
  const wrap = h('div', { style: 'display:flex;flex-direction:column;gap:6px' });
  function render() {
    const L = selLayer();
    const S = ui.smart && L && ui.smart.layerId === L.id ? ui.smart : null;
    const amt = h('input', { type: 'range', min: 0, max: 150, value: S ? S.amount : 100 });
    const out = h('output', {}, (S ? S.amount : 100) + '%');
    amt.oninput = () => { out.textContent = amt.value + '%'; smartSetAmount(+amt.value); commitSoon('智慧調整強度'); };
    const isImg = L && L.type === 'image';
    const derived = isImg && sources.get(L.srcId) && sources.get(L.srcId).derived;
    return [
      h('button', { class: 'primary', onclick: () => smartApply() }, '✦ 一鍵智慧調整'),
      S ? h('div', { class: 'row' }, h('span', {}, '強度'), amt, out) : null,
      h('div', { class: 'btn-grid' },
        h('button', { class: 'ai', disabled: !isImg || null, title: '塗抹要移除的人、物、電線，AI 依周圍內容補上 (E)', onclick: () => setTool('erase') }, '✦ AI 消除'),
        h('button', { class: 'ai', disabled: !isImg || null, title: '自動磨皮、去瑕疵、亮眼、美白牙齒', onclick: portraitDialog }, '✦ 人像美化'),
        h('button', { class: 'ai', disabled: !isImg || null, title: '高 ISO 雜訊 AI 降噪', onclick: denoiseDialog }, '✦ AI 降噪'),
        h('button', { class: 'ai', title: '用 AI 放大 2 倍或 4 倍（開新文件）', onclick: upscaleDialog }, '✦ AI 放大')),
      derived ? h('button', { onclick: revertSource, title: '移除這個圖層的所有 AI 像素修改（消除、美化、降噪）' }, '還原原始影像') : null,
    ];
  }
  smartCtl = { sync: () => wrap.replaceChildren(...render().filter(Boolean)) };
  smartCtl.sync();
  return wrap;
}

// ======================================================================
// 圖層面板
// ======================================================================
function refreshLayers() {
  const list = $('#layerList');
  if (!doc) { list.replaceChildren(); return; }
  list.replaceChildren(...doc.layers.slice().reverse().map((L) => {
    const eye = h('button', { class: 'eye' + (L.visible ? '' : ' off'), title: '顯示 / 隱藏', onclick: (e) => { e.stopPropagation(); L.visible = !L.visible; refreshLayers(); requestRender(); snapshot(L.visible ? '顯示圖層' : '隱藏圖層'); } }, '👁');
    let thumb;
    if (L.type === 'image') {
      const s = sources.get(L.srcId);
      thumb = h('canvas', { width: 72, height: 72 });
      const x = thumb.getContext('2d');
      x.fillStyle = '#333'; x.fillRect(0, 0, 72, 72);
      if (s) { const k = Math.min(72 / s.thumb.width, 72 / s.thumb.height); x.drawImage(s.thumb, (72 - s.thumb.width * k) / 2, (72 - s.thumb.height * k) / 2, s.thumb.width * k, s.thumb.height * k); }
    } else thumb = h('div', { class: 'adj-icon' }, '◐');
    let mthumb = null;
    if (L.hasMask) {
      const m = ensureMask(L);
      mthumb = h('canvas', { width: 72, height: 72, class: 'mthumb' + (ui.overlay && L.id === doc.sel ? ' edit' : ''), title: '點擊切換遮罩疊色顯示' });
      const x = mthumb.getContext('2d');
      x.fillStyle = '#000'; x.fillRect(0, 0, 72, 72);
      const k = Math.min(72 / m.canvas.width, 72 / m.canvas.height);
      x.drawImage(m.canvas, (72 - m.canvas.width * k) / 2, (72 - m.canvas.height * k) / 2, m.canvas.width * k, m.canvas.height * k);
      mthumb.addEventListener('click', (e) => { e.stopPropagation(); doc.sel = L.id; toggleOverlay(); });
    }
    const name = h('div', { class: 'lname' }, L.name, h('div', { class: 'lmeta' }, (L.type === 'adjust' ? '調整圖層' : '影像') + (L.blend !== 'normal' ? '・' + BLEND_MODES.find((b) => b[0] === L.blend)[1] : '') + (L.opacity < 100 ? `・${L.opacity}%` : '') + (L.spots && L.spots.length ? `・修復 ${L.spots.length}` : '') + (L.hasLiquify ? '・液化' : '') + (L.type === 'image' && sources.get(L.srcId) && sources.get(L.srcId).derived ? '・AI' : '')));
    name.addEventListener('dblclick', async (e) => {
      e.stopPropagation();
      const v = await askText('重新命名圖層', L.name);
      if (v) { L.name = v; refreshLayers(); refreshAdjust(); snapshot('重新命名'); }
    });
    return h('div', { class: 'layer' + (L.id === doc.sel ? ' sel' : ''), onclick: () => selectLayer(L.id) }, eye, thumb, mthumb, name);
  }));
  const L = selLayer();
  const bs = $('#lpBlend');
  if (!bs.options.length) for (const [v, n] of BLEND_MODES) bs.append(h('option', { value: v }, n));
  bs.value = L ? L.blend : 'normal';
  bs.disabled = !L || L.type === 'adjust';
  $('#lpOpacity').value = L ? L.opacity : 100;
  $('#lpOpacityOut').textContent = (L ? L.opacity : 100) + '%';
  $('#btnMask').textContent = L && L.hasMask && L.type === 'image' ? '移除遮罩' : '新增遮罩';
  $('#btnOverlay').classList.toggle('on', ui.overlay);
}
function selectLayer(id) {
  flushCommit();
  doc.sel = id;
  ui.spotSel = -1;
  refreshLayers(); refreshAdjust(); buildOptions();
  requestRender(false);
}
function toggleOverlay() { ui.overlay = !ui.overlay; refreshLayers(); requestRender(false); }
$('#lpBlend').addEventListener('change', (e) => { const L = selLayer(); if (!L) return; L.blend = e.target.value; refreshLayers(); requestRender(); snapshot('混合模式'); });
$('#lpOpacity').addEventListener('input', (e) => { const L = selLayer(); if (!L) return; L.opacity = +e.target.value; $('#lpOpacityOut').textContent = L.opacity + '%'; requestRender(); commitSoon('不透明度'); });
$('#lpOpacity').addEventListener('change', () => refreshLayers());

// ======================================================================
// 預設集
// ======================================================================
async function loadPresets() {
  try { ui.presets = (await api.loadPresets()) || []; } catch { ui.presets = []; }
  renderPresets();
}
function renderPresets() {
  const list = $('#presetList');
  const item = (p, user, i) => {
    const el = h('div', { class: 'preset' }, h('span', { class: 'pname' }, p.name));
    if (user) el.append(h('button', { class: 'pdel', title: '刪除', onclick: async (e) => {
      e.stopPropagation();
      ui.presets.splice(i, 1); await api.savePresets(ui.presets); renderPresets(); toast('已刪除預設集');
    } }, '✕'));
    el.addEventListener('mouseenter', () => { if (!selLayer()) return; ui.previewAdj = presetAdj(p); requestRender(); status('預覽：' + p.name); });
    el.addEventListener('mouseleave', () => { ui.previewAdj = null; requestRender(); status(''); });
    el.addEventListener('click', () => {
      const L = selLayer(); if (!L) return;
      L.adj = presetAdj(p); ui.previewAdj = null;
      refreshAdjust(); requestRender(); snapshot('預設集：' + p.name);
    });
    return el;
  };
  list.replaceChildren(
    h('div', { class: 'preset-group' }, '內建'), ...BUILTIN_PRESETS.map((p) => item(p, false)),
    h('div', { class: 'preset-group' }, '我的預設集'),
    ...(ui.presets.length ? ui.presets.map((p, i) => item(p, true, i)) : [h('p', { class: 'hint' }, '尚無自訂預設集')]));
}
function presetAdj(p) { return blendAdj(DEF, mergeAdj(p.adj), ui.presetAmount / 100); }
async function savePreset() {
  const L = selLayer(); if (!L) return;
  const name = await askText('預設集名稱', '我的風格 ' + (ui.presets.length + 1));
  if (!name) return;
  const adj = {};
  for (const [k, v] of Object.entries(L.adj)) if (JSON.stringify(v) !== JSON.stringify(DEF[k])) adj[k] = deep(v);
  ui.presets.push({ name, adj });
  await api.savePresets(ui.presets);
  renderPresets();
  $$('#leftTabs button').find((b) => b.dataset.tab === 'presets').click();
  toast('已儲存預設集「' + name + '」');
}
$('#presetAmount').addEventListener('input', (e) => { ui.presetAmount = +e.target.value; $('#presetAmountOut').textContent = ui.presetAmount + '%'; });

// ======================================================================
// 歷程面板
// ======================================================================
function renderHistory() {
  const list = $('#historyList');
  list.replaceChildren(...hist.stack.map((e, i) => h('div', { class: 'hitem' + (i === hist.idx ? ' cur' : i > hist.idx ? ' future' : ''), onclick: () => restore(i) },
    h('span', {}, e.label), h('span', { class: 'ht' }, e.time.toTimeString().slice(0, 8)))).reverse());
}

function refreshAll() { refreshLayers(); refreshAdjust(); renderHistory(); }

// ======================================================================
// 匯出
// ======================================================================
async function renderToBytes(layers, W, H, geo, { maxEdge = 0, format = 'jpeg', quality = 0.92 }) {
  const G = Geo.forward(geo, W, H), Gi = M3.inv(G);
  const c = geo.crop;
  const lim = Math.min(engine.maxTex, 16384);
  let k = maxEdge ? maxEdge / Math.max(c.w, c.h) : 1;
  k = Math.min(k, lim / Math.max(c.w, c.h));
  const s = Math.min(1, Math.max(k, 0.05), lim / Math.max(W, H));
  const outW = Math.max(1, Math.round(c.w * k)), outH = Math.max(1, Math.round(c.h * k));
  const a = engine.composite(layers, W, H, s, { prefix: 'x' });
  const px = engine.readOut(a, { W, H, outW, outH, outToDoc: M3.mul(Gi, M3.T(c.x, c.y), M3.S(1 / k)), name: 'xout' });
  ['xA', 'xB', 'xT', 'xout'].forEach((n) => engine.releaseTarget(n));
  if (format === 'jpeg') for (let i = 0; i < px.length; i += 4) {
    const al = px[i + 3] / 255;
    if (al < 1) { px[i] = px[i] * al + 255 * (1 - al); px[i + 1] = px[i + 1] * al + 255 * (1 - al); px[i + 2] = px[i + 2] * al + 255 * (1 - al); px[i + 3] = 255; }
  }
  const cv = h('canvas', { width: outW, height: outH });
  cv.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(px.buffer), outW, outH), 0, 0);
  const blob = await new Promise((res) => cv.toBlob(res, 'image/' + format, quality));
  if (!blob) throw new Error('影像編碼失敗（尺寸可能過大）');
  needComposite = true; requestRender();
  return { bytes: new Uint8Array(await blob.arrayBuffer()), w: outW, h: outH };
}
const EXT = { jpeg: 'jpg', png: 'png', webp: 'webp' };
function exportFields(o) {
  const fmt = h('select', {}, h('option', { value: 'jpeg' }, 'JPEG'), h('option', { value: 'png' }, 'PNG（無損、保留透明）'), h('option', { value: 'webp' }, 'WebP'));
  fmt.value = o.format;
  const q = h('input', { type: 'range', min: 40, max: 100, value: Math.round(o.quality * 100) });
  const qo = h('output', {}, q.value);
  q.oninput = () => (qo.textContent = q.value);
  const sizeSel = h('select', {}, [['0', '原始尺寸'], ['4096', '長邊 4096'], ['3000', '長邊 3000'], ['2048', '長邊 2048（社群）'], ['1600', '長邊 1600'], ['1080', '長邊 1080（IG）'], ['custom', '自訂…']].map(([v, n]) => h('option', { value: v }, n)));
  const custom = h('input', { type: 'number', min: 16, max: 16384, value: 2000, style: 'display:none;width:80px' });
  sizeSel.value = String(o.maxEdge || 0);
  if (sizeSel.value !== String(o.maxEdge || 0)) { sizeSel.value = 'custom'; custom.value = o.maxEdge; custom.style.display = ''; }
  sizeSel.onchange = () => (custom.style.display = sizeSel.value === 'custom' ? '' : 'none');
  const qRow = h('div', { class: 'row' }, h('span', {}, '品質'), q, qo);
  const upd = () => (qRow.style.display = fmt.value === 'png' ? 'none' : '');
  fmt.addEventListener('change', upd); upd();
  return {
    nodes: [h('div', { class: 'row' }, h('span', {}, '格式'), fmt), qRow, h('div', { class: 'row' }, h('span', {}, '尺寸'), sizeSel, custom)],
    get: () => ({ format: fmt.value, quality: +q.value / 100, maxEdge: sizeSel.value === 'custom' ? +custom.value : +sizeSel.value }),
  };
}
let lastExport = { format: 'jpeg', quality: 0.92, maxEdge: 0 };
async function exportImage() {
  if (!doc) return;
  flushCommit();
  const f = exportFields(lastExport);
  const c = doc.geo.crop;
  const opt = await modal('匯出影像', [h('p', { class: 'hint' }, `輸出範圍：${Math.round(c.w)}×${Math.round(c.h)} 像素`), ...f.nodes],
    [{ label: '取消', ret: null }, { label: '匯出…', primary: true, value: () => f.get() }]);
  if (!opt) return;
  lastExport = opt;
  const path = await api.saveDialog({ defaultName: `${doc.name}_edit.${EXT[opt.format]}`, filters: [{ name: opt.format.toUpperCase(), extensions: [EXT[opt.format]] }] });
  if (!path) return;
  try {
    status('匯出中…');
    const r = await renderToBytes(engineLayers(), doc.W, doc.H, doc.geo, opt);
    await api.writeFile(path, r.bytes);
    status('');
    toast(`已匯出 ${r.w}×${r.h}`, api.isDesktop ? { label: '在資料夾中顯示', fn: () => api.showItem(path) } : null);
  } catch (e) { status(''); toast('匯出失敗：' + e.message); }
}

// ---- 批次匯出 ----
async function batchExport() {
  let files = [];
  let folder = null;
  const listBox = h('div', { class: 'filelist' }, '尚未選擇檔案');
  const pickBtn = h('button', { onclick: async () => {
    const f = await api.openImages({ multi: true, title: '選擇要批次處理的影像' });
    if (f.length) { files = f; listBox.replaceChildren(...f.map((x) => h('div', {}, x.name))); }
  } }, '選擇影像…');
  const src = h('select', {});
  if (doc) src.append(h('option', { value: 'current' }, '目前圖層的調整'));
  BUILTIN_PRESETS.concat(ui.presets).forEach((p, i) => src.append(h('option', { value: 'p' + i }, '預設集：' + p.name)));
  const lensChk = h('input', { type: 'checkbox', checked: true });
  const lensRow = h('label', { class: 'row' }, lensChk, '自動套用鏡頭描述檔（RAW 檔，依各自的鏡頭與焦距）');
  const geoChk = h('input', { type: 'checkbox' });
  const geoRow = h('label', { class: 'row' }, geoChk, '同時套用目前的裁切與拉直（依比例）');
  if (!doc) geoRow.style.display = 'none';
  const f = exportFields(lastExport);
  const folderOut = h('span', { class: 'hint', style: 'flex:1;margin:0' }, '未選擇');
  const folderBtn = h('button', { onclick: async () => { const p = await api.chooseFolder(); if (p) { folder = p; folderOut.textContent = p; } } }, '輸出資料夾…');
  const suffix = h('input', { type: 'text', value: '_edit', style: 'width:120px' });
  const prog = h('div', { class: 'progress' }, h('div'));
  const log = h('div', { class: 'hint' });
  const run = async () => {
    if (!files.length) { toast('請先選擇影像'); return false; }
    if (!folder) { if (api.isDesktop) { toast('請選擇輸出資料夾'); return false; } folder = ''; }
    const opt = f.get(); lastExport = opt;
    const v = src.value;
    const adj = v === 'current' ? deep(selLayer().adj) : presetAdj(BUILTIN_PRESETS.concat(ui.presets)[+v.slice(1)]);
    const g0 = doc && geoChk.checked ? doc.geo : null;
    let ok = 0;
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      log.textContent = `處理中 ${i + 1}/${files.length}：${file.name}`;
      try {
        const d = await decodeImage(file.data instanceof Uint8Array ? file.data : new Uint8Array(file.data), file.name);
        let W, H, tex;
        if (d.raw16) { W = d.raw16.w; H = d.raw16.h; tex = engine.createSourceRGB16(W, H, d.raw16.data); }
        else { W = d.bmp.width; H = d.bmp.height; tex = engine.createSource(d.bmp); d.bmp.close(); }
        let geo = defaultGeo(W, H);
        if (g0) {
          geo = deep(g0);
          const sx = W / doc.W, sy = H / doc.H;
          geo.crop = { x: g0.crop.x * sx, y: g0.crop.y * sy, w: g0.crop.w * sx, h: g0.crop.h * sy };
          const Gi = M3.inv(Geo.forward(geo, W, H));
          if (!Geo.rectInside(Gi, geo.crop, W, H)) geo.crop = Geo.fitCrop(geo, W, H, geo.crop.w / geo.crop.h);
        }
        let lensM = null;
        if (lensChk.checked && d.raw16 && d.raw16.meta && d.raw16.meta.lens) {
          const meta = d.raw16.meta;
          await LensMod.loadDB();
          const cam = LensMod.findCamera(meta.make, meta.model);
          const lens = LensMod.matchLens(meta.lens, cam && cam.mount, meta.lensMin, meta.lensMax);
          if (lens) lensM = LensMod.buildModel(Object.assign({}, LensMod.DEFAULT_LENS, { profile: true, lensName: lens.n }), { w: W, h: H, meta });
        }
        const layers = [{ type: 'image', visible: true, opacity: 100, blend: 'normal', adj, tex, w: W, h: H, tx: { x: W / 2, y: H / 2, scale: 1, rot: 0 }, maskTex: null, lens: lensM }];
        const r = await renderToBytes(layers, W, H, geo, opt);
        engine.deleteTex(tex);
        const base = file.name.replace(/\.[^.]+$/, '');
        const out = await api.joinPath(folder, `${base}${suffix.value}.${EXT[opt.format]}`);
        await api.writeFile(out, r.bytes);
        ok++;
      } catch (e) { console.error(e); log.textContent = `失敗：${file.name}（${e.message}）`; }
      prog.firstChild.style.width = ((i + 1) / files.length * 100) + '%';
      await new Promise((r) => setTimeout(r, 10));
    }
    status('');
    toast(`批次完成：${ok}/${files.length} 張`, api.isDesktop && folder ? { label: '開啟資料夾', fn: () => api.showItem(folder) } : null);
    return true;
  };
  await modal('批次匯出', [
    h('div', { class: 'row' }, pickBtn, h('span', { class: 'hint', style: 'margin:0' }, '可一次選多張')), listBox,
    h('div', { class: 'row' }, h('span', {}, '套用'), src), lensRow, geoRow, ...f.nodes,
    h('div', { class: 'row' }, folderBtn, folderOut), h('div', { class: 'row' }, h('span', {}, '檔名後綴'), suffix), prog, log,
  ], [{ label: '關閉', ret: null }, { label: '開始處理', primary: true, value: () => { run(); return false; } }]);
}

// ======================================================================
// 專案存檔 (.lumen)
// ======================================================================
const toDataURL = (blob) => new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(blob); });
async function saveProject(as) {
  if (!doc) return;
  flushCommit();
  let path = ui.projectPath;
  if (!path || as) {
    path = await api.saveDialog({ defaultName: `${doc.name}.lumen`, filters: [{ name: '光影工坊專案', extensions: ['lumen'] }] });
    if (!path) return;
  }
  status('儲存中…');
  const json = await buildProjectJSON();
  await api.writeText(path, json);
  ui.projectPath = path; ui.dirty = false;
  status('');
  toast('專案已儲存');
}
// 16-bit 無損存檔：高位元組、低位元組各存一張 PNG（透明度另存）
const blobURL = (c) => new Promise((res) => c.toBlob((b) => toDataURL(b).then(res), 'image/png'));
async function encode16(data, w, hh) {
  const mk = () => { const c = h('canvas', { width: w, height: hh }); return [c, c.getContext('2d')]; };
  const [ch, xh] = mk(), [cl, xl] = mk();
  const H = xh.createImageData(w, hh), Lo = xl.createImageData(w, hh);
  let opaque = true;
  for (let i = 0; i < w * hh * 4; i += 4) {
    for (let c = 0; c < 3; c++) { H.data[i + c] = data[i + c] >> 8; Lo.data[i + c] = data[i + c] & 255; }
    H.data[i + 3] = Lo.data[i + 3] = 255;
    if (data[i + 3] < 65535) opaque = false;
  }
  xh.putImageData(H, 0, 0); xl.putImageData(Lo, 0, 0);
  const out = { hi: await blobURL(ch), lo: await blobURL(cl) };
  if (!opaque) {
    const [ca, xa] = mk(), A = xa.createImageData(w, hh);
    for (let i = 0; i < w * hh * 4; i += 4) { A.data[i] = data[i + 3] >> 8; A.data[i + 3] = 255; }
    xa.putImageData(A, 0, 0);
    out.a = await blobURL(ca);
  }
  return out;
}
async function decode16(enc, w, hh) {
  const px = async (url) => {
    const bm = await createImageBitmap(await (await fetch(url)).blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    const c = h('canvas', { width: w, height: hh });
    const x = c.getContext('2d', { willReadFrequently: true });
    x.drawImage(bm, 0, 0); bm.close();
    return x.getImageData(0, 0, w, hh).data;
  };
  const H = await px(enc.hi), Lo = await px(enc.lo), A = enc.a ? await px(enc.a) : null;
  const d = new Uint16Array(w * hh * 4);
  for (let i = 0; i < w * hh * 4; i += 4) {
    for (let c = 0; c < 3; c++) d[i + c] = (H[i + c] << 8) | Lo[i + c];
    d[i + 3] = A ? A[i] * 257 : 65535;
  }
  return d;
}

async function buildProjectJSON() {
  const used = new Set();
  for (const l of doc.layers) if (l.type === 'image') { used.add(l.srcId); used.add(rootSourceId(l.srcId)); }
  const srcs = {}, patches = {};
  for (const id of used) {
    const s = sources.get(id);
    if (s.derived) {
      for (const pt of s.derived.patches) if (!patches[pt.pid]) patches[pt.pid] = { x: pt.x, y: pt.y, w: pt.w, h: pt.h, enc: await encode16(pt.data, pt.w, pt.h) };
      srcs[id] = { name: s.name, w: s.w, h: s.h, derived: { base: s.derived.base, patches: s.derived.patches.map((pt) => pt.pid) } };
    } else if (s.pixels) {
      srcs[id] = { name: s.name, w: s.w, h: s.h, meta: s.meta, pixels: await encode16(s.pixels.data, s.w, s.h) };
    } else {
      srcs[id] = { name: s.name, decodeName: s.decodeName, mime: s.mime, w: s.w, h: s.h, data: await toDataURL(new Blob([s.bytes], { type: s.mime })) };
    }
  }
  const lq = {};
  for (const L of doc.layers) if (L.hasLiquify && liq.get(L.id)) { const f = liq.get(L.id); lq[L.id] = { fw: f.fw, fh: f.fh, data: await toDataURL(new Blob([f.data.buffer.slice(0)])) }; }
  const mk = {};
  for (const L of doc.layers) if (L.hasMask) mk[L.id] = ensureMask(L).canvas.toDataURL('image/png');
  const json = JSON.stringify({ app: 'lumen-studio', version: 1, name: doc.name, W: doc.W, H: doc.H, geo: doc.geo, layers: doc.layers, sel: doc.sel, sources: srcs, patches, masks: mk, liquify: lq });
  return json;
}
async function openProject() {
  const f = await api.openProject();
  if (f) await loadProject(f.text, f.path);
}
async function loadProject(text, path) {
  try {
    const p = JSON.parse(text);
    if (p.app !== 'lumen-studio') throw new Error('不是光影工坊專案檔');
    clearDoc();
    const idMap = {};
    const derivedList = [];
    for (const [id, s] of Object.entries(p.sources)) {
      if (s.derived) { derivedList.push([id, s]); continue; }
      if (s.pixels) {
        status('載入 ' + s.name + '…');
        const data = await decode16(s.pixels, s.w, s.h);
        const src = { tex: engine.createSourceFromU16(s.w, s.h, data, 4), w: s.w, h: s.h, float: true, pixels: { data }, name: s.name, meta: s.meta || {}, raw: false };
        sampleFromTex(src);
        idMap[id] = nid('s'); sources.set(idMap[id], src);
        continue;
      }
      const bytes = new Uint8Array(await (await fetch(s.data)).arrayBuffer());
      status('載入 ' + s.name + '…');
      idMap[id] = await addSource(bytes, s.decodeName || s.name.replace(RAW_RE, '.jpg'));
      const src = sources.get(idMap[id]);
      src.name = s.name;
      if (s.w && (src.w !== s.w || src.h !== s.h)) toast(`注意：${s.name} 解碼尺寸與儲存時不同`);
    }
    // AI 修改過的衍生來源：底圖 + 修補塊
    const ptCache = {};
    for (const [id, s] of derivedList) {
      status('載入 AI 修改…');
      const pts = [];
      for (const pid of s.derived.patches) {
        if (!ptCache[pid]) { const q = p.patches[pid]; ptCache[pid] = { pid, x: q.x, y: q.y, w: q.w, h: q.h, data: await decode16(q.enc, q.w, q.h) }; }
        pts.push(ptCache[pid]);
      }
      const base = sources.get(idMap[s.derived.base]);
      const src = { tex: null, w: s.w, h: s.h, float: true, meta: base.meta, name: s.name, raw: base.raw, derived: { base: idMap[s.derived.base], patches: pts } };
      ensureTex(src); sampleFromTex(src);
      idMap[id] = nid('s'); sources.set(idMap[id], src);
    }
    doc = { W: p.W, H: p.H, name: p.name, geo: p.geo, layers: p.layers, sel: p.sel };
    for (const L of doc.layers) {
      if (L.type === 'image') L.srcId = idMap[L.srcId];
      L.adj = Object.assign(defaultAdj(), L.adj);
      if (L.hasMask && p.masks[L.id]) {
        const img = await createImageBitmap(await (await fetch(p.masks[L.id])).blob());
        const m = createMask(L.id, 255);
        m.ctx.drawImage(img, 0, 0, m.canvas.width, m.canvas.height);
        img.close(); m.dirty = true;
      }
      if (L.hasLiquify) {
        L.hasLiquify = false;
        const saved = p.liquify && p.liquify[L.id];
        if (saved && sources.get(L.srcId)) {
          const f = ensureLiquify(L);
          const arr = new Float32Array(await (await fetch(saved.data)).arrayBuffer());
          if (saved.fw === f.fw && saved.fh === f.fh && arr.length === f.data.length) { f.data.set(arr); f.dirty = true; }
        }
      }
    }
    ui.projectPath = path;
    afterDocLoad();
    snapshot('開啟專案');
    ui.dirty = false;
    const first = doc.layers.find((l) => l.type === 'image');
    status(first ? rawStatus(sources.get(first.srcId)) : '');
  } catch (e) { console.error(e); toast('無法開啟專案：' + e.message); }
}

// ======================================================================
// 指令分派、快捷鍵、拖放
// ======================================================================
async function openFiles() {
  const f = await api.openImages({});
  if (f.length) await openImageFile(f[0]);
}
function shortcutsHelp() {
  const rows = [['Ctrl+O', '開啟影像'], ['Ctrl+S', '儲存專案'], ['Ctrl+E', '匯出'], ['Ctrl+Shift+E', '批次匯出'], ['Ctrl+Z / Ctrl+Shift+Z', '復原 / 重做'],
    ['H / 空白鍵', '平移'], ['V', '移動圖層'], ['C', '裁切'], ['B', '遮罩筆刷'], ['G / R', '線性 / 放射漸層'], ['W', '白平衡滴管'],
    ['J', '修復筆刷'], ['E', 'AI 消除'], ['L', '液化'], ['Ctrl+Alt+S / B', 'AI 選取主體 / 背景'], ['Delete', '刪除選取的修復點'], ['X', '切換筆刷顯示/隱藏'], ['[ / ]', '筆刷 / 修復 / 液化大小'], ['\\', '前後對照'], ['Alt+M', '遮罩疊色'], ['Ctrl+0 / Ctrl+1', '符合視窗 / 100%'],
    ['Ctrl+J', '複製圖層'], ['Ctrl+Shift+N', '新增調整圖層'], ['Ctrl+Shift+C / V', '複製 / 貼上調整'], ['Enter', '完成裁切'], ['雙擊滑桿名稱', '重設該項']];
  modal('快捷鍵', [h('div', { class: 'shortcuts' }, rows.flatMap(([k, d]) => [h('kbd', {}, k), h('span', {}, d)]))], [{ label: '關閉', primary: true, ret: true }]);
}
function toggleBefore() { if (!doc) return; ui.before = !ui.before; $('#beforeBadge').classList.toggle('show', ui.before); $('#btnBefore').classList.toggle('on', ui.before); requestRender(); }

const ACTIONS = {
  open: openFiles, 'open-project': openProject, 'save-project': () => saveProject(false), 'save-project-as': () => saveProject(true),
  export: exportImage, batch: batchExport,
  undo: () => { if (isTyping()) return document.execCommand('undo'); flushCommit(); undo(); },
  redo: () => { if (isTyping()) return document.execCommand('redo'); redo(); },
  'reset-adjust': resetAll, 'copy-adjust': copyAdj, 'paste-adjust': pasteAdj,
  'add-adjust-layer': addAdjustLayer, 'add-image-layer': addImageLayerFromFile, 'dup-layer': dupLayer, 'del-layer': delLayer,
  'layer-up': () => moveLayer(1), 'layer-down': () => moveLayer(-1),
  'toggle-mask': toggleMask, 'invert-mask': () => maskOp('invert'), 'mask-white': () => maskOp('white'), 'mask-black': () => maskOp('black'),
  'toggle-mask-overlay': toggleOverlay, 'ai-subject': () => aiSelect(false), 'ai-background': () => aiSelect(true), 'zoom-fit': fitView, 'zoom-100': zoom100, 'zoom-in': () => zoomCenter(1.25), 'zoom-out': () => zoomCenter(0.8),
  'toggle-before': () => { if (!document.body.classList.contains('mobile')) toggleBefore(); }, more: moreMenu, shortcuts: shortcutsHelp, 'save-preset': savePreset,
};
function run(act) {
  const f = ACTIONS[act];
  if (!f) return;
  if (!doc && !['open', 'open-project', 'batch', 'shortcuts', 'more'].includes(act)) return;
  f();
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]');
  if (b) run(b.dataset.act);
  const t = e.target.closest('[data-tab]');
  if (t) {
    $$('#leftTabs button').forEach((x) => x.classList.toggle('on', x === t));
    $$('#left .tabpane').forEach((p) => p.classList.toggle('on', p.dataset.pane === t.dataset.tab));
  }
});
api.onMenu((a) => run(a));
api.onOpenPath((f) => openImageFile(f));
api.onBeforeClose(() => api.confirmClose(ui.dirty && !!doc));

const isTyping = () => { const a = document.activeElement; return a && (a.tagName === 'INPUT' && ['text', 'number'].includes(a.type) || a.tagName === 'TEXTAREA'); };
document.addEventListener('keydown', (e) => {
  if ($('#modalRoot').firstChild) return;
  if (isTyping()) return;
  const k = e.key.toLowerCase();
  const mod = e.ctrlKey || e.metaKey;
  // 桌面版的 Ctrl 快捷鍵由選單處理
  if (mod && !api.isDesktop) {
    const map = { o: e.shiftKey ? 'open-project' : 'open', s: e.shiftKey ? 'save-project-as' : 'save-project', e: e.shiftKey ? 'batch' : 'export', z: e.shiftKey ? 'redo' : 'undo', y: 'redo', 0: 'zoom-fit', 1: 'zoom-100', j: 'dup-layer', i: 'invert-mask' };
    if (e.shiftKey && k === 'n') { e.preventDefault(); return run('add-adjust-layer'); }
    if (e.shiftKey && k === 'c') { e.preventDefault(); return run('copy-adjust'); }
    if (e.shiftKey && k === 'v') { e.preventDefault(); return run('paste-adjust'); }
    if (map[k]) { e.preventDefault(); return run(map[k]); }
    return;
  }
  if (mod) return;
  if (e.altKey && k === 'm') { if (!api.isDesktop) run('toggle-mask-overlay'); return; }
  if (e.key === ' ' && !ui.spaceHand && doc) { ui.spaceHand = true; updateCursor(); e.preventDefault(); return; }
  if (!doc) return;
  const tools = { h: 'hand', v: 'move', c: 'crop', b: 'brush', g: 'lgrad', r: 'rgrad', w: 'wb', j: 'heal', l: 'liquify', e: 'erase' };
  if (tools[k]) return setTool(tools[k]);
  if (e.key === '\\') return toggleBefore();
  if (k === 'x' && ui.tool === 'brush') { ui.brush.mode = ui.brush.mode === 'add' ? 'sub' : 'add'; buildOptions(); requestRender(false); return; }
  if ((e.key === '[' || e.key === ']') && (ui.tool === 'heal' || ui.tool === 'liquify' || ui.tool === 'erase')) {
    const o = ui.tool === 'heal' ? ui.heal : ui.tool === 'erase' ? ui.erase : ui.liq;
    o.size = clamp(Math.round(o.size * (e.key === ']' ? 1.15 : 0.87)), 4, 3000);
    buildOptions(); requestRender(false); return;
  }
  if (e.key === '[' || e.key === ']') { ui.brush.size = clamp(Math.round(ui.brush.size * (e.key === ']' ? 1.15 : 0.87)), 2, 2000); if (ui.tool === 'brush') buildOptions(); requestRender(false); return; }
  if (e.key === 'Enter' && ui.tool === 'crop') return setTool('hand');
  if (e.key === 'Escape' && ui.tool === 'crop') return setTool('hand');
  if ((e.key === 'Delete' || e.key === 'Backspace') && ui.tool === 'heal' && ui.spotSel >= 0) return deleteSpot();
  if ((e.key === 'Delete' || e.key === 'Backspace') && document.activeElement === document.body) return delLayer();
  if (e.key === 'F1' && !api.isDesktop) { e.preventDefault(); shortcutsHelp(); }
});
document.addEventListener('keyup', (e) => { if (e.key === ' ') { ui.spaceHand = false; updateCursor(); } });

const stage = $('#stage');
stage.addEventListener('dragover', (e) => { e.preventDefault(); stage.classList.add('drag'); });
stage.addEventListener('dragleave', () => stage.classList.remove('drag'));
stage.addEventListener('drop', async (e) => {
  e.preventDefault(); stage.classList.remove('drag');
  const f = e.dataTransfer.files[0];
  if (!f) return;
  const data = new Uint8Array(await f.arrayBuffer());
  if (doc && e.shiftKey) {
    const srcId = await addSource(data, f.name);
    insertLayerAboveSel(imageLayer(srcId, f.name.replace(/\.[^.]+$/, ''), doc.W, doc.H));
    return snapshot('置入影像');
  }
  openImageFile({ name: f.name, path: f.path || f.name, data });
});
window.addEventListener('beforeunload', (e) => { if (!api.isDesktop && ui.dirty && doc) { e.preventDefault(); e.returnValue = ''; } });

// ======================================================================
// 手機版版面
// ======================================================================
let mobileTab = null, installPrompt = null;
const wantMobile = () => matchMedia('(max-width: 820px)').matches || (isTouchDevice() && Math.min(innerWidth, innerHeight) <= 820);
function applyLayout(force) {
  const m = wantMobile();
  if (!force && m === document.body.classList.contains('mobile')) return;
  document.body.classList.toggle('mobile', m);
  const tools = $('#tools'), opts = $('#opts');
  if (m) {
    $('#mtools').append(tools, opts);
    for (const el of [$('#left'), $('#right')]) if (!el.querySelector(':scope > .sheet-grip')) el.prepend(h('div', { class: 'sheet-grip', onclick: () => setMobileTab(mobileTab) }));
    const w = $('#welcome p');
    if (w) w.textContent = '點下方「開啟影像」從相簿或檔案選一張照片';
    setMobileTab(doc ? mobileTab || 'adjust' : null, true);
  } else {
    $('#app').insertBefore(tools, $('#left'));
    $('#topbar').append(opts);
    document.body.classList.remove('m-adjust', 'm-tools', 'm-layers', 'm-presets', 'm-history');
  }
}
function setMobileTab(t, force) {
  if (!force && mobileTab === t) t = null; // 再點一次收起面板，看完整照片
  mobileTab = t;
  document.body.classList.remove('m-adjust', 'm-tools', 'm-layers', 'm-presets', 'm-history');
  if (t) document.body.classList.add('m-' + t);
  $$('#mtabs button').forEach((b) => b.classList.toggle('on', b.dataset.mtab === t));
  if (['layers', 'presets', 'history'].includes(t)) {
    const lt = $(`#leftTabs button[data-tab=${t}]`);
    $$('#leftTabs button').forEach((x) => x.classList.toggle('on', x === lt));
    $$('#left .tabpane').forEach((p) => p.classList.toggle('on', p.dataset.pane === t));
  }
  if (t === 'adjust' && curveCtl) setTimeout(() => curveCtl.draw(), 30);
}
$('#mtabs').addEventListener('click', (e) => { const b = e.target.closest('[data-mtab]'); if (b && doc) setMobileTab(b.dataset.mtab); });
matchMedia('(max-width: 820px)').addEventListener('change', () => applyLayout());
window.addEventListener('orientationchange', () => setTimeout(() => applyLayout(), 300));
// 按住「原圖」看前後對照（手機）
const bb = $('#btnBefore');
bb.addEventListener('pointerdown', () => { if (document.body.classList.contains('mobile') && doc && !ui.before) toggleBefore(); });
for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) bb.addEventListener(ev, () => { if (document.body.classList.contains('mobile') && ui.before) toggleBefore(); });
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installPrompt = e; });
async function moreMenu() {
  const close = () => $('#modalRoot').replaceChildren();
  const item = (label, fn) => h('button', { onclick: () => { close(); fn(); } }, label);
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const iOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const list = h('div', { class: 'menu-list' },
    item('開啟專案（.lumen）', openProject),
    doc ? item('儲存專案', () => saveProject(true)) : null,
    doc ? item('匯出影像', exportImage) : null,
    doc ? item('重設目前圖層調整', resetAll) : null,
    !standalone && installPrompt ? item('安裝到主畫面', async () => { installPrompt.prompt(); installPrompt = null; }) : null,
  );
  const body = [list];
  if (!standalone && iOS) body.push(h('p', { class: 'hint' }, 'iPhone 安裝方式：在 Safari 按「分享」→「加入主畫面」，之後就像 App 一樣從主畫面開啟。'));
  if (!self.crossOriginIsolated) body.push(h('p', { class: 'hint' }, '提示：此瀏覽器目前未啟用跨來源隔離，RAW 會使用內嵌預覽，AI 以單執行緒執行（較慢）。'));
  await modal('更多', body, [{ label: '關閉', ret: null }]);
}

// ======================================================================
// 啟動
// ======================================================================
applyLayout(true);
buildToolbar();
buildAdjustPanel();
loadPresets();
refreshAll();
resizeCanvases();
if (api.rendererReady) api.rendererReady().then((f) => { if (f) openImageFile(f); });

// 供自動化測試使用
window.Lumen = { get doc() { return doc; }, liq, smartApply, runErase, detectFaces, estimateNoise, ensureTex, buildProjectJSON, layerFwd, ui, view, openImageFile, run, setTool, restore, hist, selectLayer, refreshAll, requestRender, fitView, engine: () => engine, renderToBytes, engineLayers, sources, masks };
})();
