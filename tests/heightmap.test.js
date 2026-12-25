// tests/heightmap.test.js — Unit tests for HeightMap Studio core mesh & binary STL export.
import assert from 'node:assert/strict';
import { processDepthGrid, gridSideForWidth, heightmapToMesh, trisToBinaryStl, heightmapToStep, stepBlockReason, photometricStereoDepth, textureShadingDepth, adjustPhotoTone, transformPhotoRgba, applyBrushDab, applyPhotoBrushDab, applyMagicErase, beginBrushStroke, brushStrokeTo, BRUSH_STROKE_FRACTION, rotateHeightField, heightCurveFn, midtonesForOldContrast, depthRealismFn, REALISM_GUARD, photoDetailLayer, DETAIL_STD, reliefHeightMap, tuneCurveFn, curveFromOldTune, STRAIGHT_CURVE, blurReach } from '../src/heightmap.js';

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };

const W = 40, H = 30;
const raw = new Float32Array(W * H);
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const dx = (x - W / 2) / 10, dy = (y - H / 2) / 10;
    const r2 = dx * dx + dy * dy;
    raw[y * W + x] = r2 < 1 ? 0.1 + 0.9 * Math.sqrt(1 - r2) : 0.1;
  }
}

ok(gridSideForWidth(100, W, H, 3) === 300, '3 px/mm on 100 mm -> 300 px');
ok(gridSideForWidth(100, W, H, 5, 500) === 500, '5 px/mm on 100 mm -> 500 px on PC');
ok(gridSideForWidth(20, W, H, 1.5) === 96, 'clamped to 96 px min');

const proc = processDepthGrid(raw, W, H, { cutoff: 0.2, smooth: 1 });
ok(proc.data[0] === 0, 'cutoff clears background');
ok(proc.data[Math.floor(H / 2) * W + Math.floor(W / 2)] > 0.8, 'center dome preserved');

const sunk = processDepthGrid(raw, W, H, { cutoff: 0, sink: 0.3, smooth: 0 });
ok(sunk.data[0] === 0 && Math.abs(sunk.data[Math.floor(H / 2) * W + Math.floor(W / 2)] - 0.7) < 0.02, 'sink cuts from bottom without rescaling peak back to 1');

const boosted = processDepthGrid(raw, W, H, { cutoff: 0.1, contrast: 2.0, smooth: 0 });
ok(boosted.data[Math.floor(H / 2) * W + Math.floor(W / 2)] === 1 && boosted.data[0] === 0, 'contrast=2.0 keeps the 0 floor and the top');

// Height curve (HM-D 2): Midtones (gamma) and Contrast (S-curve) keep both ends, are strictly increasing, never plateau.
{
  let worst = '';
  for (const midtones of [-100, -50, -5, 0, 5, 50, 100]) for (const contrast of [0.5, 1, 1.05, 2, 3]) {
    const f = heightCurveFn({ midtones, contrast });
    if (f(0) !== 0 || f(1) !== 1) worst += ` ends(${midtones},${contrast})`;
    let prev = -1, minStep = Infinity;
    for (let k = 0; k <= 4000; k++) { const v = f(k / 4000); minStep = Math.min(minStep, v - prev); prev = v; }
    if (!(minStep > 0)) worst += ` flat(${midtones},${contrast}: step ${minStep})`;
  }
  ok(worst === '', `height curve at 35 settings: ends fixed, strictly increasing on 4001 samples (no plateau)${worst}`);
  const id = heightCurveFn();
  ok([0, 0.1, 0.37, 0.5, 0.999, 1].every((t) => id(t) === t), 'Midtones 0, Contrast 100%: the curve is t itself');
  const lift = heightCurveFn({ midtones: 50 }), s2 = heightCurveFn({ contrast: 2 });
  ok(lift(0.5) > 0.6 && heightCurveFn({ midtones: -50 })(0.5) < 0.4 && s2(0.25) < 0.25 && s2(0.75) > 0.75 && Math.abs(s2(0.5) - 0.5) < 1e-12,
    `Midtones +50 lifts the middle (0.5 -> ${lift(0.5).toFixed(3)}); Contrast 200% is an S about 0.5 (0.25 -> ${s2(0.25).toFixed(3)}, 0.75 -> ${s2(0.75).toFixed(3)})`);
  ok(midtonesForOldContrast(1) === 0 && midtonesForOldContrast(1.5) === 50 && midtonesForOldContrast(2) === 80 && midtonesForOldContrast(3) === 100,
    'old linear Contrast maps to the nearest Midtones: 100% -> 0, 150% -> +50, 200% -> +80, 300% -> +100');
  const peaks = processDepthGrid(raw, W, H, { cutoff: 0, smooth: 0, contrast: 3, midtones: 100 });
  let ones = 0;
  for (const v of peaks.data) if (v === 1) ones++;
  ok(ones === 1, `strongest Contrast and Midtones still leave one top point, no flattened peak (${ones} pixel at 1)`);
}

// Depth realism (HM-D 3): from the AI's nearness toward heights that follow the real distance; ends fixed, increasing, finite.
{
  let bad = '';
  for (const amount of [0.05, 0.25, 0.5, 1]) {
    const f = depthRealismFn(amount);
    if (Math.abs(f(0)) > 1e-12 || Math.abs(f(1) - 1) > 1e-12) bad += ` ends(${amount}: ${f(0)}, ${f(1)})`;
    let prev = -Infinity;
    for (let k = 0; k <= 4000; k++) { const v = f(k / 4000); if (!Number.isFinite(v)) bad += ` nonfinite(${amount}@${k})`; if (!(v > prev)) bad += ` notIncreasing(${amount}@${k})`; prev = v; }
  }
  ok(bad === '' && depthRealismFn(0) === null, `Depth realism 5..100%: ends fixed, strictly increasing and finite on 4001 samples; 0% does nothing${bad}`);
  const full = depthRealismFn(1), half = depthRealismFn(0.5), d = (n) => 1 / (n + REALISM_GUARD);
  ok(Math.abs(full(0.5) - (d(0) - d(0.5)) / (d(0) - d(1))) < 1e-12 && Math.abs(half(0.3) - (0.3 + full(0.3)) / 2) < 1e-12,
    `100% follows the distance 1 / (nearness + ${REALISM_GUARD}) (nearness 0.5 -> ${full(0.5).toFixed(3)}), 50% is half way`);
  const RW = 101, ramp = Float32Array.from({ length: RW * 2 }, (_, k) => (k % RW) / (RW - 1));
  const asIs = processDepthGrid(ramp, RW, 2, { smooth: 0, maxSide: 200 }), real = processDepthGrid(ramp, RW, 2, { smooth: 0, maxSide: 200, realism: 1 });
  const inv = processDepthGrid(ramp, RW, 2, { smooth: 0, maxSide: 200, realism: 1, invert: true });
  ok(asIs.data[25] === 0.25 && Math.abs(real.data[25] - full(0.25)) < 1e-6 && Math.abs(inv.data[25] - (1 - full(0.25))) < 1e-6,
    `on a nearness ramp: 0.25 stays 0.25 at 0%, becomes ${real.data[25].toFixed(3)} at 100%; with Invert it is 1 minus that (${inv.data[25].toFixed(3)}): the nearness is made real first`);
}

// Edge keep (HM-D 4): the guided filter keeps a depth step that lines up with a photo edge and smooths noise where the photo is flat.
{
  const EW = 120, EH = 60;
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) - 0.5;
  const depth = new Float32Array(EW * EH), photo = new Uint8Array(EW * EH);
  for (let j = 0; j < EH; j++) for (let i = 0; i < EW; i++) { depth[j * EW + i] = (i >= 60 ? 0.7 : 0.3) + 0.1 * rnd(); photo[j * EW + i] = i >= 60 ? 200 : 50; }
  const measure = (o) => {
    const out = processDepthGrid(depth, EW, EH, { cutoff: 0, maxSide: 200, ...o }).data;
    let l = 0, r = 0, jump = 0, rows = 0;
    for (let j = 5; j < EH - 5; j++) { rows++; jump += out[j * EW + 60] - out[j * EW + 59]; for (let i = 10; i < 50; i++) l += out[j * EW + i]; for (let i = 70; i < 110; i++) r += out[j * EW + i]; }
    l /= rows * 40; r /= rows * 40;
    let v = 0;
    for (let j = 5; j < EH - 5; j++) for (let i = 10; i < 50; i++) v += (out[j * EW + i] - l) ** 2;
    return { edge: jump / rows / (r - l), noise: Math.sqrt(v / (rows * 40)) / (r - l) };
  };
  const none = measure({ smooth: 0 }), plain = measure({ smooth: 4 }), kept = measure({ smooth: 4, edgeKeep: 1, guide: photo });
  ok(kept.edge > 0.9 && none.noise / kept.noise > 4 && plain.edge < 0.5,
    `Edge keep 100% (Smoothing 4): ${(kept.edge * 100).toFixed(1)}% of the step stays in one pixel (plain blur ${(plain.edge * 100).toFixed(1)}%), flat noise down ${(none.noise / kept.noise).toFixed(1)}x (needs 4x)`);
  ok(processDepthGrid(depth, EW, EH, { smooth: 2, edgeKeep: 0, guide: photo }).data.every((v, i) => v === processDepthGrid(depth, EW, EH, { smooth: 2 }).data[i]),
    'Edge keep 0% is the plain Smoothing, guide or not');
  let threw = '';
  try { processDepthGrid(depth, EW, EH, { smooth: 2, edgeKeep: 1, guide: new Uint8Array(10) }); } catch (err) { threw = err.message; }
  ok(/guide is 10 pixels/.test(threw), `a guide of the wrong size is refused: "${threw}"`);
}

// Detail (HM-D 5): the photo's fine detail rides on the AI's large shape. A dome in mid-height (one pixel at 0 and one at 1 set
// the range) under a photo of a lighting ramp plus an 8 px checker texture: 0% changes nothing; 100% adds the texture
// (bright = up) and leaves the dome's 16 px block means where nothing reached the floor or the top.
{
  const DW = 128, DH = 96, N = DW * DH, xs = (i) => i % DW, ys = (i) => Math.floor(i / DW);
  const tex = (i) => Math.sin((2 * Math.PI * xs(i)) / 8) * Math.sin((2 * Math.PI * ys(i)) / 8);
  const dome = (i) => Math.max(0, 1 - Math.hypot(xs(i) - 64, ys(i) - 48) / 60);
  const depth = Float32Array.from({ length: N }, (_, i) => (i === 0 ? 0 : i === N - 1 ? 1 : 0.4 + 0.2 * dome(i)));
  const photo = Uint8Array.from({ length: N }, (_, i) => 60 + xs(i) + 25 * tex(i));
  const layer = photoDetailLayer(photo, DW, DH), o = { maxSide: 128 };
  const base = processDepthGrid(depth, DW, DH, o).data;
  ok(processDepthGrid(depth, DW, DH, { ...o, detail: 0, detailLayer: layer }).data.every((v, i) => v === base[i]), 'Detail 0% leaves the depth unchanged');
  const full = processDepthGrid(depth, DW, DH, { ...o, detail: 1, detailLayer: layer }).data;
  let st = 0, ss = 0, tt = 0, worst = 0, blocksIn = 0;
  for (let i = 0; i < N; i++) { const d = full[i] - base[i]; st += d * tex(i); ss += d * d; tt += tex(i) * tex(i); }
  for (let by = 0; by < DH / 16; by++) for (let bx = 0; bx < DW / 16; bx++) {
    let a = 0, b = 0, inside = true;
    for (let y = by * 16; y < by * 16 + 16; y++) for (let x = bx * 16; x < bx * 16 + 16; x++) { const i = y * DW + x; a += base[i]; b += full[i]; if (full[i] <= 0 || full[i] >= 1) inside = false; }
    if (inside) { blocksIn++; worst = Math.max(worst, Math.abs(a - b) / 256); }
  }
  const corr = st / Math.sqrt(ss * tt);
  ok(corr > 0.9, `Detail 100% adds the photo's texture: correlation ${corr.toFixed(3)} (needs 0.9)`);
  ok(blocksIn >= 40 && worst < 0.01, `Detail 100% keeps the large shape: ${blocksIn} blocks clear of the floor and top, worst block mean change ${worst.toFixed(4)} (needs < 0.01)`);
  // The layer follows the photo's real texture contrast: a soft texture adds little, a strong one at most about +-0.12.
  const sized = (amp) => { const l = photoDetailLayer(Uint8Array.from({ length: N }, (_, i) => 128 + amp * tex(i)), DW, DH); let s2 = 0, peak = 0; for (const v of l) { s2 += v * v; peak = Math.max(peak, Math.abs(v)); } return { std: Math.sqrt(s2 / N), peak }; };
  const soft = sized(4), strong = sized(60), flat = sized(0);
  ok(flat.peak === 0 && soft.std < strong.std / 4 && Math.abs(strong.std - DETAIL_STD) < 0.002 && strong.peak <= 0.12,
    `layer size: flat photo peak ${flat.peak}; texture +-4: std ${soft.std.toFixed(4)}; texture +-60: std ${strong.std.toFixed(4)}, peak ${strong.peak.toFixed(4)} (DETAIL_STD ${DETAIL_STD}, peak <= 0.12)`);
  let threw = '';
  try { processDepthGrid(depth, DW, DH, { detail: 0.5, detailLayer: new Float32Array(10) }); } catch (err) { threw = err.message; }
  ok(/detail layer is 10 pixels/.test(threw), `a detail layer of the wrong size is refused: "${threw}"`);
}

// Photo tone & rotate/flip helpers
const tSrc = new Uint8ClampedArray([100, 150, 200, 255, 50, 100, 150, 128]);
const tDst = new Uint8ClampedArray(tSrc.length);
adjustPhotoTone(tSrc, tDst, 0, 1.5);
ok(tDst[0] < 100 && tDst[2] > 200 && tDst[3] === 255 && tDst[7] === 128, 'adjustPhotoTone applies contrast and preserves alpha');
const rot = transformPhotoRgba(tSrc, 2, 1, 'rotate90');
ok(rot.W === 1 && rot.H === 2 && rot.rgba[0] === 100 && rot.rgba[4] === 50, 'rotate90 swaps dimensions and rotates pixels');

const mask = new Uint8Array(W * H);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) mask[y * W + x] = (x >= 10 && x <= 30 && y >= 5 && y <= 25) ? 1 : 0;
const masked = processDepthGrid(raw, W, H, { cutoff: 0, smooth: 1, invert: true, mask });
ok(masked.data[0] === 0, 'transparent mask stays 0 even with invert + smooth');

const { tris, widthMm, heightMm, depthMm } = heightmapToMesh(raw, W, H, { widthMm: 80, depthMm: 10, cutoff: 0.2, smooth: 1 });
ok(Math.abs(widthMm - 80) < 1e-6 && Math.abs(heightMm - 60) < 1e-6 && Math.abs(depthMm - 10) < 1e-6, 'exact physical mm');
const stl = trisToBinaryStl(tris, 'test-mitten');
const view = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
const triCount = view.getUint32(80, true);
ok(triCount === tris.length / 9 && stl.byteLength === 84 + triCount * 50, `valid binary STL (${triCount} tris, ${stl.byteLength} bytes)`);

const surf = heightmapToMesh(raw, W, H, { widthMm: 80, depthMm: 10, solid: false, baseMm: 5 });
ok(surf.tris.length / 9 === (surf.W - 1) * (surf.H - 1) * 2, 'surface-only emits only top triangles without sidewalls/back');
ok(surf.baseMm === 0, 'surface-only ignores baseMm');

const slab = heightmapToMesh(raw, W, H, { widthMm: 80, depthMm: 10, solid: true, baseMm: 4 });
let minZ = Infinity, maxZ = -Infinity;
for (let i = 2; i < slab.tris.length; i += 3) {
  if (slab.tris[i] < minZ) minZ = slab.tris[i];
  if (slab.tris[i] > maxZ) maxZ = slab.tris[i];
}
ok(Math.abs(minZ) < 1e-6 && Math.abs(maxZ - 14) < 1e-4, 'solid slab spans z=0 flat back up to baseMm + depthMm');

const cutHole = heightmapToMesh(raw, W, H, { widthMm: 80, depthMm: 10, cutoff: 0.2, holes: true, baseMm: 2 });
ok(cutHole.tris.length > 0 && cutHole.tris.length < slab.tris.length, 'holes=true omits 0-height background cells and reduces triangle count');

// Watertight solid STL: probe metrics over solid/holes x base 0/1/2 x sink 0/0.5 x height patterns.
// Vertices are merged by position (as a slicer does), so coincident vertices count as one.
function meshMetrics(t) {
  const key = (o) => `${t[o].toFixed(5)},${t[o + 1].toFixed(5)},${t[o + 2].toFixed(5)}`;
  const n = t.length / 9;
  const dir = new Map(), link = new Map();
  let degenerateTris = 0, topFacesOnFloor = 0, signedVolume = 0;
  for (let f = 0; f < n; f++) {
    const o = f * 9;
    const v = [key(o), key(o + 3), key(o + 6)];
    const ux = t[o + 3] - t[o], uy = t[o + 4] - t[o + 1], uz = t[o + 5] - t[o + 2];
    const wx = t[o + 6] - t[o], wy = t[o + 7] - t[o + 1], wz = t[o + 8] - t[o + 2];
    const cx = uy * wz - uz * wy, cy = uz * wx - ux * wz, cz = ux * wy - uy * wx;
    if (v[0] === v[1] || v[1] === v[2] || v[0] === v[2] || Math.hypot(cx, cy, cz) < 1e-9) degenerateTris++;
    if (cz > 1e-12 && Math.abs(t[o + 2]) < 1e-6 && Math.abs(t[o + 5]) < 1e-6 && Math.abs(t[o + 8]) < 1e-6) topFacesOnFloor++;
    signedVolume += (t[o] * (t[o + 4] * t[o + 8] - t[o + 5] * t[o + 7]) - t[o + 1] * (t[o + 3] * t[o + 8] - t[o + 5] * t[o + 6]) + t[o + 2] * (t[o + 3] * t[o + 7] - t[o + 4] * t[o + 6])) / 6;
    for (let k = 0; k < 3; k++) {
      const a = v[k], b = v[(k + 1) % 3], c = v[(k + 2) % 3];
      dir.set(`${a}>${b}`, (dir.get(`${a}>${b}`) || 0) + 1);
      if (!link.has(a)) link.set(a, []);
      link.get(a).push([b, c]);
    }
  }
  // Floor contact: where the relief reaches 0 between raised parts (base 0), the parts meet the back separately and share
  // that 0 edge (4 faces) or 0 point. These are counted apart from every other fault.
  const onFloor = (v) => Math.abs(Number(v.split(',')[2])) < 1e-6;
  let directedEdgesWithoutReverse = 0, directedEdgeDuplicates = 0, edgesWithMoreThan2Faces = 0, floorContactEdges = 0;
  const contactEnds = new Set();
  for (const [e, c] of dir) {
    const [a, b] = e.split('>');
    const r = dir.get(`${b}>${a}`) || 0;
    if (r === 0) directedEdgesWithoutReverse++;
    if (c === 2 && r === 2 && onFloor(a) && onFloor(b)) { if (a < b) floorContactEdges++; contactEnds.add(a).add(b); continue; }
    if (c > 1) directedEdgeDuplicates++;
    if (c + r > 2) edgesWithMoreThan2Faces++;
  }
  // A vertex is manifold when the far edges of its faces chain into ONE cycle (a single fan of faces).
  // Two or more closed fans = separate closed pieces that meet at that one point (a point contact).
  // Anything else (an open fan, two faces on the same far edge) is a non-manifold vertex.
  let nonManifoldVertices = 0, pointContacts = 0, pointContactsOffFloor = 0, floorContactVertices = 0;
  for (const [v, edges] of link) {
    const next = new Map();
    for (const [b, c] of edges) next.set(b, c);
    let cycles = 0, open = next.size !== edges.length;
    const seen = new Set();
    for (const [start] of edges) {
      if (open || seen.has(start)) continue;
      let cur = start;
      do { seen.add(cur); cur = next.get(cur); } while (cur !== undefined && cur !== start && !seen.has(cur));
      if (cur !== start) open = true; else cycles++;
    }
    if (open && contactEnds.has(v)) floorContactVertices++; // end of a shared 0 edge (checked by the edge counts)
    else if (open) nonManifoldVertices++;
    else if (cycles > 1) { pointContacts++; if (!onFloor(v)) pointContactsOffFloor++; }
  }
  // Closed pieces: faces joined through shared edges.
  const parent = Array.from({ length: n }, (_, f) => f);
  const find = (f) => { while (parent[f] !== f) f = parent[f] = parent[parent[f]]; return f; };
  const edgeFace = new Map();
  for (let f = 0; f < n; f++) {
    const o = f * 9, v = [key(o), key(o + 3), key(o + 6)];
    for (let k = 0; k < 3; k++) {
      const a = v[k], b = v[(k + 1) % 3], e = a < b ? `${a}|${b}` : `${b}|${a}`;
      if (edgeFace.has(e)) parent[find(f)] = find(edgeFace.get(e)); else edgeFace.set(e, f);
    }
  }
  let shells = 0;
  for (let f = 0; f < n; f++) if (find(f) === f) shells++;
  return { tris: n, shells, degenerateTris, directedEdgesWithoutReverse, directedEdgeDuplicates, edgesWithMoreThan2Faces, nonManifoldVertices, pointContacts, pointContactsOffFloor, floorContactEdges, floorContactVertices, topFacesOnFloor, signedVolume: +signedVolume.toFixed(3) };
}

const patterns = (() => {
  const make = (w, h, f, cutoff = 0) => {
    const r = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) r[y * w + x] = f(x, y);
    return { raw: r, w, h, cutoff };
  };
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  return {
    dome: { raw, w: W, h: H, cutoff: 0.2 },
    flat: make(24, 18, () => 0.5),
    speckles: make(24, 18, () => (rnd() < 0.15 ? 0.3 + 0.7 * rnd() : 0)),
    diagonalSpeckles: make(20, 20, (x, y) => ((x === 5 && y === 5) || (x === 7 && y === 7) ? 1 : 0)),
    diamondLattice: make(22, 22, (x, y) => ((x % 4 === 0 && y % 4 === 0) || (x % 4 === 2 && y % 4 === 2) ? 1 : 0)),
    allZero: make(24, 18, () => 0),
    oneCellSpike: make(20, 20, (x, y) => (x === 9 && y === 9 ? 1 : 0)),
    cornerSpike: make(20, 20, (x, y) => (x === 0 && y === 0 ? 1 : 0)),
    ramp: make(24, 18, (x) => x / 23),
    plateau: make(24, 18, (x, y) => (x >= 4 && x <= 15 && y >= 3 && y <= 12 ? 1 : 0)),
    zeroGroove: make(24, 18, (x, y) => (x >= 4 && x <= 19 && y >= 3 && y <= 14 && x !== 11 && y !== 8 ? 1 : 0)),
    dimple: make(24, 18, (x, y) => (x >= 3 && x <= 20 && y >= 3 && y <= 14 && !(x === 11 && y === 8) ? 0.4 + 0.02 * x : 0)),
  };
})();

const matrix = [];
for (const holes of [false, true]) {
  for (const baseMm of [0, 1, 2]) {
    for (const sink of [0, 0.5]) {
      for (const [name, p] of Object.entries(patterns)) {
        const res = heightmapToMesh(p.raw, p.w, p.h, { widthMm: 40, depthMm: 6, baseMm, holes, sink, cutoff: p.cutoff, smooth: 0, maxSide: Math.max(p.w, p.h) });
        const m = meshMetrics(res.tris);
        const contacts = m.pointContacts + m.floorContactEdges + m.floorContactVertices;
        const bad = m.degenerateTris + m.directedEdgesWithoutReverse + m.directedEdgeDuplicates + m.edgesWithMoreThan2Faces + m.nonManifoldVertices + m.topFacesOnFloor + m.pointContactsOffFloor + (baseMm > 0 ? contacts : 0);
        const empty = m.tris === 0;
        const watertight = bad === 0 && (empty || m.signedVolume > 0);
        matrix.push({ label: `${holes ? 'holes' : 'solid'} base=${baseMm} sink=${sink} ${name}`, name, holes, baseMm, sink, watertight, empty, contacts, m });
      }
    }
  }
}
// Base 0 (owner ruling HM-B2, "zero is nothing"): no plate; where the relief is 0 there is no material, with or without
// holes. Where the relief reaches 0 BETWEEN or INSIDE raised areas, the parts on each side meet the back separately and
// share that 0 point or 0 edge (zero thickness): a floor contact. Floor contacts are the only fault allowed, only at base 0,
// only on the floor, and only for reliefs that do reach 0 between raised parts (owner decision pending, task HM-B2).
const failing = matrix.filter((r) => !r.watertight);
for (const r of failing) console.log('NOT WATERTIGHT', r.label, JSON.stringify(r.m));
ok(failing.length === 0, `watertight solid STL for every combination apart from base-0 floor contacts (${matrix.length - failing.length}/${matrix.length})`);
const withContacts = [...new Set(matrix.filter((r) => r.contacts > 0).map((r) => r.name))].sort();
for (const r of matrix.filter((x) => x.contacts > 0)) console.log(`base-0 floor contacts: ${r.label} points ${r.m.pointContacts}, edges ${r.m.floorContactEdges}`);
ok(JSON.stringify(withContacts) === JSON.stringify(['diagonalSpeckles', 'diamondLattice', 'dimple', 'speckles', 'zeroGroove']),
  `floor contacts only where the relief reaches 0 between or inside raised areas (${withContacts.join(', ')})`);
ok(matrix.filter((r) => r.empty).every((r) => (r.holes || r.baseMm === 0) && /^(flat|allZero)$/.test(r.name))
  && matrix.filter((r) => (r.holes || r.baseMm === 0) && /^(flat|allZero)$/.test(r.name)).every((r) => r.empty),
'a relief that is 0 everywhere gives an empty mesh exactly when 0 is cut (holes or base 0)');
{
  const row = (label) => matrix.find((r) => r.label === label).m;
  const d0 = row('solid base=0 sink=0 diagonalSpeckles'), d2 = row('holes base=2 sink=0 diagonalSpeckles');
  ok(d0.shells === 2 && d0.pointContacts === 1 && d2.shells === 1 && d2.pointContacts === 0,
    `base 0: two raised points meeting at one 0 point are 2 separate pieces (shells ${d0.shells}, point contacts ${d0.pointContacts}); base 2 holes joins them (shells ${d2.shells})`);
  const s0 = row('solid base=0 sink=0 plateau'), h0 = row('holes base=0 sink=0 plateau');
  ok(JSON.stringify(s0) === JSON.stringify(h0) && s0.shells === 1, 'base 0 cuts the 0 areas whether or not holes is on');
}

// Simplify mesh (HM-E item 3): the same matrix with the top merged stays exactly as watertight as the full mesh, with
// the same floor contacts, the same pieces and the same volume within the tolerance x footprint; flat reliefs shrink.
{
  const bad = [];
  let fewer = 0;
  for (const tolMm of [0.02, 0.5]) {
    for (const r of matrix) {
      const p = patterns[r.name];
      const res = heightmapToMesh(p.raw, p.w, p.h, { widthMm: 40, depthMm: 6, baseMm: r.baseMm, holes: r.holes, sink: r.sink, cutoff: p.cutoff, smooth: 0, maxSide: Math.max(p.w, p.h), simplifyMm: tolMm });
      const m = meshMetrics(res.tris);
      const faults = m.degenerateTris + m.directedEdgesWithoutReverse + m.directedEdgeDuplicates + m.edgesWithMoreThan2Faces + m.nonManifoldVertices + m.topFacesOnFloor + m.pointContactsOffFloor;
      const sameContacts = m.pointContacts === r.m.pointContacts && m.floorContactEdges === r.m.floorContactEdges && m.floorContactVertices === r.m.floorContactVertices;
      const volTol = tolMm * 40 * 40 * (p.h / p.w) + 1e-3;
      if (faults || !sameContacts || m.shells !== r.m.shells || Math.abs(m.signedVolume - r.m.signedVolume) > volTol || m.tris > r.m.tris) bad.push(`${tolMm} ${r.label} ${JSON.stringify(m)}`);
      if (m.tris < r.m.tris) fewer++;
    }
  }
  for (const b of bad) console.log('SIMPLIFIED NOT LIKE FULL', b);
  ok(bad.length === 0, `Simplify mesh keeps every one of the ${2 * matrix.length} matrix meshes watertight, with the full mesh's floor contacts, pieces and volume (${fewer} got fewer triangles)`);
  const flat = heightmapToMesh(patterns.ramp.raw, 24, 18, { widthMm: 40, depthMm: 6, baseMm: 2, smooth: 0, maxSide: 24, simplifyMm: 0.02 });
  const flatTop = flat.tris.length / 9 - (matrix.find((r) => r.label === 'solid base=2 sink=0 ramp').m.tris - 2 * 23 * 17);
  const border = 2 * (24 + 18) - 4; // the walls keep every border vertex: a polygon of n vertices needs n - 2 triangles
  ok(flatTop === border - 2, `a planar ramp's top becomes the fewest triangles its ${border} border vertices allow (${flatTop}, full ${2 * 23 * 17})`);
}

// Base 0: the top above 0 is exactly today's grid triangles that have a corner above 0; nothing else faces up.
{
  const res = heightmapToMesh(raw, W, H, { widthMm: 80, depthMm: 10, baseMm: 0, cutoff: 0.2, smooth: 1 });
  const t = res.tris, gw = res.W, gh = res.H, d = res.data;
  const X = (i) => (i / (gw - 1)) * 80, Y = (j) => ((gh - 1 - j) / (gh - 1)) * res.heightMm, Z = (i, j) => d[j * gw + i] * 10;
  const fmt = (a) => a.map((v) => v.toFixed(4)).join(',');
  const want = [];
  for (let j = 0; j < gh - 1; j++) {
    for (let i = 0; i < gw - 1; i++) {
      const v00 = [X(i), Y(j), Z(i, j)], v01 = [X(i), Y(j + 1), Z(i, j + 1)], v11 = [X(i + 1), Y(j + 1), Z(i + 1, j + 1)], v10 = [X(i + 1), Y(j), Z(i + 1, j)];
      for (const tri of [[v00, v01, v11], [v00, v11, v10]]) if (tri.some((v) => v[2] > 0)) want.push(fmt(tri.flat()));
    }
  }
  const got = [];
  for (let o = 0; o < t.length; o += 9) {
    const cz = (t[o + 3] - t[o]) * (t[o + 7] - t[o + 1]) - (t[o + 4] - t[o + 1]) * (t[o + 6] - t[o]);
    if (cz > 1e-9) got.push(fmt(Array.from(t.subarray(o, o + 9))));
  }
  want.sort(); got.sort();
  ok(want.length > 0 && JSON.stringify(want) === JSON.stringify(got), `base 0 top = today's ${want.length} grid triangles above 0, nothing else facing up (${got.length})`);
}

// Top surface unchanged: the first 2*(W-1)*(H-1) triangles are the grid top at z = base + data * depth.
{
  const res = heightmapToMesh(raw, W, H, { widthMm: 80, depthMm: 10, baseMm: 2, cutoff: 0.2, smooth: 1 });
  const t = res.tris, gw = res.W, gh = res.H, d = res.data;
  const X = (i) => (i / (gw - 1)) * 80, Y = (j) => ((gh - 1 - j) / (gh - 1)) * res.heightMm, Z = (i, j) => 2 + d[j * gw + i] * 10;
  let same = true, o = 0;
  for (let j = 0; j < gh - 1 && same; j++) {
    for (let i = 0; i < gw - 1 && same; i++) {
      const want = [X(i), Y(j), Z(i, j), X(i), Y(j + 1), Z(i, j + 1), X(i + 1), Y(j + 1), Z(i + 1, j + 1),
        X(i), Y(j), Z(i, j), X(i + 1), Y(j + 1), Z(i + 1, j + 1), X(i + 1), Y(j), Z(i + 1, j)];
      for (let k = 0; k < 18; k++) if (Math.abs(t[o + k] - want[k]) > 1e-4) same = false;
      o += 18;
    }
  }
  let mnZ = Infinity, mxX = -Infinity, mxY = -Infinity;
  for (let k = 0; k < t.length; k += 3) { mnZ = Math.min(mnZ, t[k + 2]); mxX = Math.max(mxX, t[k]); mxY = Math.max(mxY, t[k + 1]); }
  ok(same && Math.abs(mnZ) < 1e-6 && Math.abs(mxX - 80) < 1e-4 && Math.abs(mxY - 60) < 1e-4, 'solid top surface is the unchanged height grid on an 80 x 60 mm footprint with the back at z = 0');
}

const step = heightmapToStep(raw, W, H, { widthMm: 80, depthMm: 10, baseMm: 3, solid: true, maxSide: 16, label: 'test-mitten' });
ok(step.startsWith('ISO-10303-21;') && step.trimEnd().endsWith('END-ISO-10303-21;'), 'valid STEP envelope');
ok(step.includes('MANIFOLD_SOLID_BREP(') && step.includes('CLOSED_SHELL('), 'solid STEP builds MANIFOLD_SOLID_BREP + CLOSED_SHELL');
ok((step.match(/ADVANCED_FACE\(/g) || []).length === 6, 'solid STEP has 6 faces (NURBS top + PLANE back + 4 sidewalls)');
ok(step.includes('CARTESIAN_POINT(\'\',(80.,60.,'), 'STEP includes exact physical widthMm and heightMm corner');

const stepSurf = heightmapToStep(raw, W, H, { widthMm: 80, depthMm: 10, solid: false, maxSide: 16 });
ok(stepSurf.includes('OPEN_SHELL(') && (stepSurf.match(/ADVANCED_FACE\(/g) || []).length === 1, 'surface-only STEP uses OPEN_SHELL with 1 NURBS face');
// STEP has no hidden base: base 0.2 stays 0.2 (it used to become 0.5); a solid at base 0 is refused in plain words.
{
  const thin = heightmapToStep(raw, W, H, { widthMm: 80, depthMm: 10, baseMm: 0.2, solid: true, maxSide: 16, cutoff: 0.5 });
  const zs = [...thin.matchAll(/CARTESIAN_POINT\('',\([^,]+,[^,]+,([^)]+)\)\)/g)].map((m) => Number(m[1]));
  ok(Math.abs(Math.min(...zs.filter((z) => z > 0)) - 0.2) < 1e-9, `STEP base 0.2 mm keeps its 0.2 mm (lowest top point ${Math.min(...zs.filter((z) => z > 0))})`);
  let msg = '';
  try { heightmapToStep(raw, W, H, { widthMm: 80, depthMm: 10, baseMm: 0, solid: true, maxSide: 16 }); } catch (err) { msg = err.message; }
  ok(msg === stepBlockReason({ solid: true, baseMm: 0 }) && /base above 0/.test(msg) && stepBlockReason({ solid: true, baseMm: 1 }) === '' && stepBlockReason({ solid: false, baseMm: 0 }) === '',
    'STEP refuses a solid at base 0 with the plain reason, and only that');
}

// Brush tools: paint, burn, blur, erase, restore
const bRaw = new Float32Array(20 * 20).fill(0.5);
const bMask = new Uint8Array(20 * 20).fill(1);
applyBrushDab(bRaw, bMask, 20, 20, 10, 10, { mode: 'paint', radius: 4, hardness: 1, opacity: 0.5 });
ok(Math.abs(bRaw[10 * 20 + 10] - 0.75) < 1e-6, 'paint raises center by 50% opacity toward 1');
applyBrushDab(bRaw, bMask, 20, 20, 10, 10, { mode: 'burn', radius: 4, hardness: 1, opacity: 0.5 });
ok(Math.abs(bRaw[10 * 20 + 10] - 0.5) < 1e-6, 'burn lowers center by 50% opacity x 0.5 of the range (0.75 -> 0.5)');
bRaw.fill(0);
bRaw[10 * 20 + 10] = 1;
applyBrushDab(bRaw, bMask, 20, 20, 10, 10, { mode: 'blur', radius: 4, hardness: 0.5, opacity: 1 });
ok(bRaw[10 * 20 + 10] < 0.5, 'blur blends sharp peak toward neighbors');
applyBrushDab(bRaw, bMask, 20, 20, 10, 10, { mode: 'erase', radius: 3 });
ok(bMask[10 * 20 + 10] === 0, 'erase sets mask to 0');
applyBrushDab(bRaw, bMask, 20, 20, 10, 10, { mode: 'restore', radius: 3 });
ok(bMask[10 * 20 + 10] === 1, 'restore sets mask back to 1');

// Burn / Raise strokes (HM-B2 part B): a stroke moves every fully covered pixel by the same amount from where it started,
// whatever the pointer speed, however often it passes; a new stroke adds again.
{
  const SW = 120, SH = 40, ramp = new Float32Array(SW * SH);
  for (let y = 0; y < SH; y++) for (let x = 0; x < SW; x++) ramp[y * SW + x] = 0.3 + 0.6 * (x / (SW - 1));
  const opts = { mode: 'burn', radius: 6, hardness: 1, opacity: 0.4 };
  // pts: pointer positions along the stroke, as pointermove events deliver them.
  const strokeOver = (pts, base = ramp, o = opts) => {
    const r = new Float32Array(base), stroke = beginBrushStroke();
    for (const [x, y] of pts) brushStrokeTo(stroke, x, y, o.radius, (px, py) => applyBrushDab(r, null, SW, SH, px, py, { ...o, stroke }));
    return r;
  };
  const line = (x0, x1, step) => { const p = []; for (let x = x0; step > 0 ? x <= x1 : x >= x1; x += step) p.push([x, 20]); return p; };
  // At the app's default hardness (0.7) the brush edge is continuous; at hardness 1 a pixel exactly one radius away
  // flips on float rounding of the dab position, which is not a speed effect.
  const soft = { ...opts, hardness: 0.7 };
  const fastSoft = strokeOver(line(10, 110, 25), ramp, soft), slowSoft = strokeOver(line(10, 110, 0.5), ramp, soft);
  let maxDiff = 0;
  for (let i = 0; i < fastSoft.length; i++) maxDiff = Math.max(maxDiff, Math.abs(fastSoft[i] - slowSoft[i]));
  ok(maxDiff <= 0.01, `a slow stroke (0.5 px moves) and a fast one (25 px moves) over the same path match (max diff ${maxDiff.toFixed(4)} of the 0..1 range)`);
  const fast = strokeOver(line(10, 110, 25)), slow = strokeOver(line(10, 110, 0.5));
  const want = opts.opacity * BRUSH_STROKE_FRACTION;
  let worst = 0, covered = 0;
  for (let y = 18; y <= 22; y++) for (let x = 12; x <= 108; x++) { covered++; worst = Math.max(worst, Math.abs((ramp[y * SW + x] - slow[y * SW + x]) - want)); }
  ok(worst < 1e-6, `one Burn stroke over a ramp lowers all ${covered} fully covered pixels by the same ${want} (worst error ${worst.toExponential(1)})`);
  const back = strokeOver([...line(10, 110, 0.5), ...line(110, 10, -0.5), ...line(10, 110, 3), ...Array.from({ length: 200 }, (_, i) => [60 + (i % 2), 20])]);
  // The extra passes can reach a pixel or two past the first pass's edge; what they must not do is go deeper.
  let passDiff = 0, deepest = 0, full = 0;
  for (let i = 0; i < back.length; i++) {
    deepest = Math.max(deepest, ramp[i] - back[i]);
    if (Math.abs((ramp[i] - slow[i]) - want) < 1e-6) { full++; passDiff = Math.max(passDiff, Math.abs(back[i] - slow[i])); }
  }
  ok(deepest <= want + 1e-6 && passDiff < 1e-6, `more passes and resting with jitter in the same stroke change nothing: ${full} fully lowered pixels unchanged (max diff ${passDiff}), nothing lowered past ${want} (deepest ${deepest.toFixed(6)})`);
  const twice = strokeOver(line(10, 110, 5), fast);
  ok(Math.abs((ramp[20 * SW + 60] - twice[20 * SW + 60]) - 2 * want) < 1e-6, 'a second stroke lowers again');
  const rgba = new Uint8ClampedArray(SW * SH * 4);
  for (let i = 0; i < SW * SH; i++) { const v = Math.round(ramp[i] * 255); rgba.set([v, v, v, 200], i * 4); }
  const photo = new Uint8ClampedArray(rgba), pStroke = beginBrushStroke();
  for (const [x, y] of line(10, 110, 0.5)) brushStrokeTo(pStroke, x, y, 6, (px, py) => applyPhotoBrushDab(photo, null, SW, SH, px, py, { ...opts, stroke: pStroke }));
  let pWorst = 0;
  for (let y = 18; y <= 22; y++) for (let x = 12; x <= 108; x++) { const p = (y * SW + x) * 4; pWorst = Math.max(pWorst, Math.abs(rgba[p] - photo[p] - want * 255), Math.abs(photo[p + 3] - 200)); }
  ok(pWorst <= 0.5, `photo Burn stroke darkens every fully covered pixel by the same ${want * 255} (worst error ${pWorst}), alpha kept`);
}

// Rotate X / Rotate Y (HM-C): the relief turns as a solid at its real size, then its lowest point goes back on the floor.
{
  const W = 201, H = 101, wMm = 100, hMm = 50, ds = wMm / (W - 1); // 0.5 mm grid, no resampling below (maxSide 400)
  const t8 = Math.tan((8 * Math.PI) / 180), bumpMm = 3, sig = 5;
  const zIn = new Float32Array(W * H);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const x = i * ds, y = j * ds, r2 = (x - 50) ** 2 + (y - 25) ** 2;
    zIn[j * W + i] = x * t8 + bumpMm * Math.exp(-r2 / (2 * sig * sig));
  }
  let zLo = Infinity, zHi = -Infinity;
  for (const v of zIn) { zLo = Math.min(zLo, v); zHi = Math.max(zHi, v); }
  const rawRamp = zIn.map((v) => (v - zLo) / (zHi - zLo)), depthMm = zHi - zLo; // relief 0..1 maps back to these mm exactly
  const opts = { cutoff: 0, smooth: 0, maxSide: 400, widthMm: wMm, depthMm };
  const asIs = processDepthGrid(rawRamp, W, H, opts);
  ok(Math.abs(asIs.data[50 * W + 200] * depthMm - asIs.data[50 * W + 0] * depthMm - 100 * t8) < 1e-3 && asIs.overhang === false, 'synthetic: an 8 deg ramp in mm before turning');
  const lev = processDepthGrid(rawRamp, W, H, { ...opts, rotX: -8 });
  let fLo = Infinity, fHi = -Infinity, peak = 0, lowest = Infinity;
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const v = lev.data[j * W + i] * depthMm, x = i * ds, y = j * ds;
    lowest = Math.min(lowest, v);
    if (Math.hypot(x - 50, y - 25) > 20) { fLo = Math.min(fLo, v); fHi = Math.max(fHi, v); } else peak = Math.max(peak, v);
  }
  const wantPeak = bumpMm * Math.cos((8 * Math.PI) / 180); // the bump's height measured square to the surface
  ok(fHi - fLo < 0.02 && Math.abs(lowest) < 1e-6, `Rotate X -8 deg on an 8 deg ramp: flat floor (spread ${(fHi - fLo).toFixed(4)} mm), on the floor (lowest ${lowest.toExponential(1)} mm)`);
  ok(Math.abs(peak - fLo - wantPeak) < 0.03 * wantPeak, `the bump survives: ${(peak - fLo).toFixed(3)} mm above the floor (want ${wantPeak.toFixed(3)} mm)`);
  ok(lev.mask === null || lev.mask.every((m) => m === 1), 'turned flat, the 8 deg surface (longer than the footprint) still covers every grid point');

  // +theta then -theta (undoing Y first, then X) returns the surface.
  const wavy = new Float32Array(W * H);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) wavy[j * W + i] = 5 + 2 * Math.sin((i * ds) / 4) * Math.cos((j * ds) / 6);
  const fwd = rotateHeightField(wavy, W, H, { wMm, hMm, rotX: 20, rotY: 10, pivotZ: 5 });
  const backY = rotateHeightField(fwd.z, W, H, { wMm, hMm, rotY: -10, pivotZ: 5, valid: fwd.valid });
  const back = rotateHeightField(backY.z, W, H, { wMm, hMm, rotX: -20, pivotZ: 5, valid: backY.valid });
  let rtErr = 0, rtN = 0;
  for (let j = 10; j < H - 10; j++) for (let i = 20; i < W - 20; i++) {
    const k = j * W + i;
    if (!back.valid[k]) continue;
    rtN++; rtErr = Math.max(rtErr, Math.abs(back.z[k] - wavy[k]));
  }
  ok(rtN > 0.95 * (W - 40) * (H - 20) && rtErr < 0.02, `rotate +20/+10 deg then back returns the surface: ${rtN} interior points, max error ${rtErr.toFixed(4)} mm`);

  // 45 deg: a flat plate turns into a 45 deg plate over cos 45 of the footprint (a ramp would keep the full footprint).
  const flat = new Float32Array(W * H).fill(0.5);
  const p45 = processDepthGrid(flat, W, H, { ...opts, depthMm: 10, rotX: 45 });
  let cover = 0, slopeErr = 0;
  for (let i = 0; i < W; i++) if (p45.mask[50 * W + i]) cover++;
  for (let i = 1; i < W; i++) {
    const a = 50 * W + i - 1, b = 50 * W + i;
    if (p45.mask[a] && p45.mask[b]) slopeErr = Math.max(slopeErr, Math.abs(((p45.data[b] - p45.data[a]) * 10) / ds - 1));
  }
  ok(Math.abs(cover * ds - wMm * Math.SQRT1_2) <= 2 * ds && slopeErr < 1e-4 && p45.overhang === false,
    `Rotate X 45 deg on a flat plate: a 45 deg plate (slope error ${slopeErr.toExponential(1)}) over ${(cover * ds).toFixed(1)} mm of the 100 mm footprint (cos 45 = ${(wMm * Math.SQRT1_2).toFixed(1)}), no overhang`);
  // A step steeper than 45 deg on the side facing the turn hangs over: the top-most height is kept and `overhang` says so.
  const step = new Float32Array(W * H);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) step[j * W + i] = i >= 100 && i < 140 ? 1 : 0;
  const s45 = processDepthGrid(step, W, H, { ...opts, depthMm: 8, rotX: 45 });
  const s30 = processDepthGrid(flat, W, H, { ...opts, depthMm: 8, rotX: -45, rotY: 30 });
  ok(s45.overhang === true && s30.overhang === false, 'a 8 mm step turned 45 deg reports an overhang; a flat plate at -45 / 30 deg does not');
  // Top-most kept, worked out by hand: turned 45 deg about (50 mm, 4 mm), the block's top (8 mm) lies on z = x - 46 + 8 cos45
  // and the plate (0 mm) left of it on z = x - 46 - 8 cos45; the plate runs on under the block's top from x = 47.17 mm
  // (the block's corner) to 52.47 mm (the plate's last sample). There the map must follow the block's top, 11.3 mm higher.
  const turned = rotateHeightField(step.map((v) => v * 8), W, H, { wMm, hMm, rotX: 45, pivotZ: 4 });
  let topErr = 0, under = 0;
  for (let i = 0; i < W; i++) {
    const x = i * ds;
    if (x < 47.5 || x > 52) continue;
    under++;
    topErr = Math.max(topErr, Math.abs(turned.z[50 * W + i] - (x - 46 + 8 * Math.SQRT1_2)));
  }
  ok(under === 10 && topErr < 1e-4, `the overhang keeps the top-most surface: ${under} grid points over the hidden plate follow the block's top (max error ${topErr.toExponential(1)} mm; the plate is ${(16 * Math.SQRT1_2).toFixed(1)} mm lower)`);
  // Unturned (0 deg) output is unchanged: no top/overhang side effects on the old path.
  const same = processDepthGrid(rawRamp, W, H, { ...opts, rotX: 0, rotY: 0 });
  ok(same.data.every((v, i) => v === asIs.data[i]) && same.mask === null, 'Rotate 0 / 0 leaves the relief exactly as before');
}

// Pre-analysis photo brushes
const pRgba = new Uint8ClampedArray(20 * 20 * 4).fill(120);
for (let i = 0; i < 20 * 20; i++) pRgba[i * 4 + 3] = 255;
const pOrig = new Uint8ClampedArray(pRgba);
applyPhotoBrushDab(pRgba, pOrig, 20, 20, 10, 10, { mode: 'paint', radius: 4, hardness: 1, opacity: 0.5 });
ok(pRgba[(10 * 20 + 10) * 4] > 170, 'photo paint brightens RGB');
applyPhotoBrushDab(pRgba, pOrig, 20, 20, 10, 10, { mode: 'erase', radius: 4, hardness: 1, opacity: 1 });
ok(pRgba[(10 * 20 + 10) * 4 + 3] === 0, 'photo erase sets alpha to 0');
applyPhotoBrushDab(pRgba, pOrig, 20, 20, 10, 10, { mode: 'restore', radius: 4, hardness: 1, opacity: 1 });
ok(pRgba[(10 * 20 + 10) * 4 + 3] === 255 && pRgba[(10 * 20 + 10) * 4] === 120, 'photo restore brings back orig RGBA');

// Magic eraser contiguous flood fill
const mRgba = new Uint8ClampedArray(10 * 10 * 4);
for (let y = 0; y < 10; y++) {
  for (let x = 0; x < 10; x++) {
    const p = (y * 10 + x) * 4;
    const isFg = x >= 3 && x <= 6 && y >= 3 && y <= 6;
    mRgba[p] = isFg ? 240 : 20; mRgba[p + 1] = isFg ? 200 : 30; mRgba[p + 2] = isFg ? 180 : 40; mRgba[p + 3] = 255;
  }
}
const erasedCount = applyMagicErase(mRgba, 10, 10, 0, 0, 15);
ok(erasedCount === 100 - 16, `magic erase clears connected background (${erasedCount})`);
ok(mRgba[(5 * 10 + 5) * 4 + 3] === 255 && mRgba[3] === 0, 'magic erase preserves foreground island');

// Photometric stereo: synthetic hemisphere lit from Left/Right/Top/Bottom reconstructs center peak > edges
const psW = 32, psH = 32, s2 = Math.SQRT1_2;
const lights = [[-s2, 0, s2], [s2, 0, s2], [0, s2, s2], [0, -s2, s2]];
const psFrames = lights.map(([lx, ly, lz]) => {
  const buf = new Uint8ClampedArray(psW * psH * 4);
  for (let y = 0; y < psH; y++) {
    for (let x = 0; x < psW; x++) {
      const dx = (x - psW / 2) / 10, dy = (psH / 2 - y) / 10; // +dy is top
      const r2 = dx * dx + dy * dy;
      let nx = 0, ny = 0, nz = 1;
      if (r2 < 0.85) {
        nz = Math.sqrt(1 - r2);
        nx = dx; ny = dy;
      }
      const shade = Math.max(0.05, nx * lx + ny * ly + nz * lz);
      const val = Math.round(Math.min(255, shade * 220));
      const p = (y * psW + x) * 4;
      buf[p] = val; buf[p + 1] = val; buf[p + 2] = val; buf[p + 3] = 255;
    }
  }
  return buf;
});
const psRes = photometricStereoDepth(psFrames, psW, psH, 45);
ok(psRes.data[16 * psW + 16] > psRes.data[0] + 0.5, 'photometric stereo reconstructs center hemisphere peak above flat edge');

// Photometric stereo auto-alignment: shift frames 1..3 by a few pixels (simulating handheld shake)
const shifts = [[0, 0], [3, -2], [-2, 3], [2, 2]];
const shiftedFrames = psFrames.map((src, k) => {
  const [sx, sy] = shifts[k];
  const out = new Uint8ClampedArray(psW * psH * 4);
  for (let y = 0; y < psH; y++) {
    const yy = Math.max(0, Math.min(psH - 1, y - sy));
    for (let x = 0; x < psW; x++) {
      const xx = Math.max(0, Math.min(psW - 1, x - sx));
      const sp = (yy * psW + xx) * 4, dp = (y * psW + x) * 4;
      out[dp] = src[sp]; out[dp + 1] = src[sp + 1]; out[dp + 2] = src[sp + 2]; out[dp + 3] = 255;
    }
  }
  return out;
});
const psAligned = photometricStereoDepth(shiftedFrames, psW, psH, 45);
ok(psAligned.data[16 * psW + 16] > psAligned.data[0] + 0.5, 'photometric auto-align corrects handheld shift between shots');

// Texture shading-to-height: bright raised block vs dark mortar border
const txW = 32, txH = 32, txRgba = new Uint8ClampedArray(txW * txH * 4);
for (let y = 0; y < txH; y++) {
  for (let x = 0; x < txW; x++) {
    const p = (y * txW + x) * 4;
    const isStone = x >= 6 && x <= 25 && y >= 6 && y <= 25;
    const v = isStone ? 200 : 80;
    txRgba[p] = v; txRgba[p + 1] = v; txRgba[p + 2] = v; txRgba[p + 3] = 255;
  }
}
const txRes = textureShadingDepth(txRgba, txW, txH);
ok(txRes.data[16 * txW + 7] > txRes.data[16 * txW + 5] + 0.5, 'textureShadingDepth raises bright stone edge above dark mortar');

// reliefHeightMap: the ESP board's height map (heights in mm over the base, row 0 far); a mask only when cut out, grown so
// every triangle the STL keeps has 3 material corners (the board keeps a triangle only then)
{
  const mw = 20, mh = 14, mraw = new Float32Array(mw * mh);
  for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) mraw[y * mw + x] = (x >= 5 && x <= 9 && y >= 4 && y <= 8) || (x === 15 && y === 3) ? 0.3 + 0.05 * x : 0;
  const o = { widthMm: 40, depthMm: 6, smooth: 0, maxSide: mw };
  const grid = processDepthGrid(mraw, mw, mh, o);
  const slab = reliefHeightMap(mraw, mw, mh, { ...o, baseMm: 2 });
  ok(slab.w === mw && slab.h === mh && slab.base === 2 && !slab.mask && slab.size[0] === 40 && Math.abs(slab.size[1] - 28) < 1e-9, 'reliefHeightMap: base 2, Holes off: the whole map, no mask, size in mm');
  ok(slab.data.every((v, i) => Math.abs(v - grid.data[i] * 6) < 1e-5), 'reliefHeightMap: heights are the mesh\'s, in mm above the base');
  ok(reliefHeightMap(mraw, mw, mh, { ...o, solid: false }).walls === false, 'reliefHeightMap: Surface mode is the face alone');
  for (const cut of [{ baseMm: 0 }, { baseMm: 2, holes: true }]) {
    const m = reliefHeightMap(mraw, mw, mh, { ...o, ...cut });
    ok(m.mask && m.mask.includes(0), `reliefHeightMap ${JSON.stringify(cut)}: cut out, so a mask`);
    const mat = (i, j) => grid.data[j * mw + i] > 0, has = (i, j) => m.mask[j * mw + i] === 1;
    let bad = 0;
    for (let j = 0; j + 1 < mh; j++) for (let i = 0; i + 1 < mw; i++) {
      for (const t of [[[i, j], [i, j + 1], [i + 1, j + 1]], [[i, j], [i + 1, j + 1], [i + 1, j]]]) {
        const keptBySTL = cut.holes ? mat(i, j) || mat(i + 1, j) || mat(i, j + 1) || mat(i + 1, j + 1) : t.some(([a, b]) => mat(a, b));
        if (keptBySTL && !t.every(([a, b]) => has(a, b))) bad++;
      }
    }
    ok(bad === 0, `reliefHeightMap ${JSON.stringify(cut)}: every triangle the STL keeps has 3 material corners on the board`);
    ok(!has(0, 0) && !has(mw - 1, mh - 1) && has(4, 3) && !has(3, 3), `reliefHeightMap ${JSON.stringify(cut)}: grown by one point, no more`);
  }
}

// Absolute heights (New file's drawn canvas): no stretch to the floor and Depth Z.
{
  const W = 8, H = 6, flat = new Float32Array(W * H).fill(0.5);
  const rel = processDepthGrid(flat, W, H, { maxSide: 8 }), abs = processDepthGrid(flat, W, H, { maxSide: 8, absolute: true });
  ok(rel.data.every((v) => v === 0) && abs.data.every((v) => Math.abs(v - 0.5) < 1e-6), 'absolute: a flat 50% base stays at 0.5 (relative maps it to the floor)');
  const dab = Float32Array.from(flat); dab[3 * W + 4] = 0.6;
  const a2 = processDepthGrid(dab, W, H, { maxSide: 8, absolute: true });
  ok(Math.abs(a2.data[3 * W + 4] - 0.6) < 1e-6 && Math.abs(a2.data[0] - 0.5) < 1e-6, 'absolute: a 0.6 dab stays 0.6, the base 0.5 (no stretch)');
}

// A drawn layer's Erase ('clear'): full opacity and hardness empties the disc to 0 (see-through), the outside stays
{
  const h = new Float32Array(20 * 20).fill(0.6);
  applyBrushDab(h, null, 20, 20, 10, 10, { mode: 'clear', radius: 4, hardness: 1, opacity: 1 });
  ok(h[10 * 20 + 10] === 0 && h[10 * 20 + 13] === 0 && Math.abs(h[0] - 0.6) < 1e-6, 'clear: the disc goes to 0, the rest stays');
  const g = new Float32Array(20 * 20).fill(0.6);
  applyBrushDab(g, null, 20, 20, 10, 10, { mode: 'clear', radius: 4, hardness: 1, opacity: 0.5 });
  ok(Math.abs(g[10 * 20 + 10] - 0.3) < 1e-6, 'clear at 50% opacity halves the height');
}

// Tune's Curves (Fred, 2026-12-24): a straight line leaves the heights; the end nodes are black / white levels; the old
// sliders' chain becomes a curve that does the same (within 0.02 of Depth Z: Midtones +80 rises infinitely steeply just
// past the cutoff, which a smooth curve can't follow exactly), flipped for Invert; processDepthGrid's `curve` option.
{
  const id = tuneCurveFn(STRAIGHT_CURVE);
  ok([0, 0.2, 0.5, 0.93, 1].every((t) => Math.abs(id(t) - t) < 1e-9), 'Curves: straight = every height as it is');
  const lv = tuneCurveFn([[0.2, 0], [0.8, 1]]);
  ok(lv(0.1) === 0 && lv(0.2) === 0 && lv(0.9) === 1 && Math.abs(lv(0.5) - 0.5) < 1e-9, 'Curves: before the first node / after the last the end holds (black and white levels)');
  ok(tuneCurveFn([[0, 1], [1, 0]])(0.25) === 0.75, 'Curves: swapped ends invert');
  const terr = tuneCurveFn([[0, 0], [0.3, 0.4], [0.6, 0.4], [1, 1]]);
  ok(Math.abs(terr(0.45) - 0.4) < 1e-9, 'Curves: two nodes at one height make a flat terrace (no overshoot between them)');
  ok(JSON.stringify(curveFromOldTune({ cut: 15 })) === '[[0.15,0],[1,1]]' && JSON.stringify(curveFromOldTune({})) === '[[0,0],[1,1]]', 'old Tune: the defaults give two nodes');
  for (const old of [{ cut: 15 }, { cut: 40, contrast: 200, midtones: 40, sink: 20 }, { cut: 0, contrast: 150 }, { cut: 10, midtones: -60 }, { cut: 25, sink: 30, invert: true }, { cut: 5, contrast: 300, midtones: 80, invert: true }]) {
    const raw = Float32Array.from({ length: 64 * 8 }, (_, k) => (k % 64) / 63);
    const a = processDepthGrid(raw, 64, 8, { maxSide: 64, cutoff: (old.cut || 0) / 100, contrast: (old.contrast || 100) / 100, midtones: old.midtones || 0, sink: (old.sink || 0) / 100, invert: !!old.invert });
    const b = processDepthGrid(raw, 64, 8, { maxSide: 64, curve: curveFromOldTune(old) });
    let worst = 0;
    for (let i = 0; i < a.data.length; i++) worst = Math.max(worst, Math.abs(a.data[i] - b.data[i]));
    ok(worst < 0.02, `old Tune ${JSON.stringify(old)} -> ${curveFromOldTune(old).length} nodes: the same heights (worst ${worst.toFixed(4)})`);
  }
  const raw = Float32Array.from({ length: 16 * 4 }, (_, k) => (k % 16) / 15);
  const c = processDepthGrid(raw, 16, 4, { maxSide: 16, curve: [[0.5, 0], [1, 1]], cutoff: 0.9 });
  ok(c.data[3] === 0 && Math.abs(c.data[15] - 1) < 1e-6 && Math.abs(c.data[12] - 0.6) < 0.01, 'processDepthGrid: `curve` in place of cutoff / contrast / midtones / sink');
}

// The Blur brush reaches a quarter of its radius (Fred, 2026-12-24: "Blur isnt strong enough"): one full-strength dab over
// a hard step spreads it over about half the radius; a bigger brush spreads it further.
{
  ok(blurReach(4) === 1 && blurReach(16) === 4 && blurReach(1) === 1, 'blurReach: a quarter of the radius, at least 1');
  const spread = (rad) => {
    const W = 96, H = 96, r = new Float32Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 48; x < W; x++) r[y * W + x] = 1;
    applyBrushDab(r, null, W, H, 48, 48, { mode: 'blur', radius: rad, hardness: 1, opacity: 1 });
    let n = 0; for (let x = 0; x < W; x++) { const v = r[48 * W + x]; if (v > 0.02 && v < 0.98) n++; }
    return n;
  };
  const s8 = spread(8), s24 = spread(24);
  ok(s8 >= 4 && s24 >= 12 && s24 > 2 * s8, `Blur: one dab spreads a step over ${s8} px at radius 8, ${s24} px at radius 24`);
  const W = 40, H = 40, rgba = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) { const x = i % W; rgba.set(x < 20 ? [0, 0, 0, 255] : [255, 255, 255, 255], i * 4); }
  applyPhotoBrushDab(rgba, null, W, H, 20, 20, { mode: 'blur', radius: 12, hardness: 1, opacity: 1 });
  let n = 0; for (let x = 0; x < W; x++) { const v = rgba[(20 * W + x) * 4]; if (v > 5 && v < 250) n++; }
  ok(n >= 5 && rgba[(20 * W + 22) * 4 + 3] === 255, `photo Blur: the same reach (${n} px of the step greyed), alpha kept`);
}
console.log(`heightmap.test.js: ${checks} checks passed`);
