// tests/moving-lamp.test.js — Photos with a moving lamp (src/moving-lamp.js), on synthetic photos with a known answer.
import assert from 'node:assert/strict';
import { alignPhotos, applyH, inv3, mul3, warp, blur, similarityFrom2, movingLampDepth, integrateSlopes } from '../src/moving-lamp.js';

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; console.log(`ok - ${m}`); };

// A seeded random source, so the test is the same every run.
let seed = 12345;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

/**
 * A relief on a wall, W x H: wood-grain texture (albedo) on a raised piece in the middle, a plain wall around it, and a
 * height field (bumps) whose shading changes with the lamp. photo(lamp) gives the luminance seen with the lamp at
 * direction (lx, ly, lz), plus the lamp's falloff across the frame (brighter towards where the lamp is).
 */
function scene(W, H) {
  const N = W * H, noise = new Float32Array(N);
  for (let i = 0; i < N; i++) noise[i] = rnd();
  const grain = blur(noise, W, H, 1.2);
  const z = new Float32Array(N), albedo = new Float32Array(N);
  const bumps = Array.from({ length: 14 }, () => [W * (0.25 + 0.5 * rnd()), H * (0.3 + 0.4 * rnd()), 8 + 18 * rnd(), (rnd() - 0.3) * 14]);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, inPiece = Math.abs(x - W / 2) < W * 0.33 && Math.abs(y - H / 2) < H * 0.22;
    let h = inPiece ? 6 : 0;
    if (inPiece) for (const [bx, by, r, a] of bumps) h += a * Math.exp(-((x - bx) ** 2 + (y - by) ** 2) / (2 * r * r));
    z[i] = h;
    albedo[i] = inPiece ? 0.45 + 0.9 * (grain[i] - 0.5) * 2.2 : 0.8 + 0.1 * (grain[i] - 0.5);
  }
  const photo = (lx, ly, lz) => {
    const img = new Float32Array(N), L = Math.hypot(lx, ly, lz);
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const i = y * W + x, p = (z[i + 1] - z[i - 1]) / 2, q = (z[i + W] - z[i - W]) / 2;
      const shade = Math.max(0, (-p * lx - q * ly + lz) / (L * Math.hypot(p, q, 1)));
      const fall = 1 + 0.35 * ((x / W - 0.5) * lx / L + (y / H - 0.5) * ly / L);
      img[i] = Math.max(0.002, albedo[i] * (0.04 + shade) * fall);
    }
    return img;
  };
  photo.z = z; photo.albedo = albedo;
  return photo;
}

// Alignment: six hand-held photos (each shifted up to ~25 px, turned up to 1.5 deg, zoomed up to 5 %, a little perspective),
// the lamp in a different place for each. alignPhotos must find where each photo's pixels came from to well under a pixel.
{
  const W = 320, H = 400, photoOf = scene(W, H);
  const lamps = [[0.2, -0.3, 1], [-1, 0.2, 0.8], [1, 0.4, 0.6], [0.1, 1, 0.7], [-0.4, -1, 0.9], [0.8, -0.8, 0.5]];
  const truth = lamps.map((_, j) => {
    if (j === 0) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const a = (rnd() - 0.5) * 3 * Math.PI / 180, z = 1 + (rnd() - 0.5) * 0.1, c = [W / 2, H / 2];
    const S = [z * Math.cos(a), -z * Math.sin(a), 0, z * Math.sin(a), z * Math.cos(a), 0, (rnd() - 0.5) * 4e-5, (rnd() - 0.5) * 4e-5, 1];
    const T = [1, 0, c[0] + (rnd() - 0.5) * 50, 0, 1, c[1] + (rnd() - 0.5) * 50, 0, 0, 1], Tc = [1, 0, -c[0], 0, 1, -c[1], 0, 0, 1];
    return mul3(T, mul3(S, Tc)); // scene (= photo 0) pixel -> photo j pixel
  });
  // photo j at u shows the scene at truth_j^-1 u; outside the scene: the wall's mean
  const photos = lamps.map((l, j) => warp(photoOf(...l), W, H, inv3(truth[j])).map((v) => (Number.isNaN(v) ? 0.6 : v)));
  const region = new Uint8Array(W * H);
  for (let y = Math.round(H * 0.3); y < Math.round(H * 0.7); y++) for (let x = Math.round(W * 0.2); x < Math.round(W * 0.8); x++) region[y * W + x] = 1;
  const t0 = performance.now();
  const al = alignPhotos(photos, W, H, { region });
  const ms = performance.now() - t0;
  // the frame is photo `ref`: homs[j] should be truth_j truth_ref^-1; compare where the piece's corners land
  const corners = [[W * 0.2, H * 0.3], [W * 0.8, H * 0.3], [W * 0.2, H * 0.7], [W * 0.8, H * 0.7]];
  let worst = 0;
  for (let j = 0; j < photos.length; j++) {
    const want = mul3(truth[j], inv3(truth[al.ref]));
    for (const [x, y] of corners) {
      const [ax, ay] = applyH(al.homs[j], x, y), [bx, by] = applyH(want, x, y);
      worst = Math.max(worst, Math.hypot(ax - bx, ay - by));
    }
  }
  ok(worst < 0.5, `six photos, each lit from elsewhere: aligned to ${worst.toFixed(2)} px at the piece's corners (${(ms / 1000).toFixed(1)} s for ${W} x ${H})`);
  ok(al.score.every((s) => s > 0.3), `every photo matched along its chain (scores ${al.score.map((s) => s.toFixed(2)).join(' ')})`);
}

// The two-mark rough fit: a similarity taking two points onto two others, exactly.
{
  const S = similarityFrom2([10, 20], [110, 40], [15, 18], [113, 60]);
  const [x0, y0] = applyH(S, 10, 20), [x1, y1] = applyH(S, 110, 40);
  ok(Math.hypot(x0 - 15, y0 - 18) < 1e-9 && Math.hypot(x1 - 113, y1 - 60) < 1e-9 && Math.abs(S[0] - S[4]) < 1e-12 && Math.abs(S[1] + S[3]) < 1e-12,
    'two marks give the similarity that takes them onto the reference marks');
}

// Correlation of a and b over the pixels `idx`, after taking the best plane out of each (the solve leaves no tilt, and
// its depth unit is arbitrary: the app sets the depth).
function planeCorr(a, b, W, idx) {
  const fit = (v) => {
    const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], r = [0, 0, 0];
    for (const i of idx) { const f = [1, i % W, (i / W) | 0]; for (let u = 0; u < 3; u++) { r[u] += f[u] * v[i]; for (let w = 0; w < 3; w++) A[u][w] += f[u] * f[w]; } }
    const M = A.map((row, k) => [...row, r[k]]);
    for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) if (k !== c) { const g = M[k][c] / M[c][c]; for (let w = c; w < 4; w++) M[k][w] -= g * M[c][w]; }
    const c = M.map((row, k) => row[3] / row[k]);
    return idx.map((i) => v[i] - c[0] - c[1] * (i % W) - c[2] * ((i / W) | 0));
  };
  const x = fit(a), y = fit(b);
  let sx = 0, sy = 0, sxy = 0;
  for (let k = 0; k < x.length; k++) { sx += x[k] ** 2; sy += y[k] ** 2; sxy += x[k] * y[k]; }
  return sxy / Math.sqrt(sx * sy);
}

// Heights from slopes: a known surface's own slopes (inside a mask with a hole) give the surface back.
{
  const W = 120, H = 90, z = new Float32Array(W * H), mask = new Uint8Array(W * H), p = new Float32Array(W * H), q = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    z[i] = 8 * Math.exp(-((x - 40) ** 2 + (y - 45) ** 2) / 300) - 5 * Math.exp(-((x - 85) ** 2 + (y - 40) ** 2) / 150) + 0.05 * x;
    mask[i] = x > 4 && y > 4 && x < W - 5 && y < H - 5 && Math.hypot(x - 62, y - 70) > 8 ? 1 : 0;
    p[i] = 8 * Math.exp(-((x - 40) ** 2 + (y - 45) ** 2) / 300) * (-2 * (x - 40) / 300) - 5 * Math.exp(-((x - 85) ** 2 + (y - 40) ** 2) / 150) * (-2 * (x - 85) / 150) + 0.05;
    q[i] = 8 * Math.exp(-((x - 40) ** 2 + (y - 45) ** 2) / 300) * (-2 * (y - 45) / 300) - 5 * Math.exp(-((x - 85) ** 2 + (y - 40) ** 2) / 150) * (-2 * (y - 40) / 150);
  }
  const zr = integrateSlopes(p, q, new Float32Array(W * H).fill(1), W, H, mask);
  const idx = []; for (let i = 0; i < W * H; i++) if (mask[i]) idx.push(i);
  let worst = 0; const off = zr[idx[0]] - z[idx[0]];
  for (const i of idx) worst = Math.max(worst, Math.abs(zr[i] - off - z[i]));
  ok(worst < 0.05 && zr.every((v, i) => mask[i] || v === 0), `a surface's own slopes integrate back to it (worst ${worst.toFixed(3)} of a 13 high range; 0 outside the mask)`);
}

// Moving lamp: eight photos of the relief, each lit from elsewhere with its falloff, the lamps unknown. From a rough prior
// (the true heights blurred, flattened, tilted: what the AI gives at best) the heights must come out much closer to the
// truth than the prior, and the lamps on the right sides.
{
  const W = 240, H = 300, photoOf = scene(W, H), z = photoOf.z;
  const lamps = [[0.2, -0.3, 1], [-1, 0.2, 0.8], [1, 0.4, 0.6], [0.1, 1, 0.7], [-0.4, -1, 0.9], [0.8, -0.8, 0.5], [-0.9, 0.9, 0.6], [0.5, 0.1, 1.2]];
  const photos = lamps.map((l) => photoOf(...l));
  // the piece's inside (its edges are a 6 high cliff the slopes can't see across)
  const idx = [];
  for (let i = 0; i < W * H; i++) { const x = i % W, y = (i / W) | 0; if (Math.abs(x - W / 2) < W * 0.33 - 4 && Math.abs(y - H / 2) < H * 0.22 - 4) idx.push(i); }
  for (const [sigma, want, warpIt] of [[12, 0.97, false], [20, 0.95, false], [12, 0.97, true]]) {
    const soft = blur(z, W, H, sigma);
    const prior = soft.map((v, i) => (warpIt ? Math.exp(0.25 * v) : 0.3 * v) + 0.004 * (i % W));
    const t0 = performance.now();
    const r = movingLampDepth(photos, W, H, { prior });
    const ms = performance.now() - t0, cp = planeCorr(prior, z, W, idx), cr = planeCorr(r.z, z, W, idx);
    ok(cr > want && cr > cp, `prior blurred ${sigma} px${warpIt ? ', heights bent (exp)' : ''}: heights at ${cr.toFixed(3)} to the truth (prior ${cp.toFixed(3)}; ${(ms / 1000).toFixed(1)} s for ${W} x ${H} x ${photos.length})`);
    const sides = lamps.every((l, j) => Math.abs(l[0]) < 0.5 || Math.sign(r.lampDir[j][0]) === Math.sign(l[0])) && lamps.every((l, j) => Math.abs(l[1]) < 0.5 || Math.sign(r.lampDir[j][1]) === Math.sign(l[1]));
    ok(sides, '... every lamp found on its side (left / right, up / down)');
  }
  // the lamps given (a person's arrows): only their strengths and falloffs are fitted
  const r = movingLampDepth(photos, W, H, { prior: blur(z, W, H, 20), lampDirs: lamps });
  const c = planeCorr(r.z, z, W, idx);
  ok(c > 0.97, `lamp directions given: heights at ${c.toFixed(3)} to the truth`);
}

console.log(`moving-lamp.test: ${checks} checks passed`);
