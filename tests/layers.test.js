// tests/layers.test.js — Layer maths for the layered canvas (src/layers.js): blends, opacity, see-through 0, solo,
// move, effects (blur keeps the volume, grow / shrink by a disc), one undo patch per stroke, and a timing.
import assert from 'node:assert/strict';
import { BLENDS, blendPixel, newLayer, photoToHeights, composite, blurHeights, morphHeights, effectHeights, takePatch, swapPatch, resampleHeights, shiftGrid, invertHeights, EFFECTS } from '../src/layers.js';

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; console.log(`ok - ${m}`); };
const near = (a, b, t = 1e-6) => Math.abs(a - b) <= t;

// One pixel, every blend: b = 0.5 under, h = 0.8 or 0.2, opacity 1 and 0.5.
{
  const want = { normal: [0.8, 0.2, 0.65], add: [1, 0.7, 0.9], subtract: [0, 0.3, 0.1], highest: [0.8, 0.5, 0.65], lowest: [0.5, 0.2, 0.5] };
  for (const { id } of BLENDS) {
    const got = [blendPixel(id, 0.5, 0.8, 1), blendPixel(id, 0.5, 0.2, 1), blendPixel(id, 0.5, 0.8, 0.5)];
    ok(got.every((v, i) => near(v, want[id][i])), `${id}: ${got.map((v) => v.toFixed(2)).join(' ')} (want ${want[id].join(' ')})`);
  }
  ok(BLENDS.every(({ id }) => blendPixel(id, 0.5, 0, 1) === 0.5 && blendPixel(id, 0.5, 0.8, 0) === 0.5), 'a 0 height or a 0 opacity leaves what is under it, in every blend');
}

// The stack: bottom first, hidden layers skipped, "Show only this", a moved layer.
{
  const W = 4, H = 3, fill = (v) => new Float32Array(W * H).fill(v);
  const photo = newLayer(W, H, { id: 'photo', heights: fill(0.4) });
  const raise = newLayer(W, H, { id: 'raise', blend: 'add', opacity: 0.5, heights: fill(0) });
  raise.heights[W + 1] = 0.4; // one dab at (1, 1)
  const cap = newLayer(W, H, { id: 'cap', blend: 'lowest', heights: fill(0) });
  cap.heights.fill(0.5, 0, W); // the top row capped at 0.5
  const out = composite([photo, raise, cap], W, H);
  ok(near(out[0], 0.4) && near(out[W + 1], 0.6) && near(out[W + 2], 0.4), 'photo 0.4, plus half of a 0.4 dab = 0.6 there, 0.4 elsewhere');
  photo.heights[1] = 0.9;
  ok(near(composite([photo, raise, cap], W, H)[1], 0.5), 'Lowest caps the top row at 0.5');
  raise.visible = false;
  ok(near(composite([photo, raise, cap], W, H)[W + 1], 0.4), 'a hidden layer is left out');
  const solo = composite([photo, raise, cap], W, H, { solo: 'raise' });
  ok(near(solo[W + 1], 0.2) && solo[0] === 0, 'Show only this: that layer alone over nothing (even when hidden), its opacity kept');
  raise.visible = true; raise.dx = 2; raise.dy = 1;
  const moved = composite([photo, raise], W, H);
  ok(near(moved[2 * W + 3], 0.6) && near(moved[W + 1], 0.4), 'moved by (2, 1): the dab is drawn at (3, 2)');
  raise.dx = -3;
  ok(composite([newLayer(W, H), raise], W, H).every((v) => v === 0), 'moved off the canvas: nothing of it is drawn');
}

// The photo's grey.
{
  const rgba = new Uint8Array([255, 255, 255, 255, 255, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 0]);
  const h = photoToHeights(rgba, 4, 1);
  ok(near(h[0], 1) && near(h[1], 0.2126, 1e-4) && h[2] === 0 && h[3] === 0, 'photo grey: white 1, red 0.21, black 0, see-through 0');
}

// Effects.
{
  const W = 41, H = 41, c = 20 * W + 20, spot = new Float32Array(W * H);
  spot[c] = 1;
  const b = blurHeights(spot, W, H, 3);
  const sum = b.reduce((s, v) => s + v, 0);
  ok(near(sum, 1, 1e-4) && b[c] < 0.05 && b[c] > b[c + 3] && near(b[c + 3], b[c - 3]) && near(b[c + 3 * W], b[c + 3]), `blur r 3: volume kept (${sum.toFixed(5)}), the peak spread evenly`);
  const g = morphHeights(spot, W, H, 5, true);
  const inDisc = (k) => { const x = (k % W) - 20, y = Math.floor(k / W) - 20; return x * x + y * y <= 25; };
  ok(g.every((v, k) => (v === 1) === inDisc(k)), 'grow r 5: a dot becomes a disc of radius 5');
  const s = morphHeights(g, W, H, 2, false);
  const inSmall = (k) => { const x = (k % W) - 20, y = Math.floor(k / W) - 20; return x * x + y * y <= 9; };
  ok(s.every((v, k) => (v === 1) === inSmall(k)) , 'shrink r 2: that disc becomes radius 3');
  const plate = new Float32Array(W * H).fill(0.7);
  ok(morphHeights(plate, W, H, 4, false).every((v) => near(v, 0.7)), 'shrink does not eat in from the canvas border');
  const L = newLayer(W, H, { heights: spot, effects: [{ kind: 'grow', px: 2 }, { kind: 'blur', px: 1 }] });
  const e = effectHeights(L, W, H);
  ok(e !== spot && spot[c] === 1 && spot[c + 1] === 0 && e[c + 1] > 0.5, 'effects run in order on a copy; the painted heights stay');
  const cache = new Map();
  const a1 = composite([L], W, H, { cache }), hit = cache.get(L.id).out;
  composite([L], W, H, { cache });
  ok(cache.get(L.id).out === hit && near(a1[c], e[c]), 'effects are worked out once while the layer does not change');
  L.rev = 1;
  composite([L], W, H, { cache });
  ok(cache.get(L.id).out !== hit, 'and again after painting (rev)');
}

// Undo per stroke: the box a stroke touched.
{
  const W = 10, H = 8, h = new Float32Array(W * H).map((_, i) => i / 100);
  const before = Float32Array.from(h);
  const patch = takePatch(h, W, H, 7.5, -2, 14, 3); // clipped to x 7..10, y 0..3
  ok(patch.x0 === 7 && patch.y0 === 0 && patch.w === 3 && patch.h === 3, 'the patch box is clipped to the canvas');
  for (let y = 0; y < 3; y++) for (let x = 7; x < 10; x++) h[y * W + x] = 1; // the stroke
  const after = Float32Array.from(h);
  const redo = swapPatch(h, W, patch);
  ok(h.every((v, i) => v === before[i]), 'undo puts the box back');
  swapPatch(h, W, redo);
  ok(h.every((v, i) => v === after[i]), 'the same call redoes it');
  ok(patch.data.length === 9, 'only the touched box is kept (9 of 80 values)');
}

// Timing: five 800 x 800 layers, one with a blur.
{
  const W = 800, H = 800, Ls = [];
  for (let k = 0; k < 5; k++) Ls.push(newLayer(W, H, { blend: BLENDS[k].id, opacity: 0.8, heights: new Float32Array(W * H).map((_, i) => ((i * (k + 3)) % 997) / 997) }));
  Ls[2].effects = [{ kind: 'blur', px: 4 }];
  const cache = new Map();
  let t = performance.now();
  composite(Ls, W, H, { cache });
  const first = performance.now() - t;
  t = performance.now();
  composite(Ls, W, H, { cache });
  const again = performance.now() - t;
  ok(again < 400, `five 800 x 800 layers: ${first.toFixed(0)} ms with the blur, ${again.toFixed(0)} ms after (cached)`);
}

// a new analysis at another size: the drawn layers are stretched to it (corners stay, a ramp stays a ramp)
{
  const w0 = 5, h0 = 3, src = new Float32Array(w0 * h0).map((_, i) => (i % w0) / (w0 - 1));
  const out = resampleHeights(src, w0, h0, 9, 5);
  ok(out.length === 45 && out[0] === 0 && Math.abs(out[8] - 1) < 1e-6 && Math.abs(out[44] - 1) < 1e-6, 'resample: 5 x 3 -> 9 x 5, the corners kept');
  ok([...out].every((v, i) => Math.abs(v - (i % 9) / 8) < 1e-6), 'resample: a left-to-right ramp stays the same ramp');
  ok(resampleHeights(src, w0, h0, w0, h0) !== src && resampleHeights(src, w0, h0, w0, h0).every((v, i) => v === src[i]), 'resample: same size gives a copy');
}

// a moved layer's own grids: shifted as composite shows the layer; uncovered = fill; a box cuts what it shows
{
  const W = 6, H = 4, src = new Float32Array(W * H).map((_, i) => (i + 1) / 32);
  const L = newLayer(W, H, { heights: src, dx: 2, dy: -1 });
  const shown = composite([L], W, H), moved = shiftGrid(src, W, H, 2, -1);
  ok([...moved].every((v, i) => v === shown[i]), 'shiftGrid: the same picture composite shows for a moved layer');
  ok(shiftGrid(src, W, H, 0, 0) === src, 'shiftGrid: no move gives the array itself');
  const m = shiftGrid(new Uint8Array(W * H), W, H, 3, 0, 1);
  ok(m instanceof Uint8Array && m[0] === 1 && m[2] === 1 && m[3] === 0, 'shiftGrid: keeps the type; the uncovered part takes the fill (a mask: kept)');
  const box = { x0: 1, y0: 1, x1: 5, y1: 3 }, cut = shiftGrid(src, W, H, 2, -1, 0, box);
  ok(cut.length === 8 && [...cut].every((v, i) => v === shown[(box.y0 + Math.floor(i / 4)) * W + box.x0 + (i % 4)]), 'shiftGrid: with a box, what the box showed of the moved layer');
  ok([...shiftGrid(src, W, H, 0, 0, 0, box)].every((v, i) => v === src[(1 + Math.floor(i / 4)) * W + 1 + (i % 4)]), 'shiftGrid: a box with no move is a plain cut');
}


// Invert (Fred, 2026-12-24: "a normal invert"): high becomes low; a drawn layer flips only where it is painted (its
// see-through stays); the photo and the height map flip everywhere; an effect, so the layer's own heights are kept.
{
  const W = 4, H = 1, h = Float32Array.from([0, 0.25, 0.5, 1]);
  ok([...invertHeights(h)].join() === '1,0.75,0.5,0', 'invertHeights: 1 - h everywhere');
  ok([...invertHeights(h, true)].join() === '0,0.75,0.5,0', 'invertHeights: a drawn layer keeps its see-through');
  const paint = newLayer(W, H, { kind: 'paint', heights: h, effects: [{ kind: 'invert' }] });
  const map = newLayer(W, H, { kind: 'analysis', heights: h, effects: [{ kind: 'invert' }] });
  ok([...effectHeights(paint, W, H)].join() === '0,0.75,0.5,0' && [...effectHeights(map, W, H)].join() === '1,0.75,0.5,0', 'effectHeights: Invert by the layer\'s kind');
  ok(h.join() === '0,0.25,0.5,1', 'Invert leaves the layer\'s own heights');
  const cache = new Map(), base = newLayer(W, H, { heights: new Float32Array(W).fill(0.2) });
  const before = composite([base, map], W, H, { cache });
  map.effects = [];
  const after = composite([base, map], W, H, { cache });
  ok(Math.abs(before[3] - 0.2) < 1e-6 && after[3] === 1, 'composite: Invert on and off (the cache follows the effects)');
  ok(EFFECTS.find((e) => e.id === 'invert')?.noPx === true, 'EFFECTS: Invert has no size');
}
console.log(`layers.test: ${checks} checks passed`);
