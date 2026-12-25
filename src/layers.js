// src/layers.js — Pure layer maths for the layered canvas (JOB 2; Fred, 2026-12-24). No DOM: Node tests run it directly.
//
// A layer is a height field the size of the canvas (W x H, heights 0..1) plus how it joins the layers under it:
//   { id, name, visible, opacity 0..1, blend, heights: Float32Array, dx, dy, effects: [{ kind, px }] }
// Layers sit bottom first (as in bspline). The photo is an ordinary layer (its grey, photoToHeights); nothing about the
// bottom layer is special. A height of 0 is see-through (as in bspline), so a new layer starts empty and every blend
// leaves the layers under it alone where nothing was painted.
//
// Blends, with h the layer's height and a its opacity, at a pixel where h > 0 (b = the result of the layers under it):
//   normal   b + (h - b) a             replace
//   add      b + h a                   raise
//   subtract b - h a                   carve
//   highest  b + (max(b, h) - b) a     only where it is higher
//   lowest   b + (min(b, h) - b) a     only where it is lower
// Each step is kept in 0..1, so what a layer adds is what you see. Effects (blur, grow, shrink, in pixels; invert, Fred
// 2026-12-24: "a normal invert", high becomes low) change the layer's own heights before it is joined; dx / dy shift it (the Select tool's move), outside the layer is see-through.

export const BLENDS = [
  { id: 'normal', label: 'Normal' },
  { id: 'add', label: 'Add' },
  { id: 'subtract', label: 'Subtract' },
  { id: 'highest', label: 'Highest' },
  { id: 'lowest', label: 'Lowest' },
];
export const EFFECTS = [
  { id: 'blur', label: 'Blur' },
  { id: 'grow', label: 'Grow' },
  { id: 'shrink', label: 'Shrink' },
  { id: 'invert', label: 'Invert', noPx: true },
];

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** A new empty layer (all see-through). */
export function newLayer(W, H, props = {}) {
  return { id: props.id || `l_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`, name: 'Layer', visible: true, opacity: 1, blend: 'normal', dx: 0, dy: 0, effects: [], ...props, heights: props.heights || new Float32Array(W * H) };
}

/** A photo's grey as heights (Rec. 709 luma; a see-through pixel is 0). rgba: W*H*4 bytes. */
export function photoToHeights(rgba, W, H) {
  const out = new Float32Array(W * H);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) out[i] = ((0.2126 * rgba[p] + 0.7152 * rgba[p + 1] + 0.0722 * rgba[p + 2]) / 255) * (rgba[p + 3] / 255);
  return out;
}

/** One blend step at one pixel (b below, h the layer, a its opacity); h <= 0 leaves b. */
export function blendPixel(blend, b, h, a) {
  if (!(h > 0) || !(a > 0)) return b;
  switch (blend) {
    case 'add': return clamp01(b + h * a);
    case 'subtract': return clamp01(b - h * a);
    case 'highest': return h > b ? clamp01(b + (h - b) * a) : b;
    case 'lowest': return h < b ? clamp01(b + (h - b) * a) : b;
    default: return clamp01(b + (h - b) * a); // normal
  }
}

// ---- effects ----

/** Box blur of radius r along rows then columns, 3 passes (close to a Gaussian of sigma ~ r). Returns a new array. */
export function blurHeights(src, W, H, r) {
  r = Math.round(r);
  if (r < 1) return Float32Array.from(src);
  let a = Float32Array.from(src), b = new Float32Array(src.length);
  const pass = (from, to, n, m, stride, step) => { // n lines of m samples; a line starts at i*stride, samples step apart
    for (let i = 0; i < n; i++) {
      const o = i * stride;
      let sum = 0;
      for (let k = -r; k <= r; k++) sum += from[o + Math.min(m - 1, Math.max(0, k)) * step];
      for (let j = 0; j < m; j++) {
        to[o + j * step] = sum / (2 * r + 1);
        sum += from[o + Math.min(m - 1, j + r + 1) * step] - from[o + Math.max(0, j - r) * step];
      }
    }
  };
  for (let k = 0; k < 3; k++) {
    pass(a, b, H, W, W, 1); [a, b] = [b, a];
    pass(a, b, W, H, 1, W); [a, b] = [b, a];
  }
  return a;
}

/** The highest (grow) or lowest (shrink) height within a disc of radius r around each pixel. Returns a new array. */
export function morphHeights(src, W, H, r, grow) {
  r = Math.round(r);
  if (r < 1) return Float32Array.from(src);
  const out = new Float32Array(src.length).fill(grow ? -Infinity : Infinity);
  const better = grow ? (x, y) => x > y : (x, y) => x < y;
  const rowBest = new Float32Array(W), q = new Int32Array(W);
  // The disc is a stack of rows: for each row offset dy, a sliding window of half-width w over the source row y + dy.
  // Beyond the edge the field continues as its edge value (a shrink does not eat in from the border).
  for (let dy = -r; dy <= r; dy++) {
    const w = Math.floor(Math.sqrt(r * r - dy * dy));
    for (let y = 0; y < H; y++) {
      const sy = Math.min(H - 1, Math.max(0, y + dy)), row = sy * W;
      // monotonic deque over x in [x - w, x + w]
      let head = 0, tail = 0, next = 0;
      for (let x = 0; x < W; x++) {
        const hi = Math.min(W - 1, x + w);
        while (next <= hi) {
          while (tail > head && !better(src[row + q[tail - 1]], src[row + next])) tail--; // it can never be the best again
          q[tail++] = next++;
        }
        while (q[head] < x - w) head++;
        rowBest[x] = src[row + q[head]];
      }
      const o = y * W;
      for (let x = 0; x < W; x++) if (better(rowBest[x], out[o + x])) out[o + x] = rowBest[x];
    }
  }
  return out;
}

/**
 * Invert: 1 - h. A drawn layer (`paintOnly`) flips only where it is painted, so its see-through stays see-through; the
 * photo and the height map cover the canvas and flip everywhere.
 */
export function invertHeights(src, paintOnly = false) {
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) out[i] = paintOnly && !(src[i] > 0) ? 0 : clamp01(1 - src[i]);
  return out;
}

/** The layer's heights after its effects, in order. The layer itself is not changed. */
export function effectHeights(layer, W, H) {
  let h = layer.heights;
  for (const fx of layer.effects || []) {
    if (fx.kind === 'invert') { h = invertHeights(h, layer.kind === 'paint'); continue; }
    if (!(fx.px > 0)) continue;
    if (fx.kind === 'blur') h = blurHeights(h, W, H, fx.px);
    else if (fx.kind === 'grow') h = morphHeights(h, W, H, fx.px, true);
    else if (fx.kind === 'shrink') h = morphHeights(h, W, H, fx.px, false);
  }
  return h;
}

// ---- the picture: every visible layer, bottom first ----

/**
 * The relief all the layers make. opts.solo: a layer id shown alone ("Show only this": that layer over nothing, its own
 * opacity and blend kept). opts.cache: a Map the caller keeps, so a layer's effects are worked out again only when its
 * heights array or effects change (set layer.rev after painting into its heights to say they changed).
 */
export function composite(layers, W, H, opts = {}) {
  const out = new Float32Array(W * H);
  for (const L of layers) {
    if (opts.solo ? L.id !== opts.solo : !L.visible) continue;
    const a = L.opacity == null ? 1 : L.opacity;
    if (!(a > 0)) continue;
    const h = cachedEffects(L, W, H, opts.cache);
    const dx = Math.round(L.dx || 0), dy = Math.round(L.dy || 0), blend = L.blend || 'normal';
    for (let y = 0; y < H; y++) {
      const sy = y - dy;
      if (sy < 0 || sy >= H) continue;
      const x0 = Math.max(0, dx), x1 = Math.min(W, W + dx), o = y * W, so = sy * W - dx;
      for (let x = x0; x < x1; x++) out[o + x] = blendPixel(blend, out[o + x], h[so + x], a);
    }
  }
  return out;
}

function cachedEffects(L, W, H, cache) {
  if (!L.effects || !L.effects.length) return L.heights;
  if (!cache) return effectHeights(L, W, H);
  const key = JSON.stringify(L.effects) + '|' + (L.rev || 0);
  const hit = cache.get(L.id);
  if (hit && hit.src === L.heights && hit.key === key) return hit.out;
  const out = effectHeights(L, W, H);
  cache.set(L.id, { src: L.heights, key, out });
  return out;
}

// ---- undo, one step per stroke: the box a stroke touched, before and after ----

/** The values of arr (W wide) inside the box [x0, x1) x [y0, y1), clipped to the field. */
export function takePatch(arr, W, H, x0, y0, x1, y1) {
  x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
  x1 = Math.min(W, Math.ceil(x1)); y1 = Math.min(H, Math.ceil(y1));
  const w = Math.max(0, x1 - x0), h = Math.max(0, y1 - y0), data = new arr.constructor(w * h);
  for (let y = 0; y < h; y++) data.set(arr.subarray((y0 + y) * W + x0, (y0 + y) * W + x0 + w), y * w);
  return { x0, y0, w, h, data };
}

/** Puts a patch back and returns what was there (so the same call does undo and redo). */
export function swapPatch(arr, W, patch) {
  const { x0, y0, w, h, data } = patch, old = new data.constructor(w * h);
  for (let y = 0; y < h; y++) {
    const o = (y0 + y) * W + x0;
    old.set(arr.subarray(o, o + w), y * w);
    arr.set(data.subarray(y * w, y * w + w), o);
  }
  return { x0, y0, w, h, data: old };
}

// ---- a moved layer's own grids (the height map's cut-outs and photo guide move with it) ----

/**
 * `a` (W x H, any typed array) with its content moved by dx, dy whole pixels, as composite shows a moved layer; the part
 * the move uncovers takes `fill`. Returns `a` itself when there is no move, else a new array of the same type.
 * With `box` { x0, y0, x1, y1 } (canvas pixels) only that part of the moved picture is returned (Apply crop on a moved
 * layer: the box's size, what the box showed).
 */
export function shiftGrid(a, W, H, dx, dy, fill = 0, box = null) {
  dx = Math.round(dx || 0); dy = Math.round(dy || 0);
  if (!a || (!dx && !dy && !box)) return a;
  const b = box || { x0: 0, y0: 0, x1: W, y1: H }, nW = b.x1 - b.x0, nH = b.y1 - b.y0;
  const out = new a.constructor(nW * nH);
  if (fill) out.fill(fill);
  for (let y = 0; y < nH; y++) {
    const sy = b.y0 + y - dy;
    if (sy < 0 || sy >= H) continue;
    const x0 = Math.max(0, dx - b.x0), x1 = Math.min(nW, W + dx - b.x0); // where the source row lands in the box
    if (x1 > x0) out.set(a.subarray(sy * W + b.x0 + x0 - dx, sy * W + b.x0 + x1 - dx), y * nW + x0);
  }
  return out;
}

// ---- the canvas changes size (a new analysis at its own size): the drawn layers follow ----

/** heights (w0 x h0) stretched to w1 x h1, bilinear (the corners map to the corners). Returns a new array. */
export function resampleHeights(src, w0, h0, w1, h1) {
  if (w0 === w1 && h0 === h1) return Float32Array.from(src);
  const out = new Float32Array(w1 * h1);
  const kx = w1 > 1 ? (w0 - 1) / (w1 - 1) : 0, ky = h1 > 1 ? (h0 - 1) / (h1 - 1) : 0;
  for (let y = 0; y < h1; y++) {
    const fy = y * ky, y0 = Math.floor(fy), y1 = Math.min(h0 - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < w1; x++) {
      const fx = x * kx, x0 = Math.floor(fx), x1 = Math.min(w0 - 1, x0 + 1), tx = fx - x0;
      const a = src[y0 * w0 + x0] + (src[y0 * w0 + x1] - src[y0 * w0 + x0]) * tx;
      const b = src[y1 * w0 + x0] + (src[y1 * w0 + x1] - src[y1 * w0 + x0]) * tx;
      out[y * w1 + x] = a + (b - a) * ty;
    }
  }
  return out;
}
