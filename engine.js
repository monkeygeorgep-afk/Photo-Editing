/* 光影工坊 — WebGL2 浮點影像引擎
 * 管線：每個圖層 → 調整著色器 → 與下方合成（混合模式 / 不透明度 / 遮罩）→ 幾何（裁切、旋轉、透視）→ 顯示或匯出
 * 座標慣例：文件座標以像素為單位、y 向下。所有 FBO 的第 0 列 = 文件頂端。
 */
(() => {
'use strict';

// ---------- 3x3 矩陣（列優先 row-major） ----------
const M3 = {
  I: () => [1, 0, 0, 0, 1, 0, 0, 0, 1],
  T: (x, y) => [1, 0, x, 0, 1, y, 0, 0, 1],
  S: (x, y = x) => [x, 0, 0, 0, y, 0, 0, 0, 1],
  R: (a) => {
    const c = Math.cos(a), s = Math.sin(a);
    return [c, -s, 0, s, c, 0, 0, 0, 1];
  },
  mul(...ms) {
    return ms.reduce((a, b) => {
      const r = new Array(9);
      for (let i = 0; i < 3; i++)
        for (let j = 0; j < 3; j++)
          r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
      return r;
    });
  },
  inv(m) {
    const [a, b, c, d, e, f, g, h, i] = m;
    const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
    const det = a * A + b * B + c * C;
    if (Math.abs(det) < 1e-12) return M3.I();
    const k = 1 / det;
    return [
      A * k, -(b * i - c * h) * k, (b * f - c * e) * k,
      B * k, (a * i - c * g) * k, -(a * f - c * d) * k,
      C * k, -(a * h - b * g) * k, (a * e - b * d) * k,
    ];
  },
  apply(m, x, y) {
    const w = m[6] * x + m[7] * y + m[8];
    return [(m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w];
  },
};

// ---------- 幾何：透視 / 旋轉 / 翻轉 / 裁切 ----------
const Geo = {
  // 文件像素 → 變形後像素
  forward(geo, W, H) {
    const cx = W / 2, cy = H / 2;
    const kv = (geo.keyV || 0) / 100 * 0.6;
    const kh = (geo.keyH || 0) / 100 * 0.6;
    const Pn = [1, 0, 0, 0, 1, 0, kh, kv, 1];
    const P = M3.mul(M3.T(cx, cy), M3.S(cx, cy), Pn, M3.S(1 / cx, 1 / cy), M3.T(-cx, -cy));
    const ang = ((geo.angle || 0) + (geo.rot90 || 0) * 90) * Math.PI / 180;
    const F = M3.S(geo.flipH ? -1 : 1, geo.flipV ? -1 : 1);
    return M3.mul(M3.T(cx, cy), F, M3.R(ang), M3.T(-cx, -cy), P);
  },
  bounds(G, W, H) {
    const pts = [[0, 0], [W, 0], [W, H], [0, H]].map(([x, y]) => M3.apply(G, x, y));
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const x = Math.min(...xs), y = Math.min(...ys);
    return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y, quad: pts };
  },
  rectInside(Ginv, r, W, H) {
    const e = 0.75;
    for (const [x, y] of [[r.x, r.y], [r.x + r.w, r.y], [r.x + r.w, r.y + r.h], [r.x, r.y + r.h]]) {
      const [u, v] = M3.apply(Ginv, x, y);
      if (!(u >= -e && v >= -e && u <= W + e && v <= H + e)) return false;
    }
    return true;
  },
  // 在影像內找出指定比例、置中的最大裁切框
  fitCrop(geo, W, H, aspect) {
    const G = Geo.forward(geo, W, H);
    const Gi = M3.inv(G);
    const [cx, cy] = M3.apply(G, W / 2, H / 2);
    let lo = 0, hi = Math.max(W, H) * 2;
    for (let i = 0; i < 40; i++) {
      const k = (lo + hi) / 2;
      const w = aspect >= 1 ? k : k * aspect, h = aspect >= 1 ? k / aspect : k;
      if (Geo.rectInside(Gi, { x: cx - w / 2, y: cy - h / 2, w, h }, W, H)) lo = k; else hi = k;
    }
    const w = aspect >= 1 ? lo : lo * aspect, h = aspect >= 1 ? lo / aspect : lo;
    return { x: cx - w / 2, y: cy - h / 2, w, h };
  },
};

// ---------- 曲線：單調三次插值 → LUT ----------
function curveLUT(points, n = 256) {
  const p = points.slice().sort((a, b) => a[0] - b[0]);
  const out = new Float32Array(n);
  if (p.length < 2) { for (let i = 0; i < n; i++) out[i] = i / (n - 1); return out; }
  const k = p.length;
  const dx = [], dy = [], m = [];
  for (let i = 0; i < k - 1; i++) {
    dx[i] = Math.max(1e-6, p[i + 1][0] - p[i][0]);
    dy[i] = (p[i + 1][1] - p[i][1]) / dx[i];
  }
  m[0] = dy[0];
  m[k - 1] = dy[k - 2];
  for (let i = 1; i < k - 1; i++) m[i] = dy[i - 1] * dy[i] <= 0 ? 0 : (dy[i - 1] + dy[i]) / 2;
  for (let i = 0; i < k - 1; i++) {
    if (dy[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
    const a = m[i] / dy[i], b = m[i + 1] / dy[i];
    const s = a * a + b * b;
    if (s > 9) { const t = 3 / Math.sqrt(s); m[i] = t * a * dy[i]; m[i + 1] = t * b * dy[i]; }
  }
  let seg = 0;
  for (let j = 0; j < n; j++) {
    const x = j / (n - 1);
    if (x <= p[0][0]) { out[j] = p[0][1]; continue; }
    if (x >= p[k - 1][0]) { out[j] = p[k - 1][1]; continue; }
    while (seg < k - 2 && x > p[seg + 1][0]) seg++;
    const h = dx[seg], t = (x - p[seg][0]) / h;
    const t2 = t * t, t3 = t2 * t;
    out[j] = (2 * t3 - 3 * t2 + 1) * p[seg][1] + (t3 - 2 * t2 + t) * h * m[seg] +
      (-2 * t3 + 3 * t2) * p[seg + 1][1] + (t3 - t2) * h * m[seg + 1];
    out[j] = Math.min(1, Math.max(0, out[j]));
  }
  return out;
}

// ---------- 著色器 ----------
const VS = `#version 300 es
void main(){ vec2 p = vec2(float((gl_VertexID<<1)&2), float(gl_VertexID&2)); gl_Position = vec4(p*2.0-1.0,0.0,1.0); }`;

const COMMON = `#version 300 es
precision highp float;
precision highp int;
const vec3 LW = vec3(0.2126, 0.7152, 0.0722);
float luma(vec3 c){ return dot(c, LW); }
vec3 toLin(vec3 c){ c = max(c, 0.0); return mix(c/12.92, pow((c+0.055)/1.055, vec3(2.4)), step(0.04045, c)); }
vec3 toSrgb(vec3 c){ c = max(c, 0.0); return mix(c*12.92, 1.055*pow(c, vec3(1.0/2.4))-0.055, step(0.0031308, c)); }
vec3 rgb2hsl(vec3 c){
  float mx = max(c.r, max(c.g, c.b)), mn = min(c.r, min(c.g, c.b));
  float l = (mx+mn)*0.5, d = mx-mn, h = 0.0, s = 0.0;
  if (d > 1e-5) {
    s = l > 0.5 ? d/(2.0-mx-mn) : d/(mx+mn);
    if (mx == c.r) h = (c.g-c.b)/d + (c.g < c.b ? 6.0 : 0.0);
    else if (mx == c.g) h = (c.b-c.r)/d + 2.0;
    else h = (c.r-c.g)/d + 4.0;
    h /= 6.0;
  }
  return vec3(h, s, l);
}
float h2r(float p, float q, float t){
  t = fract(t);
  if (t < 1.0/6.0) return p + (q-p)*6.0*t;
  if (t < 0.5) return q;
  if (t < 2.0/3.0) return p + (q-p)*(2.0/3.0-t)*6.0;
  return p;
}
vec3 hsl2rgb(vec3 h){
  if (h.y < 1e-5) return vec3(h.z);
  float q = h.z < 0.5 ? h.z*(1.0+h.y) : h.z+h.y-h.z*h.y;
  float p = 2.0*h.z-q;
  return vec3(h2r(p,q,h.x+1.0/3.0), h2r(p,q,h.x), h2r(p,q,h.x-1.0/3.0));
}
`;

const ADJ_FS = COMMON + `
uniform sampler2D uSrc;
uniform mat3 uMap;        // 文件像素 → 來源 uv
uniform float uScale;     // 渲染像素 / 文件像素
uniform vec2 uDoc;
uniform int uIsImage;     // 1：影像圖層（框外透明）
uniform int uBypass;
uniform float uTemp, uTint, uExposure, uContrast, uHighlights, uShadows, uWhites, uBlacks;
uniform float uClarity, uDehaze, uVibrance, uSaturation;
uniform float uHslH[8]; uniform float uHslS[8]; uniform float uHslL[8];
uniform vec2 uSplitSh; uniform vec2 uSplitHi; uniform float uBalance;
uniform float uSharpen, uNoise, uVignette, uVigMid, uGrain, uGrainSize;
uniform sampler2D uCurve; uniform int uCurveOn;
uniform sampler2D uDisp; uniform int uHasDisp;
// 鏡頭校正
uniform int uLensOn, uLDModel, uLTca, uLVig;
uniform vec2 uLSize;
uniform float uLScale, uLmm, uLHug, uLVigMM, uLHalfDiag, uLMDist, uLMVig, uLMVigMid, uLCaR, uLCaB;
uniform vec4 uLD; uniform vec2 uLD5; uniform vec3 uLTR, uLTB, uLVK;
out vec4 outColor;

// 取樣梯度在 main() 一開始（一致的控制流程中）計算，避免邊界像素提早 return 造成 mipmap 層級未定義
vec2 gDX, gDY;
vec4 T2(vec2 uv){ return textureGrad(uSrc, uv, gDX, gDY); }
vec2 lensVec(vec2 uv){
  vec2 v = (uv * uLSize - uLSize * 0.5) * uLScale;
  float r = length(v);
  if (r > 1e-6) {
    float rh = r * uLmm / uLHug;
    float k = 1.0;
    if (uLDModel == 1) k = ((uLD.x * rh + uLD.y) * rh + uLD.z) * rh + uLD.w;
    else if (uLDModel == 2) { float r2 = rh * rh; k = 1.0 + uLD5.x * r2 + uLD5.y * r2 * r2; }
    v *= k;
    if (uLMDist != 0.0) { float rn = length(v) / uLHalfDiag; v *= 1.0 + uLMDist * rn * rn; }
  }
  return v;
}
vec2 lensUV(vec2 uv){ return (lensVec(uv) + uLSize * 0.5) / uLSize; }
vec4 lensSample(vec2 uv){
  vec2 v = lensVec(uv);
  vec2 c = uLSize * 0.5;
  vec4 col = T2((c + v) / uLSize);
  if (uLTca == 1 || uLCaR != 0.0 || uLCaB != 0.0) {
    float rh = length(v) * uLmm / uLHug;
    vec2 vR = v, vB = v;
    if (uLTca == 1) { vR *= uLTR.x + (uLTR.y + uLTR.z * rh) * rh; vB *= uLTB.x + (uLTB.y + uLTB.z * rh) * rh; }
    vR *= 1.0 + uLCaR * 0.0025; vB *= 1.0 + uLCaB * 0.0025;
    col.r = T2((c + vR) / uLSize).r;
    col.b = T2((c + vB) / uLSize).b;
  }
  if (uLVig == 1 || uLMVig != 0.0) {
    float gain = 1.0;
    if (uLVig == 1) { float rv = length(v) * uLmm / uLVigMM; float r2 = rv * rv; gain /= max(0.05, 1.0 + (uLVK.x + (uLVK.y + uLVK.z * r2) * r2) * r2); }
    if (uLMVig != 0.0) { float rn = length(v) / uLHalfDiag; gain *= max(0.0, 1.0 + uLMVig * smoothstep(uLMVigMid * 0.9, 1.05, rn)); }
    col.rgb = toSrgb(toLin(col.rgb) * gain);
  }
  return col;
}
vec4 S(vec2 uv){
  if (uHasDisp == 1) uv += textureLod(uDisp, uv, 0.0).xy;
  if (uLensOn == 1) return lensSample(uv);
  return T2(uv);
}
float cv(float v, int ch){
  vec4 t = texture(uCurve, vec2(clamp(v,0.0,1.0)*255.0/256.0 + 0.5/256.0, 0.5));
  return ch==0 ? t.r : ch==1 ? t.g : ch==2 ? t.b : t.a;
}
// 色域壓縮：超出 0–1 的顏色往同亮度的灰色收，避免通道截斷造成色階斷層與色偏
vec3 gamut(vec3 p){
  float L = luma(p);
  float mx = max(p.r, max(p.g, p.b)), mn = min(p.r, min(p.g, p.b));
  if (mx > 1.0 && L < 1.0) p = L + (p - L) * (1.0 - L) / (mx - L);
  if (mn < 0.0 && L > 0.0) p = L + (p - L) * L / (L - mn);
  return p;
}
float hash(vec2 p){ p = fract(p*vec2(443.897, 441.423)); p += dot(p, p.yx+19.19); return fract((p.x+p.y)*p.x); }

void main(){
  vec2 docPx = gl_FragCoord.xy / uScale;
  vec2 uv = (uMap * vec3(docPx, 1.0)).xy;
  gDX = dFdx(uv); gDY = dFdy(uv);
  if (uIsImage == 1 && (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0)) { outColor = vec4(0.0); return; }
  if (uIsImage == 1 && uLensOn == 1) {
    vec2 m = uv;
    if (uHasDisp == 1) m += textureLod(uDisp, uv, 0.0).xy;
    m = lensUV(m);
    if (m.x < -0.001 || m.y < -0.001 || m.x > 1.001 || m.y > 1.001) { outColor = vec4(0.0); return; }
  }
  vec4 src = S(uv);
  vec3 c = src.rgb;
  if (uBypass == 1) { outColor = src; return; }

  vec2 ux = (uMap * vec3(1.0, 0.0, 0.0)).xy;   // 每文件像素的 uv 位移（仿射）
  vec2 uy = (uMap * vec3(0.0, 1.0, 0.0)).xy;

  // 高頻細節（銳化 / 降噪）
  vec3 hp = vec3(0.0);
  if (uSharpen != 0.0 || uNoise != 0.0) {
    float r = 1.0 / uScale;
    vec3 b = vec3(0.0);
    for (int i = 0; i < 8; i++) {
      float a = float(i) * 0.7853982;
      vec2 o = vec2(cos(a), sin(a)) * r * (i % 2 == 0 ? 1.0 : 1.4142);
      b += S(uv + ux*o.x + uy*o.y).rgb;
    }
    hp = c - b / 8.0;
  }
  // 大半徑局部對比（清晰度）
  float lDetail = 0.0;
  if (uClarity != 0.0) {
    float R = 0.007 * max(uDoc.x, uDoc.y);
    float acc = 0.0;
    for (int i = 0; i < 12; i++) {
      float a = float(i) * 0.5235988 + (i % 2 == 0 ? 0.0 : 0.26);
      vec2 o = vec2(cos(a), sin(a)) * R * (i % 2 == 0 ? 1.0 : 0.5);
      acc += luma(S(uv + ux*o.x + uy*o.y).rgb);
    }
    lDetail = luma(c) - acc / 12.0;
  }

  // ---- 線性光空間：白平衡、曝光、去朦朧 ----
  vec3 lin = toLin(c);
  vec3 wb = vec3(1.0 + 0.32*uTemp, 1.0 - 0.28*uTint, 1.0 - 0.32*uTemp);
  wb /= dot(wb, LW);
  lin *= wb * exp2(uExposure);
  if (uDehaze > 0.0) lin = max(lin - 0.035*uDehaze, 0.0) * (1.0 + 0.16*uDehaze);
  else if (uDehaze < 0.0) lin = mix(lin, lin*0.75 + 0.06, -uDehaze*0.6);

  // ---- 感知空間：色階 ----
  vec3 p = toSrgb(lin);
  float bk = -uBlacks * 0.12;
  float wt = 1.0 - uWhites * 0.22;
  p = (p - bk) / (wt - bk);

  // 色調基準：亮度與最大通道的平均（飽和色不會被當成陰影過度提亮，也不易爆掉）
  float L = 0.5 * luma(p) + 0.5 * max(p.r, max(p.g, p.b));
  float Lc = clamp(L, 0.0, 1.0);
  float ws = 1.0 - smoothstep(0.0, 0.62, Lc);
  float wh = smoothstep(0.38, 1.0, Lc);
  float Lp = L + uShadows * ws * (0.6 - Lc) * 0.75;
  if (uHighlights < 0.0) Lp = mix(Lp, Lp - (Lp - 0.42) * 0.55, -uHighlights * wh) - max(L - 1.0, 0.0) * (-uHighlights) * 0.5;
  else Lp += uHighlights * wh * 0.3;
  if (L > 1e-4) p *= Lp / L; else p += Lp - L;
  p = gamut(p);
  L = luma(p);
  Lc = clamp(L, 0.0, 1.0);

  // 清晰度 / 銳化 / 降噪
  float mid = 1.0 - pow(abs(Lc * 2.0 - 1.0), 2.0);
  p += vec3(uClarity * lDetail * 1.6 * (0.35 + 0.65 * mid));
  p += hp * (uSharpen * 1.6 - uNoise * 0.95);
  if (uDehaze > 0.0) p = mix(vec3(luma(p)), p, 1.0 + uDehaze * 0.25);

  // 對比
  float k = uContrast >= 0.0 ? 1.0 + uContrast * 0.85 : 1.0 + uContrast * 0.6;
  p = (p - 0.5) * k + 0.5;
  p = clamp(gamut(p), 0.0, 1.0);

  // 曲線（主曲線 + 各色版）
  if (uCurveOn == 1) {
    p = vec3(cv(p.r,0), cv(p.g,0), cv(p.b,0));
    p = vec3(cv(p.r,1), cv(p.g,2), cv(p.b,3));
  }

  // 自然飽和度 / 飽和度
  L = luma(p);
  float mx = max(p.r, max(p.g, p.b)), mn = min(p.r, min(p.g, p.b));
  float sat = mx - mn;
  if (uVibrance != 0.0) {
    vec3 hs = rgb2hsl(p);
    float skin = 1.0 - smoothstep(0.0, 0.07, abs(hs.x - 0.07)) * 0.5;
    float amt = uVibrance * (uVibrance > 0.0 ? (1.0 - sat) * skin : 1.0);
    p = mix(vec3(L), p, 1.0 + amt);
  }
  p = mix(vec3(L), p, 1.0 + uSaturation);
  p = clamp(gamut(p), 0.0, 1.0);

  // HSL 八色
  vec3 hsl = rgb2hsl(p);
  if (hsl.y > 0.001) {
    float cent[9] = float[9](0.0, 30.0, 60.0, 120.0, 180.0, 240.0, 270.0, 300.0, 360.0);
    float hd = hsl.x * 360.0;
    float dh = 0.0, ds = 0.0, dl = 0.0;
    for (int i = 0; i < 8; i++) {
      if (hd >= cent[i] && hd < cent[i+1]) {
        float t = (hd - cent[i]) / (cent[i+1] - cent[i]);
        int j = (i + 1) % 8;
        dh = mix(uHslH[i], uHslH[j], t);
        ds = mix(uHslS[i], uHslS[j], t);
        dl = mix(uHslL[i], uHslL[j], t);
      }
    }
    float w = smoothstep(0.0, 0.18, hsl.y);
    if (dh != 0.0 || ds != 0.0 || dl != 0.0) {
      vec3 h2 = vec3(fract(hsl.x + dh * w * 30.0 / 360.0 + 1.0), clamp(hsl.y * (1.0 + ds * w), 0.0, 1.0), hsl.z);
      vec3 q = hsl2rgb(h2);
      float lq = luma(q);
      float target = lq * (1.0 + dl * w * 0.6);
      p = lq > 1e-4 ? q * (target / lq) : q;
    }
  }

  // 色調分離
  if (uSplitSh.y > 0.0 || uSplitHi.y > 0.0) {
    L = clamp(luma(p), 0.0, 1.0);
    float piv = 0.5 + uBalance * 0.35;
    float wS = 1.0 - smoothstep(0.0, piv + 0.25, L);
    float wH = smoothstep(piv - 0.25, 1.0, L);
    vec3 sc = hsl2rgb(vec3(uSplitSh.x, 1.0, 0.5));
    vec3 hc = hsl2rgb(vec3(uSplitHi.x, 1.0, 0.5));
    p += (sc - luma(sc)) * uSplitSh.y * 0.45 * wS;
    p += (hc - luma(hc)) * uSplitHi.y * 0.45 * wH;
  }

  // 暈影
  if (uVignette != 0.0) {
    vec2 rel = (docPx - uDoc * 0.5) / (uDoc * 0.5);
    float r = length(rel) / 1.4142;
    float v = smoothstep(uVigMid * 0.85, uVigMid * 0.85 + 0.55, r);
    p = uVignette < 0.0 ? p * (1.0 + uVignette * v) : p + (1.0 - p) * uVignette * v;
  }
  // 顆粒
  if (uGrain > 0.0) {
    vec2 g = floor(docPx / max(uGrainSize, 0.5));
    float n = hash(g) + hash(g + 17.3) - 1.0;
    float Lg = clamp(luma(p), 0.0, 1.0);
    p += n * uGrain * 0.22 * (1.0 - abs(Lg - 0.5));
  }

  outColor = vec4(clamp(gamut(p), 0.0, 1.0), src.a);
}`;

const COMP_FS = COMMON + `
uniform sampler2D uBase, uTop, uMask;
uniform int uHasMask, uMode, uIsAdjust;
uniform float uOpacity;
uniform vec2 uRes;
out vec4 outColor;

vec3 setLum(vec3 c, float l){
  c += l - luma(c);
  float L = luma(c), n = min(c.r, min(c.g, c.b)), x = max(c.r, max(c.g, c.b));
  if (n < 0.0) c = L + (c - L) * L / max(L - n, 1e-5);
  if (x > 1.0) c = L + (c - L) * (1.0 - L) / max(x - L, 1e-5);
  return c;
}
float satOf(vec3 c){ return max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b)); }
vec3 setSat(vec3 c, float s){
  float mx = max(c.r, max(c.g, c.b)), mn = min(c.r, min(c.g, c.b));
  return mx > mn ? (c - mn) * s / (mx - mn) : vec3(0.0);
}
float sl(float b, float s){
  if (s <= 0.5) return b - (1.0 - 2.0*s) * b * (1.0 - b);
  float d = b <= 0.25 ? ((16.0*b - 12.0)*b + 4.0)*b : sqrt(b);
  return b + (2.0*s - 1.0) * (d - b);
}
vec3 blend(vec3 b, vec3 s, int m){
  if (m == 1) return b * s;                                                  // 色彩增值
  if (m == 2) return b + s - b * s;                                          // 濾色
  if (m == 3) return mix(2.0*b*s, 1.0 - 2.0*(1.0-b)*(1.0-s), step(0.5, b)); // 覆蓋
  if (m == 4) return vec3(sl(b.r,s.r), sl(b.g,s.g), sl(b.b,s.b));           // 柔光
  if (m == 5) return mix(2.0*b*s, 1.0 - 2.0*(1.0-b)*(1.0-s), step(0.5, s)); // 實光
  if (m == 6) return min(b, s);                                              // 變暗
  if (m == 7) return max(b, s);                                              // 變亮
  if (m == 8) return mix(min(vec3(1.0), b / max(1.0 - s, 1e-4)), vec3(0.0), step(b, vec3(0.0)));  // 加亮顏色
  if (m == 9) return mix(1.0 - min(vec3(1.0), (1.0 - b) / max(s, 1e-4)), vec3(1.0), step(1.0, b)); // 加深顏色
  if (m == 10) return abs(b - s);                                            // 差異化
  if (m == 11) return b + s - 2.0 * b * s;                                   // 排除
  if (m == 12) return min(b + s, 1.0);                                       // 線性加亮
  if (m == 13) return setLum(setSat(s, satOf(b)), luma(b));                  // 色相
  if (m == 14) return setLum(setSat(b, satOf(s)), luma(b));                  // 飽和度
  if (m == 15) return setLum(s, luma(b));                                    // 顏色
  if (m == 16) return setLum(b, luma(s));                                    // 明度
  return s;
}
void main(){
  vec2 uv = gl_FragCoord.xy / uRes;
  vec4 base = texture(uBase, uv);
  vec4 top = texture(uTop, uv);
  float m = uHasMask == 1 ? texture(uMask, uv).r : 1.0;
  if (uIsAdjust == 1) { outColor = vec4(mix(base.rgb, top.rgb, uOpacity * m), base.a); return; }
  float as = top.a * uOpacity * m, ab = base.a;
  vec3 Cs = (1.0 - ab) * top.rgb + ab * clamp(blend(base.rgb, top.rgb, uMode), 0.0, 1.0);
  vec3 co = as * Cs + (1.0 - as) * ab * base.rgb;
  float ao = as + ab * (1.0 - as);
  outColor = vec4(ao > 1e-5 ? co / ao : vec3(0.0), ao);
}`;

const GEO_FS = COMMON + `
uniform sampler2D uAcc, uOverlay;
uniform mat3 uToOut;     // 片段像素 → 輸出像素
uniform mat3 uOutToDoc;  // 輸出像素 → 文件像素（投影）
uniform vec2 uDoc, uOutSize;
uniform float uViewH;
uniform int uFlip, uExport, uOverlayOn;
uniform vec3 uBg;
out vec4 outColor;
void main(){
  vec2 fp = gl_FragCoord.xy;
  if (uFlip == 1) fp.y = uViewH - fp.y;
  vec2 o = (uToOut * vec3(fp, 1.0)).xy;
  if (uExport == 0 && (o.x < 0.0 || o.y < 0.0 || o.x > uOutSize.x || o.y > uOutSize.y)) { outColor = vec4(uBg, 1.0); return; }
  vec3 d = uOutToDoc * vec3(o, 1.0);
  vec2 uv = (d.xy / d.z) / uDoc;
  bool inside = uv.x >= 0.0 && uv.y >= 0.0 && uv.x <= 1.0 && uv.y <= 1.0;
  vec4 c = inside ? texture(uAcc, uv) : vec4(0.0);
  if (uExport == 1) { outColor = c; return; }
  if (uOverlayOn == 1 && inside) {
    float mv = texture(uOverlay, uv).r;
    c.rgb = mix(c.rgb, vec3(1.0, 0.15, 0.2), (1.0 - mv) * 0.55);
  }
  vec2 ck = floor(fp / 8.0);
  vec3 chk = mix(vec3(0.42), vec3(0.55), mod(ck.x + ck.y, 2.0));
  outColor = vec4(mix(chk, c.rgb, c.a), 1.0);
}`;

const COPY_FS = `#version 300 es
precision highp float;
uniform sampler2D uSrc; uniform vec2 uSize;
out vec4 o;
void main(){ o = textureLod(uSrc, gl_FragCoord.xy / uSize, 0.0); }`;

const REGION_FS = `#version 300 es
precision highp float;
uniform sampler2D uSrc; uniform vec2 uSize; uniform vec4 uRect; uniform vec2 uOut;
out vec4 o;
void main(){ vec2 p = uRect.xy + gl_FragCoord.xy / uOut * uRect.zw; o = texture(uSrc, p / uSize); }`;

// 修復：以「均值座標內插」把邊界色差平滑地帶入（近似 Poisson 融合）
const HEAL_FS = `#version 300 es
precision highp float;
uniform sampler2D uR; uniform vec2 uSize, uDst, uFrom;
uniform float uRad, uFeather, uOpacity;
uniform int uHeal;
out vec4 o;
vec4 T(vec2 p){ return textureLod(uR, p / uSize, 0.0); }
void main(){
  vec2 p = gl_FragCoord.xy;
  vec2 d = p - uDst;
  float dist = length(d);
  vec4 cur = T(p);
  if (dist > uRad) { o = cur; return; }
  vec3 col = T(uFrom + d).rgb;
  if (uHeal == 1) {
    vec3 num = vec3(0.0); float den = 0.0;
    float rb = uRad * 1.04 + 1.0;
    for (int i = 0; i < 40; i++) {
      float a = float(i) * 0.15707963;
      vec2 b = vec2(cos(a), sin(a)) * rb;
      vec3 diff = T(uDst + b).rgb - T(uFrom + b).rgb;
      vec2 q = d - b;
      float w = 1.0 / max(dot(q, q), 0.25);
      num += diff * w; den += w;
    }
    col += num / den;
  }
  float f = 1.0 - smoothstep(uRad * (1.0 - uFeather), uRad, dist);
  o = vec4(mix(cur.rgb, max(col, 0.0), f * uOpacity), cur.a);
}`;

// 浮點 → 半浮點位元
const _f32 = new Float32Array(1), _u32 = new Uint32Array(_f32.buffer);
function toHalf(v) {
  _f32[0] = v;
  const x = _u32[0];
  const sign = (x >> 16) & 0x8000;
  let e = ((x >> 23) & 0xff) - 127 + 15;
  let m = x & 0x7fffff;
  if (e <= 0) { if (e < -10) return sign; m = (m | 0x800000) >> (1 - e); return sign | ((m + 0x1000) >> 13); }
  if (e >= 31) return sign | 0x7c00;
  const hv = sign | (e << 10) | ((m + 0x1000) >> 13);
  return hv;
}
let HALF16 = null; // 16-bit 整數 → 半浮點對照表
function half16LUT() {
  if (!HALF16) { HALF16 = new Uint16Array(65536); for (let i = 0; i < 65536; i++) HALF16[i] = toHalf(i / 65535); }
  return HALF16;
}

const BLEND_MODES = [
  ['normal', '正常'], ['multiply', '色彩增值'], ['screen', '濾色'], ['overlay', '覆蓋'],
  ['softlight', '柔光'], ['hardlight', '實光'], ['darken', '變暗'], ['lighten', '變亮'],
  ['dodge', '加亮顏色'], ['burn', '加深顏色'], ['difference', '差異化'], ['exclusion', '排除'],
  ['add', '線性加亮'], ['hue', '色相'], ['saturation', '飽和度'], ['color', '顏色'], ['luminosity', '明度'],
];
const BLEND_INDEX = Object.fromEntries(BLEND_MODES.map(([k], i) => [k, i]));

class Engine {
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', { premultipliedAlpha: false, preserveDrawingBuffer: true, antialias: false, alpha: false });
    if (!gl) throw new Error('此電腦不支援 WebGL2');
    this.gl = gl;
    this.canvas = canvas;
    this.float = !!gl.getExtension('EXT_color_buffer_float');
    gl.getExtension('OES_texture_float_linear');
    this.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.vao = gl.createVertexArray();
    this.progs = {
      adj: this._prog(ADJ_FS),
      comp: this._prog(COMP_FS),
      geo: this._prog(GEO_FS),
      copy: this._prog(COPY_FS),
      heal: this._prog(HEAL_FS),
      region: this._prog(REGION_FS),
    };
    this.zeroDisp = this.createDispTex(1, 1, new Float32Array(2));
    this.retouchCache = new Map();
    this.targets = {};
    this.white = this._solidTex(255);
    this.idCurve = this._makeCurveTex(null);
    this.curveCache = new Map();
  }

  _prog(fs) {
    const gl = this.gl;
    const mk = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, mk(gl.VERTEX_SHADER, VS));
    gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const loc = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(p, i);
      const name = info.name.replace(/\[0\]$/, '');
      loc[name] = gl.getUniformLocation(p, info.name);
    }
    return { p, loc };
  }

  _solidTex(v) {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([v, v, v, 255]));
    this._params(gl.LINEAR);
    return t;
  }

  _params(min) {
    const gl = this.gl;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, min);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  // 來源影像（ImageBitmap / Canvas）→ 具 mipmap 的貼圖
  createSource(img) {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.generateMipmap(gl.TEXTURE_2D);
    this._params(gl.LINEAR_MIPMAP_LINEAR);
    return t;
  }

  _mipStorage(w, h, float) {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    const levels = Math.floor(Math.log2(Math.max(w, h))) + 1;
    gl.texStorage2D(gl.TEXTURE_2D, levels, float ? gl.RGBA16F : gl.RGBA8, w, h);
    this._params(gl.LINEAR_MIPMAP_LINEAR);
    return t;
  }

  /** 16-bit RGB（LibRaw 輸出）→ RGBA16F 貼圖，分段上傳以節省記憶體 */
  createSourceRGB16(w, h, rgb) {
    const gl = this.gl;
    const t = this._mipStorage(w, h, true);
    const lut = half16LUT();
    const one = toHalf(1);
    const rows = Math.max(1, Math.floor(4 * 1024 * 1024 / (w * 4)));
    const buf = new Uint16Array(w * rows * 4);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    for (let y0 = 0; y0 < h; y0 += rows) {
      const n = Math.min(rows, h - y0);
      let si = y0 * w * 3, di = 0;
      for (let i = 0, e = n * w; i < e; i++) {
        buf[di] = lut[rgb[si]]; buf[di + 1] = lut[rgb[si + 1]]; buf[di + 2] = lut[rgb[si + 2]]; buf[di + 3] = one;
        si += 3; di += 4;
      }
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, y0, w, n, gl.RGBA, gl.HALF_FLOAT, buf.subarray(0, n * w * 4));
    }
    gl.generateMipmap(gl.TEXTURE_2D);
    return t;
  }

  /**
   * 讀取來源貼圖的一個區塊（來源像素座標），縮放成 outW×outH，回傳 Float32 RGBA（0–1，第 0 列為頂端）
   */
  readRegion(tex, srcW, srcH, x, y, w, h, outW, outH) {
    const gl = this.gl;
    const t = this._target('region', outW, outH, true);
    const P = this.progs.region;
    gl.useProgram(P.p);
    this._bindTex(0, tex); gl.uniform1i(P.loc.uSrc, 0);
    gl.uniform2f(P.loc.uSize, srcW, srcH);
    gl.uniform4f(P.loc.uRect, x, y, w, h);
    gl.uniform2f(P.loc.uOut, outW, outH);
    this._draw(t);
    const out = new Float32Array(outW * outH * 4);
    if (this.float) gl.readPixels(0, 0, outW, outH, gl.RGBA, gl.FLOAT, out);
    else { const b = new Uint8Array(outW * outH * 4); gl.readPixels(0, 0, outW, outH, gl.RGBA, gl.UNSIGNED_BYTE, b); for (let i = 0; i < b.length; i++) out[i] = b[i] / 255; }
    this.releaseTarget('region');
    return out;
  }

  _uploadU16(x, y, w, h, data, ch) {
    // data：Uint16 RGB 或 RGBA（0–65535），轉成半浮點後分段上傳到目前綁定的貼圖
    const gl = this.gl;
    const lut = half16LUT(), one = toHalf(1);
    const rows = Math.max(1, Math.floor(4 * 1024 * 1024 / (w * 4)));
    const buf = new Uint16Array(w * rows * 4);
    for (let y0 = 0; y0 < h; y0 += rows) {
      const n = Math.min(rows, h - y0);
      let si = y0 * w * ch, di = 0;
      for (let i = 0, e = n * w; i < e; i++) {
        buf[di] = lut[data[si]]; buf[di + 1] = lut[data[si + 1]]; buf[di + 2] = lut[data[si + 2]];
        buf[di + 3] = ch === 4 ? lut[data[si + 3]] : one;
        si += ch; di += 4;
      }
      gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y + y0, w, n, gl.RGBA, gl.HALF_FLOAT, buf.subarray(0, n * w * 4));
    }
  }

  /** Uint16 RGB/RGBA → RGBA16F 來源貼圖（具 mipmap） */
  createSourceFromU16(w, h, data, ch = 4) {
    const gl = this.gl;
    const t = this._mipStorage(w, h, true);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    this._uploadU16(0, 0, w, h, data, ch);
    gl.generateMipmap(gl.TEXTURE_2D);
    return t;
  }

  /** 衍生來源：複製底圖，再貼上修補塊 patches=[{x,y,w,h,data(Uint16 RGBA)}] */
  createDerived(baseTex, w, h, patches) {
    const gl = this.gl;
    const tex = this._mipStorage(w, h, true);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const P = this.progs.copy;
    gl.useProgram(P.p);
    this._bindTex(0, baseTex); gl.uniform1i(P.loc.uSrc, 0);
    gl.uniform2f(P.loc.uSize, w, h);
    gl.viewport(0, 0, w, h);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fb);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    for (const p of patches) this._uploadU16(p.x, p.y, p.w, p.h, p.data, 4);
    gl.generateMipmap(gl.TEXTURE_2D);
    return tex;
  }

  /** 液化位移場（以 uv 為單位的 RG 浮點） */
  createDispTex(w, h, data) {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG16F, w, h, 0, gl.RG, gl.FLOAT, data);
    this._params(gl.LINEAR);
    return t;
  }
  updateDispTex(t, w, h, data) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RG, gl.FLOAT, data);
  }

  /**
   * 修復點：回傳套用後的來源貼圖（快取，修復點改變時才重算）
   * src: { tex, w, h, float }；spots: [{x,y,sx,sy,r,feather,opacity,mode}]（來源像素座標，y 向下）
   */
  retouch(id, src, spots) {
    const gl = this.gl;
    const key = JSON.stringify(spots);
    let c = this.retouchCache.get(id);
    if (c && c.key === key && c.srcTex === src.tex) return c.tex;
    const float = !!src.float && this.float;
    if (!c || c.w !== src.w || c.h !== src.h || c.float !== float || c.srcTex !== src.tex) {
      if (c) { gl.deleteTexture(c.tex); gl.deleteFramebuffer(c.fb); }
      const tex = this._mipStorage(src.w, src.h, float);
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      c = { tex, fb, w: src.w, h: src.h, float };
      this.retouchCache.set(id, c);
    }
    c.key = key; c.srcTex = src.tex;
    // 1. 複製原圖
    const P = this.progs.copy;
    gl.useProgram(P.p);
    this._bindTex(0, src.tex); gl.uniform1i(P.loc.uSrc, 0);
    gl.uniform2f(P.loc.uSize, src.w, src.h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, c.fb);
    gl.viewport(0, 0, src.w, src.h);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    // 2. 逐點修復（只處理該點的範圍，再複製回來）
    if (spots.length) {
      const S = this._target('heal_s', src.w, src.h, float);
      const H = this.progs.heal;
      gl.useProgram(H.p);
      gl.uniform2f(H.loc.uSize, src.w, src.h);
      for (const sp of spots) {
        const r = Math.max(1, sp.r);
        const x0 = Math.max(0, Math.floor(sp.x - r - 2)), y0 = Math.max(0, Math.floor(sp.y - r - 2));
        const x1 = Math.min(src.w, Math.ceil(sp.x + r + 2)), y1 = Math.min(src.h, Math.ceil(sp.y + r + 2));
        if (x1 <= x0 || y1 <= y0) continue;
        this._bindTex(0, c.tex); gl.uniform1i(H.loc.uR, 0);
        gl.uniform2f(H.loc.uDst, sp.x, sp.y);
        gl.uniform2f(H.loc.uFrom, sp.sx, sp.sy);
        gl.uniform1f(H.loc.uRad, r);
        gl.uniform1f(H.loc.uFeather, clamp01(sp.feather / 100));
        gl.uniform1f(H.loc.uOpacity, clamp01(sp.opacity / 100));
        gl.uniform1i(H.loc.uHeal, sp.mode === 'clone' ? 0 : 1);
        gl.bindFramebuffer(gl.FRAMEBUFFER, S.fb);
        gl.viewport(0, 0, src.w, src.h);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(x0, y0, x1 - x0, y1 - y0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.disable(gl.SCISSOR_TEST);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, S.fb);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, c.fb);
        gl.blitFramebuffer(x0, y0, x1, y1, x0, y0, x1, y1, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
      }
      this.releaseTarget('heal_s');
    }
    gl.bindTexture(gl.TEXTURE_2D, c.tex);
    gl.generateMipmap(gl.TEXTURE_2D);
    return c.tex;
  }
  dropRetouch(id) {
    const ids = id ? [id] : [...this.retouchCache.keys()];
    for (const k of ids) {
      const c = this.retouchCache.get(k);
      if (!c) continue;
      this.gl.deleteTexture(c.tex); this.gl.deleteFramebuffer(c.fb);
      this.retouchCache.delete(k);
    }
  }

  createMaskTex(canvas) {
    const gl = this.gl;
    const t = gl.createTexture();
    this.updateMaskTex(t, canvas);
    return t;
  }

  updateMaskTex(t, canvas) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    this._params(gl.LINEAR);
  }

  deleteTex(t) { if (t) this.gl.deleteTexture(t); }

  _makeCurveTex(curves) {
    const gl = this.gl;
    const data = new Float32Array(256 * 4);
    const ch = curves ? [curves.rgb, curves.r, curves.g, curves.b].map((p) => curveLUT(p)) : null;
    for (let i = 0; i < 256; i++)
      for (let c = 0; c < 4; c++) data[i * 4 + c] = ch ? ch[c][i] : i / 255;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, 256, 1, 0, gl.RGBA, gl.FLOAT, data);
    this._params(gl.LINEAR);
    return t;
  }

  _curveTex(curves) {
    const key = JSON.stringify(curves);
    if (this.curveCache.has(key)) return this.curveCache.get(key);
    if (this.curveCache.size > 64) {
      for (const t of this.curveCache.values()) this.gl.deleteTexture(t);
      this.curveCache.clear();
    }
    const t = this._makeCurveTex(curves);
    this.curveCache.set(key, t);
    return t;
  }

  _target(name, w, h, float = true) {
    const gl = this.gl;
    let t = this.targets[name];
    if (t && t.w === w && t.h === h && t.float === float) return t;
    if (t) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); }
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const useF = float && this.float;
    gl.texImage2D(gl.TEXTURE_2D, 0, useF ? gl.RGBA16F : gl.RGBA8, w, h, 0, gl.RGBA, useF ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, null);
    this._params(gl.LINEAR);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    t = this.targets[name] = { tex, fb, w, h, float };
    return t;
  }

  releaseTarget(name) {
    const t = this.targets[name];
    if (!t) return;
    this.gl.deleteTexture(t.tex);
    this.gl.deleteFramebuffer(t.fb);
    delete this.targets[name];
  }

  _bindTex(unit, tex) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
  }

  _draw(target) {
    const gl = this.gl;
    if (target) { gl.bindFramebuffer(gl.FRAMEBUFFER, target.fb); gl.viewport(0, 0, target.w, target.h); }
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  _setAdj(loc, a) {
    const gl = this.gl;
    const f = (n, v) => loc[n] && gl.uniform1f(loc[n], v);
    f('uTemp', a.temp / 100); f('uTint', a.tint / 100); f('uExposure', a.exposure);
    f('uContrast', a.contrast / 100); f('uHighlights', a.highlights / 100); f('uShadows', a.shadows / 100);
    f('uWhites', a.whites / 100); f('uBlacks', a.blacks / 100);
    f('uClarity', a.clarity / 100); f('uDehaze', a.dehaze / 100);
    f('uVibrance', a.vibrance / 100); f('uSaturation', a.saturation / 100);
    gl.uniform1fv(loc.uHslH, a.hsl.h.map((v) => v / 100));
    gl.uniform1fv(loc.uHslS, a.hsl.s.map((v) => v / 100));
    gl.uniform1fv(loc.uHslL, a.hsl.l.map((v) => v / 100));
    gl.uniform2f(loc.uSplitSh, a.shHue / 360, a.shSat / 100);
    gl.uniform2f(loc.uSplitHi, a.hiHue / 360, a.hiSat / 100);
    f('uBalance', a.balance / 100);
    f('uSharpen', a.sharpen / 100); f('uNoise', a.noise / 100);
    f('uVignette', a.vignette / 100); f('uVigMid', a.vigMid / 100);
    f('uGrain', a.grain / 100); f('uGrainSize', a.grainSize);
    const on = !isIdentityCurves(a.curves);
    gl.uniform1i(loc.uCurveOn, on ? 1 : 0);
    this._bindTex(1, on ? this._curveTex(a.curves) : this.idCurve);
    gl.uniform1i(loc.uCurve, 1);
  }

  _setLens(loc, M) {
    const gl = this.gl;
    const on = !!(M && M.on);
    gl.uniform1i(loc.uLensOn, on ? 1 : 0);
    if (!on) return;
    gl.uniform2f(loc.uLSize, M.w, M.h);
    gl.uniform1f(loc.uLScale, M.scale); gl.uniform1f(loc.uLmm, M.mmpp); gl.uniform1f(loc.uLHug, M.huginMM);
    gl.uniform1f(loc.uLVigMM, M.vigMM); gl.uniform1f(loc.uLHalfDiag, M.halfDiag);
    gl.uniform1i(loc.uLDModel, M.dModel); gl.uniform4fv(loc.uLD, M.D); gl.uniform2fv(loc.uLD5, M.D5);
    gl.uniform1i(loc.uLTca, M.tca ? 1 : 0); gl.uniform3fv(loc.uLTR, M.TR); gl.uniform3fv(loc.uLTB, M.TB);
    gl.uniform1i(loc.uLVig, M.vigOn ? 1 : 0); gl.uniform3fv(loc.uLVK, M.VK);
    gl.uniform1f(loc.uLMDist, M.mDist); gl.uniform1f(loc.uLMVig, M.mVig); gl.uniform1f(loc.uLMVigMid, M.mVigMid);
    gl.uniform1f(loc.uLCaR, M.caR); gl.uniform1f(loc.uLCaB, M.caB);
  }

  /**
   * 渲染所有圖層到累積緩衝。
   * layers: [{type, visible, opacity, blend, adj, tex, w, h, tx:{x,y,scale,rot}, maskTex}]
   */
  composite(layers, W, H, s, opts = {}) {
    const gl = this.gl;
    const rw = Math.max(1, Math.round(W * s)), rh = Math.max(1, Math.round(H * s));
    const pre = opts.prefix || 'v';
    let cur = this._target(pre + 'A', rw, rh);
    let nxt = this._target(pre + 'B', rw, rh);
    const tmp = this._target(pre + 'T', rw, rh);
    gl.bindFramebuffer(gl.FRAMEBUFFER, cur.fb);
    gl.viewport(0, 0, rw, rh);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const sx = rw / W, sy = rh / H;
    const scale = (sx + sy) / 2;

    for (const L of layers) {
      if (!L.visible) continue;
      if (L.type === 'image' && !L.tex) continue;
      // 第一階段：調整
      const A = this.progs.adj;
      gl.useProgram(A.p);
      let map;
      if (L.type === 'image') {
        const t = L.tx;
        const fwd = M3.mul(M3.T(t.x, t.y), M3.R(t.rot * Math.PI / 180), M3.S(t.scale), M3.T(-L.w / 2, -L.h / 2));
        map = M3.mul(M3.S(1 / L.w, 1 / L.h), M3.inv(fwd));
        this._bindTex(0, (!opts.bypass && L.retouchTex) || L.tex);
      } else {
        map = M3.S(1 / W, 1 / H);
        this._bindTex(0, cur.tex);
      }
      gl.uniform1i(A.loc.uSrc, 0);
      gl.uniformMatrix3fv(A.loc.uMap, true, map);
      gl.uniform1f(A.loc.uScale, scale);
      gl.uniform2f(A.loc.uDoc, W, H);
      gl.uniform1i(A.loc.uIsImage, L.type === 'image' ? 1 : 0);
      gl.uniform1i(A.loc.uBypass, opts.bypass ? 1 : 0);
      this._setAdj(A.loc, L.adj);
      const useDisp = L.type === 'image' && L.dispTex && !opts.bypass;
      this._bindTex(3, useDisp ? L.dispTex : this.zeroDisp);
      gl.uniform1i(A.loc.uDisp, 3);
      gl.uniform1i(A.loc.uHasDisp, useDisp ? 1 : 0);
      this._setLens(A.loc, L.type === 'image' && !opts.bypass ? L.lens : null);
      this._draw(tmp);

      // 第二階段：合成
      const C = this.progs.comp;
      gl.useProgram(C.p);
      this._bindTex(0, cur.tex); gl.uniform1i(C.loc.uBase, 0);
      this._bindTex(1, tmp.tex); gl.uniform1i(C.loc.uTop, 1);
      this._bindTex(2, L.maskTex || this.white); gl.uniform1i(C.loc.uMask, 2);
      gl.uniform1i(C.loc.uHasMask, L.maskTex ? 1 : 0);
      gl.uniform1i(C.loc.uMode, BLEND_INDEX[L.blend] || 0);
      gl.uniform1i(C.loc.uIsAdjust, L.type === 'adjust' ? 1 : 0);
      gl.uniform1f(C.loc.uOpacity, L.opacity / 100);
      gl.uniform2f(C.loc.uRes, rw, rh);
      this._draw(nxt);
      [cur, nxt] = [nxt, cur];
    }
    // 讓結果固定在 A
    if (cur !== this.targets[pre + 'A']) {
      const a = this.targets[pre + 'A'];
      this.targets[pre + 'A'] = cur;
      this.targets[pre + 'B'] = a;
    }
    return cur;
  }

  /** 把累積結果透過幾何轉換畫到螢幕 */
  present(acc, { W, H, toOut, outToDoc, outW, outH, bg, overlayTex }) {
    const gl = this.gl;
    const G = this.progs.geo;
    gl.useProgram(G.p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    this._bindTex(0, acc.tex); gl.uniform1i(G.loc.uAcc, 0);
    this._bindTex(1, overlayTex || this.white); gl.uniform1i(G.loc.uOverlay, 1);
    gl.uniform1i(G.loc.uOverlayOn, overlayTex ? 1 : 0);
    gl.uniformMatrix3fv(G.loc.uToOut, true, toOut);
    gl.uniformMatrix3fv(G.loc.uOutToDoc, true, outToDoc);
    gl.uniform2f(G.loc.uDoc, W, H);
    gl.uniform2f(G.loc.uOutSize, outW, outH);
    gl.uniform1f(G.loc.uViewH, this.canvas.height);
    gl.uniform1i(G.loc.uFlip, 1);
    gl.uniform1i(G.loc.uExport, 0);
    gl.uniform3fv(G.loc.uBg, bg || [0.1, 0.1, 0.11]);
    this._draw(null);
  }

  /** 以幾何轉換輸出到 8-bit 緩衝並讀回像素（第 0 列 = 頂端） */
  readOut(acc, { W, H, outToDoc, outW, outH, name = 'out' }) {
    const gl = this.gl;
    const t = this._target(name, outW, outH, false);
    const G = this.progs.geo;
    gl.useProgram(G.p);
    this._bindTex(0, acc.tex); gl.uniform1i(G.loc.uAcc, 0);
    this._bindTex(1, this.white); gl.uniform1i(G.loc.uOverlay, 1);
    gl.uniform1i(G.loc.uOverlayOn, 0);
    gl.uniformMatrix3fv(G.loc.uToOut, true, M3.I());
    gl.uniformMatrix3fv(G.loc.uOutToDoc, true, outToDoc);
    gl.uniform2f(G.loc.uDoc, W, H);
    gl.uniform2f(G.loc.uOutSize, outW, outH);
    gl.uniform1i(G.loc.uFlip, 0);
    gl.uniform1i(G.loc.uExport, 1);
    this._draw(t);
    const px = new Uint8Array(outW * outH * 4);
    gl.readPixels(0, 0, outW, outH, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return px;
  }

  /** 讀回累積緩衝中某文件座標附近的平均色（0–1） */
  samplePixel(acc, W, H, x, y, r = 2) {
    const gl = this.gl;
    const px = Math.round(x / W * acc.w), py = Math.round(y / H * acc.h);
    const x0 = Math.max(0, px - r), y0 = Math.max(0, py - r);
    const w = Math.min(acc.w - x0, r * 2 + 1), h = Math.min(acc.h - y0, r * 2 + 1);
    if (w <= 0 || h <= 0) return null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, acc.fb);
    const isF = acc.float && this.float;
    const buf = isF ? new Float32Array(w * h * 4) : new Uint8Array(w * h * 4);
    gl.readPixels(x0, y0, w, h, gl.RGBA, isF ? gl.FLOAT : gl.UNSIGNED_BYTE, buf);
    const k = isF ? 1 : 1 / 255;
    let R = 0, G = 0, B = 0, n = 0;
    for (let i = 0; i < w * h; i++) {
      if (buf[i * 4 + 3] * k < 0.01) continue;
      R += buf[i * 4] * k; G += buf[i * 4 + 1] * k; B += buf[i * 4 + 2] * k; n++;
    }
    return n ? [R / n, G / n, B / n] : null;
  }
}

function clamp01(v) { return Math.min(1, Math.max(0, v)); }

function isIdentityCurves(c) {
  if (!c) return true;
  return ['rgb', 'r', 'g', 'b'].every((k) => {
    const p = c[k];
    return p.length === 2 && p[0][0] === 0 && p[0][1] === 0 && p[1][0] === 1 && p[1][1] === 1;
  });
}

window.LumenEngine = { Engine, M3, Geo, curveLUT, BLEND_MODES, isIdentityCurves };
})();
