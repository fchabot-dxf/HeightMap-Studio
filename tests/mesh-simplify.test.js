// tests/mesh-simplify.test.js — Simplify mesh (src/mesh-simplify.js via heightmapToMesh's simplifyMm): the simplified
// top stays within the tolerance of the full top (measured by sampling), shrinks flat reliefs, and is off by default.
import assert from 'node:assert/strict';
import { heightmapToMesh, trisToBinaryStl } from '../src/heightmap.js';

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; console.log(`ok - ${m}`); };

const make = (W, H, f) => { const r = new Float32Array(W * H); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) r[y * W + x] = f(x, y); return r; };
let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const W = 160, H = 120;
const reliefs = {
  dome: make(W, H, (x, y) => { const r2 = ((x - 80) / 65) ** 2 + ((y - 60) / 50) ** 2; return r2 < 1 ? Math.sqrt(1 - r2) : 0; }),
  noisy: make(W, H, () => 0.3 + 0.4 * rnd()),
  text: make(W, H, (x, y) => ((Math.floor(x / 11) % 3 !== 2) && (Math.floor(y / 15) % 2 === 0) && (x % 11 < 7 || y % 15 < 3) ? 1 : 0.15)),
};

/** Largest |simplified top - full top| over many points of every upward face of `simp` (the top; walls are vertical, the back faces down). */
function maxDeviation(simp, full) {
  const { W: gw, H: gh, data } = full, wMm = full.widthMm, hMm = full.heightMm;
  const zAt = (x, y) => { // the full top at (x, y) mm: the grid triangles (00, 01, 11) and (00, 11, 10)
    const gx = Math.min(gw - 1 - 1e-9, Math.max(0, (x / wMm) * (gw - 1))), gy = Math.min(gh - 1 - 1e-9, Math.max(0, ((hMm - y) / hMm) * (gh - 1)));
    const i = Math.floor(gx), j = Math.floor(gy), fx = gx - i, fy = gy - j;
    const z = (a, b) => full.baseMm + data[b * gw + a] * full.depthMm;
    return fy >= fx ? z(i, j) + fy * (z(i, j + 1) - z(i, j)) + fx * (z(i + 1, j + 1) - z(i, j + 1))
      : z(i, j) + fx * (z(i + 1, j) - z(i, j)) + fy * (z(i + 1, j + 1) - z(i + 1, j));
  };
  const t = simp.tris;
  let worst = 0, samples = 0;
  for (let o = 0; o < t.length; o += 9) {
    const ux = t[o + 3] - t[o], uy = t[o + 4] - t[o + 1], wx = t[o + 6] - t[o], wy = t[o + 7] - t[o + 1];
    if (!(ux * wy - uy * wx > 1e-12)) continue; // not an upward face
    const pts = [[1 / 3, 1 / 3], [0.5, 0], [0, 0.5], [0.5, 0.5]];
    for (let k = 0; k < 24; k++) { let a = rnd(), b = rnd(); if (a + b > 1) { a = 1 - a; b = 1 - b; } pts.push([a, b]); }
    for (const [a, b] of pts) {
      const x = t[o] + a * ux + b * wx, y = t[o + 1] + a * uy + b * wy, z = t[o + 2] + a * (t[o + 5] - t[o + 2]) + b * (t[o + 8] - t[o + 2]);
      worst = Math.max(worst, Math.abs(z - zAt(x, y)));
      samples++;
    }
  }
  return { worst, samples };
}

const tol = 0.02;
for (const [name, raw] of Object.entries(reliefs)) {
  for (const [mode, extra] of [['solid base 2', { baseMm: 2 }], ['base 0', { baseMm: 0 }], ['surface', { solid: false }]]) {
    const opts = { widthMm: 60, depthMm: 6, maxSide: W, smooth: 0, cutoff: 0, ...extra };
    const full = heightmapToMesh(raw, W, H, opts);
    const simp = heightmapToMesh(raw, W, H, { ...opts, simplifyMm: tol });
    const { worst, samples } = maxDeviation(simp, full);
    const a = full.tris.length / 9, b = simp.tris.length / 9;
    ok(worst <= tol + 1e-6 && b <= a, `${name}, ${mode}: ${a} -> ${b} triangles, max deviation ${worst.toFixed(4)} mm <= ${tol} mm over ${samples} sample points`);
  }
}
{
  const opts = { widthMm: 60, depthMm: 6, baseMm: 2, maxSide: W, smooth: 0, cutoff: 0 };
  const size = (name, s) => trisToBinaryStl(heightmapToMesh(reliefs[name], W, H, { ...opts, simplifyMm: s }).tris).byteLength;
  ok(size('text', tol) < 0.1 * size('text', 0) && size('dome', tol) < 0.5 * size('dome', 0),
    `flat and gently curved reliefs shrink: text ${size('text', 0)} -> ${size('text', tol)} bytes, dome ${size('dome', 0)} -> ${size('dome', tol)} bytes`);
  const looser = heightmapToMesh(reliefs.dome, W, H, { ...opts, simplifyMm: 0.2 }).tris.length;
  ok(looser < heightmapToMesh(reliefs.dome, W, H, { ...opts, simplifyMm: tol }).tris.length, 'a larger tolerance merges more');
  const off = trisToBinaryStl(heightmapToMesh(reliefs.dome, W, H, { ...opts, simplifyMm: 0 }).tris);
  const none = trisToBinaryStl(heightmapToMesh(reliefs.dome, W, H, opts).tris);
  ok(Buffer.from(off).equals(Buffer.from(none)), 'simplifyMm 0 is the full mesh, byte for byte');
}
{
  const seen = [];
  heightmapToMesh(reliefs.dome, W, H, { widthMm: 60, depthMm: 6, baseMm: 2, maxSide: W, smooth: 0, cutoff: 0, simplifyMm: tol, onSimplifyProgress: (pass, f) => seen.push([pass, f]) });
  const passes = Math.max(...seen.map(([p]) => p));
  const inOrder = seen.every(([p, f], k) => f >= 0 && f < 1 && (k === 0 || p > seen[k - 1][0] || f > seen[k - 1][1]));
  ok(seen[0][0] === 1 && seen[0][1] === 0 && passes > 1 && inOrder, `progress: ${seen.length} reports over ${passes} passes, each pass counting up from 0`);
}
console.log(`mesh-simplify.test: ${checks} checks passed`);
