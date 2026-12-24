// src/app.js — Main UI controller for HeightMap Studio (Crop -> Depth Anything V2 -> 2D/3D + Eraser -> STL/PNG export).
import { processDepthGrid, gridSideForWidth, heightmapToMesh, trisToBinaryStl, heightmapToStep, zeroIsEmpty, stepBlockReason, midtonesForOldContrast, textureShadingDepth, photoDetailLayer, adjustPhotoTone, transformPhotoRgba, applyBrushDab, applyPhotoBrushDab, applyMagicErase, beginBrushStroke, brushStrokeTo, DEFAULT_PX_PER_MM } from './heightmap.js';
import { saveProject, getProject, deleteProject } from './projects.js';
import { reliefSizeMm, reliefHeightMap } from './heightmap.js';
import { bitReach, unreachable } from './bit-reach.js';
import { HI_DETAIL_LEVELS, MODEL_SIDE, hiDetailPlan } from './depth-tiles.js';
import { fillIcons, iconsReady, icon } from './icons.js';
import { BRUSH_PROFILES, DEFAULT_PROFILE, profilePath, curveFromPoints, curvePointsFromProfile } from './brush-profiles.js';
import { createView3d } from './view3d.js';
import { mountPsCapture } from './ps-capture.js';
import { mountProjectsWindow } from './projects-window.js';
import { mountPhoneSplit } from './phone-split.js';
import { composite } from './layers.js';
import { mountNewFile } from './new-file.js';

const $ = (id) => document.getElementById(id);
// Icons: the page's <svg data-icon> placeholders become their icons (src/icons.js, the one table of icons).
iconsReady.then(() => fillIcons());
// Phone or tablet: decided here only; the worker gets it in each job message.
// iPadOS Safari reports a Mac user agent, so a touch-screen "Mac" is an iPad.
const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '')
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
// Relief grid limits: the same on phones as on a PC (a larger grid is slower to show and export; the Resolution label shows
// the grid size it gives).
const maxPxPerMm = 5.0;
const maxCap = 800;
const NEW_FILE_MAX_SIDE = 1024; // a New file canvas's longest side in grid points (at Resolution px/mm, capped)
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
// Layers (src/layers.js; JOB 2, step 1 of the layered canvas, Fred 2026-12-24). The relief is the layers joined,
// bottom first: the Analysis layer is the depth map itself (raw, its cut-outs in mask), the others sit in extraLayers
// at the depth map's size. Until the Layers panel exists extraLayers stays empty, and heights() is raw unchanged.
const analysisLayer = { id: 'analysis', name: 'Analysis', visible: true, opacity: 1, blend: 'normal', dx: 0, dy: 0, effects: [] };
let extraLayers = [];
// Clear canvas's one undo step: the work as a project record (serializeProject), until new work starts
let clearedWork = null;
const layerCache = new Map(); // composite's per-layer effect results
let hmCrop = null; // the Heightmap step's crop box (0..1 of the relief) while the Crop tool is chosen, else null
let brushDir = 'raise', brushProfile = DEFAULT_PROFILE; // the Heightmap step's Height tool: Raise | Lower; the dab's profile (brush-profiles.js)
let brushMode = 'off', stroke = null, drag = null; // stroke: the brush stroke in progress (pointer down to up), else null
const undoStack = [], redoStack = [];
const photoUndoStack = [], photoRedoStack = [];
let psCapture = null; // the Photometric 4-Light window (src/ps-capture.js), mounted further down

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
  } else if (psCapture?.firstShotUrl()) { // a Photometric relief: its first shot
    thumbGen = -1;
    thumbEl.src = psCapture.firstShotUrl();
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
    absolute: depthKind === 'drawn', // a New file canvas: its heights as painted (no stretch to the floor and Depth Z)
  };
}

/** Where the current depth map came from: 'ai' (relative nearness from the AI), 'texture', 'photometric' or 'drawn' (New file). */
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

// The brush card. Photo step: Crop/Off, Paint (lighter), Burn (darker), Blur, Erase, Magic, Restore. Heightmap step: one
// Height tool with a Raise | Lower switch (Fred, 2026-12-24: one tool, not two), so Burn is hidden there and the Height
// tool is the 'paint' button (a Lower stroke paints with 'burn'); Magic is photo-only. Paint and Height: the brush icon.
// 'off' is no brush: Crop/Off on the photo (the crop box moves), Select on the height map (a touch changes nothing).
// 'crop' (Heightmap step only): a crop box on the 2D view, Apply crop trims the relief without analysing again.
const BRUSH_WORDS = {
  crop: { off: 'Crop/Off', paint: 'Paint', burn: 'Burn', blur: 'Blur', erase: 'Erase', magic: 'Magic', restore: 'Restore' },
  preview: { off: 'Select', crop: 'Crop', paint: 'Height', blur: 'Blur', erase: 'Erase', restore: 'Restore' },
};
const brushDirEl = $('brush-dir'), brushProfileEl = $('brush-profile'), brushProfileWrap = $('brush-profile-wrap'), hmCropRow = $('hm-crop-row'), hmCropBtn = $('btn-hm-crop');
/** The tool's icon, by role: a placeholder until the icons are loaded, then the icon itself. */
function setToolIcon(btn, role) {
  const svg = btn.querySelector('svg');
  if (!svg || (svg.dataset.icon ?? svg.dataset.iconRole) === role) return;
  if (svg.dataset.icon) { svg.dataset.icon = role; return; }
  const html = icon(role, 20);
  if (!html) return;
  svg.outerHTML = html;
  btn.querySelector('svg').dataset.iconRole = role;
}
/** The mode a dab paints with: on the Heightmap step the Height tool raises or lowers by the switch. */
const dabMode = () => (stageMode === 'preview' && brushMode === 'paint' && brushDir === 'lower' ? 'burn' : brushMode);
/** What the card shows for the chosen tool: the switch (Height only), the profile (the tools that use one), the crop row. */
function syncBrushCard() {
  const isPrev = stageMode === 'preview';
  brushDirEl.hidden = !(isPrev && brushMode === 'paint');
  hmCropRow.hidden = !(isPrev && brushMode === 'crop');
  $('brush-size-row').hidden = $('brush-sliders').hidden = isPrev && brushMode === 'crop'; // nothing to size with a crop box
  syncHmCropButton();
  for (const b of brushDirEl.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.mode === brushDir));
  // the Heightmap step's Erase / Restore cut out / put back whole pixels, Magic picks by colour: no profile
  brushProfileWrap.hidden = brushMode === 'off' || brushMode === 'magic' || brushMode === 'crop' || (isPrev && (brushMode === 'erase' || brushMode === 'restore'));
  if (brushProfileWrap.hidden) setProfileOpen(false);
  for (const b of brushProfileEl.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.mode === brushProfile));
  $('brush-curve').hidden = brushProfileWrap.hidden || brushProfile !== 'custom';
  drawProfiles();
}
function selectBrush(mode) {
  brushMode = mode;
  // the Heightmap step's crop box: the whole relief when the tool is picked, gone when it is left; drawn on the 2D view
  hmCrop = brushMode === 'crop' && stageMode === 'preview' ? { x0: 0, y0: 0, x1: 1, y1: 1 } : null;
  if (hmCrop && viewMode === '3d') viewSwitch.querySelector('[data-mode="2d"]')?.click();
  for (const b of brushToolsEl.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.brush === brushMode));
  canvas2d.style.cursor = brushMode === 'off' ? '' : 'crosshair';
  syncBrushCard();
}
function syncBrushLabels(next) {
  const isCrop = next === 'crop';
  brushTitleEl.textContent = isCrop ? 'Photo Brush' : 'Heightmap Brush';
  restoreBtn.textContent = isCrop ? 'Reset Photo Edits' : 'Reset Depth Edits';
  const words = BRUSH_WORDS[isCrop ? 'crop' : 'preview'];
  for (const b of brushToolsEl.querySelectorAll('button')) {
    const w = words[b.dataset.brush];
    b.hidden = !w;
    if (w) b.querySelector('span').textContent = w;
  }
  const n = Object.keys(words).length;
  brushToolsEl.dataset.n = n; // one row, or two when 7 don't fit (index.html)
  brushToolsEl.style.setProperty('--n', n);
  setToolIcon(brushToolsEl.querySelector('[data-brush="off"]'), isCrop ? 'brush-crop' : 'brush-off');
  // a tool the step doesn't have: Burn becomes Height + Lower, Magic turns the brush off
  if (!isCrop && brushMode === 'burn') { brushDir = 'lower'; selectBrush('paint'); }
  else if (!isCrop && brushMode === 'magic') selectBrush('off');
  else if (isCrop && brushMode === 'crop') selectBrush('off');
  else if (isCrop && brushMode === 'paint' && brushDir === 'lower') selectBrush('burn');
  else syncBrushCard();
}

/** The Heightmap tab and the edit panel say so when the depth map belongs to the photo before a rotate/flip. */
function syncDepthStale() {
  const hmTab = stageTabs.querySelector('[data-tab="preview"]');
  hmTab.textContent = raw && depthStale ? 'Heightmap (old)' : 'Heightmap';
  $('stale-note').hidden = !(raw && depthStale);
}

/**
 * The brush's diameter in the app's unit (Fred, 2026-12-24: brushes in units too): the radius is Size / 320 of the picture's
 * width (paintStrokeTo), and the relief is Width wide; on the Photo step that width is the crop's.
 */
function brushSizeText() {
  const span = stageMode === 'crop' ? Math.max(0.05, crop.x1 - crop.x0) : 1;
  const mm = ((2 * (Number(brushEl.value) || 12)) / 320) * (widthMm() / span);
  if (unitEl.value === 'in') return `${(mm / 25.4).toFixed(2)} in`;
  return `${mm < 10 ? mm.toFixed(1) : Math.round(mm)} mm`;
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
  if (next !== 'empty') clearedWork = null; // new work: a cleared canvas can't come back over it
  $('undo-redo').hidden = next === 'empty' && !clearedWork;
  $('btn-clear').hidden = next === 'empty';
  $('btn-export').hidden = next !== 'preview';
  if (next !== 'preview') $('export-modal').hidden = true;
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
  drawCropBox(ctx, W, H, crop);
}

/** A crop box over the drawn picture (0..1 of it): the outside dimmed, the box and its 4 corner handles. */
function drawCropBox(ctx, W, H, b) {
  const x = b.x0 * W, y = b.y0 * H, w = (b.x1 - b.x0) * W, h = (b.y1 - b.y0) * H;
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
  // the 4 corners and the middle of each side (a side handle pulls that side only)
  for (const [hx, hy] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h], [x + w / 2, y], [x + w / 2, y + h], [x, y + h / 2], [x + w, y + h / 2]]) {
    ctx.fillRect(hx - hs / 2, hy - hs / 2, hs, hs);
    ctx.strokeRect(hx - hs / 2, hy - hs / 2, hs, hs);
  }
}

/** The relief's heights before Tune: every layer joined (composite). The Analysis layer alone (as today) is raw itself. */
function heights() {
  if (!raw || !extraLayers.length) return raw;
  return composite([{ ...analysisLayer, heights: raw }, ...extraLayers], srcW, srcH, { cache: layerCache });
}

function currentProcessed(maxSide = exportGridSide()) {
  return processDepthGrid(heights(), srcW, srcH, reliefOptions(maxSide));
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
  const { W, H, data, mask: m } = processDepthGrid(heights(), srcW, srcH, opts);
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
  if (hmCrop) drawCropBox(ctx, W, H, hmCrop);
}

// The 3D view and its light (src/view3d.js).
const view3d = createView3d({ el: view3dEl, isShown: () => (viewMode === '3d' || viewMode === 'split') && stageMode === 'preview', tint: BIT_TINT });

async function render3dPreview() {
  if (!raw || stageMode !== 'preview' || (viewMode !== '3d' && viewMode !== 'split')) return;
  await view3d.ready();
  view3d.show(heightmapToMesh(heights(), srcW, srcH, reliefOptions(BIT_PREVIEW_SIDE)), bitMiss());
}

function syncUndoButtons() {
  if (stageMode === 'empty') { undoBtn.disabled = !clearedWork; redoBtn.disabled = true; return; } // after Clear canvas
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
  valBrush.textContent = brushSizeText();
  valHard.textContent = `${hardEl.value}%`;
  const isMagic = stageMode === 'crop' && brushMode === 'magic';
  $('lbl-op').textContent = isMagic ? 'Tolerance' : 'Opacity';
  valOp.textContent = isMagic ? `${Math.round(Number(opEl.value) * 0.9)}` : `${opEl.value}%`;
  baseEl.disabled = stlModeEl.value !== 'solid';
  syncExportOptions();
  syncUndoButtons();
  $('rot-note').hidden = !(raw && (rot.x || rot.y) && processDepthGrid(heights(), srcW, srcH, reliefOptions(360)).overhang);
  if (stageMode === 'crop') renderCrop();
  if (stageMode === 'preview') {
    if (viewMode === '2d' || viewMode === 'split') render2dPreview();
    if (viewMode === '3d' || viewMode === 'split') {
      render3dPreview().catch((err) => setStatus(`3D preview failed: ${errText(err)}`));
    }
  }
  window.__esp?.reliefChanged(); // the ESP board's 3D page: sent once the relief is still, only while the board shows it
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
    psCapture.open();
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
    for (const a of [e.rgba, e.orig, e.raw, e.mask, e.origRaw, e.origMask, e.guide]) {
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
// The size part (W, H, the originals, the photo guide, the photo crop) changes only with the Heightmap step's crop; those
// arrays are never written in place, so entries share them.
const depthSnapshot = () => ({ raw: new Float32Array(raw), mask: mask ? new Uint8Array(mask) : null, tune: tuneSnapshot(),
  W: srcW, H: srcH, origRaw, origMask, guide: depthGuide, crop: { ...crop } });
function applyDepthSnapshot(s) {
  raw = s.raw; mask = s.mask; applyTune(s.tune);
  if (s.W) { srcW = s.W; srcH = s.H; origRaw = s.origRaw; origMask = s.origMask; depthGuide = s.guide; crop = { ...s.crop }; }
  if (hmCrop) hmCrop = { x0: 0, y0: 0, x1: 1, y1: 1 };
  syncHmCropButton();
}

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
  if (brushMode === 'off' || brushMode === 'crop') return; // the crop box is dragged, not painted
  const isCrop = stageMode === 'crop' && photoRgba;
  const isPrev = stageMode === 'preview' && raw;
  if (!isCrop && !isPrev) return;
  const W = isCrop ? photoW : srcW, H = isCrop ? photoH : srcH;
  const p = normPt(ev), cx = p.x * W, cy = p.y * H;
  const radius = Math.max(2, (Number(brushEl.value) || 12) * (W / 320));
  const opts = { mode: dabMode(), radius, hardness: Number(hardEl.value) / 100, opacity: Number(opEl.value) / 100, stroke, profile: profileNow() };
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
  btn.addEventListener('click', () => { selectBrush(btn.dataset.brush); renderAll(); });
}
for (const btn of brushDirEl.querySelectorAll('button')) {
  btn.addEventListener('click', () => { brushDir = btn.dataset.mode; syncBrushCard(); });
}
// The brush's profile (Fred, 2026-12-24; bspline's picker): one button beside Hardness showing the shape and its name,
// tapped open to a grid of the shapes (data-mode buttons: the ESP board reads them as a choice). Each shape is drawn one
// side only, the centre at the left (Fred), at the Hardness set now, so moving Hardness redraws them.
const profileChip = $('brush-profile-chip'), curveBox = $('brush-curve-box');
const CURVE_KEY = 'hm-brush-curve'; // this device's Custom curve: [[u, value], ...]
let customPts = (() => { try { const p = JSON.parse(localStorage.getItem(CURVE_KEY)); return Array.isArray(p) && p.length >= 2 ? p : null; } catch { return null; } })() ?? curvePointsFromProfile();
let customFn = curveFromPoints(customPts);
/** The profile a dab paints with: its id, or the Custom curve itself. */
const profileNow = () => (brushProfile === 'custom' ? customFn : brushProfile);
const shapeSvg = (kind, w, h) => `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><path d="${profilePath(kind, Number(hardEl.value) / 100, w, h)}" fill="currentColor"/></svg>`;
brushProfileEl.innerHTML = BRUSH_PROFILES.map((p) => `<button type="button" data-mode="${p.id}" aria-pressed="false"><svg></svg><span>${p.label}</span></button>`).join('');
function drawProfiles() {
  const label = BRUSH_PROFILES.find((p) => p.id === brushProfile)?.label ?? '';
  profileChip.innerHTML = `${shapeSvg(profileNow(), 34, 16)}<span>${label}</span><span class="car" aria-hidden="true">▾</span>`;
  profileChip.setAttribute('aria-label', `Brush profile: ${label}`);
  if (brushProfileEl.hidden) return;
  for (const b of brushProfileEl.querySelectorAll('button')) b.querySelector('svg').outerHTML = shapeSvg(b.dataset.mode === 'custom' ? customFn : b.dataset.mode, 46, 20);
}
function setProfileOpen(open) {
  if (open === !brushProfileEl.hidden) return;
  brushProfileEl.hidden = !open;
  profileChip.setAttribute('aria-expanded', String(open));
  if (open) drawProfiles();
}
profileChip.addEventListener('click', () => {
  setProfileOpen(brushProfileEl.hidden);
  if (!brushProfileEl.hidden) brushProfileEl.querySelector('[aria-pressed="true"]')?.focus();
});
for (const btn of brushProfileEl.querySelectorAll('button')) {
  btn.addEventListener('click', () => { brushProfile = btn.dataset.mode; setProfileOpen(false); syncBrushCard(); profileChip.focus(); });
}
brushProfileEl.addEventListener('keydown', (ev) => {
  const all = [...brushProfileEl.querySelectorAll('button')], i = all.indexOf(document.activeElement), cols = 5;
  const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols }[ev.key];
  if (ev.key === 'Escape') { setProfileOpen(false); profileChip.focus(); ev.preventDefault(); }
  else if (step && i >= 0) { all[Math.max(0, Math.min(all.length - 1, i + step))].focus(); ev.preventDefault(); }
});
document.addEventListener('pointerdown', (ev) => { if (!brushProfileEl.hidden && !brushProfileEl.contains(ev.target) && !profileChip.contains(ev.target)) setProfileOpen(false); });
hardEl.addEventListener('input', drawProfiles);

// The Custom shape: a curve through points in a box (u: the centre at the left to the edge at the right; value: up). Drag a
// point (the two ends only up and down); tap the line or the box to add one there; tap a point twice to remove it. It
// starts as the normal brush (Soft 2, 6 points; Fred) and is kept on this device; Normal puts it back.
const CB = { W: 300, H: 120, pad: 8 };
const toBox = ([u, v]) => [u * CB.W, CB.H - CB.pad - v * (CB.H - 2 * CB.pad)];
const fromEv = (ev) => {
  const r = curveBox.getBoundingClientRect(), x = ((ev.clientX - r.left) / r.width) * CB.W, y = ((ev.clientY - r.top) / r.height) * CB.H;
  return [Math.max(0, Math.min(1, x / CB.W)), Math.max(0, Math.min(1, (CB.H - CB.pad - y) / (CB.H - 2 * CB.pad)))];
};
function drawCurve() {
  const line = Array.from({ length: 101 }, (_, i) => toBox([i / 100, Math.max(0, Math.min(1, customFn(i / 100)))]).map((n) => n.toFixed(1)).join(','));
  const grid = [0.25, 0.5, 0.75].map((g) => `<line x1="${g * CB.W}" y1="0" x2="${g * CB.W}" y2="${CB.H}" stroke="#2a3346"/><line x1="0" y1="${toBox([0, g])[1]}" x2="${CB.W}" y2="${toBox([0, g])[1]}" stroke="#2a3346"/>`).join('');
  const dots = customPts.map((p, i) => { const [x, y] = toBox(p); return `<circle data-i="${i}" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="7" fill="#fff" stroke="#3b82f6" stroke-width="2"/>`; }).join('');
  curveBox.innerHTML = `${grid}<path d="M0,${CB.H} L${line.join(' L')} L${CB.W},${CB.H} Z" fill="rgba(59,130,246,.25)" stroke="#3b82f6" stroke-width="2"/>${dots}`;
}
function setCustom(pts, save) {
  customPts = pts;
  customFn = curveFromPoints(customPts);
  drawCurve();
  drawProfiles();
  if (save) localStorage.setItem(CURVE_KEY, JSON.stringify(customPts));
}
let curveDrag = null, lastTap = { i: -1, at: 0 };
curveBox.addEventListener('pointerdown', (ev) => {
  ev.preventDefault();
  const p = fromEv(ev), r = curveBox.getBoundingClientRect(), pxPerU = r.width, pxPerV = r.height * (1 - (2 * CB.pad) / CB.H);
  let i = -1, best = 16; // the nearest point within 16 px
  customPts.forEach(([u, v], k) => { const d = Math.hypot((u - p[0]) * pxPerU, (v - p[1]) * pxPerV); if (d < best) { best = d; i = k; } });
  const now = performance.now();
  if (i > 0 && i < customPts.length - 1 && lastTap.i === i && now - lastTap.at < 400) { // a second tap: remove it
    setCustom(customPts.filter((_, k) => k !== i), true);
    lastTap = { i: -1, at: 0 };
    return;
  }
  if (i < 0 && customPts.length < 12) { // a new point where the finger is (between the ends)
    const u = Math.max(0.01, Math.min(0.99, p[0]));
    const pts = [...customPts, [u, p[1]]].sort((a, b) => a[0] - b[0]);
    i = pts.findIndex((q) => q[0] === u);
    setCustom(pts, false);
  }
  if (i < 0) return;
  lastTap = { i, at: now };
  curveDrag = { i };
  curveBox.setPointerCapture(ev.pointerId);
});
curveBox.addEventListener('pointermove', (ev) => {
  if (!curveDrag) return;
  const [u, v] = fromEv(ev), i = curveDrag.i, pts = customPts.map((q) => [...q]);
  const last = pts.length - 1;
  pts[i][1] = Math.round(v * 1000) / 1000;
  if (i > 0 && i < last) pts[i][0] = Math.round(Math.max(pts[i - 1][0] + 0.02, Math.min(pts[i + 1][0] - 0.02, u)) * 1000) / 1000;
  setCustom(pts, false);
});
for (const t of ['pointerup', 'pointercancel']) curveBox.addEventListener(t, () => { if (curveDrag) { curveDrag = null; setCustom(customPts, true); } });
$('btn-curve-reset').addEventListener('click', () => setCustom(curvePointsFromProfile(), true));
drawCurve();
syncBrushCard();

const doUndo = () => {
  flushRender();
  if (stageMode === 'empty') { // Clear canvas's one undo step: the work back as it was
    const rec = clearedWork;
    if (rec) restoreProject(rec).then(() => scheduleAutosave(), (err) => setStatus(`Could not bring the work back: ${errText(err)}`));
    return;
  }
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
  applyDepthSnapshot(prev);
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
  applyDepthSnapshot(next);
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
  if (stageMode === 'preview' && raw && hmCrop) {
    const p = normPt(ev), kind = cropHandle(p, hmCrop);
    if (!kind) return;
    canvas2d.setPointerCapture(ev.pointerId);
    drag = { kind, start: p, orig: { ...hmCrop }, hm: true };
    return;
  }
  if (stageMode === 'preview' && raw && brushMode !== 'off' && brushMode !== 'crop') {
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
  const p = normPt(ev), kind = cropHandle(p, crop);
  if (!kind) return;
  canvas2d.setPointerCapture(ev.pointerId);
  drag = { kind, start: p, orig: { ...crop } };
});

canvas2d.addEventListener('pointermove', (ev) => {
  if ((stageMode === 'crop' || stageMode === 'preview') && stroke) { paintStrokeTo(ev); return; }
  if (!drag) return;
  if (drag.hm) {
    if (!hmCrop) return;
    hmCrop = dragCropBox(drag, normPt(ev));
    syncHmCropButton();
  } else if (stageMode === 'crop') crop = dragCropBox(drag, normPt(ev));
  else return;
  requestRender();
});

/** Which part of crop box `b` a press at `p` takes: a corner (nw / ne / sw / se), the middle of a side (n / s / w / e),
 *  the inside (move), or nothing. Corners first, then the side handles, nearest wins. */
function cropHandle(p, b) {
  const tol = 0.08, near = (a, c) => Math.abs(a - c) < tol;
  const L = near(p.x, b.x0), R = near(p.x, b.x1), T = near(p.y, b.y0), B = near(p.y, b.y1);
  if (L && T) return 'nw'; if (R && T) return 'ne'; if (L && B) return 'sw'; if (R && B) return 'se';
  const mx = (b.x0 + b.x1) / 2, my = (b.y0 + b.y1) / 2;
  const sides = [['n', mx, b.y0], ['s', mx, b.y1], ['w', b.x0, my], ['e', b.x1, my]]
    .map(([k, hx, hy]) => [k, Math.hypot(p.x - hx, p.y - hy)]).filter(([, d]) => d < tol).sort((a, c) => a[1] - c[1]);
  if (sides.length) return sides[0][0];
  return p.x >= b.x0 && p.x <= b.x1 && p.y >= b.y0 && p.y <= b.y1 ? 'move' : null;
}
/** The box a drag makes, from the box it started with: moved inside the picture, or a corner pulled (8% at least). */
function dragCropBox({ kind, start, orig: o }, p) {
  const minS = 0.08;
  if (kind === 'move') {
    const dx = Math.max(-o.x0, Math.min(1 - o.x1, p.x - start.x));
    const dy = Math.max(-o.y0, Math.min(1 - o.y1, p.y - start.y));
    return { x0: o.x0 + dx, y0: o.y0 + dy, x1: o.x1 + dx, y1: o.y1 + dy };
  }
  const b = { ...o };
  if (kind.includes('w')) b.x0 = Math.min(o.x1 - minS, Math.max(0, p.x));
  if (kind.includes('e')) b.x1 = Math.max(o.x0 + minS, Math.min(1, p.x));
  if (kind.includes('n')) b.y0 = Math.min(o.y1 - minS, Math.max(0, p.y));
  if (kind.includes('s')) b.y1 = Math.max(o.y0 + minS, Math.min(1, p.y));
  return b;
}

/** The crop box in relief pixels, or null when it keeps the whole relief. */
function hmCropPx() {
  if (!hmCrop || !raw) return null;
  const x0 = Math.round(hmCrop.x0 * srcW), x1 = Math.round(hmCrop.x1 * srcW), y0 = Math.round(hmCrop.y0 * srcH), y1 = Math.round(hmCrop.y1 * srcH);
  return x1 - x0 >= 8 && y1 - y0 >= 8 && (x1 - x0 < srcW || y1 - y0 < srcH) ? { x0, x1, y0, y1 } : null;
}
function syncHmCropButton() { hmCropBtn.disabled = !hmCropPx(); }
/** Apply crop: the relief keeps the box only (heights, cut-outs, the originals Restore goes back to). When the photo is
 *  lined up with it (a photo guide: AI and Texture depth), the photo's crop box shrinks to match, so Edge keep / Detail
 *  stay lined up and a new Analyze reads the same place. Width stays: the kept part fills the piece. One undo step. */
hmCropBtn.addEventListener('click', () => {
  const b = hmCropPx();
  if (!b) return;
  flushRender();
  pushUndo();
  const nW = b.x1 - b.x0, nH = b.y1 - b.y0;
  const cut = (a) => {
    if (!a) return a;
    const out = new a.constructor(nW * nH);
    for (let y = 0; y < nH; y++) out.set(a.subarray((b.y0 + y) * srcW + b.x0, (b.y0 + y) * srcW + b.x1), y * nW);
    return out;
  };
  raw = cut(raw); origRaw = cut(origRaw); mask = cut(mask); origMask = cut(origMask);
  if (depthGuide) {
    depthGuide = cut(depthGuide);
    const cw = crop.x1 - crop.x0, ch = crop.y1 - crop.y0;
    crop = { x0: crop.x0 + (b.x0 / srcW) * cw, x1: crop.x0 + (b.x1 / srcW) * cw, y0: crop.y0 + (b.y0 / srcH) * ch, y1: crop.y0 + (b.y1 / srcH) * ch };
  }
  srcW = nW; srcH = nH;
  hmCrop = { x0: 0, y0: 0, x1: 1, y1: 1 };
  syncHmCropButton();
  renderAll();
  scheduleAutosave();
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
    job.worker.postMessage({ raw: heights(), srcW, srcH, opts, label: fileName });
    return;
  }
  const { tris } = heightmapToMesh(heights(), srcW, srcH, opts);
  if (!tris.length) {
    setStatus(NOTHING_TO_EXPORT);
    return;
  }
  downloadBlob(new Blob([trisToBinaryStl(tris, fileName)], { type: 'application/octet-stream' }), `${fileName}-relief.stl`);
});

$('btn-step').addEventListener('click', () => {
  if (!raw) return;
  const stepText = heightmapToStep(heights(), srcW, srcH, { ...reliefOptions(64), label: fileName });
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

// Photometric Stereo (4-Light) window (src/ps-capture.js); the depth it builds becomes the relief here.
psCapture = mountPsCapture({
  setStatus, errText, decodeFailText, buildSide: PS_BUILD_SIDE,
  onBuild(res) {
    raw = res.data; origRaw = new Float32Array(res.data);
    mask = res.mask || null; origMask = mask ? new Uint8Array(mask) : null;
    undoStack.length = 0; redoStack.length = 0;
    srcW = res.W; srcH = res.H;
    depthStale = false;
    fileName = 'photometric-relief';
    srcFileLabel = 'Photometric 4-Light';
    srcOriginLabel = `4 shots · ${srcW}×${srcH}`;
    badgeEl.textContent = 'Photometric · 4-Light';
    depthArrived('photometric');
    setStage('preview');
  },
});

// IndexedDB project persistence & autosave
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

// the bar between the preview and the settings when they are stacked (phone): drag it, tap to fold
mountPhoneSplit({ main: document.querySelector('main'), handle: $('split-handle') });
// Projects window (src/projects-window.js): folders and saved projects as cards; open, rename, move, delete, save under a
// name, project files (.hmproj, src/project-file.js).
mountProjectsWindow({
  restore: restoreProject, serialize: serializeProject, setStatus, errText,
  getName: () => fileName, setName: (name) => { fileName = name; }, hasWork: () => !!(photoRgba || raw), downloadBlob,
  onNewFile: () => newFile.open(),
});

// Export window (the header's Export button; Fred, 2026-12-24): the export settings, the downloads and the bit preview.
const exportModal = $('export-modal');
$('btn-export').addEventListener('click', () => { if (!raw) return; syncExportOptions(); exportModal.hidden = false; $('btn-stl').focus(); });
const closeExport = () => { exportModal.hidden = true; };
$('btn-export-close').addEventListener('click', closeExport);
document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && !exportModal.hidden) closeExport(); });
let exportPressOnBackdrop = false;
exportModal.addEventListener('pointerdown', (ev) => { exportPressOnBackdrop = ev.target === exportModal; });
exportModal.addEventListener('click', (ev) => { if (ev.target === exportModal && exportPressOnBackdrop) closeExport(); });

// Clear canvas (the header; Fred, 2026-12-24): everything goes for a fresh start, in ONE undo step (no question): Undo,
// shown on the empty screen, brings the work back as it was (kept as a project record until new work starts).
$('btn-clear').addEventListener('click', async () => {
  if (!photoRgba && !raw) return;
  flushRender();
  let rec;
  try {
    rec = await serializeProject('__cleared__', fileName);
  } catch (err) {
    setStatus(`Could not clear the canvas: ${errText(err)}`);
    return;
  }
  abandonJob();
  clearTimeout(autosaveTimer);
  photoRgba = null; origPhotoRgba = null; photoW = 0; photoH = 0;
  photoUndoStack.length = 0; photoRedoStack.length = 0;
  photoChanged();
  raw = null; origRaw = null; mask = null; origMask = null; depthGuide = null; srcW = 0; srcH = 0; depthStale = false;
  undoStack.length = 0; redoStack.length = 0;
  extraLayers = [];
  fileName = 'relief';
  autosaveChain = autosaveChain.then(() => deleteProject('__autosave__')).catch(() => {}); // a reload starts empty too
  setStage('empty');
  clearedWork = rec;
  $('undo-redo').hidden = false;
  syncUndoButtons();
});

// New file (the Projects window; Fred, 2026-12-24): a blank canvas of a chosen size at a Base height, drawn on with the
// brushes. Its heights are absolute (depthKind 'drawn'), and Tune starts neutral (no cutoff, no curve, no smoothing).
const newFile = mountNewFile({ unit: () => unitEl.value, onStart: startNewFile });
function startNewFile({ wMm, hMm, base }) {
  abandonJob();
  setStatus('');
  let w = Math.round(wMm * pxPerMm()), h = Math.round(hMm * pxPerMm());
  const k = Math.min(1, NEW_FILE_MAX_SIDE / Math.max(w, h));
  w = Math.max(16, Math.round(w * k)); h = Math.max(16, Math.round(h * k));
  photoRgba = null; origPhotoRgba = null; photoW = 0; photoH = 0;
  photoUndoStack.length = 0; photoRedoStack.length = 0;
  photoChanged();
  crop = { x0: 0, y0: 0, x1: 1, y1: 1 };
  srcW = w; srcH = h;
  raw = new Float32Array(w * h).fill(Math.max(0, Math.min(1, base)));
  origRaw = new Float32Array(raw);
  mask = null; origMask = null; depthStale = false;
  undoStack.length = 0; redoStack.length = 0;
  extraLayers = [];
  widthEl.value = String(Number((wMm / per()).toFixed(unitEl.value === 'in' ? 3 : 1)));
  if (!(Number(baseEl.value) > 0)) baseEl.value = unitEl.value === 'in' ? '0.125' : '3'; // a back to stand on: at base 0 a 0% canvas would be all holes
  cutEl.value = '0'; contrastEl.value = '100'; midEl.value = '0'; realismEl.value = '0'; detailEl.value = '0';
  edgeEl.value = '0'; sinkEl.value = '0'; smoothEl.value = '0'; invertEl.checked = false;
  setRot({ x: 0, y: 0 });
  depthKind = 'drawn';
  depthGuide = null;
  tuneCommitted = tuneSnapshot();
  fileName = 'Untitled';
  srcFileLabel = 'New file';
  srcOriginLabel = `${Number((wMm / per()).toFixed(2))} × ${Number((hMm / per()).toFixed(2))} ${unitEl.value} · base ${Math.round(base * 100)}%`;
  setStage('preview');
}

getProject('__autosave__').then((rec) => {
  if (rec && stageMode === 'empty') return restoreProject(rec);
  return null;
}).catch((err) => setStatus(`Could not restore your last session: ${errText(err)}`));

// The ESP Panel touch board (src/esp-panel.js): loaded on its own, after the app, so the app never waits for it or fails
// with it. window.__esp is its handle (link, tab: the Board menu's settings, reliefChanged), for tests and the console.
// Its 3D page gets the 3D view's own mesh (the same options and grid), at the Heightmap step only.
// The ESP board's 3D page: the relief as a height map, 360 points on the long side (16 bits: ~210 KB, ~20 s over Bluetooth,
// a 128-point map shown first); the board makes its own zoom detail from it.
const BOARD_MAP_SIDE = 360;
const boardRelief = () => (raw && stageMode === 'preview' ? reliefHeightMap(heights(), srcW, srcH, reliefOptions(BOARD_MAP_SIDE)) : null);
import('./esp-panel.js').then(async (m) => { await iconsReady; window.__esp = m.mountEspPanel({ reliefMap: boardRelief }); }).catch((err) => console.warn('ESP board: not loaded', err));
