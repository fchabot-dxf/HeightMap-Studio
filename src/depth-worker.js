// src/depth-worker.js — Browser Web Worker for Depth Anything V2, RMBG-1.4 background removal, and Swin2SR 2x upscaling.

const TRANSFORMERS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1';
const MODEL_SMALL = 'onnx-community/depth-anything-v2-small';
const MODEL_BASE = 'onnx-community/depth-anything-v2-base';
const MODEL_LARGE = 'onnx-community/depth-anything-v2-large';
const MODEL_RMBG = 'briaai/RMBG-1.4';
const MODEL_UPSCALE = 'Xenova/swin2SR-classical-sr-x2-64';

const isMobileDevice = () => typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');

const pipes = new Map();
let transformersPromise = null;

async function getTransformers() {
  if (!transformersPromise) {
    transformersPromise = import(TRANSFORMERS_URL).then((mod) => {
      if (mod.env) mod.env.allowLocalModels = false;
      return mod;
    });
  }
  return transformersPromise;
}

async function detectDevice() {
  const mobile = isMobileDevice();
  const deviceLabel = mobile ? 'Mobile' : 'PC';
  if (typeof navigator !== 'undefined' && navigator.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) {
        const hasF16 = adapter.features && adapter.features.has('shader-f16');
        return { mobile, deviceLabel, device: 'webgpu', dtype: hasF16 ? 'fp16' : 'fp32' };
      }
    } catch (_) {}
  }
  return { mobile, deviceLabel, device: 'wasm', dtype: 'q8' };
}

async function getCachedPipeline(cacheKey, task, modelId, cfg, onProgress) {
  if (pipes.has(cacheKey)) return pipes.get(cacheKey);
  const p = (async () => {
    const mod = await getTransformers();
    const load = (c) => mod.pipeline(task, modelId, {
      device: c.device,
      dtype: c.dtype,
      progress_callback: (info) => {
        if (!info) return;
        if (info.status === 'progress' && Number.isFinite(info.progress)) {
          onProgress({ phase: 'download', progress: Math.round(info.progress), backend: c.device, modelLabel: c.modelLabel, deviceLabel: c.deviceLabel });
        } else if (info.status === 'initiate' || info.status === 'ready') {
          onProgress({ phase: info.status, backend: c.device, modelLabel: c.modelLabel, deviceLabel: c.deviceLabel });
        }
      },
    });
    try {
      const pipe = await load(cfg);
      return { pipe, cfg, mod };
    } catch (err) {
      if (cfg.device !== 'wasm') {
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

self.addEventListener('message', async (ev) => {
  const { id, op = 'depth', bitmap, model = 'auto' } = ev.data || {};
  if (!id || !bitmap) return;
  const postProgress = (p) => self.postMessage({ id, type: 'progress', ...p });
  try {
    const hw = await detectDevice();

    if (op === 'remove-bg') {
      const cfg = { ...hw, modelLabel: 'RMBG-1.4', wasmDtype: 'fp32', dtype: hw.device === 'webgpu' ? hw.dtype : 'fp32' };
      const { pipe, cfg: used, mod } = await getCachedPipeline('rmbg', 'image-segmentation', MODEL_RMBG, cfg, postProgress);
      postProgress({ phase: 'infer', backend: used.device, modelLabel: used.modelLabel, deviceLabel: used.deviceLabel });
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
      const cfg = { ...hw, modelLabel: 'Swin2SR 2x', device: hw.device, dtype: 'fp32', wasmDtype: 'fp32' };
      const { pipe, cfg: used, mod } = await getCachedPipeline('upscale', 'image-to-image', MODEL_UPSCALE, cfg, postProgress);
      postProgress({ phase: 'infer', backend: used.device, modelLabel: used.modelLabel, deviceLabel: used.deviceLabel });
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
    const modelMap = {
      small: { id: MODEL_SMALL, label: 'Small', maxDim: 518 },
      base: { id: MODEL_BASE, label: 'Base', maxDim: 700 },
      large: { id: MODEL_LARGE, label: 'Large', maxDim: 518, dtype: hw.device === 'webgpu' ? 'fp32' : 'q8' },
    };
    const picked = modelMap[chosen];
    const cfg = { ...hw, modelLabel: picked.label, maxDim: picked.maxDim, dtype: picked.dtype || hw.dtype };
    let { pipe, cfg: used, mod } = await getCachedPipeline(`depth:${picked.id}:${cfg.dtype}`, 'depth-estimation', picked.id, cfg, postProgress);
    postProgress({ phase: 'infer', backend: used.device, modelLabel: used.modelLabel, deviceLabel: used.deviceLabel });
    const { ctx, w, h } = bitmapToCanvas(bitmap, used.maxDim || 518);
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
    const rawImg = new mod.RawImage(rgba, w, h, 4);
    let out = await pipe(rawImg);
    const extractDepth = (res) => {
      const depth = res && res.predicted_depth ? res.predicted_depth : null;
      if (!depth || !depth.data || !depth.dims) return null;
      const dims = depth.dims;
      const H = dims[dims.length - 2], W = dims[dims.length - 1];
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
      let mn = Infinity, mx = -Infinity, finite = 0;
      for (let i = 0; i < depth.data.length; i++) {
        if (mask && !mask[i]) continue;
        const v = depth.data[i];
        if (!Number.isFinite(v)) continue;
        finite++;
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
      if (finite === 0 || mx - mn <= 1e-6) return null;
      const span = mx - mn;
      const raw = new Float32Array(depth.data.length);
      for (let i = 0; i < depth.data.length; i++) {
        const v = depth.data[i];
        raw[i] = (mask && !mask[i]) || !Number.isFinite(v) ? 0 : (v - mn) / span;
      }
      return { W, H, raw, mask };
    };

    let parsed = extractDepth(out);
    if (!parsed && used.device !== 'wasm') {
      const wasmCfg = { ...cfg, device: 'wasm', dtype: 'q8' };
      const fb = await getCachedPipeline(`depth:${picked.id}:wasm-q8`, 'depth-estimation', picked.id, wasmCfg, postProgress);
      used = fb.cfg;
      postProgress({ phase: 'infer', backend: used.device, modelLabel: used.modelLabel, deviceLabel: used.deviceLabel });
      out = await fb.pipe(new fb.mod.RawImage(rgba, w, h, 4));
      parsed = extractDepth(out);
    }
    if (!parsed) throw new Error(`${picked.label} model produced empty/NaN depth (try Base or Small)`);
    const { W, H, raw, mask } = parsed;
    const xfer = mask ? [raw.buffer, mask.buffer] : [raw.buffer];
    self.postMessage({ id, type: 'done', W, H, data: raw, mask, hasAlpha, backend: used.device, modelLabel: used.modelLabel, deviceLabel: used.deviceLabel }, xfer);
  } catch (err) {
    self.postMessage({ id, type: 'error', message: (err && err.message) || String(err) });
  }
});
