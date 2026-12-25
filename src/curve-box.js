// src/curve-box.js — a curve through nodes you drag, drawn in an <svg>: the brush's Custom shape and Tune's Curves
// (Fred, 2026-12-24: "a level setting with nodes"; the same box, so both work alike). It holds no state: `get()` gives the
// nodes ([[x, y], ...], both 0..1, x increasing) and `set(nodes, final, i)` takes them back (final: the drag or tap is over;
// i: the node being moved, -1 none), then the app calls draw().
// Drag a node; tap the box away from the nodes to add one there; tap a node twice to remove it (the end nodes stay).
// `freeEnds`: the end nodes move sideways too (Curves: black / white level); otherwise they stay at x 0 and 1 (the brush).

/**
 * opts: { W, H, pad (box units above / below the curve), padX (beside it), fill (shade under the curve), freeEnds, maxPts,
 *   evaluate(nodes) -> (x) => y, get(), set(nodes, final, i) }. Returns { draw(histogram?) }: histogram, an array of
 * counts from x 0 to 1, is drawn behind the curve (kept until the next one).
 */
export function mountCurveBox(svg, opts) {
  const { W = 300, H = 120, pad = 8, padX = 0, fill = false, freeEnds = false, maxPts = 12, evaluate, get, set } = opts;
  const iw = W - 2 * padX, ih = H - 2 * pad;
  const toBox = ([u, v]) => [padX + u * iw, H - pad - v * ih];
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const fromEv = (ev) => {
    const r = svg.getBoundingClientRect(), x = ((ev.clientX - r.left) / r.width) * W, y = ((ev.clientY - r.top) / r.height) * H;
    return [clamp01((x - padX) / iw), clamp01((H - pad - y) / ih)];
  };
  let hist = null;
  function draw(histogram) {
    if (histogram !== undefined) hist = histogram;
    const pts = get(), f = evaluate(pts);
    const line = Array.from({ length: 151 }, (_, i) => toBox([i / 150, clamp01(f(i / 150))]).map((n) => n.toFixed(1)).join(','));
    const grid = [0.25, 0.5, 0.75].map((g) => { const [x] = toBox([g, 0]), [, y] = toBox([0, g]); return `<line x1="${x}" y1="0" x2="${x}" y2="${H}" stroke="#2a3346"/><line x1="0" y1="${y}" x2="${W}" y2="${y}" stroke="#2a3346"/>`; }).join('');
    let bars = '';
    if (hist && hist.length) {
      const inner = hist.slice(1, -1), top = Math.max(1, ...(inner.length ? inner : hist)), bw = iw / hist.length;
      bars = hist.map((c, k) => { const h = Math.min(1, Math.sqrt(c / top)) * ih; return h > 0.3 ? `<rect x="${(padX + k * bw + 0.5).toFixed(1)}" y="${(H - pad - h).toFixed(1)}" width="${Math.max(0.5, bw - 1).toFixed(1)}" height="${h.toFixed(1)}" fill="#36405a"/>` : ''; }).join('');
    }
    const shape = fill ? `<path d="M${padX},${H} L${line.join(' L')} L${padX + iw},${H} Z" fill="rgba(59,130,246,.25)" stroke="#3b82f6" stroke-width="2"/>` : `<path d="M${line.join(' L')}" fill="none" stroke="#3b82f6" stroke-width="2.5"/>`;
    const dots = pts.map((p, i) => { const [x, y] = toBox(p); return `<circle data-i="${i}" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="7" fill="#fff" stroke="#3b82f6" stroke-width="2"/>`; }).join('');
    svg.innerHTML = `${bars}${grid}${shape}${dots}`;
  }
  let drag = null, lastTap = { i: -1, at: 0 };
  svg.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    const pts = get(), p = fromEv(ev), r = svg.getBoundingClientRect(), pxPerU = (r.width * iw) / W, pxPerV = (r.height * ih) / H;
    let i = -1, best = 16; // the nearest node within 16 px
    pts.forEach(([u, v], k) => { const d = Math.hypot((u - p[0]) * pxPerU, (v - p[1]) * pxPerV); if (d < best) { best = d; i = k; } });
    const now = performance.now();
    if (i > 0 && i < pts.length - 1 && lastTap.i === i && now - lastTap.at < 400) { // a second tap: remove it
      set(pts.filter((_, k) => k !== i), true, -1);
      lastTap = { i: -1, at: 0 };
      return;
    }
    if (i < 0 && pts.length < maxPts) { // a new node where the finger is, between the ends
      const u = Math.max(pts[0][0] + 0.01, Math.min(pts[pts.length - 1][0] - 0.01, p[0]));
      if (!(u > pts[0][0] && u < pts[pts.length - 1][0])) return;
      const next = [...pts.map((q) => [...q]), [u, p[1]]].sort((a, b) => a[0] - b[0]);
      i = next.findIndex((q) => q[0] === u);
      set(next, false, i);
    }
    if (i < 0) return;
    lastTap = { i, at: now };
    drag = { i };
    svg.setPointerCapture(ev.pointerId);
  });
  svg.addEventListener('pointermove', (ev) => {
    if (!drag) return;
    const [u, v] = fromEv(ev), i = drag.i, pts = get().map((q) => [...q]), last = pts.length - 1, r3 = (n) => Math.round(n * 1000) / 1000;
    pts[i][1] = r3(v);
    const lo = i > 0 ? pts[i - 1][0] + 0.02 : 0, hi = i < last ? pts[i + 1][0] - 0.02 : 1;
    if ((i > 0 && i < last) || freeEnds) pts[i][0] = r3(Math.max(lo, Math.min(hi, u)));
    set(pts, false, i);
  });
  for (const t of ['pointerup', 'pointercancel']) svg.addEventListener(t, () => { if (drag) { const i = drag.i; drag = null; set(get(), true, i); } });
  return { draw };
}
