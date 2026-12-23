// src/esp-panel.js — HeightMap Studio's settings on the ESP Panel touch board (esp32-lab: panel/INTEGRATING.md).
//
// The PROFILE below is data: which settings go on which board page, and when a page or a control shows. The ADAPTER
// reads and drives the app's own controls in index.html: a board change fires the same input / change / click events a
// finger on the screen does (input while a slider is dragged, change on release), so redraws, undo (one step per drag),
// autosave and validation all take the app's normal path. Nothing here knows app.js.
//
// The board is overflow: every setting stays on the screen until the user flips its Board | Screen switch (the ESP
// board window, opened from the header button once linked). A page on the board leaves the screen: its side tab goes,
// and when none of the current step's settings are left on screen the preview takes the whole window. Disconnecting
// brings them all back.
//
// The 3D relief (Palette 0.59 `model`: the board draws the piece and turns it under a finger) is the '3d' page. Its
// Board | Screen switch IS the flip: on, at the Heightmap step the board shows the relief alone and every setting comes
// back to the screen; off, the board shows the pages placed there. PWR on the board (key 2, Palette 0.87, link.keys) flips it
// (Fred, 2026-12-22: "un button press pour basculer les deux ecrans"; B-spline swaps the same way). At the Photo step
// there is no relief: the board keeps its controls. The relief goes as a height map (Palette 0.91 `heights`; Fred: "les
// maps de hauteur au lieu d'un modele 3D"): the STL's own grid and heights (app.js reliefMap, heightmap.js
// reliefHeightMap), cut-outs as a mask (0.92); the board builds the 3D and its zoom detail from it, and the client sends
// an older board a mesh. Sent after a quiet moment and keyed by its content, so a kept piece shows at once and an
// unchanged one is never sent again.
import { mountPanelProfile } from './vendor/esp-panel/panelProfile.js';
import { layoutPicture } from './vendor/esp-panel/espPanel.js';
import { icon } from './icons.js';

const $ = (id) => document.getElementById(id);

// A page text as one line (textContent keeps the markup's line breaks and indents). The board draws it as it is:
// Palette 0.37 maps accents and common signs (× · ° … – ±) itself, so the app sends its own words.
export const text = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// ---------- reading the page ----------
// A ref is an element id, or `tool-<mode>` for a brush tool button (they have data-brush, no id).
const el = (ref) => (ref.startsWith('tool-') ? document.querySelector(`#brush-tools [data-brush="${ref.slice(5)}"]`) : $(ref));
// Shown inside its own pane: a pane's tab and the board placement do not count (a page on the board shows its controls).
function shown(ref) {
  for (let e = el(ref); e; e = e.parentElement) {
    if (e.matches('.side-pane, #brush-group')) return true; // the pane itself may be behind another tab: it still counts
    if (e.hidden) return false;
  }
  return !!el(ref); // outside the side panel (Analyze, Undo): shown when nothing above it is hidden
}
const valueOf = (e) => (e.type === 'checkbox' ? e.checked : e.type === 'range' || e.type === 'number' ? Number(e.value) : e.value);
const stage = () => (!$('crop-group').hidden ? 'crop' : !$('edit-group').hidden ? 'preview' : 'other');
const unitIn = () => $('in-unit').value === 'in';

// State keys: `kind:ref`. v = the control's value, sv = the same as a string (a choice), en = not disabled,
// on = pressed (aria-pressed), show = shown in its pane, txt = its text. Plus a few named ones.
const NAMED = {
  stage,
  grid: () => text($('val-res').textContent.split('·')[1] ?? ''),
  // the 3D light: direction 0..360 (the app keeps -180..180) and height above the horizon, from the light disc
  'light.az': () => Math.round(((Number($('light-disc').dataset.az) || 0) + 360) % 360),
  'light.el': () => Math.round(Number($('light-disc').dataset.el) || 0),
  // the board shows the 3D relief instead of its controls (the '3d' page placed there, at the Heightmap step)
  'board.3d': () => onBoard(PAGE_3D) && stage() === 'preview',
  // the View controls are a drawer on every board page while another page is on the board with them (see PROFILE)
  'view.asDrawer': () => !NAMED['board.3d']() && onBoard('view') && stageIs(VIEW_WHEN) && controlsOnBoard('view'),
};
// Which pages the board shows: the user's Board | Screen switch (the link's placement) and the page's `when`, which
// here is always about the step ({ bind: 'stage', eq } or { in }; tests/esp-panel.test.js checks that).
let boardLink = null; // set when the board is mounted
const onBoard = (id) => boardLink?.placement(id) === 'device';
const stageIs = (c) => !c || ('eq' in c ? get(c.bind) === c.eq : c.in.includes(get(c.bind)));
// a settings page (other than `but`) is on the board for this step; `step` is each page's own step condition
const controlsOnBoard = (but) => PROFILE.panels.some((p) => p.step && p.id !== but && onBoard(p.id) && stageIs(p.step));
export const NAMED_KEYS = Object.keys(NAMED); // state keys that name no page element (tests)
const NAMED_SET = {
  'light.az': (v) => $('light-disc').dispatchEvent(new CustomEvent('hm-set-light', { detail: { az: Number(v) } })),
  'light.el': (v) => $('light-disc').dispatchEvent(new CustomEvent('hm-set-light', { detail: { el: Number(v) } })),
};
// A button group (the view switch, the step tabs): its buttons carry the choice in data-mode / data-tab, the pressed one is
// the current choice; choosing = clicking that button, as on the screen.
const groupButtons = (ref) => [...el(ref).querySelectorAll('button[data-mode], button[data-tab]')];
const choiceOf = (b) => b.dataset.mode ?? b.dataset.tab;
const groupOptions = (ref, words = {}) => () => groupButtons(ref).map((b) => ({
  id: choiceOf(b), label: words[choiceOf(b)] ?? text(b.textContent),
  ...(b.disabled || getComputedStyle(b).display === 'none' ? { enabled: false } : {}),
}));
function get(key) {
  if (NAMED[key]) return NAMED[key]();
  if (key.startsWith('group:')) return choiceOf(groupButtons(key.slice(6)).find((b) => b.getAttribute('aria-pressed') === 'true') ?? {});
  const i = key.indexOf(':'), kind = key.slice(0, i), e = el(key.slice(i + 1));
  if (!e) return undefined;
  switch (kind) {
    case 'v': return valueOf(e);
    case 'sv': return String(valueOf(e));
    case 'en': return !e.disabled;
    case 'on': return e.getAttribute('aria-pressed') === 'true';
    case 'show': return shown(key.slice(i + 1));
    case 'txt': return text(e.textContent);
    default: return undefined;
  }
}

// A board value, given to the control the way a finger would: input while dragging, change on the final value.
function drive(e, v, final) {
  if (!e || e.disabled) return;
  if (e.type === 'checkbox') { if (e.checked !== !!v) e.click(); return; }
  if (e.value === String(v) && final === false) return;
  e.value = String(v);
  e.dispatchEvent(new Event('input', { bubbles: true }));
  if (final !== false) e.dispatchEvent(new Event('change', { bubbles: true }));
}
function set(key, v, ev) {
  if (NAMED_SET[key]) { NAMED_SET[key](v); return; }
  const i = key.indexOf(':'), kind = key.slice(0, i), ref = key.slice(i + 1);
  if (kind === 'group') { const b = groupButtons(ref).find((x) => choiceOf(x) === v); if (b && !b.disabled && b.getAttribute('aria-pressed') !== 'true') b.click(); return; }
  if (kind === 'v' || kind === 'sv') drive(el(ref), v, ev?.final);
}
// PWR: the relief or the controls on the board, at the Heightmap step (at the Photo step there is no relief: PWR does
// nothing, and the 3D switch stays as it was). Back to the controls only when some are placed there for this step:
// else the board would be left with nothing, and no PWR to come back.
function flip3d() {
  if (stage() !== 'preview') return;
  const to3d = !onBoard(PAGE_3D);
  if (!to3d && !controlsOnBoard()) return;
  boardLink.setPlacement(PAGE_3D, to3d ? 'device' : 'screen');
}
// A board tap = a click on the app's own button.
const run = (ref, ev) => { if (ev?.kind !== 'tap') return; const e = el(ref); if (e && !e.disabled && !e.hidden) e.click(); };

// ---------- the profile (data) ----------
const stepOf = (ref) => { const s = Number(el(ref)?.step); return Number.isFinite(s) && s > 0 ? s : 1; };
const decimalsOf = (s) => (s >= 1 ? 0 : String(s).split('.')[1]?.length ?? 0);
const button = (ref, label, extra = {}) => ({ type: 'button', id: ref, label, action: ref, enabled: `en:${ref}`, when: `show:${ref}`, ...extra });
const slider = (ref, label, unit = '', extra = {}) => ({
  type: 'slider', id: ref, label, bind: `v:${ref}`, unit, when: `show:${ref}`,
  min: () => Number(el(ref).min), max: () => Number(el(ref).max), step: () => stepOf(ref), decimals: () => decimalsOf(stepOf(ref)), ...extra,
});
const toggle = (ref, label, extra = {}) => ({ type: 'toggle', id: ref, label, bind: `v:${ref}`, enabled: `en:${ref}`, when: `show:${ref}`, ...extra });
const choice = (ref, label, options, extra = {}) => ({ type: 'select', id: ref, label, bind: `sv:${ref}`, options, when: `show:${ref}`, ...extra });
const note = (ref) => ({ type: 'text', id: ref, bind: `txt:${ref}`, wrap: true, when: `show:${ref}` });
// the select's own choices, now (Large is not offered on phones), with short board words
const optionsOf = (ref, words = {}) => () => [...el(ref).options].map((o) => ({ id: o.value, label: words[o.value] ?? text(o.textContent), ...(o.disabled ? { enabled: false } : {}) }));
// Undo / Redo float over the preview; each page that edits gets them too (ids are unique in a layout).
const undoRow = (page) => ({ type: 'row', items: [
  { type: 'button', id: `${page}.undo`, label: 'Undo', icon: 'undo', action: 'btn-undo', enabled: 'en:btn-undo' },
  { type: 'button', id: `${page}.redo`, label: 'Redo', icon: 'redo', action: 'btn-redo', enabled: 'en:btn-redo' },
] });

// The 3D page. PWR (key 2) flips the board to it and back: link.keys at the mount (flip3d).
const PAGE_3D = '3d', RELIEF = 'relief';
// The relief's first view on the board: standing, a slight three-quarter turn (B-spline's start pose).
const START_POSE = { yaw: -17, pitch: 12, zoom: 1 };
// A settings page: `step` is when its step shows it; it steps aside while the board shows the relief.
const settings = (p) => ({ ...p, step: p.when, when: { all: [p.when, { not: 'board.3d' }] } });

const MODEL_WORDS = { auto: 'AI Auto', small: 'AI Small (fast)', base: 'AI Base', large: 'AI Large (detail)', texture: 'Texture relief', photometric: 'Photometric (4 lights)' };
const BRUSHES = ['off', 'paint', 'burn', 'blur', 'erase', 'magic', 'restore'];

// The View controls: the step, 2D / 3D / Split, the 3D light. A page when alone on the board, else a drawer.
const VIEW_WHEN = { bind: 'stage', in: ['crop', 'preview'] };
const VIEW_ITEMS = [
  { type: 'select', id: 'view.step', label: 'Step', bind: 'group:stage-tabs', options: groupOptions('stage-tabs') },
  { type: 'select', id: 'view.mode', label: 'View', bind: 'group:view-switch', options: groupOptions('view-switch', { split: 'Split' }),
    when: { bind: 'stage', eq: 'preview' } },
  { type: 'section', title: '3D light', when: 'show:light-disc', items: [
    { type: 'dial', id: 'light.az', label: 'From', bind: 'light.az', min: 0, max: 355, step: 5, unit: '°', wrap: true },
    { type: 'slider', id: 'light.el', label: 'Height', bind: 'light.el', min: 2, max: 90, step: 1, unit: '°' },
    { type: 'row', items: [button('btn-light-low', 'Low light'), button('btn-light-reset', 'Reset')] },
  ] },
];

export const PROFILE = {
  app: { id: 'heightmap-studio', name: 'HeightMap Studio', version: '2026.12' },
  // The app's look (index.html :root and its buttons) mapped onto the board's skin tokens (SPEC 5.3). Read from real
  // elements where one paints the colour; --border is a translucent white, so its flat look over the panel is given.
  skin: {
    bg: '--bg', panel: '--panel', raised: '--field', header: '--panel', headerInk: '--text',
    text: '--text', dim: '--muted', accent: '--accent', onAccent: '#ffffff', border: '#2d323c',
    good: '#22c55e', warn: '#f59e0b', danger: '#dc2626', sectionInk: '--muted', sectionRule: '#2d323c',
    radius: 8, borderWidth: 1, density: 'normal', labelCase: 'none', labelWeight: 'regular',
    buttons: 'filled', active: 'fill', tabs: 'pill',
  },
  panels: [
    settings({
      id: 'photo', title: 'Photo', element: '#crop-pane-prep', when: { bind: 'stage', eq: 'crop' },
      items: [
        { type: 'row', items: [button('btn-analyze', 'Analyze', { tone: 'warn', icon: 'analyze' }), button('btn-rmbg', 'Remove BG'), button('btn-upscale', 'Upscale 2x')] },
        choice('in-model', 'Depth', optionsOf('in-model', MODEL_WORDS), { picker: true }),
        choice('in-hi-detail', 'High detail', [{ id: '0', label: 'Off' }, { id: '1', label: '2x' }, { id: '2', label: '3x' }, { id: '3', label: '4x' }], { when: 'show:hi-detail-row' }),
        note('hi-detail-note'),
        { type: 'row', items: [button('btn-rotate', 'Rotate 90'), button('btn-flip', 'Flip H')] },
        slider('in-pbright', 'Brightness'),
        slider('in-pcont', 'Contrast', '%'),
        { type: 'row', items: [button('btn-reset-crop', 'Reset crop'), button('btn-ps-open', 'Photometric 4-shot')] },
      ],
    }),
    settings({
      id: 'size', title: 'Size', element: '#edit-pane-size', when: { bind: 'stage', eq: 'preview' },
      items: [
        note('stale-note'),
        choice('in-unit', 'Unit', [{ id: 'mm', label: 'mm' }, { id: 'in', label: 'in' }], { inline: true }),
        { type: 'number', id: 'in-width', label: 'Width', bind: 'v:in-width', inline: true, min: 1,
          // whole mm: "120.0 mm" is too wide for the board's number box and drops to its smallest font
          unit: () => $('in-unit').value, step: () => (unitIn() ? 0.1 : 1), big: () => (unitIn() ? 1 : 10), decimals: () => (unitIn() ? 2 : 0) },
        { type: 'number', id: 'in-base', label: 'Base (back)', bind: 'v:in-base', inline: true, min: 0,
          unit: () => $('in-unit').value, step: () => (unitIn() ? 0.02 : 0.5), big: () => (unitIn() ? 0.1 : 2), decimals: () => (unitIn() ? 2 : 1) },
        slider('in-depth', 'Depth Z', '', { unit: () => $('in-unit').value }),
        slider('in-res', 'Resolution', 'px/mm'),
        { type: 'readout', id: 'grid', label: 'Grid', bind: 'grid', inline: true },
        undoRow('size'),
      ],
    }),
    settings({
      id: 'tune', title: 'Tune', element: '#edit-pane-tune', when: { bind: 'stage', eq: 'preview' },
      items: [
        { type: 'section', title: 'Rotate', items: [
          slider('in-rot-x', 'Rotate X', '°'),
          slider('in-rot-y', 'Rotate Y', '°'),
          button('btn-rot-reset', 'Reset rotation'),
          note('rot-note'),
        ] },
        { type: 'section', title: 'Heights', items: [
          slider('in-realism', 'Depth realism', '%'),
          slider('in-cut', 'Background cutoff', '%'),
          slider('in-contrast', 'Contrast', '%'),
          slider('in-mid', 'Midtones'),
          slider('in-sink', 'Sink into floor', '%'),
        ] },
        { type: 'section', title: 'Surface', items: [
          slider('in-smooth', 'Smoothing'),
          slider('in-edge', 'Edge keep', '%'),
          slider('in-detail', 'Detail', '%'),
          toggle('in-invert', 'Invert depth'),
          toggle('in-holes', 'Cut out 0 (holes)'),
          note('holes-hint'),
        ] },
        undoRow('tune'),
      ],
    }),
    settings({
      id: 'brush', title: 'Brush', element: '#brush-group', when: { bind: 'stage', in: ['crop', 'preview'] },
      header: (g) => g('txt:brush-title'),
      items: [
        // 3 a row: Smooth / Flatten / Restore keep the large font (at 4 the grid drops to the small one)
        { type: 'grid', cols: 3, items: BRUSHES.map((b) => ({
          type: 'button', id: `tool-${b}`,
          // 'Crop/Off' on the screen; on the board it only turns the brush off (cropping is done on the screen), and its
          // long word would put the whole grid in the small font (Palette 0.37: one label size per grid)
          label: b === 'off' ? 'Off' : () => get(`txt:tool-${b}`), toggle: true, action: `tool-${b}`, lit: `on:tool-${b}`, when: `show:tool-${b}`,
        })) },
        slider('in-brush', 'Size', 'px'),
        slider('in-hard', 'Hardness', '%'),
        slider('in-op', 'Opacity', '%', { label: () => get('txt:lbl-op') }),
        button('btn-restore', 'Reset edits', { label: () => get('txt:btn-restore'), tone: 'danger' }),
        undoRow('brush'),
      ],
    }),
    settings({
      id: 'export', title: 'Export', element: '#edit-pane-export', when: { bind: 'stage', eq: 'preview' },
      items: [
        choice('in-stl-mode', 'Geometry', [{ id: 'solid', label: 'Solid' }, { id: 'surface', label: 'Surface only' }]),
        toggle('in-simplify', 'Simplify mesh'),
        { type: 'number', id: 'in-simplify-tol', label: 'Tolerance', bind: 'v:in-simplify-tol', unit: 'mm', inline: true,
          min: 0.001, max: 1, step: 0.01, big: 0.1, decimals: 3, when: 'show:simplify-tol-row' },
        button('btn-stl', 'Download STL'),
        { type: 'row', items: [button('btn-step', 'STEP'), button('btn-png', 'Heightmap PNG')] },
        note('step-note'),
        { type: 'section', title: 'Bit preview', items: [
          choice('in-bit-shape', 'Bit', [{ id: 'flat', label: 'Flat' }, { id: 'ball', label: 'Ball' }, { id: 'v', label: 'V' }]),
          { type: 'number', id: 'in-bit-dia', label: 'Diameter', bind: 'v:in-bit-dia', inline: true, min: 0.1,
            unit: () => get('txt:bit-unit'), step: () => (get('txt:bit-unit') === 'in' ? 0.005 : 0.1), big: () => (get('txt:bit-unit') === 'in' ? 0.125 : 1), decimals: 3 },
          { type: 'number', id: 'in-bit-angle', label: 'V angle', bind: 'v:in-bit-angle', unit: '°', inline: true,
            min: 10, max: 150, step: 5, big: 15, decimals: 0, when: 'show:bit-angle-row' },
          toggle('in-bit-show', "Show what it can't reach"),
        ] },
      ],
    }),
    {
      // What stays on the screen besides the preview (the steps, the view switch, the 3D light), so with every page on
      // the board the phone can be nothing but the preview. No screen element: these controls are small and stay there.
      // Its switch puts them on the board; with another page there too they are a drawer on every page (one tap from
      // any setting), alone they are this page.
      id: 'view', title: 'View', step: VIEW_WHEN, when: { all: [VIEW_WHEN, { not: 'view.asDrawer' }, { not: 'board.3d' }] },
      items: [...VIEW_ITEMS, undoRow('view')],
    },
    {
      // The relief, drawn and turned by the board itself (its pose stays on the board: the app's own 3D view is not
      // tied to it). Its switch is the flip; PWR flips it too.
      id: PAGE_3D, title: '3D', when: 'board.3d',
      items: [{ type: 'model', id: RELIEF, fill: true, ...START_POSE }],
    },
  ],
  // The tab: on the bottom edge, at the right, keeping its strip free (reserve, Palette 0.48: room after the last
  // control, so nothing stays under it). Without reserve the real board showed it over controls: mid right edge over
  // Size's Base +, top edge over Size's mm / in. A reserved side tab would narrow every page by up to 40 px.
  drawers: [{
    id: 'drawer.view', edge: 'bottom', at: 1, size: 0.85, reserve: true, icon: 'view-drawer', label: 'View', when: 'view.asDrawer', items: VIEW_ITEMS,
  }],
};

// ---------- the screen side: tabs and the side panel follow what is on the board ----------
const PANE_PANEL = {
  'crop-pane-prep': 'photo', 'crop-pane-brush': 'brush',
  'edit-pane-size': 'size', 'edit-pane-tune': 'tune', 'edit-pane-sculpt': 'brush', 'edit-pane-export': 'export',
};
let onDevice = new Set();
function syncScreen() {
  const away = (pane) => onDevice.has(PANE_PANEL[pane]);
  for (const [barId, prefix] of [['crop-tabs', 'crop-pane'], ['edit-tabs', 'edit-pane']]) {
    const bar = $(barId), tabs = [...bar.querySelectorAll('button[data-pane]')];
    for (const t of tabs) t.toggleAttribute('data-esp-away', away(`${prefix}-${t.dataset.pane}`));
    const left = tabs.filter((t) => !t.hasAttribute('data-esp-away'));
    // the open tab went to the board: open the first one left on screen (the app's own tab click)
    if (left.length && !left.some((t) => t.getAttribute('aria-pressed') === 'true')) left[0].click();
    bar.toggleAttribute('data-esp-away', left.length < tabs.length && left.length < 2);
  }
  // none of this step's settings left on screen: the preview takes the whole window (kept as it is between the steps,
  // while an analysis runs, so the side panel does not come and go)
  const s = stage();
  if (s === 'other') return;
  const panes = Object.keys(PANE_PANEL).filter((p) => p.startsWith(s === 'crop' ? 'crop-' : 'edit-'));
  document.querySelector('main').classList.toggle('esp-full', panes.every(away));
}

// ---------- the layout preview in the ESP board window (Fred, 2026-12-22: "Yes, add the window drawing to HeightMap") ----------
// The client's layoutPicture: the board with its pages' glyphs, in tab order, beside HeightMap's window. The top bar
// and the 2D / 3D view never move (parts); the settings column is the site, dashed while it leaves the screen.
// Drawn from the Board | Screen switches as they are now, linked or not: what the board would show at this step.
export const PAGE_GLYPH = { photo: 'tab-prep', size: 'tab-size', tune: 'tab-tune', brush: 'tab-brush', export: 'tab-export', view: 'view-drawer', [PAGE_3D]: 'page-3d' };
// the window's regions (0-100 of it), as index.html lays it out: side by side, or stacked under 780 px wide
export const WINDOW_LAYOUT = {
  side: { parts: [{ x: 0, y: 0, w: 100, h: 8 }, { x: 0, y: 8, w: 75, h: 92 }], site: { x: 75, y: 8, w: 25, h: 92 } },
  stacked: { parts: [{ x: 0, y: 0, w: 100, h: 12 }, { x: 0, y: 12, w: 100, h: 50 }], site: { x: 0, y: 62, w: 100, h: 38 } },
};
const STACKED = '(max-width: 780px)', UPRIGHT_PHONE = '(max-width: 780px) and (orientation: portrait)';
// a page's `when` (the profile's grammar: a state key, { not }, { all }, { any }, { bind, eq | in }), read now
const holds = (c, at) => {
  if (c == null) return true;
  if (typeof c === 'boolean') return c;
  if (typeof c === 'string') return !!at(c);
  if (c.not !== undefined) return !holds(c.not, at);
  if (c.all) return c.all.every((x) => holds(x, at));
  if (c.any) return c.any.some((x) => holds(x, at));
  const v = at(c.bind);
  return 'eq' in c ? v === c.eq : c.in ? c.in.includes(v) : !!v;
};
// The pages the board shows at this step, by the profile's own `when` (before a photo: none), and whether the settings
// column leaves the screen (all of this step's settings on the board, as syncScreen does while linked).
export function boardLayout() {
  const s = stage();
  const pages = PROFILE.panels.filter((p) => onBoard(p.id) && holds(p.when, get)).map((p) => p.id);
  const panes = Object.keys(PANE_PANEL).filter((p) => p.startsWith(s === 'crop' ? 'crop-' : 'edit-'));
  return { pages, leaves: s !== 'other' && panes.every((p) => pages.includes(PANE_PANEL[p])) };
}
export function windowPicture(width = 192) {
  const { pages, leaves } = boardLayout();
  const { parts, site } = WINDOW_LAYOUT[matchMedia(STACKED).matches ? 'stacked' : 'side'];
  return layoutPicture({
    board: pages.map((id) => icon(PAGE_GLYPH[id], 24)),
    site: [{ ...site, leaves }],
    window: { shape: matchMedia(UPRIGHT_PHONE).matches ? 'phone' : 'wide', parts },
    width,
  });
}

// ---------- the relief on the board ----------
// The content key of the relief's map (Palette 0.65 kept pieces): two 32-bit hashes of its heights, mask, size and base.
// The board shows a piece it kept under this key at once; the same key is never sent twice in a row.
export function reliefKey(map) {
  let a = 0x811c9dc5, b = 0x9e3779b9 ^ map.w ^ (map.h << 16);
  const mix = (v) => { a = Math.imul(a ^ v, 0x01000193); b = Math.imul(b ^ v, 0x5bd1e995); b ^= b >>> 15; };
  const f = new Float32Array([...map.size, map.base ?? -1]), u = new Uint32Array(f.buffer);
  for (let i = 0; i < u.length; i++) mix(u[i]);
  const d = new Uint32Array(map.data.buffer, map.data.byteOffset, map.data.length);
  for (let i = 0; i < d.length; i++) mix(d[i]);
  if (map.mask) for (let i = 0; i < map.mask.length; i++) mix(map.mask[i] + i);
  return `hm-${map.w.toString(36)}x${map.h.toString(36)}-${(a >>> 0).toString(36)}-${(b >>> 0).toString(36)}`;
}
const RELIEF_QUIET_MS = 400; // a drag sends nothing: the relief goes once the controls are still

// ---------- mounting ----------
const INTRO_KEY = 'hm-esp-intro';
// reliefMap() -> the relief as a height map (heightmap.js reliefHeightMap: {w, h, data mm, size, base | walls, mask?}), or null
export function mountEspPanel({ reliefMap = null } = {}) {
  // Web Bluetooth is how a live (https) page reaches the board; without it (iPhone, iPad, Firefox) there is no button.
  if (location.protocol === 'https:' && !navigator.bluetooth) return null;
  const modal = $('esp-modal');
  const adapter = {
    get,
    set,
    run,
    // the same copied Lucide SVG the screen button shows (src/icons.js); the board is mounted after they loaded
    icon: (role) => icon(role, 24) || null,
    subscribe(onChange) {
      let queued = false;
      const kick = () => {
        if (queued) return;
        queued = true;
        queueMicrotask(() => { queued = false; onChange(); syncScreen(); });
      };
      // the app changes its controls from many places (undo, a project opened, a unit change, a new stage):
      // its own markup changing, and every user event, say when to look again; update() sends only what changed
      const mo = new MutationObserver(kick);
      mo.observe(document.querySelector('.app'), { subtree: true, childList: true, characterData: true, attributes: true,
        attributeFilter: ['hidden', 'disabled', 'aria-pressed', 'min', 'max', 'step', 'data-az', 'data-el'] });
      for (const t of ['input', 'change', 'click']) document.addEventListener(t, kick, true);
      return () => { mo.disconnect(); for (const t of ['input', 'change', 'click']) document.removeEventListener(t, kick, true); };
    },
    onLayoutChange(next) { onDevice = new Set(next); syncScreen(); if (onDevice.has(PAGE_3D)) sendRelief(); },
  };
  let sentKey = null, reliefTimer = 0;
  function sendRelief() {
    clearTimeout(reliefTimer);
    reliefTimer = setTimeout(() => {
      if (link.state !== 'linked' || !get('board.3d') || !reliefMap) return;
      const map = reliefMap();
      if (!map) return;
      const key = reliefKey(map);
      if (key === sentKey) return;
      sentKey = key;
      // null: cut short (a newer piece, the link dropped): this one may go again
      Promise.resolve(link.heights(RELIEF, map, { key })).then((r) => { if (!r && sentKey === key) sentKey = null; },
        (e) => { console.warn('ESP board: the relief', e); if (sentKey === key) sentKey = null; });
    }, RELIEF_QUIET_MS);
  }
  const open = () => { modal.hidden = false; drawPicture(); };
  const link = boardLink = mountPanelProfile(PROFILE, adapter, {
    storage: localStorage,
    onStatus(s) {
      if (s.state !== 'linked') sentKey = null; // a new link asks again (the board may still keep the piece)
      // the first link ever, with nothing placed yet: show where the Board | Screen switches are, in the Board menu
      // (client c88a037 openMenu; false when there is no Board button: then our window, which has them too)
      // (the switches, not onDevice: the link says 'linked' before its first layout)
      if (s.state === 'linked' && !PROFILE.panels.some((p) => link.placement(p.id) === 'device') && !localStorage.getItem(INTRO_KEY)) { localStorage.setItem(INTRO_KEY, '1'); if (link.openMenu?.() === false) open(); }
    },
  });

  // the header button: a word on a PC, the board icon on a narrow window (where the file actions are icons too)
  const slot = $('esp-connect');
  const narrow = matchMedia('(max-width: 1000px)');
  let btn = null;
  const placeButton = () => {
    btn?.remove();
    btn = link.connectButton(slot, { hideWhenAway: true, iconOnly: narrow.matches, size: 'small', look: 'outline', onLinkedClick: open });
  };
  placeButton();
  narrow.addEventListener('change', placeButton);

  // the ESP board window: the Board | Screen switches, all at once, and the full connect control
  // PWR, a short press: the relief or the settings (an invisible key-2 widget on every page the board shows)
  link.keys({ 2: (kind) => { if (kind === 'press') flip3d(); } });
  link.placementControl($('esp-place'), { title: 'Board' });
  // the layout preview follows the switches: they redraw on every placement change (this window's, the Board menu's, PWR)
  const picture = $('esp-preview');
  function drawPicture() { if (!modal.hidden) picture.innerHTML = windowPicture(); }
  new MutationObserver(drawPicture).observe($('esp-place'), { childList: true, subtree: true });
  for (const q of [STACKED, UPRIGHT_PHONE]) matchMedia(q).addEventListener('change', drawPicture);
  link.connectControl($('esp-connect-full'));
  // all the settings, not the 3D page: it is the flip, and on it would take the board from them
  const panelIds = PROFILE.panels.filter((p) => p.step).map((p) => p.id);
  $('btn-esp-all-board').addEventListener('click', () => { for (const id of panelIds) link.setPlacement(id, 'device'); });
  $('btn-esp-all-screen').addEventListener('click', () => { for (const id of panelIds) link.setPlacement(id, 'screen'); });
  const close = () => { modal.hidden = true; };
  $('btn-esp-close').addEventListener('click', close);
  let pressOnBackdrop = false; // as the Projects window: a press that started inside and ended outside does not close it
  modal.addEventListener('pointerdown', (ev) => { pressOnBackdrop = ev.target === modal; });
  modal.addEventListener('click', (ev) => { if (ev.target === modal && pressOnBackdrop) close(); });
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && !modal.hidden) close(); });
  // the app's relief changed (app.js renderAll): to the board after a quiet moment, while it shows the relief
  return { link, open, close, reliefChanged: sendRelief };
}
