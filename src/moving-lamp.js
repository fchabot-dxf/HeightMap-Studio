// src/moving-lamp.js — Photos with a moving lamp: any number of hand-held photos of the same relief, lit by one lamp moved
// around between shots, turned into a height map. Pure JS (no DOM, no OpenCV) so Node tests run it directly; the app runs
// it in a worker.
//
// The steps (each a function below, exported for the tests):
//   1. alignPhotos: the phone drifts between shots, so every photo is warped onto the first by a homography found on
//      lighting-proof "feature" images (log luminance, high-passed, divided by its local contrast), coarse to fine, with
//      robust weights. Photos lit very differently don't match directly, so each photo is chained to the reference
//      through the photos it matches best (a widest-path tree), as the prototype's SIFT chaining did.
//   (the next steps follow in this file)

// ---------- small image helpers (Float32Array, row-major, W x H) ----------

const SRGB_LIN = (() => {
  const t = new Float32Array(256);
  for (let i = 0; i < 256; i++) { const a = i / 255; t[i] = a <= 0.04045 ? a / 12.92 : ((a + 0.055) / 1.055) ** 2.4; }
  return t;
})();

/** Linear-light channel(s) of an RGBA image: `weights` [r, g, b] (default luminance). */
export function linearChannel(rgba, W, H, weights = [0.2126, 0.7152, 0.0722]) {
  const N = W * H, out = new Float32Array(N), [wr, wg, wb] = weights;
  for (let i = 0, p = 0; i < N; i++, p += 4) out[i] = wr * SRGB_LIN[rgba[p]] + wg * SRGB_LIN[rgba[p + 1]] + wb * SRGB_LIN[rgba[p + 2]];
  return out;
}

/** One box blur pass of radius r (window shrinks at the borders), separable; returns a new array. */
function boxPass(src, W, H, r) {
  const tmp = new Float32Array(W * H), out = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const o = y * W; let s = 0, c = 0;
    for (let x = 0; x <= Math.min(W - 1, r); x++) { s += src[o + x]; c++; }
    for (let x = 0; x < W; x++) {
      tmp[o + x] = s / c;
      const a = x + r + 1, d = x - r;
      if (a < W) { s += src[o + a]; c++; }
      if (d >= 0) { s -= src[o + d]; c--; }
    }
  }
  for (let x = 0; x < W; x++) {
    let s = 0, c = 0;
    for (let y = 0; y <= Math.min(H - 1, r); y++) { s += tmp[y * W + x]; c++; }
    for (let y = 0; y < H; y++) {
      out[y * W + x] = s / c;
      const a = y + r + 1, d = y - r;
      if (a < H) { s += tmp[a * W + x]; c++; }
      if (d >= 0) { s -= tmp[d * W + x]; c--; }
    }
  }
  return out;
}

/** Gaussian-like blur of standard deviation `sigma` (three box passes). */
export function blur(src, W, H, sigma) {
  if (sigma < 0.5) return Float32Array.from(src);
  const r = Math.max(1, Math.round((Math.sqrt(4 * sigma * sigma + 1) - 1) / 2));
  return boxPass(boxPass(boxPass(src, W, H, r), W, H, r), W, H, r);
}

/** Half size (2 x 2 mean); odd edges dropped. */
export function half(src, W, H) {
  const w = W >> 1, h = H >> 1, out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = 2 * y * W + 2 * x;
    out[y * w + x] = (src[i] + src[i + 1] + src[i + W] + src[i + W + 1]) / 4;
  }
  return { img: out, W: w, H: h };
}

/** Bilinear sample of img at (x, y); NaN outside. */
function sample(img, W, H, x, y) {
  if (!(x >= 0 && y >= 0 && x <= W - 1 && y <= H - 1)) return NaN;
  const x0 = Math.min(W - 2, Math.floor(x)), y0 = Math.min(H - 2, Math.floor(y)), fx = x - x0, fy = y - y0, i = y0 * W + x0;
  return (img[i] * (1 - fx) + img[i + 1] * fx) * (1 - fy) + (img[i + W] * (1 - fx) + img[i + W + 1] * fx) * fy;
}

/**
 * The lighting-proof picture alignment works on: log luminance minus its blur (sigma 0.7 % of the width), divided by its
 * local contrast (sigma 1.5 %). Shading from a moving lamp is mostly low-frequency and its strength is divided out;
 * texture, tape, edges stay.
 */
export function featureImage(luma, W, H) {
  const N = W * H, l = new Float32Array(N);
  let mean = 0;
  for (let i = 0; i < N; i++) mean += luma[i];
  mean /= N;
  const eps = 0.02 * mean + 1e-6;
  for (let i = 0; i < N; i++) l[i] = Math.log(luma[i] + eps);
  const low = blur(l, W, H, Math.max(1.5, 0.007 * W));
  const h = new Float32Array(N), h2 = new Float32Array(N);
  for (let i = 0; i < N; i++) { h[i] = l[i] - low[i]; h2[i] = h[i] * h[i]; }
  const s = blur(h2, W, H, Math.max(3, 0.015 * W));
  for (let i = 0; i < N; i++) h[i] = Math.max(-3, Math.min(3, h[i] / (Math.sqrt(s[i]) + 0.02)));
  return h;
}

// ---------- homographies (3 x 3, row-major arrays of 9) ----------

export const I3 = () => [1, 0, 0, 0, 1, 0, 0, 0, 1];
export function mul3(a, b) {
  const o = new Array(9);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
  const s = o[8]; return o.map((v) => v / s);
}
export function inv3(m) {
  const [a, b, c, d, e, f, g, h, i] = m, A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  const o = [A, -(b * i - c * h), b * f - c * e, B, a * i - c * g, -(a * f - c * d), C, -(a * h - b * g), a * e - b * d].map((v) => v / det);
  const s = o[8]; return o.map((v) => v / s);
}
/** The same homography for an image `k` times bigger. */
export function scaleH(Hm, k) { return mul3(mul3([k, 0, 0, 0, k, 0, 0, 0, 1], Hm), [1 / k, 0, 0, 0, 1 / k, 0, 0, 0, 1]); }
export function applyH(Hm, x, y) { const w = Hm[6] * x + Hm[7] * y + Hm[8]; return [(Hm[0] * x + Hm[1] * y + Hm[2]) / w, (Hm[3] * x + Hm[4] * y + Hm[5]) / w]; }

/** `img` (Ws x Hs) seen in the reference frame (W x H): out(x) = img(Hm x), bilinear; NaN where it falls outside. */
export function warp(img, Ws, Hs, Hm, W = Ws, H = Hs) {
  const out = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const w = Hm[6] * x + Hm[7] * y + Hm[8];
    out[y * W + x] = sample(img, Ws, Hs, (Hm[0] * x + Hm[1] * y + Hm[2]) / w, (Hm[3] * x + Hm[4] * y + Hm[5]) / w);
  }
  return out;
}

/** Solves the symmetric positive system A x = b (n x n, row-major) by Cholesky; null when singular. */
function cholSolve(A, b, n) {
  const L = new Float64Array(n * n);
  for (let i = 0; i < n; i++) for (let j = 0; j <= i; j++) {
    let s = A[i * n + j];
    for (let k = 0; k < j; k++) s -= L[i * n + k] * L[j * n + k];
    if (i === j) { if (s <= 1e-12) return null; L[i * n + i] = Math.sqrt(s); } else L[i * n + j] = s / L[j * n + j];
  }
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) { let s = b[i]; for (let k = 0; k < i; k++) s -= L[i * n + k] * y[k]; y[i] = s / L[i * n + i]; }
  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) { let s = y[i]; for (let k = i + 1; k < n; k++) s -= L[k * n + i] * x[k]; x[i] = s / L[i * n + i]; }
  return x;
}

/** Normalised cross-correlation of a and b where both are finite (and weight > 0). */
function ncc(a, b, wt = null) {
  let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (Number.isNaN(x) || Number.isNaN(y) || (wt && !wt[i])) continue;
    sa += x; sb += y; saa += x * x; sbb += y * y; sab += x * y; n++;
  }
  if (n < 50) return -1;
  const cov = sab - sa * sb / n, va = saa - sa * sa / n, vb = sbb - sb * sb / n;
  return cov / Math.sqrt(Math.max(1e-12, va * vb));
}

/** Gauss-Newton on the 8 homography parameters, robust (Geman-McClure) weights: refines Hm so that F(Hm x) matches R(x). */
function refineH(R, F, W, H, Hm, iters, step = 2, wt = null) {
  const gx = new Float32Array(W * H), gy = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    gx[i] = (F[y * W + Math.min(W - 1, x + 1)] - F[y * W + Math.max(0, x - 1)]) / 2;
    gy[i] = (F[Math.min(H - 1, y + 1) * W + x] - F[Math.max(0, y - 1) * W + x]) / 2;
  }
  // parameters in centred, scaled coordinates so the 8 unknowns are of similar size
  const cx = W / 2, cy = H / 2, sc = Math.max(W, H) / 2;
  const T = [1 / sc, 0, -cx / sc, 0, 1 / sc, -cy / sc, 0, 0, 1], Ti = inv3(T);
  let G = mul3(mul3(T, Hm), Ti); // normalised homography
  const res = [];
  for (let it = 0; it < iters; it++) {
    const Hp = mul3(mul3(Ti, G), T);
    // residuals and their robust scale
    res.length = 0;
    for (let y = 0; y < H; y += step) for (let x = 0; x < W; x += step) {
      const w = Hp[6] * x + Hp[7] * y + Hp[8], u = (Hp[0] * x + Hp[1] * y + Hp[2]) / w, v = (Hp[3] * x + Hp[4] * y + Hp[5]) / w;
      if (wt && !wt[y * W + x]) continue;
      const f = sample(F, W, H, u, v);
      if (!Number.isNaN(f)) res.push(Math.abs(f - R[y * W + x]));
    }
    if (res.length < 100) break;
    res.sort((a, b) => a - b);
    const s = Math.max(0.05, 1.4826 * res[res.length >> 1]) * 1.5, s2 = s * s;
    const A = new Float64Array(64), b = new Float64Array(8), J = new Float64Array(8);
    for (let y = 0; y < H; y += step) for (let x = 0; x < W; x += step) {
      const w = Hp[6] * x + Hp[7] * y + Hp[8], u = (Hp[0] * x + Hp[1] * y + Hp[2]) / w, v = (Hp[3] * x + Hp[4] * y + Hp[5]) / w;
      if (wt && !wt[y * W + x]) continue;
      const f = sample(F, W, H, u, v);
      if (Number.isNaN(f)) continue;
      const r = f - R[y * W + x], rw = s2 / ((s2 + r * r) ** 2) * s2;
      const fx = sample(gx, W, H, u, v), fy = sample(gy, W, H, u, v);
      // derivative of the warped point w.r.t. the normalised parameters, by the chain rule through T
      const xn = (x - cx) / sc, yn = (y - cy) / sc;
      const wn = G[6] * xn + G[7] * yn + G[8], un = (G[0] * xn + G[1] * yn + G[2]) / wn, vn = (G[3] * xn + G[4] * yn + G[5]) / wn;
      const ax = fx * sc / wn, ay = fy * sc / wn; // d pixel / d normalised = sc
      J[0] = ax * xn; J[1] = ax * yn; J[2] = ax;
      J[3] = ay * xn; J[4] = ay * yn; J[5] = ay;
      J[6] = -(ax * un + ay * vn) * xn; J[7] = -(ax * un + ay * vn) * yn;
      for (let i = 0; i < 8; i++) { b[i] -= rw * J[i] * r; for (let j = 0; j <= i; j++) A[i * 8 + j] += rw * J[i] * J[j]; }
    }
    for (let i = 0; i < 8; i++) for (let j = 0; j < i; j++) A[j * 8 + i] = A[i * 8 + j];
    let tr = 0; for (let i = 0; i < 8; i++) tr += A[i * 9];
    for (let i = 0; i < 8; i++) A[i * 9] += 1e-6 * tr + 1e-9;
    const d = cholSolve(A, b, 8);
    if (!d) break;
    G = [G[0] + d[0], G[1] + d[1], G[2] + d[2], G[3] + d[3], G[4] + d[4], G[5] + d[5], G[6] + d[6], G[7] + d[7], 1];
    let mx = 0; for (let i = 0; i < 8; i++) mx = Math.max(mx, Math.abs(d[i]));
    if (mx < 1e-5) break;
  }
  return mul3(mul3(Ti, G), T);
}

/** The best whole-pixel shifts of F against R (|shift| <= maxShift), by NCC, best first, local peaks `apart` px apart. */
function bestShifts(R, F, W, H, maxShift, wt = null, count = 3, apart = 4) {
  const all = [];
  for (let dy = -maxShift; dy <= maxShift; dy++) for (let dx = -maxShift; dx <= maxShift; dx++) {
    let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0;
    for (let y = Math.max(0, -dy); y < Math.min(H, H - dy); y += 1) for (let x = Math.max(0, -dx); x < Math.min(W, W - dx); x += 1) {
      if (wt && !wt[y * W + x]) continue;
      const a = R[y * W + x], b = F[(y + dy) * W + x + dx];
      sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b; n++;
    }
    if (n < (wt ? 0.6 * wt.reduce((s, v) => s + v, 0) : W * H * 0.3)) continue;
    all.push([(sab - sa * sb / n) / Math.sqrt(Math.max(1e-12, (saa - sa * sa / n) * (sbb - sb * sb / n))), dx, dy]);
  }
  all.sort((a, b) => b[0] - a[0]);
  const out = [];
  for (const c of all) {
    if (out.every((o) => Math.max(Math.abs(o[1] - c[1]), Math.abs(o[2] - c[2])) >= apart)) out.push(c);
    if (out.length >= count) break;
  }
  return out;
}

/** Pyramids, finest first, down to about 100 px wide; `mask` pyramids keep a pixel where most of its 2 x 2 was kept. */
function pyramid(img, W, H, mask = false) {
  const lv = [{ img, W, H }];
  while (lv[lv.length - 1].W > 140) {
    const t = lv[lv.length - 1], h = half(t.img, t.W, t.H);
    if (mask) for (let i = 0; i < h.img.length; i++) h.img[i] = h.img[i] > 0.5 ? 1 : 0;
    lv.push(h);
  }
  return lv;
}

/**
 * Homography taking `a`'s pixels to `b`'s (x_b = H x_a), refined down to pyramid level `upTo` (0 = finest), and how well
 * they then match (NCC of the features). No start: a whole-pixel shift search first. `reg`: the mask pyramid (on a's
 * grid) of the pixels that count.
 */
function alignPair(pa, pb, upTo = 0, Hstart = null, reg = null) {
  const top = pa.length - 1;
  let Hm;
  const { img: At, W: Wt, H: Ht } = pa[top], wtTop = reg?.[top].img;
  if (Hstart) Hm = refineH(At, pb[top].img, Wt, Ht, scaleH(Hstart, 1 / 2 ** top), 40, 1, wtTop);
  else {
    // several starts on the smallest level (the best shifts, a little zoom either way: hand-held photos drift and zoom),
    // each refined there; the best match goes on
    let best = -2;
    for (const [, dx, dy] of bestShifts(At, pb[top].img, Wt, Ht, Math.round(Wt * 0.12), wtTop)) for (const z of [1, 0.94, 1.06]) {
      const c = [Wt / 2, Ht / 2], H0 = [z, 0, c[0] * (1 - z) + dx, 0, z, c[1] * (1 - z) + dy, 0, 0, 1];
      const Hr = refineH(At, pb[top].img, Wt, Ht, H0, 40, 1, wtTop), sc = ncc(At, warp(pb[top].img, Wt, Ht, Hr), wtTop);
      if (sc > best) { best = sc; Hm = Hr; }
    }
  }
  for (let l = top - 1; l >= upTo; l--) {
    Hm = scaleH(Hm, 2);
    const { img: A, W, H } = pa[l];
    Hm = refineH(A, pb[l].img, W, H, Hm, 15, l <= 1 ? 2 : 1, reg?.[l].img);
  }
  const { img: A, W, H } = pa[upTo];
  return { H: Hm, score: ncc(A, warp(pb[upTo].img, W, H, Hm), reg?.[upTo].img) };
}

/** NaN (outside a warped photo) -> the image's mean, so blurs and features stay finite. */
function fillNaN(img) {
  let s = 0, n = 0;
  for (const v of img) if (!Number.isNaN(v)) { s += v; n++; }
  const m = n ? s / n : 0;
  for (let i = 0; i < img.length; i++) if (Number.isNaN(img[i])) img[i] = m;
  return img;
}

/** The similarity taking points (a0, a1) to (b0, b1): the rough fit two marks give. */
export function similarityFrom2(a0, a1, b0, b1) {
  const ax = a1[0] - a0[0], ay = a1[1] - a0[1], bx = b1[0] - b0[0], by = b1[1] - b0[1], d = ax * ax + ay * ay;
  const c = (ax * bx + ay * by) / d, s = (ax * by - ay * bx) / d; // b = (c + i s) a + t
  return [c, -s, b0[0] - (c * a0[0] - s * a0[1]), s, c, b0[1] - (s * a0[0] + c * a0[1]), 0, 0, 1];
}

/**
 * Aligns every photo onto one frame. `lumas`: linear luminance images, all W x H. Returns `homs[j]` taking the frame's
 * pixels to photo j's pixels, each photo's match score along its chain, and the tree used.
 * `pre[j]` (optional): a rough fit taking the frame to photo j (from two marks per photo: similarityFrom2); the photos
 *   are first warped by it, then only small corrections are searched (this rejects most matches on moving shadows).
 * `region` (optional, W x H in the frame, 1 = counts): where to match, the piece, never the wall where shadows move.
 * `ref`: the photo the chains start from (default: the one that matches the others best).
 */
export function alignPhotos(lumas, W, H, { ref = null, pre = null, region = null, onProgress = null } = {}) {
  const n = lumas.length;
  const base = pre ? lumas.map((l, j) => fillNaN(warp(l, W, H, pre[j]))) : lumas;
  const pyr = base.map((l) => pyramid(featureImage(l, W, H), W, H));
  const reg = region ? pyramid(Float32Array.from(region), W, H, true) : null;
  const mid = Math.min(pyr[0].length - 1, 1); // pair search at half size, then the tree's edges at full size
  const start = pre ? I3() : null;
  const score = Array.from({ length: n }, () => new Float64Array(n).fill(-1)), pairH = {};
  let done = 0; const total = n * (n - 1) / 2 + (n - 1);
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) {
    const r = alignPair(pyr[a], pyr[b], mid, start, reg);
    score[a][b] = score[b][a] = r.score;
    pairH[`${a},${b}`] = scaleH(r.H, 2 ** mid); pairH[`${b},${a}`] = inv3(pairH[`${a},${b}`]);
    onProgress?.(++done / total);
  }
  // the reference: the photo that matches the others best (soft light), unless one is named
  if (ref == null) {
    let bestSum = -Infinity;
    for (let a = 0; a < n; a++) { let s = 0; for (let b = 0; b < n; b++) if (a !== b) s += score[a][b]; if (s > bestSum) { bestSum = s; ref = a; } }
  }
  // widest-path tree from the reference (Prim on the best match)
  const chain = new Array(n).fill(null), chainScore = new Float64Array(n), parent = new Array(n).fill(-1);
  chain[ref] = I3(); chainScore[ref] = 1;
  const inTree = new Set([ref]);
  while (inTree.size < n) {
    let best = null;
    for (const t of inTree) for (let j = 0; j < n; j++) if (!inTree.has(j) && (!best || score[t][j] > best[2])) best = [t, j, score[t][j]];
    const [t, j] = best;
    // refine t -> j at full size (the region is on t's grid: the frame, give or take the correction), then chain:
    // x_j = H_tj x_t = H_tj H_rt x_r
    const r = alignPair(pyr[t], pyr[j], 0, pairH[`${t},${j}`], reg);
    chain[j] = mul3(r.H, chain[t]); chainScore[j] = Math.min(chainScore[t], r.score); parent[j] = t;
    inTree.add(j);
    onProgress?.(++done / total);
  }
  // in the pre-warped frames the chain takes the frame (seen as ref) to photo j's warped frame; then pre[j] to photo j
  const homs = chain.map((c, j) => (pre ? mul3(pre[j], mul3(c, inv3(chain[ref]))) : c));
  return { homs, ref, score: Array.from(chainScore), parent, pairScore: score };
}
