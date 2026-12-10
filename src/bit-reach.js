// src/bit-reach.js — Pure "what the bit can't reach" for the Export tab's bit preview (display only). No DOM.
// The Shaper Origin is handheld: this only asks which places a bit of a given shape can get down to at all.

/**
 * The bit's cutting surface as height above its tip (mm) at `r` mm from its axis, for r within its radius.
 * flat: 0 (a flat end); ball: a sphere of the bit's radius; v: a cone of `angleDeg` included angle.
 */
export function bitProfile({ shape = 'flat', diameterMm = 3.175, angleDeg = 60 } = {}) {
  const R = Math.max(1e-6, Number(diameterMm) / 2);
  if (shape === 'ball') return (r) => R - Math.sqrt(Math.max(0, R * R - r * r));
  if (shape === 'v') {
    const k = 1 / Math.tan(((Math.max(1, Math.min(179, Number(angleDeg) || 60)) / 2) * Math.PI) / 180);
    return (r) => r * k;
  }
  return () => 0;
}

/**
 * The lowest the bit can cut at each grid point: the morphological opening of the air above the height field by the
 * bit's shape (the union of every bit position that stays out of the material), read as a height field; it is the
 * closing of the surface by the bit. `h` = surface heights in mm on a W x H grid whose points are `cellX` x `cellY` mm
 * apart. Beyond the grid there is no material (the bit can come in from the side). Returns Float32Array reach >= h.
 *
 * tip(p) = max over the bit's footprint d of (h(p + d) - profile(|d|))   the lowest tip height at bit position p
 * reach(q) = min over d of (tip(q - d) + profile(|d|))                   the lowest any bit position cuts at q
 */
export function bitReach(h, W, H, cellX, cellY, bit) {
  const R = Math.max(1e-6, Number(bit.diameterMm) / 2), prof = bitProfile(bit);
  const PX = Math.floor(R / cellX + 1e-9), PY = Math.floor(R / cellY + 1e-9);
  const offs = []; // [dy, dxMax, b(0), b(1), ..., b(dxMax)] per row of the footprint
  for (let dy = -PY; dy <= PY; dy++) {
    const ry = dy * cellY, w = Math.floor(Math.sqrt(Math.max(0, R * R - ry * ry)) / cellX + 1e-9);
    const b = new Float64Array(w + 1);
    for (let dx = 0; dx <= w; dx++) b[dx] = prof(Math.hypot(dx * cellX, ry));
    offs.push({ dy, w, b });
  }
  // tip on the grid padded by the footprint: a bit centred just off the edge still touches the edge.
  const TW = W + 2 * PX, TH = H + 2 * PY;
  const tip = new Float64Array(TW * TH).fill(-Infinity);
  for (let ty = 0; ty < TH; ty++) {
    const trow = ty * TW;
    for (const { dy, w, b } of offs) {
      const sy = ty - PY + dy;
      if (sy < 0 || sy >= H) continue;
      const srow = sy * W;
      for (let dx = -w; dx <= w; dx++) {
        const bd = b[dx < 0 ? -dx : dx], shift = dx - PX; // h index = tx + shift
        const t0 = Math.max(0, -shift), t1 = Math.min(TW, W - shift);
        for (let tx = t0; tx < t1; tx++) {
          const v = h[srow + tx + shift] - bd;
          if (v > tip[trow + tx]) tip[trow + tx] = v;
        }
      }
    }
  }
  const reach = new Float32Array(W * H).fill(Infinity);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (const { dy, w, b } of offs) {
      const trow = (y + PY - dy) * TW;
      for (let dx = -w; dx <= w; dx++) {
        const bd = b[dx < 0 ? -dx : dx], base = trow + PX - dx;
        for (let x = 0; x < W; x++) {
          const v = tip[base + x] + bd;
          if (v < reach[row + x]) reach[row + x] = v;
        }
      }
    }
  }
  return reach;
}

/** 1 where the bit leaves more than `minMm` of material above the surface (and `mask`, if given, has material). */
export function unreachable(h, reach, { minMm = 0.05, mask = null } = {}) {
  const out = new Uint8Array(h.length);
  for (let i = 0; i < h.length; i++) out[i] = (!mask || mask[i]) && reach[i] - h[i] > minMm ? 1 : 0;
  return out;
}
