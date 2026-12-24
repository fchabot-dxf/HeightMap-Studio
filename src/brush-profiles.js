// src/brush-profiles.js — The brush profiles: the shape of a dab from its centre (t = 0) to its edge (t = 1), shared by the
// Photo brush and the Heightmap brush (heightmap.js) and meant for the layered canvas too. Pure JS, no DOM.
//
// Each profile is data (BRUSH_PROFILES: id, label, whether Hardness changes it) plus one formula in profileAt. Hardness h
// (0..1) means, per profile:
//   soft     flat core out to h, then a smooth bell (1 - u^2)^2 to the edge: the brush as it always was (the default)
//   dome     flat core out to h, then a quarter circle: a round top, like a ball
//   cone     a straight slope from the centre to the edge (strokes make a V); Hardness does nothing
//   flat     full strength to the edge, a 1 px soft rim; Hardness does nothing
//   chamfer  flat top out to h, then a straight slope: Hardness sets how much of the radius is slope
//   ring     strongest in a band near the edge, nothing in the middle; Hardness narrows the band

export const BRUSH_PROFILES = [
  { id: 'soft', label: 'Soft', hardness: true },
  { id: 'dome', label: 'Dome', hardness: true },
  { id: 'cone', label: 'Cone', hardness: false },
  { id: 'flat', label: 'Flat', hardness: false },
  { id: 'chamfer', label: 'Chamfer', hardness: true },
  { id: 'ring', label: 'Ring', hardness: true },
];
export const DEFAULT_PROFILE = 'soft';

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** The ring's band: centred at 1 - half-width, half-width from 0.5 (Hardness 0) down to 0.08 (Hardness 1). */
const ringHalf = (h) => Math.max(0.08, 0.5 * (1 - h));

/** Strength 0..1 of profile `kind` at t = distance / radius (beyond 1 gives 0), Hardness `h` (0..1). */
export function profileAt(kind, t, h = 0.7) {
  if (!(t <= 1)) return 0;
  if (t < 0) t = -t;
  h = clamp01(Number(h) || 0);
  const core = (t - h) / Math.max(1e-6, 1 - h); // 0 at the end of the flat core, 1 at the edge
  switch (kind) {
    case 'dome': return t <= h ? 1 : Math.sqrt(Math.max(0, 1 - core * core));
    case 'cone': return 1 - t;
    case 'flat': return 1;
    case 'chamfer': return t <= h ? 1 : 1 - core;
    case 'ring': {
      const hw = ringHalf(h), u = Math.abs(t - (1 - hw)) / hw;
      if (u >= 1) return 0;
      const s = 1 - u * u;
      return s * s;
    }
    default: { // soft
      if (t <= h) return 1;
      const s = 1 - core * core;
      return s * s;
    }
  }
}

/**
 * Strength of a dab of radius `rad` (px) at distance `d` (px) from its centre (or from the stroke's path). Flat gets a
 * 1 px soft rim so its edge isn't jagged; the others follow profileAt.
 */
export function brushWeightAt(d, rad, h, kind = DEFAULT_PROFILE) {
  if (kind === 'flat') return clamp01(rad - d + 0.5);
  return profileAt(kind, d / rad, h);
}

/** Distance from (px, py) to the segment (ax, ay)-(bx, by). */
export function segmentDistance(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay, l2 = vx * vx + vy * vy;
  const t = l2 > 0 ? clamp01(((px - ax) * vx + (py - ay) * vy) / l2) : 0;
  return Math.hypot(px - ax - t * vx, py - ay - t * vy);
}

/**
 * The profile's cross-section for its button: an SVG path ('d') of the filled shape across the whole dab (-1..1) in a
 * box `w` x `h`, the full strength at the top. Drawn from profileAt, so the picture is the brush.
 */
export function profilePath(kind, hard, w = 40, h = 16, steps = 40) {
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const x = -1 + (2 * i) / steps, v = kind === 'flat' ? (Math.abs(x) < 1 ? 1 : 0) : profileAt(kind, Math.abs(x), hard);
    pts.push(`${((x + 1) / 2 * w).toFixed(1)},${(h - v * (h - 1)).toFixed(1)}`);
  }
  return `M0,${h} L${pts.join(' L')} L${w},${h} Z`;
}
