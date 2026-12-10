// src/mesh-simplify.js — Pure simplifier for a height-field top surface ("Simplify mesh" STL option). No DOM.

/**
 * Merge triangles of a height-field surface wherever that keeps it within `tolMm` (vertical) of the full surface.
 *
 * Input: `tris` = vertex index triples (vertex `v` is grid point (v % W, floor(v / W)) at height `z[v]` mm), all wound the
 * same way, forming a planar triangulation of grid points (the full mesh's top). `fixed[v]` = 1 for every vertex that must
 * stay (the surface's border, the outline the solid's walls and back are built through). Output: the kept triples, same
 * winding, using only the input's vertices.
 *
 * Method: repeated half-edge collapses. A free vertex v is moved onto one of its neighbours u (v's triangles that hold u
 * vanish, the others take u in place of v). A collapse is made only when every new triangle keeps the winding with a
 * non-zero area, so the triangulation stays planar with the same border (the boundary edges and fixed vertices never
 * change: the solid stays watertight), and the new surface stays within `tolMm` of the full one. The difference of two
 * piecewise-linear surfaces is largest at a vertex of their overlay, so the check is exact: every grid point inside or
 * on a new triangle, and every point where a new edge crosses a grid edge (vertical, horizontal or the cell diagonal from
 * (i, j) to (i + 1, j + 1) that the full mesh uses). Of the neighbours that pass, the one with the smallest error is taken.
 * Sweeps over all vertices repeat until a sweep makes no collapse.
 * `onFloor` (a solid at base 0, where z = 0 is the back): the top meets the back only where the full top does, so no
 * collapse may add an edge between two vertices at z = 0 or a triangle whose corners are all at z = 0.
 * `onProgress(pass, fraction)`, if given, hears how far the current sweep (pass 1, 2, ...) has got, every 4096 vertices.
 */
export function simplifyHeightTriangles(tris, W, H, z, fixed, tolMm, { onFloor = false, onProgress = null } = {}) {
  const T = tris.length / 3;
  const tv = Int32Array.from(tris);
  const alive = new Uint8Array(T).fill(1);
  const inc = Array.from({ length: W * H }, () => []);
  for (let t = 0; t < T; t++) for (let k = 0; k < 3; k++) inc[tv[3 * t + k]].push(t);
  if (!T) return tv;
  const gx = (v) => v % W, gy = (v) => (v - (v % W)) / W;
  const cross = (a, b, c) => (gx(b) - gx(a)) * (gy(c) - gy(a)) - (gy(b) - gy(a)) * (gx(c) - gx(a));
  const sign = Math.sign(cross(tv[0], tv[1], tv[2]));
  const tol = Math.max(0, Number(tolMm) || 0);

  // Largest |plane - full surface| over the grid points inside or on triangle (a, b, c); stops early above `limit`.
  const triErr = (a, b, c, limit) => {
    const xa = gx(a), ya = gy(a), xb = gx(b), yb = gy(b), xc = gx(c), yc = gy(c);
    const det = (xb - xa) * (yc - ya) - (yb - ya) * (xc - xa);
    const za = z[a], zb = z[b], zc = z[c];
    const A = ((zb - za) * (yc - ya) - (zc - za) * (yb - ya)) / det;
    const B = ((zc - za) * (xb - xa) - (zb - za) * (xc - xa)) / det;
    const C = za - A * xa - B * ya;
    const y0 = Math.min(ya, yb, yc), y1 = Math.max(ya, yb, yc);
    let worst = 0, lo = 0, hi = 0;
    const span = (y, x0, e0, x1, e1) => { // widen [lo, hi] by where edge (x0, e0)-(x1, e1) meets row y
      if (y < (e0 < e1 ? e0 : e1) || y > (e0 > e1 ? e0 : e1)) return;
      const x = e0 === e1 ? x0 : x0 + ((y - e0) * (x1 - x0)) / (e1 - e0), xx = e0 === e1 ? x1 : x;
      if (x < lo) lo = x;
      if (x > hi) hi = x;
      if (xx < lo) lo = xx;
      if (xx > hi) hi = xx;
    };
    for (let y = y0; y <= y1; y++) {
      lo = Infinity; hi = -Infinity;
      span(y, xa, ya, xb, yb); span(y, xb, yb, xc, yc); span(y, xc, yc, xa, ya);
      const row = y * W;
      for (let x = Math.ceil(lo - 1e-9), xe = Math.floor(hi + 1e-9); x <= xe; x++) {
        const d = Math.abs(A * x + B * y + C - z[row + x]);
        if (d > worst) { worst = d; if (worst > limit) return worst; }
      }
    }
    return worst;
  };
  // Full surface along a grid edge from grid point (x0, y0) to (x0 + dx, y0 + dy), at fraction f.
  const fullOn = (x0, y0, dx, dy, f) => {
    const p = y0 * W + x0;
    return f <= 0 ? z[p] : z[p] + f * (z[p + dy * W + dx] - z[p]);
  };
  // Largest |edge - full surface| where edge (p, q) crosses a grid edge; stops early above `limit`.
  const edgeErr = (p, q, limit) => {
    const x0 = gx(p), y0 = gy(p), x1 = gx(q), y1 = gy(q), zp = z[p], zq = z[q];
    let worst = 0;
    const at = (t, full) => {
      const d = Math.abs(zp + t * (zq - zp) - full);
      if (d > worst) worst = d;
      return worst > limit;
    };
    if (x1 !== x0) { // vertical grid lines x = k
      for (let k = Math.min(x0, x1) + 1; k < Math.max(x0, x1); k++) {
        const t = (k - x0) / (x1 - x0), y = y0 + t * (y1 - y0), j = Math.min(H - 2, Math.floor(y));
        if (at(t, fullOn(k, j, 0, 1, y - j))) return worst;
      }
    }
    if (y1 !== y0) { // horizontal grid lines y = k
      for (let k = Math.min(y0, y1) + 1; k < Math.max(y0, y1); k++) {
        const t = (k - y0) / (y1 - y0), x = x0 + t * (x1 - x0), i = Math.min(W - 2, Math.floor(x));
        if (at(t, fullOn(i, k, 1, 0, x - i))) return worst;
      }
    }
    const d0 = x0 - y0, d1 = x1 - y1;
    if (d1 !== d0) { // cell diagonals x - y = c
      for (let c = Math.min(d0, d1) + 1; c < Math.max(d0, d1); c++) {
        const t = (c - d0) / (d1 - d0), x = x0 + t * (x1 - x0), i = Math.min(W - 2, Math.floor(x));
        if (at(t, fullOn(i, i - c, 1, 1, x - i))) return worst;
      }
    }
    return worst;
  };

  // Error of collapsing v onto u (Infinity when it would fold or flatten a triangle); stops early above `limit`.
  const others = [], kept = [];
  const collapseErr = (v, u, limit) => {
    let worst = 0;
    others.length = 0; kept.length = 0;
    for (const t of inc[v]) { // the far corners of the triangles that vanish: u's edges to them exist already
      const a = tv[3 * t], b = tv[3 * t + 1], c = tv[3 * t + 2];
      if (a === u || b === u || c === u) kept.push(a + b + c - u - v);
    }
    for (const t of inc[v]) {
      const a = tv[3 * t], b = tv[3 * t + 1], c = tv[3 * t + 2];
      if (a === u || b === u || c === u) continue;
      const na = a === v ? u : a, nb = b === v ? u : b, nc = c === v ? u : c;
      if (Math.sign(cross(na, nb, nc)) !== sign) return Infinity;
      if (onFloor && z[na] === 0 && z[nb] === 0 && z[nc] === 0) return Infinity;
      worst = Math.max(worst, triErr(na, nb, nc, limit));
      if (worst > limit) return worst;
      for (const w of [na, nb, nc]) {
        if (w === u || others.includes(w)) continue;
        if (onFloor && z[u] === 0 && z[w] === 0 && !kept.includes(w)) return Infinity;
        others.push(w);
      }
    }
    for (const w of others) {
      worst = Math.max(worst, edgeErr(u, w, limit));
      if (worst > limit) return worst;
    }
    return worst;
  };
  const dropFrom = (list, t) => { const k = list.indexOf(t); if (k >= 0) list.splice(k, 1); };
  const collapse = (v, u) => {
    for (const t of inc[v]) {
      const o = 3 * t;
      if (tv[o] === u || tv[o + 1] === u || tv[o + 2] === u) {
        alive[t] = 0;
        for (let k = 0; k < 3; k++) if (tv[o + k] !== v) dropFrom(inc[tv[o + k]], t);
      } else {
        for (let k = 0; k < 3; k++) if (tv[o + k] === v) tv[o + k] = u;
        inc[u].push(t);
      }
    }
    inc[v] = [];
  };

  const nbrs = [];
  for (let changed = true, pass = 1; changed; pass++) {
    changed = false;
    for (let v = 0; v < W * H; v++) {
      if (onProgress && (v & 4095) === 0) onProgress(pass, v / (W * H));
      if (fixed[v] || !inc[v].length) continue;
      nbrs.length = 0;
      for (const t of inc[v]) for (let k = 0; k < 3; k++) { const w = tv[3 * t + k]; if (w !== v && !nbrs.includes(w)) nbrs.push(w); }
      let best = -1, bestErr = tol;
      for (const u of nbrs) {
        const e = collapseErr(v, u, bestErr);
        if (e <= bestErr) { best = u; bestErr = e; if (e <= tol * 1e-6) break; }
      }
      if (best >= 0) { collapse(v, best); changed = true; }
    }
  }
  let n = 0;
  for (let t = 0; t < T; t++) n += alive[t];
  const out = new Int32Array(3 * n);
  for (let t = 0, p = 0; t < T; t++) {
    if (!alive[t]) continue;
    out[p++] = tv[3 * t]; out[p++] = tv[3 * t + 1]; out[p++] = tv[3 * t + 2];
  }
  return out;
}
