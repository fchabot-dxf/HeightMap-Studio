// src/app.js — Main UI controller for HeightMap Studio (Crop -> Depth Anything V2 -> 2D/3D + Eraser -> STL/PNG export).
import { processDepthGrid, gridSideForWidth, heightmapToMesh, trisToBinaryStl, heightmapToStep, photometricStereoDepth, textureShadingDepth, adjustPhotoTone, transformPhotoRgba, applyBrushDab, applyPhotoBrushDab, applyMagicErase, DEFAULT_PX_PER_MM } from './heightmap.js';
import { saveProject, getProject, listProjects, deleteProject } from './projects.js';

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
const stageTabs = $('stage-tabs');
const viewSwitch = $('view-switch');
const progBox = $('progress-box');
const progMsg = $('progress-msg');
const progBar = $('progress-bar');
const cropGroup = $('crop-group');
const editGroup = $('edit-group');

const unitEl = $('in-unit'), widthEl = $('in-width'), depthEl = $('in-depth'), resEl = $('in-res');
const cutEl = $('in-cut'), contrastEl = $('in-contrast'), sinkEl = $('in-sink'), smoothEl = $('in-smooth'), invertEl = $('in-invert');
const stlModeEl = $('in-stl-mode'), baseEl = $('in-base'), holesEl = $('in-holes');
const valRes = $('val-res'), valCut = $('val-cut'), valContrast = $('val-contrast'), valSink = $('val-sink'), valSmooth = $('val-smooth');
const pBrightEl = $('in-pbright'), pContEl = $('in-pcont'), valPBright = $('val-pbright'), valPCont = $('val-pcont');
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

let srcFileLabel = 'relief';
let srcOriginLabel = 'Picked file';
let srcThumbUrl = null;
function updateSourceCard() {
  const card = $('source-card');
  if (!card) return;
  card.hidden = stageMode === 'empty' || (!photoRgba && !raw);
  if (card.hidden) return;
  $('src-name').textContent = srcFileLabel || fileName || 'relief';
  $('src-origin').textContent = srcOriginLabel;
  const thumbEl = $('src-thumb');
  if (photoRgba && photoW && photoH) {
    const scale = Math.min(1, 96 / Math.max(photoW, photoH));
    const tw = Math.max(1, Math.round(photoW * scale)), th = Math.max(1, Math.round(photoH * scale));
    const c = document.createElement('canvas'); c.width = tw; c.height = th;
    const srcC = document.createElement('canvas'); srcC.width = photoW; srcC.height = photoH;
    srcC.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(photoRgba), photoW, photoH), 0, 0);
    c.getContext('2d').drawImage(srcC, 0, 0, tw, th);
    c.toBlob((blob) => {
      if (!blob) return;
      if (srcThumbUrl) URL.revokeObjectURL(srcThumbUrl);
      srcThumbUrl = URL.createObjectURL(blob);
      thumbEl.src = srcThumbUrl;
    }, 'image/png');
  } else if (psFrames[0]?.url) {
    thumbEl.src = psFrames[0].url;
  }
}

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
  if (pBrightEl) pBrightEl.value = '0';
  if (pContEl) pContEl.value = '100';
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

for (const b of [$('btn-upload'), $('btn-upload-empty'), $('btn-replace')]) {
  b.addEventListener('click', () => fileIn.click());
}
for (const b of [$('btn-camera'), $('btn-camera-empty'), $('btn-replace-cam')]) {
  b.addEventListener('click', () => cameraIn.click());
}

const loadImageFile = async (input, fromCamera = false) => {
  const f = input.files && input.files[0];
  input.value = '';
  if (!f) return;
  srcFileLabel = f.webkitRelativePath || f.name || (fromCamera ? 'camera-photo.jpg' : 'relief');
  fileName = String(f.name || 'relief').replace(/\.[^.]+$/, '');
  setPhotoFromBitmap(await createImageBitmap(f));
  srcOriginLabel = `${fromCamera ? 'Camera' : 'Picked file'} · ${photoW}×${photoH} (path hidden by browser)`;
  crop = { x0: 0, y0: 0, x1: 1, y1: 1 };
  raw = null; mask = null; origMask = null;
  setStage('crop');
};

fileIn.addEventListener('change', () => loadImageFile(fileIn, false));
cameraIn.addEventListener('change', () => loadImageFile(cameraIn, true));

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
  stageTabs.hidden = next === 'empty';
  const photoTab = stageTabs.querySelector('[data-tab="crop"]');
  const hmTab = stageTabs.querySelector('[data-tab="preview"]');
  photoTab.disabled = !photoRgba;
  hmTab.disabled = !raw;
  photoTab.setAttribute('aria-pressed', String(next === 'crop'));
  hmTab.setAttribute('aria-pressed', String(next === 'preview'));
  viewSwitch.hidden = next !== 'preview';
  $('btn-analyze').hidden = next !== 'crop';
  $('btn-upload').classList.toggle('primary', next === 'empty');
  canvas2d.style.cursor = (next === 'crop' || next === 'preview') && brushMode !== 'off' ? 'crosshair' : '';
  if (next === 'preview') {
    viewMode = !isMobile && window.innerWidth > 780 ? 'split' : '2d';
  } else {
    viewMode = '2d';
  }
  syncViewVisibility();
  updateSourceCard();
  renderAll();
  if (next === 'crop' || next === 'preview') scheduleAutosave();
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
    contrast: Number(contrastEl.value) / 100,
    sink: Number(sinkEl.value) / 100,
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
    holes: holesEl.checked,
    cutoff: Number(cutEl.value) / 100,
    contrast: Number(contrastEl.value) / 100,
    sink: Number(sinkEl.value) / 100,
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
  valContrast.textContent = `${contrastEl.value}%`;
  valSink.textContent = `${sinkEl.value}%`;
  valSmooth.textContent = `${smoothEl.value}`;
  valPBright.textContent = `${pBrightEl.value}`;
  valPCont.textContent = `${pContEl.value}%`;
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

for (const el of [widthEl, depthEl, baseEl, stlModeEl, holesEl, resEl, cutEl, contrastEl, sinkEl, smoothEl, invertEl, brushEl, hardEl, opEl]) {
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
let toneSnap = null;
const beginTone = () => {
  if (!photoRgba) return;
  if (!toneSnap) { pushUndo(); toneSnap = new Uint8ClampedArray(photoRgba); }
};
const applyTone = () => {
  if (!photoRgba) return;
  if (!toneSnap) beginTone();
  adjustPhotoTone(toneSnap, photoRgba, Number(pBrightEl.value), Number(pContEl.value) / 100);
  renderAll();
};
for (const sl of [pBrightEl, pContEl]) {
  sl.addEventListener('pointerdown', () => { toneSnap = null; beginTone(); });
  sl.addEventListener('input', applyTone);
  sl.addEventListener('change', () => { toneSnap = null; scheduleAutosave(); });
}
const doPhotoTransform = (op) => {
  if (!photoRgba) return;
  pushUndo();
  const res = transformPhotoRgba(photoRgba, photoW, photoH, op);
  photoRgba = res.rgba;
  if (origPhotoRgba) origPhotoRgba = transformPhotoRgba(origPhotoRgba, photoW, photoH, op).rgba;
  photoW = res.W; photoH = res.H;
  if (op === 'rotate90') crop = { x0: 0, y0: 0, x1: 1, y1: 1 };
  updateSourceCard();
  renderAll();
  scheduleAutosave();
};
$('btn-rotate').addEventListener('click', () => doPhotoTransform('rotate90'));
$('btn-flip').addEventListener('click', () => doPhotoTransform('fliph'));
for (const btn of stageTabs.querySelectorAll('button')) {
  btn.addEventListener('click', () => {
    const t = btn.dataset.tab;
    if (t === 'crop' && photoRgba) setStage('crop');
    else if (t === 'preview' && raw) setStage('preview');
  });
}

function wireSideTabs(tabBarId, prefix) {
  const bar = $(tabBarId);
  if (!bar) return;
  for (const btn of bar.querySelectorAll('button')) {
    btn.addEventListener('click', () => {
      const target = btn.dataset.pane;
      for (const b of bar.querySelectorAll('button')) {
        const active = b.dataset.pane === target;
        b.setAttribute('aria-pressed', String(active));
        const pane = $(`${prefix}-${b.dataset.pane}`);
        if (pane) pane.hidden = !active;
      }
    });
  }
}
wireSideTabs('crop-tabs', 'crop-pane');
wireSideTabs('edit-tabs', 'edit-pane');

async function runImageOp(op) {
  if (!photoRgba) return;
  const model = $('in-model') ? $('in-model').value : 'auto';
  const sx = Math.round(crop.x0 * photoW);
  const sy = Math.round(crop.y0 * photoH);
  const sw = Math.max(8, Math.round((crop.x1 - crop.x0) * photoW));
  const sh = Math.max(8, Math.round((crop.y1 - crop.y0) * photoH));

  if (op === 'depth' && model === 'photometric') {
    renderPsSlots();
    psModal.hidden = false;
    return;
  }
  if (op === 'depth' && model === 'texture') {
    const scale = Math.min(1, 640 / Math.max(sw, sh));
    const W = Math.max(16, Math.round(sw * scale)), H = Math.max(16, Math.round(sh * scale));
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const ctx = c.getContext('2d');
    const srcC = document.createElement('canvas'); srcC.width = photoW; srcC.height = photoH;
    srcC.getContext('2d').putImageData(new ImageData(photoRgba, photoW, photoH), 0, 0);
    ctx.drawImage(srcC, sx, sy, sw, sh, 0, 0, W, H);
    const res = textureShadingDepth(ctx.getImageData(0, 0, W, H).data, W, H);
    raw = res.data; origRaw = new Float32Array(res.data);
    mask = res.mask || null; origMask = mask ? new Uint8Array(mask) : null;
    undoStack.length = 0; redoStack.length = 0;
    srcW = res.W; srcH = res.H;
    if (res.hasAlpha) cutEl.value = '0';
    badgeEl.textContent = 'Texture Relief · Instant';
    setStage('preview');
    return;
  }

  setStage('loading');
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
    widthMm: wMm, depthMm: dMm, baseMm: baseMm(), solid: stlModeEl.value === 'solid', holes: holesEl.checked,
    cutoff: Number(cutEl.value) / 100, contrast: Number(contrastEl.value) / 100, sink: Number(sinkEl.value) / 100, smooth: Number(smoothEl.value), invert: invertEl.checked, mask,
    maxSide: gridSideForWidth(wMm, srcW, srcH, pxPerMm, maxCap),
  });
  downloadBlob(new Blob([trisToBinaryStl(tris, fileName)], { type: 'application/octet-stream' }), `${fileName}-relief.stl`);
});

$('btn-step').addEventListener('click', () => {
  if (!raw) return;
  const stepText = heightmapToStep(raw, srcW, srcH, {
    widthMm: widthMm(), depthMm: depthMm(), baseMm: baseMm(), solid: stlModeEl.value === 'solid',
    cutoff: Number(cutEl.value) / 100, contrast: Number(contrastEl.value) / 100, sink: Number(sinkEl.value) / 100, smooth: Number(smoothEl.value), invert: invertEl.checked, mask,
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

// Photometric Stereo (4-Light) capture modal
const psModal = $('ps-modal'), psGrid = $('ps-grid'), psBuildBtn = $('btn-ps-build');
const psFileIn = $('ps-file-in'), psCamIn = $('ps-cam-in'), psElSlider = $('in-ps-el'), psElVal = $('val-ps-el');
const psLiveBtn = $('btn-ps-live'), psCamWrap = $('ps-cam-wrap'), psVideo = $('ps-video'), psGhost = $('ps-ghost'), psSnapBtn = $('btn-ps-snap');
const psLabels = ['Left Light', 'Right Light', 'Top Light', 'Bottom Light'];
const psFrames = [null, null, null, null];
let psActiveIdx = 0;
let psStream = null;

function stopPsCamera() {
  if (psStream) {
    for (const t of psStream.getTracks()) t.stop();
    psStream = null;
  }
  psVideo.srcObject = null;
  psCamWrap.hidden = true;
  psSnapBtn.hidden = true;
  psLiveBtn.textContent = 'Live Camera';
}

function nextPsSlot() {
  const idx = psFrames.findIndex((x) => !x);
  return idx >= 0 ? idx : 0;
}

function updatePsSnapUi() {
  const next = nextPsSlot();
  const done = psFrames.every(Boolean);
  psSnapBtn.textContent = done ? `Retake: ${psLabels[psActiveIdx]}` : `Capture: ${psLabels[next]}`;
  if (psFrames[0]?.url) {
    psGhost.src = psFrames[0].url;
    psGhost.hidden = false;
  } else {
    psGhost.hidden = true;
  }
}

function renderPsSlots() {
  psGrid.innerHTML = '';
  let count = 0;
  for (let i = 0; i < 4; i++) {
    if (psFrames[i]) count++;
    const slot = document.createElement('div');
    slot.className = 'ps-slot';
    const title = document.createElement('div');
    title.style.fontSize = '12px';
    title.textContent = psLabels[i];
    const img = document.createElement('img');
    if (psFrames[i]) img.src = psFrames[i].url;
    const row = document.createElement('div');
    row.className = 'row2';
    const bCam = document.createElement('button');
    bCam.type = 'button'; bCam.textContent = 'Camera';
    bCam.onclick = () => { psActiveIdx = i; psCamIn.click(); };
    const bFile = document.createElement('button');
    bFile.type = 'button'; bFile.textContent = 'File';
    bFile.onclick = () => { psActiveIdx = i; psFileIn.click(); };
    row.append(bCam, bFile);
    slot.append(title, img, row);
    psGrid.appendChild(slot);
  }
  psBuildBtn.disabled = count < 4;
  psBuildBtn.textContent = count < 4 ? `Build Heightmap (${count}/4)` : 'Build Heightmap';
  updatePsSnapUi();
}

psLiveBtn.addEventListener('click', async () => {
  if (psStream) { stopPsCamera(); return; }
  try {
    psStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 960 } }, audio: false });
    psVideo.srcObject = psStream;
    psCamWrap.hidden = false;
    psSnapBtn.hidden = false;
    psLiveBtn.textContent = 'Stop Camera';
    updatePsSnapUi();
  } catch (err) {
    alert(`Camera unavailable: ${err && err.message ? err.message : err}`);
  }
});

psSnapBtn.addEventListener('click', async () => {
  if (!psStream || !psVideo.videoWidth) return;
  const idx = psFrames.every(Boolean) ? psActiveIdx : nextPsSlot();
  const c = document.createElement('canvas');
  c.width = psVideo.videoWidth; c.height = psVideo.videoHeight;
  c.getContext('2d').drawImage(psVideo, 0, 0);
  const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.92));
  if (!blob) return;
  if (psFrames[idx]?.url) URL.revokeObjectURL(psFrames[idx].url);
  if (psFrames[idx]?.bmp?.close) psFrames[idx].bmp.close();
  psFrames[idx] = { bmp: await createImageBitmap(blob), url: URL.createObjectURL(blob) };
  psActiveIdx = (idx + 1) % 4;
  renderPsSlots();
});

const onPsPick = async (input) => {
  const f = input.files && input.files[0];
  input.value = '';
  if (!f) return;
  if (psFrames[psActiveIdx]?.url) URL.revokeObjectURL(psFrames[psActiveIdx].url);
  if (psFrames[psActiveIdx]?.bmp?.close) psFrames[psActiveIdx].bmp.close();
  const bmp = await createImageBitmap(f);
  psFrames[psActiveIdx] = { bmp, url: URL.createObjectURL(f) };
  renderPsSlots();
};

psFileIn.addEventListener('change', () => onPsPick(psFileIn));
psCamIn.addEventListener('change', () => onPsPick(psCamIn));
psElSlider.addEventListener('input', () => { psElVal.textContent = `${psElSlider.value}°`; });

for (const b of [$('btn-ps-empty'), $('btn-ps-open')]) {
  b.addEventListener('click', () => { renderPsSlots(); psModal.hidden = false; });
}
$('btn-ps-close').addEventListener('click', () => { stopPsCamera(); psModal.hidden = true; });

psBuildBtn.addEventListener('click', () => {
  if (psFrames.some((x) => !x)) return;
  stopPsCamera();
  const ref = psFrames[0].bmp;
  const scale = Math.min(1, 512 / Math.max(ref.width, ref.height));
  const W = Math.max(32, Math.round(ref.width * scale));
  const H = Math.max(32, Math.round(ref.height * scale));
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  const rgbaList = psFrames.map(({ bmp }) => {
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(bmp, 0, 0, W, H);
    return ctx.getImageData(0, 0, W, H).data;
  });
  const res = photometricStereoDepth(rgbaList, W, H, Number(psElSlider.value) || 45);
  raw = res.data; origRaw = new Float32Array(res.data);
  mask = res.mask || null; origMask = mask ? new Uint8Array(mask) : null;
  undoStack.length = 0; redoStack.length = 0;
  srcW = res.W; srcH = res.H;
  fileName = 'photometric-relief';
  srcFileLabel = 'Photometric 4-Light';
  srcOriginLabel = `4 shots · ${srcW}×${srcH}`;
  badgeEl.textContent = 'Photometric · 4-Light';
  psModal.hidden = true;
  setStage('preview');
});

// IndexedDB project persistence & autosave
const projModal = $('proj-modal'), projListEl = $('proj-list'), projNameIn = $('in-proj-name'), projSaveBtn = $('btn-proj-save');
let autosaveTimer = null;

async function rgbaToPngBlob(rgba, w, h, maxSide = null) {
  const scale = maxSide ? Math.min(1, maxSide / Math.max(w, h)) : 1;
  const tw = Math.max(1, Math.round(w * scale)), th = Math.max(1, Math.round(h * scale));
  const src = document.createElement('canvas'); src.width = w; src.height = h;
  src.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
  const dst = document.createElement('canvas'); dst.width = tw; dst.height = th;
  dst.getContext('2d').drawImage(src, 0, 0, tw, th);
  return new Promise((res) => dst.toBlob(res, 'image/png'));
}

async function serializeProject(id, name) {
  let photoBlob = null, thumbBlob = null;
  if (photoRgba && photoW && photoH) {
    photoBlob = await rgbaToPngBlob(photoRgba, photoW, photoH);
    thumbBlob = await rgbaToPngBlob(photoRgba, photoW, photoH, 128);
  } else if (raw && srcW && srcH) {
    const c = document.createElement('canvas'); c.width = srcW; c.height = srcH;
    const ctx = c.getContext('2d'), img = ctx.createImageData(srcW, srcH);
    for (let i = 0; i < raw.length; i++) {
      const g = Math.round(raw[i] * 255), p = i * 4;
      img.data[p] = g; img.data[p + 1] = g; img.data[p + 2] = g; img.data[p + 3] = (mask && !mask[i]) ? 0 : 255;
    }
    ctx.putImageData(img, 0, 0);
    thumbBlob = await new Promise((res) => c.toBlob(res, 'image/png'));
  }
  return {
    id,
    name: name || fileName || 'relief',
    updatedAt: Date.now(),
    photoBlob,
    thumbBlob,
    photoW, photoH,
    crop: { ...crop },
    srcW, srcH,
    raw: raw ? new Float32Array(raw) : null,
    origRaw: origRaw ? new Float32Array(origRaw) : null,
    mask: mask ? new Uint8Array(mask) : null,
    origMask: origMask ? new Uint8Array(origMask) : null,
    settings: {
      unit: unitEl.value, width: widthEl.value, depth: depthEl.value, base: baseEl.value,
      res: resEl.value, cut: cutEl.value, contrast: contrastEl.value, sink: sinkEl.value, smooth: smoothEl.value, invert: invertEl.checked,
      stlMode: stlModeEl.value, holes: holesEl.checked, model: $('in-model') ? $('in-model').value : 'auto',
    },
  };
}

async function restoreProject(rec) {
  if (!rec) return;
  fileName = rec.name || 'relief';
  srcFileLabel = rec.name || 'relief';
  srcOriginLabel = 'Saved project (in browser storage)';
  if (rec.photoBlob) {
    setPhotoFromBitmap(await createImageBitmap(rec.photoBlob));
  } else {
    photoRgba = null; origPhotoRgba = null; photoW = 0; photoH = 0;
  }
  crop = rec.crop || { x0: 0, y0: 0, x1: 1, y1: 1 };
  srcW = rec.srcW || 0; srcH = rec.srcH || 0;
  raw = rec.raw ? new Float32Array(rec.raw) : null;
  origRaw = rec.origRaw ? new Float32Array(rec.origRaw) : null;
  mask = rec.mask ? new Uint8Array(rec.mask) : null;
  origMask = rec.origMask ? new Uint8Array(rec.origMask) : null;
  undoStack.length = 0; redoStack.length = 0;
  const s = rec.settings || {};
  if (s.unit) unitEl.value = s.unit;
  const isIn = unitEl.value === 'in';
  depthEl.min = isIn ? '0.05' : '1';
  depthEl.max = isIn ? '2' : '50';
  depthEl.step = isIn ? '0.02' : '0.5';
  if (s.width) widthEl.value = s.width;
  if (s.depth) depthEl.value = s.depth;
  if (s.base != null) baseEl.value = s.base;
  if (s.res) resEl.value = s.res;
  if (s.cut != null) cutEl.value = s.cut;
  if (s.contrast != null) contrastEl.value = s.contrast;
  if (s.sink != null) sinkEl.value = s.sink;
  if (s.smooth != null) smoothEl.value = s.smooth;
  invertEl.checked = !!s.invert;
  if (s.stlMode) stlModeEl.value = s.stlMode;
  holesEl.checked = !!s.holes;
  if (s.model && $('in-model')) $('in-model').value = s.model;
  setStage(raw ? 'preview' : (photoRgba ? 'crop' : 'empty'));
}

function scheduleAutosave() {
  if (!photoRgba && !raw) return;
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => {
    serializeProject('__autosave__', fileName).then((rec) => saveProject(rec)).catch(() => {});
  }, 1000);
}

for (const el of [widthEl, depthEl, baseEl, stlModeEl, holesEl, resEl, cutEl, contrastEl, sinkEl, smoothEl, invertEl]) {
  el.addEventListener('change', scheduleAutosave);
}

async function renderProjectList() {
  const items = await listProjects();
  projListEl.innerHTML = '';
  if (!items.length) {
    projListEl.innerHTML = '<div style="font-size:12px;color:var(--muted)">No saved projects yet.</div>';
    return;
  }
  for (const it of items) {
    const row = document.createElement('div');
    row.className = 'proj-item';
    const img = document.createElement('img');
    if (it.thumbBlob) img.src = URL.createObjectURL(it.thumbBlob);
    const meta = document.createElement('div');
    meta.className = 'proj-meta';
    const title = document.createElement('b'); title.textContent = it.name || 'relief';
    const sub = document.createElement('span');
    sub.textContent = `${new Date(it.updatedAt || Date.now()).toLocaleDateString()} · ${it.raw ? 'Analyzed' : 'Photo'}`;
    meta.append(title, sub);
    const btns = document.createElement('div');
    btns.className = 'proj-btns';
    const bLoad = document.createElement('button');
    bLoad.type = 'button'; bLoad.className = 'primary'; bLoad.textContent = 'Load';
    bLoad.onclick = async () => { await restoreProject(it); projModal.hidden = true; };
    const bDel = document.createElement('button');
    bDel.type = 'button'; bDel.textContent = 'Del';
    bDel.onclick = async () => { await deleteProject(it.id); renderProjectList(); };
    btns.append(bLoad, bDel);
    row.append(img, meta, btns);
    projListEl.appendChild(row);
  }
}

$('btn-projects').addEventListener('click', () => {
  projNameIn.value = fileName || 'relief';
  projSaveBtn.disabled = !photoRgba && !raw;
  renderProjectList();
  projModal.hidden = false;
});
$('btn-proj-close').addEventListener('click', () => { projModal.hidden = true; });
projSaveBtn.addEventListener('click', async () => {
  if (!photoRgba && !raw) return;
  const name = projNameIn.value.trim() || fileName || 'relief';
  fileName = name;
  const rec = await serializeProject(`p_${Date.now()}`, name);
  await saveProject(rec);
  renderProjectList();
});

getProject('__autosave__').then((rec) => {
  if (rec && stageMode === 'empty') restoreProject(rec);
}).catch(() => {});
