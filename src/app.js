// src/app.js — Main UI controller for HeightMap Studio (Crop -> Depth Anything V2 -> 2D/3D + Eraser -> STL/PNG export).
import { processDepthGrid, gridSideForWidth, heightmapToMesh, trisToBinaryStl, heightmapToStep, zeroIsEmpty, stepBlockReason, midtonesForOldContrast, photometricStereoDepth, textureShadingDepth, photoDetailLayer, adjustPhotoTone, transformPhotoRgba, applyBrushDab, applyPhotoBrushDab, applyMagicErase, beginBrushStroke, brushStrokeTo, DEFAULT_PX_PER_MM } from './heightmap.js';
import { saveProject, getProject, listProjects, deleteProject, renameProject } from './projects.js';
import { reliefSizeMm } from './heightmap.js';
import { bitReach, unreachable } from './bit-reach.js';
import { HI_DETAIL_LEVELS, MODEL_SIDE, hiDetailPlan } from './depth-tiles.js';

const $ = (id) => document.getElementById(id);
// Phone or tablet: decided here only; the worker gets it in each job message.
// iPadOS Safari reports a Mac user agent, so a touch-screen "Mac" is an iPad.
const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '')
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
// Relief grid limits: the same on phones as on a PC (a larger grid is slower to show and export; the Resolution label shows
// the grid size it gives).
const maxPxPerMm = 5.0;
const maxCap = 800;
// A loaded photo is downscaled once to this long side. The largest consumer of photo pixels is High detail at its top
// level: 4x the largest depth model input (Base, 700 px) = 2800 px (depth-tiles.js). Everything else takes less: Remove BG
// 1024 px on PC / 768 on phones, Upscale 480 / 320 (depth-worker.js), a plain depth pass 518-700, Texture Relief 640, the
// export grid is built from the depth map (<= 800). So a whole photo feeds every level in full; a crop smaller than a
// level's size gets the "a little small" / "too small" note under High detail.
const PHOTO_MAX_SIDE = Math.max(...HI_DETAIL_LEVELS) * Math.max(...Object.values(MODEL_SIDE));
// Undo memory: at most this many steps, and at most this many bytes per undo or redo stack (shared buffers counted once).
const UNDO_MAX_STEPS = 15;
const UNDO_MAX_BYTES = (isMobile ? 96 : 384) * 2 ** 20;
// Photometric 4-light build works at this long side; frames are decoded at this width.
const PS_BUILD_SIDE = 512;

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
const modelEl = $('in-model');
const statusEl = $('status-line'), statusMsg = $('status-msg');
const dlAsk = $('dl-ask'), dlAskMsg = $('dl-ask-msg'), dlYes = $('btn-dl-yes'), dlNo = $('btn-dl-no');

const unitEl = $('in-unit'), widthEl = $('in-width'), depthEl = $('in-depth'), resEl = $('in-res');
const rotXEl = $('in-rot-x'), rotYEl = $('in-rot-y'), rotXNum = $('num-rot-x'), rotYNum = $('num-rot-y');
const midEl = $('in-mid'), realismEl = $('in-realism'), edgeEl = $('in-edge'), detailEl = $('in-detail');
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
if (isMobile) modelEl.querySelector('option[value="large"]').remove();

/** One plain status line for errors and notices (no popups). Empty text hides it. */
function setStatus(text) {
  statusMsg.textContent = text || '';
  statusEl.hidden = !text;
}
$('btn-status-close').addEventListener('click', () => setStatus(''));
const errText = (err) => (err && err.message) || String(err);

let photoRgba = null, origPhotoRgba = null, photoW = 0, photoH = 0, fileName = 'relief';
let photoGen = 0; // bumped on every change of the photo's pixels or size
let tone = { b: 0, c: 100 }; // Brightness / Contrast slider values the photo currently carries
let crop = { x0: 0, y0: 0, x1: 1, y1: 1 };
let stageMode = 'empty'; // 'empty' | 'crop' | 'loading' | 'preview'
let viewMode = '2d'; // '2d' | '3d'
let raw = null, origRaw = null, mask = null, origMask = null, srcW = 0, srcH = 0;
let depthStale = false; // the photo was rotated or flipped after its depth map was made
let brushMode = 'off', stroke = null, drag = null; // stroke: the brush stroke in progress (pointer down to up), else null
const undoStack = [], redoStack = [];
const photoUndoStack = [], photoRedoStack = [];
let threeState = null;
let threePromise = null;

const photoChanged = () => { photoGen++; };

/** The crop in photo pixels: what an AI job is sent. */
function cropPx() {
  const sx = Math.round(crop.x0 * photoW), sy = Math.round(crop.y0 * photoH);
  const sw = Math.max(8, Math.round((crop.x1 - crop.x0) * photoW)), sh = Math.max(8, Math.round((crop.y1 - crop.y0) * photoH));
  return { sx, sy, sw, sh };
}

// High detail (tiled AI depth, planned by depth-tiles.js): Off / 2x / 3x / 4x, for the AI depth models, on PCs and phones.
// It needs several times the time and memory. The note says what the level costs for this crop, that a phone is slow at
// it, and when the crop is too small for it (the level is never changed behind the user's back).
const hiDetailEl = $('in-hi-detail');
const hiDetailLevel = () => HI_DETAIL_LEVELS[Number(hiDetailEl.value)] || 0;
function syncHiDetail() {
  const ai = !['texture', 'photometric'].includes(modelEl.value);
  const level = hiDetailLevel();
  $('val-hi-detail').textContent = level ? `${level}×` : 'Off';
  $('hi-detail-row').hidden = !ai;
  const note = $('hi-detail-note');
  note.hidden = !ai || !level;
  if (note.hidden) return;
  // The model the worker will use: Auto is Base on a PC with WebGPU, else Small (depth-worker.js).
  const model = modelEl.value === 'auto' ? (!isMobile && navigator.gpu ? 'base' : 'small') : modelEl.value;
  const side = MODEL_SIDE[model];
  const lines = ['Sharper detail. Each step is slower and uses more memory.'];
  if (photoRgba) {
    const { sw, sh } = cropPx(), long = Math.max(sw, sh);
    const runs = (l) => { const t = hiDetailPlan(sw, sh, side, l).tiles; return t ? t.length + 1 : 1; }; // tiles + the whole-image run
    lines.push(`For this crop: 2× = ${runs(2)} AI runs, 3× = ${runs(3)}, 4× = ${runs(4)}.`);
    const below = level === 2 ? 'Off' : `${level - 1}×`;
    if (long <= (level - 1) * side) lines.push(`This crop is too small for ${level}× to add detail (same as ${below}).`);
    else if (long < level * side) lines.push(`This crop is a little small for ${level}×: it gets close to ${level}× but not all of it.`);
  }
  if (isMobile) lines.push('On a phone this can take several minutes.');
  note.textContent = lines.join(' ');
}
modelEl.addEventListener('change', syncHiDetail);
hiDetailEl.addEventListener('input', syncHiDetail);
syncHiDetail();

// Redraw at most once per animation frame; `job` (e.g. a tone pass) runs just before that redraw.
const frameJobs = new Set();
let frameId = 0;
function runFrame() {
  frameId = 0;
  const jobs = [...frameJobs];
  frameJobs.clear();
  for (const job of jobs) job();
  renderAll();
}
function requestRender(job) {
  if (job) frameJobs.add(job);
  if (!frameId) frameId = requestAnimationFrame(runFrame);
}
function flushRender() {
  if (!frameId) return;
  cancelAnimationFrame(frameId);
  runFrame();
}

// The full-resolution photo lives in ONE canvas, refreshed only when the photo changed.
let photoCanvas = null, photoCanvasGen = -1;
function photoCanvasNow() {
  if (!photoCanvas) photoCanvas = document.createElement('canvas');
  if (photoCanvas.width !== photoW || photoCanvas.height !== photoH) {
    photoCanvas.width = photoW; photoCanvas.height = photoH;
    photoCanvasGen = -1;
  }
  if (photoCanvasGen !== photoGen) {
    photoCanvas.getContext('2d').putImageData(new ImageData(photoRgba, photoW, photoH), 0, 0);
    photoCanvasGen = photoGen;
  }
  return photoCanvas;
}
function scaledCanvas(src, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(src.width, src.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(src.width * scale)); c.height = Math.max(1, Math.round(src.height * scale));
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return c;
}
const pngBlob = (canvas) => new Promise((resolve, reject) => {
  canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encoding failed'))), 'image/png');
});

let srcFileLabel = 'relief';
let srcOriginLabel = 'Picked file';
let srcThumbUrl = null;
let thumbGen = -1;
function updateSourceCard() {
  const card = $('source-card');
  if (!card) return;
  card.hidden = stageMode === 'empty' || (!photoRgba && !raw);
  if (card.hidden) return;
  $('src-name').textContent = srcFileLabel || fileName || 'relief';
  $('src-origin').textContent = srcOriginLabel;
  const thumbEl = $('src-thumb');
  if (photoRgba && photoW && photoH) {
    if (thumbGen === photoGen) return;
    thumbGen = photoGen;
    scaledCanvas(photoCanvasNow(), 96).toBlob((blob) => {
      if (!blob) return;
      if (srcThumbUrl) URL.revokeObjectURL(srcThumbUrl);
      srcThumbUrl = URL.createObjectURL(blob);
      thumbEl.src = srcThumbUrl;
    }, 'image/png');
  } else if (psFrames[0]?.url) {
    thumbGen = -1;
    thumbEl.src = psFrames[0].url;
  }
}

function setTone(t) {
  tone = { b: Number(t.b) || 0, c: Number(t.c) || 100 };
  pBrightEl.value = String(tone.b);
  pContEl.value = String(tone.c);
}

/** New photo pixels: becomes the original too, clears photo undo and the tone sliders. */
function setPhotoPixels(rgba, w, h) {
  photoW = w; photoH = h;
  photoRgba = rgba;
  origPhotoRgba = new Uint8ClampedArray(rgba);
  photoUndoStack.length = 0;
  photoRedoStack.length = 0;
  setTone({ b: 0, c: 100 });
  photoChanged();
}

/** Decoded image -> photo, downscaled once to PHOTO_MAX_SIDE. Returns the decoded size. */
function setPhotoFromBitmap(bmp) {
  const fullW = bmp.width, fullH = bmp.height;
  const c = scaledCanvas(bmp, PHOTO_MAX_SIDE);
  bmp.close();
  setPhotoPixels(c.getContext('2d').getImageData(0, 0, c.width, c.height).data, c.width, c.height);
  return { fullW, fullH };
}

const per = () => (unitEl.value === 'in' ? 25.4 : 1);
const widthMm = () => Math.max(1, (Number(widthEl.value) || 0) * per() || 120);
const depthMm = () => Math.max(0.5, (Number(depthEl.value) || 0) * per() || 12);
const baseMm = () => Math.max(0, (Number(baseEl.value) || 0) * per());
const pxPerMm = () => Number(resEl.value) || DEFAULT_PX_PER_MM;
const exportGridSide = () => gridSideForWidth(widthMm(), srcW, srcH, pxPerMm(), maxCap);

// The user's own "Cut out 0 (Holes)" choice. At base 0 the toggle shows the implied "on" instead (see syncHolesToggle).
let holesChoice = holesEl.checked;
holesEl.addEventListener('change', () => { holesChoice = holesEl.checked; });

/** Relief options from the UI: the ONE source for the 2D preview, 3D mesh, STL, STEP and PNG. */
function reliefOptions(maxSide) {
  const base = baseMm(), solid = stlModeEl.value === 'solid';
  return {
    widthMm: widthMm(),
    depthMm: depthMm(),
    baseMm: base,
    solid,
    holes: holesChoice || zeroIsEmpty({ solid, baseMm: base }), // base 0: zero is nothing, so 0 is always cut out
    cutoff: Number(cutEl.value) / 100,
    contrast: Number(contrastEl.value) / 100,
    midtones: Number(midEl.value),
    realism: depthKind === 'ai' ? Number(realismEl.value) / 100 : 0, // nearness only: Texture / Photometric heights are not
    edgeKeep: Number(edgeEl.value) / 100,
    guide: depthGuide,
    detail: depthGuide ? Number(detailEl.value) / 100 : 0, // needs the photo lined up with the depth
    detailLayer: depthGuide && Number(detailEl.value) > 0 ? photoDetail() : null,
    sink: Number(sinkEl.value) / 100,
    smooth: Number(smoothEl.value),
    invert: invertEl.checked,
    rotX: rot.x,
    rotY: rot.y,
    mask,
    maxSide,
  };
}

/** Where the current depth map came from: 'ai' (relative nearness from the AI), 'texture' or 'photometric'. */
let depthKind = 'ai';
/**
 * The photo's luminance (0..255) at the depth map's size, taken when the map arrives so it stays lined up with it; the guide
 * for Edge keep. null for Photometric (made from 4 other shots) and for projects saved before it was kept.
 */
let depthGuide = null;
function photoLumaAtDepth() {
  const { sx, sy, sw, sh } = cropPx();
  const c = document.createElement('canvas'); c.width = srcW; c.height = srcH;
  const ctx = c.getContext('2d');
  ctx.drawImage(photoCanvasNow(), sx, sy, sw, sh, 0, 0, srcW, srcH);
  const d = ctx.getImageData(0, 0, srcW, srcH).data, luma = new Uint8Array(srcW * srcH);
  for (let i = 0; i < luma.length; i++) luma[i] = Math.round(0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]);
  return luma;
}
/** The photo's detail layer for Detail (photoDetailLayer, about 0.2 s at 518 px), made the first time it is needed for a guide. */
let detailMade = { guide: null, layer: null };
function photoDetail() {
  if (detailMade.guide !== depthGuide) detailMade = { guide: depthGuide, layer: photoDetailLayer(depthGuide, srcW, srcH, origMask) };
  return detailMade.layer;
}
/** Every new depth map comes through here (AI result, Texture Relief, Photometric build). */
function depthArrived(kind) {
  depthKind = kind;
  depthGuide = kind !== 'photometric' && photoRgba ? photoLumaAtDepth() : null;
  tuneCommitted = tuneSnapshot(); // the new map starts its undo history from the Tune settings it arrives with
}

/** Rotate X / Rotate Y in degrees: part of the depth state (undo, project), shown on the sliders and their number fields. */
let rot = { x: 0, y: 0 };
function setRot(next) {
  const clamp = (v) => Math.max(-45, Math.min(45, Number(v) || 0));
  rot = { x: clamp(next.x), y: clamp(next.y) };
  rotXEl.value = String(rot.x); rotYEl.value = String(rot.y);
  rotXNum.value = String(rot.x); rotYNum.value = String(rot.y);
}
for (const [axis, range, num] of [['x', rotXEl, rotXNum], ['y', rotYEl, rotYNum]]) {
  range.addEventListener('input', () => { setRot({ ...rot, [axis]: range.value }); requestRender(); });
  num.addEventListener('change', () => { setRot({ ...rot, [axis]: num.value }); renderAll(); commitTune(); });
}
$('btn-rot-reset').addEventListener('click', () => { setRot({ x: 0, y: 0 }); renderAll(); commitTune(); });

/** Every Tune setting as one value. It is part of the depth state: undo / redo bring the settings back with the map. */
const tuneSnapshot = () => ({
  rot: { ...rot }, cut: cutEl.value, contrast: contrastEl.value, mid: midEl.value, realism: realismEl.value, edge: edgeEl.value, detail: detailEl.value, sink: sinkEl.value, smooth: smoothEl.value,
  invert: invertEl.checked, holes: holesChoice,
});
function applyTune(t) {
  setRot(t.rot);
  cutEl.value = t.cut; contrastEl.value = t.contrast; midEl.value = t.mid; realismEl.value = t.realism; edgeEl.value = t.edge; detailEl.value = t.detail; sinkEl.value = t.sink; smoothEl.value = t.smooth;
  invertEl.checked = t.invert; holesChoice = t.holes; holesEl.checked = t.holes;
  tuneCommitted = tuneSnapshot();
}
/** The Tune settings as of the last finished change: what an undo of the next change goes back to. */
let tuneCommitted = null;
/**
 * A Tune change finished (the end of a drag, one key step, a typed value, a toggle, Reset): the settings before it become one
 * undo step, unless nothing changed.
 */
function commitTune() {
  const now = tuneSnapshot();
  if (raw && tuneCommitted && JSON.stringify(now) !== JSON.stringify(tuneCommitted)) {
    pushCapped(undoStack, { ...depthSnapshot(), tune: tuneCommitted });
    redoStack.length = 0;
    syncUndoButtons();
  }
  tuneCommitted = now;
  scheduleAutosave();
}
for (const el of [rotXEl, rotYEl, cutEl, contrastEl, midEl, realismEl, sinkEl, smoothEl, edgeEl, detailEl, invertEl, holesEl]) el.addEventListener('change', commitTune);
for (const el of [midEl, realismEl, edgeEl, detailEl]) el.addEventListener('input', () => requestRender());
/** The Tune labels, and the controls that only apply to some depth sources. */
function syncTune() {
  $('val-mid').textContent = Number(midEl.value) > 0 ? `+${midEl.value}` : midEl.value;
  $('val-realism').textContent = `${realismEl.value}%`;
  $('val-edge').textContent = `${edgeEl.value}%`;
  $('val-detail').textContent = `${detailEl.value}%`;
  $('realism-fld').hidden = depthKind !== 'ai';
  $('detail-fld').hidden = !depthGuide;
}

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

const decodeFailText = (f, err) => (/hei[cf]/i.test(f.type || '') || /\.hei[cf]$/i.test(f.name || '')
  ? `Can't open "${f.name}": this browser can't read HEIC photos. On the iPhone choose Settings > Camera > Formats > Most Compatible, or share the photo as JPEG.`
  : `Can't open "${f.name || 'this image'}": ${errText(err)}`);

const loadImageFile = async (input, fromCamera = false) => {
  const f = input.files && input.files[0];
  input.value = '';
  if (!f) return;
  let bmp;
  try {
    bmp = await createImageBitmap(f);
  } catch (err) {
    setStatus(decodeFailText(f, err));
    return;
  }
  abandonJob();
  setStatus('');
  srcFileLabel = f.webkitRelativePath || f.name || (fromCamera ? 'camera-photo.jpg' : 'relief');
  fileName = String(f.name || 'relief').replace(/\.[^.]+$/, '');
  const { fullW, fullH } = setPhotoFromBitmap(bmp);
  const from = fullW !== photoW || fullH !== photoH ? ` (from ${fullW}×${fullH})` : '';
  srcOriginLabel = `${fromCamera ? 'Camera' : 'Picked file'} · ${photoW}×${photoH}${from} (path hidden by browser)`;
  crop = { x0: 0, y0: 0, x1: 1, y1: 1 };
  raw = null; mask = null; origMask = null;
  depthStale = false;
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

/** The Heightmap tab and the edit panel say so when the depth map belongs to the photo before a rotate/flip. */
function syncDepthStale() {
  const hmTab = stageTabs.querySelector('[data-tab="preview"]');
  hmTab.textContent = raw && depthStale ? 'Heightmap (old)' : 'Heightmap';
  $('stale-note').hidden = !(raw && depthStale);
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
  $('undo-redo').hidden = next === 'empty';
  const photoTab = stageTabs.querySelector('[data-tab="crop"]');
  const hmTab = stageTabs.querySelector('[data-tab="preview"]');
  photoTab.disabled = !photoRgba;
  hmTab.disabled = !raw;
  photoTab.setAttribute('aria-pressed', String(next === 'crop'));
  hmTab.setAttribute('aria-pressed', String(next === 'preview'));
  syncDepthStale();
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
  syncHiDetail(); // its note counts the passes for the crop drawn here
  const scale = Math.min(1, 700 / Math.max(photoW, photoH));
  const W = Math.max(40, Math.round(photoW * scale));
  const H = Math.max(40, Math.round(photoH * scale));
  canvas2d.width = W; canvas2d.height = H;
  const ctx = canvas2d.getContext('2d');
  ctx.clearRect(0, 0, W, H);
  ctx.drawImage(photoCanvasNow(), 0, 0, W, H);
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

function currentProcessed(maxSide = exportGridSide()) {
  return processDepthGrid(raw, srcW, srcH, reliefOptions(maxSide));
}

// Bit preview (Export tab, display only): where a bit of this shape can't get down to, tinted in the 2D and 3D views.
// Worked out on the 3D view's grid (BIT_PREVIEW_SIDE), the 2D view reads it at its own pixels. At most once per animation
// frame (a second redraw in the same frame shows the last tint and asks for the next frame), and not while a Size or Tune
// slider is being dragged: it comes back when the slider is let go.
const BIT_PREVIEW_SIDE = 360;
const BIT_MISS_MM = 0.05;
const BIT_TINT = [255, 90, 40];
const bitShapeEl = $('in-bit-shape'), bitDiaEl = $('in-bit-dia'), bitAngleEl = $('in-bit-angle'), bitShowEl = $('in-bit-show');
let bitUnit = 'mm'; // the unit bitDiaEl's number is in
let bitMissMemo = null; // this redraw's { W, H, miss }
let bitMissLast = null; // the last one worked out
let bitFrameUsed = false; // one was worked out in this animation frame
let sliderDrag = false; // a Size or Tune slider is being dragged
editGroup.addEventListener('pointerdown', (ev) => {
  if (ev.target.matches('#edit-pane-size input[type="range"], #edit-pane-tune input[type="range"]')) sliderDrag = true;
});
for (const t of ['pointerup', 'pointercancel']) {
  window.addEventListener(t, () => {
    if (!sliderDrag) return;
    sliderDrag = false;
    if (bitShowEl.checked) requestRender();
  });
}
/** The diameter field follows the document's unit (also when a project brings another unit). */
function syncBitUnit() {
  if (bitUnit === unitEl.value) return;
  const mm = (Number(bitDiaEl.value) || 0) * (bitUnit === 'in' ? 25.4 : 1);
  bitUnit = unitEl.value;
  bitDiaEl.value = String(Number((mm / per()).toFixed(bitUnit === 'in' ? 4 : 3)));
  $('bit-unit').textContent = bitUnit;
}
function bitMiss() {
  if (!bitShowEl.checked || !raw || sliderDrag) return null;
  if (bitMissMemo) return bitMissMemo;
  if (bitFrameUsed) {
    requestRender();
    return bitMissLast;
  }
  bitFrameUsed = true;
  requestAnimationFrame(() => { bitFrameUsed = false; });
  const opts = reliefOptions(BIT_PREVIEW_SIDE);
  const { W, H, data, mask: m } = processDepthGrid(raw, srcW, srcH, opts);
  const { wMm, hMm, zMm } = reliefSizeMm(srcW, srcH, opts);
  const h = data.map((v) => v * zMm);
  const material = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) material[i] = (!m || m[i]) && !(opts.holes && data[i] <= 0) ? 1 : 0; // cut-out 0 is not material
  const bit = { shape: bitShapeEl.value, diameterMm: Math.max(0.1, (Number(bitDiaEl.value) || 0) * per()), angleDeg: Number(bitAngleEl.value) || 60 };
  const reach = bitReach(h, W, H, wMm / (W - 1), hMm / (H - 1), bit);
  bitMissMemo = { W, H, miss: unreachable(h, reach, { minMm: BIT_MISS_MM, mask: material }) };
  bitMissLast = bitMissMemo;
  return bitMissMemo;
}
bitShapeEl.addEventListener('change', () => { $('bit-angle-row').hidden = bitShapeEl.value !== 'v'; renderAll(); });
for (const el of [bitDiaEl, bitAngleEl, bitShowEl]) el.addEventListener('change', renderAll);

function render2dPreview() {
  if (!raw || stageMode !== 'preview' || (viewMode !== '2d' && viewMode !== 'split')) return;
  const { W, H, data, mask: outMask, top } = currentProcessed(640);
  const gain = 220 / Math.max(1, top); // a rotated relief can rise above Depth Z: keep its top white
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
      const g = Math.round(35 + v * gain);
      img.data[p] = g; img.data[p + 1] = g; img.data[p + 2] = g; img.data[p + 3] = 255;
    }
  }
  const bm = bitMiss();
  for (let y = 0; bm && y < H; y++) {
    const by = Math.round((y * (bm.H - 1)) / (H - 1));
    for (let x = 0; x < W; x++) {
      if (!bm.miss[by * bm.W + Math.round((x * (bm.W - 1)) / (W - 1))]) continue;
      const p = (y * W + x) * 4;
      for (let c = 0; c < 3; c++) img.data[p + c] = Math.round(0.35 * img.data[p + c] + 0.65 * BIT_TINT[c]);
      img.data[p + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}

// 3D view light: its direction is kept per device (localStorage), not in the project; exports never see it.
// Azimuth in degrees counter-clockwise from +X (the relief's right) seen from above, elevation above the relief.
const LIGHT_KEY = 'hm-light';
const LIGHT_POS = [80, -100, 220]; // the light as it always was: the default
const LIGHT_DIST = Math.hypot(...LIGHT_POS);
const LIGHT_DEFAULT = { az: Math.atan2(LIGHT_POS[1], LIGHT_POS[0]) * 180 / Math.PI, el: Math.atan2(LIGHT_POS[2], Math.hypot(LIGHT_POS[0], LIGHT_POS[1])) * 180 / Math.PI };
const LIGHT_LOW = { az: 180, el: 12 }; // raking light from the left: shows the relief's detail
const LIGHT_MIN_EL = 2;
const lightDisc = $('light-disc'), lightDot = $('light-dot');
let light = (() => {
  const [az, el] = String(localStorage.getItem(LIGHT_KEY) || '').split(',').map(Number);
  return Number.isFinite(az) && Number.isFinite(el) ? { az, el } : { ...LIGHT_DEFAULT };
})();
/** Show the light on the disc (centre = overhead, edge = on the horizon) and aim the 3D view's light. */
function syncLight() {
  const r = ((90 - light.el) / 90) * 32, a = (light.az * Math.PI) / 180;
  lightDot.style.transform = `translate(${(r * Math.cos(a)).toFixed(1)}px, ${(-r * Math.sin(a)).toFixed(1)}px)`;
  lightDisc.setAttribute('aria-valuetext', `from ${Math.round(light.az)}°, ${Math.round(light.el)}° high`);
  lightDisc.dataset.az = light.az.toFixed(1); lightDisc.dataset.el = light.el.toFixed(1); // read by the ESP board (esp-panel.js)
  if (!threeState) return;
  const az = (light.az * Math.PI) / 180, el = (light.el * Math.PI) / 180;
  threeState.light.position.set(LIGHT_DIST * Math.cos(el) * Math.cos(az), LIGHT_DIST * Math.cos(el) * Math.sin(az), LIGHT_DIST * Math.sin(el));
}
function setLight(next) {
  light = { az: next.az, el: Math.max(LIGHT_MIN_EL, Math.min(90, next.el)) };
  localStorage.setItem(LIGHT_KEY, `${light.az.toFixed(2)},${light.el.toFixed(2)}`);
  syncLight();
}
const lightFromPointer = (ev) => {
  const b = lightDisc.getBoundingClientRect();
  const dx = ev.clientX - (b.left + b.width / 2), dy = (b.top + b.height / 2) - ev.clientY;
  setLight({ az: (Math.atan2(dy, dx) * 180) / Math.PI, el: 90 * (1 - Math.min(1, Math.hypot(dx, dy) / (b.width / 2))) });
};
let lightDrag = false;
lightDisc.addEventListener('pointerdown', (ev) => {
  lightDrag = true;
  lightDisc.setPointerCapture(ev.pointerId);
  lightFromPointer(ev);
});
lightDisc.addEventListener('pointermove', (ev) => { if (lightDrag) lightFromPointer(ev); });
for (const t of ['pointerup', 'pointercancel']) lightDisc.addEventListener(t, () => { lightDrag = false; });
$('btn-light-low').addEventListener('click', () => setLight(LIGHT_LOW));
// The ESP board's light dial and height slider (esp-panel.js): { az, el } in degrees, either one alone.
lightDisc.addEventListener('hm-set-light', (ev) => setLight({ az: ev.detail.az ?? light.az, el: ev.detail.el ?? light.el }));
$('btn-light-reset').addEventListener('click', () => {
  localStorage.removeItem(LIGHT_KEY);
  light = { ...LIGHT_DEFAULT };
  syncLight();
});
syncLight();

const RELIEF_COLOR = 0xd8c3a5;
async function buildThree() {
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
  dl.position.set(...LIGHT_POS);
  scene.add(dl);
  const fill = new THREE.DirectionalLight(0x93c5fd, 0.25);
  fill.position.set(-100, 120, 80);
  scene.add(fill);
  const mesh = new THREE.Mesh(
    new THREE.BufferGeometry(),
    new THREE.MeshStandardMaterial({ color: RELIEF_COLOR, roughness: 0.72, metalness: 0.05, side: THREE.DoubleSide }),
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
  threeState = { THREE, mesh, camera, controls, light: dl };
  syncLight();
  return threeState;
}

async function render3dPreview() {
  if (!raw || stageMode !== 'preview' || (viewMode !== '3d' && viewMode !== 'split')) return;
  if (!threeState) {
    // A failed load (offline, CDN down) is not kept: the next redraw tries again.
    if (!threePromise) threePromise = buildThree().catch((err) => { threePromise = null; throw err; });
    await threePromise;
  }
  const { tris, widthMm: w, heightMm: h, totalDepthMm: d, W: gw, H: gh, data: gz, baseMm: gb, depthMm: gd } = heightmapToMesh(raw, srcW, srcH, reliefOptions(BIT_PREVIEW_SIDE));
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
  // Bit preview: top vertices on a grid point the bit can't reach take the tint (vertex colours), the rest the relief colour.
  const last = bitMiss(), bm = last && last.W === gw && last.H === gh ? last : null; // the last tint may be for another grid
  if (bm) {
    const { THREE } = threeState, base = new THREE.Color(RELIEF_COLOR), tint = new THREE.Color().setRGB(...BIT_TINT.map((c) => c / 255), THREE.SRGBColorSpace);
    const col = new Float32Array(tris.length);
    for (let i = 0; i < tris.length; i += 3) {
      const gi = Math.round((tris[i] / w) * (gw - 1)), gj = Math.round(((h - tris[i + 1]) / h) * (gh - 1)), g = gj * gw + gi;
      const c = bm.miss[g] && Math.abs(tris[i + 2] - (gb + gz[g] * gd)) < 1e-3 ? tint : base;
      col[i] = c.r; col[i + 1] = c.g; col[i + 2] = c.b;
    }
    geom.setAttribute('color', new THREE.BufferAttribute(col, 3));
  }
  const mat = threeState.mesh.material;
  if (mat.vertexColors !== !!bm) {
    mat.vertexColors = !!bm;
    mat.color.set(bm ? 0xffffff : RELIEF_COLOR);
    mat.needsUpdate = true;
  }
  threeState.mesh.geometry.dispose();
  threeState.mesh.geometry = geom;
}

function syncUndoButtons() {
  undoBtn.disabled = stageMode === 'crop' ? photoUndoStack.length === 0 : undoStack.length === 0;
  redoBtn.disabled = stageMode === 'crop' ? photoRedoStack.length === 0 : redoStack.length === 0;
}

/** Holes toggle and STEP button follow reliefOptions: at base 0 Holes shows on and greyed, STEP says why it can't. */
function syncExportOptions() {
  const opts = reliefOptions();
  const implied = zeroIsEmpty(opts);
  holesEl.checked = opts.holes;
  holesEl.disabled = implied;
  $('holes-hint').hidden = !implied;
  const why = stepBlockReason(opts);
  $('btn-step').disabled = !!why;
  $('step-note').textContent = why;
  $('step-note').hidden = !why;
}

function renderAll() {
  bitMissMemo = null; // the relief or the bit may have changed since the last redraw
  syncBitUnit();
  if (raw) {
    const side = exportGridSide();
    const scale = Math.min(1, side / Math.max(srcW, srcH));
    valRes.textContent = `${pxPerMm().toFixed(1)} px/mm · ${Math.round(srcW * scale)}×${Math.round(srcH * scale)}`;
  } else {
    valRes.textContent = `${pxPerMm().toFixed(1)} px/mm`;
  }
  $('val-depth').textContent = `${Number(depthEl.value).toFixed(unitEl.value === 'in' ? 2 : 1)} ${unitEl.value}`;
  valCut.textContent = `${cutEl.value}%`;
  valContrast.textContent = `${contrastEl.value}%`;
  syncTune();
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
  syncExportOptions();
  syncUndoButtons();
  $('rot-note').hidden = !(raw && (rot.x || rot.y) && processDepthGrid(raw, srcW, srcH, reliefOptions(360)).overhang);
  if (stageMode === 'crop') renderCrop();
  if (stageMode === 'preview') {
    if (viewMode === '2d' || viewMode === 'split') render2dPreview();
    if (viewMode === '3d' || viewMode === 'split') {
      render3dPreview().catch((err) => setStatus(`3D preview failed: ${errText(err)}`));
    }
  }
}

for (const el of [widthEl, depthEl, baseEl, stlModeEl, holesEl, resEl, cutEl, contrastEl, sinkEl, smoothEl, invertEl, brushEl, hardEl, opEl]) {
  el.addEventListener('input', () => requestRender());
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

// Brightness / Contrast: one drag = one undo step. Each drag applies the change from the slider values at its start
// to the photo as it was at its start, so values never compound across drags.
let toneDrag = null; // { snap, b0, c0 }
const beginTone = () => {
  if (!photoRgba || toneDrag) return;
  pushUndo();
  toneDrag = { snap: new Uint8ClampedArray(photoRgba), b0: tone.b, c0: tone.c };
};
const applyToneNow = () => {
  if (!toneDrag) return;
  adjustPhotoTone(toneDrag.snap, photoRgba, Number(pBrightEl.value) - toneDrag.b0, Number(pContEl.value) / toneDrag.c0);
  photoChanged();
};
const endTone = () => {
  if (!toneDrag) return;
  flushRender();
  tone = { b: Number(pBrightEl.value), c: Number(pContEl.value) };
  toneDrag = null;
  scheduleAutosave();
};
for (const sl of [pBrightEl, pContEl]) {
  sl.addEventListener('input', () => { beginTone(); requestRender(applyToneNow); });
  sl.addEventListener('change', endTone);
}

/** Crop box after the same rotate (90° clockwise) or horizontal flip as the photo, in 0..1 photo coordinates. */
const transformCrop = (c, op) => (op === 'fliph'
  ? { x0: 1 - c.x1, y0: c.y0, x1: 1 - c.x0, y1: c.y1 }
  : { x0: 1 - c.y1, y0: c.x0, x1: 1 - c.y0, y1: c.x1 });

const doPhotoTransform = (op) => {
  if (!photoRgba) return;
  flushRender();
  pushUndo();
  const res = transformPhotoRgba(photoRgba, photoW, photoH, op);
  photoRgba = res.rgba;
  origPhotoRgba = transformPhotoRgba(origPhotoRgba, photoW, photoH, op).rgba;
  photoW = res.W; photoH = res.H;
  crop = transformCrop(crop, op);
  photoChanged();
  if (raw) depthStale = true;
  syncDepthStale();
  updateSourceCard();
  renderAll();
  scheduleAutosave();
};
$('btn-rotate').addEventListener('click', () => doPhotoTransform('rotate90'));
$('btn-flip').addEventListener('click', () => doPhotoTransform('fliph'));
for (const btn of stageTabs.querySelectorAll('button[data-tab]')) {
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

// AI worker jobs. Only ONE job is current; a message for any other job id is ignored.
// job: { id, op, args: { model, mobile, detail }, title, input, away, restarted, restartOnReturn }. For depth, `input` is
// the cropped photo as it was when Analyze was pressed (one copy, closed when the job ends), so the job can start again.
let worker = null, jobSeq = 0, job = null;
function getWorker() {
  if (!worker) {
    worker = new Worker(new URL('./depth-worker.js', import.meta.url), { type: 'module' });
    worker.addEventListener('message', onWorkerMessage);
    worker.addEventListener('error', onWorkerCrash);
    worker.addEventListener('messageerror', onWorkerCrash);
  }
  return worker;
}
function dropWorker() {
  if (!worker) return;
  worker.terminate();
  worker = null;
}
// The AI worker keeps every model it loaded (depth, Remove BG, Upscale) in memory. Once no job has run for this long it
// is terminated, which frees them; the model files stay in the browser's cache, so the next job reloads them from there
// (no download question). Phones throttle timers in the background, so the check also runs when the page is shown.
const AI_IDLE_FREE_MS = 10 * 60 * 1000;
let lastJobEnd = 0, idleTimer = 0;
function freeIdleWorker() {
  if (job || !worker || Date.now() - lastJobEnd < AI_IDLE_FREE_MS) return;
  dropWorker();
}
function jobEnded() {
  lastJobEnd = Date.now();
  clearTimeout(idleTimer);
  idleTimer = setTimeout(freeIdleWorker, AI_IDLE_FREE_MS);
}
function hideDownloadAsk() {
  dlAsk.hidden = true;
  dlYes.onclick = null; dlNo.onclick = null;
}
/** The current job is over (result, error, crash, Cancel): its kept photo copy is released. */
function clearJob() {
  if (job && job.input) job.input.close();
  job = null;
  hideDownloadAsk();
  setPendingAnalysis(null);
}

// An AI depth job in progress is kept in the autosave record as `pendingAnalysis` { model, level, crop, startedAt,
// restarts }, saved at once (with the photo), and cleared (saved at once) when the job ends in any way. If the page is
// closed, reloaded or discarded first, the next start runs it again by itself, once: a second unfinished run (a phone
// that kills the tab for memory, say) is not started a third time.
let pendingAnalysis = null;
/**
 * Sets or clears the pending analysis and saves the autosave record right after the current handler (so a result it
 * applies after clearing, e.g. the new height map, is in the record); resolves when it is stored.
 */
function setPendingAnalysis(p) {
  if (!p && !pendingAnalysis) return Promise.resolve();
  pendingAnalysis = p;
  return Promise.resolve().then(autosaveNow);
}
function resumeAnalysis(p) {
  if (p.restarts >= 1) {
    autosaveNow(); // the restored record still holds it; pendingAnalysis is null here
    setStatus('The last analysis stopped twice before finishing. Try a lower High detail or a smaller model.');
    return;
  }
  crop = { ...p.crop };
  modelEl.value = modelEl.querySelector(`option[value="${p.model}"]`) ? p.model : 'auto';
  hiDetailEl.value = String(Math.max(0, HI_DETAIL_LEVELS.indexOf(p.level)));
  syncHiDetail();
  runImageOp('depth', p.restarts + 1);
  setStatus("The last analysis didn't finish; it started again.");
}
/** A newer action (new photo, project load, Cancel) replaces the running job: stop it and start a new job number. */
function abandonJob() {
  jobSeq++;
  const had = !!job;
  clearJob();
  if (had) dropWorker();
}
/** The job ended without a result: back to the photo with a plain message. */
function endJob(text) {
  clearJob();
  jobEnded();
  if (text) setStatus(text);
  awayTitle('Stopped');
  setStage(photoRgba ? 'crop' : (raw ? 'preview' : 'empty'));
}
/** Sends the job to the worker; a depth job sends a copy of its kept input, so it can be sent again. */
async function postJob(j) {
  const id = j.id;
  let bitmap;
  try {
    bitmap = await createImageBitmap(j.input);
  } catch (err) {
    if (job === j && j.id === id) endJob(`Could not read the photo: ${errText(err)}`);
    return;
  }
  if (job !== j || j.id !== id) { bitmap.close(); return; }
  getWorker().postMessage({ id, op: j.op, bitmap, ...j.args }, [bitmap]);
}

// Leaving the app (phone: another app, the home screen). Nothing stops the job when the page is hidden, and a result that
// arrives meanwhile is applied as usual. While hidden, the tab title carries the progress. Phones may still stop the
// worker in the background: if it died while the page was away, the analysis starts again once, by itself, on return,
// from the same photo, crop and settings.
const APP_TITLE = document.title;
function awayTitle(text) {
  document.title = document.hidden && text ? `${text} · ${APP_TITLE}` : APP_TITLE;
}
function restartJob() {
  const j = job;
  j.restartOnReturn = false;
  j.restarted = true;
  j.id = ++jobSeq;
  hideDownloadAsk(); // a question from the stopped worker; the new one asks again if it must
  setStatus(`The ${isMobile ? 'phone' : 'browser'} stopped the analysis while you were away; it started again.`);
  progMsg.textContent = 'Starting again…';
  progBar.style.width = '0%';
  postJob(j);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (job) { job.away = true; awayTitle(job.title); }
    return;
  }
  awayTitle(null);
  if (job && job.restartOnReturn) restartJob();
  freeIdleWorker();
});

function onWorkerCrash(ev) {
  if (ev.target !== worker) return;
  ev.preventDefault();
  dropWorker();
  if (job && job.away && job.input && !job.restarted) {
    job.restartOnReturn = true;
    if (!document.hidden) restartJob();
    return;
  }
  const why = ev.message || 'it stopped unexpectedly: out of memory, or it could not load';
  const text = `The AI worker crashed (${why}). Try again, or pick a smaller model.`;
  if (job) endJob(text);
  else setStatus(text);
}
$('btn-cancel-job').addEventListener('click', () => {
  if (meshJob) { endMeshJob(); return; } // Cancel stops the STL build, not the stage
  abandonJob();
  setStage(photoRgba ? 'crop' : (raw ? 'preview' : 'empty'));
});

// "Download this model?" answers per model weight file: Yes is kept in this browser, No until the page is reloaded.
const DL_OK_KEY = 'hm-download-ok:';
const dlDeclined = new Set();
function askDownload(m, from) {
  const reply = (ok) => {
    hideDownloadAsk();
    from.postMessage({ id: m.id, type: 'confirm-reply', ok });
  };
  if (localStorage.getItem(DL_OK_KEY + m.file) === 'yes') { reply(true); return; }
  if (dlDeclined.has(m.file)) { reply(false); return; }
  dlAskMsg.textContent = `Download the ${m.label} model (about ${m.mb} MB)? The browser keeps it afterwards.${m.note || ''}`;
  dlYes.onclick = () => { localStorage.setItem(DL_OK_KEY + m.file, 'yes'); reply(true); };
  dlNo.onclick = () => { dlDeclined.add(m.file); reply(false); };
  dlAsk.hidden = false;
}

function showProgress(m) {
  if (m.phase === 'download') {
    const amount = m.totalMB > 0
      ? `${Math.round(m.loadedMB)} / ${Math.round(m.totalMB)} MB`
      : (Number.isFinite(m.progress) ? `${m.progress}%` : '');
    progMsg.textContent = `Loading ${m.modelLabel || ''} model (${m.backend})… ${amount}`;
    if (Number.isFinite(m.progress)) {
      progBar.style.width = `${m.progress}%`;
      job.title = `${Math.round(m.progress)}%`;
    }
  } else if (m.phase === 'infer' && m.tiles) {
    progMsg.textContent = `Running ${m.modelLabel || 'AI'} (${m.backend})… ${m.tile ? `tile ${m.tile} of ${m.tiles}` : 'whole image'}`;
    progBar.style.width = `${Math.round((100 * m.tile) / m.tiles)}%`;
    job.title = `${Math.round((100 * m.tile) / m.tiles)}%`;
  } else if (m.phase === 'infer') {
    progMsg.textContent = `Running ${m.modelLabel || 'AI'} (${m.backend})…`;
    progBar.style.width = '100%';
    job.title = job.op === 'depth' ? 'Analyzing…' : 'Working…';
  }
  awayTitle(job.title);
}

function onWorkerMessage(ev) {
  const m = ev.data || {};
  if (!job || m.id !== job.id) return;
  if (m.deviceLabel && m.backend && m.modelLabel) {
    badgeEl.textContent = `${m.deviceLabel} · ${m.backend.toUpperCase()} · ${m.modelLabel}`;
  }
  if (m.type === 'progress') {
    showProgress(m);
  } else if (m.type === 'note') {
    setStatus(m.message);
  } else if (m.type === 'confirm-download') {
    askDownload(m, ev.target);
  } else if (m.type === 'image-done') {
    clearJob();
    jobEnded();
    awayTitle('✓ Photo ready');
    setPhotoPixels(m.rgba, m.w, m.h);
    crop = { x0: 0, y0: 0, x1: 1, y1: 1 };
    setStage('crop');
  } else if (m.type === 'done') {
    clearJob();
    jobEnded();
    awayTitle('✓ Height map ready');
    raw = m.data; origRaw = new Float32Array(m.data);
    mask = m.mask || null; origMask = mask ? new Uint8Array(mask) : null;
    undoStack.length = 0;
    redoStack.length = 0;
    srcW = m.W; srcH = m.H;
    depthStale = false;
    if (m.hasAlpha) cutEl.value = '0';
    if (m.filled) setStatus(`${m.filled} depth pixels came back empty (NaN) from the model; they were filled from their neighbours.`);
    depthArrived('ai');
    setStage('preview');
  } else if (m.type === 'error') {
    endJob(m.declined ? `${m.message} Pick another model, or reload the page to be asked again.` : `AI step failed: ${m.message}`);
  }
}

async function runImageOp(op, restarts = 0) {
  if (!photoRgba) return;
  const model = modelEl.value;
  const { sx, sy, sw, sh } = cropPx();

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
    ctx.drawImage(photoCanvasNow(), sx, sy, sw, sh, 0, 0, W, H);
    const res = textureShadingDepth(ctx.getImageData(0, 0, W, H).data, W, H);
    raw = res.data; origRaw = new Float32Array(res.data);
    mask = res.mask || null; origMask = mask ? new Uint8Array(mask) : null;
    undoStack.length = 0; redoStack.length = 0;
    srcW = res.W; srcH = res.H;
    depthStale = false;
    if (res.hasAlpha) cutEl.value = '0';
    badgeEl.textContent = 'Texture Relief · Instant';
    depthArrived('texture');
    setStage('preview');
    return;
  }

  abandonJob();
  clearTimeout(idleTimer);
  const id = ++jobSeq;
  const detail = op === 'depth' ? hiDetailLevel() : 0;
  job = { id, op, args: { model, mobile: isMobile, detail }, title: op === 'depth' ? 'Analyzing…' : 'Working…', input: null, away: false, restarted: false, restartOnReturn: false };
  setStatus('');
  progMsg.textContent = 'Starting…';
  progBar.style.width = '0%';
  setStage('loading');
  let cropped;
  try {
    cropped = await createImageBitmap(photoCanvasNow(), sx, sy, sw, sh);
  } catch (err) {
    if (job && job.id === id) endJob(`Could not read the photo: ${errText(err)}`);
    return;
  }
  if (!job || job.id !== id) { cropped.close(); return; }
  if (op === 'depth') {
    job.input = cropped; // kept until the job ends, to start again after the phone stopped it (see restartJob)
    // Stored before the worker starts, so a page closed during the run finds it (and a restart's count) on the next start.
    await setPendingAnalysis({ model, level: detail, crop: { ...crop }, startedAt: Date.now(), restarts });
    if (!job || job.id !== id) return;
    postJob(job);
    return;
  }
  getWorker().postMessage({ id, op, bitmap: cropped, ...job.args }, [cropped]);
}

$('btn-rmbg').addEventListener('click', () => runImageOp('remove-bg'));
$('btn-upscale').addEventListener('click', () => runImageOp('upscale'));
$('btn-analyze').addEventListener('click', () => runImageOp('depth'));

const normPt = (ev) => {
  const r = canvas2d.getBoundingClientRect();
  return { x: Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width))), y: Math.max(0, Math.min(1, (ev.clientY - r.top) / Math.max(1, r.height))) };
};

// Undo entries. Photo: { rgba, W, H, orig, crop, tone }. `orig` is never written in place, so entries share it.
// Depth: { raw, mask }. Each stack keeps at most UNDO_MAX_STEPS entries and UNDO_MAX_BYTES (always at least one).
function stackBytes(stack) {
  const seen = new Set();
  let n = 0;
  for (const e of stack) {
    for (const a of [e.rgba, e.orig, e.raw, e.mask]) {
      if (a && !seen.has(a.buffer)) { seen.add(a.buffer); n += a.byteLength; }
    }
  }
  return n;
}
function pushCapped(stack, entry) {
  stack.push(entry);
  while (stack.length > 1 && (stack.length > UNDO_MAX_STEPS || stackBytes(stack) > UNDO_MAX_BYTES)) stack.shift();
}
const photoSnapshot = () => ({ rgba: new Uint8ClampedArray(photoRgba), W: photoW, H: photoH, orig: origPhotoRgba, crop: { ...crop }, tone: { ...tone } });
function applyPhotoSnapshot(s) {
  photoRgba = s.rgba; photoW = s.W; photoH = s.H;
  origPhotoRgba = s.orig;
  crop = { ...s.crop };
  setTone(s.tone);
  photoChanged();
}
const depthSnapshot = () => ({ raw: new Float32Array(raw), mask: mask ? new Uint8Array(mask) : null, tune: tuneSnapshot() });

const pushUndo = () => {
  if (stageMode === 'crop' && photoRgba) {
    pushCapped(photoUndoStack, photoSnapshot());
    photoRedoStack.length = 0;
  } else if (raw) {
    pushCapped(undoStack, depthSnapshot());
    redoStack.length = 0;
  } else {
    return;
  }
  syncUndoButtons();
};

const paintStrokeTo = (ev) => {
  if (brushMode === 'off') return;
  const isCrop = stageMode === 'crop' && photoRgba;
  const isPrev = stageMode === 'preview' && raw;
  if (!isCrop && !isPrev) return;
  const W = isCrop ? photoW : srcW, H = isCrop ? photoH : srcH;
  const p = normPt(ev), cx = p.x * W, cy = p.y * H;
  const radius = Math.max(2, (Number(brushEl.value) || 12) * (W / 320));
  const opts = { mode: brushMode, radius, hardness: Number(hardEl.value) / 100, opacity: Number(opEl.value) / 100, stroke };
  if (isPrev && (brushMode === 'erase' || brushMode === 'restore') && !mask) {
    mask = new Uint8Array(srcW * srcH).fill(1);
    if (!origMask) origMask = new Uint8Array(mask);
  }
  brushStrokeTo(stroke, cx, cy, radius, (x, y) => (isCrop
    ? applyPhotoBrushDab(photoRgba, origPhotoRgba, photoW, photoH, x, y, opts)
    : applyBrushDab(raw, mask, srcW, srcH, x, y, opts)));
  if (isCrop) photoChanged();
  requestRender();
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
  flushRender();
  if (stageMode === 'crop') {
    const prev = photoUndoStack.pop();
    if (!prev || !photoRgba) return;
    pushCapped(photoRedoStack, photoSnapshot());
    applyPhotoSnapshot(prev);
    updateSourceCard();
    renderAll();
    return;
  }
  const prev = undoStack.pop();
  if (!prev || !raw) return;
  pushCapped(redoStack, depthSnapshot());
  raw = prev.raw; mask = prev.mask; applyTune(prev.tune);
  renderAll();
};

const doRedo = () => {
  flushRender();
  if (stageMode === 'crop') {
    const next = photoRedoStack.pop();
    if (!next || !photoRgba) return;
    pushCapped(photoUndoStack, photoSnapshot());
    applyPhotoSnapshot(next);
    updateSourceCard();
    renderAll();
    return;
  }
  const next = redoStack.pop();
  if (!next || !raw) return;
  pushCapped(undoStack, depthSnapshot());
  raw = next.raw; mask = next.mask; applyTune(next.tune);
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
  flushRender();
  if (stageMode === 'crop' && photoRgba && origPhotoRgba) {
    pushUndo();
    photoRgba = new Uint8ClampedArray(origPhotoRgba);
    setTone({ b: 0, c: 100 });
    photoChanged();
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
    stroke = beginBrushStroke();
    paintStrokeTo(ev);
    return;
  }
  if (stageMode !== 'crop' || !photoRgba) return;
  if (brushMode === 'magic') {
    const p = normPt(ev);
    pushUndo();
    const tol = Math.round(Number(opEl.value) * 0.9);
    applyMagicErase(photoRgba, photoW, photoH, p.x * photoW, p.y * photoH, tol);
    photoChanged();
    renderCrop();
    return;
  }
  if (brushMode !== 'off') {
    canvas2d.setPointerCapture(ev.pointerId);
    pushUndo();
    stroke = beginBrushStroke();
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
  if ((stageMode === 'crop' || stageMode === 'preview') && stroke) { paintStrokeTo(ev); return; }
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
  requestRender();
});

canvas2d.addEventListener('pointerup', () => { drag = null; stroke = null; });
canvas2d.addEventListener('pointercancel', () => { drag = null; stroke = null; });

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Simplify mesh: an STL-only option (the views and the other exports always use the full surface). It is built in
// mesh-worker.js (the same heightmapToMesh + trisToBinaryStl) so the page stays responsive; the progress box shows the
// simplifier's pass and Cancel stops it.
const simplifyEl = $('in-simplify'), simplifyTolEl = $('in-simplify-tol');
simplifyEl.addEventListener('change', () => { $('simplify-tol-row').hidden = !simplifyEl.checked; });
const NOTHING_TO_EXPORT = 'Nothing to export: the relief is 0 everywhere, and 0 areas are cut out (base 0 or Cut out 0). Raise the relief, or set a base above 0 with Cut out 0 off.';
let meshJob = null; // { worker, name } while a simplified STL is being built
function endMeshJob() {
  if (!meshJob) return;
  meshJob.worker.terminate();
  meshJob = null;
  progBox.hidden = stageMode !== 'loading';
}

$('btn-stl').addEventListener('click', () => {
  if (!raw) return;
  const simplifyMm = simplifyEl.checked ? Number(simplifyTolEl.value) || 0 : 0;
  const opts = { ...reliefOptions(exportGridSide()), simplifyMm };
  if (simplifyMm > 0) {
    endMeshJob();
    const job = { worker: new Worker(new URL('./mesh-worker.js', import.meta.url), { type: 'module' }), name: fileName };
    meshJob = job;
    progMsg.textContent = 'Simplifying…';
    progBar.style.width = '0%';
    progBox.hidden = false;
    job.worker.addEventListener('message', (ev) => {
      if (meshJob !== job) return;
      const m = ev.data;
      if (m.type === 'progress') {
        progMsg.textContent = `Simplifying… pass ${m.pass}, ${m.pct}%`;
        progBar.style.width = `${m.pct}%`;
      } else if (m.type === 'done') {
        endMeshJob();
        if (!m.stl) setStatus(NOTHING_TO_EXPORT);
        else downloadBlob(new Blob([m.stl], { type: 'application/octet-stream' }), `${job.name}-relief.stl`);
      }
    });
    job.worker.addEventListener('error', (ev) => {
      if (meshJob !== job) return;
      ev.preventDefault();
      endMeshJob();
      setStatus(`The STL could not be built (${ev.message || 'the mesh worker stopped: out of memory, or it could not load'}).`);
    });
    job.worker.postMessage({ raw, srcW, srcH, opts, label: fileName });
    return;
  }
  const { tris } = heightmapToMesh(raw, srcW, srcH, opts);
  if (!tris.length) {
    setStatus(NOTHING_TO_EXPORT);
    return;
  }
  downloadBlob(new Blob([trisToBinaryStl(tris, fileName)], { type: 'application/octet-stream' }), `${fileName}-relief.stl`);
});

$('btn-step').addEventListener('click', () => {
  if (!raw) return;
  const stepText = heightmapToStep(raw, srcW, srcH, { ...reliefOptions(64), label: fileName });
  downloadBlob(new Blob([stepText], { type: 'application/step' }), `${fileName}-relief.step`);
});

$('btn-png').addEventListener('click', () => {
  if (!raw) return;
  const { W, H, data, top } = currentProcessed();
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const ctx = c.getContext('2d'), img = ctx.createImageData(W, H);
  const full = Math.max(1, top); // white = Depth Z, or the top of a relief rotated above it
  for (let i = 0; i < data.length; i++) {
    const v = Math.round(Math.max(0, Math.min(1, data[i] / full)) * 255), p = i * 4;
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
let psRequest = 0; // bumped by every start and stop: a camera that arrives for an older request is stopped at once
let psStarting = false;

function stopPsCamera() {
  psRequest++;
  psStarting = false;
  if (psStream) {
    for (const t of psStream.getTracks()) t.stop();
    psStream = null;
  }
  psVideo.srcObject = null;
  psCamWrap.hidden = true;
  psSnapBtn.hidden = true;
  psLiveBtn.textContent = 'Live Camera';
  renderPsSlots();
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
    bCam.disabled = !!psStream || psStarting; // the live camera already holds the camera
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
  if (psStarting) return; // a double tap must not open a second stream
  const req = ++psRequest;
  psStarting = true;
  psLiveBtn.textContent = 'Starting…';
  renderPsSlots();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 960 } }, audio: false });
  } catch (err) {
    if (req === psRequest) {
      stopPsCamera();
      setStatus(`Camera unavailable: ${errText(err)}`);
    }
    return;
  }
  if (req !== psRequest || psModal.hidden || document.hidden) {
    // The modal was closed (or the page hidden) while the permission prompt was open.
    for (const t of stream.getTracks()) t.stop();
    return;
  }
  psStarting = false;
  psStream = stream;
  for (const t of stream.getTracks()) {
    t.addEventListener('ended', () => {
      if (psStream !== stream) return;
      stopPsCamera();
      setStatus('The camera stopped (unplugged, or taken by another app).');
    });
  }
  psVideo.srcObject = stream;
  psCamWrap.hidden = false;
  psSnapBtn.hidden = false;
  psLiveBtn.textContent = 'Stop Camera';
  renderPsSlots();
});
document.addEventListener('visibilitychange', () => { if (document.hidden) stopPsCamera(); });
window.addEventListener('pagehide', stopPsCamera);

const decodePsFrame = (src) => createImageBitmap(src, { resizeWidth: PS_BUILD_SIDE, resizeQuality: 'high' });
const jpegBlob = (canvas) => new Promise((resolve, reject) => {
  canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('JPEG encoding failed'))), 'image/jpeg', 0.92);
});

psSnapBtn.addEventListener('click', async () => {
  if (!psStream || !psVideo.videoWidth) return;
  const idx = psFrames.every(Boolean) ? psActiveIdx : nextPsSlot();
  const c = document.createElement('canvas');
  c.width = psVideo.videoWidth; c.height = psVideo.videoHeight;
  c.getContext('2d').drawImage(psVideo, 0, 0);
  let blob, bmp;
  try {
    blob = await jpegBlob(c);
    bmp = await decodePsFrame(blob);
  } catch (err) {
    setStatus(`Could not capture the frame: ${errText(err)}`);
    return;
  }
  if (psFrames[idx]?.url) URL.revokeObjectURL(psFrames[idx].url);
  if (psFrames[idx]?.bmp?.close) psFrames[idx].bmp.close();
  psFrames[idx] = { bmp, url: URL.createObjectURL(blob) };
  psActiveIdx = (idx + 1) % 4;
  renderPsSlots();
});

const onPsPick = async (input) => {
  const f = input.files && input.files[0];
  input.value = '';
  if (!f) return;
  let bmp;
  try {
    bmp = await decodePsFrame(f);
  } catch (err) {
    setStatus(decodeFailText(f, err));
    return;
  }
  if (psFrames[psActiveIdx]?.url) URL.revokeObjectURL(psFrames[psActiveIdx].url);
  if (psFrames[psActiveIdx]?.bmp?.close) psFrames[psActiveIdx].bmp.close();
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
  const scale = Math.min(1, PS_BUILD_SIDE / Math.max(ref.width, ref.height));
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
  depthStale = false;
  fileName = 'photometric-relief';
  srcFileLabel = 'Photometric 4-Light';
  srcOriginLabel = `4 shots · ${srcW}×${srcH}`;
  badgeEl.textContent = 'Photometric · 4-Light';
  psModal.hidden = true;
  depthArrived('photometric');
  setStage('preview');
});

// IndexedDB project persistence & autosave
const projModal = $('proj-modal'), projListEl = $('proj-list'), projNameIn = $('in-proj-name'), projSaveBtn = $('btn-proj-save');
let autosaveTimer = null;
// The photo PNGs are encoded only when the photo changed since the last save.
const PROJECT_THUMB_SIDE = 256; // the Projects window's card picture (longest side, px); projects saved before kept 128
let savedPhoto = { gen: -1, photoBlob: null, thumbBlob: null };

async function serializeProject(id, name) {
  let photoBlob = null, thumbBlob = null;
  if (photoRgba && photoW && photoH) {
    if (savedPhoto.gen !== photoGen) {
      const gen = photoGen, full = photoCanvasNow();
      const [p, t] = await Promise.all([pngBlob(full), pngBlob(scaledCanvas(full, PROJECT_THUMB_SIDE))]);
      savedPhoto = { gen, photoBlob: p, thumbBlob: t };
    }
    ({ photoBlob, thumbBlob } = savedPhoto);
  } else if (raw && srcW && srcH) {
    const c = document.createElement('canvas'); c.width = srcW; c.height = srcH;
    const ctx = c.getContext('2d'), img = ctx.createImageData(srcW, srcH);
    for (let i = 0; i < raw.length; i++) {
      const g = Math.round(raw[i] * 255), p = i * 4;
      img.data[p] = g; img.data[p + 1] = g; img.data[p + 2] = g; img.data[p + 3] = (mask && !mask[i]) ? 0 : 255;
    }
    ctx.putImageData(img, 0, 0);
    thumbBlob = await pngBlob(c);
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
    guide: depthGuide ? new Uint8Array(depthGuide) : null,
    depthStale,
    pendingAnalysis: id === '__autosave__' ? pendingAnalysis : null, // named projects never restart an analysis
    settings: {
      unit: unitEl.value, width: widthEl.value, depth: depthEl.value, base: baseEl.value,
      res: resEl.value, cut: cutEl.value, contrast: contrastEl.value, midtones: midEl.value, realism: realismEl.value, depthKind, edgeKeep: edgeEl.value, detail: detailEl.value, sink: sinkEl.value, smooth: smoothEl.value, invert: invertEl.checked,
      stlMode: stlModeEl.value, holes: holesChoice, model: modelEl.value, rotX: rot.x, rotY: rot.y,
    },
  };
}

async function restoreProject(rec) {
  if (!rec) return;
  const bmp = rec.photoBlob ? await createImageBitmap(rec.photoBlob) : null;
  abandonJob();
  fileName = rec.name || 'relief';
  srcFileLabel = rec.name || 'relief';
  srcOriginLabel = 'Saved project (in browser storage)';
  if (bmp) {
    setPhotoFromBitmap(bmp);
  } else {
    photoRgba = null; origPhotoRgba = null; photoW = 0; photoH = 0;
    photoUndoStack.length = 0; photoRedoStack.length = 0;
    photoChanged();
  }
  crop = rec.crop || { x0: 0, y0: 0, x1: 1, y1: 1 };
  srcW = rec.srcW || 0; srcH = rec.srcH || 0;
  raw = rec.raw ? new Float32Array(rec.raw) : null;
  origRaw = rec.origRaw ? new Float32Array(rec.origRaw) : null;
  mask = rec.mask ? new Uint8Array(rec.mask) : null;
  origMask = rec.origMask ? new Uint8Array(rec.origMask) : null;
  depthGuide = rec.guide ? new Uint8Array(rec.guide) : null;
  depthStale = !!rec.depthStale;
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
  midEl.value = '0';
  realismEl.value = s.realism != null ? s.realism : '0';
  detailEl.value = s.detail != null ? s.detail : '0';
  edgeEl.value = s.edgeKeep != null ? s.edgeKeep : '0'; // saved before Edge keep: the plain Smoothing it had (0%)
  depthKind = s.depthKind || 'ai'; // saved before depth sources were recorded: taken as AI (Realism starts at 0: no change)
  if (s.midtones != null) midEl.value = s.midtones;
  else if (Number(s.contrast) > 100) {
    // Saved before the height curve: its linear Contrast gain becomes the nearest Midtones, with Contrast 100%.
    midEl.value = String(midtonesForOldContrast(Number(s.contrast) / 100));
    contrastEl.value = '100';
  }
  if (s.sink != null) sinkEl.value = s.sink;
  if (s.smooth != null) smoothEl.value = s.smooth;
  invertEl.checked = !!s.invert;
  if (s.stlMode) stlModeEl.value = s.stlMode;
  holesChoice = !!s.holes;
  holesEl.checked = holesChoice;
  setRot({ x: s.rotX, y: s.rotY });
  tuneCommitted = tuneSnapshot();
  // A model this device does not offer (Large on a phone) falls back to Auto.
  modelEl.value = s.model && modelEl.querySelector(`option[value="${s.model}"]`) ? s.model : 'auto';
  setStage(raw ? 'preview' : (photoRgba ? 'crop' : 'empty'));
  if (rec.pendingAnalysis && photoRgba) resumeAnalysis(rec.pendingAnalysis);
}

// Autosaves run one after another on ONE chain: each starts when the previous one is stored and records the state at its
// own turn, so a later save (e.g. a Cancel clearing pendingAnalysis) can never be overwritten by an earlier one.
let autosaveChain = Promise.resolve();
function autosaveNow() {
  clearTimeout(autosaveTimer);
  autosaveChain = autosaveChain.then(() => {
    if (!photoRgba && !raw) return null;
    return serializeProject('__autosave__', fileName).then((rec) => saveProject(rec));
  }).catch((err) => setStatus(`Autosave failed: ${errText(err)}`));
  return autosaveChain;
}
function scheduleAutosave() {
  if (!photoRgba && !raw) return;
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(autosaveNow, 1000);
}

for (const el of [widthEl, depthEl, baseEl, stlModeEl, holesEl, resEl, cutEl, contrastEl, sinkEl, smoothEl, invertEl]) {
  el.addEventListener('change', scheduleAutosave);
}

// Projects window: the saved projects as cards, newest first (listProjects leaves the autosave record out).
const PROJ_ICON = {
  trash: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>',
  pencil: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
  image: '<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-9 9"/></svg>',
};
let projThumbUrls = []; // the cards' thumbnail object URLs: revoked when the list is drawn again or the window closes
let projListGen = 0;    // a newer draw (or a close) makes an older draw still reading storage stop

function revokeProjThumbs() {
  for (const u of projThumbUrls) URL.revokeObjectURL(u);
  projThumbUrls = [];
}

/** "today", "yesterday", "3 days ago" (up to 6 days), else the date; counted in calendar days on this device. */
function relativeDay(ts, now) {
  const day0 = (t) => new Date(t).setHours(0, 0, 0, 0);
  const days = Math.round((day0(now) - day0(ts)) / 86400000);
  if (days === 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days > 1 && days < 7) return `${days} days ago`;
  return new Date(ts).toLocaleDateString();
}

function projEl(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
}
function iconButton(className, label, svg) {
  const b = projEl('button', `proj-icon ${className}`);
  b.type = 'button'; b.title = label; b.setAttribute('aria-label', label); b.innerHTML = svg;
  return b;
}

async function openSavedProject(it) {
  try {
    await restoreProject(it);
    closeProjects();
  } catch (err) {
    setStatus(`Could not load "${it.name || 'relief'}": ${errText(err)}`);
  }
}

function projectCard(it, now, fresh) {
  const name = it.name || 'relief', ts = it.updatedAt || now;
  const card = projEl('div', fresh ? 'proj-card just-saved' : 'proj-card');
  card.dataset.id = it.id;
  const open = projEl('button', 'proj-open');
  open.type = 'button'; open.setAttribute('aria-label', `Open ${name}`);
  if (it.thumbBlob) {
    const url = URL.createObjectURL(it.thumbBlob);
    projThumbUrls.push(url);
    const img = projEl('img'); img.alt = ''; img.src = url;
    open.append(img);
  } else {
    open.innerHTML = PROJ_ICON.image;
  }
  const nameEl = projEl('span', 'proj-name', name); nameEl.title = name;
  const renameBtn = iconButton('proj-rename', `Rename ${name}`, PROJ_ICON.pencil);
  const nameRow = projEl('div', 'proj-name-row'); nameRow.append(nameEl, renameBtn);
  const date = projEl('span', 'proj-date', relativeDay(ts, now)); date.title = new Date(ts).toLocaleString();
  const sub = projEl('div', 'proj-sub'); sub.append(date, projEl('span', it.raw ? 'proj-chip hm' : 'proj-chip', it.raw ? 'Height map' : 'Photo only'));
  const info = projEl('div', 'proj-info'); info.append(nameRow, sub);
  const delBtn = iconButton('proj-del', `Delete ${name}`, PROJ_ICON.trash);
  card.append(open, info, delBtn);

  // A tap anywhere on the card opens it, except on its own controls (rename, delete, the delete question).
  card.addEventListener('click', (ev) => {
    if (ev.target.closest('button:not(.proj-open), input, .proj-confirm')) return;
    openSavedProject(it);
  });

  renameBtn.addEventListener('click', () => {
    const input = projEl('input', 'proj-rename-in');
    input.type = 'text'; input.value = name; input.enterKeyHint = 'done'; input.setAttribute('aria-label', 'New name');
    nameRow.replaceChildren(input);
    input.focus(); input.select();
    let done = false;
    const finish = async (keep) => {
      if (done) return;
      done = true;
      const next = input.value.trim();
      if (!keep || !next || next === name) { nameRow.replaceChildren(nameEl, renameBtn); return; }
      try {
        await renameProject(it.id, next);
      } catch (err) {
        setStatus(`Could not rename "${name}": ${errText(err)}`);
      }
      renderProjectList();
    };
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
      else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); finish(false); } // cancels the rename only
    });
    input.addEventListener('blur', () => finish(true));
  });

  // Delete asks on the card itself: "Delete this project? [Delete] [Keep]".
  delBtn.addEventListener('click', () => {
    const yes = projEl('button', 'danger', 'Delete'), no = projEl('button', '', 'Keep');
    yes.type = 'button'; no.type = 'button';
    const btns = projEl('div'); btns.append(yes, no);
    const ask = projEl('div', 'proj-confirm'); ask.append(projEl('span', '', 'Delete this project?'), btns);
    card.append(ask);
    no.focus();
    no.addEventListener('click', () => ask.remove());
    yes.addEventListener('click', async () => {
      yes.disabled = true; no.disabled = true;
      try {
        await deleteProject(it.id);
      } catch (err) {
        setStatus(`Could not delete "${name}": ${errText(err)}`);
      }
      renderProjectList();
    });
  });
  return card;
}

async function renderProjectList(highlightId = null) {
  const gen = ++projListGen;
  let items;
  try {
    items = await listProjects();
  } catch (err) {
    if (gen !== projListGen) return;
    revokeProjThumbs();
    projListEl.textContent = '';
    setStatus(`Could not read saved projects: ${errText(err)}`);
    return;
  }
  if (gen !== projListGen) return;
  revokeProjThumbs();
  projListEl.textContent = '';
  if (!items.length) {
    const empty = projEl('div', 'proj-empty');
    empty.append(projEl('b', '', 'No saved projects yet'),
      projEl('span', '', "Save your current work above; it's also saved automatically and restored when you reopen the app."));
    projListEl.append(empty);
    return;
  }
  const now = Date.now();
  for (const it of items) projListEl.append(projectCard(it, now, it.id === highlightId));
}

function closeProjects() {
  projModal.hidden = true;
  projListGen++;
  revokeProjThumbs();
  projListEl.textContent = '';
}

$('btn-projects').addEventListener('click', () => {
  projNameIn.value = fileName || 'relief';
  projSaveBtn.disabled = !photoRgba && !raw;
  renderProjectList();
  projModal.hidden = false;
});
$('btn-proj-close').addEventListener('click', closeProjects);
// Esc and a click on the backdrop close the window (a press that started inside the window and ended outside does not).
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && !projModal.hidden) closeProjects();
});
let projPressOnBackdrop = false;
projModal.addEventListener('pointerdown', (ev) => { projPressOnBackdrop = ev.target === projModal; });
projModal.addEventListener('click', (ev) => {
  if (ev.target === projModal && projPressOnBackdrop) closeProjects();
});
// Save (the button, or Enter in the name field): the new card comes first in the list, briefly highlighted.
$('proj-save-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (!photoRgba && !raw) return;
  const name = projNameIn.value.trim() || fileName || 'relief';
  fileName = name;
  const id = `p_${Date.now()}`;
  try {
    await saveProject(await serializeProject(id, name));
  } catch (err) {
    setStatus(`Could not save the project: ${errText(err)}`);
    return;
  }
  renderProjectList(id);
});

getProject('__autosave__').then((rec) => {
  if (rec && stageMode === 'empty') return restoreProject(rec);
  return null;
}).catch((err) => setStatus(`Could not restore your last session: ${errText(err)}`));

// The ESP Panel touch board (src/esp-panel.js): loaded on its own, after the app, so the app never waits for it or fails
// with it. window.__esp is its handle (link, open, close), for tests and the console.
import('./esp-panel.js').then((m) => { window.__esp = m.mountEspPanel(); }).catch((err) => console.warn('ESP board: not loaded', err));
