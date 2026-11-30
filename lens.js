/* 光影工坊 — 鏡頭校正：lensfun 描述檔比對、係數內插、座標映射、EXIF 解析
 * 座標慣例與 lensfun 相同：
 *   變形 / 色差（Hugin 模型）：r = 1 為校正時感光元件「短邊的一半」
 *   暗角（pa 模型）：r = 1 為校正時感光元件「對角線的一半」
 */
(() => {
'use strict';
const DIAG35 = Math.hypot(36, 24);
let DB = null, dbPromise = null;

function loadDB() {
  if (DB) return Promise.resolve(DB);
  if (!dbPromise) dbPromise = fetch('vendor/lensfun/lensdb.json').then((r) => r.json()).then((j) => (DB = j)).catch(() => (DB = { cameras: [], lenses: [] }));
  return dbPromise;
}

const norm = (s) => String(s || '').toLowerCase().replace(/f\//g, 'f').replace(/[^a-z0-9.\-]+/g, ' ').trim();
const toks = (s) => new Set(norm(s).split(' ').filter(Boolean));
function focalRange(s) {
  const m = norm(s).match(/(\d+(?:\.\d+)?)(?:-(\d+(?:\.\d+)?))?\s*mm/);
  return m ? [+m[1], +(m[2] || m[1])] : null;
}

function findCamera(make, model) {
  if (!DB || !model) return null;
  const nm = norm(model), mk = norm(make);
  let best = null;
  for (const [cmk, cmd, mount, crop] of DB.cameras) {
    const a = norm(cmd);
    if (a === nm || (a.replace(/ /g, '') === nm.replace(/ /g, ''))) {
      const score = (norm(cmk) === mk ? 2 : 1);
      if (!best || score > best.score) best = { maker: cmk, model: cmd, mount, crop, score };
    }
  }
  return best;
}

function matchLens(name, cameraMount, minF, maxF) {
  if (!DB || !name) return null;
  const T = toks(name), fr = focalRange(name) || (minF ? [minF, maxF || minF] : null);
  let best = null;
  for (const L of DB.lenses) {
    if (cameraMount && L.mt.length && !L.mt.includes(cameraMount)) continue;
    const lf = focalRange(L.n);
    if (fr && lf && (Math.abs(lf[0] - fr[0]) > 0.6 || Math.abs(lf[1] - fr[1]) > 0.6)) continue;
    const U = toks(L.n);
    let inter = 0;
    for (const t of U) if (T.has(t)) inter++;
    let score = inter / (T.size + U.size - inter);
    if (norm(L.n) === norm(name)) score += 1;
    if (fr && lf) score += 0.3;
    if (!best || score > best.score) best = { lens: L, score };
  }
  return best && best.score >= 0.45 ? best.lens : null;
}

function lensByName(name) {
  if (!DB || !name) return null;
  const n = norm(name);
  return DB.lenses.find((L) => norm(L.n) === n || norm(L.m + ' ' + L.n) === n) || null;
}

function lensList(mount) {
  if (!DB) return [];
  return DB.lenses.filter((L) => !mount || !L.mt.length || L.mt.includes(mount)).map((L) => L.n);
}

// 依焦距線性內插（超出範圍取端點）
function interpFocal(rows, focal, from, to) {
  if (!rows.length) return null;
  if (focal <= rows[0][0]) return rows[0].slice(from, to);
  if (focal >= rows[rows.length - 1][0]) return rows[rows.length - 1].slice(from, to);
  for (let i = 0; i < rows.length - 1; i++) {
    const a = rows[i], b = rows[i + 1];
    if (focal >= a[0] && focal <= b[0]) {
      const t = b[0] === a[0] ? 0 : (focal - a[0]) / (b[0] - a[0]);
      return a.slice(from, to).map((v, k) => v + (b[from + k] - v) * t);
    }
  }
  return rows[0].slice(from, to);
}
// 暗角：以焦距 / 光圈（取對數）做反距離加權
function interpVig(rows, focal, aperture) {
  if (!rows.length) return null;
  const maxD = Math.max(...rows.map((r) => r[2]));
  const use = rows.filter((r) => r[2] === maxD);
  const fs = use.map((r) => r[0]);
  const fr = Math.max(1, Math.max(...fs) - Math.min(...fs));
  let W = 0;
  const k = [0, 0, 0];
  for (const r of use) {
    const dx = (r[0] - focal) / fr * 3, dy = aperture ? Math.log2(r[1] / aperture) : 0;
    const d2 = dx * dx + dy * dy;
    if (d2 < 1e-9) return [r[3], r[4], r[5]];
    const w = 1 / (d2 * d2);
    W += w; k[0] += r[3] * w; k[1] += r[4] * w; k[2] += r[5] * w;
  }
  return k.map((v) => v / W);
}

/** 由鏡頭描述檔、拍攝參數算出校正係數 */
function profileParams(lens, { focal, aperture, crop }) {
  if (!lens) return null;
  let set = lens.s[0];
  for (const s of lens.s) if (Math.abs(Math.log(s.c / crop)) < Math.abs(Math.log(set.c / crop))) set = s;
  const huginMM = DIAG35 / set.c / Math.hypot(set.a, 1) / 2;
  const vigMM = DIAG35 / set.c / 2;
  const out = { huginMM, vigMM, dist: null, tca: null, vig: null };
  if (set.d.length) {
    const model = set.d.reduce((m, r) => (r[0] <= focal ? r[1] : m), set.d[0][1]);
    const rows = set.d.filter((r) => r[1] === model);
    const v = interpFocal(rows, focal, 2, 5);
    out.dist = { model, a: v[0], b: v[1], c: v[2] };
  }
  if (set.t.length) { const v = interpFocal(set.t, focal, 1, 7); out.tca = { vr: v[0], vb: v[1], cr: v[2], cb: v[3], br: v[4], bb: v[5] }; }
  if (set.v.length) out.vig = interpVig(set.v, focal, aperture);
  return out;
}

const DEFAULT_LENS = { profile: false, lensName: '', dist: 100, vig: 100, ca: true, mDist: 0, mVig: 0, mVigMid: 50, caR: 0, caB: 0, constrain: true };
const isActive = (o) => !!o && (o.profile || o.mDist || o.mVig || o.caR || o.caB);

/**
 * 建立映射模型（同時供著色器與 JS 使用）
 * src: { w, h, meta }；opts: 圖層的 lens 設定
 */
function buildModel(opts, src) {
  const o = Object.assign({}, DEFAULT_LENS, opts || {});
  const meta = src.meta || {};
  const w = src.w, h = src.h;
  const cam = findCamera(meta.make, meta.model);
  let crop = cam ? cam.crop : (meta.f35 && meta.focal ? meta.f35 / meta.focal : 1);
  if (!(crop > 0.1 && crop < 20)) crop = 1;
  const M = {
    on: false, w, h, scale: 1, mmpp: DIAG35 / crop / Math.hypot(w, h), huginMM: 1, vigMM: 1, halfDiag: Math.hypot(w, h) / 2,
    dModel: 0, D: [0, 0, 0, 1], D5: [0, 0], tca: false, TR: [1, 0, 0], TB: [1, 0, 0], vigOn: false, VK: [0, 0, 0],
    mDist: o.mDist / 100 * 0.3, mVig: o.mVig / 100, mVigMid: o.mVigMid / 100, caR: o.caR, caB: o.caB,
    lens: null, crop,
  };
  if (o.profile) {
    const lens = lensByName(o.lensName);
    if (lens && meta.focal) {
      const P = profileParams(lens, { focal: meta.focal, aperture: meta.aperture, crop });
      M.lens = lens;
      M.huginMM = P.huginMM; M.vigMM = P.vigMM;
      const t = o.dist / 100;
      if (P.dist && t) {
        if (P.dist.model === 2) { M.dModel = 2; M.D5 = [P.dist.a * t, P.dist.b * t]; }
        else { const a = P.dist.a * t, b = P.dist.b * t, c = P.dist.c * t; M.dModel = 1; M.D = [a, b, c, 1 - a - b - c]; }
      }
      if (P.tca && o.ca) { M.tca = true; M.TR = [P.tca.vr, P.tca.cr, P.tca.br]; M.TB = [P.tca.vb, P.tca.cb, P.tca.bb]; }
      if (P.vig && o.vig) { const k = o.vig / 100; M.vigOn = true; M.VK = P.vig.map((v) => v * k); }
    }
  }
  M.on = !!(M.dModel || M.tca || M.vigOn || M.mDist || M.mVig || M.caR || M.caB);
  if (M.on && o.constrain && (M.dModel || M.mDist)) M.scale = autoScale(M);
  return M;
}

// 校正後像素 → 原始影像像素（綠色通道）
function mapPx(M, x, y) {
  const cx = M.w / 2, cy = M.h / 2;
  let vx = (x - cx) * M.scale, vy = (y - cy) * M.scale;
  const r = Math.hypot(vx, vy);
  if (r > 1e-6) {
    const rh = r * M.mmpp / M.huginMM;
    let k = 1;
    if (M.dModel === 1) k = M.D[0] * rh ** 3 + M.D[1] * rh * rh + M.D[2] * rh + M.D[3];
    else if (M.dModel === 2) k = 1 + M.D5[0] * rh * rh + M.D5[1] * rh ** 4;
    vx *= k; vy *= k;
    if (M.mDist) { const rn = Math.hypot(vx, vy) / M.halfDiag; const m = 1 + M.mDist * rn * rn; vx *= m; vy *= m; }
  }
  return [cx + vx, cy + vy];
}
// 原始像素 → 校正後像素（迭代求反函數）
function unmapPx(M, x, y) {
  // 牛頓法（數值雅可比），強烈變形時也能收斂
  let px = x, py = y;
  const e = 0.5;
  for (let i = 0; i < 25; i++) {
    const [qx, qy] = mapPx(M, px, py);
    const fx = qx - x, fy = qy - y;
    if (fx * fx + fy * fy < 1e-6) break;
    const [ax, ay] = mapPx(M, px + e, py), [bx, by] = mapPx(M, px, py + e);
    const j11 = (ax - qx) / e, j21 = (ay - qy) / e, j12 = (bx - qx) / e, j22 = (by - qy) / e;
    const det = j11 * j22 - j12 * j21;
    if (Math.abs(det) < 1e-9) { px -= fx; py -= fy; continue; }
    let dx = (j22 * fx - j12 * fy) / det, dy = (-j21 * fx + j11 * fy) / det;
    const len = Math.hypot(dx, dy), lim = Math.max(M.w, M.h) * 0.25;
    if (len > lim) { dx *= lim / len; dy *= lim / len; }
    px -= dx; py -= dy;
  }
  return [px, py];
}
// 找出最大縮放比例，讓畫面邊緣都落在原始影像內（避免黑邊）
function autoScale(M) {
  const pts = [];
  const N = 24;
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    pts.push([t * M.w, 0], [t * M.w, M.h], [0, t * M.h], [M.w, t * M.h]);
  }
  const ok = (s) => {
    const S = Object.assign({}, M, { scale: s });
    return pts.every(([x, y]) => { const [qx, qy] = mapPx(S, x, y); return qx >= -0.5 && qy >= -0.5 && qx <= M.w + 0.5 && qy <= M.h + 0.5; });
  };
  if (ok(1)) return 1;
  let lo = 0.4, hi = 1;
  for (let i = 0; i < 30; i++) { const m = (lo + hi) / 2; if (ok(m)) lo = m; else hi = m; }
  return lo;
}

// ---------------- EXIF（JPEG）----------------
function parseExif(b) {
  try {
    if (b[0] !== 0xFF || b[1] !== 0xD8) return null;
    let p = 2;
    while (p + 4 < b.length && b[p] === 0xFF) {
      const m = b[p + 1], len = (b[p + 2] << 8) | b[p + 3];
      if (m === 0xE1 && String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]) === 'Exif') return parseTiff(b, p + 10);
      if (m === 0xDA) break;
      p += 2 + len;
    }
  } catch (e) { /* 忽略損毀的 EXIF */ }
  return null;
}
function parseTiff(b, t) {
  const le = b[t] === 0x49;
  const u16 = (o) => (le ? b[t + o] | (b[t + o + 1] << 8) : (b[t + o] << 8) | b[t + o + 1]);
  const u32 = (o) => (le ? (b[t + o] | (b[t + o + 1] << 8) | (b[t + o + 2] << 16)) + b[t + o + 3] * 16777216 : b[t + o] * 16777216 + ((b[t + o + 1] << 16) | (b[t + o + 2] << 8) | b[t + o + 3]));
  const out = {};
  const readIFD = (off, tags) => {
    const n = u16(off);
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12, tag = u16(e), type = u16(e + 2), cnt = u32(e + 4);
      const vo = (type === 2 && cnt > 4) || ((type === 5 || type === 10) ) ? u32(e + 8) : e + 8;
      let val;
      if (type === 2) { let s = ''; for (let k = 0; k < cnt - 1; k++) s += String.fromCharCode(b[t + vo + k]); val = s.replace(/\0/g, '').trim(); }
      else if (type === 3) val = u16(vo);
      else if (type === 4) val = u32(vo);
      else if (type === 5 || type === 10) { const d = u32(vo + 4); val = d ? u32(vo) / d : 0; }
      if (tags[tag]) tags[tag](val, u32(e + 8));
    }
  };
  readIFD(u32(4), {
    0x10F: (v) => (out.make = v), 0x110: (v) => (out.model = v),
    0x8769: (_v, off) => readIFD(off, {
      0x829A: (v) => (out.shutter = v), 0x829D: (v) => (out.aperture = v), 0x8827: (v) => (out.iso = v),
      0x920A: (v) => (out.focal = v), 0xA405: (v) => (out.f35 = v), 0xA434: (v) => (out.lens = v), 0xA433: (v) => (out.lensMake = v),
    }),
  });
  return out;
}

window.LumenLens = { loadDB, findCamera, matchLens, lensByName, lensList, profileParams, buildModel, mapPx, unmapPx, isActive, parseExif, DEFAULT_LENS, get db() { return DB; } };
})();
