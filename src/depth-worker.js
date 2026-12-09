// src/depth-worker.js — Browser Web Worker for Depth Anything V2 (PC WebGPU Base, Mobile/WASM Small + q8 fallback).

const TRANSFORMERS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1';
const MODEL_SMALL = 'onnx-community/depth-anything-v2-small';
const MODEL_BASE = 'onnx-community/depth-anything-v2-base';

const isMobileDevice = () => typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');

let pipePromise = null;
let loadedInfo = null;

async function pickConfig() {
  const mobile = isMobileDevice();
  const deviceLabel = mobile ? 'Mobile' : 'PC';
  if (typeof navigator !== 'undefined' && navigator.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) {
        const hasF16 = adapter.features && adapter.features.has('shader-f16');
        return {
          device: 'webgpu',
          dtype: hasF16 ? 'fp16' : 'fp32',
          modelId: mobile ? MODEL_SMALL : MODEL_BASE,
          modelLabel: mobile ? 'Small' : 'Base',
          deviceLabel,
          maxDim: mobile ? 518 : 700,
        };
      }
    } catch (_) {}
  }
  return { device: 'wasm', dtype: 'q8', modelId: MODEL_SMALL, modelLabel: 'Small', deviceLabel, maxDim: 518 };
}

async function getPipeline(onProgress) {
  if (pipePromise) return pipePromise;
  pipePromise = (async () => {
    const mod = await import(TRANSFORMERS_URL);
    if (mod.env) mod.env.allowLocalModels = false;
    const cfg = await pickConfig();
    const runLoad = async (c) => mod.pipeline('depth-estimation', c.modelId, {
      device: c.device,
      dtype: c.dtype,
      progress_callback: (info) => {
        if (!info) return;
        if (info.status === 'progress' && Number.isFinite(info.progress)) {
          onProgress({ phase: 'download', progress: Math.round(info.progress), file: info.file || '', backend: c.device, modelLabel: c.modelLabel, deviceLabel: c.deviceLabel });
        } else if (info.status === 'initiate' || info.status === 'ready') {
          onProgress({ phase: info.status, backend: c.device, modelLabel: c.modelLabel, deviceLabel: c.deviceLabel });
        }
      },
    });
    try {
      loadedInfo = cfg;
      return await runLoad(cfg);
    } catch (err) {
      if (cfg.device !== 'wasm' || cfg.modelId !== MODEL_SMALL) {
        const fallback = { device: 'wasm', dtype: 'q8', modelId: MODEL_SMALL, modelLabel: 'Small', deviceLabel: cfg.deviceLabel, maxDim: 518 };
        loadedInfo = fallback;
        return await runLoad(fallback);
      }
      throw err;
    }
  })();
  try {
    return await pipePromise;
  } catch (err) {
    pipePromise = null;
    throw err;
  }
}

self.addEventListener('message', async (ev) => {
  const { id, bitmap } = ev.data || {};
  if (!id || !bitmap) return;
  try {
    const estimator = await getPipeline((p) => self.postMessage({ id, type: 'progress', ...p }));
    const info = loadedInfo || { device: 'wasm', modelLabel: 'Small', deviceLabel: 'PC', maxDim: 518 };
    self.postMessage({ id, type: 'progress', phase: 'infer', backend: info.device, modelLabel: info.modelLabel, deviceLabel: info.deviceLabel });
    const maxDim = info.maxDim || 518;
    const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(16, Math.round(bitmap.width * scale));
    const h = Math.max(16, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, w, h);
    if (typeof bitmap.close === 'function') bitmap.close();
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
    const mod = await import(TRANSFORMERS_URL);
    const rawImg = new mod.RawImage(rgba, w, h, 4);
    const out = await estimator(rawImg);
    const depth = out && out.predicted_depth ? out.predicted_depth : null;
    if (!depth || !depth.data || !depth.dims) throw new Error('Depth model returned no depth map');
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
    const raw = new Float32Array(depth.data.length);
    let mn = Infinity, mx = -Infinity;
    for (let i = 0; i < depth.data.length; i++) {
      if (mask && !mask[i]) continue;
      const v = depth.data[i];
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    const span = mx - mn > 1e-6 ? mx - mn : 1;
    for (let i = 0; i < depth.data.length; i++) {
      raw[i] = (mask && !mask[i]) ? 0 : (depth.data[i] - mn) / span;
    }
    const xfer = mask ? [raw.buffer, mask.buffer] : [raw.buffer];
    self.postMessage({ id, type: 'done', W, H, data: raw, mask, hasAlpha, backend: info.device, modelLabel: info.modelLabel, deviceLabel: info.deviceLabel }, xfer);
  } catch (err) {
    self.postMessage({ id, type: 'error', message: (err && err.message) || String(err) });
  }
});
