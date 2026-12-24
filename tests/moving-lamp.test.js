// tests/moving-lamp.test.js — Photos with a moving lamp (src/moving-lamp.js), on synthetic photos with a known answer.
import assert from 'node:assert/strict';
import { alignPhotos, applyH, inv3, mul3, warp, blur, similarityFrom2 } from '../src/moving-lamp.js';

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
  return (lx, ly, lz) => {
    const img = new Float32Array(N), L = Math.hypot(lx, ly, lz);
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const i = y * W + x, p = (z[i + 1] - z[i - 1]) / 2, q = (z[i + W] - z[i - W]) / 2;
      const shade = Math.max(0, (-p * lx - q * ly + lz) / (L * Math.hypot(p, q, 1)));
      const fall = 1 + 0.35 * ((x / W - 0.5) * lx / L + (y / H - 0.5) * ly / L);
      img[i] = Math.max(0.002, albedo[i] * (0.04 + shade) * fall);
    }
    return img;
  };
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

console.log(`moving-lamp.test: ${checks} checks passed`);
