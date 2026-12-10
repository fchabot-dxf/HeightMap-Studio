// tests/bit-reach.test.js — Bit preview (src/bit-reach.js): where a flat / ball / V bit can't get down to.
import assert from 'node:assert/strict';
import { bitProfile, bitReach, unreachable } from '../src/bit-reach.js';

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; console.log(`ok - ${m}`); };

const cell = 0.1; // mm between grid points
const grid = (Wmm, Hmm, f) => {
  const W = Math.round(Wmm / cell) + 1, H = Math.round(Hmm / cell) + 1, h = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) h[y * W + x] = f(x * cell, y * cell);
  return { W, H, h };
};

// Profiles
{
  const ball = bitProfile({ shape: 'ball', diameterMm: 3 }), v = bitProfile({ shape: 'v', diameterMm: 6, angleDeg: 90 }), flat = bitProfile({ shape: 'flat', diameterMm: 3 });
  ok(ball(0) === 0 && Math.abs(ball(1.5) - 1.5) < 1e-12 && Math.abs(v(2) - 2) < 1e-12 && flat(1.4) === 0, 'profiles: ball is a 1.5 mm sphere, a 90 deg V rises 1 mm per mm, flat is flat');
}

// A ball of radius r can't reach the bottom of a slot narrower than 2r; it does reach the bottom of a wider one.
{
  const slot = (widthMm) => grid(20, 8, (x) => (Math.abs(x - 10) < widthMm / 2 - 1e-9 ? 0 : 5)); // 5 mm deep slot along y
  const ball = { shape: 'ball', diameterMm: 3 };
  const narrow = slot(2.2), wide = slot(4);
  const mid = (g) => Math.round(4 / cell) * g.W + Math.round(10 / cell); // the middle of the slot, 4 mm from its ends
  const rN = bitReach(narrow.h, narrow.W, narrow.H, cell, cell, ball), rW = bitReach(wide.h, wide.W, wide.H, cell, cell, ball);
  // Analytic: the ball rests on the slot's top edges at x = +-1.05 (the last plateau samples are 1.1 mm from the centre).
  const want = 5 - (1.5 - Math.sqrt(1.5 ** 2 - 1.1 ** 2));
  ok(Math.abs(rN[mid(narrow)] - want) < 1e-4, `ball r 1.5 mm in a 2.2 mm slot (< 2r) stops ${rN[mid(narrow)].toFixed(3)} mm above the 0 bottom (analytic ${want.toFixed(3)})`);
  const missN = unreachable(narrow.h, rN), missW = unreachable(wide.h, rW);
  ok(missN[mid(narrow)] === 1, 'the bottom of the narrow slot is marked unreachable');
  ok(missW[mid(wide)] === 0 && Math.abs(rW[mid(wide)]) < 1e-6, 'the bottom of a 4 mm slot (> 2r) is reached at its centre');
  let floorMiss = 0;
  for (let x = 0; x < wide.W; x++) if (wide.h[40 * wide.W + x] === 0 && missW[40 * wide.W + x]) floorMiss++;
  ok(floorMiss > 0, `a ball still leaves the bottom corners of the wide slot (${floorMiss} grid points per row)`);
  let plateauMiss = 0;
  for (let i = 0; i < wide.h.length; i++) if (wide.h[i] === 5 && missW[i]) plateauMiss++;
  ok(plateauMiss === 0, 'the flat top is reached everywhere (also at the grid edge: the bit can come from the side)');
}

// A flat bit leaves the corners of a pocket, and reaches the rest of its floor and walls' foot.
{
  const g = grid(20, 20, (x, y) => (x > 5 && x < 15 && y > 5 && y < 15 ? 0 : 5)); // 10 x 10 mm pocket, 5 mm deep
  const flat = { shape: 'flat', diameterMm: 3 };
  const reach = bitReach(g.h, g.W, g.H, cell, cell, flat), miss = unreachable(g.h, reach);
  const at = (x, y) => Math.round(y / cell) * g.W + Math.round(x / cell);
  ok(miss[at(5.1, 5.1)] && miss[at(14.9, 14.9)] && miss[at(5.1, 14.9)] && miss[at(14.9, 5.1)], 'the 4 pocket corners are unreachable for a 3 mm flat bit');
  ok(!miss[at(10, 10)] && !miss[at(5.1, 10)] && !miss[at(10, 14.9)] && reach[at(5.1, 10)] === 0, 'the centre and the floor along the walls are reached');
  // Exactly the corner area outside the bit's 1.5 mm radius: the reached floor near a corner ends on the arc.
  ok(!miss[at(5.1 + 1.5 - 1.5 * Math.SQRT1_2 + 0.2, 5.1 + 1.5 - 1.5 * Math.SQRT1_2 + 0.2)] && miss[at(5.1 + 0.2, 5.1 + 0.2)], 'the leftover corner follows the bit\'s round end');
  let count = 0;
  for (let i = 0; i < miss.length; i++) count += miss[i];
  const cornerArea = 4 * (1.5 * 1.5 - (Math.PI * 1.5 * 1.5) / 4) / (cell * cell); // 4 x (square - quarter disc) in grid points
  ok(Math.abs(count - cornerArea) < 0.35 * cornerArea, `unreachable area ${count} grid points ~ 4 corners outside a 1.5 mm radius (${cornerArea.toFixed(0)})`);
}

// A V bit reaches the bottom of a valley whose walls are less steep than its cone, not of a steeper one.
{
  const valley = (slope) => grid(16, 4, (x) => Math.min(6, slope * Math.abs(x - 8)));
  const v60 = { shape: 'v', diameterMm: 6, angleDeg: 60 }; // the cone rises 1.732 mm per mm
  const gentle = valley(1), steep = valley(4);
  const mid = (g) => Math.round(2 / cell) * g.W + Math.round(8 / cell);
  const rG = bitReach(gentle.h, gentle.W, gentle.H, cell, cell, v60), rS = bitReach(steep.h, steep.W, steep.H, cell, cell, v60);
  ok(unreachable(gentle.h, rG)[mid(gentle)] === 0, '60 deg V bit reaches the bottom of a 45 deg valley');
  ok(unreachable(steep.h, rS)[mid(steep)] === 1, `60 deg V bit does not reach the bottom of a 76 deg valley (stops ${rS[mid(steep)].toFixed(2)} mm up)`);
}

// Display only: the mask needs material; speed at the preview sizes (2D 640 x 480, 3D 360 x 270, 120 mm wide).
{
  const g = grid(20, 20, () => 0);
  ok(unreachable(g.h, new Float32Array(g.h.length).fill(1), { mask: new Uint8Array(g.h.length) }).every((v) => v === 0), 'no tint where there is no material');
  for (const [W, H] of [[640, 480], [360, 270]]) {
    const c = 120 / (W - 1);
    const h = new Float32Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) h[y * W + x] = 6 * Math.abs(Math.sin(x / 17) * Math.cos(y / 23));
    for (const bit of [{ shape: 'flat', diameterMm: 3.175 }, { shape: 'ball', diameterMm: 6.35 }, { shape: 'v', diameterMm: 12.7, angleDeg: 60 }]) {
      const t0 = performance.now();
      bitReach(h, W, H, c, c, bit);
      console.log(`  timing ${W} x ${H}, ${bit.shape} ${bit.diameterMm} mm: ${(performance.now() - t0).toFixed(0)} ms`);
    }
  }
}
console.log(`bit-reach.test: ${checks} checks passed`);
