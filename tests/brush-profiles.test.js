// tests/brush-profiles.test.js — Brush profiles (src/brush-profiles.js) and the strokes heightmap.js paints with them.
import assert from 'node:assert/strict';
import { BRUSH_PROFILES, DEFAULT_PROFILE, profileAt, brushWeightAt, segmentDistance, profilePath, curveFromPoints, curvePointsFromProfile } from '../src/brush-profiles.js';
import { applyBrushDab, applyPhotoBrushDab, beginBrushStroke, brushStrokeTo, BRUSH_STROKE_FRACTION } from '../src/heightmap.js';

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; console.log(`ok - ${m}`); };
const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol;
const ids = BRUSH_PROFILES.map((p) => p.id).filter((id) => id !== 'custom'); // Custom is a curve, passed as a function

// The brush as it always was (before profiles), to hold Soft 2 to it.
function oldWeight(dx, dy, rad, hard) {
  const d2 = dx * dx + dy * dy;
  if (d2 > rad * rad) return 0;
  const t = Math.sqrt(d2) / rad;
  if (t <= hard) return 1;
  const u = (t - hard) / Math.max(1e-6, 1 - hard);
  const s = 1 - u * u;
  return s * s;
}

{
  ok(DEFAULT_PROFILE === 'soft2' && BRUSH_PROFILES.map((p) => p.id).join() === 'linear,dome,soft1,soft2,soft3,spike,plateau,ring,custom', 'nine profiles, Soft 2 the default');
  let worst = 0;
  for (const hard of [0, 0.3, 0.7, 0.99]) for (let d = 0; d <= 12; d += 0.25) worst = Math.max(worst, Math.abs(brushWeightAt(d, 10, hard, 'soft2') - oldWeight(d, 0, 10, hard)));
  ok(worst < 1e-12, 'Soft 2 is the old brush exactly (below Hardness 100%)');
  let inRange = true;
  for (const id of ids) for (const hard of [0, 0.5, 1]) for (let t = 0; t <= 1.2; t += 0.01) { const v = profileAt(id, t, hard); if (!(v >= 0 && v <= 1)) inRange = false; if (t > 1 && v !== 0) inRange = false; }
  ok(inRange, 'every profile stays within 0..1 and is 0 past the edge');
  ok(ids.filter((id) => id !== 'ring').every((id) => profileAt(id, 0.4, 0.5) === 1 && profileAt(id, 0.99, 1) === 1 && profileAt(id, 0, 0) === 1), 'Hardness = the flat top for every profile; 100%: flat to the edge');
  ok(brushWeightAt(9.4, 10, 1) === 1 && brushWeightAt(10, 10, 1) === 0.5 && brushWeightAt(10.3, 10, 1) === 0, 'Hardness 100%: a 1 px soft rim');
  ok(near(profileAt('linear', 0.25, 0), 0.75) && near(profileAt('linear', 0.75, 0.5), 0.5), 'Linear: a straight slope after the flat top (a point at Hardness 0)');
  ok(near(profileAt('dome', 0.6, 0), 0.8), 'Dome: a quarter circle');
  const mid = ['soft1', 'soft2', 'soft3'].map((id) => profileAt(id, 0.5, 0));
  ok(mid[0] < 0.2 && mid[1] > 0.45 && mid[1] < 0.65 && mid[2] > 0.8, `Soft 1 / 2 / 3: a small, a middle, a long round top (half way: ${mid.map((v) => v.toFixed(2)).join(' / ')})`);
  ok(profileAt('ring', 0, 0.7) === 0 && profileAt('ring', 0.4, 0.7) === 0 && profileAt('ring', 0.75, 0) === 1 && profileAt('ring', 0.6, 0.5) < 1 && profileAt('ring', 0.6, 1) === 1, 'Ring: nothing inside half the radius, a band whose top Hardness flattens');
  const custom = curveFromPoints(curvePointsFromProfile());
  let cw = 0; for (let t = 0; t <= 1; t += 0.01) cw = Math.max(cw, Math.abs(profileAt(custom, t, 0) - profileAt('soft2', t, 0)));
  ok(curvePointsFromProfile().length === 6 && cw < 0.03, `Custom starts as the normal brush: 6 points on Soft 2 (worst ${cw.toFixed(3)})`);
  const bump = curveFromPoints([[0, 0.2], [0.5, 1], [1, 0]]);
  ok(near(bump(0), 0.2) && near(bump(0.5), 1) && bump(0.25) > 0.2 && bump(0.25) < 1 && bump(0.75) < 1, 'a custom curve goes through its points, rises between them without overshoot');
  ok(near(segmentDistance(5, 3, 0, 0, 10, 0), 3) && near(segmentDistance(13, 4, 0, 0, 10, 0), 5) && near(segmentDistance(2, 2, 1, 1, 1, 1), Math.SQRT2), 'segment distance: to the line, past an end, a point');
  ok(ids.every((id) => /^M0,16 L.* Z$/.test(profilePath(id, 0.7))) && /^M0,16 L0.0,1.0 /.test(profilePath(custom, 0)), 'each profile has its one-sided picture (the centre at the left), Custom too');
}

// A straight stroke's cross-section is the profile all along it (Raise, opacity 1 -> BRUSH_STROKE_FRACTION x the profile).
{
  const W = 120, H = 60, rad = 10;
  for (const id of ids) for (const hard of [0.2, 0.7]) {
    const raw = new Float32Array(W * H), stroke = beginBrushStroke();
    const dab = (x, y) => applyBrushDab(raw, null, W, H, x, y, { mode: 'paint', radius: rad, hardness: hard, opacity: 1, stroke, profile: id });
    for (let x = 20; x <= 100; x += 7) brushStrokeTo(stroke, x, 30, rad, dab); // an uneven pointer pace
    let worst = 0;
    for (const cx of [40, 55, 63.0, 77]) for (let y = 18; y <= 42; y++) {
      const want = BRUSH_STROKE_FRACTION * brushWeightAt(Math.abs(y - 30), rad, hard, id);
      worst = Math.max(worst, Math.abs(raw[y * W + Math.round(cx)] - want));
    }
    ok(worst < 1e-6, `${id} (hardness ${hard}): a straight stroke's cross-section is the profile, between dabs too (worst ${worst.toExponential(1)})`);
  }
}

// A stroke over the same place twice moves no further (the stroke's start values), whatever the profile.
{
  const W = 60, H = 40, raw = new Float32Array(W * H), stroke = beginBrushStroke();
  const dab = (x, y) => applyBrushDab(raw, null, W, H, x, y, { mode: 'paint', radius: 8, hardness: 0.5, opacity: 1, stroke, profile: 'dome' });
  for (const x of [10, 50, 10, 50]) brushStrokeTo(stroke, x, 20, 8, dab);
  ok(near(raw[20 * W + 30], BRUSH_STROKE_FRACTION), 'back and forth in one stroke: still one stroke\'s height');
}

// Blur and the Photo brush take the profile too: a Ring blur leaves the dab's middle alone; a Linear burn darkens the centre most.
{
  const W = 41, H = 41, raw = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) raw[i] = (i % 2) * 0.5;
  const before = raw[20 * W + 20];
  applyBrushDab(raw, null, W, H, 20, 20, { mode: 'blur', radius: 15, hardness: 0.7, opacity: 1, profile: 'ring' });
  ok(raw[20 * W + 20] === before && raw[20 * W + 33] !== (20 * W + 33) % 2 * 0.5, 'Blur with Ring: the middle untouched, the band blurred');
  const rgba = new Uint8ClampedArray(W * H * 4).fill(200);
  applyPhotoBrushDab(rgba, null, W, H, 20, 20, { mode: 'burn', radius: 10, hardness: 0, opacity: 1, profile: 'linear' });
  const at = (x) => rgba[(20 * W + x) * 4];
  ok(at(20) < at(25) && at(25) < at(29) && at(31) === 200, 'Photo Burn with Linear: darkest in the centre, fading straight to the edge');
}

console.log(`brush-profiles.test: ${checks} checks passed`);
