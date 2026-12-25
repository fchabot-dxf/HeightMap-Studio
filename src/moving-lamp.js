// src/moving-lamp.js — Photos with a moving lamp: any number of hand-held photos of the same relief, lit by one lamp moved
// around between shots, turned into a height map. Pure JS (no DOM, no OpenCV) so Node tests run it directly; the app runs
// it in a worker.
//
// The steps (each a function below, exported for the tests):
//   1. alignPhotos: the phone drifts between shots, so every photo is warped onto the first by a homography found on
//      lighting-proof "feature" images (log luminance, high-passed, divided by its local contrast), coarse to fine, with
//      robust weights. Photos lit very differently don't match directly, so each photo is chained to the reference
//      through the photos it matches best (a widest-path tree), as the prototype's SIFT chaining did.
//   2. movingLampDepth: each photo's lamp (one direction times a smooth falloff, plus the room's light) and the surface
//      (albedo x normal per pixel) in turns, starting from a rough height map (the AI's); the 3 x 3 mix of lamps and
//      surface the photos can't tell apart is settled either by the heights having to fit together (Yuille & Snow) or
//      by the prior, whichever leaves the slopes fitting together better (curlScore: the prior wins on the synthetic
//      scene, fitting together on Fred's lotus); the slopes are integrated into heights (integrateSlopes).
//   Synthetic checks (tests/moving-lamp.test.js): from a prior blurred to a correlation of 0.88, heights at 0.996.
//   Fred's lotus (11 photos, local only): lamps found within 13 deg (median) of the prototype's shadow-mark directions.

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

/** The plain inverse of a 3 x 3 (no projective normalising, unlike inv3). */
function inv3n(m) {
  const [a, b, c, d, e, f, g, h, i] = m, A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g, det = a * A + b * B + c * C;
  return [A, -(b * i - c * h), b * f - c * e, B, a * i - c * g, -(a * f - c * d), C, -(a * h - b * g), a * e - b * d].map((v) => v / det);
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

// ---------- 2. lamps, slopes, heights ----------
//
// The model: photo j at pixel x reads I_j(x) = b(x) . L_j(x) + a_j, where b = albedo x surface normal (the surface,
// the same in every photo) and L_j(x) the lamp's light arriving there: its direction times its strength. A lamp held
// nearby changes both across the frame, smoothly, so L_j is a low-order polynomial in x, y (LAMP_BASIS terms per
// component): its direction and its falloff in one linear fit. a_j is the room's light.
// Lamps and surface are found in turns (Fred, 2026-12-24, "A"): the AI height map gives a first surface, the lamps are
// fitted to it, then every pixel's b is solved from all the photos (shadows and shine count less), and again.
// What this can't tell apart (a relief lit from low vs. a taller one lit from higher, a tilt) changes only the relief's
// depth scale and a tilt: the app sets the depth itself (Depth Z) and the plane is taken out at the end.

const LAMP_BASIS = 6; // 1, X, Y, X^2, XY, Y^2 with X, Y in -1..1

function basisAt(W, H, x, y, out) {
  const X = (2 * x) / Math.max(1, W - 1) - 1, Y = (2 * y) / Math.max(1, H - 1) - 1;
  out[0] = 1; out[1] = X; out[2] = Y; out[3] = X * X; out[4] = X * Y; out[5] = Y * Y;
  return out;
}

const median = (arr) => { const s = Float64Array.from(arr).sort(); return s.length ? s[s.length >> 1] : 0; };

/**
 * Unit normals from a rough height grid (the AI's), as an interleaved Float32Array (3 per pixel, z towards the camera).
 * The AI's heights have no unit, so its slopes are scaled to a typical relief's: the 80th percentile of the slope inside
 * `mask` becomes `typical` (not the median: around a piece most of a frame is flat wall, slope 0).
 */
export function priorNormals(prior, W, H, mask = null, typical = 0.35) {
  const N = W * H, p = new Float32Array(N), q = new Float32Array(N), mags = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, xa = Math.max(0, x - 1), xb = Math.min(W - 1, x + 1), ya = Math.max(0, y - 1), yb = Math.min(H - 1, y + 1);
    p[i] = (prior[y * W + xb] - prior[y * W + xa]) / Math.max(1, xb - xa);
    q[i] = (prior[yb * W + x] - prior[ya * W + x]) / Math.max(1, yb - ya);
    if ((!mask || mask[i]) && (x + y) % 3 === 0) mags.push(Math.hypot(p[i], q[i]));
  }
  const sorted = Float64Array.from(mags).sort(), top = sorted[Math.floor(0.8 * (sorted.length - 1))] || sorted[sorted.length - 1] || 0;
  const k = typical / Math.max(1e-9, top);
  const n = new Float32Array(3 * N);
  for (let i = 0; i < N; i++) {
    const a = -p[i] * k, b = -q[i] * k, s = 1 / Math.hypot(a, b, 1);
    n[3 * i] = a * s; n[3 * i + 1] = b * s; n[3 * i + 2] = s;
  }
  return n;
}

/** Robust weight of residual r (measured - predicted) at a pixel whose typical reading is s: dark (shadow) and bright
 * (shine) misfits count less; shadows the least. */
function robustW(r, s) {
  const u = r / s;
  return r < 0 ? 1 / (1 + u * u) ** 2 : 1 / (1 + (u / 2) ** 2);
}

/**
 * Each photo's lamp fitted to the surface b: one direction-and-strength l_j (3) times a smooth falloff f_j(x) (LAMP_BASIS
 * terms, 1 at the frame's centre), plus the room's light a_j; weighted least squares over the sample pixels `sel`, l and
 * f in turns. wts[j] (per sample, optional): the robust weights from the last pass. Stored as C_j = f_j (x) l_j, so
 * lampAt reads it as one field. (Not a free field per component: the surface and the lamps could then trade a mix that
 * changes across the frame, and the rounds drift along it; a scalar falloff can only trade with the albedo.)
 */
function fitLamps(lumas, b, W, H, sel, wts = null, prev = null, known = null) {
  const K = LAMP_BASIS, Bs = sel.map((i) => basisAt(W, H, i % W, (i / W) | 0, new Float64Array(K)));
  return lumas.map((I, j) => {
    let f = prev ? Float64Array.from(prev[j].f) : Float64Array.from({ length: K }, (_, k) => (k === 0 ? 1 : 0));
    let l = new Float64Array(3), a = 0;
    for (let turn = 0; turn < 4; turn++) {
      // l and a, given f
      {
        const A = new Float64Array(16), r = new Float64Array(4);
        for (let s = 0; s < sel.length; s++) {
          const i = sel[s], w = wts ? wts[j][s] : 1; if (w < 1e-4) continue;
          let fx = 0; for (let k = 0; k < K; k++) fx += f[k] * Bs[s][k];
          const v = [fx * b[3 * i], fx * b[3 * i + 1], fx * b[3 * i + 2], 1];
          for (let u = 0; u < 4; u++) { r[u] += w * v[u] * I[i]; for (let t = 0; t < 4; t++) A[u * 4 + t] += w * v[u] * v[t]; }
        }
        for (let u = 0; u < 4; u++) A[u * 5] += 1e-9 + 1e-6 * A[u * 5];
        if (known?.[j]) { // a known direction: only its strength (and the room's light)
          const d = known[j], dn = Math.hypot(...d), u = [d[0] / dn, d[1] / dn, d[2] / dn, 0];
          let a00 = 0, a01 = 0, a11 = 0, r0 = 0, r1 = 0;
          for (let p2 = 0; p2 < 3; p2++) for (let q2 = 0; q2 < 3; q2++) a00 += u[p2] * A[p2 * 4 + q2] * u[q2];
          for (let p2 = 0; p2 < 3; p2++) { a01 += u[p2] * A[p2 * 4 + 3]; r0 += u[p2] * r[p2]; }
          a11 = A[15]; r1 = r[3];
          const det = a00 * a11 - a01 * a01; if (!(Math.abs(det) > 1e-18)) break;
          const sc = (r0 * a11 - a01 * r1) / det; a = (a00 * r1 - a01 * r0) / det;
          l = Float64Array.from(u.slice(0, 3), (v2) => v2 * sc);
        } else {
          const x = cholSolve(A, r, 4); if (!x) break;
          l = x.subarray(0, 3); a = x[3];
        }
      }
      // f and a, given l
      {
        const U = K + 1, A = new Float64Array(U * U), r = new Float64Array(U), v = new Float64Array(U);
        for (let s = 0; s < sel.length; s++) {
          const i = sel[s], w = wts ? wts[j][s] : 1; if (w < 1e-4) continue;
          const sh = l[0] * b[3 * i] + l[1] * b[3 * i + 1] + l[2] * b[3 * i + 2];
          for (let k = 0; k < K; k++) v[k] = Bs[s][k] * sh; v[K] = 1;
          for (let u = 0; u < U; u++) { r[u] += w * v[u] * I[i]; for (let t = 0; t <= u; t++) A[u * U + t] += w * v[u] * v[t]; }
        }
        for (let u = 0; u < U; u++) { for (let t = 0; t < u; t++) A[t * U + u] = A[u * U + t]; A[u * U + u] += 1e-9 + 1e-6 * A[u * U + u]; }
        const x = cholSolve(A, r, U); if (!x) break;
        const f0 = Math.abs(x[0]) > 1e-9 ? x[0] : 1; // 1 at the centre: the strength lives in l
        f = Float64Array.from(x.subarray(0, K), (v2) => v2 / f0); l = Float64Array.from(l, (v2) => v2 * f0); a = x[K];
      }
    }
    const C = new Float64Array(3 * K);
    for (let k = 0; k < K; k++) for (let c = 0; c < 3; c++) C[3 * k + c] = f[k] * l[c];
    return { C, a, f, l: Array.from(l) };
  });
}

/** Lamp j's light vector at pixel (x, y) into out[0..2]. */
function lampAt(lamp, W, H, x, y, B, out) {
  basisAt(W, H, x, y, B);
  out[0] = out[1] = out[2] = 0;
  for (let k = 0; k < LAMP_BASIS; k++) for (let c = 0; c < 3; c++) out[c] += B[k] * lamp.C[3 * k + c];
  return out;
}

/**
 * Every pixel's b from all the photos (3 x 3 weighted least squares, pulled a little towards `prev` so pixels lit from
 * too few sides stay put). Returns { b, ok } (ok: how many photos explain the pixel well).
 */
function solveSurface(lumas, lamps, W, H, prev, pull, tight = 0.15) {
  const N = W * H, n = lumas.length, b = new Float32Array(3 * N), ok = new Uint8Array(N);
  const Ls = new Float64Array(3 * n), y = new Float64Array(n), w = new Float64Array(n), B = new Float64Array(LAMP_BASIS), t = new Float64Array(3);
  for (let yy = 0; yy < H; yy++) for (let x = 0; x < W; x++) {
    const i = yy * W + x;
    for (let j = 0; j < n; j++) { lampAt(lamps[j], W, H, x, yy, B, t); Ls[3 * j] = t[0]; Ls[3 * j + 1] = t[1]; Ls[3 * j + 2] = t[2]; y[j] = lumas[j][i] - lamps[j].a; }
    let s = median(y.map((v) => Math.abs(v))) * tight + 1e-4;
    let g0 = prev[3 * i], g1 = prev[3 * i + 1], g2 = prev[3 * i + 2];
    for (let it = 0; it < 3; it++) {
      let a00 = pull, a01 = 0, a02 = 0, a11 = pull, a12 = 0, a22 = pull;
      let r0 = pull * prev[3 * i], r1 = pull * prev[3 * i + 1], r2 = pull * prev[3 * i + 2], good = 0;
      for (let j = 0; j < n; j++) {
        const l0 = Ls[3 * j], l1 = Ls[3 * j + 1], l2 = Ls[3 * j + 2], pred = l0 * g0 + l1 * g1 + l2 * g2;
        // facing away from the lamp (attached shadow): the reading says nothing about the slope
        let wj = pred <= 0 ? 1e-3 : robustW(y[j] - pred, s);
        if (wj > 0.5) good++;
        w[j] = wj;
        a00 += wj * l0 * l0; a01 += wj * l0 * l1; a02 += wj * l0 * l2; a11 += wj * l1 * l1; a12 += wj * l1 * l2; a22 += wj * l2 * l2;
        r0 += wj * l0 * y[j]; r1 += wj * l1 * y[j]; r2 += wj * l2 * y[j];
      }
      const c00 = a11 * a22 - a12 * a12, c01 = a02 * a12 - a01 * a22, c02 = a01 * a12 - a02 * a11;
      const det = a00 * c00 + a01 * c01 + a02 * c02;
      if (!(Math.abs(det) > 1e-18)) break;
      const c11 = a00 * a22 - a02 * a02, c12 = a01 * a02 - a00 * a12, c22 = a00 * a11 - a01 * a01;
      g0 = (c00 * r0 + c01 * r1 + c02 * r2) / det; g1 = (c01 * r0 + c11 * r1 + c12 * r2) / det; g2 = (c02 * r0 + c12 * r1 + c22 * r2) / det;
      ok[i] = good;
    }
    b[3 * i] = g0; b[3 * i + 1] = g1; b[3 * i + 2] = g2;
  }
  return { b, ok };
}

/**
 * Heights from slopes p = dz/dx, q = dz/dy (per pixel), weighted: min sum wt (grad z - (p, q))^2 over the pixels in
 * `mask` (all when null), by conjugate gradients, coarse to fine. Edges between a masked-out pixel and the rest don't
 * count. Returns z (0 outside the mask, the median inside 0).
 */
export function integrateSlopes(p, q, wt, W, H, mask = null, iters = 300) {
  const levels = [];
  let cur = { p, q, wt, m: mask ? Float32Array.from(mask, (v) => (v ? 1 : 0)) : new Float32Array(W * H).fill(1), W, H };
  levels.push(cur);
  while (Math.min(cur.W, cur.H) >= 48 && levels.length < 5) {
    const w = cur.W >> 1, h = cur.H >> 1, nx = { p: new Float32Array(w * h), q: new Float32Array(w * h), wt: new Float32Array(w * h), m: new Float32Array(w * h), W: w, H: h };
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const o = y * w + x;
      let mp = 0, sp = 0, sq = 0, sw = 0;
      for (const d of [0, 1, cur.W, cur.W + 1]) {
        const i = 2 * y * cur.W + 2 * x + d, m = cur.m[i];
        mp += m; sp += m * cur.p[i]; sq += m * cur.q[i]; sw += m * cur.wt[i];
      }
      nx.m[o] = mp / 4;
      if (mp > 0) { nx.p[o] = sp / mp; nx.q[o] = sq / mp; nx.wt[o] = sw / mp; }
    }
    levels.push(nx); cur = nx;
  }
  let z = null;
  for (let L = levels.length - 1; L >= 0; L--) {
    const lv = levels[L], { W: w, H: h } = lv, M = Uint8Array.from(lv.m, (v) => (v > 0.5 ? 1 : 0));
    if (!z) z = new Float32Array(w * h);
    else { // up from the level below: heights double (a coarse pixel is two of these)
      const up = new Float32Array(w * h), cw = levels[L + 1].W, ch = levels[L + 1].H;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) up[y * w + x] = 2 * sample(z, cw, ch, Math.min(cw - 1, Math.max(0, (x - 0.5) / 2)), Math.min(ch - 1, Math.max(0, (y - 0.5) / 2)));
      z = up;
    }
    z = cgPoisson(lv.p, lv.q, lv.wt, M, w, h, z, L === 0 ? iters : 2 * iters);
  }
  if (mask) for (let i = 0; i < z.length; i++) if (!mask[i]) z[i] = 0;
  const inside = []; for (let i = 0; i < z.length; i += 3) if (!mask || mask[i]) inside.push(z[i]);
  const m0 = median(inside);
  for (let i = 0; i < z.length; i++) if (!mask || mask[i]) z[i] -= m0;
  return z;
}

function cgPoisson(P, Q, Wt, M, W, H, z0, iters) {
  const N = W * H, ex = new Float32Array(N), ey = new Float32Array(N), gx = new Float32Array(N), gy = new Float32Array(N);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (x + 1 < W && M[i] && M[i + 1]) { ex[i] = (Wt[i] + Wt[i + 1]) / 2 + 1e-6; gx[i] = (P[i] + P[i + 1]) / 2; }
    if (y + 1 < H && M[i] && M[i + W]) { ey[i] = (Wt[i] + Wt[i + W]) / 2 + 1e-6; gy[i] = (Q[i] + Q[i + W]) / 2; }
  }
  const dg = new Float32Array(N);
  for (let i = 0; i < N; i++) { dg[i] += ex[i] + ey[i]; if (i % W < W - 1) dg[i + 1] += ex[i]; if (i + W < N) dg[i + W] += ey[i]; }
  for (let i = 0; i < N; i++) if (!(dg[i] > 0)) dg[i] = 1;
  const A = (v, out) => { // out = L v (weighted graph Laplacian, positive)
    out.fill(0);
    for (let i = 0; i < N; i++) {
      if (ex[i]) { const d = ex[i] * (v[i] - v[i + 1]); out[i] += d; out[i + 1] -= d; }
      if (ey[i]) { const d = ey[i] * (v[i] - v[i + W]); out[i] += d; out[i + W] -= d; }
    }
    return out;
  };
  const rhs = new Float32Array(N); // the divergence of the weighted slopes (sign matching A)
  for (let i = 0; i < N; i++) {
    if (ex[i]) { const d = ex[i] * gx[i]; rhs[i] -= d; rhs[i + 1] += d; }
    if (ey[i]) { const d = ey[i] * gy[i]; rhs[i] -= d; rhs[i + W] += d; }
  }
  const z = Float32Array.from(z0), r = new Float32Array(N), Ap = new Float32Array(N);
  A(z, Ap);
  for (let i = 0; i < N; i++) r[i] = rhs[i] - Ap[i];
  const yv = new Float32Array(N), p = new Float32Array(N);
  let rho = 0;
  for (let i = 0; i < N; i++) { yv[i] = r[i] / dg[i]; p[i] = yv[i]; rho += r[i] * yv[i]; }
  const rho0 = rho;
  for (let it = 0; it < iters && rho > 1e-12 * rho0; it++) {
    A(p, Ap);
    let pAp = 0; for (let i = 0; i < N; i++) pAp += p[i] * Ap[i];
    const al = rho / (pAp + 1e-30);
    let rn = 0;
    for (let i = 0; i < N; i++) { z[i] += al * p[i]; r[i] -= al * Ap[i]; yv[i] = r[i] / dg[i]; rn += r[i] * yv[i]; }
    const be = rn / rho; rho = rn;
    for (let i = 0; i < N; i++) p[i] = yv[i] + be * p[i];
  }
  return z;
}

/**
 * The 3 x 3 the rounds can't see: b -> A b with lamps -> A^-T L fits every photo the same, and the rounds keep whatever
 * mix the first lamp fit had (with a rough prior, lamps tipped towards the camera). The prior settles it: blurring
 * commutes with A, so A is the linear map taking the blurred b closest to the (smooth) prior's normals times the
 * blurred b's strength. Returns A (row-major 9).
 */
function gaugeFromPrior(b, n0, W, H, mask, sigma) {
  const N = W * H, bb = [0, 1, 2].map((c) => blur(Float32Array.from({ length: N }, (_, i) => b[3 * i + c]), W, H, sigma));
  const nb = [0, 1, 2].map((c) => blur(Float32Array.from({ length: N }, (_, i) => n0[3 * i + c]), W, H, sigma));
  const M = new Float64Array(9), R = [new Float64Array(3), new Float64Array(3), new Float64Array(3)];
  for (let i = 0; i < N; i += 2) {
    if (mask && !mask[i]) continue;
    const v = [bb[0][i], bb[1][i], bb[2][i]], s = Math.hypot(...v), t = Math.hypot(nb[0][i], nb[1][i], nb[2][i]) || 1;
    for (let u = 0; u < 3; u++) { for (let w = 0; w < 3; w++) M[u * 3 + w] += v[u] * v[w]; for (let r = 0; r < 3; r++) R[r][u] += v[u] * s * nb[r][i] / t; }
  }
  const rows = R.map((r) => cholSolve(M, r, 3));
  return rows.every(Boolean) ? rows.flatMap((r) => Array.from(r)) : [1, 0, 0, 0, 1, 0, 0, 0, 1];
}

/** The eigenvector of the smallest eigenvalue of a symmetric n x n (Jacobi rotations). */
function smallestEigvec(S, n) {
  const A = Float64Array.from(S), V = new Float64Array(n * n);
  for (let i = 0; i < n; i++) V[i * n + i] = 1;
  for (let sweep = 0; sweep < 60; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += A[p * n + q] ** 2;
    if (off < 1e-24) break;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) {
      const apq = A[p * n + q]; if (Math.abs(apq) < 1e-30) continue;
      const th = (A[q * n + q] - A[p * n + p]) / (2 * apq), t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), sn = t * c;
      for (let k = 0; k < n; k++) { const akp = A[k * n + p], akq = A[k * n + q]; A[k * n + p] = c * akp - sn * akq; A[k * n + q] = sn * akp + c * akq; }
      for (let k = 0; k < n; k++) { const apk = A[p * n + k], aqk = A[q * n + k]; A[p * n + k] = c * apk - sn * aqk; A[q * n + k] = sn * apk + c * aqk; }
      for (let k = 0; k < n; k++) { const vkp = V[k * n + p], vkq = V[k * n + q]; V[k * n + p] = c * vkp - sn * vkq; V[k * n + q] = sn * vkp + c * vkq; }
    }
  }
  let m = 0; for (let i = 1; i < n; i++) if (A[i * n + i] < A[m * n + m]) m = i;
  return Array.from({ length: n }, (_, k) => V[k * n + m]);
}
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/**
 * The 3 x 3 mix settled by the heights having to fit together (Yuille & Snow): with b = Q b^ (rows q1, q2, q3) the
 * slopes -b1/b3, -b2/b3 must be a height's gradient, which is linear in e1 = q3 x q1, e2 = q3 x q2:
 * (b^ x d/dy b^) . e1 - (b^ x d/dx b^) . e2 = 0 at every pixel. What stays open is harmless (depth scale, a tilt) except
 * one sign: in or out; `sign` picks it. Returns Q (row-major 9), or null.
 */
function gaugeFromIntegrability(b, W, H, mask, wt, sign = 1) {
  const N = W * H, bs = [0, 1, 2].map((c) => blur(Float32Array.from({ length: N }, (_, i) => b[3 * i + c]), W, H, 1));
  const S = new Float64Array(36), r = new Float64Array(6), rows = [];
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x;
    if (mask && !(mask[i] && mask[i - 1] && mask[i + 1] && mask[i - W] && mask[i + W])) continue;
    const v = [bs[0][i], bs[1][i], bs[2][i]], dx = [0, 1, 2].map((c) => (bs[c][i + 1] - bs[c][i - 1]) / 2), dy = [0, 1, 2].map((c) => (bs[c][i + W] - bs[c][i - W]) / 2);
    const n2 = v[0] ** 2 + v[1] ** 2 + v[2] ** 2;
    if (!(n2 > 1e-12)) continue;
    // how fast b turns here (scale-free): edges and cliffs, where slopes can't be trusted, count less
    const g = (dx[0] ** 2 + dx[1] ** 2 + dx[2] ** 2 + dy[0] ** 2 + dy[1] ** 2 + dy[2] ** 2) / n2;
    rows.push([i, v, dx, dy, n2, g]);
  }
  const g0 = median(rows.filter((_, k) => k % 5 === 0).map((q) => q[5])) + 1e-12;
  for (const [i, v, dx, dy, n2, g] of rows) {
    const cy = cross(v, dy), cx = cross(v, dx);
    const w = (wt ? wt[i] : 1) / (n2 * n2) / (1 + (g / (4 * g0)) ** 2); // each pixel's b counts the same whatever its albedo
    r[0] = cy[0]; r[1] = cy[1]; r[2] = cy[2]; r[3] = -cx[0]; r[4] = -cx[1]; r[5] = -cx[2];
    for (let u = 0; u < 6; u++) for (let t = 0; t < 6; t++) S[u * 6 + t] += w * r[u] * r[t];
  }
  const e = smallestEigvec(S, 6), e1 = e.slice(0, 3).map((v) => v * sign), e2 = e.slice(3).map((v) => v * sign);
  let u = cross(e1, e2); const un = Math.hypot(...u); if (!(un > 1e-12)) return null;
  u = u.map((v) => v / un);
  // q3 = u (its sign: b3 > 0 on most pixels); q1 = e1 x u, q2 = e2 x u (u x (e x u) = e for e _|_ u: q3 x q1 = e1)
  let pos = 0, cnt = 0;
  for (let i = 0; i < N; i += 3) { if (mask && !mask[i]) continue; cnt++; if (u[0] * b[3 * i] + u[1] * b[3 * i + 1] + u[2] * b[3 * i + 2] > 0) pos++; }
  if (pos < cnt / 2) u = u.map((v) => -v);
  const Q = [...cross(e1, u), ...cross(e2, u), ...u];
  // a degenerate answer (e1 and e2 nearly parallel: every slope squashed onto one direction, which fits together
  // trivially) is no answer
  const q1 = Q.slice(0, 3), q2 = Q.slice(3, 6), det = cross(q1, q2)[0] * u[0] + cross(q1, q2)[1] * u[1] + cross(q1, q2)[2] * u[2];
  if (!(Math.abs(det) > 0.15 * Math.hypot(...q1) * Math.hypot(...q2))) return null;
  return Q;
}

/**
 * How badly the slopes of A b fail to fit together: sum (dp/dy - dq/dx)^2 over sum |grad p|^2 + |grad q|^2 (blind to a
 * depth scale and a tilt, so it compares gauges fairly), slopes clamped to maxSlope.
 */
function curlScore(b, A, W, H, mask, maxSlope) {
  const N = W * H, p = new Float32Array(N), q = new Float32Array(N), ok = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    if (mask && !mask[i]) continue;
    const x = b[3 * i], y = b[3 * i + 1], z = b[3 * i + 2], bz = A[6] * x + A[7] * y + A[8] * z;
    if (!(bz > 1e-6)) continue;
    let pi = -(A[0] * x + A[1] * y + A[2] * z) / bz, qi = -(A[3] * x + A[4] * y + A[5] * z) / bz; const sl = Math.hypot(pi, qi);
    if (sl > maxSlope) { pi *= maxSlope / sl; qi *= maxSlope / sl; }
    p[i] = pi; q[i] = qi; ok[i] = 1;
  }
  let c = 0, g = 0;
  for (let y = 0; y < H - 1; y++) for (let x = 0; x < W - 1; x++) {
    const i = y * W + x; if (!(ok[i] && ok[i + 1] && ok[i + W])) continue;
    const py = p[i + W] - p[i], qx = q[i + 1] - q[i], px = p[i + 1] - p[i], qy = q[i + W] - q[i];
    c += (py - qx) ** 2; g += px * px + py * py + qx * qx + qy * qy;
  }
  return g > 0 ? c / g : Infinity;
}

/** Takes the best-fitting plane (weights wt, inside mask) out of z, in place. */
function removePlane(z, W, H, mask = null, wt = null) {
  const A = new Float64Array(9), r = new Float64Array(3);
  for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2) {
    const i = y * W + x; if (mask && !mask[i]) continue;
    const w = wt ? wt[i] : 1, f = [1, x / W, y / H];
    for (let u = 0; u < 3; u++) { r[u] += w * f[u] * z[i]; for (let v = 0; v < 3; v++) A[u * 3 + v] += w * f[u] * f[v]; }
  }
  const c = cholSolve(A, r, 3); if (!c) return z;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = y * W + x; if (!mask || mask[i]) z[i] -= c[0] + c[1] * x / W + c[2] * y / H; }
  return z;
}

/**
 * Photos with a moving lamp -> heights. `lumas`: the photos aligned onto one frame (alignPhotos + warp), linear light
 * (linearChannel), W x H. `prior`: a rough height grid of the same frame (the AI's), to start from. `mask` (optional,
 * 1 = the piece): where to solve. `lampDirs` (optional): each photo's lamp direction, when known (a person's arrow);
 * then only strengths and falloffs are fitted. Returns { z (plane out, median 0, arbitrary unit), albedo, ok (how many photos explain
 * each pixel), lamps ({ C, a } per photo), lampDir (each lamp's direction at the frame's centre, unit) }.
 */
export function movingLampDepth(lumas, W, H, { prior, mask = null, rounds = 5, maxSlope = 5, lampDirs = null, onProgress = null } = {}) {
  const N = W * H, n = lumas.length;
  if (n < 3) throw new Error('Photos with a moving lamp need at least 3 photos');
  if (!prior || prior.length !== N) throw new Error('movingLampDepth needs a prior height grid of the same size');
  const n0 = priorNormals(prior, W, H, mask);
  // sample pixels for the lamp fits: a grid of ~40 000 inside the mask
  const step = Math.max(1, Math.round(Math.sqrt(N / 40000)));
  const sel = [];
  for (let y = 0; y < H; y += step) for (let x = 0; x < W; x += step) { const i = y * W + x; if (!mask || mask[i]) sel.push(i); }
  // first pass: unit albedo; then each pixel's albedo against those lamps (the shape kept), then the lamps again
  let b = n0, lamps = fitLamps(lumas, b, W, H, sel, null, null, lampDirs);
  {
    const B = new Float64Array(LAMP_BASIS), t = new Float64Array(3), alb = new Float32Array(N);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x; let su = 0, sd = 0;
      for (let j = 0; j < n; j++) {
        lampAt(lamps[j], W, H, x, y, B, t);
        const s = t[0] * n0[3 * i] + t[1] * n0[3 * i + 1] + t[2] * n0[3 * i + 2];
        if (s > 0) { su += s * (lumas[j][i] - lamps[j].a); sd += s * s; }
      }
      alb[i] = sd > 0 ? Math.max(0.02, su / sd) : 1;
    }
    b = new Float32Array(3 * N);
    for (let i = 0; i < N; i++) for (let c = 0; c < 3; c++) b[3 * i + c] = alb[i] * n0[3 * i + c];
  }
  let ok = null;
  for (let round = 0; round < rounds; round++) {
    // misfits are forgiven a lot at first (a rough start would throw out every photo that disagrees with it), less later
    const tight = Math.max(0.15, 1.2 * 0.6 ** round);
    // robust weights of the sample pixels against the current surface and lamps
    const B = new Float64Array(LAMP_BASIS), t = new Float64Array(3);
    const wts = lamps.map(() => new Float32Array(sel.length));
    for (let s = 0; s < sel.length; s++) {
      const i = sel[s], x = i % W, y = (i / W) | 0;
      const preds = lamps.map((L, j) => { lampAt(L, W, H, x, y, B, t); return t[0] * b[3 * i] + t[1] * b[3 * i + 1] + t[2] * b[3 * i + 2] + L.a; });
      const sc = median(preds.map((v) => Math.abs(v))) * tight + 1e-4;
      for (let j = 0; j < n; j++) wts[j][s] = preds[j] - lamps[j].a <= 0 ? 1e-3 : robustW(lumas[j][i] - preds[j], sc);
    }
    lamps = fitLamps(lumas, b, W, H, sel, wts, lamps, lampDirs);
    const pull = round === 0 ? 0.3 : 0.05; // the first pass stays close to the AI's shape
    const res = solveSurface(lumas, lamps, W, H, b, pull * median(lumas.map((I) => median(sel.map((i) => I[i])))) ** 2, tight);
    b = res.b; ok = res.ok;
    onProgress?.((round + 1) / (rounds + 1));
  }
  // the mix the rounds can't see: by the heights fitting together (Yuille & Snow), in or out by the prior; the lamps
  // follow (A^-T), so they still explain the photos (known lamp directions settle it themselves)
  if (!lampDirs) {
    let A = null, best = -Infinity;
    for (const sg of [1, -1]) {
      const Q = gaugeFromIntegrability(b, W, H, mask, null, sg); if (!Q) continue;
      let agree = 0; // the slopes' agreement with the prior's
      for (let i = 0; i < N; i += 2) {
        if (mask && !mask[i]) continue;
        const x = b[3 * i], y = b[3 * i + 1], zz = b[3 * i + 2], bz = Q[6] * x + Q[7] * y + Q[8] * zz;
        if (!(bz > 1e-6)) continue;
        const px = -(Q[0] * x + Q[1] * y + Q[2] * zz) / bz, py = -(Q[3] * x + Q[4] * y + Q[5] * zz) / bz;
        agree += (px * -n0[3 * i] + py * -n0[3 * i + 1]) / n0[3 * i + 2];
      }
      if (agree > best) { best = agree; A = Q; }
    }
    // the prior's own gauge too; whichever makes the slopes fit together better
    const Ap = gaugeFromPrior(b, n0, W, H, mask, Math.max(2, 0.02 * Math.max(W, H)));
    const cI = A ? curlScore(b, A, W, H, mask, maxSlope) : Infinity, cP = curlScore(b, Ap, W, H, mask, maxSlope);
    if (!(cI < cP)) A = Ap;
    for (let i = 0; i < N; i++) {
      const x = b[3 * i], y = b[3 * i + 1], zz = b[3 * i + 2];
      b[3 * i] = A[0] * x + A[1] * y + A[2] * zz; b[3 * i + 1] = A[3] * x + A[4] * y + A[5] * zz; b[3 * i + 2] = A[6] * x + A[7] * y + A[8] * zz;
    }
    const Ai = inv3n(A); // L' = A^-T L
    for (const L of lamps) {
      const [x, y, zz] = L.l;
      L.l = [Ai[0] * x + Ai[3] * y + Ai[6] * zz, Ai[1] * x + Ai[4] * y + Ai[7] * zz, Ai[2] * x + Ai[5] * y + Ai[8] * zz];
      for (let k = 0; k < LAMP_BASIS; k++) for (let c = 0; c < 3; c++) L.C[3 * k + c] = L.f[k] * L.l[c];
    }
  }
  // keep z towards the camera (b_z > 0 on most pixels)
  let pos = 0; for (let i = 0; i < N; i++) if (b[3 * i + 2] > 0) pos++;
  const flip = pos < N / 2 ? -1 : 1;
  const p = new Float32Array(N), q = new Float32Array(N), wt = new Float32Array(N), albedo = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const bx = b[3 * i] * flip, by = b[3 * i + 1] * flip, bz = Math.max(1e-6, b[3 * i + 2] * flip);
    albedo[i] = Math.hypot(bx, by, bz);
    let pi = -bx / bz, qi = -by / bz; const sl = Math.hypot(pi, qi);
    if (sl > maxSlope) { pi *= maxSlope / sl; qi *= maxSlope / sl; }
    p[i] = pi; q[i] = qi;
    wt[i] = (ok[i] >= 3 ? 1 : 0.2) / (1 + (sl / maxSlope) ** 2);
  }
  const z = removePlane(integrateSlopes(p, q, wt, W, H, mask), W, H, mask, wt);
  onProgress?.(1);
  const B = new Float64Array(LAMP_BASIS), t = new Float64Array(3);
  const lampDir = lamps.map((L) => { lampAt(L, W, H, (W - 1) / 2, (H - 1) / 2, B, t); const s = Math.hypot(t[0], t[1], t[2]) || 1; return [t[0] / s, t[1] / s, t[2] / s]; });
  return { z, albedo, ok, lamps, lampDir };
}
