// tests/depth-tiles.test.js — "High detail" AI depth: tile layout and stitching (src/depth-tiles.js) with a fake depth
// model. No AI model is run: the fake returns a known surface, each tile in its own unknown scale + offset and at the
// model's own output size, the whole pass at a low resolution that loses the fine detail.
import assert from 'node:assert/strict';
import { tileLayout, resizeBilinear, fitTile, stitchDepthTiles, hiDetailPlan, hiDetailSide, HI_DETAIL_LEVELS, MODEL_SIDE, TILE_OVERLAP } from '../src/depth-tiles.js';

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; console.log(`ok - ${m}`); };

// Layout: covers the image, neighbours overlap by >= 30 %, one tile on a short axis.
{
  const t = tileLayout(1400, 1050, 700, 0.3);
  const xs = [...new Set(t.map((r) => r.x))], ys = [...new Set(t.map((r) => r.y))];
  ok(JSON.stringify(xs) === '[0,350,700]' && JSON.stringify(ys) === '[0,350]' && t.every((r) => r.w === 700 && r.h === 700),
    `1400 x 1050 in 700 px tiles: x ${xs}, y ${ys} (${t.length} tiles)`);
  const minOverlap = Math.min(...xs.slice(1).map((x, k) => xs[k] + 700 - x), ...ys.slice(1).map((y, k) => ys[k] + 700 - y));
  ok(minOverlap >= 0.3 * 700, `neighbouring tiles overlap by ${minOverlap} px (>= 30 % of 700)`);
  ok(tileLayout(600, 400, 700).length === 1 && tileLayout(600, 400, 700)[0].w === 600, 'an image no larger than a tile is one tile');
}

// The known surface: a large tilted dome (the big shape) plus fine ripples (the detail).
const W = 420, H = 300;
const big = (x, y) => 0.6 * Math.exp(-(((x - 230) / 160) ** 2 + ((y - 140) / 120) ** 2)) + 0.25 * (x / W);
const detail = (x, y) => 0.02 * Math.sin(x / 3.1) * Math.cos(y / 4.3);
const truthAt = (x, y) => big(x, y) + detail(x, y);
const truth = new Float32Array(W * H);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) truth[y * W + x] = truthAt(x, y);

// Fake model: samples the region at its own output size (pixel centres), in its own scale + offset.
const fakeModel = (rx, ry, rw, rh, ow, oh, scale, offset, blurPx = 0) => {
  const out = new Float32Array(ow * oh);
  for (let j = 0; j < oh; j++) {
    for (let i = 0; i < ow; i++) {
      const x = rx + ((i + 0.5) * rw) / ow - 0.5, y = ry + ((j + 0.5) * rh) / oh - 0.5;
      // A low-resolution whole pass cannot see the ripples (they are finer than its pixels): it returns the big shape.
      out[j * ow + i] = scale * (blurPx ? big(x, y) : truthAt(x, y)) + offset;
    }
  }
  return out;
};
const wholeScale = 3.5, wholeOffset = -1.2; // the whole pass's own units: the stitched result must come out in these
const wholeLo = fakeModel(0, 0, W, H, 140, 100, wholeScale, wholeOffset, 1);
const whole = resizeBilinear(wholeLo, 140, 100, W, H);
const tileSide = 200, overlap = 0.3;
const layout = tileLayout(W, H, tileSide, overlap);
const tiles = layout.map((t, k) => {
  const ow = 154, oh = 154; // the model's own output size for a 200 px tile
  const s = [0.7, 1.9, 1.2, 0.45, 2.6, 1.05][k % 6], o = [0.3, -2, 5, 0.9, -0.4, 1.7][k % 6];
  return { ...t, data: resizeBilinear(fakeModel(t.x, t.y, t.w, t.h, ow, oh, s, o), ow, oh, t.w, t.h) };
});
ok(layout.length === 6, `${W} x ${H} in ${tileSide} px tiles with 30 % overlap: ${layout.length} tiles`);

const { data: stitched, fits } = stitchDepthTiles(whole, W, H, tiles, { feather: Math.round(tileSide * overlap) });
const want = (i) => wholeScale * truth[i] + wholeOffset;
const errOf = (arr, margin) => {
  let worst = 0;
  for (let y = margin; y < H - margin; y++) for (let x = margin; x < W - margin; x++) worst = Math.max(worst, Math.abs(arr[y * W + x] - want(y * W + x)));
  return worst;
};
const range = wholeScale * 0.87; // the truth spans about 0.87 before the whole pass's scale
const eStitch = errOf(stitched, 2), eWhole = errOf(whole, 2);
ok(fits.every((f) => f && f.scale > 0), `every tile got a scale + offset fit (scales ${fits.map((f) => f.scale.toFixed(3)).join(', ')})`);
ok(eStitch < 0.15 * eWhole && eStitch / range < 0.01,
  `stitched tiles match the known surface (max error ${(100 * eStitch / range).toFixed(2)} % of its range; the whole pass alone ${(100 * eWhole / range).toFixed(2)} %)`);

// The ripples come back: correlation of (result - big shape) with the true ripples.
{
  let sxy = 0, sxx = 0, syy = 0;
  for (let y = 4; y < H - 4; y++) {
    for (let x = 4; x < W - 4; x++) {
      const i = y * W + x, r = stitched[i] - (wholeScale * big(x, y) + wholeOffset), d = wholeScale * detail(x, y);
      sxy += r * d; sxx += r * r; syy += d * d;
    }
  }
  const corr = sxy / Math.sqrt(sxx * syy);
  ok(corr > 0.95, `the tiles' detail is in the result (correlation with the true ripples ${corr.toFixed(4)})`);
}

// No seams: across every tile edge that lies inside the image, the error does not step.
{
  let worstStep = 0, naiveStep = 0;
  const naive = new Float32Array(W * H); // tiles pasted as they come, unaligned, later tiles on top
  for (const t of tiles) for (let j = 0; j < t.h; j++) for (let i = 0; i < t.w; i++) naive[(t.y + j) * W + t.x + i] = t.data[j * t.w + i];
  const step = (arr, a, b) => Math.abs((arr[a] - want(a)) - (arr[b] - want(b)));
  for (const t of tiles) {
    for (const x of [t.x, t.x + t.w]) {
      if (x <= 0 || x >= W) continue;
      for (let y = 0; y < H; y++) { worstStep = Math.max(worstStep, step(stitched, y * W + x, y * W + x - 1)); naiveStep = Math.max(naiveStep, step(naive, y * W + x, y * W + x - 1)); }
    }
    for (const y of [t.y, t.y + t.h]) {
      if (y <= 0 || y >= H) continue;
      for (let x = 0; x < W; x++) { worstStep = Math.max(worstStep, step(stitched, y * W + x, (y - 1) * W + x)); naiveStep = Math.max(naiveStep, step(naive, y * W + x, (y - 1) * W + x)); }
    }
  }
  ok(worstStep / range < 0.002 && naiveStep / range > 0.2,
    `no seam at the tile edges: largest error step ${(100 * worstStep / range).toFixed(3)} % of the range (unaligned tiles: ${(100 * naiveStep / range).toFixed(1)} %)`);
}

// A tile that is flat (no fit possible) leaves the whole pass there; masked-out pixels are not fitted.
{
  const flat = { x: 0, y: 0, w: 50, h: 40, data: new Float32Array(2000).fill(0.4) };
  ok(fitTile(flat, whole, W, null) === null, 'a flat tile has no fit');
  const res = stitchDepthTiles(whole, W, H, [flat]);
  ok(res.data.every((v, i) => v === whole[i]), 'a tile without a fit contributes the whole pass itself');
  const valid = new Uint8Array(W * H).fill(1);
  const t = tiles[0], spoiled = { ...t, data: Float32Array.from(t.data) };
  for (let j = 0; j < 30; j++) for (let i = 0; i < 30; i++) { spoiled.data[j * t.w + i] = 99; valid[(t.y + j) * W + t.x + i] = 0; }
  const a = fitTile(t, whole, W, valid), b = fitTile(spoiled, whole, W, valid);
  ok(Math.abs(a.scale - b.scale) < 1e-9 && Math.abs(a.offset - b.offset) < 1e-9, 'pixels outside `valid` do not change the fit');
}

// High detail levels 2 / 3 / 4: the plan draws the crop at level x the model side (never enlarged), covers it with tiles
// overlapping by >= 30 %, and a level that cannot add detail on a small crop gives the same plan as the level below.
{
  ok(JSON.stringify(HI_DETAIL_LEVELS) === '[0,2,3,4]' && TILE_OVERLAP === 0.3, 'levels Off / 2 / 3 / 4, overlap 0.3');
  const covers = (p) => {
    const hit = new Uint8Array(p.w * p.h);
    for (const t of p.tiles) for (let j = 0; j < t.h; j++) hit.fill(1, (t.y + j) * p.w + t.x, (t.y + j) * p.w + t.x + t.w);
    return hit.every((v) => v === 1);
  };
  const overlapOf = (p, side) => {
    const xs = [...new Set(p.tiles.map((t) => t.x))], ys = [...new Set(p.tiles.map((t) => t.y))];
    return Math.min(Infinity, ...xs.slice(1).map((x, k) => xs[k] + side - x), ...ys.slice(1).map((y, k) => ys[k] + side - y));
  };
  const counts = [];
  for (const [cw, ch] of [[2048, 1536], [2048, 2048], [1536, 2048]]) {
    for (const [model, side] of Object.entries(MODEL_SIDE)) {
      if (model === 'large') continue; // the same side as Small
      const row = [];
      for (const level of [2, 3, 4]) {
        const p = hiDetailPlan(cw, ch, side, level);
        const long = Math.min(Math.max(cw, ch), hiDetailSide(side, level));
        ok(Math.max(p.w, p.h) === long && p.tiles && p.tiles.every((t) => t.w <= side && t.h <= side) && covers(p) && overlapOf(p, side) >= TILE_OVERLAP * side,
          `${cw} x ${ch}, ${model} (${side} px), ${level}x: ${p.w} x ${p.h}, ${p.tiles.length} tiles, all covered, overlap ${overlapOf(p, side)} px`);
        row.push(`${level}x ${p.tiles.length}`);
      }
      counts.push(`${cw}x${ch} ${model}: ${row.join(', ')}`);
    }
  }
  console.log(`  tile counts (+1 whole-image pass each): ${counts.join(' | ')}`);
  ok(hiDetailPlan(400, 300, 518, 2).tiles === null && hiDetailPlan(400, 300, 518, 0).tiles === null, 'Off, or a crop within one tile: one pass');
  const p2 = hiDetailPlan(900, 600, 518, 2), p3 = hiDetailPlan(900, 600, 518, 3);
  ok(JSON.stringify(p2) === JSON.stringify(p3), 'a 900 px crop: 3x is the same plan as 2x (both at the crop own size)');
}

// The stitch stays exact at every level: the known surface as a level x side work image, tiles from the plan.
for (const level of [2, 3, 4]) {
  const side = Math.ceil(W / level);
  const plan = hiDetailPlan(W, H, side, level);
  const lt = plan.tiles.map((t, k) => {
    const s = [0.7, 1.9, 1.2, 0.45, 2.6, 1.05][k % 6], o = [0.3, -2, 5, 0.9, -0.4, 1.7][k % 6], os = Math.round(side * 0.77);
    return { ...t, data: resizeBilinear(fakeModel(t.x, t.y, t.w, t.h, os, os, s, o), os, os, t.w, t.h) };
  });
  const res = stitchDepthTiles(whole, W, H, lt, { feather: Math.round(side * TILE_OVERLAP) });
  const e = errOf(res.data, 2);
  ok(plan.w === W && plan.h === H && res.fits.every((f) => f && f.scale > 0) && e / range < 0.01,
    `${level}x (${side} px tiles, ${plan.tiles.length} tiles): stitched max error ${(100 * e / range).toFixed(3)} % of the range`);
}

console.log(`depth-tiles.test: ${checks} checks passed`);
