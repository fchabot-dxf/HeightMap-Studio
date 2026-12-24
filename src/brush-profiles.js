// src/brush-profiles.js — The brush profiles: the shape of a dab from its centre (t = 0) to its edge (t = 1), shared by the
// Photo brush and the Heightmap brush (heightmap.js) and meant for the layered canvas too. Pure JS, no DOM.
//
// Hardness h (0..1) is the same for every profile (Fred, 2026-12-24, as in bspline's brush): the share of the radius at
// full strength, a flat top; the profile is the SHAPE of the slope from there (u = 0) to the rim (u = 1). At Hardness 100%
// every profile is a flat top to the edge. A profile is data (BRUSH_PROFILES: id, label) plus its slope in SLOPES, or, for
// Ring, its own band. Custom is the user's own slope: a curve through points (curveFromPoints), passed in place of the id;
// it starts as the normal brush (Soft 2; Fred).
//   linear   a straight slope (a cone at Hardness 0, a chamfer above)
//   dome     a quarter circle: a round top, like a ball
//   soft1-3  S-curves, a round top into a soft foot: soft1 a small top and a long foot, soft2 the brush as it always was
//            (the default), soft3 a long round top and a short foot (Fred: "different ratio of curves", "different radius")
//   spike    drops fast, a point at the centre
//   plateau  a flat top and a steep rim
//   ring     a band from half the radius to the edge, nothing inside; Hardness flattens the band's own top
//   custom   the user's curve (the brush card's curve box)

export const BRUSH_PROFILES = [
  { id: 'linear', label: 'Linear' },
  { id: 'dome', label: 'Dome' },
  { id: 'soft1', label: 'Soft 1' },
  { id: 'soft2', label: 'Soft 2' },
  { id: 'soft3', label: 'Soft 3' },
  { id: 'spike', label: 'Spike' },
  { id: 'plateau', label: 'Plateau' },
  { id: 'ring', label: 'Ring' },
  { id: 'custom', label: 'Custom' },
];
export const DEFAULT_PROFILE = 'soft2';

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** A gentle S from 1 (u = 0) to 0 (u = 1), flat at both ends: a cubic whose top handle `a` and foot handle `b` set how big
 *  the round top and the round foot are (a + b <= 1, so the middle never goes vertical). */
function sCurve(a, b) {
  return (u) => {
    let lo = 0, hi = 1;
    for (let i = 0; i < 30; i++) {
      const m = (lo + hi) / 2, x = 3 * (1 - m) * (1 - m) * m * a + 3 * (1 - m) * m * m * (1 - b) + m * m * m;
      if (x < u) lo = m; else hi = m;
    }
    const m = (lo + hi) / 2;
    return (1 - m) ** 3 + 3 * (1 - m) * (1 - m) * m;
  };
}

/** Each profile's slope: 1 at u = 0 (the end of the flat top), 0 at u = 1 (the rim). */
const SLOPES = {
  linear: (u) => 1 - u,
  dome: (u) => Math.sqrt(Math.max(0, 1 - u * u)),
  soft1: sCurve(0.06, 0.92),
  soft2: (u) => { const s = 1 - u * u; return s * s; }, // the brush before profiles, exactly
  soft3: sCurve(0.92, 0.06),
  spike: (u) => (1 - u) ** 3,
  plateau: (u) => 1 - u ** 6,
};

/** Strength 0..1 of profile `kind` (an id, or a slope function: the Custom curve) at t = distance / radius (beyond 1
 *  gives 0), Hardness `h` (0..1). */
export function profileAt(kind, t, h = 0.7) {
  if (!(t <= 1)) return 0;
  if (t < 0) t = -t;
  h = clamp01(Number(h) || 0);
  if (kind === 'ring') { // the band 0.5..1, centred at 0.75: Soft 2's slope on each side of its flat top
    const u = Math.abs(t - 0.75) / 0.25;
    if (u >= 1) return 0;
    return u <= h ? 1 : SLOPES.soft2((u - h) / Math.max(1e-6, 1 - h));
  }
  if (t <= h) return 1;
  const slope = typeof kind === 'function' ? kind : SLOPES[kind] ?? SLOPES.soft2;
  return clamp01(slope((t - h) / Math.max(1e-6, 1 - h)));
}

/**
 * Strength of a dab of radius `rad` (px) at distance `d` (px) from its centre (or from the stroke's path): profileAt, with
 * a 1 px soft rim at Hardness 100% so the hard edge isn't jagged (below that every slope is already under the rim).
 */
export function brushWeightAt(d, rad, h, kind = DEFAULT_PROFILE) {
  const v = profileAt(kind, d / rad, h);
  return h >= 1 ? Math.min(v, clamp01(rad - d + 0.5)) : v;
}

/** Distance from (px, py) to the segment (ax, ay)-(bx, by). */
export function segmentDistance(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay, l2 = vx * vx + vy * vy;
  const t = l2 > 0 ? clamp01(((px - ax) * vx + (py - ay) * vy) / l2) : 0;
  return Math.hypot(px - ax - t * vx, py - ay - t * vy);
}

/**
 * The profile's picture: an SVG path ('d') of ONE side of the dab (Fred: not two-sided), the centre at the left, the edge
 * at the right, full strength at the top, in a box `w` x `h`. Drawn from profileAt, so the picture is the brush.
 */
export function profilePath(kind, hard, w = 40, h = 16, steps = 48) {
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    pts.push(`${(t * w).toFixed(1)},${(h - profileAt(kind, t, hard) * (h - 1)).toFixed(1)}`);
  }
  return `M0,${h} L${pts.join(' L')} L${w},${h} Z`;
}

/**
 * A curve through `points` ([[u, value], ...], u and value in 0..1): a monotone cubic (Fritsch-Carlson), so between two
 * points it never leaves their range (no overshoot); it may rise again between points (a ring of your own). Before the
 * first / after the last point the end value holds. Returns `(u) => value`. (The same curve as bspline's custom falloff,
 * core/falloff.js.)
 */
export function curveFromPoints(points) {
  const byU = new Map();
  for (const p of Array.isArray(points) ? points : []) if (Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])) byU.set(p[0], p[1]);
  const xs = [...byU.keys()].sort((a, b) => a - b), ys = xs.map((x) => byU.get(x));
  const n = xs.length;
  if (n === 0) return () => 0;
  if (n === 1) return () => ys[0];
  const d = [];
  for (let i = 0; i < n - 1; i++) d.push((ys[i + 1] - ys[i]) / Math.max(1e-9, xs[i + 1] - xs[i]));
  const m = new Array(n);
  m[0] = d[0]; m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
    const a = m[i] / d[i], b = m[i + 1] / d[i], s = a * a + b * b;
    if (s > 9) { const k = 3 / Math.sqrt(s); m[i] = k * a * d[i]; m[i + 1] = k * b * d[i]; }
  }
  return (u) => {
    if (!(u > xs[0])) return ys[0];
    if (!(u < xs[n - 1])) return ys[n - 1];
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (xs[mid] <= u) lo = mid; else hi = mid; }
    const hh = xs[hi] - xs[lo], v = (u - xs[lo]) / hh, v2 = v * v, v3 = v2 * v;
    return (2 * v3 - 3 * v2 + 1) * ys[lo] + (v3 - 2 * v2 + v) * hh * m[lo] + (-2 * v3 + 3 * v2) * ys[hi] + (v3 - v2) * hh * m[hi];
  };
}

/** `n` points sampled evenly from a profile's slope: where the Custom curve starts (the normal brush, Soft 2). */
export function curvePointsFromProfile(id = DEFAULT_PROFILE, n = 6) {
  const slope = SLOPES[id] ?? SLOPES.soft2;
  return Array.from({ length: n }, (_, i) => { const u = i / (n - 1); return [u, Math.round(clamp01(slope(u)) * 1000) / 1000]; });
}
