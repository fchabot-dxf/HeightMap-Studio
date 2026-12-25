// src/app.js — Main UI controller for HeightMap Studio: one canvas of layers (the photo, the AI height map, drawn layers),
// one toolbar, the AI jobs, 2D / 3D views, undo, autosave and the STL / STEP / PNG exports.
import { processDepthGrid, gridSideForWidth, heightmapToMesh, trisToBinaryStl, heightmapToStep, zeroIsEmpty, stepBlockReason, midtonesForOldContrast, curveFromOldTune, tuneCurveFn, STRAIGHT_CURVE, textureShadingDepth, photoDetailLayer, adjustPhotoTone, transformPhotoRgba, applyBrushDab, applyPhotoBrushDab, applyMagicErase, beginBrushStroke, brushStrokeTo, DEFAULT_PX_PER_MM } from './heightmap.js';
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
import { composite, newLayer, resampleHeights, photoToHeights, shiftGrid } from './layers.js';
import { mountLayersPanel } from './layers-panel.js';
import { mountNewFile } from './new-file.js';
import { mountCurveBox } from './curve-box.js';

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
// A canvas with the photo and no height map yet: its grid, the photo's crop at this long side.
const PHOTO_GRID_SIDE = 640;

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
const toolBar = $('tool-bar');
const modelEl = $('in-model');
const statusEl = $('status-line'), statusMsg = $('status-msg');
const dlAsk = $('dl-ask'), dlAskMsg = $('dl-ask-msg'), dlYes = $('btn-dl-yes'), dlNo = $('btn-dl-no');

const unitEl = $('in-unit'), widthEl = $('in-width'), depthEl = $('in-depth'), resEl = $('in-res');
const rotXEl = $('in-rot-x'), rotYEl = $('in-rot-y'), rotXNum = $('num-rot-x'), rotYNum = $('num-rot-y');
const detailEl = $('in-detail'), smoothEl = $('in-smooth');
const stlModeEl = $('in-stl-mode'), baseEl = $('in-base'), holesEl = $('in-holes');
const valRes = $('val-res'), valSmooth = $('val-smooth');
const pBrightEl = $('in-pbright'), pContEl = $('in-pcont'), valPBright = $('val-pbright'), valPCont = $('val-pcont');
const brushEl = $('in-brush'), hardEl = $('in-hard'), opEl = $('in-op');
const valBrush = $('val-brush'), valHard = $('val-hard'), valOp = $('val-op');
const undoBtn = $('btn-undo'), redoBtn = $('btn-redo'), brushGroup = $('brush-group'), brushTitleEl = $('brush-title'), restoreBtn = $('btn-restore');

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
let stageMode = 'empty'; // 'empty' | 'loading' (an AI job runs; the settings wait) | 'work'
let viewMode = '2d'; // '2d' | '3d' | 'split'
let raw = null, origRaw = null, mask = null, origMask = null, srcW = 0, srcH = 0;
let depthStale = false; // the photo was rotated or flipped after its depth map was made
// Layers (src/layers.js, the Layers panel in src/layers-panel.js; Fred, 2026-12-24): no Photo / Heightmap steps, one
// canvas of layers, bottom first. The relief is every visible layer joined (heights()), what you see is what you export.
// { id, kind, name, visible, opacity, blend, dx, dy, effects, heights }; kind:
//   'photo'    the photo (photoRgba, its own size): its grey at the canvas grid (photoHeights), in colour when it shows alone
//   'analysis' the height map (raw, its cut-outs in mask): AI, Texture, Photometric, or a New file's flat Base
//   'paint'    a drawn layer: its own heights (0 = see-through), at the canvas grid
// The photo row exists while there is a photo, the analysis row while there is a height map (syncLayerList). The canvas
// grid is srcW x srcH: the height map's size, else the photo's crop at PHOTO_GRID_SIDE; drawn layers follow it.
let layers = [];
let chosenId = null; // the layer the tools work on
let solo = null; // "Show only this": a layer id shown (and exported) alone, until Show all
// Clear canvas's one undo step: the work as a project record (serializeProject), until new work starts
let clearedWork = null;
const layerCache = new Map(); // composite's per-layer effect results
let hmCrop = null; // the Crop tool's box (0..1 of the canvas) while it is chosen, else null
let brushDir = 'raise', brushProfile = DEFAULT_PROFILE; // the Height tool: Raise | Lower; the dab's profile (brush-profiles.js)
let eraseKind = 'brush'; // the photo's Erase: a brush, or Magic (by colour, one tap)
let brushMode = 'off', stroke = null, drag = null, move = null; // brushMode: the toolbar's tool; stroke: the brush stroke in progress
// ONE undo history for everything (Fred: one step per stroke or layer action): each entry holds the parts it changed.
const undoStack = [], redoStack = [];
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

function setTone(t) {
  tone = { b: Number(t.b) || 0, c: Number(t.c) || 100 };
  pBrightEl.value = String(tone.b);
  pContEl.value = String(tone.c);
}

/** New photo pixels: becomes the original too (what Restore goes back to), and resets the tone sliders. */
function setPhotoPixels(rgba, w, h) {
  photoW = w; photoH = h;
  photoRgba = rgba;
  origPhotoRgba = new Uint8ClampedArray(rgba);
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
    curve: curvePts, // Tune's Curves (in place of the old Background cutoff, Contrast, Midtones, Sink and Invert)
    realism: depthKind === 'ai' ? tuneKept.realism / 100 : 0, // nearness only; no slider now: a project's own value is kept
    edgeKeep: tuneKept.edge / 100, // part of Smoothing now (no slider): a project's own value, 50% for new work
    guide: withAnalysis(depthGuide), // the height map's own grids go where Select moved it
    detail: depthGuide ? Number(detailEl.value) / 100 : 0, // needs the photo lined up with the depth
    detailLayer: depthGuide && Number(detailEl.value) > 0 ? withAnalysis(photoDetail()) : null,
    smooth: Number(smoothEl.value),
    rotX: rot.x,
    rotY: rot.y,
    mask: withAnalysis(mask, 1),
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
  rot: { ...rot }, curve: curvePts.map((p) => [...p]), realism: tuneKept.realism, edge: tuneKept.edge, detail: detailEl.value, smooth: smoothEl.value, holes: holesChoice,
});
function applyTune(t) {
  setRot(t.rot);
  setCurve(t.curve);
  tuneKept = { realism: t.realism, edge: t.edge };
  detailEl.value = t.detail; smoothEl.value = t.smooth;
  holesChoice = t.holes; holesEl.checked = t.holes;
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
  if (tuneCommitted && hasWork() && JSON.stringify(now) !== JSON.stringify(tuneCommitted)) {
    pushCapped(undoStack, { parts: ['depth'], depth: { ...depthSnapshot(), tune: tuneCommitted } });
    redoStack.length = 0;
    syncUndoButtons();
  }
  tuneCommitted = now;
  scheduleAutosave();
}
for (const el of [rotXEl, rotYEl, smoothEl, detailEl, holesEl]) el.addEventListener('change', commitTune);
detailEl.addEventListener('input', () => requestRender());
/** The Tune labels, and the controls that only apply to some depth sources. */
function syncTune() {
  $('val-detail').textContent = `${detailEl.value}%`;
  $('detail-fld').hidden = !depthGuide;
}

// ---- Tune's Curves (Fred, 2026-12-24: "a level setting with nodes"): in = the height map's height, out = the relief's ----
// The nodes are a setting like the others (undo, project), applied again from the untouched heights at every build. Behind
// them, how much of the picture sits at each height (the heights before the curve), so the background's spike shows.
/** A new photo's curve: the old default Background cutoff of 15%. */
const DEFAULT_CURVE = [[0.15, 0], [1, 1]];
let curvePts = DEFAULT_CURVE.map((p) => [...p]), curveActive = -1;
/** Tune settings with no control now, kept from a project as they were: Depth realism and Edge keep (percent). */
let tuneKept = { realism: 0, edge: 50 };
const levelsBox = mountCurveBox($('curve-box'), {
  W: 300, H: 160, pad: 9, padX: 9, freeEnds: true, evaluate: tuneCurveFn, get: () => curvePts,
  set(pts, final, i) {
    curvePts = pts; curveActive = final ? -1 : i;
    syncCurves();
    if (final) { renderAll(); commitTune(); } else requestRender();
  },
});
function setCurve(pts) {
  curvePts = Array.isArray(pts) && pts.length >= 2 ? pts.map((p) => [Number(p[0]), Number(p[1])]).sort((a, b) => a[0] - b[0]) : DEFAULT_CURVE.map((p) => [...p]);
  curveActive = -1;
}
/** 60 bins of the heights going into the curve (0..1, the cut-outs left out), on a small grid. */
function curveHistogram() {
  if (!hasWork() || nothingShown()) return null;
  const { data, mask: m } = processDepthGrid(heights(), srcW, srcH, { ...reliefOptions(160), curve: STRAIGHT_CURVE, smooth: 0, rotX: 0, rotY: 0 });
  const bins = new Array(60).fill(0);
  for (let i = 0; i < data.length; i++) if (!m || m[i]) bins[Math.min(59, Math.max(0, Math.floor(data[i] * 60)))]++;
  return bins;
}
/** The curve box and its label (the node being moved: in -> out). */
function syncCurves() {
  $('curve-box').dataset.curve = JSON.stringify(curvePts); // read by the tests (and a board, some day)
  if ($('pane-tune').hidden) return;
  const p = curvePts[curveActive];
  $('val-curve').textContent = p ? `in ${Math.round(p[0] * 100)}% → out ${Math.round(p[1] * 100)}%` : '';
  levelsBox.draw(curveActive >= 0 ? undefined : curveHistogram());
}
$('btn-curve-straight').addEventListener('click', () => { setCurve(STRAIGHT_CURVE); syncCurves(); renderAll(); commitTune(); });
// Set from outside the box (the tests; a board, some day): detail { points, final }, as a drag would.
$('curve-box').addEventListener('hm-set-curve', (ev) => {
  setCurve(ev.detail?.points);
  syncCurves();
  if (ev.detail?.final === false) requestRender(); else { renderAll(); commitTune(); }
});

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
  fileName = String(f.name || (fromCamera ? 'camera-photo' : 'relief')).replace(/\.[^.]+$/, '');
  setPhotoFromBitmap(bmp);
  // a new photo starts a new canvas: the photo alone, nothing to undo
  crop = { x0: 0, y0: 0, x1: 1, y1: 1 };
  raw = null; origRaw = null; mask = null; origMask = null; depthGuide = null;
  depthStale = false; depthKind = 'ai';
  layers = []; solo = null; srcW = 0; srcH = 0;
  undoStack.length = 0; redoStack.length = 0;
  syncLayerList();
  fitGridToPhoto();
  viewMode = '2d';
  setStage('work');
};

fileIn.addEventListener('change', () => loadImageFile(fileIn, false));
cameraIn.addEventListener('change', () => loadImageFile(cameraIn, true));

function syncViewVisibility() {
  const working = stageMode === 'work' || stageMode === 'loading';
  const show3d = working && (viewMode === '3d' || viewMode === 'split');
  const show2d = working && (viewMode === '2d' || viewMode === 'split');
  stageEl.classList.toggle('split', working && viewMode === 'split');
  canvas2d.hidden = !show2d;
  view3dEl.hidden = !show3d;
  for (const b of viewSwitch.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.mode === viewMode));
}
/** The view a new relief opens in: 2D and 3D side by side on a PC, 2D on a phone. */
const reliefView = () => (!isMobile && window.innerWidth > 780 ? 'split' : '2d');

// ---- layers: the rows the photo and the height map make, the canvas grid, the photo's heights ----
const ANALYSIS_NAMES = { ai: 'Analysis', texture: 'Texture', photometric: 'Photometric', drawn: 'Base' };
const analysisName = () => ANALYSIS_NAMES[depthKind] || 'Analysis';
const chosenLayer = () => layers.find((l) => l.id === chosenId) || null;
const chosenKind = () => chosenLayer()?.kind || null;
/** There is something on the canvas (a photo, a height map or a drawn layer) and a grid to draw it on. */
const hasWork = () => layers.length > 0 && srcW > 0 && srcH > 0;
const visibleLayers = () => layers.filter((l) => (solo ? l.id === solo : l.visible));
/** Every eye off: nothing to show or export (Tune's Rotate and Detail would otherwise make a relief out of the empty
 *  canvas: a tilted floor, the photo's texture). Fred, 2026-12-24: "Is there something when there's nothing". */
const nothingShown = () => hasWork() && !visibleLayers().length;
/** The photo row while there is a photo (at the bottom), the analysis row while there is a height map (right above the
 *  photo); a chosen or solo layer that left is let go. */
function syncLayerList() {
  if (!photoRgba) layers = layers.filter((l) => l.kind !== 'photo');
  else if (!layers.some((l) => l.kind === 'photo')) layers.unshift(newLayer(0, 0, { id: 'photo', kind: 'photo', name: 'Photo' }));
  if (!raw) layers = layers.filter((l) => l.kind !== 'analysis');
  else if (!layers.some((l) => l.kind === 'analysis')) layers.splice(layers.findIndex((l) => l.kind === 'photo') + 1, 0, newLayer(0, 0, { id: 'analysis', kind: 'analysis', name: analysisName() }));
  if (!layers.some((l) => l.id === chosenId)) chosenId = layers.at(-1)?.id ?? null;
  if (solo && !layers.some((l) => l.id === solo)) solo = null;
}
/** A new height map arrived (raw, srcW / srcH set): its row, named for its source, chosen; the photo's eye goes off so
 *  its grey stays out of the relief (Fred, 2026-12-24), drawn layers stay as they were. */
function analysisArrived() {
  const a = layers.find((l) => l.kind === 'analysis');
  if (a && Object.values(ANALYSIS_NAMES).includes(a.name)) a.name = analysisName();
  if (a) { a.dx = 0; a.dy = 0; } // a new map lines up with the photo again
  syncLayerList();
  const photo = layers.find((l) => l.kind === 'photo');
  if (photo) photo.visible = false;
  chosenId = layers.find((l) => l.kind === 'analysis').id;
  solo = null;
}
/** The canvas grid changes size: drawn layers are stretched to it (resampleHeights). */
function resizeCanvas(w, h) {
  if (srcW && srcH && (w !== srcW || h !== srcH)) {
    for (const l of layers) if (l.kind === 'paint') l.heights = resampleHeights(l.heights, srcW, srcH, w, h);
    for (const l of layers) { l.dx = Math.round(((l.dx || 0) * w) / srcW); l.dy = Math.round(((l.dy || 0) * h) / srcH); } // a move stays the same share
  }
  srcW = w; srcH = h;
}
/** No height map: the grid is the photo's crop at PHOTO_GRID_SIDE. */
function fitGridToPhoto() {
  if (raw || !photoRgba) return;
  const { sw, sh } = cropPx(), k = Math.min(1, PHOTO_GRID_SIDE / Math.max(sw, sh));
  resizeCanvas(Math.max(8, Math.round(sw * k)), Math.max(8, Math.round(sh * k)));
}
/** The photo's grey (photoToHeights) over its crop at the canvas grid; worked out again only when one of those changed. */
let photoHeightsMemo = { key: '', h: null };
function photoHeights() {
  const key = `${photoGen}|${crop.x0},${crop.y0},${crop.x1},${crop.y1}|${srcW}x${srcH}`;
  if (photoHeightsMemo.key === key) return photoHeightsMemo.h;
  const { sx, sy, sw, sh } = cropPx();
  const c = document.createElement('canvas'); c.width = srcW; c.height = srcH;
  const ctx = c.getContext('2d');
  ctx.drawImage(photoCanvasNow(), sx, sy, sw, sh, 0, 0, srcW, srcH);
  photoHeightsMemo = { key, h: photoToHeights(ctx.getImageData(0, 0, srcW, srcH).data, srcW, srcH) };
  return photoHeightsMemo.h;
}
/** A layer's heights at the canvas grid. */
const layerHeights = (l) => (l.kind === 'photo' ? photoHeights() : l.kind === 'analysis' ? raw : l.heights);
/** How far Select moved a layer, whole canvas pixels. */
const moveOf = (l) => [Math.round(l?.dx || 0), Math.round(l?.dy || 0)];
/** One of the height map's own grids (cut-outs, photo guide, detail) where the height map shows: moved with it. */
function withAnalysis(g, fill = 0) {
  const [dx, dy] = moveOf(layers.find((l) => l.kind === 'analysis'));
  return shiftGrid(g, srcW, srcH, dx, dy, fill);
}

// ---- the toolbar (Fred, 2026-12-24): one row of equal buttons for every layer, no side tabs ----
// Select, Crop, Height, Blur, Erase, Restore, Size, Tune. The brushes work on the chosen layer: on the photo Height
// lightens (Raise) or darkens (Lower) it and Erase can be Magic (by colour, one tap); on the height map Erase cuts out and
// Restore puts back; on a drawn layer Erase empties (back to see-through) and Restore has nothing to go back to. Size and
// Tune show their settings; with them (and Select) a touch on the picture changes nothing. Crop: a box on the 2D view,
// Apply crop trims every layer.
const TOOL_WORDS = { off: 'Select', crop: 'Crop', paint: 'Height', blur: 'Blur', erase: 'Erase', restore: 'Restore', size: 'Size', tune: 'Tune' };
const BRUSHES = new Set(['paint', 'blur', 'erase', 'restore']);
const brushDirEl = $('brush-dir'), eraseKindEl = $('erase-kind'), brushProfileEl = $('brush-profile'), brushProfileWrap = $('brush-profile-wrap'), hmCropRow = $('hm-crop-row'), hmCropBtn = $('btn-hm-crop');
const isMagic = () => brushMode === 'erase' && eraseKind === 'magic' && chosenKind() === 'photo';
/** The mode a dab paints with on the chosen layer. */
function dabMode() {
  if (brushMode === 'paint') return brushDir === 'lower' ? 'burn' : 'paint';
  if (brushMode === 'erase' && chosenKind() === 'paint') return 'clear';
  return brushMode;
}
/** What the settings show for the chosen tool: Size's or Tune's settings, or the brush card (Height's switch, the photo's
 *  Erase kind, the profile where the tool uses one, the crop row). */
function syncToolCard() {
  const k = chosenKind(), brush = BRUSHES.has(brushMode);
  $('pane-size').hidden = brushMode !== 'size';
  $('pane-tune').hidden = brushMode !== 'tune';
  brushGroup.hidden = !(brush || brushMode === 'crop');
  toolBar.querySelector('[data-tool="restore"]').disabled = k === 'paint';
  brushTitleEl.textContent = `${TOOL_WORDS[brushMode]}${chosenLayer() && brush ? ` · ${chosenLayer().name}` : ''}`;
  brushDirEl.hidden = brushMode !== 'paint';
  eraseKindEl.hidden = !(brushMode === 'erase' && k === 'photo');
  hmCropRow.hidden = brushMode !== 'crop';
  $('brush-size-row').hidden = brushMode === 'crop' || isMagic(); // Magic: one tap, by colour (its Tolerance is the Opacity slider)
  $('brush-sliders').hidden = brushMode === 'crop';
  syncHmCropButton();
  for (const b of brushDirEl.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.mode === brushDir));
  for (const b of eraseKindEl.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.mode === eraseKind));
  // the height map's Erase / Restore cut out / put back whole pixels, Magic picks by colour: no profile
  brushProfileWrap.hidden = !brush || isMagic() || (k === 'analysis' && (brushMode === 'erase' || brushMode === 'restore'));
  $('hard-row').hidden = isMagic();
  if (brushProfileWrap.hidden) setProfileOpen(false);
  for (const b of brushProfileEl.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.mode === brushProfile));
  $('brush-curve').hidden = brushProfileWrap.hidden || brushProfile !== 'custom';
  restoreBtn.textContent = k === 'photo' ? 'Reset photo edits' : k === 'paint' ? 'Clear this layer' : 'Reset depth edits';
  canvas2d.style.cursor = brush || brushMode === 'crop' ? 'crosshair' : brushMode === 'off' && k && k !== 'photo' ? 'move' : '';
  drawProfiles();
}
function selectTool(mode) {
  brushMode = mode;
  // the crop box: the whole canvas when the tool is picked, gone when it is left; drawn on the 2D view
  hmCrop = brushMode === 'crop' && hasWork() ? { x0: 0, y0: 0, x1: 1, y1: 1 } : null;
  if (hmCrop && viewMode === '3d') viewSwitch.querySelector('[data-mode="2d"]')?.click();
  for (const b of toolBar.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.tool === brushMode));
  syncToolCard();
  if (hasWork()) { render2dPreview(); syncCurves(); } // the photo alone: its colour, or the relief's grey with Tune open
}
/** The tools now work on layer `id`. */
function chooseLayer(id) {
  if (!layers.some((l) => l.id === id)) return;
  chosenId = id;
  if (brushMode === 'restore' && chosenKind() === 'paint') selectTool('off'); // nothing to go back to
  syncLayers();
  syncToolCard();
  renderAll();
}

/** The stale note says so when the height map belongs to the photo before a rotate / flip. */
function syncDepthStale() {
  $('stale-note').hidden = !(raw && depthStale);
}

/**
 * The brush's diameter in the app's unit (Fred, 2026-12-24: brushes in units too): the radius is Size / 320 of the canvas
 * width (paintStrokeTo), and the canvas is Width wide.
 */
function brushSizeText() {
  const mm = ((2 * (Number(brushEl.value) || 12)) / 320) * widthMm();
  if (unitEl.value === 'in') return `${(mm / 25.4).toFixed(2)} in`;
  return `${mm < 10 ? mm.toFixed(1) : Math.round(mm)} mm`;
}

/** The Layers panel and the photo's own settings (shown under it while the photo is the chosen layer). */
function syncLayers() {
  const working = stageMode === 'work' || stageMode === 'loading';
  $('photo-opts').hidden = !(working && chosenKind() === 'photo');
  if (working) layersPanel.render();
}

function setStage(next) {
  syncLayerList();
  if (next === 'work' && !hasWork()) next = 'empty';
  stageMode = next;
  const working = next === 'work' || next === 'loading';
  emptyEl.hidden = next !== 'empty';
  progBox.hidden = next !== 'loading';
  toolBar.hidden = !working;
  $('layers-card').hidden = !working;
  // while an AI job runs the settings wait: its result is made for this photo and crop
  toolBar.inert = next === 'loading';
  document.querySelector('aside').inert = next === 'loading';
  if (next !== 'empty') clearedWork = null; // new work: a cleared canvas can't come back over it
  $('undo-redo').hidden = next === 'empty' && !clearedWork;
  $('btn-clear').hidden = next === 'empty';
  $('btn-export').hidden = next !== 'work';
  if (next !== 'work') $('export-modal').hidden = true;
  viewSwitch.hidden = !working;
  $('btn-analyze').hidden = !(next === 'work' && photoRgba); // an analysis running: its Cancel is in the progress box
  $('btn-upload').classList.toggle('primary', next === 'empty');
  if (next === 'empty') { layers = []; chosenId = null; solo = null; }
  if (hmCrop && !working) hmCrop = null;
  syncLayers();
  syncToolCard();
  syncDepthStale();
  syncHiDetail(); // its note counts the passes for the photo's crop (Apply crop, Undo / Redo, a project opened)
  syncViewVisibility();
  renderAll();
  if (next === 'work') scheduleAutosave();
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

/** The relief's heights before Tune: every visible layer joined (composite). The height map alone, plain, is raw itself. */
function heights() {
  if (!hasWork()) return null;
  const vis = visibleLayers();
  if (vis.length === 1 && vis[0].kind === 'analysis' && (vis[0].opacity ?? 1) >= 1 && !vis[0].effects?.length && !vis[0].dx && !vis[0].dy) return raw;
  return composite(layers.map((l) => ({ ...l, heights: vis.includes(l) ? layerHeights(l) : null })), srcW, srcH, { cache: layerCache, solo });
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
document.querySelector('aside').addEventListener('pointerdown', (ev) => {
  if (ev.target.matches('#pane-size input[type="range"], #pane-tune input[type="range"]')) sliderDrag = true;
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
  if (!bitShowEl.checked || !hasWork() || sliderDrag) return null;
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

/** The photo shows in colour when it is the only layer showing (its relief is its grey then; the 3D view shows that). */
// The photo in colour when it is the one visible layer, except with Tune open: Tune shapes the relief, so the 2D view shows
// the relief's grey then (Fred, 2026-12-24: "Tune doesnt affect photo").
const photoView = () => { const v = visibleLayers(); return v.length === 1 && v[0].kind === 'photo' && !!photoRgba && brushMode !== 'tune'; };
function render2dPreview() {
  if (!hasWork() || stageMode === 'empty' || (viewMode !== '2d' && viewMode !== 'split')) return;
  if (nothingShown()) { // the empty canvas: see-through (the checkerboard), its shape kept
    const k = Math.min(1, 640 / Math.max(srcW, srcH)), W = Math.max(8, Math.round(srcW * k)), H = Math.max(8, Math.round(srcH * k));
    canvas2d.width = W; canvas2d.height = H;
    const ctx = canvas2d.getContext('2d');
    ctx.clearRect(0, 0, W, H);
    ctx.strokeStyle = 'rgba(255,255,255,0.25)'; ctx.setLineDash([6, 6]); ctx.strokeRect(0.5, 0.5, W - 1, H - 1);
    if (hmCrop) drawCropBox(ctx, W, H, hmCrop);
    return;
  }
  if (photoView()) {
    const { sx, sy, sw, sh } = cropPx(), k = Math.min(1, 700 / Math.max(sw, sh));
    const W = Math.max(40, Math.round(sw * k)), H = Math.max(40, Math.round(sh * k));
    canvas2d.width = W; canvas2d.height = H;
    const ctx = canvas2d.getContext('2d');
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(photoCanvasNow(), sx, sy, sw, sh, 0, 0, W, H);
    if (visibleLayers()[0].effects?.some((fx) => fx.kind === 'invert')) { // the photo's Invert effect: its negative (what its grey becomes)
      ctx.globalCompositeOperation = 'difference'; ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
      ctx.globalCompositeOperation = 'destination-in'; ctx.drawImage(photoCanvasNow(), sx, sy, sw, sh, 0, 0, W, H); // erased parts stay see-through
      ctx.globalCompositeOperation = 'source-over';
    }
    if (hmCrop) drawCropBox(ctx, W, H, hmCrop);
    return;
  }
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
const view3d = createView3d({ el: view3dEl, isShown: () => (viewMode === '3d' || viewMode === 'split') && stageMode === 'work', tint: BIT_TINT });

async function render3dPreview() {
  if (!hasWork() || stageMode !== 'work' || (viewMode !== '3d' && viewMode !== 'split')) return;
  await view3d.ready();
  if (nothingShown()) { // every eye off: no relief
    const w = widthMm();
    view3d.show({ tris: new Float32Array(0), widthMm: w, heightMm: (w * srcH) / srcW, totalDepthMm: depthMm(), W: 0, H: 0, data: null, baseMm: 0, depthMm: 0 }, null);
    return;
  }
  view3d.show(heightmapToMesh(heights(), srcW, srcH, reliefOptions(BIT_PREVIEW_SIDE)), bitMiss());
}

function syncUndoButtons() {
  if (stageMode === 'empty') { undoBtn.disabled = !clearedWork; redoBtn.disabled = true; return; } // after Clear canvas
  undoBtn.disabled = undoStack.length === 0;
  redoBtn.disabled = redoStack.length === 0;
}

/** Holes toggle and STEP button follow reliefOptions: at base 0 Holes shows on and greyed, STEP says why it can't. */
function syncExportOptions() {
  const opts = reliefOptions();
  const implied = zeroIsEmpty(opts);
  holesEl.checked = opts.holes;
  holesEl.disabled = implied;
  $('holes-hint').hidden = !implied;
  const why = stepBlockReason(opts), empty = nothingShown();
  $('export-empty-note').hidden = !empty;
  $('btn-stl').disabled = empty; $('btn-png').disabled = empty;
  $('btn-step').disabled = !!why || empty;
  $('step-note').textContent = why;
  $('step-note').hidden = !why || empty; // nothing to export says it all
}

function renderAll() {
  bitMissMemo = null; // the relief or the bit may have changed since the last redraw
  syncBitUnit();
  if (hasWork()) {
    const side = exportGridSide();
    const scale = Math.min(1, side / Math.max(srcW, srcH));
    valRes.textContent = `${pxPerMm().toFixed(1)} px/mm · ${Math.round(srcW * scale)}×${Math.round(srcH * scale)}`;
  } else {
    valRes.textContent = `${pxPerMm().toFixed(1)} px/mm`;
  }
  $('val-depth').textContent = `${Number(depthEl.value).toFixed(unitEl.value === 'in' ? 2 : 1)} ${unitEl.value}`;
  syncTune();
  syncCurves();
  valSmooth.textContent = `${smoothEl.value}`;
  valPBright.textContent = `${pBrightEl.value}`;
  valPCont.textContent = `${pContEl.value}%`;
  valBrush.textContent = brushSizeText();
  valHard.textContent = `${hardEl.value}%`;
  $('lbl-op').textContent = isMagic() ? 'Tolerance' : 'Opacity';
  valOp.textContent = isMagic() ? `${Math.round(Number(opEl.value) * 0.9)}` : `${opEl.value}%`;
  baseEl.disabled = stlModeEl.value !== 'solid';
  syncExportOptions();
  syncUndoButtons();
  $('rot-note').hidden = !(hasWork() && (rot.x || rot.y) && processDepthGrid(heights(), srcW, srcH, reliefOptions(360)).overhang);
  if (stageMode === 'work' || stageMode === 'loading') {
    if (viewMode === '2d' || viewMode === 'split') render2dPreview();
    if (stageMode === 'work' && (viewMode === '3d' || viewMode === 'split')) {
      render3dPreview().catch((err) => setStatus(`3D preview failed: ${errText(err)}`));
    }
  }
  window.__esp?.reliefChanged(); // the ESP board's 3D page: sent once the relief is still, only while the board shows it
}

for (const el of [widthEl, depthEl, baseEl, stlModeEl, holesEl, resEl, smoothEl, brushEl, hardEl, opEl]) {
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
  if (stageMode === 'work' && viewMode === 'split' && window.innerWidth <= 780) {
    viewMode = '2d';
    syncViewVisibility();
    renderAll();
  }
});

// Brightness / Contrast: one drag = one undo step. Each drag applies the change from the slider values at its start
// to the photo as it was at its start, so values never compound across drags.
let toneDrag = null; // { snap, b0, c0 }
const beginTone = () => {
  if (!photoRgba || toneDrag) return;
  pushUndo(['photo']);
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

/** Rotate / Flip the photo. With a height map it stays as it was (marked old until the next Analyze); without one the
 *  canvas follows the photo's crop (drawn layers stretched to it). One undo step. */
const doPhotoTransform = (op) => {
  if (!photoRgba) return;
  flushRender();
  pushUndo(ALL_PARTS);
  const res = transformPhotoRgba(photoRgba, photoW, photoH, op);
  photoRgba = res.rgba;
  origPhotoRgba = transformPhotoRgba(origPhotoRgba, photoW, photoH, op).rgba;
  photoW = res.W; photoH = res.H;
  crop = transformCrop(crop, op);
  photoChanged();
  if (raw) depthStale = true;
  fitGridToPhoto();
  setStage('work');
};
$('btn-rotate').addEventListener('click', () => doPhotoTransform('rotate90'));
$('btn-flip').addEventListener('click', () => doPhotoTransform('fliph'));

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
/** The job ended without a result: back to the canvas with a plain message. */
function endJob(text) {
  clearJob();
  jobEnded();
  if (text) setStatus(text);
  awayTitle('Stopped');
  setStage('work');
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
  setStage('work');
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
    pushUndo(ALL_PARTS); // Undo brings the photo back as it was before Remove BG / Upscale
    setPhotoPixels(m.rgba, m.w, m.h);
    crop = { x0: 0, y0: 0, x1: 1, y1: 1 };
    fitGridToPhoto();
    setStage('work');
  } else if (m.type === 'done') {
    clearJob();
    jobEnded();
    awayTitle('✓ Height map ready');
    pushUndo(['depth', 'layers']); // Undo takes the new height map away (and shows the photo again)
    resizeCanvas(m.W, m.H);
    raw = m.data; origRaw = new Float32Array(m.data);
    mask = m.mask || null; origMask = mask ? new Uint8Array(mask) : null;
    depthStale = false;
    if (m.hasAlpha) setCurve(STRAIGHT_CURVE); // a cut-out photo: no background to flatten
    if (m.filled) setStatus(`${m.filled} depth pixels came back empty (NaN) from the model; they were filled from their neighbours.`);
    depthArrived('ai');
    analysisArrived();
    viewMode = reliefView();
    setStage('work');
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
    pushUndo(['depth', 'layers']);
    resizeCanvas(res.W, res.H);
    raw = res.data; origRaw = new Float32Array(res.data);
    mask = res.mask || null; origMask = mask ? new Uint8Array(mask) : null;
    depthStale = false;
    if (res.hasAlpha) setCurve(STRAIGHT_CURVE);
    badgeEl.textContent = 'Texture Relief · Instant';
    depthArrived('texture');
    analysisArrived();
    viewMode = reliefView();
    setStage('work');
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

// Undo: ONE history. An entry holds the parts an action changed, each as it was before it:
//   photo  { rgba, W, H, orig, crop, tone } or null (no photo); `orig` is never written in place, so entries share it
//   depth  { raw, mask, tune, W, H, origRaw, origMask, guide, crop, stale, kind }: the height map (raw null: none), the
//          Tune settings, the canvas grid; the originals and the guide are never written in place, so entries share them
//   layers { list, chosenId, solo }: every row's settings; a drawn layer's heights array is shared, and a stroke never
//          paints into an array an entry holds (beginStrokeUndo gives the layer a fresh copy first)
// Each stack keeps at most UNDO_MAX_STEPS entries and UNDO_MAX_BYTES (always at least one).
const ALL_PARTS = ['photo', 'depth', 'layers'];
function stackBytes(stack) {
  const seen = new Set();
  let n = 0;
  const count = (a) => { if (a && a.buffer && !seen.has(a.buffer)) { seen.add(a.buffer); n += a.byteLength; } };
  for (const e of stack) {
    if (e.photo) { count(e.photo.rgba); count(e.photo.orig); }
    if (e.depth) for (const a of [e.depth.raw, e.depth.mask, e.depth.origRaw, e.depth.origMask, e.depth.guide]) count(a);
    if (e.layers) for (const l of e.layers.list) count(l.heights);
  }
  return n;
}
function pushCapped(stack, entry) {
  stack.push(entry);
  while (stack.length > 1 && (stack.length > UNDO_MAX_STEPS || stackBytes(stack) > UNDO_MAX_BYTES)) stack.shift();
}
const photoSnapshot = () => (photoRgba ? { rgba: new Uint8ClampedArray(photoRgba), W: photoW, H: photoH, orig: origPhotoRgba, crop: { ...crop }, tone: { ...tone } } : null);
function applyPhotoSnapshot(s) {
  if (!s) { photoRgba = null; origPhotoRgba = null; photoW = 0; photoH = 0; photoChanged(); return; }
  photoRgba = s.rgba; photoW = s.W; photoH = s.H;
  origPhotoRgba = s.orig;
  crop = { ...s.crop };
  setTone(s.tone);
  photoChanged();
}
const depthSnapshot = () => ({ raw: raw ? new Float32Array(raw) : null, mask: mask ? new Uint8Array(mask) : null, tune: tuneSnapshot(),
  W: srcW, H: srcH, origRaw, origMask, guide: depthGuide, crop: { ...crop }, stale: depthStale, kind: depthKind });
function applyDepthSnapshot(s) {
  raw = s.raw; mask = s.mask; applyTune(s.tune);
  srcW = s.W; srcH = s.H; origRaw = s.origRaw; origMask = s.origMask; depthGuide = s.guide; crop = { ...s.crop };
  depthStale = !!s.stale; depthKind = s.kind || 'ai';
  if (hmCrop) hmCrop = { x0: 0, y0: 0, x1: 1, y1: 1 };
  syncHmCropButton();
}
const cloneLayer = (l) => ({ ...l, effects: (l.effects || []).map((fx) => ({ ...fx })) });
const layersSnapshot = () => ({ list: layers.map(cloneLayer), chosenId, solo });
function applyLayersSnapshot(s) { layers = s.list.map(cloneLayer); chosenId = s.chosenId; solo = s.solo; }
function takeState(parts) {
  const s = { parts };
  if (parts.includes('photo')) s.photo = photoSnapshot();
  if (parts.includes('depth')) s.depth = depthSnapshot();
  if (parts.includes('layers')) s.layers = layersSnapshot();
  return s;
}
function applyState(s) {
  if ('photo' in s) applyPhotoSnapshot(s.photo);
  if (s.depth) applyDepthSnapshot(s.depth);
  if (s.layers) applyLayersSnapshot(s.layers);
}
/** Before an action: the parts it changes, as they are now, become one undo step (and the redo history goes). */
function pushUndo(parts) {
  if (!hasWork()) return;
  pushCapped(undoStack, takeState(parts));
  redoStack.length = 0;
  syncUndoButtons();
}
/** A stroke on the chosen layer is about to start: one undo step for it (a drawn layer paints into a fresh copy). */
function beginStrokeUndo() {
  const L = chosenLayer();
  pushUndo(L.kind === 'photo' ? ['photo'] : L.kind === 'analysis' ? ['depth'] : ['layers']);
  if (L.kind === 'paint') L.heights = Float32Array.from(L.heights);
}

/** One step of the brush stroke on the chosen layer: the photo at its own pixels (inside its crop), the others at the
 *  canvas grid. The radius is Size / 320 of the canvas width. */
const paintStrokeTo = (ev) => {
  const L = chosenLayer();
  if (!BRUSHES.has(brushMode) || isMagic() || !L || stageMode !== 'work') return;
  const p = normPt(ev);
  const opts = { mode: dabMode(), hardness: Number(hardEl.value) / 100, opacity: Number(opEl.value) / 100, stroke, profile: profileNow() };
  if (L.kind === 'photo') {
    if (!photoRgba) return;
    const { sx, sy, sw, sh } = cropPx();
    opts.radius = Math.max(2, (Number(brushEl.value) || 12) * (sw / 320));
    brushStrokeTo(stroke, sx + p.x * sw, sy + p.y * sh, opts.radius, (x, y) => applyPhotoBrushDab(photoRgba, origPhotoRgba, photoW, photoH, x, y, opts));
    photoChanged();
  } else {
    opts.radius = Math.max(2, (Number(brushEl.value) || 12) * (srcW / 320));
    if (L.kind === 'analysis' && (brushMode === 'erase' || brushMode === 'restore') && !mask) {
      mask = new Uint8Array(srcW * srcH).fill(1);
      if (!origMask) origMask = new Uint8Array(mask);
    }
    const arr = layerHeights(L), m = L.kind === 'analysis' ? mask : null, [mx, my] = moveOf(L); // a moved layer: its own pixel under the pointer
    brushStrokeTo(stroke, p.x * srcW - mx, p.y * srcH - my, opts.radius, (x, y) => applyBrushDab(arr, m, srcW, srcH, x, y, opts));
    L.rev = (L.rev || 0) + 1; // its effects are worked out again (composite's cache)
  }
  requestRender();
};

for (const btn of toolBar.querySelectorAll('button')) {
  btn.addEventListener('click', () => { selectTool(btn.dataset.tool); renderAll(); });
}
for (const btn of brushDirEl.querySelectorAll('button')) {
  btn.addEventListener('click', () => { brushDir = btn.dataset.mode; syncToolCard(); });
}
for (const btn of eraseKindEl.querySelectorAll('button')) {
  btn.addEventListener('click', () => { eraseKind = btn.dataset.mode; syncToolCard(); renderAll(); });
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
  btn.addEventListener('click', () => { brushProfile = btn.dataset.mode; setProfileOpen(false); syncToolCard(); profileChip.focus(); });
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
const brushCurve = mountCurveBox(curveBox, { W: 300, H: 120, pad: 8, fill: true, evaluate: curveFromPoints, get: () => customPts, set: (pts, final) => setCustom(pts, final) });
function drawCurve() { brushCurve.draw(); }
function setCustom(pts, save) {
  customPts = pts;
  customFn = curveFromPoints(customPts);
  drawCurve();
  drawProfiles();
  if (save) localStorage.setItem(CURVE_KEY, JSON.stringify(customPts));
}
$('btn-curve-reset').addEventListener('click', () => setCustom(curvePointsFromProfile(), true));
drawCurve();

const doUndo = () => {
  flushRender();
  if (stageMode === 'empty') { // Clear canvas's one undo step: the work back as it was
    const rec = clearedWork;
    if (rec) restoreProject(rec).then(() => scheduleAutosave(), (err) => setStatus(`Could not bring the work back: ${errText(err)}`));
    return;
  }
  const prev = undoStack.pop();
  if (!prev || stageMode !== 'work') { if (prev) undoStack.push(prev); return; }
  pushCapped(redoStack, takeState(prev.parts));
  applyState(prev);
  setStage('work');
};

const doRedo = () => {
  flushRender();
  const next = redoStack.pop();
  if (!next || stageMode !== 'work') { if (next) redoStack.push(next); return; }
  pushCapped(undoStack, takeState(next.parts));
  applyState(next);
  setStage('work');
};

undoBtn.addEventListener('click', doUndo);
redoBtn.addEventListener('click', doRedo);
window.addEventListener('keydown', (ev) => {
  if (!(ev.ctrlKey || ev.metaKey) || ev.target.tagName === 'INPUT' || ev.target.tagName === 'SELECT') return;
  const k = ev.key.toLowerCase();
  if (k === 'z' && !ev.shiftKey) { ev.preventDefault(); doUndo(); }
  else if (k === 'y' || (k === 'z' && ev.shiftKey)) { ev.preventDefault(); doRedo(); }
});

/** Reset edits, on the chosen layer: the photo as it was loaded, the height map as it arrived, a drawn layer emptied. */
restoreBtn.addEventListener('click', () => {
  const L = chosenLayer();
  if (!L || stageMode !== 'work') return;
  flushRender();
  if (L.kind === 'photo') {
    if (!origPhotoRgba) return;
    pushUndo(['photo']);
    photoRgba = new Uint8ClampedArray(origPhotoRgba);
    setTone({ b: 0, c: 100 });
    photoChanged();
  } else if (L.kind === 'analysis') {
    if (!origRaw) return;
    pushUndo(['depth']);
    raw = new Float32Array(origRaw);
    mask = origMask ? new Uint8Array(origMask) : null;
  } else {
    pushUndo(['layers']);
    L.heights = new Float32Array(srcW * srcH);
  }
  setStage('work');
});

canvas2d.addEventListener('pointerdown', (ev) => {
  if (stageMode !== 'work' || !hasWork()) return;
  if (hmCrop) {
    const p = normPt(ev), kind = cropHandle(p, hmCrop);
    if (!kind) return;
    canvas2d.setPointerCapture(ev.pointerId);
    drag = { kind, start: p, orig: { ...hmCrop } };
    return;
  }
  if (isMagic()) { // the photo's Erase by colour: one tap, everything close to the colour there (Tolerance)
    if (!photoRgba) return;
    const p = normPt(ev), { sx, sy, sw, sh } = cropPx();
    pushUndo(['photo']);
    applyMagicErase(photoRgba, photoW, photoH, sx + p.x * sw, sy + p.y * sh, Math.round(Number(opEl.value) * 0.9));
    photoChanged();
    setStage('work');
    return;
  }
  if (brushMode === 'off') { // Select: a drag moves the chosen layer (the photo stays: Crop frames it)
    const L = chosenLayer();
    if (!L) return;
    if (L.kind === 'photo') { setStatus('The photo stays where it is: Crop frames it. Select moves the other layers.'); return; }
    canvas2d.setPointerCapture(ev.pointerId);
    move = { L, x: ev.clientX, y: ev.clientY, dx0: L.dx || 0, dy0: L.dy || 0, moved: false };
    return;
  }
  if (BRUSHES.has(brushMode) && chosenLayer() && !(brushMode === 'restore' && chosenKind() === 'paint')) {
    canvas2d.setPointerCapture(ev.pointerId);
    beginStrokeUndo();
    stroke = beginBrushStroke();
    paintStrokeTo(ev);
  }
});

canvas2d.addEventListener('pointermove', (ev) => {
  if (stroke) { paintStrokeTo(ev); return; }
  if (move) { moveLayerTo(ev); return; }
  if (!drag || !hmCrop) return;
  hmCrop = dragCropBox(drag, normPt(ev));
  syncHmCropButton();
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

/** The crop box in canvas pixels, or null when it keeps the whole canvas. */
function hmCropPx() {
  if (!hmCrop || !hasWork()) return null;
  const x0 = Math.round(hmCrop.x0 * srcW), x1 = Math.round(hmCrop.x1 * srcW), y0 = Math.round(hmCrop.y0 * srcH), y1 = Math.round(hmCrop.y1 * srcH);
  return x1 - x0 >= 8 && y1 - y0 >= 8 && (x1 - x0 < srcW || y1 - y0 < srcH) ? { x0, x1, y0, y1 } : null;
}
function syncHmCropButton() { hmCropBtn.disabled = !hmCropPx(); }
/** Apply crop: every layer keeps the box only (the height map with its cut-outs and the originals Restore goes back to,
 *  the drawn layers). The photo's crop box shrinks to match while it is lined up with the canvas (no height map yet, or
 *  one made from it: AI and Texture), so Edge keep / Detail stay lined up and a new Analyze reads the same place. Width
 *  stays: the kept part fills the piece. One undo step. */
hmCropBtn.addEventListener('click', () => {
  const b = hmCropPx();
  if (!b) return;
  flushRender();
  pushUndo(ALL_PARTS);
  const nW = b.x1 - b.x0, nH = b.y1 - b.y0;
  // each layer keeps what the box showed of it: a moved one is cut where it shows, then stands still again
  const A = layers.find((l) => l.kind === 'analysis'), [adx, ady] = moveOf(A);
  const cut = (a, fill = 0) => shiftGrid(a, srcW, srcH, adx, ady, fill, b);
  raw = cut(raw); origRaw = cut(origRaw); mask = cut(mask, 1); origMask = cut(origMask, 1); depthGuide = cut(depthGuide);
  for (const l of layers) {
    if (l.kind === 'paint') l.heights = shiftGrid(l.heights, srcW, srcH, l.dx, l.dy, 0, b);
    if (l.kind !== 'photo') { l.dx = 0; l.dy = 0; }
  }
  if (photoRgba && (!raw || depthGuide)) {
    const cw = crop.x1 - crop.x0, ch = crop.y1 - crop.y0;
    crop = { x0: crop.x0 + (b.x0 / srcW) * cw, x1: crop.x0 + (b.x1 / srcW) * cw, y0: crop.y0 + (b.y0 / srcH) * ch, y1: crop.y0 + (b.y1 / srcH) * ch };
  }
  srcW = nW; srcH = nH;
  fitGridToPhoto(); // no height map: the canvas grid is the photo's new crop again
  hmCrop = { x0: 0, y0: 0, x1: 1, y1: 1 };
  setStage('work');
});

/** Select's drag: the layer follows the pointer in whole canvas pixels (one undo step, taken when it first moves); it
 *  may leave the canvas but not entirely, and nothing of it is lost (dx / dy only: composite shifts it). */
function moveLayerTo(ev) {
  const r = canvas2d.getBoundingClientRect(), L = move.L;
  const clamp = (v, n) => Math.max(1 - n, Math.min(n - 1, v));
  const dx = clamp(move.dx0 + Math.round(((ev.clientX - move.x) * srcW) / Math.max(1, r.width)), srcW);
  const dy = clamp(move.dy0 + Math.round(((ev.clientY - move.y) * srcH) / Math.max(1, r.height)), srcH);
  if (dx === (L.dx || 0) && dy === (L.dy || 0)) return;
  if (!move.moved) { pushUndo(['layers']); move.moved = true; }
  L.dx = dx; L.dy = dy;
  requestRender();
}
/** Esc while dragging a layer: back where it was, no undo step. */
function cancelMove() {
  if (!move) return;
  const m = move; move = null;
  m.L.dx = m.dx0; m.L.dy = m.dy0;
  if (m.moved) { undoStack.pop(); syncUndoButtons(); }
  requestRender();
}
// Select + the arrow keys: the chosen layer one pixel (Shift: 10); the presses of one burst are one undo step
let nudgeRun = null;
window.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && move) { cancelMove(); ev.preventDefault(); return; }
  const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[ev.key];
  if (!dir || brushMode !== 'off' || stageMode !== 'work' || ev.ctrlKey || ev.metaKey || ev.altKey) return;
  const t = ev.target;
  if (t.closest?.('input, select, textarea, [contenteditable], #layer-list, #layer-menu, .modal-bg, .esp-menu')) return;
  if (document.querySelector('.modal-bg:not([hidden])')) return;
  const L = chosenLayer();
  if (!L || L.kind === 'photo') return;
  ev.preventDefault();
  const step = ev.shiftKey ? 10 : 1, now = performance.now();
  if (!(nudgeRun && nudgeRun.id === L.id && nudgeRun.undo === undoStack.at(-1) && now - nudgeRun.t < 1500)) { pushUndo(['layers']); nudgeRun = { id: L.id, undo: undoStack.at(-1) }; }
  nudgeRun.t = now;
  L.dx = Math.max(1 - srcW, Math.min(srcW - 1, (L.dx || 0) + dir[0] * step));
  L.dy = Math.max(1 - srcH, Math.min(srcH - 1, (L.dy || 0) + dir[1] * step));
  requestRender();
  scheduleAutosave();
});

const endStroke = () => {
  if (move) { const m = move; move = null; if (m.moved) scheduleAutosave(); }
  drag = null;
  if (!stroke) return;
  stroke = null;
  syncLayers(); // the row's picture
  scheduleAutosave();
};
canvas2d.addEventListener('pointerup', endStroke);
canvas2d.addEventListener('pointercancel', endStroke);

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
  if (!hasWork()) return;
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
  if (!hasWork()) return;
  const stepText = heightmapToStep(heights(), srcW, srcH, { ...reliefOptions(64), label: fileName });
  downloadBlob(new Blob([stepText], { type: 'application/step' }), `${fileName}-relief.step`);
});

$('btn-png').addEventListener('click', () => {
  if (!hasWork()) return;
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
    pushUndo(['depth', 'layers']);
    resizeCanvas(res.W, res.H);
    raw = res.data; origRaw = new Float32Array(res.data);
    mask = res.mask || null; origMask = mask ? new Uint8Array(mask) : null;
    depthStale = false;
    if (!photoRgba) fileName = 'photometric-relief';
    badgeEl.textContent = 'Photometric · 4-Light';
    depthArrived('photometric');
    analysisArrived();
    viewMode = reliefView();
    setStage('work');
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
  } else if (hasWork()) {
    const h = heights(), m = withAnalysis(mask, 1), c = document.createElement('canvas'); c.width = srcW; c.height = srcH;
    const ctx = c.getContext('2d'), img = ctx.createImageData(srcW, srcH);
    for (let i = 0; i < h.length; i++) {
      const g = Math.round(h[i] * 255), p = i * 4;
      img.data[p] = g; img.data[p + 1] = g; img.data[p + 2] = g; img.data[p + 3] = (m && !m[i]) ? 0 : 255;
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
    // the layers, bottom first: each row's settings, a drawn layer's heights (the photo and the height map are above)
    layers: layers.map((l) => ({ id: l.id, kind: l.kind, name: l.name, visible: l.visible, opacity: l.opacity, blend: l.blend, dx: l.dx, dy: l.dy, effects: l.effects.map((fx) => ({ ...fx })), heights: l.kind === 'paint' ? new Float32Array(l.heights) : null })),
    chosenLayer: chosenId,
    pendingAnalysis: id === '__autosave__' ? pendingAnalysis : null, // named projects never restart an analysis
    settings: {
      unit: unitEl.value, width: widthEl.value, depth: depthEl.value, base: baseEl.value,
      res: resEl.value, curve: curvePts.map((p) => [...p]), realism: String(tuneKept.realism), depthKind, edgeKeep: String(tuneKept.edge), detail: detailEl.value, smooth: smoothEl.value,
      stlMode: stlModeEl.value, holes: holesChoice, model: modelEl.value, rotX: rot.x, rotY: rot.y,
    },
  };
}

async function restoreProject(rec) {
  if (!rec) return;
  const bmp = rec.photoBlob ? await createImageBitmap(rec.photoBlob) : null;
  abandonJob();
  fileName = rec.name || 'relief';
  if (bmp) {
    setPhotoFromBitmap(bmp);
  } else {
    photoRgba = null; origPhotoRgba = null; photoW = 0; photoH = 0;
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
  tuneKept = { realism: Number(s.realism) || 0, edge: s.edgeKeep != null ? Number(s.edgeKeep) || 0 : 0 }; // saved before Edge keep: the plain Smoothing it had (0%)
  detailEl.value = s.detail != null ? s.detail : '0';
  depthKind = s.depthKind || 'ai'; // saved before depth sources were recorded: taken as AI (Realism starts at 0: no change)
  if (Array.isArray(s.curve)) setCurve(s.curve);
  else {
    // Saved before Curves: its Background cutoff, Contrast, Midtones, Sink and Invert become the curve that does the same.
    // Saved before the height curve (no Midtones): its linear Contrast gain became the nearest Midtones, with Contrast 100%.
    const oldGain = s.midtones == null && Number(s.contrast) > 100;
    setCurve(curveFromOldTune({
      cut: s.cut != null ? Number(s.cut) : 15, contrast: oldGain ? 100 : Number(s.contrast ?? 100),
      midtones: oldGain ? midtonesForOldContrast(Number(s.contrast) / 100) : Number(s.midtones ?? 0), sink: Number(s.sink ?? 0), invert: !!s.invert,
    }));
  }
  if (s.smooth != null) smoothEl.value = s.smooth;
  if (s.stlMode) stlModeEl.value = s.stlMode;
  holesChoice = !!s.holes;
  holesEl.checked = holesChoice;
  setRot({ x: s.rotX, y: s.rotY });
  tuneCommitted = tuneSnapshot();
  // A model this device does not offer (Large on a phone) falls back to Auto.
  modelEl.value = s.model && modelEl.querySelector(`option[value="${s.model}"]`) ? s.model : 'auto';
  // the layers as saved; a project from before layers: the photo, and its height map over it (the photo's eye off)
  solo = null;
  if (Array.isArray(rec.layers)) {
    layers = rec.layers.filter((l) => l && ['photo', 'analysis', 'paint'].includes(l.kind)).map((l) => newLayer(srcW, srcH, {
      id: l.id, kind: l.kind, name: l.name, visible: l.visible !== false, opacity: l.opacity ?? 1, blend: l.blend || 'normal', dx: l.dx || 0, dy: l.dy || 0,
      effects: Array.isArray(l.effects) ? l.effects.map((fx) => ({ ...fx })) : [],
      heights: l.kind === 'paint' && l.heights && l.heights.length === srcW * srcH ? new Float32Array(l.heights) : undefined,
    }));
    chosenId = rec.chosenLayer;
  } else {
    layers = [];
    chosenId = null;
    syncLayerList();
    if (raw) analysisArrived();
  }
  syncLayerList();
  if (!raw) fitGridToPhoto();
  viewMode = raw ? reliefView() : '2d';
  setStage('work');
  if (rec.pendingAnalysis && photoRgba) resumeAnalysis(rec.pendingAnalysis);
}

// Autosaves run one after another on ONE chain: each starts when the previous one is stored and records the state at its
// own turn, so a later save (e.g. a Cancel clearing pendingAnalysis) can never be overwritten by an earlier one.
let autosaveChain = Promise.resolve();
function autosaveNow() {
  clearTimeout(autosaveTimer);
  autosaveChain = autosaveChain.then(() => {
    if (!hasWork()) return null;
    return serializeProject('__autosave__', fileName).then((rec) => saveProject(rec));
  }).catch((err) => setStatus(`Autosave failed: ${errText(err)}`));
  return autosaveChain;
}
function scheduleAutosave() {
  if (!hasWork()) return;
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(autosaveNow, 1000);
}

for (const el of [widthEl, depthEl, baseEl, stlModeEl, holesEl, resEl, smoothEl]) {
  el.addEventListener('change', scheduleAutosave);
}

// the bar between the preview and the settings when they are stacked (phone): drag it, tap to fold
mountPhoneSplit({ main: document.querySelector('main'), handle: $('split-handle') });
// Projects window (src/projects-window.js): folders and saved projects as cards; open, rename, move, delete, save under a
// name, project files (.hmproj, src/project-file.js).
mountProjectsWindow({
  restore: restoreProject, serialize: serializeProject, setStatus, errText,
  getName: () => fileName, setName: (name) => { fileName = name; }, hasWork, downloadBlob,
  onNewFile: () => newFile.open(),
});

// Export window (the header's Export button; Fred, 2026-12-24): the export settings, the downloads and the bit preview.
const exportModal = $('export-modal');
$('btn-export').addEventListener('click', () => { if (!hasWork()) return; syncExportOptions(); exportModal.hidden = false; $('btn-stl').focus(); });
const closeExport = () => { exportModal.hidden = true; };
$('btn-export-close').addEventListener('click', closeExport);
document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && !exportModal.hidden) closeExport(); });
let exportPressOnBackdrop = false;
exportModal.addEventListener('pointerdown', (ev) => { exportPressOnBackdrop = ev.target === exportModal; });
exportModal.addEventListener('click', (ev) => { if (ev.target === exportModal && exportPressOnBackdrop) closeExport(); });

// Clear canvas (the header; Fred, 2026-12-24): everything goes for a fresh start, in ONE undo step (no question): Undo,
// shown on the empty screen, brings the work back as it was (kept as a project record until new work starts).
$('btn-clear').addEventListener('click', async () => {
  if (!hasWork()) return;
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
  photoChanged();
  raw = null; origRaw = null; mask = null; origMask = null; depthGuide = null; srcW = 0; srcH = 0; depthStale = false;
  undoStack.length = 0; redoStack.length = 0;
  layers = []; chosenId = null; solo = null;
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
  photoChanged();
  crop = { x0: 0, y0: 0, x1: 1, y1: 1 };
  srcW = w; srcH = h;
  raw = new Float32Array(w * h).fill(Math.max(0, Math.min(1, base)));
  origRaw = new Float32Array(raw);
  mask = null; origMask = null; depthStale = false;
  undoStack.length = 0; redoStack.length = 0;
  layers = []; chosenId = null; solo = null;
  widthEl.value = String(Number((wMm / per()).toFixed(unitEl.value === 'in' ? 3 : 1)));
  if (!(Number(baseEl.value) > 0)) baseEl.value = unitEl.value === 'in' ? '0.125' : '3'; // a back to stand on: at base 0 a 0% canvas would be all holes
  setCurve(STRAIGHT_CURVE); tuneKept = { realism: 0, edge: 50 }; detailEl.value = '0'; smoothEl.value = '0';
  setRot({ x: 0, y: 0 });
  depthKind = 'drawn';
  depthGuide = null;
  tuneCommitted = tuneSnapshot();
  fileName = 'Untitled';
  analysisArrived(); // the flat Base layer, chosen
  viewMode = reliefView();
  setStage('work');
}

// The Layers panel (src/layers-panel.js). Each action is one undo step (the layers' settings; deleting the photo or the
// height map takes them along too). "Show only this" is a way of looking, not an edit: no undo step.
/** A row's picture: the photo in colour, a height field in grey (see-through where it is 0 or cut out). */
function drawThumb(L, c) {
  const ctx = c.getContext('2d'), S = c.width;
  ctx.clearRect(0, 0, S, S);
  if (!L) return;
  if (L.kind === 'photo') {
    if (!photoRgba) return;
    const { sx, sy, sw, sh } = cropPx(), k = S / Math.max(sw, sh), w = Math.max(1, Math.round(sw * k)), h = Math.max(1, Math.round(sh * k));
    ctx.drawImage(photoCanvasNow(), sx, sy, sw, sh, (S - w) / 2, (S - h) / 2, w, h);
    return;
  }
  const src = layerHeights(L);
  if (!src || !srcW || !srcH) return;
  const k = S / Math.max(srcW, srcH), w = Math.max(1, Math.round(srcW * k)), h = Math.max(1, Math.round(srcH * k));
  const img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(srcH - 1, Math.floor((y + 0.5) / k));
    for (let x = 0; x < w; x++) {
      const i = sy * srcW + Math.min(srcW - 1, Math.floor((x + 0.5) / k)), v = src[i], p = (y * w + x) * 4;
      const out = L.kind === 'analysis' ? !!(mask && !mask[i]) : !(v > 0);
      const g = Math.round(40 + Math.max(0, Math.min(1, v)) * 215);
      img.data[p] = g; img.data[p + 1] = g; img.data[p + 2] = g; img.data[p + 3] = out ? 0 : 255;
    }
  }
  ctx.putImageData(img, Math.floor((S - w) / 2), Math.floor((S - h) / 2));
}
/** After a layer action: the panel, the tools, the views, autosave. */
const layersChanged = () => setStage('work');
let opacityDrag = false; // one undo step per opacity drag
const layersPanel = mountLayersPanel({
  model: { list: () => layers, chosen: () => chosenId, solo: () => solo },
  thumb: drawThumb,
  act: {
    choose: chooseLayer,
    eye(id) {
      const L = layers.find((l) => l.id === id);
      if (!L) return;
      pushUndo(['layers']);
      L.visible = !L.visible;
      layersChanged();
    },
    opacity(v, final) {
      const L = chosenLayer();
      if (!L) return;
      if (!opacityDrag) { pushUndo(['layers']); opacityDrag = true; }
      L.opacity = Math.max(0, Math.min(1, v));
      if (final) { opacityDrag = false; layersChanged(); } else requestRender();
    },
    blend(v) { const L = chosenLayer(); if (!L || L.blend === v) return; pushUndo(['layers']); L.blend = v; layersChanged(); },
    addEffect(kind) { const L = chosenLayer(); if (!L || (kind === 'invert' && L.effects.some((fx) => fx.kind === 'invert'))) return; pushUndo(['layers']); L.effects = [...L.effects, kind === 'invert' ? { kind } : { kind, px: 2 }]; layersChanged(); },
    effectPx(i, px) { const L = chosenLayer(); if (!L?.effects[i]) return; pushUndo(['layers']); L.effects = L.effects.map((fx, k) => (k === i ? { ...fx, px } : fx)); layersChanged(); },
    removeEffect(i) { const L = chosenLayer(); if (!L?.effects[i]) return; pushUndo(['layers']); L.effects = L.effects.filter((_, k) => k !== i); layersChanged(); },
    add() {
      if (!hasWork()) return;
      pushUndo(['layers']);
      let n = layers.filter((l) => l.kind === 'paint').length + 1;
      while (layers.some((l) => l.name === `Layer ${n}`)) n++;
      // Add: Height's Raise raises the relief under it (Normal would replace it with the stroke's own low height)
      const L = newLayer(srcW, srcH, { kind: 'paint', name: `Layer ${n}`, blend: 'add' });
      layers.splice(Math.max(0, layers.findIndex((l) => l.id === chosenId)) + 1, 0, L); // right above the chosen one
      chosenId = L.id;
      if (!BRUSHES.has(brushMode) || brushMode === 'restore') selectTool('paint'); // a new layer is for drawing
      layersChanged();
    },
    duplicate(id) {
      const S = layers.find((l) => l.id === id);
      if (!S || !hasWork()) return;
      pushUndo(['layers']);
      // a copy is a drawn layer with the same heights (the photo's grey; the height map without its cut-outs)
      const h = Float32Array.from(layerHeights(S));
      if (S.kind === 'analysis' && mask) for (let i = 0; i < h.length; i++) if (!mask[i]) h[i] = 0;
      const L = newLayer(srcW, srcH, { kind: 'paint', name: `${S.name} copy`, visible: S.visible, opacity: S.opacity, blend: S.blend, dx: S.dx || 0, dy: S.dy || 0, effects: S.effects.map((fx) => ({ ...fx })), heights: h });
      layers.splice(layers.indexOf(S) + 1, 0, L);
      chosenId = L.id;
      layersChanged();
    },
    remove(id) {
      const L = layers.find((l) => l.id === id);
      if (!L || layers.length < 2) return; // the last layer stays (Clear canvas starts over)
      pushUndo(L.kind === 'paint' ? ['layers'] : ALL_PARTS);
      layers = layers.filter((l) => l !== L);
      if (L.kind === 'photo') { photoRgba = null; origPhotoRgba = null; photoW = 0; photoH = 0; photoChanged(); }
      if (L.kind === 'analysis') { raw = null; origRaw = null; mask = null; origMask = null; depthGuide = null; depthStale = false; fitGridToPhoto(); }
      if (chosenId === id) chosenId = layers[Math.max(0, layers.indexOf(L) - 1)]?.id ?? layers.at(-1)?.id;
      layersChanged();
    },
    move(id, to) {
      const from = layers.findIndex((l) => l.id === id);
      if (from < 0 || to === from || to < 0 || to >= layers.length) { layersChanged(); return; }
      pushUndo(['layers']);
      const [L] = layers.splice(from, 1);
      layers.splice(to, 0, L);
      layersChanged();
    },
    rename(id, name) { const L = layers.find((l) => l.id === id); if (!L) return; pushUndo(['layers']); L.name = name.slice(0, 40); layersChanged(); },
    solo(id) { solo = id && layers.some((l) => l.id === id) ? id : null; layersChanged(); },
  },
});
iconsReady.then(() => { if (stageMode !== 'empty') layersPanel.render(); });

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
const boardRelief = () => (hasWork() && stageMode === 'work' ? reliefHeightMap(heights(), srcW, srcH, reliefOptions(BOARD_MAP_SIDE)) : null);
import('./esp-panel.js').then(async (m) => { await iconsReady; window.__esp = m.mountEspPanel({ reliefMap: boardRelief }); }).catch((err) => console.warn('ESP board: not loaded', err));
