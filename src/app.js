// src/app.js — Main UI controller for HeightMap Studio (Crop -> Depth Anything V2 -> 2D/3D + Eraser -> STL/PNG export).
import { processDepthGrid, gridSideForWidth, heightmapToMesh, trisToBinaryStl, heightmapToStep, applyBrushDab, applyPhotoBrushDab, applyMagicErase, DEFAULT_PX_PER_MM } from './heightmap.js';

const $ = (id) => document.getElementById(id);
const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
const maxPxPerMm = isMobile ? 4.5 : 5.0;
const maxCap = isMobile ? 480 : 800;

const badgeEl = $('model-badge');
const stageEl = $('stage');
const fileIn = $('file-input');
const cameraIn = $('camera-input');
const emptyEl = $('empty-state');
const canvas2d = $('view-2d');
const view3dEl = $('view-3d');
const viewSwitch = $('view-switch');
const progBox = $('progress-box');
const progMsg = $('progress-msg');
const progBar = $('progress-bar');
const cropGroup = $('crop-group');
const editGroup = $('edit-group');

const unitEl = $('in-unit'), widthEl = $('in-width'), depthEl = $('in-depth'), resEl = $('in-res');
const cutEl = $('in-cut'), smoothEl = $('in-smooth'), invertEl = $('in-invert');
const stlModeEl = $('in-stl-mode'), baseEl = $('in-base');
const valRes = $('val-res'), valCut = $('val-cut'), valSmooth = $('val-smooth');
const brushEl = $('in-brush'), hardEl = $('in-hard'), opEl = $('in-op');
const valBrush = $('val-brush'), valHard = $('val-hard'), valOp = $('val-op');
const undoBtn = $('btn-undo'), redoBtn = $('btn-redo'), brushToolsEl = $('brush-tools'), brushGroup = $('brush-group'), brushTitleEl = $('brush-title'), restoreBtn = $('btn-restore');
$('brush-slot').appendChild(brushGroup);

resEl.max = String(maxPxPerMm);
badgeEl.textContent = isMobile ? 'Mobile' : 'PC';

const worker = new Worker(new URL('./depth-worker.js', import.meta.url), { type: 'module' });
let jobSeq = 0;

let srcBitmap = null, photoRgba = null, origPhotoRgba = null, photoW = 0, photoH = 0, fileName = 'relief';
let crop = { x0: 0, y0: 0, x1: 1, y1: 1 };
let stageMode = 'empty'; // 'empty' | 'crop' | 'loading' | 'preview'
let viewMode = '2d'; // '2d' | '3d'
let raw = null, origRaw = null, mask = null, origMask = null, srcW = 0, srcH = 0;
let brushMode = 'off', painting = false, lastPaintPt = null, drag = null;
const undoStack = [], redoStack = [];
const photoUndoStack = [], photoRedoStack = [];
let threeState = null;
let threePromise = null;

function setPhotoFromBitmap(bmp) {
  if (srcBitmap && srcBitmap.close) srcBitmap.close();
  srcBitmap = bmp;
  photoW = bmp.width; photoH = bmp.height;
  const c = document.createElement('canvas'); c.width = photoW; c.height = photoH;
  const ctx = c.getContext('2d'); ctx.drawImage(bmp, 0, 0);
  photoRgba = ctx.getImageData(0, 0, photoW, photoH).data;
  origPhotoRgba = new Uint8ClampedArray(photoRgba);
  photoUndoStack.length = 0;
  photoRedoStack.length = 0;
}

const per = () => (unitEl.value === 'in' ? 25.4 : 1);
const widthMm = () => Math.max(1, (Number(widthEl.value) || 0) * per() || 120);
const depthMm = () => Math.max(0.5, (Number(depthEl.value) || 0) * per() || 12);
const baseMm = () => Math.max(0, (Number(baseEl.value) || 0) * per());

unitEl.addEventListener('change', () => {
  const prev = unitEl.value === 'in' ? 1 : 25.4;
  const next = per();
  const isIn = unitEl.value === 'in';
  const curDepth = Number(depthEl.value);
  depthEl.min = isIn ? '0.05' : '1';
  depthEl.max = isIn ? '2' : '50';
  depthEl.step = isIn ? '0.02' : '0.5';
  widthEl.value = Number(((Number(widthEl.value) * prev) / next).toFixed(2));
  depthEl.value = Number(((curDepth * prev) / next).toFixed(2));
  baseEl.value = Number(((Number(baseEl.value) * prev) / next).toFixed(2));
  renderAll();
});

for (const b of [$('btn-upload'), $('btn-upload-empty')]) {
  b.addEventListener('click', () => fileIn.click());
}
for (const b of [$('btn-camera'), $('btn-camera-empty')]) {
  b.addEventListener('click', () => cameraIn.click());
}

const loadImageFile = async (input) => {
  const f = input.files && input.files[0];
  input.value = '';
  if (!f) return;
  fileName = String(f.name || 'relief').replace(/\.[^.]+$/, '');
  setPhotoFromBitmap(await createImageBitmap(f));
  crop = { x0: 0, y0: 0, x1: 1, y1: 1 };
  raw = null; mask = null; origMask = null;
  setStage('crop');
};

fileIn.addEventListener('change', () => loadImageFile(fileIn));
cameraIn.addEventListener('change', () => loadImageFile(cameraIn));

function syncViewVisibility() {
  const show3d = stageMode === 'preview' && (viewMode === '3d' || viewMode === 'split');
  const show2d = stageMode === 'crop' || stageMode === 'loading' || (stageMode === 'preview' && (viewMode === '2d' || viewMode === 'split'));
  stageEl.classList.toggle('split', stageMode === 'preview' && viewMode === 'split');
  canvas2d.hidden = !show2d;
  view3dEl.hidden = !show3d;
  for (const b of viewSwitch.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.mode === viewMode));
}

function syncBrushLabels(next) {
  const isCrop = next === 'crop';
  brushTitleEl.textContent = isCrop ? 'Photo Brush' : 'Sculpt Depth';
  restoreBtn.textContent = isCrop ? 'Reset Photo Edits' : 'Reset Depth Edits';
  const labels = isCrop
    ? { off: 'Crop/Off', paint: 'Paint', burn: 'Burn', blur: 'Blur', erase: 'Erase', magic: 'Magic', restore: 'Restore' }
    : { off: 'Off', paint: 'Raise', burn: 'Lower', blur: 'Smooth', erase: 'Flatten', restore: 'Restore' };
  for (const b of brushToolsEl.querySelectorAll('button')) {
    const isMagic = b.dataset.brush === 'magic';
    b.hidden = isMagic && !isCrop;
    if (labels[b.dataset.brush]) b.textContent = labels[b.dataset.brush];
  }
  if (!isCrop && brushMode === 'magic') {
    brushMode = 'off';
    for (const b of brushToolsEl.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.brush === 'off'));
  }
}

function setStage(next) {
  stageMode = next;
  emptyEl.hidden = next !== 'empty';
  progBox.hidden = next !== 'loading';
  cropGroup.hidden = next !== 'crop';
  editGroup.hidden = next !== 'preview';
  brushGroup.hidden = next !== 'crop' && next !== 'preview';
  if (next === 'crop') $('brush-slot').appendChild(brushGroup);
  else if (next === 'preview') $('edit-brush-slot').appendChild(brushGroup);
  if (next === 'crop' || next === 'preview') syncBrushLabels(next);
  viewSwitch.hidden = next !== 'preview';
  $('btn-back-crop').hidden = next !== 'preview';
  $('btn-analyze').hidden = next !== 'crop';
  $('btn-upload').classList.toggle('primary', next === 'empty');
  canvas2d.style.cursor = (next === 'crop' || next === 'preview') && brushMode !== 'off' ? 'crosshair' : '';
  if (next === 'preview') {
    viewMode = !isMobile && window.innerWidth > 780 ? 'split' : '2d';
  } else {
    viewMode = '2d';
  }
  syncViewVisibility();
  renderAll();
}

function renderCrop() {
  if (!photoRgba || stageMode !== 'crop') return;
  const scale = Math.min(1, 700 / Math.max(photoW, photoH));
  const W = Math.max(40, Math.round(photoW * scale));
  const H = Math.max(40, Math.round(photoH * scale));
  canvas2d.width = W; canvas2d.height = H;
  const ctx = canvas2d.getContext('2d');
  ctx.clearRect(0, 0, W, H);
  const tmp = document.createElement('canvas'); tmp.width = photoW; tmp.height = photoH;
  tmp.getContext('2d').putImageData(new ImageData(photoRgba, photoW, photoH), 0, 0);
  ctx.drawImage(tmp, 0, 0, W, H);
  const x = crop.x0 * W, y = crop.y0 * H, w = (crop.x1 - crop.x0) * W, h = (crop.y1 - crop.y0) * H;
  ctx.fillStyle = 'rgba(0,0,0,0.5)';
  ctx.fillRect(0, 0, W, y);
  ctx.fillRect(0, y + h, W, H - (y + h));
  ctx.fillRect(0, y, x, h);
  ctx.fillRect(x + w, y, W - (x + w), h);
  ctx.strokeStyle = '#3b82f6';
  ctx.lineWidth = 2;
  ctx.strokeRect(x, y, w, h);
  const hs = 12;
  ctx.fillStyle = '#fff';
  for (const [hx, hy] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]) {
    ctx.fillRect(hx - hs / 2, hy - hs / 2, hs, hs);
    ctx.strokeRect(hx - hs / 2, hy - hs / 2, hs, hs);
  }
}

function currentProcessed(sideOverride = null) {
  const pxMm = Number(resEl.value) || DEFAULT_PX_PER_MM;
  const maxSide = sideOverride || gridSideForWidth(widthMm(), srcW, srcH, pxMm, maxCap);
  return processDepthGrid(raw, srcW, srcH, {
    cutoff: Number(cutEl.value) / 100,
    smooth: Number(smoothEl.value),
    invert: invertEl.checked,
    mask,
    maxSide,
  });
}

function render2dPreview() {
  if (!raw || stageMode !== 'preview' || (viewMode !== '2d' && viewMode !== 'split')) return;
  const { W, H, data, mask: outMask } = currentProcessed(640);
  canvas2d.width = W; canvas2d.height = H;
  const ctx = canvas2d.getContext('2d');
  const img = ctx.createImageData(W, H);
  for (let i = 0; i < data.length; i++) {
    const v = data[i], p = i * 4;
    if (outMask && !outMask[i]) {
      img.data[p] = 0; img.data[p + 1] = 0; img.data[p + 2] = 0; img.data[p + 3] = 0;
    } else if (v <= 0) {
      img.data[p] = 12; img.data[p + 1] = 12; img.data[p + 2] = 16; img.data[p + 3] = 255;
    } else {
      const g = Math.round(35 + v * 220);
      img.data[p] = g; img.data[p + 1] = g; img.data[p + 2] = g; img.data[p + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}

async function render3dPreview() {
  if (!raw || stageMode !== 'preview' || (viewMode !== '3d' && viewMode !== 'split')) return;
  if (!threeState) {
    if (!threePromise) {
      threePromise = (async () => {
        const [THREE, { OrbitControls }] = await Promise.all([
          import('three'),
          import('three/addons/controls/OrbitControls.js'),
        ]);
        const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
        renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
        renderer.domElement.style.width = '100%';
        renderer.domElement.style.height = '100%';
        renderer.domElement.style.display = 'block';
        view3dEl.appendChild(renderer.domElement);
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 5000);
        camera.up.set(0, 0, 1);
        camera.position.set(0, -140, 160);
        const controls = new OrbitControls(camera, renderer.domElement);
        controls.enableDamping = true;
        scene.add(new THREE.AmbientLight(0xffffff, 0.55));
        const dl = new THREE.DirectionalLight(0xffffff, 0.95);
        dl.position.set(80, -100, 220);
        scene.add(dl);
        const fill = new THREE.DirectionalLight(0x93c5fd, 0.25);
        fill.position.set(-100, 120, 80);
        scene.add(fill);
        const mesh = new THREE.Mesh(
          new THREE.BufferGeometry(),
          new THREE.MeshStandardMaterial({ color: 0xd8c3a5, roughness: 0.72, metalness: 0.05, side: THREE.DoubleSide }),
        );
        scene.add(mesh);
        const tick = () => {
          if ((viewMode === '3d' || viewMode === 'split') && stageMode === 'preview') {
            const r = view3dEl.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) {
              renderer.setSize(r.width, r.height, false);
              camera.aspect = r.width / r.height;
              camera.updateProjectionMatrix();
            }
            controls.update();
            renderer.render(scene, camera);
          }
          requestAnimationFrame(tick);
        };
        tick();
        threeState = { THREE, mesh, camera, controls };
        return threeState;
      })();
    }
    await threePromise;
  }
  const { tris, widthMm: w, heightMm: h, totalDepthMm: d } = heightmapToMesh(raw, srcW, srcH, {
    widthMm: widthMm(),
    depthMm: depthMm(),
    baseMm: baseMm(),
    solid: stlModeEl.value === 'solid',
    cutoff: Number(cutEl.value) / 100,
    smooth: Number(smoothEl.value),
    invert: invertEl.checked,
    mask,
    maxSide: 360,
  });
  const geom = new threeState.THREE.BufferGeometry();
  // Center geometry around origin
  const centered = new Float32Array(tris.length);
  for (let i = 0; i < tris.length; i += 3) {
    centered[i] = tris[i] - w / 2;
    centered[i + 1] = tris[i + 1] - h / 2;
    centered[i + 2] = tris[i + 2] - d / 2;
  }
  geom.setAttribute('position', new threeState.THREE.BufferAttribute(centered, 3));
  geom.computeVertexNormals();
  threeState.mesh.geometry.dispose();
  threeState.mesh.geometry = geom;
}

function renderAll() {
  const pxMm = Number(resEl.value) || DEFAULT_PX_PER_MM;
  if (raw) {
    const side = gridSideForWidth(widthMm(), srcW, srcH, pxMm, maxCap);
    const scale = Math.min(1, side / Math.max(srcW, srcH));
    valRes.textContent = `${pxMm.toFixed(1)} px/mm · ${Math.round(srcW * scale)}×${Math.round(srcH * scale)}`;
  } else {
    valRes.textContent = `${pxMm.toFixed(1)} px/mm`;
  }
  $('val-depth').textContent = `${Number(depthEl.value).toFixed(unitEl.value === 'in' ? 2 : 1)} ${unitEl.value}`;
  valCut.textContent = `${cutEl.value}%`;
  valSmooth.textContent = `${smoothEl.value}`;
  valBrush.textContent = `${brushEl.value} px`;
  valHard.textContent = `${hardEl.value}%`;
  const isMagic = stageMode === 'crop' && brushMode === 'magic';
  $('lbl-op').textContent = isMagic ? 'Tolerance' : 'Opacity';
  valOp.textContent = isMagic ? `${Math.round(Number(opEl.value) * 0.9)}` : `${opEl.value}%`;
  baseEl.disabled = stlModeEl.value !== 'solid';
  undoBtn.disabled = stageMode === 'crop' ? photoUndoStack.length === 0 : undoStack.length === 0;
  redoBtn.disabled = stageMode === 'crop' ? photoRedoStack.length === 0 : redoStack.length === 0;
  if (stageMode === 'crop') renderCrop();
  if (stageMode === 'preview') {
    if (viewMode === '2d' || viewMode === 'split') render2dPreview();
    if (viewMode === '3d' || viewMode === 'split') render3dPreview();
  }
}

for (const el of [widthEl, depthEl, baseEl, stlModeEl, resEl, cutEl, smoothEl, invertEl, brushEl, hardEl, opEl]) {
  el.addEventListener('input', renderAll);
}
stlModeEl.addEventListener('change', renderAll);

for (const btn of viewSwitch.querySelectorAll('button')) {
  btn.addEventListener('click', () => {
    viewMode = btn.dataset.mode;
    syncViewVisibility();
    renderAll();
  });
}

window.addEventListener('resize', () => {
  if (stageMode === 'preview' && viewMode === 'split' && window.innerWidth <= 780) {
    viewMode = '2d';
    syncViewVisibility();
    renderAll();
  }
});

$('btn-reset-crop').addEventListener('click', () => { crop = { x0: 0, y0: 0, x1: 1, y1: 1 }; renderCrop(); });
$('btn-back-crop').addEventListener('click', () => setStage('crop'));

async function runImageOp(op) {
  if (!photoRgba) return;
  setStage('loading');
  const sx = Math.round(crop.x0 * photoW);
  const sy = Math.round(crop.y0 * photoH);
  const sw = Math.max(8, Math.round((crop.x1 - crop.x0) * photoW));
  const sh = Math.max(8, Math.round((crop.y1 - crop.y0) * photoH));
  const cropped = await createImageBitmap(new ImageData(photoRgba, photoW, photoH), sx, sy, sw, sh);
  const id = ++jobSeq;
  const onMsg = async (ev) => {
    const m = ev.data || {};
    if (m.id !== id) return;
    if (m.deviceLabel && m.backend && m.modelLabel) {
      badgeEl.textContent = `${m.deviceLabel} · ${m.backend.toUpperCase()} · ${m.modelLabel}`;
    }
    if (m.type === 'progress') {
      if (m.phase === 'download' && Number.isFinite(m.progress)) {
        progMsg.textContent = `Loading ${m.modelLabel || ''} model (${m.backend})… ${m.progress}%`;
        progBar.style.width = `${m.progress}%`;
      } else if (m.phase === 'infer') {
        progMsg.textContent = `Running ${m.modelLabel || 'AI'} (${m.backend})…`;
        progBar.style.width = '100%';
      }
    } else if (m.type === 'image-done') {
      worker.removeEventListener('message', onMsg);
      const imgData = new ImageData(m.rgba, m.w, m.h);
      setPhotoFromBitmap(await createImageBitmap(imgData));
      crop = { x0: 0, y0: 0, x1: 1, y1: 1 };
      setStage('crop');
    } else if (m.type === 'done') {
      worker.removeEventListener('message', onMsg);
      raw = m.data; origRaw = new Float32Array(m.data);
      mask = m.mask || null; origMask = mask ? new Uint8Array(mask) : null;
      undoStack.length = 0;
      redoStack.length = 0;
      srcW = m.W; srcH = m.H;
      if (m.hasAlpha) cutEl.value = '0';
      setStage('preview');
    } else if (m.type === 'error') {
      worker.removeEventListener('message', onMsg);
      progMsg.textContent = `Error: ${m.message}`;
    }
  };
  worker.addEventListener('message', onMsg);
  const model = $('in-model') ? $('in-model').value : 'auto';
  worker.postMessage({ id, op, bitmap: cropped, model }, [cropped]);
}

$('btn-rmbg').addEventListener('click', () => runImageOp('remove-bg'));
$('btn-upscale').addEventListener('click', () => runImageOp('upscale'));
$('btn-analyze').addEventListener('click', () => runImageOp('depth'));

const normPt = (ev) => {
  const r = canvas2d.getBoundingClientRect();
  return { x: Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width))), y: Math.max(0, Math.min(1, (ev.clientY - r.top) / Math.max(1, r.height))) };
};

const pushUndo = () => {
  if (stageMode === 'crop' && photoRgba) {
    photoUndoStack.push(new Uint8ClampedArray(photoRgba));
    if (photoUndoStack.length > 15) photoUndoStack.shift();
    photoRedoStack.length = 0;
    undoBtn.disabled = false;
    redoBtn.disabled = true;
    return;
  }
  if (!raw) return;
  undoStack.push({ raw: new Float32Array(raw), mask: mask ? new Uint8Array(mask) : null });
  if (undoStack.length > 15) undoStack.shift();
  redoStack.length = 0;
  undoBtn.disabled = false;
  redoBtn.disabled = true;
};

const paintStrokeTo = (ev) => {
  if (brushMode === 'off') return;
  const isCrop = stageMode === 'crop' && photoRgba;
  const isPrev = stageMode === 'preview' && raw;
  if (!isCrop && !isPrev) return;
  const W = isCrop ? photoW : srcW, H = isCrop ? photoH : srcH;
  const p = normPt(ev), cx = p.x * W, cy = p.y * H;
  const radius = Math.max(2, (Number(brushEl.value) || 12) * (W / 320));
  const opts = { mode: brushMode, radius, hardness: Number(hardEl.value) / 100, opacity: Number(opEl.value) / 100 };
  if (isPrev && (brushMode === 'erase' || brushMode === 'restore') && !mask) {
    mask = new Uint8Array(srcW * srcH).fill(1);
    if (!origMask) origMask = new Uint8Array(mask);
  }
  const dab = (x, y) => (isCrop
    ? applyPhotoBrushDab(photoRgba, origPhotoRgba, photoW, photoH, x, y, opts)
    : applyBrushDab(raw, mask, srcW, srcH, x, y, opts));
  if (!lastPaintPt) {
    dab(cx, cy);
  } else {
    const dist = Math.hypot(cx - lastPaintPt.x, cy - lastPaintPt.y);
    const steps = Math.max(1, Math.ceil(dist / Math.max(1, radius * 0.3)));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      dab(lastPaintPt.x + (cx - lastPaintPt.x) * t, lastPaintPt.y + (cy - lastPaintPt.y) * t);
    }
  }
  lastPaintPt = { x: cx, y: cy };
  if (isCrop) renderCrop();
  else renderAll();
};

for (const btn of brushToolsEl.querySelectorAll('button')) {
  btn.addEventListener('click', () => {
    brushMode = btn.dataset.brush;
    for (const b of brushToolsEl.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.brush === brushMode));
    canvas2d.style.cursor = brushMode === 'off' ? '' : 'crosshair';
    renderAll();
  });
}

const doUndo = () => {
  if (stageMode === 'crop') {
    const prev = photoUndoStack.pop();
    if (!prev || !photoRgba) return;
    photoRedoStack.push(new Uint8ClampedArray(photoRgba));
    photoRgba = prev;
    renderAll();
    return;
  }
  const prev = undoStack.pop();
  if (!prev || !raw) return;
  redoStack.push({ raw: new Float32Array(raw), mask: mask ? new Uint8Array(mask) : null });
  raw = prev.raw; mask = prev.mask;
  renderAll();
};

const doRedo = () => {
  if (stageMode === 'crop') {
    const next = photoRedoStack.pop();
    if (!next || !photoRgba) return;
    photoUndoStack.push(new Uint8ClampedArray(photoRgba));
    photoRgba = next;
    renderAll();
    return;
  }
  const next = redoStack.pop();
  if (!next || !raw) return;
  undoStack.push({ raw: new Float32Array(raw), mask: mask ? new Uint8Array(mask) : null });
  raw = next.raw; mask = next.mask;
  renderAll();
};

undoBtn.addEventListener('click', doUndo);
redoBtn.addEventListener('click', doRedo);
window.addEventListener('keydown', (ev) => {
  if (!(ev.ctrlKey || ev.metaKey) || ev.target.tagName === 'INPUT' || ev.target.tagName === 'SELECT') return;
  const k = ev.key.toLowerCase();
  if (k === 'z' && !ev.shiftKey) { ev.preventDefault(); doUndo(); }
  else if (k === 'y' || (k === 'z' && ev.shiftKey)) { ev.preventDefault(); doRedo(); }
});

$('btn-restore').addEventListener('click', () => {
  if (stageMode === 'crop' && photoRgba && origPhotoRgba) {
    pushUndo();
    photoRgba = new Uint8ClampedArray(origPhotoRgba);
    renderAll();
    return;
  }
  if (!raw || !origRaw) return;
  pushUndo();
  raw = new Float32Array(origRaw);
  mask = origMask ? new Uint8Array(origMask) : null;
  renderAll();
});

canvas2d.addEventListener('pointerdown', (ev) => {
  if (stageMode === 'preview' && raw && brushMode !== 'off') {
    canvas2d.setPointerCapture(ev.pointerId);
    pushUndo();
    painting = true;
    lastPaintPt = null;
    paintStrokeTo(ev);
    return;
  }
  if (stageMode !== 'crop' || !photoRgba) return;
  if (brushMode === 'magic') {
    const p = normPt(ev);
    pushUndo();
    const tol = Math.round(Number(opEl.value) * 0.9);
    applyMagicErase(photoRgba, photoW, photoH, p.x * photoW, p.y * photoH, tol);
    renderCrop();
    return;
  }
  if (brushMode !== 'off') {
    canvas2d.setPointerCapture(ev.pointerId);
    pushUndo();
    painting = true;
    lastPaintPt = null;
    paintStrokeTo(ev);
    return;
  }
  const p = normPt(ev), tol = 0.08, near = (a, b) => Math.abs(a - b) < tol;
  const L = near(p.x, crop.x0), R = near(p.x, crop.x1), T = near(p.y, crop.y0), B = near(p.y, crop.y1);
  let kind = null;
  if (L && T) kind = 'nw'; else if (R && T) kind = 'ne'; else if (L && B) kind = 'sw'; else if (R && B) kind = 'se';
  else if (p.x >= crop.x0 && p.x <= crop.x1 && p.y >= crop.y0 && p.y <= crop.y1) kind = 'move';
  if (!kind) return;
  canvas2d.setPointerCapture(ev.pointerId);
  drag = { kind, start: p, orig: { ...crop } };
});

canvas2d.addEventListener('pointermove', (ev) => {
  if ((stageMode === 'crop' || stageMode === 'preview') && painting) { paintStrokeTo(ev); return; }
  if (!drag || stageMode !== 'crop') return;
  const p = normPt(ev), minS = 0.08, o = drag.orig;
  if (drag.kind === 'move') {
    const dx = Math.max(-o.x0, Math.min(1 - o.x1, p.x - drag.start.x));
    const dy = Math.max(-o.y0, Math.min(1 - o.y1, p.y - drag.start.y));
    crop = { x0: o.x0 + dx, y0: o.y0 + dy, x1: o.x1 + dx, y1: o.y1 + dy };
  } else {
    if (drag.kind.includes('w')) crop.x0 = Math.min(o.x1 - minS, Math.max(0, p.x));
    if (drag.kind.includes('e')) crop.x1 = Math.max(o.x0 + minS, Math.min(1, p.x));
    if (drag.kind.includes('n')) crop.y0 = Math.min(o.y1 - minS, Math.max(0, p.y));
    if (drag.kind.includes('s')) crop.y1 = Math.max(o.y0 + minS, Math.min(1, p.y));
  }
  renderCrop();
});

canvas2d.addEventListener('pointerup', () => { drag = null; painting = false; lastPaintPt = null; });
canvas2d.addEventListener('pointercancel', () => { drag = null; painting = false; lastPaintPt = null; });

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

$('btn-stl').addEventListener('click', () => {
  if (!raw) return;
  const pxPerMm = Number(resEl.value) || DEFAULT_PX_PER_MM;
  const wMm = widthMm(), dMm = depthMm();
  const { tris } = heightmapToMesh(raw, srcW, srcH, {
    widthMm: wMm, depthMm: dMm, baseMm: baseMm(), solid: stlModeEl.value === 'solid',
    cutoff: Number(cutEl.value) / 100, smooth: Number(smoothEl.value), invert: invertEl.checked, mask,
    maxSide: gridSideForWidth(wMm, srcW, srcH, pxPerMm, maxCap),
  });
  downloadBlob(new Blob([trisToBinaryStl(tris, fileName)], { type: 'application/octet-stream' }), `${fileName}-relief.stl`);
});

$('btn-step').addEventListener('click', () => {
  if (!raw) return;
  const stepText = heightmapToStep(raw, srcW, srcH, {
    widthMm: widthMm(), depthMm: depthMm(), baseMm: baseMm(), solid: stlModeEl.value === 'solid',
    cutoff: Number(cutEl.value) / 100, smooth: Number(smoothEl.value), invert: invertEl.checked, mask,
    maxSide: 64, label: fileName,
  });
  downloadBlob(new Blob([stepText], { type: 'application/step' }), `${fileName}-relief.step`);
});

$('btn-png').addEventListener('click', () => {
  if (!raw) return;
  const { W, H, data } = currentProcessed();
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const ctx = c.getContext('2d'), img = ctx.createImageData(W, H);
  for (let i = 0; i < data.length; i++) {
    const v = Math.round(Math.max(0, Math.min(1, data[i])) * 255), p = i * 4;
    img.data[p] = v; img.data[p + 1] = v; img.data[p + 2] = v; img.data[p + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  c.toBlob((blob) => { if (blob) downloadBlob(blob, `${fileName}-heightmap.png`); }, 'image/png');
});
