// src/heightmap.js — Pure heightmap processing (cutoff, smooth, invert, alpha mask), px/mm sizing, watertight mesh & binary STL writer.
import { simplifyHeightTriangles } from './mesh-simplify.js';
import { brushWeightAt, segmentDistance, DEFAULT_PROFILE, curveFromPoints } from './brush-profiles.js';

const MIN_GRID_SIDE = 96;
const MAX_GRID_SIDE = 320;
export const DEFAULT_PX_PER_MM = 3;

/** The relief's real size in mm: `wMm` = Width, `hMm` from the picture's aspect, `zMm` = Depth Z (relief height 1). */
export function reliefSizeMm(srcW, srcH, { widthMm = 120, depthMm = 12 } = {}) {
  const wMm = Math.max(1, Number(widthMm) || 120);
  return { wMm, hMm: wMm * (srcH / srcW), zMm: Math.max(0.5, Number(depthMm) || 12) };
}

/** Compute target longest grid side in pixels from physical `widthMm` and desired `pxPerMm` (clamped to [96, maxCap]). */
export function gridSideForWidth(widthMm, srcW, srcH, pxPerMm = DEFAULT_PX_PER_MM, maxCap = MAX_GRID_SIDE) {
  const wMm = Math.max(1, Number(widthMm) || 120);
  const hMm = wMm * (srcH / srcW);
  const target = Math.round(Math.max(wMm, hMm) * Math.max(0.5, Number(pxPerMm) || DEFAULT_PX_PER_MM));
  return Math.max(MIN_GRID_SIDE, Math.min(Math.max(MIN_GRID_SIDE, maxCap), target));
}

/**
 * Process raw normalized depth grid [0..1] with optional `mask` (Uint8Array: 0 = transparent), invert, cutoff [0..0.95] (rescales),
 * smoothing (`smooth` passes, `edgeKeep` 0..1 toward a guided filter led by `guide`: see smoothDepthGrid),
 * `detail` (0..1: adds `detailLayer`, photoDetailLayer at srcW x srcH, times `detail` to the 0..1 heights after realism, kept
 * within 0..1, which the layer's small size makes rare: the AI's large shape is not rescaled),
 * `realism` (0..1, AI nearness only: depthRealismFn), the height curve (`midtones`, `contrast`: heightCurveFn), sink [0..0.95] (cuts from bottom without rescaling),
 * or in their place `curve` (Tune's Curves, Fred 2026-12-24: [[in, out], ...] nodes, see tuneCurveFn; cutoff, contrast, midtones and
 * sink are then not used), and separable
 * box blur `smooth` (0..4).
 * `rotX` / `rotY` (degrees) then turn the relief as a solid at its real size (`widthMm`, `depthMm`; see rotateHeightField) and
 * put its lowest point back on the floor; heights can then go above 1 (`top` is the highest). Grid points the turned relief
 * does not reach are 0 and masked out; `overhang` says the turned surface hung over itself somewhere (the top-most height kept).
 */
export function processDepthGrid(raw, srcW, srcH, { cutoff = 0, contrast = 1, midtones = 0, realism = 0, sink = 0, smooth = 0, edgeKeep = 0, guide = null, detail = 0, detailLayer = null, invert = false, curve: curvePts = null, mask = null, maxSide = MAX_GRID_SIDE, rotX = 0, rotY = 0, widthMm = 120, depthMm = 12, absolute = false } = {}) {
  const scale = Math.min(1, maxSide / Math.max(srcW, srcH));
  const W = Math.max(2, Math.round(srcW * scale));
  const H = Math.max(2, Math.round(srcH * scale));
  let grid = new Float32Array(W * H);
  let outMask = mask ? new Uint8Array(W * H) : null;
  const passes = Math.max(0, Math.min(4, Math.round(Number(smooth) || 0)));
  const keep = passes > 0 ? Math.max(0, Math.min(1, Number(edgeKeep) || 0)) : 0;
  if (keep && guide && guide.length !== srcW * srcH) throw new Error(`guide is ${guide.length} pixels, the depth ${srcW}x${srcH}`);
  const guideGrid = keep && guide ? new Float32Array(W * H) : null; // the guide sampled like the depth, 0..1
  const amount = Math.max(0, Math.min(1, Number(detail) || 0));
  if (amount && detailLayer?.length !== srcW * srcH) throw new Error(`detail layer is ${detailLayer?.length} pixels, the depth ${srcW}x${srcH}`);
  const detailGrid = amount ? new Float32Array(W * H) : null; // the detail layer sampled like the depth
  for (let y = 0; y < H; y++) {
    const sy = (y * (srcH - 1)) / (H - 1); // multiply first: a grid point on a source pixel samples it exactly
    const y0 = Math.floor(sy), y1 = Math.min(srcH - 1, y0 + 1), ty = sy - y0;
    for (let x = 0; x < W; x++) {
      const sx = (x * (srcW - 1)) / (W - 1);
      const x0 = Math.floor(sx), x1 = Math.min(srcW - 1, x0 + 1), tx = sx - x0;
      const idx = y * W + x;
      if (outMask) {
        const m = mask[Math.round(sy) * srcW + Math.round(sx)];
        outMask[idx] = m;
        if (!m) { grid[idx] = 0; continue; }
      }
      if (guideGrid) {
        const g00 = guide[y0 * srcW + x0], g10 = guide[y0 * srcW + x1], g01 = guide[y1 * srcW + x0], g11 = guide[y1 * srcW + x1];
        guideGrid[idx] = ((g00 * (1 - tx) + g10 * tx) * (1 - ty) + (g01 * (1 - tx) + g11 * tx) * ty) / 255;
      }
      if (detailGrid) {
        const d00 = detailLayer[y0 * srcW + x0], d10 = detailLayer[y0 * srcW + x1], d01 = detailLayer[y1 * srcW + x0], d11 = detailLayer[y1 * srcW + x1];
        detailGrid[idx] = (d00 * (1 - tx) + d10 * tx) * (1 - ty) + (d01 * (1 - tx) + d11 * tx) * ty;
      }
      const v00 = raw[y0 * srcW + x0], v10 = raw[y0 * srcW + x1];
      const v01 = raw[y1 * srcW + x0], v11 = raw[y1 * srcW + x1];
      let v = (v00 * (1 - tx) + v10 * tx) * (1 - ty) + (v01 * (1 - tx) + v11 * tx) * ty;
      if (invert) v = 1 - v;
      grid[idx] = v;
    }
  }
  if (passes > 0) smoothDepthGrid(grid, W, H, passes, keep, guideGrid, outMask);
  // A depth map is relative (the AI's nearness): its lowest point becomes the floor and its highest Depth Z. A drawn
  // canvas (New file, `absolute`) keeps its heights as they are, 0..1 of Depth Z: a flat 50 % base stays at half height.
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < grid.length; i++) {
    if (outMask && !outMask[i]) continue;
    if (grid[i] < mn) mn = grid[i];
    if (grid[i] > mx) mx = grid[i];
  }
  if (absolute) { mn = 0; mx = 1; }
  const span = mx - mn > 1e-6 ? mx - mn : 1;
  const cut = Math.max(0, Math.min(0.95, Number(cutoff) || 0));
  const curve = heightCurveFn({ midtones, contrast });
  const real = depthRealismFn(realism);
  const sk = Math.max(0, Math.min(0.95, Number(sink) || 0));
  const denom = 1 - cut;
  const levels = curvePts ? tuneCurveFn(curvePts) : null;
  for (let i = 0; i < grid.length; i++) {
    if (outMask && !outMask[i]) { grid[i] = 0; continue; }
    let n = (grid[i] - mn) / span;
    if (real) n = invert ? 1 - real(1 - n) : real(n); // on the nearness itself, before Invert
    if (detailGrid) n = Math.max(0, Math.min(1, n + amount * detailGrid[i])); // on the heights (bright = up); the floor and the top stay
    if (levels) { grid[i] = levels(n); continue; }
    const afterCut = n <= cut ? 0 : curve((n - cut) / denom);
    grid[i] = afterCut <= sk ? 0 : afterCut - sk;
  }
  let overhang = false;
  const rx = Number(rotX) || 0, ry = Number(rotY) || 0;
  if (rx || ry) {
    const { wMm, hMm, zMm } = reliefSizeMm(srcW, srcH, { widthMm, depthMm });
    const turned = rotateHeightField(grid.map((v) => v * zMm), W, H, { wMm, hMm, rotX: rx, rotY: ry, pivotZ: zMm / 2, valid: outMask });
    overhang = turned.overhang;
    let lo = Infinity;
    for (let i = 0; i < grid.length; i++) if (turned.valid[i] && turned.z[i] < lo) lo = turned.z[i];
    for (let i = 0; i < grid.length; i++) grid[i] = turned.valid[i] ? (turned.z[i] - lo) / zMm : 0;
    if (outMask || turned.valid.includes(0)) outMask = turned.valid;
  }
  let top = 0;
  for (let i = 0; i < grid.length; i++) if ((!outMask || outMask[i]) && grid[i] > top) top = grid[i];
  return { W, H, data: grid, mask: outMask, overhang, top };
}

/**
 * Turn a height field as a solid. `z` holds heights in mm on a W x H grid spanning `wMm` x `hMm` (row 0 = top of the picture).
 * `rotX` degrees turns it about the axis along the picture's height (+ raises the right edge), then `rotY` degrees about the
 * axis across it (+ raises the top edge), each about the middle of the footprint at height `pivotZ` mm (processDepthGrid:
 * half of Depth Z, the middle of the relief block). Every sample moves to its turned
 * position (new height plus the horizontal shift the turn gives it) and the turned surface is resampled onto the same grid.
 * Where it hangs over itself the top-most height is kept and `overhang` is true. `valid` (in: samples that carry a surface,
 * null = all; out: grid points the turned surface reaches).
 */
export function rotateHeightField(z, W, H, { wMm, hMm, rotX = 0, rotY = 0, pivotZ = 0, valid = null } = {}) {
  let cur = { z, ok: valid ? new Uint8Array(valid) : new Uint8Array(W * H).fill(1), overhang: false }, overhang = false;
  if (rotX) {
    cur = turnProfiles(cur.z, cur.ok, H, W, wMm, rotX, pivotZ, (row, k) => row * W + k);
    overhang = cur.overhang;
  }
  if (rotY) {
    cur = turnProfiles(cur.z, cur.ok, W, H, hMm, rotY, pivotZ, (col, k) => (H - 1 - k) * W + col); // k counts up from the bottom row
    overhang = overhang || cur.overhang;
  }
  return { z: cur.z, valid: cur.ok, overhang };
}

/** Turn `profiles` straight profiles of `n` samples over `len` mm by `deg` (+ raises the far end) about (len / 2, pivotZ); `at(p, k)` = grid index. */
function turnProfiles(z, ok, profiles, n, len, deg, pivotZ, at) {
  const out = new Float32Array(z.length), outOk = new Uint8Array(z.length);
  const t = (deg * Math.PI) / 180, c = Math.cos(t), s = Math.sin(t), ds = len / (n - 1), mid = len / 2;
  const px = new Float64Array(n), pz = new Float64Array(n), best = new Float64Array(n);
  let overhang = false;
  for (let p = 0; p < profiles; p++) {
    for (let k = 0; k < n; k++) {
      const d = k * ds - mid, h = z[at(p, k)] - pivotZ;
      px[k] = mid + d * c - h * s;
      pz[k] = pivotZ + d * s + h * c;
      best[k] = -Infinity;
    }
    for (let k = 0; k + 1 < n; k++) {
      if (!ok[at(p, k)] || !ok[at(p, k + 1)]) continue;
      const xa = px[k], xb = px[k + 1], za = pz[k], zb = pz[k + 1];
      if (xb < xa - 1e-6 * ds) overhang = true; // the surface turned back over itself
      const lo = Math.min(xa, xb), hi = Math.max(xa, xb);
      const i0 = Math.max(0, Math.ceil(lo / ds - 1e-9)), i1 = Math.min(n - 1, Math.floor(hi / ds + 1e-9));
      for (let i = i0; i <= i1; i++) {
        const v = hi - lo > 1e-12 ? za + ((zb - za) * (i * ds - xa)) / (xb - xa) : Math.max(za, zb);
        if (v > best[i]) best[i] = v;
      }
    }
    for (let i = 0; i < n; i++) {
      if (best[i] === -Infinity) continue;
      out[at(p, i)] = best[i];
      outOk[at(p, i)] = 1;
    }
  }
  return { z: out, ok: outOk, overhang };
}

/** One [1 2 1] x [1 2 1] blur pass, `passes` times, in place; masked-out points are 0 (the Smoothing filter of old). */
function blurPasses(grid, W, H, passes, outMask) {
  const tmp = new Float32Array(W * H);
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        const xm = x > 0 ? x - 1 : 0, xp = x + 1 < W ? x + 1 : W - 1;
        tmp[row + x] = (grid[row + xm] + 2 * grid[row + x] + grid[row + xp]) * 0.25;
      }
    }
    for (let y = 0; y < H; y++) {
      const ym = y > 0 ? y - 1 : 0, yp = y + 1 < H ? y + 1 : H - 1;
      for (let x = 0; x < W; x++) {
        const idx = y * W + x;
        grid[idx] = outMask && !outMask[idx] ? 0 : (tmp[ym * W + x] + 2 * tmp[y * W + x] + tmp[yp * W + x]) * 0.25;
      }
    }
  }
  return grid;
}

/** Guided filter regulariser on the 0..1 guide: guide variation well below 0.04 counts as flat, above it as an edge. */
export const GUIDE_EPS = 0.04 * 0.04;

/**
 * Smoothing, in place. `keep` 0 is the plain blur (blurPasses). `keep` 1 is a guided filter (He, Sun, Tang) with the same blur
 * as its local mean: depth that follows a change in the guide keeps that edge, depth noise where the guide is flat is
 * smoothed. In between, a blend of the two. `guide` (0..1, the photo's luminance at the grid's size) may be null: the depth
 * then guides itself.
 */
export function smoothDepthGrid(grid, W, H, passes, keep, guide, outMask) {
  if (!keep) return blurPasses(grid, W, H, passes, outMask);
  const N = W * H, I = guide || Float32Array.from(grid);
  const mean = (a) => blurPasses(a, W, H, passes, outMask);
  const mI = mean(Float32Array.from(I)), mp = mean(Float32Array.from(grid));
  const mIp = mean(Float32Array.from(I, (v, i) => v * grid[i])), mII = mean(Float32Array.from(I, (v) => v * v));
  const a = new Float32Array(N), b = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    a[i] = (mIp[i] - mI[i] * mp[i]) / (mII[i] - mI[i] * mI[i] + GUIDE_EPS);
    b[i] = mp[i] - a[i] * mI[i];
  }
  mean(a); mean(b);
  for (let i = 0; i < N; i++) {
    const guided = outMask && !outMask[i] ? 0 : a[i] * I[i] + b[i];
    grid[i] = (1 - keep) * mp[i] + keep * guided;
  }
  return grid;
}

/**
 * The height curve, applied to a relief value t in 0..1 after the background cutoff. It keeps 0 at 0 and 1 at 1 and is strictly
 * increasing, so it never flattens the peaks (or anything else) into a plateau.
 * - `midtones` -100..100: gamma t^(3^(-midtones / 100)); + lifts the middle heights (to t^(1/3) at 100), - lowers them.
 * - `contrast` 0.5..3: an S-curve about the middle whose slope is `contrast` at the middle and still well above 0 at both ends
 *   (0.26 at 3), so the top heights are never squeezed flat: on u = 2t - 1 its slope is e + (a - e)(1 - u^2)^10, with e set so
 *   the curve ends at 1. 1 is none.
 * At midtones 0 and contrast 1 it returns t itself.
 */
export function heightCurveFn({ midtones = 0, contrast = 1 } = {}) {
  const gamma = Math.pow(3, -Math.max(-100, Math.min(100, Number(midtones) || 0)) / 100);
  const a = Math.max(0.5, Math.min(3, Number(contrast) || 1));
  const e = (1 - a * BUMP_AREA) / (1 - BUMP_AREA); // end slope: e + (a - e) * BUMP_AREA = 1 keeps the ends at 0 and 1
  return (t) => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    const g = gamma === 1 ? t : Math.pow(t, gamma);
    if (a === 1) return g;
    const u = 2 * g - 1;
    return 0.5 + 0.5 * (e * u + (a - e) * bumpIntegral(u));
  };
}

/** Tune's Curves when nothing is set: a straight line, every height as it is. */
export const STRAIGHT_CURVE = [[0, 0], [1, 1]];

/**
 * Tune's Curves (Fred, 2026-12-24: "a level setting with nodes"): nodes [[in, out], ...], both 0..1, in = the height map's
 * height (floor to top), out = the relief's. The same curve as the brush's Custom shape (curveFromPoints: a monotone cubic,
 * no overshoot; before the first node / after the last the end value holds, so moving the first node right is a black level
 * and the last one left a white level). Kept in 0..1.
 */
export function tuneCurveFn(points) {
  const f = curveFromPoints(points && points.length ? points : STRAIGHT_CURVE);
  return (t) => { const v = f(t); return v < 0 ? 0 : v > 1 ? 1 : v; };
}

/**
 * The Curves nodes that do what a project's old sliders did (saved before Curves): Background cutoff, Contrast, Midtones and
 * Sink into floor (percent / -100..100, as the sliders held them), and Invert. The old chain is sampled and nodes are kept
 * only where a straight line between their neighbours would miss it by more than `tol`, so the defaults give two nodes.
 */
export function curveFromOldTune({ cut = 0, contrast = 100, midtones = 0, sink = 0, invert = false } = {}, tol = 0.004) {
  const c = Math.max(0, Math.min(0.95, Number(cut) / 100 || 0)), sk = Math.max(0, Math.min(0.95, Number(sink) / 100 || 0));
  const hc = heightCurveFn({ midtones: Number(midtones) || 0, contrast: (Number(contrast) || 100) / 100 });
  const T = (n) => { const a = n <= c ? 0 : hc((n - c) / (1 - c)); return a <= sk ? 0 : a - sk; };
  let lo = 0, hi = 1; // where the old chain leaves the floor (it never goes down)
  if (T(1) > 0) for (let k = 0; k < 40; k++) { const m = (lo + hi) / 2; if (T(m) > 0) hi = m; else lo = m; }
  const x0 = T(0) > 0 ? 0 : lo, N = 32;
  let pts = Array.from({ length: N + 1 }, (_, k) => { const x = x0 + ((1 - x0) * k) / N; return [x, T(x)]; });
  for (let changed = true; changed && pts.length > 2;) { // drop the node the line between its neighbours misses least
    changed = false;
    let best = -1, err = tol;
    for (let i = 1; i < pts.length - 1; i++) {
      const trial = tuneCurveFn(pts.filter((_, k) => k !== i));
      let e = 0;
      for (let k = 0; k <= 64; k++) { const x = x0 + ((1 - x0) * k) / 64; e = Math.max(e, Math.abs(trial(x) - T(x))); }
      if (e < err) { err = e; best = i; }
    }
    if (best > 0) { pts = pts.filter((_, k) => k !== best); changed = true; }
  }
  const r3 = (v) => Math.round(v * 1000) / 1000;
  pts = pts.map(([x, y]) => [r3(x), r3(y)]);
  return invert ? pts.map(([x, y]) => [r3(1 - x), y]).reverse() : pts;
}

/** Integral from 0 to u of (1 - s^2)^10, as its polynomial (odd in u); BUMP_AREA is its value at u = 1. */
const BUMP_TERMS = Array.from({ length: 11 }, (_, k) => {
  let binom = 1;
  for (let i = 0; i < k; i++) binom = (binom * (10 - i)) / (i + 1);
  return ((k % 2 ? -1 : 1) * binom) / (2 * k + 1);
});
function bumpIntegral(u) {
  const u2 = u * u;
  let sum = 0, pw = u;
  for (let k = 0; k <= 10; k++) { sum += BUMP_TERMS[k] * pw; pw *= u2; }
  return sum;
}
const BUMP_AREA = bumpIntegral(1);

/**
 * Depth realism. The AI gives relative nearness n (0 = farthest point, 1 = nearest), and nearness is 1 / distance, so a
 * relief whose height follows the real distance is (D(0) - D(n)) / (D(0) - D(1)) with D(n) = 1 / (n + REALISM_GUARD). The guard
 * keeps it finite: the farthest point is taken as at most 1 + 1 / REALISM_GUARD (11) times as far as the nearest. Both ends stay
 * (0 -> 0, 1 -> 1) and it is strictly increasing. `amount` 0..1 blends from n (as the AI gives it) to that; 0 returns null
 * (nothing to do).
 */
export const REALISM_GUARD = 0.1;
export function depthRealismFn(amount = 0) {
  const r = Math.max(0, Math.min(1, Number(amount) || 0));
  if (!r) return null;
  const d0 = 1 / REALISM_GUARD, d1 = 1 / (1 + REALISM_GUARD);
  return (n) => (1 - r) * n + (r * (d0 - 1 / (n + REALISM_GUARD))) / (d0 - d1);
}

/**
 * Midtones setting (a multiple of 5) whose curve is nearest, by least squares over 0..1, to the old linear Contrast gain
 * min(1, gain * t) that projects saved before the height curve used. Old projects load with this Midtones and Contrast 100%.
 */
export function midtonesForOldContrast(gain) {
  const c = Number(gain) || 1;
  if (c <= 1) return 0;
  let best = 0, bestErr = Infinity;
  for (let m = -100; m <= 100; m += 5) {
    const curve = heightCurveFn({ midtones: m });
    let err = 0;
    for (let k = 0; k <= 200; k++) { const t = k / 200; err += (curve(t) - Math.min(1, c * t)) ** 2; }
    if (err < bestErr) { bestErr = err; best = m; }
  }
  return best;
}

/**
 * True when a solid has no base plate (base 0): then "zero is nothing" (owner ruling HM-B2). Wherever the relief is 0 there
 * is no material, with or without `holes`, and the part's edge is where the relief reaches 0.
 */
export function zeroIsEmpty({ solid = true, baseMm = 0 } = {}) {
  return solid !== false && !(Number(baseMm) > 0);
}

/**
 * Which top triangles carry material. Each grid cell (i, j) has 2 triangles: s = 0 is (00, 01, 11), the lower-left one,
 * and s = 1 is (00, 11, 10), the upper-right one (corner names are (x, y) offsets in grid index; y grows downward).
 * Returns a Uint8Array where triangle s of cell (i, j) is at `((j + 1) * (W + 1) + i + 1) * 2 + s`; the 1-cell border around
 * the grid is 0 (empty).
 * - `zeroEmpty` (base 0): the exact 0 contour of the piecewise-linear top. A triangle is kept when any of its 3 corners is
 *   above 0; a triangle whose 3 corners are 0 lies on the floor and is nothing. Pieces that meet only at one 0 point stay
 *   separate pieces sharing that floor point.
 * - `holes` (base > 0): a cell (both triangles) is kept when any of its 4 corners is above 0. For a closed solid
 *   (`joinCorners`), two kept cells that touch only at one corner would share that corner's vertical wall edge (4 faces on
 *   one edge), so the contact is joined: the empty cell ABOVE the shared corner is kept too. Its corners are all 0, so it
 *   adds flat base-height relief only.
 * - otherwise every triangle is kept.
 */
function keptTriangles(data, W, H, { zeroEmpty, holes, joinCorners }) {
  const cw = W - 1, ch = H - 1, pw = W + 1;
  const kept = new Uint8Array(pw * (H + 1) * 2);
  for (let j = 0; j < ch; j++) {
    for (let i = 0; i < cw; i++) {
      const c = ((j + 1) * pw + i + 1) * 2;
      const p00 = data[j * W + i] > 0, p10 = data[j * W + i + 1] > 0, p01 = data[(j + 1) * W + i] > 0, p11 = data[(j + 1) * W + i + 1] > 0;
      if (zeroEmpty) {
        kept[c] = p00 || p01 || p11 ? 1 : 0;
        kept[c + 1] = p00 || p11 || p10 ? 1 : 0;
      } else if (!holes || p00 || p10 || p01 || p11) {
        kept[c] = 1; kept[c + 1] = 1;
      }
    }
  }
  if (zeroEmpty || !holes || !joinCorners) return kept;
  // Grid vertex (i, j) sits between cells UL (i-1, j-1), UR (i, j-1), LL (i-1, j), LR (i, j); UL is cell index j * pw + i.
  const stack = [];
  const keep = (ci, cj) => {
    const c = ((cj + 1) * pw + ci + 1) * 2;
    kept[c] = 1; kept[c + 1] = 1;
    stack.push(ci, cj, ci + 1, cj, ci, cj + 1, ci + 1, cj + 1);
  };
  const join = (i, j) => {
    const ul = kept[(j * pw + i) * 2], ur = kept[(j * pw + i + 1) * 2], ll = kept[((j + 1) * pw + i) * 2], lr = kept[((j + 1) * pw + i + 1) * 2];
    if (ul && lr && !ur && !ll) keep(i, j - 1);
    else if (ur && ll && !ul && !lr) keep(i - 1, j - 1);
  };
  for (let j = 1; j < ch; j++) for (let i = 1; i < cw; i++) join(i, j);
  while (stack.length) { const j = stack.pop(), i = stack.pop(); join(i, j); }
  return kept;
}

/**
 * The relief as a height map, for a board that builds the 3D itself (ESP Panel `heights`, Palette 0.91+): the same grid,
 * heights and size as heightmapToMesh, without the triangles. `data`: W x H heights in mm above the base (Float32Array),
 * row 0 at the far edge (+y), as the mesh's y; `size`: [width, depth] in mm; `base`: the slab in mm (solid), or
 * `walls: false` (Surface mode: the face alone).
 * `mask` (Uint8Array W x H, 0 = no material) is there only when the relief is cut out (base 0, or Holes): the points with
 * material grown by one point over their 8 neighbours. The board keeps a triangle when all 3 of its corners have
 * material, the STL when any one has (keptTriangles), and a cell's two triangles pair corners across its diagonal: grown
 * this way, every triangle the STL keeps has 3 material corners, its 0 corners on the floor as in the STL. A gap of 2
 * points between two raised areas shows a bit of floor the STL lacks; the STL's corner joins are not marked. A preview.
 */
export function reliefHeightMap(raw, srcW, srcH, opts = {}) {
  const { widthMm = 120, depthMm = 12, baseMm = 0, solid = true, holes = false, maxSide = MAX_GRID_SIDE } = opts;
  const { W, H, data: grid } = processDepthGrid(raw, srcW, srcH, { ...opts, maxSide });
  const { wMm, hMm, zMm } = reliefSizeMm(srcW, srcH, { widthMm, depthMm });
  const isSolid = solid !== false;
  const data = new Float32Array(W * H);
  for (let i = 0; i < data.length; i++) data[i] = grid[i] * zMm;
  const map = { w: W, h: H, data, size: [wMm, hMm], ...(isSolid ? { base: Math.max(0, Number(baseMm) || 0) } : { walls: false }) };
  if (!(zeroIsEmpty({ solid, baseMm }) || holes)) return map;
  const mask = new Uint8Array(W * H);
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      if (!(grid[j * W + i] > 0)) continue;
      for (let y = Math.max(0, j - 1); y <= Math.min(H - 1, j + 1); y++) mask.fill(1, y * W + Math.max(0, i - 1), y * W + Math.min(W - 1, i + 1) + 1);
    }
  }
  return mask.includes(0) ? { ...map, mask } : map; // nothing cut out: no mask (a 0.91 board takes the map as is)
}

/**
 * Convert processed heightmap grid [0..1] into a Float32Array triangle mesh (9 floats/tri).
 * Top: today's grid triangles at `z = baseMm + height * depthMm`, minus the ones that carry no material (see keptTriangles:
 * `holes` cuts cells whose 4 corners are 0; base 0 cuts every triangle whose 3 corners are 0).
 * When `solid` is true (default), also emits a vertical wall on every outline edge of the kept triangles and a flat back at
 * `z = 0`. The back is triangulated row by row through exactly the outline vertices its walls use, so every edge has one
 * matching reverse edge (no T-junctions) and all faces wind outward. A wall triangle of zero height is not emitted, so at
 * base 0 the top meets the back directly at a sharp edge wherever the relief reaches 0.
 * Where the relief reaches 0 inside or between raised areas (a 0 point or a 0 edge), that is part's edge too: the raised
 * triangles on each side meet the back there separately, so the pieces share that floor point or edge (zero thickness).
 * A relief that is 0 everywhere with 0 cut out gives an empty mesh (`tris.length === 0`).
 * When `solid` is false, emits only the open top relief surface (`z` in `[0..depthMm]`).
 * `simplifyMm` > 0 (Simplify mesh): the top's triangles are merged wherever the surface stays within `simplifyMm` mm
 * (vertically) of the full top (see mesh-simplify.js); its border and outline vertices stay, so walls and back are
 * unchanged. 0 (default): the full grid top. `onSimplifyProgress(pass, fraction)` hears the simplifier's progress.
 */
export function heightmapToMesh(raw, srcW, srcH, opts = {}) {
  const { widthMm = 120, depthMm = 12, baseMm = 0, solid = true, holes = false, maxSide = MAX_GRID_SIDE, simplifyMm = 0, onSimplifyProgress = null } = opts;
  const { W, H, data, top } = processDepthGrid(raw, srcW, srcH, { ...opts, maxSide }); // every relief option, as reliefOptions gave it
  const { wMm, hMm, zMm } = reliefSizeMm(srcW, srcH, { widthMm, depthMm });
  const isSolid = solid !== false;
  const bMm = isSolid ? Math.max(0, Number(baseMm) || 0) : 0;
  const px = (i) => (i / (W - 1)) * wMm;
  const py = (j) => ((H - 1 - j) / (H - 1)) * hMm;
  const pz = (i, j) => bMm + data[j * W + i] * zMm;
  const cw = W - 1, ch = H - 1, pw = W + 1;
  const kept = keptTriangles(data, W, H, { zeroEmpty: zeroIsEmpty({ solid, baseMm }), holes, joinCorners: isSolid });
  const k = (i, j, s) => kept[((j + 1) * pw + i + 1) * 2 + s]; // i in [-1, cw], j in [-1, ch]; outside the grid is 0

  // The part's edge: an edge with a kept triangle on exactly one side, or an edge where the top lies on the floor
  // (both ends at z = 0) between two kept triangles: there the relief reaches 0, so the two sides meet the back separately.
  // Horizontal edge (i, r) on grid line r: above is triangle 0 of cell (i, r-1), below is triangle 1 of cell (i, r).
  // Vertical edge (c, j) on grid column c: left is triangle 1 of cell (c-1, j), right is triangle 0 of cell (c, j).
  // The diagonal of cell (i, j) splits its 2 triangles.
  // Each callback gets the edge's two grid vertices in wall order: material on the left of A->B seen from above.
  const zeroAt = (i, j) => bMm === 0 && data[j * W + i] === 0; // the top touches the floor at grid vertex (i, j)
  const onFloor = (ai, aj, bi, bj) => zeroAt(ai, aj) && zeroAt(bi, bj);
  const eachOutlineEdge = (fn) => {
    for (let r = 0; r <= ch; r++) {
      for (let i = 0; i < cw; i++) {
        const above = k(i, r - 1, 0), below = k(i, r, 1);
        if (above === below && !(above && onFloor(i, r, i + 1, r))) continue;
        if (above) fn(i, r, i + 1, r); else fn(i + 1, r, i, r);
      }
    }
    for (let j = 0; j < ch; j++) {
      for (let c = 0; c <= cw; c++) {
        const left = k(c - 1, j, 1), right = k(c, j, 0);
        if (left === right && !(left && onFloor(c, j, c, j + 1))) continue;
        if (right) fn(c, j, c, j + 1); else fn(c, j + 1, c, j);
      }
    }
    for (let j = 0; j < ch; j++) {
      for (let i = 0; i < cw; i++) {
        const lowerLeft = k(i, j, 0), upperRight = k(i, j, 1);
        if (lowerLeft === upperRight && !(lowerLeft && onFloor(i, j, i + 1, j + 1))) continue;
        if (lowerLeft) fn(i + 1, j + 1, i, j); else fn(i, j, i + 1, j + 1);
      }
    }
  };
  // Back strips: each run of consecutive kept triangles in row j (order 0 and 1 of cell 0, then of cell 1, ...), not
  // crossing an edge that lies on the floor, is a convex strip between grid line j (upper) and j+1 (lower), spanning
  // vertices [uS, uE] above and [lS, lE] below.
  const kept1 = (s, j) => k(s >> 1, j, s & 1);
  const joined = (s, j) => (s & 1 ? !onFloor(s >> 1, j, (s >> 1) + 1, j + 1) : !onFloor(s >> 1, j, s >> 1, j + 1)); // s and s-1
  const eachRun = (j, fn) => {
    const n = cw * 2;
    for (let s0 = 0; s0 < n; s0++) {
      if (!kept1(s0, j)) continue;
      let s1 = s0;
      while (s1 + 1 < n && kept1(s1 + 1, j) && joined(s1 + 1, j)) s1++;
      fn(s0 >> 1, (s0 >> 1) + (s0 & 1), (s1 >> 1) + (s1 & 1), (s1 >> 1) + 1);
      s0 = s1; // the next triangle is empty or across a floor edge: it starts the next run
    }
  };

  // Count: top, walls (+ mark the outline vertices the back must pass through), back.
  let keptCount = 0;
  for (let n = 0; n < kept.length; n++) keptCount += kept[n];
  const outline = isSolid ? new Uint8Array(W * H) : null;
  let wallTris = 0, backTris = 0;
  if (isSolid) {
    eachOutlineEdge((ai, aj, bi, bj) => {
      outline[aj * W + ai] = 1; outline[bj * W + bi] = 1;
      wallTris += (pz(ai, aj) > 0 ? 1 : 0) + (pz(bi, bj) > 0 ? 1 : 0);
    });
    // A kept triangle's corner at z = 0 touches the floor: the back passes through it there (only possible at base 0).
    for (let j = 0; j < ch && bMm === 0; j++) {
      for (let i = 0; i < cw; i++) {
        const t0 = k(i, j, 0), t1 = k(i, j, 1);
        if (!t0 && !t1) continue;
        if (zeroAt(i, j)) outline[j * W + i] = 1;
        if (zeroAt(i + 1, j + 1)) outline[(j + 1) * W + i + 1] = 1;
        if (t0 && zeroAt(i, j + 1)) outline[(j + 1) * W + i] = 1;
        if (t1 && zeroAt(i + 1, j)) outline[j * W + i + 1] = 1;
      }
    }
    // A strip has (outline vertices on its upper line - 1) + (outline vertices on its lower line - 1) triangles.
    for (let j = 0; j < ch; j++) {
      eachRun(j, (uS, lS, uE, lE) => {
        for (let i = uS; i <= uE; i++) backTris += outline[j * W + i];
        for (let i = lS; i <= lE; i++) backTris += outline[(j + 1) * W + i];
        backTris -= 2;
      });
    }
  }

  // Simplify mesh (simplifyMm > 0): the top is the full top merged within simplifyMm (mesh-simplify.js). Its border and
  // every outline vertex stay, so the walls and the back below are the same and still meet it edge for edge.
  let topIdx = null;
  if (Number(simplifyMm) > 0 && keptCount) {
    const full = [], uses = new Uint8Array(W * H), z = new Float64Array(W * H);
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) z[j * W + i] = pz(i, j);
    for (let j = 0; j < ch; j++) {
      for (let i = 0; i < cw; i++) {
        const v00 = j * W + i, v01 = v00 + W, v11 = v01 + 1, v10 = v00 + 1;
        if (k(i, j, 0)) full.push(v00, v01, v11);
        if (k(i, j, 1)) full.push(v00, v11, v10);
      }
    }
    for (const v of full) uses[v]++;
    const fixed = new Uint8Array(W * H);
    for (let v = 0; v < W * H; v++) fixed[v] = uses[v] < 6 || (outline && outline[v]) ? 1 : 0; // 6 triangles = an inner vertex
    topIdx = simplifyHeightTriangles(full, W, H, z, fixed, Number(simplifyMm), { onFloor: isSolid && bMm === 0, onProgress: onSimplifyProgress });
    keptCount = topIdx.length / 3;
  }

  const tris = new Float32Array((keptCount + wallTris + backTris) * 9);
  let ptr = 0;
  const push = (ax, ay, az, bx, by, bz, cx, cy, cz) => {
    tris[ptr++] = ax; tris[ptr++] = ay; tris[ptr++] = az;
    tris[ptr++] = bx; tris[ptr++] = by; tris[ptr++] = bz;
    tris[ptr++] = cx; tris[ptr++] = cy; tris[ptr++] = cz;
  };
  const gi = (v) => v % W, gj = (v) => (v - (v % W)) / W; // grid vertex index -> (i, j)
  for (let n = 0; topIdx && n < topIdx.length; n += 3) {
    const a = topIdx[n], b = topIdx[n + 1], c = topIdx[n + 2];
    push(px(gi(a)), py(gj(a)), pz(gi(a), gj(a)), px(gi(b)), py(gj(b)), pz(gi(b), gj(b)), px(gi(c)), py(gj(c)), pz(gi(c), gj(c)));
  }
  for (let j = 0; j < ch && !topIdx; j++) {
    const y0 = py(j), y1 = py(j + 1);
    for (let i = 0; i < cw; i++) {
      const t0 = k(i, j, 0), t1 = k(i, j, 1);
      if (!t0 && !t1) continue;
      const x0 = px(i), x1 = px(i + 1);
      const z00 = pz(i, j), z10 = pz(i + 1, j), z01 = pz(i, j + 1), z11 = pz(i + 1, j + 1);
      if (t0) push(x0, y0, z00, x0, y1, z01, x1, y1, z11);
      if (t1) push(x0, y0, z00, x1, y1, z11, x1, y0, z10);
    }
  }
  if (!isSolid) return { tris, widthMm: wMm, heightMm: hMm, depthMm: zMm, baseMm: bMm, totalDepthMm: bMm + Math.max(1, top) * zMm, W, H, data };

  // Wall from grid vertex A to B, material on the left of A->B seen from above, so it faces outward (right).
  eachOutlineEdge((ai, aj, bi, bj) => {
    const ax = px(ai), ay = py(aj), az = pz(ai, aj), bx = px(bi), by = py(bj), bz = pz(bi, bj);
    if (bz > 0) push(ax, ay, 0, bx, by, 0, bx, by, bz);
    if (az > 0) push(ax, ay, 0, bx, by, bz, ax, ay, az);
  });
  // Back at z = 0, facing down: each strip zipped through the outline vertices on its two grid lines (the same vertices
  // the walls and the neighbouring rows use).
  for (let j = 0; j < ch; j++) {
    const yU = py(j), yL = py(j + 1), rowU = j * W, rowL = (j + 1) * W;
    eachRun(j, (uS, lS, uE, lE) => {
      let a = uS, b = lS;
      while (a < uE || b < lE) {
        let na = a + 1, nb = b + 1;
        while (na < uE && !outline[rowU + na]) na++;
        while (nb < lE && !outline[rowL + nb]) nb++;
        if (a < uE && (b >= lE || na <= nb)) { push(px(a), yU, 0, px(na), yU, 0, px(b), yL, 0); a = na; }
        else { push(px(b), yL, 0, px(a), yU, 0, px(nb), yL, 0); b = nb; }
      }
    });
  }
  return { tris, widthMm: wMm, heightMm: hMm, depthMm: zMm, baseMm: bMm, totalDepthMm: bMm + Math.max(1, top) * zMm, W, H, data };
}

/**
 * Brush strength at offset (dx, dy) from the dab's centre, radius `rad`, hardness `hard`, profile `profile` (brush-profiles.js;
 * 'soft', the default, is the brush as it always was: 1 within `hard * rad`, easing as (1 - u^2)^2 to 0 at `rad`).
 */
function brushWeight(dx, dy, rad, hard, profile) {
  const d2 = dx * dx + dy * dy;
  if (d2 > (rad + 1) * (rad + 1)) return 0;
  return brushWeightAt(Math.sqrt(d2), rad, hard, profile);
}

/** Raise / Lower (Paint / Burn) move by at most this fraction of the full range per stroke, times the opacity. */
export const BRUSH_STROKE_FRACTION = 0.5;

/**
 * One brush stroke (pointer down to up). Holds the dab spacing along the pointer path for every brush, and for Raise / Lower
 * (Paint / Burn) the values at stroke start plus each pixel's closest distance to the stroke's path (the segments between
 * its dabs), so one stroke moves a pixel by `opacity * BRUSH_STROKE_FRACTION * profile(distance)` from where it started:
 * a straight stroke's cross-section is the brush profile all along it, however slowly or often the pointer passed (a
 * Ring makes two rails, not a filled band). The start values are taken at the stroke's first Raise / Lower dab, before it
 * changes anything (again if that array is replaced mid-stroke); other brushes keep none.
 */
export function beginBrushStroke() {
  return { of: null, start: null, dist: null, last: null, carry: 0, prevDab: null };
}

/** Move the stroke to (x, y): `dab(px, py)` at the first point, then every 0.3 * radius of travel along the path. */
export function brushStrokeTo(stroke, x, y, radius, dab) {
  const step = Math.max(1, radius * 0.3);
  if (!stroke.last) {
    dab(x, y);
    stroke.carry = 0;
  } else {
    const { x: lx, y: ly } = stroke.last;
    const dist = Math.hypot(x - lx, y - ly);
    let d = step - stroke.carry; // travel along this segment to the next dab
    for (; d <= dist; d += step) dab(lx + ((x - lx) * d) / dist, ly + ((y - ly) * d) / dist);
    stroke.carry = dist - (d - step); // travel since the last dab
  }
  stroke.last = { x, y };
}

/**
 * Raise (`dir` = 1) or lower (`dir` = -1) inside one dab, from the stroke's start values. `values` holds `stride` numbers
 * per pixel; the first `channels` of them move, within 0..`range`. `mask` (depth Raise only) is set where the dab is strong.
 */
function strokeDab(stroke, values, W, H, cx, cy, { radius, hardness, opacity, profile }, dir, stride, channels, range, mask) {
  const rad = Math.max(1, Number(radius) || 10);
  const hard = Math.max(0, Math.min(1, Number(hardness) ?? 0.7));
  const op = Math.max(0.01, Math.min(1, Number(opacity) ?? 0.5));
  const amount = dir * op * BRUSH_STROKE_FRACTION * range;
  if (stroke.of !== values) { // first Raise / Lower dab of the stroke, or the array was replaced (a new analysis) mid-stroke
    stroke.of = values;
    stroke.start = values.slice();
    stroke.dist = new Float32Array(W * H).fill(Infinity);
    stroke.prevDab = null;
  }
  // strength from the distance to the path since the last dab, so a stroke's cross-section is the profile all along it
  const p = stroke.prevDab || { x: cx, y: cy };
  stroke.prevDab = { x: cx, y: cy };
  const x0 = Math.max(0, Math.floor(Math.min(cx, p.x) - rad - 1)), x1 = Math.min(W - 1, Math.ceil(Math.max(cx, p.x) + rad + 1));
  const y0 = Math.max(0, Math.floor(Math.min(cy, p.y) - rad - 1)), y1 = Math.min(H - 1, Math.ceil(Math.max(cy, p.y) + rad + 1));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const idx = y * W + x;
      const d = segmentDistance(x, y, p.x, p.y, cx, cy);
      if (d >= stroke.dist[idx]) continue;
      stroke.dist[idx] = d;
      const w = brushWeightAt(d, rad, hard, profile);
      for (let c = 0; c < channels; c++) {
        const v = stroke.start[idx * stride + c] + amount * w;
        values[idx * stride + c] = v < 0 ? 0 : v > range ? range : v;
      }
      if (mask && dir > 0 && w * op > 0.15) mask[idx] = 1;
    }
  }
}

/**
 * Apply a single circular brush dab to `raw` (Float32Array [0..1]) and/or `mask` (Uint8Array 0|1) in-place.
 * `mode`: 'paint' (raise) and 'burn' (lower) move by opacity * BRUSH_STROKE_FRACTION from the `stroke` start values
 * (no `stroke`: this dab is a stroke of its own); 'blur' (local average), 'erase' (mask=0), 'restore' (mask=1),
 * 'clear' (a drawn layer's Erase: heights toward 0, its see-through, by the brush's weight and opacity).
 */
export function applyBrushDab(raw, mask, W, H, cx, cy, { mode = 'paint', radius = 10, hardness = 0.7, opacity = 0.5, stroke = null, profile = DEFAULT_PROFILE } = {}) {
  if (mode === 'paint' || mode === 'burn') {
    strokeDab(stroke || beginBrushStroke(), raw, W, H, cx, cy, { radius, hardness, opacity, profile }, mode === 'burn' ? -1 : 1, 1, 1, 1, mask);
    return;
  }
  const rad = Math.max(1, Number(radius) || 10);
  const hard = Math.max(0, Math.min(1, Number(hardness) ?? 0.7));
  const op = Math.max(0.01, Math.min(1, Number(opacity) ?? 0.5));
  const x0 = Math.max(0, Math.floor(cx - rad)), x1 = Math.min(W - 1, Math.ceil(cx + rad));
  const y0 = Math.max(0, Math.floor(cy - rad)), y1 = Math.min(H - 1, Math.ceil(cy + rad));
  const r2 = rad * rad;

  if (mode === 'erase' || mode === 'restore') {
    if (!mask) return;
    const val = mode === 'erase' ? 0 : 1;
    for (let y = y0; y <= y1; y++) {
      const dy = y - cy;
      for (let x = x0; x <= x1; x++) {
        if ((x - cx) * (x - cx) + dy * dy <= r2) mask[y * W + x] = val;
      }
    }
    return;
  }

  if (mode === 'clear') {
    for (let y = y0; y <= y1; y++) {
      const dy = y - cy;
      for (let x = x0; x <= x1; x++) {
        const w = brushWeight(x - cx, dy, rad, hard, profile) * op;
        if (w > 0) raw[y * W + x] *= 1 - w;
      }
    }
    return;
  }

  if (mode === 'blur') {
    const k = blurReach(rad), bw = x1 - x0 + 1;
    const mean = boxMeans((i) => raw[i], 1, W, H, x0, y0, x1, y1, k);
    for (let y = y0; y <= y1; y++) {
      const dy = y - cy;
      for (let x = x0; x <= x1; x++) {
        const w = brushWeight(x - cx, dy, rad, hard, profile) * op;
        if (w <= 0) continue;
        raw[y * W + x] = raw[y * W + x] * (1 - w) + mean[(y - y0) * bw + (x - x0)] * w;
      }
    }
    return;
  }
}

/**
 * How far the Blur brush averages: a quarter of its radius (at least 1 px), so a bigger brush blurs wider (Fred,
 * 2026-12-24: "Blur isnt strong enough"; it was each pixel and its 8 neighbours at any size). Passes still add up.
 */
export function blurReach(radius) { return Math.max(1, Math.round(radius / 4)); }

/**
 * The mean over a (2k + 1)-square around each pixel of the box x0..x1 by y0..y1 (the square cut at the picture's edges), of
 * `ch` channels read by `at(index)` (index = pixel * ch + channel), taken before any of them changes. Summed-area table over
 * the box grown by k. Returns Float32Array(boxW * boxH * ch).
 */
function boxMeans(at, ch, W, H, x0, y0, x1, y1, k) {
  const ax = Math.max(0, x0 - k), ay = Math.max(0, y0 - k), bx = Math.min(W - 1, x1 + k), by = Math.min(H - 1, y1 + k);
  const sw = bx - ax + 2, sh = by - ay + 2, sat = new Float64Array(sw * sh * ch);
  for (let y = ay; y <= by; y++) {
    const r = (y - ay + 1) * sw, rp = (y - ay) * sw;
    for (let c = 0; c < ch; c++) {
      let run = 0;
      for (let x = ax; x <= bx; x++) {
        run += at((y * W + x) * ch + c);
        const j = r + (x - ax + 1);
        sat[j * ch + c] = sat[(rp + (x - ax + 1)) * ch + c] + run;
      }
    }
  }
  const bw = x1 - x0 + 1, out = new Float32Array(bw * (y1 - y0 + 1) * ch);
  for (let y = y0; y <= y1; y++) {
    const qy0 = Math.max(ay, y - k) - ay, qy1 = Math.min(by, y + k) - ay + 1;
    for (let x = x0; x <= x1; x++) {
      const qx0 = Math.max(ax, x - k) - ax, qx1 = Math.min(bx, x + k) - ax + 1, n = (qy1 - qy0) * (qx1 - qx0);
      for (let c = 0; c < ch; c++) {
        const v = sat[(qy1 * sw + qx1) * ch + c] - sat[(qy0 * sw + qx1) * ch + c] - sat[(qy1 * sw + qx0) * ch + c] + sat[(qy0 * sw + qx0) * ch + c];
        out[((y - y0) * bw + (x - x0)) * ch + c] = v / n;
      }
    }
  }
  return out;
}

/**
 * Apply a circular brush dab onto an RGBA Uint8ClampedArray photo (`origRgba` optional for 'restore').
 * `mode`: 'paint' (brighten) and 'burn' (darken) move RGB by opacity * BRUSH_STROKE_FRACTION * 255 from the `stroke` start
 * values (no `stroke`: this dab is a stroke of its own); 'blur', 'erase' (alpha -> 0), 'restore' (restore origRgba + alpha 255).
 */
export function applyPhotoBrushDab(rgba, origRgba, W, H, cx, cy, { mode = 'paint', radius = 12, hardness = 0.7, opacity = 0.4, stroke = null, profile = DEFAULT_PROFILE } = {}) {
  if (mode === 'paint' || mode === 'burn') {
    strokeDab(stroke || beginBrushStroke(), rgba, W, H, cx, cy, { radius, hardness, opacity, profile }, mode === 'burn' ? -1 : 1, 4, 3, 255, null);
    return;
  }
  const rad = Math.max(1, Number(radius) || 12);
  const hard = Math.max(0, Math.min(1, Number(hardness) ?? 0.7));
  const op = Math.max(0.01, Math.min(1, Number(opacity) ?? 0.4));
  const x0 = Math.max(0, Math.floor(cx - rad)), x1 = Math.min(W - 1, Math.ceil(cx + rad));
  const y0 = Math.max(0, Math.floor(cy - rad)), y1 = Math.min(H - 1, Math.ceil(cy + rad));

  if (mode === 'blur') {
    const bw = x1 - x0 + 1, mean = boxMeans((i) => rgba[(i / 3 | 0) * 4 + (i % 3)], 3, W, H, x0, y0, x1, y1, blurReach(rad));
    for (let y = y0; y <= y1; y++) {
      const dy = y - cy;
      for (let x = x0; x <= x1; x++) {
        const w = brushWeight(x - cx, dy, rad, hard, profile) * op;
        if (w <= 0) continue;
        const p = (y * W + x) * 4, m = ((y - y0) * bw + (x - x0)) * 3;
        for (let c = 0; c < 3; c++) rgba[p + c] = Math.round(rgba[p + c] * (1 - w) + mean[m + c] * w);
      }
    }
    return;
  }

  for (let y = y0; y <= y1; y++) {
    const dy = y - cy;
    for (let x = x0; x <= x1; x++) {
      const w = brushWeight(x - cx, dy, rad, hard, profile) * op;
      if (w <= 0) continue;
      const p = (y * W + x) * 4;
      if (mode === 'erase') {
        rgba[p + 3] = Math.round(rgba[p + 3] * (1 - w));
      } else if (mode === 'restore') {
        if (origRgba) {
          rgba[p] = Math.round(rgba[p] * (1 - w) + origRgba[p] * w);
          rgba[p + 1] = Math.round(rgba[p + 1] * (1 - w) + origRgba[p + 1] * w);
          rgba[p + 2] = Math.round(rgba[p + 2] * (1 - w) + origRgba[p + 2] * w);
          rgba[p + 3] = Math.round(rgba[p + 3] * (1 - w) + origRgba[p + 3] * w);
        } else {
          rgba[p + 3] = Math.round(rgba[p + 3] * (1 - w) + 255 * w);
        }
      }
    }
  }
}

/**
 * Contiguous flood-fill ("Magic Eraser") on an RGBA photo starting at `(sx, sy)`, setting `alpha = 0`
 * for 4-connected pixels within Euclidean RGB `tolerance`. Returns number of erased pixels.
 */
export function applyMagicErase(rgba, W, H, sx, sy, tolerance = 32) {
  const x0 = Math.max(0, Math.min(W - 1, Math.round(sx)));
  const y0 = Math.max(0, Math.min(H - 1, Math.round(sy)));
  const seedP = (y0 * W + x0) * 4;
  if (rgba[seedP + 3] === 0) return 0;
  const r0 = rgba[seedP], g0 = rgba[seedP + 1], b0 = rgba[seedP + 2];
  const tol2 = Math.max(1, Number(tolerance) || 32) ** 2 * 3;
  const visited = new Uint8Array(W * H);
  const queue = new Int32Array(W * H);
  let head = 0, tail = 0, erased = 0;
  const start = y0 * W + x0;
  visited[start] = 1;
  queue[tail++] = start;
  while (head < tail) {
    const idx = queue[head++];
    const p = idx * 4;
    if (rgba[p + 3] === 0) continue;
    const dr = rgba[p] - r0, dg = rgba[p + 1] - g0, db = rgba[p + 2] - b0;
    if (dr * dr + dg * dg + db * db > tol2) continue;
    rgba[p + 3] = 0;
    erased++;
    const x = idx % W, y = (idx - x) / W;
    if (x > 0 && !visited[idx - 1]) { visited[idx - 1] = 1; queue[tail++] = idx - 1; }
    if (x + 1 < W && !visited[idx + 1]) { visited[idx + 1] = 1; queue[tail++] = idx + 1; }
    if (y > 0 && !visited[idx - W]) { visited[idx - W] = 1; queue[tail++] = idx - W; }
    if (y + 1 < H && !visited[idx + W]) { visited[idx + W] = 1; queue[tail++] = idx + W; }
  }
  return erased;
}

/** Encode Float32Array triangles (9 floats/tri) as a standard binary STL Uint8Array. */
export function trisToBinaryStl(tris, label = 'HeightMap Studio') {
  const count = Math.floor(tris.length / 9);
  const buf = new ArrayBuffer(84 + count * 50);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  const hdr = new TextEncoder().encode(String(label).slice(0, 79));
  bytes.set(hdr, 0);
  view.setUint32(80, count, true);
  let off = 84;
  for (let i = 0; i < count; i++) {
    const b = i * 9;
    const ax = tris[b], ay = tris[b + 1], az = tris[b + 2];
    const bx = tris[b + 3], by = tris[b + 4], bz = tris[b + 5];
    const cx = tris[b + 6], cy = tris[b + 7], cz = tris[b + 8];
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-12) { nx /= len; ny /= len; nz /= len; } else { nx = 0; ny = 0; nz = 1; }
    view.setFloat32(off, nx, true); view.setFloat32(off + 4, ny, true); view.setFloat32(off + 8, nz, true);
    view.setFloat32(off + 12, ax, true); view.setFloat32(off + 16, ay, true); view.setFloat32(off + 20, az, true);
    view.setFloat32(off + 24, bx, true); view.setFloat32(off + 28, by, true); view.setFloat32(off + 32, bz, true);
    view.setFloat32(off + 36, cx, true); view.setFloat32(off + 40, cy, true); view.setFloat32(off + 44, cz, true);
    view.setUint16(off + 48, 0, true);
    off += 50;
  }
  return bytes;
}

/**
 * Why STEP cannot export these settings, in plain words for the STEP button ('' = it can). The STEP model is ONE smooth
 * surface over the whole picture with 4 side walls; it cannot leave out the 0 areas, so a solid at base 0 ("zero is
 * nothing") has no STEP form.
 */
export function stepBlockReason(opts = {}) {
  return zeroIsEmpty(opts)
    ? 'STEP needs a base above 0. At base 0 nothing is left where the relief is 0, and the STEP model cannot leave those areas out. Use STL, or set a base above 0.'
    : '';
}

/**
 * Encode processed heightmap grid as an ISO-10303-21 (STEP AP214) smooth NURBS model.
 * - `solid = true`: `MANIFOLD_SOLID_BREP` (`CLOSED_SHELL`) with NURBS top, flat `PLANE` back at `z = 0`, and 4 ruled B-spline sidewalls.
 * - `solid = false`: `MANIFOLD_SURFACE_SHAPE_REPRESENTATION` (`OPEN_SHELL`) with the NURBS top surface only.
 * Throws with stepBlockReason() for settings STEP cannot represent (a solid at base 0).
 */
export function heightmapToStep(raw, srcW, srcH, opts = {}) {
  const { widthMm = 120, depthMm = 12, baseMm = 0, solid = true, maxSide = 64, label = 'HeightMapRelief' } = opts;
  const blocked = stepBlockReason({ solid, baseMm });
  if (blocked) throw new Error(blocked);
  const { W, H, data } = processDepthGrid(raw, srcW, srcH, { ...opts, maxSide: Math.max(4, Math.min(96, maxSide)) }); // every relief option
  const { wMm, hMm, zMm } = reliefSizeMm(srcW, srcH, { widthMm, depthMm });
  const isSolid = solid !== false;
  const bMm = isSolid ? Math.max(0, Number(baseMm) || 0) : 0; // > 0 for a solid (checked above): walls never have zero height
  const uDeg = Math.min(3, W - 1);
  const vDeg = Math.min(3, H - 1);

  const fmt = (n) => (Math.abs(n) < 1e-9 ? 0 : n).toFixed(4).replace(/(\.\d*?)0+$/, '$1');
  const clampedKnots = (n, deg) => {
    const distinct = n - deg + 1;
    const mults = new Array(distinct).fill(1);
    mults[0] = deg + 1;
    mults[distinct - 1] = deg + 1;
    const knots = [];
    for (let k = 0; k < distinct; k++) knots.push(fmt(k / Math.max(1, distinct - 1)));
    return { mults: mults.join(','), knots: knots.join(',') };
  };

  const lines = [];
  let eid = 1;
  const add = (expr) => { const id = eid++; lines.push(`#${id}=${expr};`); return `#${id}`; };
  const safeName = String(label || 'HeightMapRelief').replace(/'/g, "''").slice(0, 64);

  const appCtx = add("APPLICATION_CONTEXT('automotive design')");
  add(`APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,${appCtx})`);
  const prodCtx = add(`PRODUCT_CONTEXT('',#1,'mechanical')`);
  const prod = add(`PRODUCT('${safeName}','${safeName}','',(${prodCtx}))`);
  const pdf = add(`PRODUCT_DEFINITION_FORMATION('','',${prod})`);
  const pdc = add(`PRODUCT_DEFINITION_CONTEXT('part definition',${appCtx},'design')`);
  const pd = add(`PRODUCT_DEFINITION('design','',${pdf},${pdc})`);
  const pds = add(`PRODUCT_DEFINITION_SHAPE('','',${pd})`);

  const lenU = add('(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.))');
  const angU = add('(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.))');
  const solU = add('(NAMED_UNIT(*)SOLID_ANGLE_UNIT()SI_UNIT($,.STERADIAN.))');
  const unc = add(`UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(0.01),${lenU},'distance_accuracy_value','Maximum model space distance')`);
  const ctx = add(`(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((${unc}))GLOBAL_UNIT_ASSIGNED_CONTEXT((${lenU},${angU},${solU}))REPRESENTATION_CONTEXT('Context #1','3D Context'))`);

  const origin = add("CARTESIAN_POINT('',(0.,0.,0.))");
  const zDir = add("DIRECTION('',(0.,0.,1.))");
  const xDir = add("DIRECTION('',(1.,0.,0.))");
  const axis = add(`AXIS2_PLACEMENT_3D('',#${origin.slice(1)},${zDir},${xDir})`);

  // Top control points: outer u = 0..W-1 (+X), inner v = 0..H-1 (+Y from bottom to top)
  const cpGrid = Array.from({ length: W }, (_, i) => {
    const x = fmt((i / (W - 1)) * wMm);
    return Array.from({ length: H }, (_, j) => {
      const y = fmt((j / (H - 1)) * hMm);
      const rowFromTop = H - 1 - j;
      const z = fmt(bMm + data[rowFromTop * W + i] * zMm);
      return add(`CARTESIAN_POINT('',(${x},${y},${z}))`);
    });
  });

  const uk = clampedKnots(W, uDeg);
  const vk = clampedKnots(H, vDeg);
  const cpRowsStr = cpGrid.map((col) => `(${col.join(',')})`).join(',');
  const surfTop = add(`B_SPLINE_SURFACE_WITH_KNOTS('',${uDeg},${vDeg},(${cpRowsStr}),.UNSPECIFIED.,.F.,.F.,.F.,(${uk.mults}),(${vk.mults}),(${uk.knots}),(${vk.knots}),.UNSPECIFIED.)`);

  const vt00 = add(`VERTEX_POINT('',${cpGrid[0][0]})`);
  const vt10 = add(`VERTEX_POINT('',${cpGrid[W - 1][0]})`);
  const vt11 = add(`VERTEX_POINT('',${cpGrid[W - 1][H - 1]})`);
  const vt01 = add(`VERTEX_POINT('',${cpGrid[0][H - 1]})`);

  const topBotPts = cpGrid.map((c) => c[0]);
  const topRightPts = cpGrid[W - 1];
  const topTopPts = cpGrid.map((c) => c[H - 1]);
  const topLeftPts = cpGrid[0];

  const cBot = add(`B_SPLINE_CURVE_WITH_KNOTS('',${uDeg},(${topBotPts.join(',')}),.UNSPECIFIED.,.F.,.F.,(${uk.mults}),(${uk.knots}),.UNSPECIFIED.)`);
  const cRight = add(`B_SPLINE_CURVE_WITH_KNOTS('',${vDeg},(${topRightPts.join(',')}),.UNSPECIFIED.,.F.,.F.,(${vk.mults}),(${vk.knots}),.UNSPECIFIED.)`);
  const cTop = add(`B_SPLINE_CURVE_WITH_KNOTS('',${uDeg},(${topTopPts.join(',')}),.UNSPECIFIED.,.F.,.F.,(${uk.mults}),(${uk.knots}),.UNSPECIFIED.)`);
  const cLeft = add(`B_SPLINE_CURVE_WITH_KNOTS('',${vDeg},(${topLeftPts.join(',')}),.UNSPECIFIED.,.F.,.F.,(${vk.mults}),(${vk.knots}),.UNSPECIFIED.)`);

  const etBot = add(`EDGE_CURVE('',#${vt00.slice(1)},#${vt10.slice(1)},${cBot},.T.)`);
  const etRight = add(`EDGE_CURVE('',#${vt10.slice(1)},#${vt11.slice(1)},${cRight},.T.)`);
  const etTop = add(`EDGE_CURVE('',#${vt01.slice(1)},#${vt11.slice(1)},${cTop},.T.)`);
  const etLeft = add(`EDGE_CURVE('',#${vt00.slice(1)},#${vt01.slice(1)},${cLeft},.T.)`);

  const makeFace = (surf, edgesAndSense) => {
    const oes = edgesAndSense.map(([e, sense]) => add(`ORIENTED_EDGE('',*,*,${e},${sense ? '.T.' : '.F.'})`));
    const loop = add(`EDGE_LOOP('',(${oes.join(',')}))`);
    const bound = add(`FACE_OUTER_BOUND('',#${loop.slice(1)},.T.)`);
    return add(`ADVANCED_FACE('',(${bound}),${surf},.T.)`);
  };

  const fTop = makeFace(surfTop, [[etBot, true], [etRight, true], [etTop, false], [etLeft, false]]);

  let rep;
  if (isSolid) {
    const mkLine = (pA, pB, dx, dy, dz) => {
      const dir = add(`DIRECTION('',(${dx},${dy},${dz}))`);
      const vec = add(`VECTOR('',#${dir.slice(1)},1.)`);
      return add(`LINE('',#${pA.slice(1)},${vec})`);
    };
    const botX = Array.from({ length: W }, (_, i) => fmt((i / (W - 1)) * wMm));
    const botY = Array.from({ length: H }, (_, j) => fmt((j / (H - 1)) * hMm));
    const botBotPts = botX.map((x) => add(`CARTESIAN_POINT('',(${x},0.,0.))`));
    const botTopPts = botX.map((x) => add(`CARTESIAN_POINT('',(${x},${fmt(hMm)},0.))`));
    const botRightPts = botY.map((y) => add(`CARTESIAN_POINT('',(${fmt(wMm)},${y},0.))`));
    const botLeftPts = botY.map((y) => add(`CARTESIAN_POINT('',(0.,${y},0.))`));

    const vb00 = add(`VERTEX_POINT('',${botBotPts[0]})`);
    const vb10 = add(`VERTEX_POINT('',${botBotPts[W - 1]})`);
    const vb11 = add(`VERTEX_POINT('',${botTopPts[W - 1]})`);
    const vb01 = add(`VERTEX_POINT('',${botTopPts[0]})`);

    const ebBot = add(`EDGE_CURVE('',#${vb00.slice(1)},#${vb10.slice(1)},${mkLine(botBotPts[0], botBotPts[W - 1], '1.', '0.', '0.')},.T.)`);
    const ebRight = add(`EDGE_CURVE('',#${vb10.slice(1)},#${vb11.slice(1)},${mkLine(botRightPts[0], botRightPts[H - 1], '0.', '1.', '0.')},.T.)`);
    const ebTop = add(`EDGE_CURVE('',#${vb01.slice(1)},#${vb11.slice(1)},${mkLine(botTopPts[0], botTopPts[W - 1], '1.', '0.', '0.')},.T.)`);
    const ebLeft = add(`EDGE_CURVE('',#${vb00.slice(1)},#${vb01.slice(1)},${mkLine(botLeftPts[0], botLeftPts[H - 1], '0.', '1.', '0.')},.T.)`);

    const ev00 = add(`EDGE_CURVE('',#${vb00.slice(1)},#${vt00.slice(1)},${mkLine(botBotPts[0], cpGrid[0][0], '0.', '0.', '1.')},.T.)`);
    const ev10 = add(`EDGE_CURVE('',#${vb10.slice(1)},#${vt10.slice(1)},${mkLine(botBotPts[W - 1], cpGrid[W - 1][0], '0.', '0.', '1.')},.T.)`);
    const ev11 = add(`EDGE_CURVE('',#${vb11.slice(1)},#${vt11.slice(1)},${mkLine(botTopPts[W - 1], cpGrid[W - 1][H - 1], '0.', '0.', '1.')},.T.)`);
    const ev01 = add(`EDGE_CURVE('',#${vb01.slice(1)},#${vt01.slice(1)},${mkLine(botTopPts[0], cpGrid[0][H - 1], '0.', '0.', '1.')},.T.)`);

    const zNeg = add("DIRECTION('',(0.,0.,-1.))");
    const botAxis = add(`AXIS2_PLACEMENT_3D('',#${origin.slice(1)},${zNeg},${xDir})`);
    const surfBot = add(`PLANE('',#${botAxis.slice(1)})`);
    const fBot = makeFace(surfBot, [[ebLeft, true], [ebTop, true], [ebRight, false], [ebBot, false]]);

    const mkWallSurf = (botPts, topPts, deg, k) => {
      const pairs = botPts.map((bp, idx) => `(${bp},${topPts[idx]})`).join(',');
      return add(`B_SPLINE_SURFACE_WITH_KNOTS('',${deg},1,(${pairs}),.UNSPECIFIED.,.F.,.F.,.F.,(${k.mults}),(2,2),(${k.knots}),(0.,1.),.UNSPECIFIED.)`);
    };

    const sFront = mkWallSurf(botBotPts, topBotPts, uDeg, uk);
    const sRight = mkWallSurf(botRightPts, topRightPts, vDeg, vk);
    const sBack = mkWallSurf([...botTopPts].reverse(), [...topTopPts].reverse(), uDeg, uk);
    const sLeft = mkWallSurf([...botLeftPts].reverse(), [...topLeftPts].reverse(), vDeg, vk);

    const fFront = makeFace(sFront, [[ebBot, true], [ev10, true], [etBot, false], [ev00, false]]);
    const fRight = makeFace(sRight, [[ebRight, true], [ev11, true], [etRight, false], [ev10, false]]);
    const fBack = makeFace(sBack, [[ebTop, false], [ev01, true], [etTop, true], [ev11, false]]);
    const fLeft = makeFace(sLeft, [[ebLeft, false], [ev00, true], [etLeft, true], [ev01, false]]);

    const shell = add(`CLOSED_SHELL('',(${fTop},${fBot},${fFront},${fRight},${fBack},${fLeft}))`);
    const solidEnt = add(`MANIFOLD_SOLID_BREP('${safeName}',${shell})`);
    rep = add(`ADVANCED_BREP_SHAPE_REPRESENTATION('',(${solidEnt},${axis}),${ctx})`);
  } else {
    const shell = add(`OPEN_SHELL('',(${fTop}))`);
    const model = add(`SHELL_BASED_SURFACE_MODEL('',(${shell}))`);
    rep = add(`MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(${model},${axis}),${ctx})`);
  }
  add(`SHAPE_DEFINITION_REPRESENTATION(${pds},${rep})`);

  const ts = new Date().toISOString().slice(0, 19);
  return [
    'ISO-10303-21;',
    'HEADER;',
    "FILE_DESCRIPTION(('HeightMap Studio NURBS Relief'),'2;1');",
    `FILE_NAME('${safeName}.step','${ts}',('HeightMap Studio'),('HeightMap Studio'),'HeightMap Studio','','');`,
    "FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));",
    'ENDSEC;',
    'DATA;',
    ...lines,
    'ENDSEC;',
    'END-ISO-10303-21;',
    '',
  ].join('\n');
}

function fft1d(re, im, invert = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((2 * Math.PI) / len) * (invert ? 1 : -1);
    const wLenRe = Math.cos(ang), wLenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1, wIm = 0;
      const half = len >> 1;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j], uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe; im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe; im[i + j + half] = uIm - vIm;
        const nxtRe = wRe * wLenRe - wIm * wLenIm;
        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nxtRe;
      }
    }
  }
  if (invert) {
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
}

function fft2dSquare(re, im, M, invert = false) {
  const rowRe = new Float32Array(M), rowIm = new Float32Array(M);
  for (let y = 0; y < M; y++) {
    const off = y * M;
    for (let x = 0; x < M; x++) { rowRe[x] = re[off + x]; rowIm[x] = im[off + x]; }
    fft1d(rowRe, rowIm, invert);
    for (let x = 0; x < M; x++) { re[off + x] = rowRe[x]; im[off + x] = rowIm[x]; }
  }
  for (let x = 0; x < M; x++) {
    for (let y = 0; y < M; y++) { rowRe[y] = re[y * M + x]; rowIm[y] = im[y * M + x]; }
    fft1d(rowRe, rowIm, invert);
    for (let y = 0; y < M; y++) { re[y * M + x] = rowRe[y]; im[y * M + x] = rowIm[y]; }
  }
}

/**
 * Frankot-Chellappa: integrate a gradient field (`p` = dz/dx, `q` = dz/dy, Float32Array W*H) into heights (Float32Array W*H,
 * arbitrary offset). The field is zero-padded (not mirrored) to a power-of-2 square for the 2D FFT, so it wraps around there.
 */
function integrateGradients(p, q, W, H) {
  let M = 1;
  while (M < Math.max(W, H)) M <<= 1;
  const pRe = new Float32Array(M * M), pIm = new Float32Array(M * M);
  const qRe = new Float32Array(M * M), qIm = new Float32Array(M * M);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      pRe[y * M + x] = p[y * W + x];
      qRe[y * M + x] = q[y * W + x];
    }
  }
  fft2dSquare(pRe, pIm, M, false);
  fft2dSquare(qRe, qIm, M, false);

  const zRe = new Float32Array(M * M), zIm = new Float32Array(M * M);
  for (let v = 0; v < M; v++) {
    const wy = ((v <= M / 2 ? v : v - M) * 2 * Math.PI) / M;
    for (let u = 0; u < M; u++) {
      const wx = ((u <= M / 2 ? u : u - M) * 2 * Math.PI) / M;
      const denom = wx * wx + wy * wy;
      if (denom < 1e-12) continue;
      const idx = v * M + u;
      // Z = (-j*wx*P - j*wy*Q) / (wx^2 + wy^2) -> Re(Z) = (wx*Im(P) + wy*Im(Q))/denom, Im(Z) = (-wx*Re(P) - wy*Re(Q))/denom
      zRe[idx] = (wx * pIm[idx] + wy * qIm[idx]) / denom;
      zIm[idx] = (-wx * pRe[idx] - wy * qRe[idx]) / denom;
    }
  }
  fft2dSquare(zRe, zIm, M, true);
  const z = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) z[y * W + x] = zRe[y * M + x];
  return z;
}

/**
 * Align `target` luma to `ref` luma via edge-magnitude 2D FFT cross-correlation (illumination-invariant)
 * plus a local ±2 px refinement, returning a shifted Float32Array of size `W * H`.
 */
function alignLumaByEdges(ref, target, W, H) {
  const S = 128;
  const edgeGrid = (buf) => {
    const small = new Float32Array(S * S);
    for (let y = 0; y < S; y++) {
      const sy = Math.min(H - 1, Math.round((y / (S - 1)) * (H - 1)));
      for (let x = 0; x < S; x++) {
        const sx = Math.min(W - 1, Math.round((x / (S - 1)) * (W - 1)));
        small[y * S + x] = buf[sy * W + sx];
      }
    }
    const edge = new Float32Array(S * S);
    let mean = 0;
    for (let y = 1; y < S - 1; y++) {
      for (let x = 1; x < S - 1; x++) {
        const gx = small[y * S + x + 1] - small[y * S + x - 1];
        const gy = small[(y + 1) * S + x] - small[(y - 1) * S + x];
        const m = Math.hypot(gx, gy);
        edge[y * S + x] = m;
        mean += m;
      }
    }
    mean /= S * S;
    for (let i = 0; i < edge.length; i++) edge[i] -= mean;
    return edge;
  };

  const rRe = edgeGrid(ref), rIm = new Float32Array(S * S);
  const tRe = edgeGrid(target), tIm = new Float32Array(S * S);
  fft2dSquare(rRe, rIm, S, false);
  fft2dSquare(tRe, tIm, S, false);

  const cRe = new Float32Array(S * S), cIm = new Float32Array(S * S);
  for (let i = 0; i < S * S; i++) {
    // R = F(ref) * conj(F(target))
    const re = rRe[i] * tRe[i] + rIm[i] * tIm[i];
    const im = rIm[i] * tRe[i] - rRe[i] * tIm[i];
    const mag = Math.hypot(re, im) + 1e-6;
    cRe[i] = re / mag;
    cIm[i] = im / mag;
  }
  fft2dSquare(cRe, cIm, S, true);

  const maxShift = Math.floor(S * 0.22);
  let bestDx = 0, bestDy = 0, bestVal = -Infinity;
  for (let dy = -maxShift; dy <= maxShift; dy++) {
    const yy = (dy + S) % S;
    for (let dx = -maxShift; dx <= maxShift; dx++) {
      const xx = (dx + S) % S;
      const v = cRe[yy * S + xx];
      if (v > bestVal) { bestVal = v; bestDx = dx; bestDy = dy; }
    }
  }

  let shiftX = Math.round((bestDx * (W - 1)) / (S - 1));
  let shiftY = Math.round((bestDy * (H - 1)) / (S - 1));

  // Local ±2 px refinement on full-res edge magnitudes (sampled every 2 px for speed)
  const gradAt = (buf, x, y) => {
    if (x <= 0 || x >= W - 1 || y <= 0 || y >= H - 1) return 0;
    return Math.hypot(buf[y * W + x + 1] - buf[y * W + x - 1], buf[(y + 1) * W + x] - buf[(y - 1) * W + x]);
  };
  let bestRefScore = -Infinity, refX = shiftX, refY = shiftY;
  for (let oy = -2; oy <= 2; oy++) {
    for (let ox = -2; ox <= 2; ox++) {
      const sx = shiftX + ox, sy = shiftY + oy;
      let score = 0;
      for (let y = 4; y < H - 4; y += 2) {
        const ty = y - sy;
        if (ty <= 1 || ty >= H - 2) continue;
        for (let x = 4; x < W - 4; x += 2) {
          const tx = x - sx;
          if (tx <= 1 || tx >= W - 2) continue;
          score += gradAt(ref, x, y) * gradAt(target, tx, ty);
        }
      }
      if (score > bestRefScore) { bestRefScore = score; refX = sx; refY = sy; }
    }
  }

  if (refX === 0 && refY === 0) return target;
  const out = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const ty = Math.max(0, Math.min(H - 1, y - refY));
    for (let x = 0; x < W; x++) {
      const tx = Math.max(0, Math.min(W - 1, x - refX));
      out[y * W + x] = target[ty * W + tx];
    }
  }
  return out;
}

/**
 * Compute normalized `[0..1]` heightmap from 4 aligned RGBA images lit from `[left, right, top, bottom]`.
 * Uses exposure-normalized 4-light photometric stereo + Frankot-Chellappa FFT integration.
 */
export function photometricStereoDepth(rgbaList, W, H, lightElevDeg = 45) {
  if (!Array.isArray(rgbaList) || rgbaList.length !== 4) {
    throw new Error('Photometric stereo requires 4 RGBA frames: [left, right, top, bottom]');
  }
  const N = W * H;
  const lumas = rgbaList.map((rgba) => {
    const l = new Float32Array(N);
    let sum = 0;
    for (let i = 0; i < N; i++) {
      const p = i * 4;
      const v = (0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]) / 255;
      l[i] = v;
      sum += v;
    }
    const mean = sum / Math.max(1, N);
    if (mean > 1e-4) {
      const s = 0.5 / mean;
      for (let i = 0; i < N; i++) l[i] *= s;
    }
    return l;
  });

  let hasAlpha = false;
  const mask = new Uint8Array(N);
  const first = rgbaList[0];
  for (let i = 0; i < N; i++) {
    if (first[i * 4 + 3] >= 128) mask[i] = 1;
    else { mask[i] = 0; hasAlpha = true; }
  }

  const elev = (Math.max(15, Math.min(75, Number(lightElevDeg) || 45)) * Math.PI) / 180;
  const cEl = Math.cos(elev), sEl = Math.sin(elev);
  const iL = lumas[0];
  const iR = alignLumaByEdges(iL, lumas[1], W, H);
  const iT = alignLumaByEdges(iL, lumas[2], W, H);
  const iB = alignLumaByEdges(iL, lumas[3], W, H);

  // Surface gradients from the normals, integrated by FFT (masked-out pixels have zero gradient)
  const p = new Float32Array(N), q = new Float32Array(N);
  for (let idx = 0; idx < N; idx++) {
    if (hasAlpha && !mask[idx]) continue;
    const gx = (iR[idx] - iL[idx]) / (2 * cEl);
    const gy = (iT[idx] - iB[idx]) / (2 * cEl);
    const gz = Math.max(0.05, (iL[idx] + iR[idx] + iT[idx] + iB[idx]) / (4 * sEl));
    const len = Math.hypot(gx, gy, gz) || 1;
    const nx = gx / len, ny = gy / len, nz = Math.max(0.2, gz / len);
    p[idx] = -nx / nz;
    q[idx] = ny / nz;
  }
  const z = integrateGradients(p, q, W, H);

  const raw = new Float32Array(N);
  let mn = Infinity, mx = -Infinity;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = y * W + x;
      if (hasAlpha && !mask[idx]) continue;
      const val = z[idx];
      raw[idx] = val;
      if (val < mn) mn = val;
      if (val > mx) mx = val;
    }
  }
  const span = mx - mn > 1e-6 ? mx - mn : 1;
  for (let i = 0; i < N; i++) {
    raw[i] = (hasAlpha && !mask[i]) ? 0 : (raw[i] - mn) / span;
  }
  return { W, H, data: raw, mask: hasAlpha ? mask : null, hasAlpha };
}

/** The box blur radius Texture Relief levels the lighting with (about 5% of the longer side); also photoDetailLayer's low-pass. */
const shadingBlurRadius = (W, H) => Math.max(4, Math.min(28, Math.round(Math.max(W, H) * 0.05)));

/** Separable box blur of `src` (W x H) with radius `rad`; the window shrinks at the borders. Returns a new array. */
function boxBlur(src, W, H, rad) {
  const N = W * H, tmp = new Float32Array(N), low = new Float32Array(N);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    let sum = 0, cnt = 0;
    for (let x = 0; x <= Math.min(W - 1, rad); x++) { sum += src[row + x]; cnt++; }
    for (let x = 0; x < W; x++) {
      tmp[row + x] = sum / cnt;
      const addX = x + rad + 1, remX = x - rad;
      if (addX < W) { sum += src[row + addX]; cnt++; }
      if (remX >= 0) { sum -= src[row + remX]; cnt--; }
    }
  }
  for (let x = 0; x < W; x++) {
    let sum = 0, cnt = 0;
    for (let y = 0; y <= Math.min(H - 1, rad); y++) { sum += tmp[y * W + x]; cnt++; }
    for (let y = 0; y < H; y++) {
      low[y * W + x] = sum / cnt;
      const addY = y + rad + 1, remY = y - rad;
      if (addY < H) { sum += tmp[addY * W + x]; cnt++; }
      if (remY >= 0) { sum -= tmp[remY * W + x]; cnt--; }
    }
  }
  return low;
}

/** Photo texture contrast at which Detail is at full strength: the high-pass of the luminance (0..1) has this standard deviation. */
export const DETAIL_REF_CONTRAST = 0.1;
/** Standard deviation of the detail layer, in depth ranges, at Detail 100% for a photo at DETAIL_REF_CONTRAST or more (peaks about +-0.12 of the range). */
export const DETAIL_STD = 0.03;

/**
 * The photo's fine detail for processDepthGrid's `detail`: Texture Relief's shading height (textureShadingDepth) of the photo
 * luminance `luma` (0..255, W x H) minus its own low-pass (a box blur of shadingBlurRadius, over the photo's pixels only).
 * textureShadingDepth normalises its height, so the layer is then scaled to the photo's real texture contrast: its standard
 * deviation is DETAIL_STD x min(1, s / DETAIL_REF_CONTRAST), s = the standard deviation of the luminance's own high-pass (the
 * same box blur). A soft photo adds little; a strongly textured one about +-0.12 of the depth range at Detail 100%.
 * `mask` (0 = outside a cut-out photo) gives 0 there.
 */
export function photoDetailLayer(luma, W, H, mask = null) {
  const N = W * H, rgba = new Uint8ClampedArray(N * 4);
  for (let i = 0; i < N; i++) {
    rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = luma[i];
    rgba[i * 4 + 3] = mask && !mask[i] ? 0 : 255;
  }
  const shade = textureShadingDepth(rgba, W, H).data; // 0 outside the mask
  const inside = Float32Array.from({ length: N }, (_, i) => (mask && !mask[i] ? 0 : 1));
  const rad = shadingBlurRadius(W, H), share = boxBlur(inside, W, H, rad);
  const highPass = (v) => { const low = boxBlur(Float32Array.from(v, (x, i) => x * inside[i]), W, H, rad); return Float32Array.from(v, (x, i) => (inside[i] ? x - low[i] / share[i] : 0)); };
  const std = (v) => { let n = 0, s1 = 0, s2 = 0; for (let i = 0; i < N; i++) if (inside[i]) { n++; s1 += v[i]; s2 += v[i] * v[i]; } return n ? Math.sqrt(Math.max(0, s2 / n - (s1 / n) ** 2)) : 0; };
  const layer = highPass(shade), layerStd = std(layer);
  const contrast = std(highPass(Float32Array.from(luma, (v) => v / 255)));
  const k = layerStd > 0 ? (DETAIL_STD * Math.min(1, contrast / DETAIL_REF_CONTRAST)) / layerStd : 0; // a flat photo has no detail
  for (let i = 0; i < N; i++) layer[i] *= k;
  return layer;
}

/**
 * Single-image Texture / Shading-to-Height relief (for stone, brick, wood grain, bark, fabric).
 * Levels uneven lighting, integrates shading gradients via 2D FFT, and blends fine crevice detail.
 */
export function textureShadingDepth(rgba, W, H, { detailWeight = 0.3 } = {}) {
  const N = W * H;
  const luma = new Float32Array(N);
  const mask = new Uint8Array(N);
  let hasAlpha = false;
  for (let i = 0; i < N; i++) {
    const p = i * 4;
    if (rgba[p + 3] >= 128) mask[i] = 1;
    else { mask[i] = 0; hasAlpha = true; }
    luma[i] = (0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]) / 255;
  }

  // Separable box blur (~20 px radius) to remove large-scale lighting gradient
  const low = boxBlur(luma, W, H, shadingBlurRadius(W, H));

  const hp = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    hp[i] = (hasAlpha && !mask[i]) ? 0.5 : Math.max(0, Math.min(1, luma[i] - low[i] + 0.5));
  }

  const p = new Float32Array(N), q = new Float32Array(N);
  for (let y = 0; y < H; y++) {
    const ym = y > 0 ? y - 1 : 0, yp = y + 1 < H ? y + 1 : H - 1;
    for (let x = 0; x < W; x++) {
      if (hasAlpha && !mask[y * W + x]) continue;
      const xm = x > 0 ? x - 1 : 0, xp = x + 1 < W ? x + 1 : W - 1;
      p[y * W + x] = (hp[y * W + xp] - hp[y * W + xm]) * 0.5;
      q[y * W + x] = (hp[yp * W + x] - hp[ym * W + x]) * 0.5;
    }
  }
  const z = integrateGradients(p, q, W, H);

  let zMn = Infinity, zMx = -Infinity;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = y * W + x;
      if (hasAlpha && !mask[idx]) continue;
      const val = z[idx];
      if (val < zMn) zMn = val;
      if (val > zMx) zMx = val;
    }
  }
  const zSpan = zMx - zMn > 1e-6 ? zMx - zMn : 1;
  const dw = Math.max(0, Math.min(0.6, Number(detailWeight) ?? 0.3));
  const raw = new Float32Array(N);
  let mn = Infinity, mx = -Infinity;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = y * W + x;
      if (hasAlpha && !mask[idx]) continue;
      const nz = (z[idx] - zMn) / zSpan;
      const val = (1 - dw) * nz + dw * hp[idx];
      raw[idx] = val;
      if (val < mn) mn = val;
      if (val > mx) mx = val;
    }
  }
  const span = mx - mn > 1e-6 ? mx - mn : 1;
  for (let i = 0; i < N; i++) {
    raw[i] = (hasAlpha && !mask[i]) ? 0 : (raw[i] - mn) / span;
  }
  return { W, H, data: raw, mask: hasAlpha ? mask : null, hasAlpha };
}

/** Apply brightness (-100..100) and contrast (0.2..2.5) from `srcRgba` into `dstRgba`, preserving alpha. */
export function adjustPhotoTone(srcRgba, dstRgba, brightness = 0, contrast = 1) {
  const b = (Number(brightness) || 0) * 2.55;
  const c = Math.max(0.2, Math.min(2.5, Number(contrast) || 1));
  const clamp = (v) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));
  for (let i = 0; i < srcRgba.length; i += 4) {
    dstRgba[i] = clamp((srcRgba[i] - 128) * c + 128 + b);
    dstRgba[i + 1] = clamp((srcRgba[i + 1] - 128) * c + 128 + b);
    dstRgba[i + 2] = clamp((srcRgba[i + 2] - 128) * c + 128 + b);
    dstRgba[i + 3] = srcRgba[i + 3];
  }
}

/** Rotate 90° CW (`rotate90`) or flip horizontally (`fliph`) an RGBA buffer, returning `{ rgba, W, H }`. */
export function transformPhotoRgba(srcRgba, W, H, op = 'rotate90') {
  if (op === 'fliph') {
    const out = new Uint8ClampedArray(srcRgba.length);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const sp = (y * W + x) * 4, dp = (y * W + (W - 1 - x)) * 4;
        out[dp] = srcRgba[sp]; out[dp + 1] = srcRgba[sp + 1]; out[dp + 2] = srcRgba[sp + 2]; out[dp + 3] = srcRgba[sp + 3];
      }
    }
    return { rgba: out, W, H };
  }
  const out = new Uint8ClampedArray(srcRgba.length);
  const nW = H, nH = W;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const sp = (y * W + x) * 4, nx = H - 1 - y, ny = x, dp = (ny * nW + nx) * 4;
      out[dp] = srcRgba[sp]; out[dp + 1] = srcRgba[sp + 1]; out[dp + 2] = srcRgba[sp + 2]; out[dp + 3] = srcRgba[sp + 3];
    }
  }
  return { rgba: out, W: nW, H: nH };
}
