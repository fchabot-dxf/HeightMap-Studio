// src/depth-tiles.js — Pure helpers for "High detail" AI depth: overlapping tiles of a high-resolution crop, each run
// through the depth model, stitched onto one whole-image pass. No DOM, no model: the worker feeds it, Node tests it.

/** High detail levels in slider order: Off, then the crop at 2, 3 or 4 times the model's input side. */
export const HI_DETAIL_LEVELS = [0, 2, 3, 4];
/** Neighbouring High detail tiles overlap by this share of the tile side. */
export const TILE_OVERLAP = 0.3;
/** Each depth model's input side in px: its single-pass size, and the tile side of High detail. */
export const MODEL_SIDE = { small: 518, base: 700, large: 518 };

/** A W x H image fitted into `maxSide` (never enlarged, at least 16 px a side). */
export function fitSize(W, H, maxSide) {
  const s = Math.min(1, maxSide / Math.max(W, H));
  return { w: Math.max(16, Math.round(W * s)), h: Math.max(16, Math.round(H * s)) };
}
/** The long side a crop is drawn at for a High detail `level` (0 = Off: the model's own `side`). */
export const hiDetailSide = (side, level) => (level > 1 ? level * side : side);
/** The tiles over a w x h work image at `level`; null when the job is one pass (Off, or the image fits in one tile). */
export function hiDetailTiles(w, h, side, level) {
  const layout = level > 1 ? tileLayout(w, h, side, TILE_OVERLAP) : [];
  return layout.length > 1 ? layout : null;
}
/** High detail for a cropW x cropH crop: its work size and tiles (the worker draws the crop at the same size). */
export function hiDetailPlan(cropW, cropH, side, level) {
  const { w, h } = fitSize(cropW, cropH, hiDetailSide(side, level));
  return { w, h, tiles: hiDetailTiles(w, h, side, level) };
}

/**
 * Tiles of at most `tileSide` px covering a W x H image, neighbours overlapping by at least `overlap` x `tileSide`.
 * Along an axis no longer than `tileSide` there is one tile. Returns [{ x, y, w, h }] row by row.
 */
export function tileLayout(W, H, tileSide, overlap = 0.3) {
  const starts = (len) => {
    if (len <= tileSide) return [0];
    const step = tileSide * (1 - overlap);
    const n = Math.ceil((len - tileSide) / step) + 1;
    return Array.from({ length: n }, (_, k) => Math.round((k * (len - tileSide)) / (n - 1)));
  };
  const xs = starts(W), ys = starts(H), tw = Math.min(W, tileSide), th = Math.min(H, tileSide);
  const tiles = [];
  for (const y of ys) for (const x of xs) tiles.push({ x, y, w: tw, h: th });
  return tiles;
}

/**
 * Resample a sw x sh grid to dw x dh, bilinear, pixel centres aligned (a model output covers the same area as its input,
 * whatever its size). Non-finite samples stay non-finite where they are used.
 */
export function resizeBilinear(src, sw, sh, dw, dh) {
  if (sw === dw && sh === dh) return Float32Array.from(src);
  const out = new Float32Array(dw * dh);
  const fx = sw / dw, fy = sh / dh;
  for (let y = 0; y < dh; y++) {
    const sy = Math.max(0, Math.min(sh - 1, (y + 0.5) * fy - 0.5));
    const y0 = Math.floor(sy), y1 = Math.min(sh - 1, y0 + 1), ty = sy - y0;
    for (let x = 0; x < dw; x++) {
      const sx = Math.max(0, Math.min(sw - 1, (x + 0.5) * fx - 0.5));
      const x0 = Math.floor(sx), x1 = Math.min(sw - 1, x0 + 1), tx = sx - x0;
      const a = src[y0 * sw + x0], b = src[y0 * sw + x1], c = src[y1 * sw + x0], d = src[y1 * sw + x1];
      out[y * dw + x] = (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
    }
  }
  return out;
}

/**
 * Least-squares `scale`, `offset` so that scale * tile + offset matches `whole` over the tile's area (finite pixels where
 * `valid` is set, null = all). `null` when the fit is undefined (the tile is flat there, or has no usable pixel).
 */
export function fitTile(tile, whole, W, valid) {
  let n = 0, st = 0, sw = 0, stt = 0, stw = 0;
  for (let j = 0; j < tile.h; j++) {
    for (let i = 0; i < tile.w; i++) {
      const g = (tile.y + j) * W + tile.x + i;
      if (valid && !valid[g]) continue;
      const t = tile.data[j * tile.w + i], w = whole[g];
      if (!Number.isFinite(t) || !Number.isFinite(w)) continue;
      n++; st += t; sw += w; stt += t * t; stw += t * w;
    }
  }
  if (n < 2) return null;
  const varT = stt - (st * st) / n;
  if (!(varT > 1e-9 * n * (1 + (st / n) ** 2))) return null;
  const scale = (stw - (st * sw) / n) / varT;
  return { scale, offset: (sw - scale * st) / n };
}

/**
 * Stitch depth tiles onto the whole-image pass. `whole` is the whole pass resampled to the W x H grid; each tile is
 * { x, y, w, h, data } with `data` its depth resampled to w x h. Each tile is aligned to `whole` by fitTile (a tile whose
 * fit is undefined contributes `whole` itself), then the tiles are blended with weights that ramp from 0 at a tile edge
 * that lies inside the image to 1 at `feather` px from it (edges on the image border are not ramped). The result keeps
 * the whole pass's large shape (every tile is fitted to it) with the tiles' detail. Returns { data, fits }.
 */
export function stitchDepthTiles(whole, W, H, tiles, { feather = 1, valid = null } = {}) {
  const sum = new Float64Array(W * H), wsum = new Float64Array(W * H);
  const ramp = (d) => {
    const t = Math.min(1, (d + 0.5) / Math.max(1, feather));
    return t * t * (3 - 2 * t); // smoothstep: no kink where a ramp starts or ends
  };
  const fits = [];
  for (const tile of tiles) {
    const fit = fitTile(tile, whole, W, valid);
    fits.push(fit);
    const inL = tile.x > 0, inR = tile.x + tile.w < W, inT = tile.y > 0, inB = tile.y + tile.h < H;
    for (let j = 0; j < tile.h; j++) {
      const wy = (inT ? ramp(j) : 1) * (inB ? ramp(tile.h - 1 - j) : 1);
      for (let i = 0; i < tile.w; i++) {
        const wt = wy * (inL ? ramp(i) : 1) * (inR ? ramp(tile.w - 1 - i) : 1);
        const g = (tile.y + j) * W + tile.x + i;
        const v = fit ? fit.scale * tile.data[j * tile.w + i] + fit.offset : whole[g];
        if (!(wt > 0) || !Number.isFinite(v)) continue;
        sum[g] += wt * v;
        wsum[g] += wt;
      }
    }
  }
  const data = new Float32Array(W * H);
  for (let g = 0; g < W * H; g++) data[g] = wsum[g] > 0 ? sum[g] / wsum[g] : whole[g];
  return { data, fits };
}
