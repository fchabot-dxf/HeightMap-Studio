// src/depth-worker.js — Browser Web Worker for Depth Anything V2, RMBG-1.4 background removal, and Swin2SR 2x upscaling.
import { fillNonFinite } from './depth-fill.js';
import { tileLayout, resizeBilinear, stitchDepthTiles } from './depth-tiles.js';

const TRANSFORMERS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1';
const HF_HOST = 'https://huggingface.co';

// Every model the app downloads: id, licence and the byte size of each ONNX weight file it may fetch, per dtype.
// Sizes are from Hugging Face's public file listing (https://huggingface.co/api/models/<id>/tree/main/onnx), read
// 2026-12-09; config/preprocessor files add a few kB. Licences are the `license:` field of each model card.
const MODELS = {
  small: { id: 'onnx-community/depth-anything-v2-small', label: 'Small', licence: 'Apache-2.0', maxDim: 518,
    bytes: { fp32: 99060839, fp16: 49642442, q8: 27258801 } },
  base: { id: 'onnx-community/depth-anything-v2-base', label: 'Base', licence: 'CC-BY-NC-4.0', maxDim: 700,
    bytes: { fp32: 388917010, fp16: 194570657, q8: 102391398 } },
  large: { id: 'onnx-community/depth-anything-v2-large', label: 'Large', licence: 'CC-BY-NC-4.0', maxDim: 518,
    bytes: { fp32: 1336922232, fp16: 668656405, q8: 347424978 } },
  rmbg: { id: 'briaai/RMBG-1.4', label: 'RMBG-1.4', licence: 'bria-rmbg-1.4 (non-commercial)',
    bytes: { fp32: 176153355, fp16: 88217533, q8: 44403226 } },
  upscale: { id: 'Xenova/swin2SR-classical-sr-x2-64', label: 'Swin2SR 2x', licence: 'Apache-2.0',
    bytes: { fp32: 54428699, fp16: 32428109, q8: 21471413 } },
};
// transformers.js weight file name per dtype: onnx/model<suffix>.onnx
const DTYPE_SUFFIX = { fp32: '', fp16: '_fp16', q8: '_quantized' };
const weightUrl = (key, dtype) => `${HF_HOST}/${MODELS[key].id}/resolve/main/onnx/model${DTYPE_SUFFIX[dtype]}.onnx`;

// High detail: the crop at up to this many times the model's input side, in tiles of the input side overlapping by this much.
const HIRES_FACTOR = 2;
const TILE_OVERLAP = 0.3;

const pipes = new Map();
let transformersPromise = null;
const confirmWaits = new Map(); // job id -> resolve(answer) for a pending "download this model?" question

function getTransformers() {
  if (!transformersPromise) {
    transformersPromise = import(TRANSFORMERS_URL).then((mod) => {
      if (mod.env) mod.env.allowLocalModels = false;
      return mod;
    }, (err) => {
      transformersPromise = null; // a failed CDN import may succeed on the next try: don't keep the rejection
      throw new Error(`Could not load the AI library (${err.message || err})`);
    });
  }
  return transformersPromise;
}

async function detectDevice(mobile) {
  const deviceLabel = mobile ? 'Mobile' : 'PC';
  let note = null;
  if (typeof navigator !== 'undefined' && navigator.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) {
        const hasF16 = adapter.features && adapter.features.has('shader-f16');
        return { mobile, deviceLabel, device: 'webgpu', dtype: hasF16 ? 'fp16' : 'fp32' };
      }
    } catch (err) {
      note = `WebGPU is unavailable (${err.message || err}); using WASM (slower).`;
    }
  }
  return { mobile, deviceLabel, device: 'wasm', dtype: 'q8', note };
}

/** Ask the app before the first download of a model weight file; a file already in the browser cache needs no question. */
async function ensureDownloadAllowed(job, key, dtype) {
  let cacheNote = '';
  if (typeof caches !== 'undefined') {
    try {
      const cache = await caches.open('transformers-cache');
      if (await cache.match(weightUrl(key, dtype))) return;
    } catch (err) {
      cacheNote = ` (could not check the browser cache: ${err.message || err})`;
    }
  }
  const m = MODELS[key];
  const ok = await new Promise((resolve) => {
    confirmWaits.set(job.id, resolve);
    self.postMessage({ id: job.id, type: 'confirm-download', file: `${key}:${dtype}`, label: m.label, mb: Math.round(m.bytes[dtype] / 1e6), note: cacheNote });
  });
  if (!ok) {
    const err = new Error(`Download of the ${m.label} model declined.`);
    err.declined = true;
    throw err;
  }
}

async function getCachedPipeline(cacheKey, task, key, cfg, job) {
  if (pipes.has(cacheKey)) return pipes.get(cacheKey);
  const p = (async () => {
    const mod = await getTransformers();
    const load = async (c) => {
      await ensureDownloadAllowed(job, key, c.dtype);
      return mod.pipeline(task, MODELS[key].id, {
        device: c.device,
        dtype: c.dtype,
        progress_callback: (info) => {
          if (!info) return;
          if (info.status === 'progress' && Number.isFinite(info.progress) && /\.onnx/.test(info.file || '')) {
            job.post({ phase: 'download', progress: Math.round(info.progress), loadedMB: (info.loaded || 0) / 1e6, totalMB: (info.total || 0) / 1e6, backend: c.device, modelLabel: c.modelLabel, deviceLabel: c.deviceLabel });
          } else if (info.status === 'initiate' || info.status === 'ready') {
            job.post({ phase: info.status, backend: c.device, modelLabel: c.modelLabel, deviceLabel: c.deviceLabel });
          }
        },
      });
    };
    try {
      const pipe = await load(cfg);
      return { pipe, cfg, mod };
    } catch (err) {
      if (cfg.device !== 'wasm' && !err.declined) {
        self.postMessage({ id: job.id, type: 'note', message: `WebGPU could not load the ${cfg.modelLabel} model (${err.message || err}); using WASM (slower).` });
        const fallback = { ...cfg, device: 'wasm', dtype: cfg.wasmDtype || 'q8' };
        const pipe = await load(fallback);
        return { pipe, cfg: fallback, mod };
      }
      throw err;
    }
  })();
  pipes.set(cacheKey, p);
  try {
    return await p;
  } catch (err) {
    pipes.delete(cacheKey);
    throw err;
  }
}

function bitmapToCanvas(bitmap, maxDim) {
  const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(16, Math.round(bitmap.width * scale));
  const h = Math.max(16, Math.round(bitmap.height * scale));
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, w, h);
  if (typeof bitmap.close === 'function') bitmap.close();
  return { canvas, ctx, w, h };
}

/** The model's raw depth tensor as { data, W, H }, or null. */
function depthTensor(res) {
  const depth = res && res.predicted_depth ? res.predicted_depth : null;
  if (!depth || !depth.data || !depth.dims) return null;
  const dims = depth.dims;
  return { data: depth.data, H: dims[dims.length - 2], W: dims[dims.length - 1] };
}

/** Depth scaled to 0..1 over the pixels `mask` keeps (outside it: 0), NaN filled from neighbours; null when it is empty or flat. */
function normalizeDepth(data, W, H, mask) {
  let mn = Infinity, mx = -Infinity, finite = 0;
  for (let i = 0; i < data.length; i++) {
    if (mask && !mask[i]) continue;
    const v = data[i];
    if (!Number.isFinite(v)) continue;
    finite++;
    if (v < mn) mn = v;
    if (v > mx) mx = v;
  }
  if (finite === 0 || mx - mn <= 1e-6) return null;
  const span = mx - mn;
  const raw = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    raw[i] = mask && !mask[i] ? 0 : (Number.isFinite(v) ? (v - mn) / span : NaN);
  }
  const filled = fillNonFinite(raw, W, H, mask);
  return { raw, filled };
}

self.addEventListener('message', (ev) => {
  const d = ev.data || {};
  if (d.type === 'confirm-reply') {
    const resolve = confirmWaits.get(d.id);
    confirmWaits.delete(d.id);
    if (resolve) resolve(!!d.ok);
    return;
  }
  runJob(d);
});

async function runJob({ id, op = 'depth', bitmap, model = 'auto', mobile = false, tiled = false }) {
  if (!id || !bitmap) return;
  const job = { id, post: (p) => self.postMessage({ id, type: 'progress', ...p }) };
  try {
    const hw = await detectDevice(!!mobile);
    if (hw.note) self.postMessage({ id, type: 'note', message: hw.note });

    if (op === 'remove-bg') {
      const cfg = { ...hw, modelLabel: MODELS.rmbg.label, wasmDtype: 'fp32', dtype: hw.device === 'webgpu' ? hw.dtype : 'fp32' };
      const { pipe, cfg: used, mod } = await getCachedPipeline('rmbg', 'image-segmentation', 'rmbg', cfg, job);
      job.post({ phase: 'infer', backend: used.device, modelLabel: used.modelLabel, deviceLabel: used.deviceLabel });
      const { ctx, w, h } = bitmapToCanvas(bitmap, hw.mobile ? 768 : 1024);
      const imgData = ctx.getImageData(0, 0, w, h);
      const rawImg = new mod.RawImage(new Uint8ClampedArray(imgData.data.buffer), w, h, 4);
      const out = await pipe(rawImg);
      const item = Array.isArray(out) ? out[0] : out;
      const m = item && item.mask ? item.mask : null;
      if (!m || !m.data) throw new Error('Segmentation returned no mask');
      const rgba = new Uint8ClampedArray(imgData.data.buffer);
      const mw = m.width || w, mh = m.height || h;
      for (let y = 0; y < h; y++) {
        const my = Math.min(mh - 1, Math.round((y / Math.max(1, h - 1)) * (mh - 1)));
        for (let x = 0; x < w; x++) {
          const mx = Math.min(mw - 1, Math.round((x / Math.max(1, w - 1)) * (mw - 1)));
          rgba[(y * w + x) * 4 + 3] = m.data[my * mw + mx];
        }
      }
      self.postMessage({ id, type: 'image-done', w, h, rgba, backend: used.device, modelLabel: used.modelLabel, deviceLabel: used.deviceLabel }, [rgba.buffer]);
      return;
    }

    if (op === 'upscale') {
      const cfg = { ...hw, modelLabel: MODELS.upscale.label, device: hw.device, dtype: 'fp32', wasmDtype: 'fp32' };
      const { pipe, cfg: used, mod } = await getCachedPipeline('upscale', 'image-to-image', 'upscale', cfg, job);
      job.post({ phase: 'infer', backend: used.device, modelLabel: used.modelLabel, deviceLabel: used.deviceLabel });
      const { ctx, w, h } = bitmapToCanvas(bitmap, hw.mobile ? 320 : 480);
      const imgData = ctx.getImageData(0, 0, w, h);
      const rawImg = new mod.RawImage(new Uint8ClampedArray(imgData.data.buffer), w, h, 4);
      const res = await pipe(rawImg);
      const outImg = Array.isArray(res) ? res[0] : res;
      if (!outImg || !outImg.data) throw new Error('Upscaler returned no image');
      const ow = outImg.width, oh = outImg.height, ch = outImg.channels || 3;
      const rgba = new Uint8ClampedArray(ow * oh * 4);
      for (let i = 0; i < ow * oh; i++) {
        rgba[i * 4] = outImg.data[i * ch];
        rgba[i * 4 + 1] = outImg.data[i * ch + (ch > 1 ? 1 : 0)];
        rgba[i * 4 + 2] = outImg.data[i * ch + (ch > 2 ? 2 : 0)];
        rgba[i * 4 + 3] = ch === 4 ? outImg.data[i * ch + 3] : 255;
      }
      self.postMessage({ id, type: 'image-done', w: ow, h: oh, rgba, backend: used.device, modelLabel: used.modelLabel, deviceLabel: used.deviceLabel }, [rgba.buffer]);
      return;
    }

    // Default: Depth Anything V2
    const chosen = model === 'small' || model === 'base' || model === 'large'
      ? model
      : (!hw.mobile && hw.device === 'webgpu' ? 'base' : 'small');
    const picked = MODELS[chosen];
    const dtype = chosen === 'large' ? (hw.device === 'webgpu' ? 'fp32' : 'q8') : hw.dtype;
    const cfg = { ...hw, modelLabel: picked.label, maxDim: picked.maxDim, dtype };
    let { pipe, cfg: used, mod } = await getCachedPipeline(`depth:${picked.id}:${cfg.dtype}`, 'depth-estimation', chosen, cfg, job);
    job.post({ phase: 'infer', backend: used.device, modelLabel: used.modelLabel, deviceLabel: used.deviceLabel });
    const maxDim = used.maxDim || 518;
    const { canvas, ctx, w, h } = bitmapToCanvas(bitmap, tiled ? HIRES_FACTOR * maxDim : maxDim);
    // A crop no larger than one tile is the plain single pass (bitmapToCanvas gave the same canvas for both).
    const layout = tiled ? tileLayout(w, h, maxDim, TILE_OVERLAP) : [];
    const tiles = layout.length > 1 ? layout : null;
    const imgData = ctx.getImageData(0, 0, w, h);
    const rgba = new Uint8ClampedArray(imgData.data.buffer);
    const alpha = new Uint8Array(w * h);
    let hasAlpha = false;
    for (let i = 0; i < w * h; i++) {
      if (rgba[i * 4 + 3] >= 128) alpha[i] = 1;
      else {
        hasAlpha = true;
        alpha[i] = 0;
        rgba[i * 4] = 128; rgba[i * 4 + 1] = 128; rgba[i * 4 + 2] = 128; rgba[i * 4 + 3] = 255;
      }
    }
    const extractDepth = (res) => {
      const t = depthTensor(res);
      if (!t) return null;
      const { W, H } = t;
      const mask = hasAlpha ? new Uint8Array(W * H) : null;
      if (mask) {
        for (let y = 0; y < H; y++) {
          const sy = Math.min(h - 1, Math.round((y / Math.max(1, H - 1)) * (h - 1)));
          for (let x = 0; x < W; x++) {
            const sx = Math.min(w - 1, Math.round((x / Math.max(1, W - 1)) * (w - 1)));
            mask[y * W + x] = alpha[sy * w + sx];
          }
        }
      }
      const norm = normalizeDepth(t.data, W, H, mask);
      return norm && { W, H, mask, ...norm };
    };

    let parsed = null;
    if (tiles) {
      // High detail: one whole-image pass at the model's own size, then each tile; tiles are fitted to the whole pass.
      ctx.putImageData(imgData, 0, 0); // the crop with its transparent pixels greyed, as the model sees it
      const ws = maxDim / Math.max(w, h), ww = Math.max(16, Math.round(w * ws)), wh = Math.max(16, Math.round(h * ws));
      const small = new OffscreenCanvas(ww, wh).getContext('2d');
      small.drawImage(canvas, 0, 0, ww, wh);
      const wholeRgba = new Uint8ClampedArray(small.getImageData(0, 0, ww, wh).data.buffer);
      const n = tiles.length;
      job.post({ phase: 'infer', tile: 0, tiles: n, backend: used.device, modelLabel: used.modelLabel, deviceLabel: used.deviceLabel });
      let whole = depthTensor(await pipe(new mod.RawImage(wholeRgba, ww, wh, 4)));
      if (!(whole && normalizeDepth(whole.data, whole.W, whole.H, null)) && used.device !== 'wasm') {
        const fb = await getCachedPipeline(`depth:${picked.id}:wasm-q8`, 'depth-estimation', chosen, { ...cfg, device: 'wasm', dtype: 'q8' }, job);
        ({ pipe, cfg: used, mod } = fb);
        job.post({ phase: 'infer', tile: 0, tiles: n, backend: used.device, modelLabel: used.modelLabel, deviceLabel: used.deviceLabel });
        whole = depthTensor(await pipe(new mod.RawImage(wholeRgba, ww, wh, 4)));
      }
      if (whole && normalizeDepth(whole.data, whole.W, whole.H, null)) {
        const wholeHi = resizeBilinear(whole.data, whole.W, whole.H, w, h);
        const done = [];
        for (let k = 0; k < n; k++) {
          const t = tiles[k];
          job.post({ phase: 'infer', tile: k + 1, tiles: n, backend: used.device, modelLabel: used.modelLabel, deviceLabel: used.deviceLabel });
          const part = new Uint8ClampedArray(ctx.getImageData(t.x, t.y, t.w, t.h).data.buffer);
          const d = depthTensor(await pipe(new mod.RawImage(part, t.w, t.h, 4)));
          // A tile without depth has no fit: stitchDepthTiles keeps the whole pass there.
          done.push({ ...t, data: d ? resizeBilinear(d.data, d.W, d.H, t.w, t.h) : new Float32Array(t.w * t.h).fill(NaN) });
        }
        const mask = hasAlpha ? alpha : null;
        const { data } = stitchDepthTiles(wholeHi, w, h, done, { feather: Math.round(maxDim * TILE_OVERLAP), valid: mask });
        const norm = normalizeDepth(data, w, h, mask);
        parsed = norm && { W: w, H: h, mask, ...norm };
      }
    } else {
      const rawImg = new mod.RawImage(rgba, w, h, 4);
      let out = await pipe(rawImg);
      parsed = extractDepth(out);
      if (!parsed && used.device !== 'wasm') {
        const wasmCfg = { ...cfg, device: 'wasm', dtype: 'q8' };
        const fb = await getCachedPipeline(`depth:${picked.id}:wasm-q8`, 'depth-estimation', chosen, wasmCfg, job);
        used = fb.cfg;
        job.post({ phase: 'infer', backend: used.device, modelLabel: used.modelLabel, deviceLabel: used.deviceLabel });
        out = await fb.pipe(new fb.mod.RawImage(rgba, w, h, 4));
        parsed = extractDepth(out);
      }
    }
    if (!parsed) throw new Error(`${picked.label} model produced empty/NaN depth (try Base or Small)`);
    const { W, H, raw, mask, filled } = parsed;
    const xfer = mask ? [raw.buffer, mask.buffer] : [raw.buffer];
    self.postMessage({ id, type: 'done', W, H, data: raw, mask, hasAlpha, filled, backend: used.device, modelLabel: used.modelLabel, deviceLabel: used.deviceLabel }, xfer);
  } catch (err) {
    const message = err instanceof RangeError ? `${err.message} (likely out of memory)` : ((err && err.message) || String(err));
    self.postMessage({ id, type: 'error', message, declined: !!(err && err.declined) });
  }
}
