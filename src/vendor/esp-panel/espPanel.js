// espPanel.js: the ESP Panel client for web apps (panel/SPEC.md, protocol v1).
//
// One plain ES module, no build step, no dependencies: copy it into the app (vendored).
// It speaks to the device over Bluetooth (https pages, Chrome/Edge) or a WebSocket (http pages,
// desktop tools), moves the app's panels onto the device while it is linked and back when the link
// drops, turns the app's SVG icons into the device's a4 pictures, sends the app's theme colours, and
// reconnects by itself. It never throws into the app: problems go to onStatus.
//
//   import { createPanelLink, themeFromCss } from './espPanel.js';
//   const link = createPanelLink({
//     app: { id: 'sketch-studio', name: 'Sketch Studio', version: '2026.12' },
//     panels: [{ id: 'tools', title: 'Tools', element: ribbonEl, items: () => [...] }],
//     theme: () => themeFromCss(document.body, { bg: '--panel-2', panel: '--panel', ... }),
//     onEvent(e) { ... }, onLayoutChange(onDevice) { ... }, onStatus(s) { ... },
//     storage: localStorage,
//   });
//   link.connectControl(toolbarEl);                    // the ready-made connect: dot, text, one button (or your own
//                                                      //   button: onclick = () => link.connect(), a user click)
//   link.set({ 'tool.line': { lit: true } });         // whenever the app's state changes
//   link.refresh();                                    // the panels' content changed (a new tool, a new theme)
//
// Items are the layout of SPEC 5, with one convenience: `svg: '<svg ...>'` on a widget instead of
// `icon`. The client hashes it into an icon id and sends the picture when the device asks.

export const SERVICE = '69cb634c-d223-41fb-b469-105908076729';
const RX = '6513bdc0-07c1-46ab-8ebb-5ac24931c733'; // app -> device (write)
const TX = '25b8b522-0b3e-40be-91db-4ba0031a3cdc'; // device -> app (notify)
const PROTO_V = 1;
const BLE_WRITE = 512; // largest write with response (SPEC 3.1)

// ---------- helpers that need no link ----------

// Read the app's colours from its CSS variables: map = { bg: '--var', panel: '--var', ... }.
// Values are normalised to '#rrggbb' (what the device takes); unreadable ones are left out.
export function themeFromCss(el, map) {
  const cs = getComputedStyle(el);
  const out = {};
  for (const [k, v] of Object.entries(map)) {
    const raw = v.startsWith('--') ? cs.getPropertyValue(v).trim() : v;
    const hex = toHex(raw);
    if (hex) out[k] = hex;
  }
  return out;
}

let probe = null;
export function toHex(color) {
  if (!color) return null;
  probe ??= document.createElement('canvas').getContext('2d');
  probe.fillStyle = '#000001';
  probe.fillStyle = color;
  const f = probe.fillStyle; // '#rrggbb' or 'rgba(r, g, b, a)'
  if (f === '#000001' && color.trim().toLowerCase() !== '#000001') return null; // not a colour
  if (f.startsWith('#')) return f;
  const m = f.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  return m ? '#' + [m[1], m[2], m[3]].map((n) => (+n).toString(16).padStart(2, '0')).join('') : null;
}

async function sha6(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].slice(0, 3).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// a canvas's alpha -> a4 (SPEC 6)
function canvasToA4(g, size) {
  const px = g.getImageData(0, 0, size, size).data;
  const out = new Uint8Array((size * size) / 2);
  for (let i = 0; i < size * size; i++) {
    const a = Math.round(px[i * 4 + 3] / 17); // 0..255 -> 0..15
    out[i >> 1] |= i & 1 ? a : a << 4;
  }
  let bin = '';
  for (const b of out) bin += String.fromCharCode(b);
  return btoa(bin);
}

// Material Symbols (Outlined, Apache-2.0) by name: icon 'ms:content_cut' (0.40). The font (4 MB) loads
// from the asset site, like the Lucide and Noto icons, or from opts.iconFont, and only when an ms: icon
// is first used. Apps copy no font file and ship no reference to one (Sketch Studio's site check flagged
// the old relative URL, 2026-12-21). Names: https://fonts.google.com/icons
const MS_FAMILY = 'EspPanel Material Symbols';
const msFonts = new Map(); // url -> Promise<boolean>
function loadMsFont(url) {
  if (!msFonts.has(url)) msFonts.set(url, (async () => {
    const f = new FontFace(MS_FAMILY, `url(${url})`);
    await f.load(); document.fonts.add(f); return true;
  })().catch((e) => { console.warn('espPanel: the Material Symbols font did not load from', url, e); return false; }));
  return msFonts.get(url);
}
const MS_DEFAULT_URL = () => ASSET_BASE + 'material-symbols/material-symbols-outlined.woff2';
// a Material Symbol drawn on a size x size canvas in `color`
async function glyphCanvas(name, size, fontUrl, color = '#000') {
  if (!(await loadMsFont(fontUrl ?? MS_DEFAULT_URL()))) throw new Error('no icon font');
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.font = `${size}px "${MS_FAMILY}"`;
  g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = color;
  const m = g.measureText(name);
  if (m.width > size * 1.5) throw new Error(`no Material Symbol named "${name}"`); // not a ligature: the letters would show
  const cy = size / 2 + ((m.actualBoundingBoxAscent ?? 0) - (m.actualBoundingBoxDescent ?? 0)) / 2;
  g.fillText(name, size / 2, cy);
  return c;
}
export const _glyphCanvas = glyphCanvas; // tests only (icons-check.html)
export async function glyphToA4(name, size = 32, fontUrl) {
  return canvasToA4((await glyphCanvas(name, size, fontUrl)).getContext('2d', { willReadFrequently: true }), size);
}
// an SVG's shape filled with one colour (iconColor, 0.40), on a size x size canvas
async function tintedSvgCanvas(svg, size, color) {
  let src = svg.trim();
  if (!/<svg[^>]*\swidth=/.test(src)) src = src.replace(/<svg/, `<svg width="${size}" height="${size}"`);
  if (!/xmlns=/.test(src)) src = src.replace(/<svg/, '<svg xmlns="http://www.w3.org/2000/svg"');
  const url = URL.createObjectURL(new Blob([src], { type: 'image/svg+xml' }));
  try {
    const img = new Image(); img.src = url; await img.decode();
    const c = document.createElement('canvas'); c.width = c.height = size;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0, size, size);
    g.globalCompositeOperation = 'source-in'; g.fillStyle = color; g.fillRect(0, 0, size, size);
    return c;
  } finally { URL.revokeObjectURL(url); }
}

// SVG markup -> a4 (SPEC 6): size x size, 4-bit alpha, 2 px per byte, high nibble first, base64.
export async function svgToA4(svg, size = 32) {
  let src = svg.trim();
  // an <svg> with only a viewBox has no size of its own: give it one so the browser draws it
  if (!/<svg[^>]*\swidth=/.test(src)) src = src.replace(/<svg/, `<svg width="${size}" height="${size}"`);
  if (!/xmlns=/.test(src)) src = src.replace(/<svg/, '<svg xmlns="http://www.w3.org/2000/svg"');
  const url = URL.createObjectURL(new Blob([src], { type: 'image/svg+xml' }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0, size, size);
    return canvasToA4(g, size);
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Fred's shared asset site (repo fchabot-dxf/fred-assets): Noto emoji and the full Lucide icon set, open to
// any origin. opts.assetBase points elsewhere; '' turns it off (emoji in the device's own font, no Lucide
// by name).
export const ASSET_BASE = 'https://fchabot-assets.pages.dev/';
const baseOf = (b) => (b === undefined || b === null ? ASSET_BASE : b === false ? '' : String(b).replace(/\/?$/, '/'));

// Lucide (ISC), Fred's one UI icon library, by name: icon 'lucide:save' (or one of his approved custom icons). Apps copy the icons they use and
// pass the SVG (adapter.icon / svg); a bare name is fetched from the asset site instead. Names: lucide.dev
const lucideSvgs = new Map(); // url -> Promise<svg text>
export function lucideSvg(name, assetBase) {
  const base = baseOf(assetBase);
  if (!base) return Promise.reject(new Error('no asset site (assetBase is off)'));
  const file = `${encodeURIComponent(String(name).trim())}.svg`, url = `${base}lucide/icons/${file}`;
  // a Lucide icon, else one of Fred's approved custom icons (custom-icons/, same style)
  const get = (u) => fetch(u).then((r) => (r.ok ? r.text() : null)).then((t) => (t && t.includes('<svg') ? t : null));
  if (!lucideSvgs.has(url)) lucideSvgs.set(url, get(url).then((t) => t ?? get(`${base}custom-icons/${file}`)).then((t) => {
    if (!t) throw new Error(`no Lucide or custom icon named "${name}"`);
    return t.replace(/<!--[\s\S]*?-->/g, '').trim();
  }));
  const p = lucideSvgs.get(url);
  p.catch(() => lucideSvgs.delete(url)); // a failed fetch is tried again next time
  return p;
}

// An emoji -> its Noto picture on the asset site: code points in lowercase hex (at least 4 digits) joined
// by _, FE0F left out (🧱 -> emoji_u1f9f1.svg); a flag -> flags/<CC>.svg.
export function notoUrl(emoji, assetBase) {
  const base = baseOf(assetBase);
  if (!base) return '';
  const cps = [...emoji.trim()].map((ch) => ch.codePointAt(0)).filter((c) => c !== 0xfe0f);
  if (cps.length === 2 && cps.every((c) => c >= 0x1f1e6 && c <= 0x1f1ff))
    return `${base}noto-emoji/flags/${cps.map((c) => String.fromCharCode(65 + c - 0x1f1e6)).join('')}.svg`;
  return `${base}noto-emoji/svg/emoji_u${cps.map((c) => c.toString(16).padStart(4, '0')).join('_')}.svg`;
}

// Emoji (0.40): the board's fonts have none (they would show as '?'). A label that starts with one gets it
// as its colour icon ("🧱 Brick" -> a brick picture + "Brick"); any other emoji in a label is dropped.
// The picture is Noto from the asset site, so it looks the same whatever device runs the app; offline,
// the device's own emoji font draws it.
const EMOJI = /(?:\p{Regional_Indicator}{2}|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})*(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})*)*)/u;
const EMOJI_ALL = new RegExp(EMOJI.source, 'gu');
const EMOJI_ONLY = new RegExp(`^(?:${EMOJI.source})+$`, 'u');
export function splitEmoji(label) {  // -> { emoji: the leading one or '', label: the rest without emoji }
  if (typeof label !== 'string') return { emoji: '', label };
  const t = label.trimStart(), m = t.match(new RegExp(`^(?:${EMOJI.source})`, 'u'));
  const rest = (m ? t.slice(m[0].length) : label).replace(EMOJI_ALL, '').replace(/\s{2,}/g, ' ').trim();
  return { emoji: m ? m[0] : '', label: m || EMOJI_ALL.test(label) ? rest : label };
}

// The Board menu looks the same in every app (HeightMap: its `button { padding; min-height: 38px }` and
// `button[aria-pressed=true] { background: accent }` turned the menu's segments into full app buttons; Sketch Studio:
// Tailwind's preflight took the borders). The client's rules are weightless :where() so an app's own look wins on
// the controls it places itself (the connect button, a settings tab); the menu is ours, so its rules get a weighted
// copy scoped under .esp-menu.esp-menu, after a reset of the buttons and selects in it. Pure: CSS text in, the
// weighted copy out. Each :where(...) rule of the menu (.esp-menu*) and of the settings (.esp-settings*) is copied:
//   .esp-menu itself (and its [state] / :focus)  -> P         (0,2,0)
//   .esp-menu-sheet (a class on the menu itself) -> P.esp-menu-sheet
//   .esp-menu-back (beside the menu, not in it)  -> not copied
//   anything else                                -> P <it>    (0,3,0) and up, over the reset's (0,2,1)
// Settings copies come first, the menu's after, so the menu's own settings rules (.esp-menu .esp-settings-label) win.
export function menuWeight(css) {
  const P = '.esp-menu.esp-menu', rules = [];
  for (let i = css.indexOf(':where('); i >= 0; i = css.indexOf(':where(', i)) {
    let d = 0, j = i + 6;
    for (; j < css.length; j++) { if (css[j] === '(') d++; else if (css[j] === ')' && --d === 0) break; }
    const sel = css.slice(i + 7, j), open = css.indexOf('{', j), close = css.indexOf('}', open);
    rules.push({ sel, tail: css.slice(j + 1, open).trim(), body: css.slice(open + 1, close) });
    i = close;
  }
  const split = (sel) => { const out = []; let d = 0, k = 0; for (let j = 0; j < sel.length; j++) { if (sel[j] === '(') d++; else if (sel[j] === ')') d--; else if (sel[j] === ',' && !d) { out.push(sel.slice(k, j).trim()); k = j + 1; } } out.push(sel.slice(k).trim()); return out; };
  const scope = (part) => /^\.esp-menu-back\b/.test(part) ? null
    : /^\.esp-menu-sheet\b/.test(part) ? P + part
    : /^\.esp-menu(?![\w-])/.test(part) ? P + part.slice(9)
    : `${P} ${part}`;
  const copy = (r) => { const parts = split(r.sel).map(scope).filter(Boolean); return parts.length ? `${parts.map((x) => x + r.tail).join(',')}{${r.body}}\n` : ''; };
  const settings = rules.filter((r) => /^\.esp-settings/.test(r.sel)).map(copy).join('');
  const menu = rules.filter((r) => /^\.esp-menu/.test(r.sel)).map(copy).join('');
  return `\n${P} button,${P} select{margin:0;min-height:0;min-width:0;width:auto;height:auto;box-shadow:none;text-transform:none;
  letter-spacing:normal;background:transparent;border:0;padding:0;font:inherit;color:inherit;line-height:inherit}\n` + settings + menu;
}

// The panel types (Fred, 2026-12-23: "maybe we need a better system to identify types of panels", then "yes, build the
// shared list with all the icons"): one name and one icon per KIND of panel, the same in every app: its menu, its board
// tabs, the layout picture. An app says `kind: 'layers'` and gets both; it may still give its own label ("Tool options").
// Each: { label, icon: its Lucide name, glyph: its <svg> }. A new kind goes here, not in an app, with an icon no other
// kind has (panel_types_test.mjs). The icons are copies of https://fchabot-assets.pages.dev/lucide/icons/<icon>.svg.
const panelType = ([label, icon, paths]) => Object.freeze({ label, icon,
  glyph: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>` });
export const PANEL_TYPES = Object.freeze(Object.fromEntries(Object.entries({
  // in the apps today
  tools: ['Tools', 'wrench', '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.106-3.105c.32-.322.863-.22.983.218a6 6 0 0 1-8.259 7.057l-7.91 7.91a1 1 0 0 1-2.999-3l7.91-7.91a6 6 0 0 1 7.057-8.259c.438.12.54.662.219.984z"/>'],
  toolbar: ['Toolbar', 'rectangle-ellipsis', '<rect width="20" height="12" x="2" y="6" rx="2"/><path d="M12 12h.01"/><path d="M17 12h.01"/><path d="M7 12h.01"/>'],  // a strip of tool buttons (Fred, 2026-12-23: "Tools and toolbar can be different things")
  settings: ['Settings', 'sliders-horizontal', '<path d="M10 5H3"/><path d="M12 19H3"/><path d="M14 3v4"/><path d="M16 17v4"/><path d="M21 12h-9"/><path d="M21 19h-5"/><path d="M21 5h-7"/><path d="M8 10v4"/><path d="M8 12H3"/>'],
  menu: ['Panels', 'list', '<path d="M3 5h.01"/><path d="M3 12h.01"/><path d="M3 19h.01"/><path d="M8 5h13"/><path d="M8 12h13"/><path d="M8 19h13"/>'],
  layers: ['Layers', 'layers', '<path d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z"/><path d="M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12"/><path d="M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17"/>'],
  steps: ['Steps', 'list-ordered', '<path d="M11 5h10"/><path d="M11 12h10"/><path d="M11 19h10"/><path d="M4 4h1v5"/><path d="M4 9h2"/><path d="M6.5 20H3.4c0-1 2.6-1.925 2.6-3.5a1.5 1.5 0 0 0-2.6-1.02"/>'],
  actions: ['Actions', 'zap', '<path d="M15.914 4a1.5 1.5 0 0 0-2.474-1.561l-9 9A1.5 1.5 0 0 0 5.5 14h4.002a.5.5 0 0 1 .471.666L8.086 20a1.5 1.5 0 0 0 2.475 1.56l9-9A1.5 1.5 0 0 0 18.5 10h-3.997a.5.5 0 0 1-.472-.667z"/>'],
  quick: ['Quick', 'star', '<path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.12 2.12 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.12 2.12 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.12 2.12 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.12 2.12 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.12 2.12 0 0 0 1.597-1.16z"/>'],
  add: ['Add', 'square-plus', '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M8 12h8"/><path d="M12 8v8"/>'],
  view3d: ['3D view', 'box', '<path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/>'],
  canvas: ['Canvas', 'pencil', '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>'],
  view: ['View', 'eye', '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>'],
  photo: ['Photo', 'image', '<rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>'],
  size: ['Size', 'ruler', '<path d="M21.3 15.3a2.4 2.4 0 0 1 0 3.4l-2.6 2.6a2.4 2.4 0 0 1-3.4 0L2.7 8.7a2.41 2.41 0 0 1 0-3.4l2.6-2.6a2.41 2.41 0 0 1 3.4 0Z"/><path d="m14.5 12.5 2-2"/><path d="m11.5 9.5 2-2"/><path d="m8.5 6.5 2-2"/><path d="m17.5 15.5 2-2"/>'],
  brush: ['Brush', 'brush', '<path d="m11 10 3 3"/><path d="M6.5 21A3.5 3.5 0 1 0 3 17.5a2.62 2.62 0 0 1-.708 1.792A1 1 0 0 0 3 21z"/><path d="M9.969 17.031 21.378 5.624a1 1 0 0 0-3.002-3.002L6.967 14.031"/>'],
  export: ['Export', 'download', '<path d="M12 15V3"/><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/>'],
  // making and drawing
  files: ['Files', 'folder-open', '<path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/>'],
  library: ['Library', 'shapes', '<path d="M8.3 10a.7.7 0 0 1-.626-1.079L11.4 3a.7.7 0 0 1 1.198-.043L16.3 8.9a.7.7 0 0 1-.572 1.1Z"/><rect x="3" y="14" width="7" height="7" rx="1"/><circle cx="17.5" cy="17.5" r="3.5"/>'],
  colours: ['Colours', 'palette', '<path d="M12 22a1 1 0 0 1 0-20 10 9 0 0 1 10 9 5 5 0 0 1-5 5h-2.25a1.75 1.75 0 0 0-1.4 2.8l.3.4a1.75 1.75 0 0 1-1.4 2.8z"/><circle cx="13.5" cy="6.5" r=".5" fill="currentColor"/><circle cx="17.5" cy="10.5" r=".5" fill="currentColor"/><circle cx="6.5" cy="12.5" r=".5" fill="currentColor"/><circle cx="8.5" cy="7.5" r=".5" fill="currentColor"/>'],
  text: ['Text', 'type', '<path d="M12 4v16"/><path d="M4 7V5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v2"/><path d="M9 20h6"/>'],
  crop: ['Crop', 'crop', '<path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M18 22V8a2 2 0 0 0-2-2H2"/>'],
  history: ['History', 'history', '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>'],
  camera: ['Camera', 'camera', '<path d="M13.997 4a2 2 0 0 1 1.76 1.05l.486.9A2 2 0 0 0 18.003 7H20a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h1.997a2 2 0 0 0 1.759-1.048l.489-.904A2 2 0 0 1 10.004 4z"/><circle cx="12" cy="13" r="3"/>'],
  scan: ['Scan', 'scan-line', '<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><path d="M7 12h10"/>'],
  keypad: ['Keypad', 'calculator', '<rect width="16" height="20" x="4" y="2" rx="2"/><line x1="8" x2="16" y1="6" y2="6"/><line x1="16" x2="16" y1="14" y2="18"/><path d="M16 10h.01"/><path d="M12 10h.01"/><path d="M8 10h.01"/><path d="M12 14h.01"/><path d="M8 14h.01"/><path d="M12 18h.01"/><path d="M8 18h.01"/>'],
  keyboard: ['Keyboard', 'keyboard', '<path d="M10 8h.01"/><path d="M12 12h.01"/><path d="M14 8h.01"/><path d="M16 12h.01"/><path d="M18 8h.01"/><path d="M6 8h.01"/><path d="M7 16h10"/><path d="M8 12h.01"/><rect width="20" height="16" x="2" y="4" rx="2"/>'],
  // CNC and machines
  position: ['Position', 'locate-fixed', '<line x1="2" x2="5" y1="12" y2="12"/><line x1="19" x2="22" y1="12" y2="12"/><line x1="12" x2="12" y1="2" y2="5"/><line x1="12" x2="12" y1="19" y2="22"/><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="3"/>'],
  jog: ['Jog', 'move-3d', '<path d="M5 3v16h16"/><path d="m5 19 6-6"/><path d="m2 6 3-3 3 3"/><path d="m18 16 3 3-3 3"/>'],
  run: ['Run', 'play', '<path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z"/>'],
  speeds: ['Speeds', 'gauge', '<path d="m12 14 4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/>'],
  probe: ['Probe', 'arrow-down-to-line', '<path d="M12 17V3"/><path d="m6 11 6 6 6-6"/><path d="M19 21H5"/>'],
  toolpaths: ['Toolpaths', 'route', '<path d="M9 5h8.5a1 1 0 0 1 0 7h-11a1 1 0 0 0 0 7H15"/><circle cx="18" cy="19" r="3"/><circle cx="6" cy="5" r="3"/>'],
  cutters: ['Cutters', 'drill', '<path d="M10 18a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H5a3 3 0 0 1-3-3 1 1 0 0 1 1-1z"/><path d="M13 10H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1l-.81 3.242a1 1 0 0 1-.97.758H8"/><path d="M14 4h3a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-3"/><path d="M18 6h4"/><path d="m5 10-2 8"/><path d="m7 18 2-8"/>'],
  stock: ['Stock', 'cuboid', '<path d="M10 22v-8"/><path d="M2.336 8.89 10 14l11.715-7.029"/><path d="M22 14a2 2 0 0 1-.971 1.715l-10 6a2 2 0 0 1-2.138-.05l-6-4A2 2 0 0 1 2 16v-6a2 2 0 0 1 .971-1.715l10-6a2 2 0 0 1 2.138.05l6 4A2 2 0 0 1 22 8z"/>'],
  coolant: ['Coolant', 'droplets', '<path d="M7 16.3c2.2 0 4-1.83 4-4.05 0-1.16-.57-2.26-1.71-3.19S7.29 6.75 7 5.3c-.29 1.45-1.14 2.84-2.29 3.76S3 11.1 3 12.25c0 2.22 1.8 4.05 4 4.05"/><path d="M12.56 6.6A11 11 0 0 0 14 3.02c.5 2.5 2 4.9 4 6.5s3 3.5 3 5.5a6.98 6.98 0 0 1-11.91 4.97"/>'],
  gcode: ['G-code', 'file-code', '<path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"/><path d="M14 2v5a1 1 0 0 0 1 1h5"/><path d="M10 12.5 8 15l2 2.5"/><path d="m14 12.5 2 2.5-2 2.5"/>'],
  alarms: ['Alarms', 'triangle-alert', '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>'],
  // everyday
  calendar: ['Calendar', 'calendar', '<path d="M8 2v3"/><path d="M16 2v3"/><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/>'],
  timer: ['Timer', 'timer', '<line x1="10" x2="14" y1="2" y2="2"/><line x1="12" x2="15" y1="14" y2="11"/><circle cx="12" cy="14" r="8"/>'],
  notes: ['Notes', 'notebook-pen', '<path d="M13.4 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7.4"/><path d="M2 6h4"/><path d="M2 10h4"/><path d="M2 14h4"/><path d="M2 18h4"/><path d="M21.378 5.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z"/>'],
  messages: ['Messages', 'message-circle', '<path d="M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719"/>'],
  music: ['Music', 'music', '<path d="M21 16V3a1 1 0 0 0-1.28-.96l-10 2.917a1 1 0 0 0-.72.96V19"/><circle cx="18" cy="16" r="3"/><circle cx="6" cy="19" r="3"/>'],
  lights: ['Lights', 'lightbulb', '<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/>'],
  charts: ['Charts', 'chart-line', '<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="m19 9-5 5-4-4-3 3"/>'],
  status: ['Status', 'activity', '<path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/>'],
}).map(([k, v]) => [k, panelType(v)])));
// a glyph given as a kind's name ('layers') is that kind's icon; anything else is the app's own svg
const glyphOf = (g) => (typeof g === 'string' && Object.hasOwn(PANEL_TYPES, g) ? PANEL_TYPES[g].glyph : g);

// A small picture of a board layout, for an app's ESP settings (a mode tile, a preview next to the choices):
// the board on the left, the app's window on the right (Fred: "the preview of what it would look like",
// first drawn by B-spline, made generic 2026-12-21). Pure, returns SVG markup (64 x 40 units).
//   board: one entry per page on the board, in tab order: every page's icon shows (the first big, in front, the
//          others small above it, as tabs), none an empty board. An entry is a panel type's name ('layers'), or an icon's SVG markup (a whole Lucide <svg>, or its
//          inner paths), drawn in a 24 x 24 box with Lucide's strokes; '' for none. The first page's shows.
//   site:  the app's own window as regions, each { x, y, w, h } in a 100 x 100 frame of the window,
//          plus leaves: true (it leaves the site while linked: a dashed empty box) and fill (a colour;
//          default light grey). Draw only the regions that matter; none = a plain window. glyph: the region's icon (as
//          the board's entries), centred in it and sized to fit, in a dashed one too, so the picture says WHAT is there
//          or left (Fred, 2026-12-23: "the main display image should have panel type icons too"). Regions with the very
//          same box are one block, dashed only when all of them leave, and share it; too thin for a readable icon: none.
//   window: the app's window as the app draws it (Fred, 2026-12-22: "each app have their own layout for the main
//          display"): { shape, parts }. shape: 'wide' (a PC window, the default), 'tall' (a side panel: a Fusion
//          palette) or 'phone' (upright). parts: the regions that never move, { x, y, w, h } like site's (the 3D view,
//          a canvas, a status bar), drawn fainter than the pages so these stand out.
//   width: the picture's width in pixels (default 64; height follows).
// Colours: all currentColor at set strengths (Fred, 2026-12-22: "the drawing doesnt look good" - the white board face
// and grey window glared on a dark menu), so it follows the text in light and dark, a selected tile's too. The board:
// a case with its screen, its pages' icons in it. The window: a title bar, the regions
// as soft blocks, a region that leaves the site a dashed outline.
export function layoutPicture({ board = [], site = [], window: win = {}, width = 64 } = {}) {
  const n = board.length, esc = (v) => String(v).replace(/[<>"&]/g, ''), f = (v) => (+v).toFixed(2);
  const inner = (g) => String(g || '').replace(/^\s*<svg[^>]*>/i, '').replace(/<\/svg>\s*$/i, '');
  // the board, 3:4 like the real one, its screen inset; smaller than the window (Fred: "make the board smaller"), the
  // pair centred in the picture
  // no chin under the screen: tried 2026-12-22, taken out 2026-12-23 (Fred), so the pages' icons have the room
  const shape = ['tall', 'phone'].includes(win?.shape) ? win.shape : 'wide';
  const [sw, sh] = { wide: [42, 31.5], tall: [19, 34], phone: [17.5, 33] }[shape];
  const bw = 12, bh = 17, bx = (64 - bw - 4 - sw) / 2, by = 20 - bh / 2, px = bx + 1.1, py = by + 1.1, pw = bw - 2.2, ph = bh - 2.2;
  // every page's icon (Fred, 2026-12-23: "when the board is tabbed how do we display that?", then "I like front page big",
  // "but tabs should go up"): the front page's big, the others small in a tab strip above it, in tab order, on two rows
  // from the fifth page on so they still read. A page with no icon keeps its place as a small square
  const mark = (g, x, y, s, front) => {
    const cls = `class="esp-pic-page" opacity="${front ? 1 : 0.7}"`, p = inner(glyphOf(g)).trim();
    return p ? `<g ${cls} transform="translate(${f(x)} ${f(y)}) scale(${(s / 24).toFixed(4)})" fill="none" stroke="currentColor" stroke-width="${front ? 2.2 : 2.6}" stroke-linecap="round" stroke-linejoin="round">${p}</g>`
      : `<rect ${cls} x="${f(x + s * 0.2)}" y="${f(y + s * 0.2)}" width="${f(s * 0.6)}" height="${f(s * 0.6)}" rx="0.5" fill="currentColor" fill-opacity="0.45"/>`;
  };
  const gs = 6.5, others = board.slice(1), tabRows = others.length > 3 ? 2 : 1, cols = Math.ceil(others.length / tabRows);
  const ts = Math.min(tabRows > 1 ? 2.2 : 2.6, (pw - 0.8 - 0.5 * (cols - 1)) / (cols || 1)), strip = others.length ? 0.6 + tabRows * ts + 0.4 * (tabRows - 1) + 0.5 : 0;
  let pages = '';
  if (n) {
    const s = Math.min(gs, ph - strip - 0.9);
    if (n > 1 || inner(glyphOf(board[0])).trim()) pages = mark(board[0], px + (pw - s) / 2, py + strip + (ph - strip - s) / 2, s, true);
    pages += others.map((g, i) => {
      const row = Math.floor(i / cols), inRow = Math.min(cols, others.length - row * cols);
      return mark(g, px + (pw - inRow * ts - 0.5 * (inRow - 1)) / 2 + (i % cols) * (ts + 0.5), py + 0.6 + row * (ts + 0.4), ts, false);
    }).join('');
    if (strip) pages += `<path d="M${f(px + 0.8)} ${f(py + strip)}h${f(pw - 1.6)}" stroke="currentColor" stroke-opacity="0.35" stroke-width="0.3"/>`;
  }
  // the app's window, centred on the board's height: a PC window (4:3, bigger: Fred, "or make other screens bigger"),
  // a side panel, a phone (no title bar: a notch, a home bar)
  const sx = bx + bw + 4, sy = 20 - sh / 2, phone = shape === 'phone', bar = phone ? 2.6 : shape === 'tall' ? 3.4 : 4;
  const cx = sx + (phone ? 1.2 : 1.4), cy = sy + bar + (phone ? 0.4 : 1.2), cw = sw - (phone ? 2.4 : 2.8), ch = sh - bar - (phone ? 3.4 : 2.6);
  const boxOf = (r) => [cx + (+r.x || 0) * cw / 100 + 0.4, cy + (+r.y || 0) * ch / 100 + 0.4,
    Math.max(0, (+r.w || 0) * cw / 100 - 0.8), Math.max(0, (+r.h || 0) * ch / 100 - 0.8)];
  const block = (r, strength) => {
    const [x, y, w, h] = boxOf(r);
    const box = `x="${f(x)}" y="${f(y)}" width="${f(w)}" height="${f(h)}" rx="0.8"`;
    return r.leaves ? `<rect ${box} fill="none" stroke="currentColor" stroke-opacity="0.5" stroke-width="0.6" stroke-dasharray="1.4 1"/>`
      : r.fill ? `<rect ${box} fill="${esc(r.fill)}"/>` : `<rect ${box} fill="currentColor" opacity="${strength}"/>`;
  };
  const parts = (Array.isArray(win?.parts) ? win.parts : []).map((r) => block({ ...r, leaves: false }, 0.1)).join('');
  // regions with the very same box are one block (a column of tabs: HeightMap's five pages share one): dashed only when
  // every one of them left. Their icons share it, in whichever grid draws them biggest; one that left a block still there
  // is faint. At most the board's own glyph size
  const boxes = new Map();
  for (const r of site) { const k = boxOf(r).map(f).join(); boxes.set(k, [...(boxes.get(k) ?? []), r]); }
  const regions = [...boxes.values()].map((rs) => block({ ...rs[0], fill: rs.find((r) => r.fill)?.fill, leaves: rs.every((r) => r.leaves) }, 0.24)).join('');
  const icons = [...boxes.values()].map((all) => {
    const rs = all.filter((r) => inner(glyphOf(r.glyph)).trim()), gone = all.every((r) => r.leaves), gap = 0.9;
    if (!rs.length) return '';
    const [x, y, w, h] = boxOf(rs[0]);
    const grid = rs.map((_, i) => { const c = i + 1, l = Math.ceil(rs.length / c); return { c, l, s: Math.min(gs, (w * 0.85 - gap * (c - 1)) / c, (h * 0.95 - gap * (l - 1)) / l) }; })
      .reduce((best, g) => (g.s > best.s + 0.01 ? g : best));
    const { c, l, s } = grid;
    if (s < 1.8) return '';
    return rs.map((r, i) => {
      const row = Math.floor(i / c), inRow = Math.min(c, rs.length - row * c);
      const gx = x + (w - inRow * s - gap * (inRow - 1)) / 2 + (i % c) * (s + gap), gy = y + (h - l * s - gap * (l - 1)) / 2 + row * (s + gap);
      return `<g class="esp-pic-icon" transform="translate(${f(gx)} ${f(gy)}) scale(${(s / 24).toFixed(4)})" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" opacity="${!r.leaves ? 0.75 : gone ? 0.55 : 0.3}">${inner(glyphOf(r.glyph))}</g>`;
    }).join('');
  }).join('');
  const chrome = phone
    ? `<rect x="${f(sx + sw / 2 - 2.5)}" y="${f(sy + 0.9)}" width="5" height="1" rx="0.5" fill="currentColor" opacity="0.45"/>`
      + `<rect x="${f(sx + sw / 2 - 3)}" y="${f(sy + sh - 1.8)}" width="6" height="0.7" rx="0.35" fill="currentColor" opacity="0.45"/>`
    : `<path d="M${sx} ${sy + bar}h${sw}" stroke="currentColor" stroke-opacity="0.3" stroke-width="0.6"/>`
      + [0, 1, 2].map((i) => `<circle cx="${f(sx + 2.4 + i * 1.9)}" cy="${f(sy + bar / 2)}" r="0.6" fill="currentColor" opacity="0.45"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 40" width="${+width || 64}" height="${((+width || 64) * 40 / 64).toFixed(1)}" aria-hidden="true">`
    + `<rect x="${bx}" y="${by}" width="${bw}" height="${bh}" rx="2.2" fill="currentColor" fill-opacity="0.06" stroke="currentColor" stroke-width="0.8"/>`
    + `<rect x="${px}" y="${py}" width="${pw}" height="${ph}" rx="1.1" fill="currentColor" opacity="0.1"/>${pages}`
    + `<rect x="${f(sx)}" y="${f(sy)}" width="${sw}" height="${sh}" rx="${phone ? 3 : 2}" fill="currentColor" fill-opacity="0.04" stroke="currentColor" stroke-opacity="0.55" stroke-width="0.8"/>`
    + `${chrome}${parts}${regions}${icons}</svg>`;
}

// A picture -> rgba4444 (SPEC 6): a colour thumbnail, size x size, fitted and centred, per pixel two
// bytes R G | B A (4 bits each), base64. The source: SVG markup, an image URL / data URL, or a canvas.
export async function thumbToRgba4444(src, size = 32, assetBase) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d', { willReadFrequently: true });
  let img = src, url = null;
  if (typeof src === 'string' && EMOJI_ONLY.test(src.trim())) {  // an emoji: its Noto picture, else the device's emoji font
    img = null;
    const noto = [...src.trim().matchAll(EMOJI_ALL)].length === 1 ? notoUrl(src, assetBase) : '';
    if (noto) {
      try { const im = new Image(); im.crossOrigin = 'anonymous'; im.src = noto; await im.decode(); img = im; }
      catch (e) { console.warn('espPanel: no Noto picture for', src.trim(), '- drawing it with the device font', e); }
    }
    if (!img) {
      g.font = `${Math.round(size * 0.86)}px "Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji",sans-serif`;
      g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(src.trim(), size / 2, size / 2 + size * 0.04);
    }
  } else if (typeof src === 'string') {
    let s2 = src.trim();
    if (s2.startsWith('<svg')) {
      if (!/<svg[^>]*\swidth=/.test(s2)) s2 = s2.replace(/<svg/, `<svg width="${size}" height="${size}"`);
      if (!/xmlns=/.test(s2)) s2 = s2.replace(/<svg/, '<svg xmlns="http://www.w3.org/2000/svg"');
      url = URL.createObjectURL(new Blob([s2], { type: 'image/svg+xml' }));
    }
    img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = url ?? s2;
    await img.decode();
  }
  try {
    if (img) {
      const w = img.naturalWidth ?? img.width, h = img.naturalHeight ?? img.height, k = Math.min(size / w, size / h);
      g.drawImage(img, (size - w * k) / 2, (size - h * k) / 2, w * k, h * k);
    }
    const px = g.getImageData(0, 0, size, size).data;
    const out = new Uint8Array(size * size * 2);
    const q = (v) => Math.round(v / 17);
    for (let i = 0; i < size * size; i++) {
      out[i * 2] = (q(px[i * 4]) << 4) | q(px[i * 4 + 1]);
      out[i * 2 + 1] = (q(px[i * 4 + 2]) << 4) | q(px[i * 4 + 3]);
    }
    let bin = '';
    for (const b of out) bin += String.fromCharCode(b);
    return btoa(bin);
  } finally { if (url) URL.revokeObjectURL(url); }
}

// ---------- the link ----------

// ---- 3D models (SPEC 4.9, 5.2 "model"; Palette 0.59): the mesh the board turns and zooms itself ----
// meshLevel(positions, indices, target): the piece fitted to the board's box (x right, y up, z toward the
// viewer; it fits 1.44 wide x 2 tall, +-16000 = 1 unit), at most `target` triangles (corners merged on a
// grid, averaged, when it has more), in the order the board draws fastest (triangles along a Z curve of
// their centres, corners numbered as first met: neighbours together in its memory, ~10 % on 88k).
// Returns {v: Int16Array (x y z a corner), t: Uint16Array | Uint32Array (3 a triangle), nv, nt}, and c: Uint8Array
// (a colour index a triangle) when faceColor gives one for each triangle of the input (0.67).
// frame (0.73): {lo, hi} of the whole piece, so a part of it (the zoom level) lands where the piece does
export function meshFrame(positions, indices) {
  const P = positions, nP = Math.floor(P.length / 3), I = indices ?? Uint32Array.from({ length: nP - nP % 3 }, (_, i) => i);
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < I.length; i++) for (let k = 0; k < 3; k++) { const c = P[I[i] * 3 + k]; if (c < lo[k]) lo[k] = c; if (c > hi[k]) hi[k] = c; }
  return { lo, hi };
}
// meshSimplify (0.76): quadric edge collapses (Garland & Heckbert) down to `target` triangles, on a welded mesh
// { sum: [x, y, z, count] a corner, tris, src: each triangle's input index }; returns the same shape. Each corner
// carries the planes of its faces (weighted by area); open edges and colour edges add a steep plane across them,
// so outlines, a zoom window's cut and colour borders stay put. A corner moves to one end or the middle of its
// edge, whichever costs least; a collapse is refused when a face around it would turn over (or nearly), or when it
// would fold the surface (the two ends share more neighbours than the edge's own faces)
export function meshSimplify(m, target, faceColor = null, maxErr = Infinity) {
  const nv = m.sum.length / 4, V = new Float64Array(nv * 3);
  for (let i = 0; i < nv; i++) for (let k = 0; k < 3; k++) V[i * 3 + k] = m.sum[i * 4 + k] / m.sum[i * 4 + 3];
  const T = Int32Array.from(m.tris), nt = T.length / 3, alive = new Uint8Array(nt).fill(1), dead = new Uint8Array(nv), ver = new Int32Array(nv);
  const Q = new Float64Array(nv * 10), vt = Array.from({ length: nv }, () => []);
  const addQ = (v, a, b, c, d, w) => { const o = v * 10; Q[o] += w * a * a; Q[o + 1] += w * a * b; Q[o + 2] += w * a * c; Q[o + 3] += w * a * d; Q[o + 4] += w * b * b; Q[o + 5] += w * b * c; Q[o + 6] += w * b * d; Q[o + 7] += w * c * c; Q[o + 8] += w * c * d; Q[o + 9] += w * d * d; };
  const nrm = (t, out) => { const a = T[t * 3] * 3, b = T[t * 3 + 1] * 3, c = T[t * 3 + 2] * 3;
    const ux = V[b] - V[a], uy = V[b + 1] - V[a + 1], uz = V[b + 2] - V[a + 2], wx = V[c] - V[a], wy = V[c + 1] - V[a + 1], wz = V[c + 2] - V[a + 2];
    out[0] = uy * wz - uz * wy; out[1] = uz * wx - ux * wz; out[2] = ux * wy - uy * wx; return out; };
  const edges = new Map(), n3 = [0, 0, 0], col = (t) => (faceColor ? faceColor[m.src[t]] ?? 0 : 0);
  for (let t = 0; t < nt; t++) {
    nrm(t, n3); const len = Math.hypot(n3[0], n3[1], n3[2]);
    for (let k = 0; k < 3; k++) vt[T[t * 3 + k]].push(t);
    if (len > 0) { const a = n3[0] / len, b = n3[1] / len, c = n3[2] / len, d = -(a * V[T[t * 3] * 3] + b * V[T[t * 3] * 3 + 1] + c * V[T[t * 3] * 3 + 2]); for (let k = 0; k < 3; k++) addQ(T[t * 3 + k], a, b, c, d, 1); }
    for (let k = 0; k < 3; k++) { const p = T[t * 3 + k], q = T[t * 3 + (k + 1) % 3], key = p < q ? p * nv + q : q * nv + p, e = edges.get(key);
      if (e === undefined) edges.set(key, t); else edges.set(key, e >= 0 ? (col(e) === col(t) ? -1 : -2) : -3); }  // -1 inside, -2 a colour edge, -3 a third face
  }
  // across an outline (and a third face) 100 times a face; across a colour edge, with an error to stop at, as a face:
  // a colour border then moves within the same pixel as the shape (0.76, Fred: "Ok" - painted boards kept ~100k)
  const big = 100, colourW = maxErr < Infinity ? 1 : big;
  for (const [key, t] of edges) {
    if (t === -1) continue;
    const p = Math.floor(key / nv), q = key - p * nv;
    let face = t; if (t < 0) face = vt[p].find((f) => T[f * 3] === q || T[f * 3 + 1] === q || T[f * 3 + 2] === q);
    nrm(face, n3); const ex = V[q * 3] - V[p * 3], ey = V[q * 3 + 1] - V[p * 3 + 1], ez = V[q * 3 + 2] - V[p * 3 + 2];
    let a = ey * n3[2] - ez * n3[1], b = ez * n3[0] - ex * n3[2], c = ex * n3[1] - ey * n3[0]; const l = Math.hypot(a, b, c); if (!l) continue;
    a /= l; b /= l; c /= l; const d = -(a * V[p * 3] + b * V[p * 3 + 1] + c * V[p * 3 + 2]), w = t === -2 ? colourW : big;
    addQ(p, a, b, c, d, w); addQ(q, a, b, c, d, w);
  }
  // the heap: cheapest collapse first; an entry is stale once either end moved (ver) or went
  const hc = [], hid = [], ea = [], eb = [], eva = [], evb = [], ep = [], costOf = [];
  const S = new Float64Array(10);
  const push = (u, v) => {
    for (let k = 0; k < 10; k++) S[k] = Q[u * 10 + k] + Q[v * 10 + k];
    let best = Infinity, pick = 0;
    for (let c = 0; c < 3; c++) { const x = c === 0 ? V[u * 3] : c === 1 ? V[v * 3] : (V[u * 3] + V[v * 3]) / 2, y = c === 0 ? V[u * 3 + 1] : c === 1 ? V[v * 3 + 1] : (V[u * 3 + 1] + V[v * 3 + 1]) / 2, z = c === 0 ? V[u * 3 + 2] : c === 1 ? V[v * 3 + 2] : (V[u * 3 + 2] + V[v * 3 + 2]) / 2;
      const e = S[0] * x * x + 2 * S[1] * x * y + 2 * S[2] * x * z + 2 * S[3] * x + S[4] * y * y + 2 * S[5] * y * z + 2 * S[6] * y + S[7] * z * z + 2 * S[8] * z + S[9];
      if (e < best) { best = e; pick = c; } }
    const id = ea.length; ea.push(u); eb.push(v); eva.push(ver[u]); evb.push(ver[v]); ep.push(pick); costOf.push(best);
    let i = hc.length; hc.push(best); hid.push(id);
    while (i > 0) { const pa = (i - 1) >> 1; if (hc[pa] <= hc[i]) break; [hc[pa], hc[i]] = [hc[i], hc[pa]]; [hid[pa], hid[i]] = [hid[i], hid[pa]]; i = pa; }
  };
  const pop = () => {
    const id = hid[0], lc = hc.pop(), li = hid.pop();
    if (hc.length) { hc[0] = lc; hid[0] = li; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let s = i; if (l < hc.length && hc[l] < hc[s]) s = l; if (r < hc.length && hc[r] < hc[s]) s = r; if (s === i) break; [hc[s], hc[i]] = [hc[i], hc[s]]; [hid[s], hid[i]] = [hid[i], hid[s]]; i = s; } }
    return id;
  };
  for (const key of edges.keys()) { const p = Math.floor(key / nv); push(p, key - p * nv); }
  const mark = new Int32Array(nv), na = [0, 0, 0], nb = [0, 0, 0], P3 = [0, 0, 0];
  let live = nt, stampN = 0;
  const byErr = maxErr < Infinity;  // with an error: on past the target while collapses stay under it
  while ((live > target || byErr) && live > 4 && hc.length) {
    const id = pop(), u = ea[id], v = eb[id];
    if (dead[u] || dead[v] || eva[id] !== ver[u] || evb[id] !== ver[v]) continue;
    if (costOf[id] > maxErr && live <= target) break;  // the cheapest left already shows: stop below the target (Fred: the frame's prism on 20 or 30 triangles)
    const c = ep[id];
    P3[0] = c === 0 ? V[u * 3] : c === 1 ? V[v * 3] : (V[u * 3] + V[v * 3]) / 2; P3[1] = c === 0 ? V[u * 3 + 1] : c === 1 ? V[v * 3 + 1] : (V[u * 3 + 1] + V[v * 3 + 1]) / 2; P3[2] = c === 0 ? V[u * 3 + 2] : c === 1 ? V[v * 3 + 2] : (V[u * 3 + 2] + V[v * 3 + 2]) / 2;
    // the fold check: corners next to both ends, against the faces on the edge
    stampN++; let shared = 0, onEdge = 0;
    for (const t of vt[u]) if (alive[t]) for (let k = 0; k < 3; k++) { const w = T[t * 3 + k]; if (w !== u) mark[w] = stampN; }
    const seenW = new Set();
    for (const t of vt[v]) if (alive[t]) { let hasU = false; for (let k = 0; k < 3; k++) if (T[t * 3 + k] === u) hasU = true; if (hasU) onEdge++;
      for (let k = 0; k < 3; k++) { const w = T[t * 3 + k]; if (w !== v && w !== u && mark[w] === stampN && !seenW.has(w)) { seenW.add(w); shared++; } } }
    if (shared > onEdge) continue;
    // the turn-over check, on every face that stays
    let ok = true;
    for (const end of [u, v]) { for (const t of vt[end]) { if (!alive[t]) continue;
      let hasU = false, hasV = false; for (let k = 0; k < 3; k++) { if (T[t * 3 + k] === u) hasU = true; if (T[t * 3 + k] === v) hasV = true; }
      if (hasU && hasV) continue;
      nrm(t, na); const o = end * 3, ox = V[o], oy = V[o + 1], oz = V[o + 2]; V[o] = P3[0]; V[o + 1] = P3[1]; V[o + 2] = P3[2]; nrm(t, nb); V[o] = ox; V[o + 1] = oy; V[o + 2] = oz;
      const la = Math.hypot(na[0], na[1], na[2]), lb = Math.hypot(nb[0], nb[1], nb[2]);
      if (lb <= la * 1e-3 || na[0] * nb[0] + na[1] * nb[1] + na[2] * nb[2] < 0.2 * la * lb) { ok = false; break; } }
      if (!ok) break; }
    if (!ok) continue;
    // collapse u into v
    dead[u] = 1; V[v * 3] = P3[0]; V[v * 3 + 1] = P3[1]; V[v * 3 + 2] = P3[2];
    for (let k = 0; k < 10; k++) Q[v * 10 + k] += Q[u * 10 + k];
    for (const t of vt[u]) { if (!alive[t]) continue;
      let hasV = false; for (let k = 0; k < 3; k++) if (T[t * 3 + k] === v) hasV = true;
      if (hasV) { alive[t] = 0; live--; continue; }
      for (let k = 0; k < 3; k++) if (T[t * 3 + k] === u) T[t * 3 + k] = v;
      vt[v].push(t); }
    vt[u] = []; vt[v] = vt[v].filter((t) => alive[t]); ver[v]++;
    const nb2 = new Set(); for (const t of vt[v]) for (let k = 0; k < 3; k++) { const w = T[t * 3 + k]; if (w !== v) nb2.add(w); }
    for (const w of nb2) push(v, w);
  }
  const keep = new Int32Array(nv).fill(-1), sum = [], tris = [], src = [];
  for (let t = 0; t < nt; t++) if (alive[t]) { for (let k = 0; k < 3; k++) { const w = T[t * 3 + k]; if (keep[w] < 0) { keep[w] = sum.length / 4; sum.push(V[w * 3], V[w * 3 + 1], V[w * 3 + 2], 1); } tris.push(keep[w]); } src.push(m.src[t]); }
  return { sum, tris, src };
}

// chunk16 (0.75): over 65 536 corners, the level goes in chunks of at most 65 536 corners, each with 2-byte indices
// from its own first corner (out.chunks: [[nv, nt], ...]); else 4-byte indices
// err (0.76): stop simplifying once a collapse would move the surface more than this, in board units (half the
// box's height; the board shows a unit as min(w / 1.44, h / 2) * 0.96 * zoom pixels): below `target` if the shape
// allows (Fred: "le prisme du cadre pourrait tenir sur 20 ou 30 triangles"); 0, by the count alone
export function meshLevel(positions, indices, target = Infinity, faceColor = null, frame = null, chunk16 = false, err = 0, sketch = false) {
  const P = positions, nP = Math.floor(P.length / 3);
  const I = indices ?? Uint32Array.from({ length: nP - nP % 3 }, (_, i) => i);
  const { lo, hi } = frame ?? meshFrame(P, I);
  const ctr = [0, 1, 2].map((k) => (lo[k] + hi[k]) / 2), size = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2], 1e-9);
  const sc = 16000 / Math.max((hi[0] - lo[0]) / 1.44, (hi[1] - lo[1]) / 2, 1e-9);
  const q = (c, k) => Math.max(-32767, Math.min(32767, Math.round((c - ctr[k]) * sc)));
  const merge = (cells) => {  // corners on a grid of `cells` along the longest side (Infinity: the same quantized corner); flat and twice-met triangles go
    const map = new Map(), sum = [], tris = [], seen = new Set(), src = [];
    const at = (vi) => {
      const x = P[vi * 3], y = P[vi * 3 + 1], z = P[vi * 3 + 2];
      const key = cells === Infinity ? ((q(x, 0) + 32768) * 65536 + q(y, 1) + 32768) * 65536 + q(z, 2) + 32768 : (Math.floor((x - lo[0]) / size * cells) * 8192 + Math.floor((y - lo[1]) / size * cells)) * 8192 + Math.floor((z - lo[2]) / size * cells);
      let n = map.get(key);
      if (n === undefined) { n = sum.length / 4; map.set(key, n); sum.push(0, 0, 0, 0); }
      sum[n * 4] += x; sum[n * 4 + 1] += y; sum[n * 4 + 2] += z; sum[n * 4 + 3]++;
      return n;
    };
    const vid = new Map(), node = (vi) => { let n = vid.get(vi); if (n === undefined) { n = at(vi); vid.set(vi, n); } return n; };
    for (let i = 0; i + 2 < I.length; i += 3) {
      const a = node(I[i]), b = node(I[i + 1]), c = node(I[i + 2]);
      if (a === b || b === c || a === c) continue;
      const s3 = [a, b, c].sort((u, w) => u - w), key = (s3[0] * 4194304 + s3[1]) * 4194304 + s3[2];
      if (cells !== Infinity) { if (seen.has(key)) continue; seen.add(key); }
      tris.push(a, b, c); src.push(i / 3);
    }
    return { sum, tris, src };
  };
  // sketch (0.79, Fred: "an even simpler model at first, so there's almost never a no-model screen"): corners on a
  // coarse grid, the cells fewer until about `target` triangles; a rough shape in tens of milliseconds, where the
  // edge collapses below took 0.6-2.8 s on B-spline's pieces and stalled near 2 700 triangles
  if (sketch) {
    let cells = 24, m = merge(cells);
    while (m.tris.length / 3 > target * 1.3 && cells > 3) { cells = Math.max(3, Math.floor(cells * Math.sqrt(target / (m.tris.length / 3)))); m = merge(cells); }
    return pack(m);
  }
  let m = merge(Infinity);
  // 0.76 (Fred: "il y a des trous dans le cadre", "l'arriere est aussi moins complexe plus lisse"): edge collapses
  // that cost the least shape go first, so flat backs, walls and frame faces keep few triangles and the relief
  // the rest; a collapse that would turn a face over is refused. The grid clustering before it streaked tall walls
  if (m.tris.length / 3 > target || err > 0) m = meshSimplify(m, Math.min(target, m.tris.length / 3), faceColor, err > 0 ? (err * 16000 / sc) ** 2 : Infinity);
  return pack(m);
  function pack(m) {
  const nv0 = m.sum.length / 4, V = new Int16Array(nv0 * 3);
  for (let n = 0; n < nv0; n++) for (let k = 0; k < 3; k++) V[n * 3 + k] = q(m.sum[n * 4 + k] / m.sum[n * 4 + 3], k);
  const nt = m.tris.length / 3, spread = (x) => { x = (x | (x << 8)) & 0x00FF00FF; x = (x | (x << 4)) & 0x0F0F0F0F; x = (x | (x << 2)) & 0x33333333; return (x | (x << 1)) & 0x55555555; };
  const order = Array.from({ length: nt }, (_, i) => i), mort = new Uint32Array(nt);
  for (let i = 0; i < nt; i++) {
    let cx = 0, cy = 0; for (let k = 0; k < 3; k++) { cx += V[m.tris[i * 3 + k] * 3]; cy += V[m.tris[i * 3 + k] * 3 + 1]; }
    const gx = Math.min(1023, Math.max(0, Math.floor((cx / 3 + 32768) / 64))), gy = Math.min(1023, Math.max(0, Math.floor((cy / 3 + 32768) / 64)));
    mort[i] = (spread(gx) | (spread(gy) << 1)) >>> 0;
  }
  order.sort((a, b) => mort[a] - mort[b]);
  const chunked = chunk16 && nv0 > 65536, renum = new Int32Array(nv0).fill(-1), v = [], T = new (nv0 <= 65536 || chunked ? Uint16Array : Uint32Array)(nt * 3);
  let nv = 0, base = 0, t0 = 0, stamp = new Int32Array(nv0).fill(-1);
  const chunks = [];
  order.forEach((ti, j) => {
    if (chunked) {  // a new chunk when this triangle's new corners would pass 65 536 (its corners are copied into it)
      let fresh = 0; for (let k = 0; k < 3; k++) if (stamp[m.tris[ti * 3 + k]] !== chunks.length) fresh++;
      if (nv - base + fresh > 65536) { chunks.push([nv - base, j - t0]); base = nv; t0 = j; }
      for (let k = 0; k < 3; k++) { const o = m.tris[ti * 3 + k]; if (stamp[o] !== chunks.length) { stamp[o] = chunks.length; renum[o] = nv++ - base; v.push(V[o * 3], V[o * 3 + 1], V[o * 3 + 2]); } T[j * 3 + k] = renum[o]; }
      return;
    }
    for (let k = 0; k < 3; k++) { const o = m.tris[ti * 3 + k]; if (renum[o] < 0) { renum[o] = nv++; v.push(V[o * 3], V[o * 3 + 1], V[o * 3 + 2]); } T[j * 3 + k] = renum[o]; }
  });
  const out = { v: Int16Array.from(v), t: T, nv, nt };
  if (chunked) { chunks.push([nv - base, nt - t0]); out.chunks = chunks; }
  if (faceColor) { out.c = new Uint8Array(nt); order.forEach((ti, j) => { out.c[j] = faceColor[m.src[ti]] ?? 0; }); }
  return out;
  }
}

// zoomCut (0.73, moved out 0.75): what one view shows of the piece, half again each way, as a level in the piece's
// own frame; box: the model's [w, h] on the board. Runs in the cutting worker (or here without one)
function zoomWin(P, frame, pose, box) {  // which corners one view sees, half again each way, as the board turns the piece
  const nP0 = Math.floor(P.length / 3);
  const lo = frame.lo, hi = frame.hi, ctr = [0, 1, 2].map((k) => (lo[k] + hi[k]) / 2);
  const sc = 16000 / Math.max((hi[0] - lo[0]) / 1.44, (hi[1] - lo[1]) / 2, 1e-9);
  const yaw = pose.yaw * Math.PI / 180, pitch = pose.pitch * Math.PI / 180, cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  const [bw, bh] = box;
  const s = Math.min(bw / 1.44, bh / 2) * 0.96 * pose.zoom, hx = bw * 0.5 / s * 1.5, hy = bh * 0.5 / s * 1.5;  // the window seen, half again
  const win = [pose.x - hx, pose.y - hy, pose.x + hx, pose.y + hy];
  const inWin = new Uint8Array(nP0);
  for (let i = 0; i < nP0; i++) {  // as the board turns it: yaw, then pitch (Mesh3D)
    const x = (P[i * 3] - ctr[0]) * sc / 16000, y = (P[i * 3 + 1] - ctr[1]) * sc / 16000, z = (P[i * 3 + 2] - ctr[2]) * sc / 16000;
    const x1 = x * cy + z * sy, z1 = -x * sy + z * cy, y2 = y * cp - z1 * sp;
    inWin[i] = x1 >= win[0] && x1 <= win[2] && y2 >= win[1] && y2 <= win[3] ? 1 : 0;
  }
  return { inWin, win, s, sc };
}
// the part of the piece one zoomed view sees, for an app that makes it finer (o.zoomMesh, 0.80 client): the box of the
// input's corners in the window (piece units) and the size of a board pixel there (piece units)
function zoomRegion(P, frame, pose, box) {
  const { inWin, s, sc } = zoomWin(P, frame, pose, box), lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < inWin.length; i++) if (inWin[i]) for (let k = 0; k < 3; k++) { const v = P[i * 3 + k]; if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v; }
  return lo[0] === Infinity ? null : { lo, hi, pixel: 16000 / (sc * s) };
}
export function zoomCut(P, I, FC, frame, pose, box, budget, chunk16, errPx = 0) {
  const nP0 = Math.floor(P.length / 3); I = I ?? Uint32Array.from({ length: nP0 - nP0 % 3 }, (_, i) => i);
  const { inWin, win, s } = zoomWin(P, frame, pose, box);
  const keep = [], fc = [];
  for (let t = 0; t + 2 < I.length; t += 3) if (inWin[I[t]] || inWin[I[t + 1]] || inWin[I[t + 2]]) { keep.push(I[t], I[t + 1], I[t + 2]); if (FC) fc.push(FC[t / 3]); }
  if (!keep.length) return null;
  const L = meshLevel(P, Uint32Array.from(keep), budget, FC ? fc : null, frame, chunk16, errPx / s);
  L.win = win.map((v) => Math.round(v * 1e4) / 1e4);
  return L;
}

// lightPart (0.76, Fred: "et si le grossier n'avait juste pas de cadre", "et pas d'epaisseur non plus"): the
// triangles an app's lightMask keeps (one flag a triangle of the input), with their colours, for the light level
export function lightPart(P, I, FC, mask) {
  const nP = Math.floor(P.length / 3); I = I ?? Uint32Array.from({ length: nP - nP % 3 }, (_, i) => i);
  if (!mask) return { I, FC };
  const keep = [], fc = [];
  for (let t = 0; t + 2 < I.length; t += 3) if (mask[t / 3]) { keep.push(I[t], I[t + 1], I[t + 2]); if (FC) fc.push(FC[t / 3]); }
  return keep.length ? { I: Uint32Array.from(keep), FC: FC ? fc : null } : { I, FC };
}

// The cutting (0.75, B-spline: cutting the levels on the page froze it 0.8-3 s): in a worker made from these very
// functions, so the page keeps running; where a worker can't start (Node, a strict CSP), here, as before.
// cutter.level(id, src | null, target, chunk16, err) and cutter.zoom(id, pose, box, budget, chunk16, errPx) -> Promise<level>
export function makeCutter() {
  let w = null, n = 0;
  const wait = new Map(), local = new Map();
  try {
    if (typeof Worker !== 'undefined' && typeof Blob !== 'undefined' && typeof URL?.createObjectURL === 'function') {
      const code = [meshFrame, meshSimplify, meshLevel, zoomWin, zoomRegion, zoomCut, lightPart].map(String).join('\n') + `
const src = new Map();
onmessage = (e) => {
  const q = e.data;
  try {
    if (q.src) src.set(q.id, { ...q.src, frame: meshFrame(q.src.P, q.src.I), part: q.src.mask ? lightPart(q.src.P, q.src.I, q.src.FC, q.src.mask) : null });
    const s = src.get(q.id);
    const r = !s ? null : q.op === 'region' ? zoomRegion(s.P, s.frame, q.pose, q.box) : q.op === 'zoom' ? (q.fine ? zoomCut(q.fine.P, q.fine.I, q.fine.FC, s.frame, q.pose, q.box, q.budget, q.chunk16, q.errPx) : zoomCut(s.P, s.I, s.FC, s.frame, q.pose, q.box, q.budget, q.chunk16, q.errPx)) : q.masked && s.part ? meshLevel(s.P, s.part.I, q.target, s.part.FC, s.frame, q.chunk16, q.err, q.sketch) : meshLevel(s.P, s.I, q.target, s.FC, s.frame, q.chunk16, q.err, q.sketch);
    postMessage({ n: q.n, r }, r?.v ? [r.v.buffer, r.t.buffer, ...(r.c ? [r.c.buffer] : [])] : []);
  } catch (err) { postMessage({ n: q.n, err: String(err) }); }
};`;
      w = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
      w.onmessage = (e) => { const p = wait.get(e.data.n); wait.delete(e.data.n); if (p) e.data.err ? p.reject(new Error(e.data.err)) : p.resolve(e.data.r); };
      w.onerror = (e) => { console.warn('espPanel: the cutting worker failed; cutting here', e.message ?? e); w = null; for (const p of wait.values()) p.reject(new Error('worker')); wait.clear(); };
    }
  } catch (e) { w = null; }
  const ask = (q) => new Promise((resolve, reject) => { q.n = ++n; wait.set(q.n, { resolve, reject }); w.postMessage(q); });
  const here = (id, src) => { if (src) local.set(id, { ...src, frame: meshFrame(src.P, src.I), part: src.mask ? lightPart(src.P, src.I, src.FC, src.mask) : null }); return local.get(id); };
  return {
    async level(id, src, target, chunk16, err = 0, masked = false, sketch = false) {
      if (w) { try { return await ask({ op: 'level', id, src, target, chunk16, err, masked, sketch }); } catch (e) { if (w) throw e; } }
      const s = here(id, src); await new Promise((r) => setTimeout(r, 0)); if (!s) return null;
      return masked && s.part ? meshLevel(s.P, s.part.I, target, s.part.FC, s.frame, chunk16, err, sketch) : meshLevel(s.P, s.I, target, s.FC, s.frame, chunk16, err, sketch);
    },
    async zoom(id, pose, box, budget, chunk16, errPx = 0, fine = null) {  // fine: {P, I, FC}, the app's finer mesh of the view
      if (w) { try { return await ask({ op: 'zoom', id, pose, box, budget, chunk16, errPx, fine }); } catch (e) { if (w) throw e; } }
      const s = local.get(id); if (!s) return null;
      return fine ? zoomCut(fine.P, fine.I, fine.FC, s.frame, pose, box, budget, chunk16, errPx) : zoomCut(s.P, s.I, s.FC, s.frame, pose, box, budget, chunk16, errPx);
    },
    async region(id, pose, box) {
      if (w) { try { return await ask({ op: 'region', id, pose, box }); } catch (e) { if (w) throw e; } }
      const s = local.get(id); return s ? zoomRegion(s.P, s.frame, pose, box) : null;
    },
  };
}

export function createPanelLink(opts) {
  const app = opts.app;
  // panels: a list, or a function giving the current list (an app whose panes bring their own panels)
  const panelsNow = () => { try { return (typeof opts.panels === 'function' ? opts.panels() : opts.panels) ?? []; } catch (e) { console.error('espPanel: panels()', e); return []; } };
  // no storage given: kept in memory for this page's life (placements, the page in front still work)
  const mem = new Map();
  const storage = opts.storage ?? { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)) };
  const safe = (fn) => (...a) => { try { return fn?.(...a); } catch (e) { console.error('espPanel: app callback failed', e); } };
  const onEvent = safe(opts.onEvent), onLayoutChange = safe(opts.onLayoutChange), onStatusCb = safe(opts.onStatus);
  const key = (k) => `espPanel.${app.id}.${k}`;
  const load = (k, d) => { try { return storage?.getItem(key(k)) ?? d; } catch (e) { report(`storage read failed: ${e.message}`); return d; } };
  const save = (k, v) => { try { storage?.setItem(key(k), v); } catch (e) { console.warn('espPanel: storage', e); } };

  let state = 'off';         // off | connecting | linked | lost | version
  let transport = null;      // { kind, send(text): Promise, close() }
  let helloOwed = false;  // this app said hello on this link and waits for the board's (0.86)
  // Stop / destroy count (Sketch Studio: a Stop during the USB probe, ~1.7 s in a headless browser, still went on to
  // Wi-Fi and said hello): each connect remembers it, and a probe or open that comes back after a Stop goes no further
  let stopN = 0;
  // the board's physical keys (0.88 client, SPEC 5.2 'key'): {1: fn | null, 2: fn | null}; a key with a function gets an
  // (invisible) key widget on every page and its press / hold runs the function; null: the board's own default
  let keyFns = {};
  let boardUpd = null;  // the board updating itself: its share (0-100), shown in the visible words (phones have no tooltips)
  let side = null, sideChain = Promise.resolve(), sideRetry = 0;  // the side link for big parts (0.82, openSide)
  let device = null;         // the device's hello
  let rev = 0;
  const values = {};         // every value the app has set: resent after each layout
  // a set entry is a bare value or {value, options, label, ...} (SPEC 4.4). The cache keeps each id as an
  // object and merges field by field, so a set that carries only some fields (new options, no value) never
  // drops the value the board shows (HeightMap's ESP5 test, 2026-12-21)
  const asEntry = (x) => (x !== null && typeof x === 'object' && !Array.isArray(x) ? x : { value: x });
  const mergeInto = (into, vals) => { for (const [id, o] of Object.entries(vals)) into[id] = { ...(id in into ? asEntry(into[id]) : {}), ...asEntry(o) }; };
  const iconSrc = new Map(); // icon id -> svg (tinted a4), or {thumb} (a colour thumbnail)
  const iconIdOf = new Map(); // svg -> icon id
  let onDevice = new Set();  // panel ids shown on the device now
  let offScreen = new Set();  // of those, the ones that left the screen (all of them, unless a boardSettings type keeps one)
  let styled = false;
  function hideStyle() {  // one rule for every app: an element on the board is not shown on screen
    if (styled || typeof document === 'undefined') return;
    styled = true;
    const st = document.createElement('style');
    st.dataset.espPanel = '';
    st.textContent = '[data-esp-placed="device"]{display:none !important}';
    document.head.append(st);
  }
  const knownPanels = new Map(); // every panel seen, so one that went away can still be shown again
  let lastRx = 0, lastTx = 0, pingN = 0, helloTimer = 0;
  let rxBuf = '';
  let want = false;          // the user turned it on: keep reconnecting
  let bleDev = null, retry = 0, retryTimer = 0;
  let chain = Promise.resolve();
  let pendingSet = null, refreshQueued = false;
  const imgBox = new Map();  // image widget id -> [w, h] (the device's "sizes")
  const imgQ = new Map();    // image widget id -> { busy, next: {source, o, resolve}, timer }

  // a problem worth telling the app about, without changing the link state (never a silent catch)
  function report(message) { onStatusCb({ state, message, device: device?.device ?? null, transport: transport?.kind ?? null }); }

  const msgListeners = new Set(); // the connect controls keep the last message to show it
  // ---- the connect controls' and toast's look: ONE stylesheet, every rule inside :where() (no weight),
  // so an app's own CSS on the .esp-connect* / .esp-toast classes wins without !important. The state
  // colours are CSS variables: --esp-ok (linked), --esp-wait (connecting, retrying), --esp-off (off,
  // taken), --esp-bad (in use, version); --esp-c is the current one. data-state / data-size / data-look
  // are on .esp-connect; data-kind on .esp-toast.
  let connectStyled = false;
  function connectStyle() {
    if (connectStyled || typeof document === 'undefined') return;
    connectStyled = true;
    const st = document.createElement('style');
    st.dataset.espConnect = '';
    st.textContent = `
:where(.esp-connect){display:flex;flex-wrap:wrap;gap:6px;align-items:center;font:inherit;color:inherit;
  --esp-ok:#2ecc71;--esp-wait:#f0a020;--esp-off:#888888;--esp-bad:#e74c3c;--esp-c:var(--esp-off);
  --esp-dot:9px;--esp-pad:2px 8px;--esp-radius:6px;--esp-size:inherit}
:where(.esp-connect-compact){display:inline-flex}
:where(.esp-connect[data-state=linked]){--esp-c:var(--esp-ok)}
:where(.esp-connect[data-state=connecting],.esp-connect[data-state=lost]){--esp-c:var(--esp-wait)}
:where(.esp-connect[data-state=busy],.esp-connect[data-state=version]){--esp-c:var(--esp-bad)}
:where(.esp-connect[data-size=small]){--esp-dot:7px;--esp-pad:1px 6px;--esp-radius:5px;--esp-size:12px}
:where(.esp-connect[data-size=large]){--esp-dot:11px;--esp-pad:5px 12px;--esp-radius:8px;--esp-size:15px}
:where(.esp-connect button){font:inherit;font-size:var(--esp-size);color:inherit;background:transparent;
  border:1px solid currentColor;border-radius:var(--esp-radius);padding:var(--esp-pad);cursor:pointer;
  display:inline-flex;align-items:center;gap:6px;line-height:1.2}
:where(.esp-connect[data-look=soft] .esp-connect-button){background:color-mix(in srgb,var(--esp-c) 18%,transparent);
  border-color:color-mix(in srgb,var(--esp-c) 50%,transparent)}
:where(.esp-connect[data-look=filled] .esp-connect-button){color:#fff;background:var(--esp-c);border-color:var(--esp-c)}
:where(.esp-connect[data-look=plain] button){border-color:transparent}
:where(.esp-connect-dot){display:inline-block;width:var(--esp-dot);height:var(--esp-dot);border-radius:50%;flex:none;background:var(--esp-c)}
:where(.esp-connect-compact[data-look=filled] .esp-connect-dot){background:#fff}
:where(.esp-connect-msg){opacity:.7}
:where(.esp-connect-icon){display:inline-flex}
:where(.esp-settings){display:flex;flex-direction:column;gap:8px;--esp-line:color-mix(in srgb,currentColor 12%,transparent);--esp-fill:color-mix(in srgb,currentColor 6%,transparent)}
:where(.esp-settings-body){display:flex;flex-direction:column;gap:8px}
:where(.esp-settings-label){font-size:.85em;opacity:.7;margin-top:6px}
:where(.esp-settings-sep){margin-top:10px}
:where(.esp-settings-tiles){display:grid;grid-template-columns:repeat(auto-fill,minmax(84px,1fr));gap:6px}
:where(.esp-settings-seg){display:flex;gap:2px;padding:2px;border-radius:9px;background:var(--esp-fill)}
:where(.esp-settings-tile){font:inherit;font-size:.9em;color:inherit;background:transparent;border:0;border-radius:7px;padding:6px 8px;cursor:pointer;flex:1 1 0;min-width:0;text-align:center;
  white-space:normal;line-height:1.2;overflow-wrap:break-word}
:where(.esp-settings-tile:hover){background:var(--esp-fill)}
:where(.esp-settings-tile.on){background:var(--esp-menu-bg,Canvas);box-shadow:0 1px 2px rgba(0,0,0,.25);font-weight:600}
:where(.esp-settings-pic){display:inline-flex}
:where(.esp-settings-preview){display:flex;justify-content:center;padding:4px 8px;border-radius:10px;background:var(--esp-fill)}
:where(.esp-settings-preview svg){max-width:100%;height:auto}
:where(.esp-settings-swap){font:inherit;font-size:.92em;font-weight:600;color:inherit;background:var(--esp-fill);border:1px solid var(--esp-line);border-radius:9px;min-height:36px;padding:6px 10px;cursor:pointer;width:100%}
:where(.esp-settings-swap:hover){background:var(--esp-line)}
:where(.esp-settings-swap:disabled){opacity:.45;cursor:default}
:where(.esp-settings-note){font-size:.8em;opacity:.65}
:where(.esp-settings-fold){border:1px solid var(--esp-line);border-radius:9px;padding:0 10px}
:where(.esp-settings-fold summary){list-style:none;cursor:pointer;display:flex;justify-content:space-between;align-items:center;min-height:34px;font-size:.92em}
:where(.esp-settings-fold summary::-webkit-details-marker){display:none}
:where(.esp-settings-chev){width:7px;height:7px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(45deg);opacity:.5;margin:0 4px 3px 0;transition:transform .15s}
:where(.esp-settings-fold[open] .esp-settings-chev){transform:rotate(225deg);margin-bottom:-3px}
:where(.esp-settings-fold[open]){padding-bottom:10px}
:where(.esp-settings-types){display:grid;grid-template-columns:1fr auto auto;gap:6px 14px;align-items:center;font-size:.9em}
:where(.esp-settings-head){font-size:.78em;opacity:.6;text-align:center}
:where(.esp-settings-types input){justify-self:center;width:16px;height:16px;margin:0;accent-color:currentColor}
:where(.esp-settings-row){display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:.92em;min-height:32px}
:where(.esp-settings-row select){font:inherit;font-size:.95em;color:inherit;background:var(--esp-fill);border:1px solid var(--esp-line);border-radius:7px;padding:4px 8px;min-height:30px;max-width:55%}
:where(.esp-connect-icon svg){display:block}
:where(.esp-menu){position:fixed;z-index:2147483646;width:340px;max-width:calc(100vw - 16px);box-sizing:border-box;overflow:auto;
  background:var(--esp-menu-bg,#fff);color:var(--esp-menu-fg,#222);border:1px solid color-mix(in srgb,currentColor 14%,transparent);
  border-radius:14px;box-shadow:0 1px 2px rgba(0,0,0,.12),0 12px 32px rgba(0,0,0,.22);padding:16px;font-size:13px;line-height:1.4;
  display:flex;flex-direction:column;gap:14px;
  --esp-ok:#22a55a;--esp-wait:#e0951a;--esp-off:#8a8f98;--esp-bad:#d9483b;--esp-c:var(--esp-off);
  --esp-line:color-mix(in srgb,currentColor 12%,transparent);--esp-fill:color-mix(in srgb,currentColor 6%,transparent)}
:where(.esp-menu:focus){outline:none}
:where(.esp-menu,.esp-menu-back){inset:auto;margin:0;height:auto}
:where(.esp-menu[data-state=linked]){--esp-c:var(--esp-ok)}
:where(.esp-menu[data-state=connecting],.esp-menu[data-state=lost]){--esp-c:var(--esp-wait)}
:where(.esp-menu[data-state=busy],.esp-menu[data-state=version]){--esp-c:var(--esp-bad)}
:where(.esp-menu-sheet){left:0;right:0;bottom:0;width:auto;max-width:none;max-height:85vh;border-radius:18px 18px 0 0;padding:10px 20px 24px;border-bottom:0}
:where(.esp-menu-back){position:fixed;inset:0;width:auto;height:auto;border:0;padding:0;background:rgba(0,0,0,.4);z-index:2147483645}
:where(.esp-menu-grab){width:36px;height:4px;border-radius:2px;background:var(--esp-line);margin:0 auto -6px}
:where(.esp-menu-head){display:flex;align-items:center;gap:12px}
:where(.esp-menu-txt){flex:1;min-width:0}
:where(.esp-menu-ic){width:36px;height:36px;border-radius:10px;display:grid;place-items:center;flex:none;color:var(--esp-c);background:color-mix(in srgb,var(--esp-c) 14%,transparent)}
:where(.esp-menu-ic svg){display:block}
:where(.esp-menu-title){font-weight:600;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
:where(.esp-menu-sub){font-size:12px;opacity:.6;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
:where(.esp-menu button){font:inherit;color:inherit;cursor:pointer}
:where(.esp-menu-act){flex:none;font-size:12px;font-weight:500;background:transparent;border:1px solid var(--esp-line);border-radius:8px;padding:5px 10px}
:where(.esp-menu-act:hover){background:var(--esp-fill)}
:where(.esp-menu-danger){color:var(--esp-bad);border-color:color-mix(in srgb,var(--esp-bad) 35%,transparent)}
:where(.esp-menu-danger:hover){background:color-mix(in srgb,var(--esp-bad) 10%,transparent)}
:where(.esp-menu-primary){width:100%;min-height:36px;font-weight:600;font-size:13px;border:0;border-radius:9px;margin-top:12px;
  background:var(--esp-menu-fg,#222);color:var(--esp-menu-bg,#fff)}
:where(.esp-menu-primary:hover){opacity:.9}
:where(.esp-menu-alts){display:flex;align-items:center;gap:4px;justify-content:center;margin-top:6px;font-size:12px}
:where(.esp-menu-alts:not(:has(.esp-menu-or))){justify-content:flex-end;margin-top:4px}
:where(.esp-menu-or){opacity:.55;margin-right:2px}
:where(.esp-menu-link){background:transparent;border:0;padding:3px 6px;border-radius:6px;font-size:12px;font-weight:500;text-decoration:underline;text-underline-offset:2px;text-decoration-color:var(--esp-line)}
:where(.esp-menu-link:hover){background:var(--esp-fill)}
:where(.esp-menu-sec){border-top:1px solid var(--esp-line);padding-top:14px;display:flex;flex-direction:column;gap:8px}
:where(.esp-menu-lab){font-size:11px;font-weight:600;letter-spacing:.07em;text-transform:uppercase;opacity:.55}
:where(.esp-menu-row){display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:30px}
:where(.esp-menu-seg){display:inline-flex;padding:2px;border-radius:8px;background:var(--esp-fill);flex:none}
:where(.esp-menu-seg button){font-size:12px;background:transparent;border:0;border-radius:6px;padding:4px 10px}
:where(.esp-menu-seg button[aria-pressed=true]){background:var(--esp-menu-bg,#fff);box-shadow:0 1px 2px rgba(0,0,0,.25);font-weight:600}
:where(.esp-menu-more){background:transparent;border:0;border-top:1px solid var(--esp-line);margin:0 -16px -4px;padding:12px 16px 0;text-align:left;
  font-size:13px;font-weight:500;display:flex;justify-content:space-between;align-items:center}
:where(.esp-menu-more)::after{content:"›";font-size:16px;opacity:.5}
:where(.esp-menu .esp-settings-connect){display:none}
:where(.esp-menu .esp-settings){gap:8px}
:where(.esp-menu .esp-settings-label){font-size:11px;font-weight:600;letter-spacing:.07em;text-transform:uppercase;opacity:.55;margin:0}
:where(.esp-menu .esp-settings-sep){margin-top:8px}
:where(.esp-toast){position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483647;
  background:#222;color:#fff;padding:8px 14px;border-radius:8px;font:inherit;font-size:14px;
  box-shadow:0 2px 10px rgba(0,0,0,.35);opacity:0;transition:opacity .2s;pointer-events:none;
  border-left:4px solid var(--esp-toast-c,#888888)}
:where(.esp-toast[data-kind=ok]){--esp-toast-c:#2ecc71}
:where(.esp-toast[data-kind=warn]){--esp-toast-c:#f0a020}
:where(.esp-toast[data-shown]){opacity:1}`;
    st.textContent += menuWeight(st.textContent);
    document.head.prepend(st);  // first in <head>: the app's own sheets come after it
  }

  // A short note after a connect the user asked for ("Board connected" / "Took the board from X": kind
  // 'ok') and when another app takes it ("X took the board": kind 'info'). opts.toast: false = none,
  // a function(text, kind) = the app's own toast (kind 'ok' | 'info' | 'warn', to colour it); else a
  // small one of ours (bottom centre, the app's font, gone after 3 s).
  function toast(text, kind = 'info') {
    if (opts.toast === false) return;
    if (typeof opts.toast === 'function') { safe(opts.toast)(text, kind); return; }
    if (typeof document === 'undefined' || !document.body) return;
    connectStyle();
    const t = document.createElement('div');
    t.className = 'esp-toast';
    t.dataset.kind = kind;
    t.textContent = text;
    document.body.append(t);
    requestAnimationFrame(() => { t.dataset.shown = ''; });
    setTimeout(() => { delete t.dataset.shown; setTimeout(() => t.remove(), 300); }, 3000);
  }
  function status(s, message = '') {
    state = s;
    for (const f of msgListeners) f(message);
    if (s !== 'off' && s !== 'lost') awayCheck.seen = true; // it answered (or is answering): it is on
    redrawControls();
    awayKick();
    onStatusCb({ state: s, message, device: device?.device ?? null, transport: transport?.kind ?? null, side: side?.kind ?? null });
  }

  // ---- sending ----
  function sendNow(obj) {
    if (!transport) return chain;
    const text = JSON.stringify(obj) + '\n';
    lastTx = Date.now();
    const t = transport;
    chain = chain.then(() => t.send(text)).catch((e) => { console.warn('espPanel: send failed', e); });
    return chain;
  }
  // the big parts (meshes, pictures) go over the side link when there is one (0.82, see openSide), else the link
  function sendBulk(obj) {
    if (!side) return sendNow(obj);
    const text = JSON.stringify(obj) + '\n', s = side;
    sideChain = sideChain.then(() => s.send(text)).catch((e) => { console.warn('espPanel: send failed (side link)', e); });
    return sideChain;
  }

  // model(id, {positions, indices}, {light, full}) (0.59): a 3D piece for a "model" widget; the board turns it
  // under a finger, zooms with two, and sends "pose" events. positions: x y z flat (a three.js
  // BufferGeometry's position array; indices: its index, or none). The board shows x right, y up, z toward
  // the viewer: a relief lying in x y with its height in z faces you. Two levels go, light first: `light`
  // triangles (default 5000), shown while the full one is on its way (and under a finger with turn "smooth"),
  // then `full` (default: all of it, Bluetooth too: ~11 KB/s, a 1 MB piece in about a minute and a half). Send it once; again only when the piece
  // changes (a new layout keeps it). A newer call stops an older one still sending. Resolves with the board's
  // "meshed" answer for the full level, or null.
  const modelTok = new Map(), meshWait = new Map();
  // zoom detail (0.73, Fred: "3 et 4x pour quand on zoom"): model() keeps the app's mesh; when the piece comes to
  // rest zoomed in (pose final, zoom >= 1.5), the part seen, with a margin, goes to the board as the "zoom"
  // level, cut from that mesh at up to o.zoomTriangles (60 000). Give model() the finest mesh you have (4x).
  const modelSrc = new Map(), modelBox = new Map(), zoomTok = new Map();
  const cutter = makeCutter();
  async function zoomDetail(id, pose) {
    const src = modelSrc.get(id);
    if (!src || !fwAtLeast('0.73') || state !== 'linked' || !(pose.zoom >= 1.5)) return;
    const tok = (zoomTok.get(id) ?? 0) + 1; zoomTok.set(id, tok);
    await new Promise((r) => setTimeout(r, 400));  // the finger may come back
    if (zoomTok.get(id) !== tok || src.busy) return;
    let L = null, fine = null;
    const box = modelBox.get(id) ?? [240, 240];
    // finer than the piece (0.80 client, Fred: "16 is fine, I just want more detail"): the app makes the part the view
    // sees again, finer (o.zoomMesh(region) -> {positions, indices, faceColor} | null, in the piece's units, colours
    // as indices into the same colours); region: {lo, hi} the box seen, pixel: the size of a board pixel there
    if (src.zoomMesh) {
      try {
        const region = await cutter.region(id, pose, box);
        const m = region && zoomTok.get(id) === tok ? await src.zoomMesh({ ...region, pose: { yaw: pose.yaw, pitch: pose.pitch, zoom: pose.zoom, x: pose.x, y: pose.y } }) : null;
        if (m) fine = { P: m.positions ?? m.position ?? m, I: m.indices ?? m.index ?? null, FC: src.FC ? (m.faceColor ?? null) : null };
      } catch (e) { console.warn('espPanel: the app\'s zoomMesh', e); }
      if (zoomTok.get(id) !== tok) return;
    }
    try { L = await cutter.zoom(id, pose, box, src.budget, fwAtLeast('0.75'), src.errPx, fine); } catch (e) { console.warn('espPanel: zoom cut', e); }
    if (!L || zoomTok.get(id) !== tok) return;
    const head = { nv: L.nv, nt: L.nt, ix: L.t.BYTES_PER_ELEMENT, ...(L.chunks ? { chunks: L.chunks } : {}), ...(src.key ? { key: src.key } : {}), ...(L.c ? { fc: true, pal: src.pal } : {}),
      view: { yaw: pose.yaw, pitch: pose.pitch, zoom: pose.zoom, x: pose.x, y: pose.y }, win: L.win };
    await sendLevel(id, 'zoom', L, head, () => zoomTok.get(id) === tok && state === 'linked');
  }
  async function sendLevel(id, level, L, head, live) {  // one level in parts; false if cut short
    const max = device?.max ?? 15360;
    const bytes = new Uint8Array(L.v.byteLength + L.t.byteLength + (L.c ? L.c.length : 0));
    bytes.set(new Uint8Array(L.v.buffer, L.v.byteOffset, L.v.byteLength), 0);
    bytes.set(new Uint8Array(L.t.buffer, L.t.byteOffset, L.t.byteLength), L.v.byteLength);
    if (L.c) bytes.set(L.c, L.v.byteLength + L.t.byteLength);
    // the first part also carries the level's head (nv, nt, key, colours, a zoom level's view and window), so
    // it gets that much less data: a first part over hello.max was dropped by the board (bad-mesh after)
    const stepFor = (extra) => Math.max(3, Math.floor((max - 160 - id.length - extra) * 3 / 4 / 3) * 3);
    for (let i = 0; i < bytes.length;) {
      if (!live()) return false;
      const step = stepFor(i === 0 ? JSON.stringify(head).length : 0);
      let bin = ''; const part = bytes.subarray(i, i + step);
      for (let j = 0; j < part.length; j += 0x8000) bin += String.fromCharCode(...part.subarray(j, j + 0x8000));
      await sendBulk({ t: 'mesh', id, level, ...(i === 0 ? head : {}), data: btoa(bin), ...(i + step < bytes.length ? { more: true } : {}) });
      i += step;
    }
    return true;
  }
  let bleSlow = false;  // Bluetooth: answered writes only (after a garbled message, 0.62)
  // o.key (Palette 0.65): the app's content key for this piece (a hash of positions and indices, plus
  // colours later). The board keeps each app's last pieces with their keys over a reload, another app, a
  // dropped link (link.kept lists them after hello); a call with the same key then shows the kept piece at
  // once, nothing sent ({have: true} in the answer).
  const keptOnBoard = {};
  const fwAtLeast = (v) => { const a = String(device?.device?.fw ?? '0').split('.').map(Number), b = v.split('.').map(Number); for (let i = 0; i < Math.max(a.length, b.length); i++) { if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0); } return true; };
  // Install a version over Bluetooth (0.78, SPEC 8.5) or the board's USB cable (0.81): bin is the app image (an ArrayBuffer, firmware.bin), with its
  // sha256 (64 hex) and version. The board asks on its screen first; the person next to it says yes there. Parts of
  // 16 KB, each answered before the next. Resolves {done: true} (the board restarts into it), or throws (Cancel on
  // the board, Stop, a link that dropped, a wrong image): the running version stays as it was.
  let otaWait = null;
  async function installFirmware(bin, { sha256, version = '', onProgress } = {}) {
    const usb = transport?.kind === 'usb';  // the board's USB cable too (0.81): someone is at the board either way
    if (state !== 'linked' || !(usb || transport?.kind === 'bluetooth')) throw new Error('installing needs the board linked over Bluetooth or USB');
    if (!fwAtLeast(usb ? '0.81' : '0.78')) throw new Error(`this board installs over ${usb ? 'USB from 0.81' : 'Bluetooth from 0.78'} on: let it update over Wi-Fi once first`);
    if (otaWait) throw new Error('an install is on its way');
    const bytes = new Uint8Array(bin), PART = 16384;
    const next = (ms) => new Promise((ok, no) => {
      const t = setTimeout(() => { otaWait = null; no(new Error('the board did not answer')); }, ms);
      otaWait = (m) => { clearTimeout(t); otaWait = null; if (m.t === 'error') no(new Error(m.msg ?? m.code)); else if (m.no) no(new Error('cancelled on the board')); else ok(m); };
    });
    const b64 = (u) => { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
    try {
      let w = next(120000);  // the person answers on the board: 2 min
      onProgress?.({ phase: 'asking', got: 0, size: bytes.length });
      sendNow({ t: 'ota', size: bytes.length, sha256: String(sha256 ?? '').toLowerCase(), version: String(version) });
      await w;
      for (let at = 0; at < bytes.length; at += PART) {
        const end = Math.min(bytes.length, at + PART);
        w = next(20000);
        sendNow({ t: 'otapart', data: b64(bytes.subarray(at, end)), more: end < bytes.length });
        const m = await w;
        onProgress?.({ phase: m.done ? 'done' : 'sending', got: end, size: bytes.length });
        if (m.done) return { done: true };
      }
      throw new Error('the board did not finish the install');
    } finally { otaWait = null; }
  }
  async function model(id, mesh, o = {}) {
    if (state !== 'linked') return null;
    const tok = (modelTok.get(id) ?? 0) + 1; modelTok.set(id, tok);
    const key = o.key ? String(o.key).slice(0, 64) : '';
    if (key && fwAtLeast('0.65')) {
      const asked = new Promise((resolve) => meshWait.set(`${id}:have`, resolve));
      await sendBulk({ t: 'mesh', id, key, use: true });
      const have = await Promise.race([asked, new Promise((r) => setTimeout(() => r(null), 5000))]);
      meshWait.delete(`${id}:have`);
      if (have?.have) { keptOnBoard[id] = key; return have; }
      if (modelTok.get(id) !== tok || state !== 'linked') return null;
    }
    // levels: light (first, quick), full, and since 0.72 fine (Fred: "3 version"): with a board on 0.72+ and an input
    // finer than full (100 000 triangles unless o.full says), the whole input goes last as "fine", drawn when the
    // piece is still. Older boards: full is the whole piece (Fred, 0.63), Bluetooth too
    const three = fwAtLeast('0.72');
    const full = o.full ?? (three ? 100000 : Infinity), light = Math.min(o.light ?? 5000, full), fine = three ? Math.min(o.fine ?? 0, 250000) : 0;  // fine: none by default from 0.76 (Fred: "2 min c'est enorme", the zoom detail shows the close-ups); o.fine asks for one; a level is at most 4 MB on the board
    const P = mesh.positions ?? mesh.position ?? mesh, I = mesh.indices ?? mesh.index ?? null;
    // colours (0.67): o.colors (or mesh.colors), up to 256 '#rrggbb' (or 0xrrggbb), and o.faceColor (or
    // mesh.faceColor), one index into them for each triangle of the input. Put them in the key too.
    const colors = o.colors ?? mesh.colors ?? null, FC = colors ? (o.faceColor ?? mesh.faceColor ?? null) : null;
    const pal = colors && FC ? colors.slice(0, 256).map((c) => { const n = typeof c === 'number' ? c : parseInt(String(c).replace('#', ''), 16) || 0; return ((n >> 19 & 31) << 11) | ((n >> 10 & 63) << 5) | (n >> 3 & 31); }) : null;
    // cut in the worker (0.75), each level while the one before goes out; over 65 536 corners in 2-byte chunks (0.75)
    // o.lightMask (or mesh.lightMask, 0.76): one flag a triangle of the input, true for those the light level shows: a
    // relief's face alone, say, without its frame, walls and back, which come with the full level
    const lightMask = o.lightMask ?? mesh.lightMask ?? null;
    const FCx = pal ? FC : null, chunk16 = fwAtLeast('0.75'), nIn = I ? Math.floor(I.length / 3) : Math.floor(P.length / 9);
    const src = { P, I, FC: FCx, pal, key, budget: o.zoomTriangles ?? 30000, busy: true, zoomMesh: typeof o.zoomMesh === 'function' ? o.zoomMesh : null };  // 30 000 from 0.76: ~25 s over Bluetooth (Fred: "Ok")
    modelSrc.set(id, src); zoomTok.set(id, (zoomTok.get(id) ?? 0) + 1);  // a zoom level on its way stops: another piece
    const want = nIn <= light ? [['full', light]] : [['light', light], ['full', full]];
    // a sketch first (0.76, Fred: "instead of no model there could be a very simple one instantly"): about `sketch`
    // triangles as the light level, which the board shows at once and swaps for the real light one when that's whole.
    // From a coarse grid (0.79, Fred: "an even simpler model at first"): 20-50 ms to cut and ~4 KB, where the edge
    // collapses took 0.6-2.8 s and gave ~2 600 broken triangles (~35 KB, 3 s over Bluetooth) on B-spline's pieces
    const sketch = o.sketch ?? 300;
    if (fwAtLeast('0.76') && sketch > 0 && want[0][0] === 'light' && light > sketch * 2) want.unshift(['light', sketch, 'sketch']);
    if (fine > full && nIn > full) want.push(['fine', fine]);
    let sent = false;
    // the full and finer levels stop at errorPx (1) pixel off the input at zoom 1 in the model's box, below their
    // count when the shape allows; light goes by its count. Fred chose 1 px from pictures at 0.25-4 px (frame piece:
    // 128k in, 27k out, ~4 % of pixels a shade off); the zoom level keeps the same pixels at its zoom, so finer
    const box = modelBox.get(id) ?? [240, 280], pxUnit = Math.min(box[0] / 1.44, box[1] / 2) * 0.96, errPx = o.errorPx ?? 1;
    src.errPx = errPx;
    // the sketch takes the whole piece, not lightMask's part: a grid that coarse breaks a relief's face into pieces
    const cut = (t, k) => { const lt = want[k][0] === 'light', sk = want[k][2] === 'sketch', r = cutter.level(id, sent ? null : { P, I, FC: FCx, mask: lightMask }, t, chunk16, lt ? 0 : errPx / pxUnit, lt && !sk, sk); sent = true; return r; };
    let next = cut(want[0][1], 0), prev = null, last = null;
    for (let k = 0; k < want.length; k++) {
      let L;
      try { L = await next; } catch (e) { console.warn('espPanel: cutting the model', e); return null; }
      if (modelTok.get(id) !== tok || state !== 'linked') return null;
      if (k + 1 < want.length) next = cut(want[k + 1][1], k + 1);  // the next level cuts while this one goes
      const level = want[k][0];
      if (!L || (prev && L.nt <= prev.nt)) continue;  // no finer than the one before: not sent
      prev = L;
      const done = new Promise((resolve) => meshWait.set(`${id}:${level}`, resolve));
      const head = { nv: L.nv, nt: L.nt, ix: L.t.BYTES_PER_ELEMENT, ...(L.chunks ? { chunks: L.chunks } : {}), ...(key ? { key } : {}), ...(L.c ? { fc: true, pal } : {}) };
      if (!await sendLevel(id, level, L, head, () => modelTok.get(id) === tok && state === 'linked')) { meshWait.get(`${id}:${level}`)?.(null); return null; }
      last = await Promise.race([done, new Promise((r) => setTimeout(() => r(null), 60000))]);
      meshWait.delete(`${id}:${level}`);
      if (!last) return null;
    }
    src.busy = false;
    return last;
  }

  // heights(id, map, o) (board 0.91; Fred: "les maps de hauteur au lieu d'un modele 3D", "certaines apps ont aussi de
  // la couleur a mapper"): a relief as a height map; the board makes the 3D, its levels and its zoom detail itself.
  //   map: {data, w, h, size: [width, depth, top], base, walls, colors, colorIndex, rgba, mask, empty}
  //     data: w * h heights, row 0 at the top (far): Uint16Array (16 bits), Uint8Array (8 bits): size[2] is the height
  //           of the top value; or Float32Array / numbers: heights in size's unit (size[2] not needed; the bottom of
  //           the span is 0, or the lowest height when one is below 0)
  //     no material (board 0.92; HeightMap's cut-outs, B-spline's outline and window): NaN in float data, or `empty`
  //           (a height that means none), or `mask` (w * h, 0 = none). A triangle is kept when its 3 corners have
  //           material; the board walls the outline and the holes down to the base
  //     size: the map's width and depth (and top), any one unit (default: a point = 1)
  //     base: the slab under the lowest point (default 3 % of the larger side); walls: false for the face alone
  //     colours: colors (up to 256 '#rrggbb' or 0xrrggbb) with colorIndex (w * h, one a point), or rgba (w * h * 4,
  //           an ImageData's data, the same size as the map): cut to 256 colours here
  //   o: {key, light (5000), full (100000), preview (true: a 128-point map first, shown in a second)}
  // A board before 0.91 gets the mesh made here (model()). Resolves with the board's "meshed" answer, or null.
  function hmBits(map) {  // the map as 8 or 16 bits, the height of the top value, and where there is material (or null)
    const d = map.data, sz = map.size ?? [map.w - 1, map.h - 1], n = map.w * map.h;
    let solid = null;
    const none = (i) => { if (!solid) solid = new Uint8Array(n).fill(1); solid[i] = 0; };
    if (map.mask) for (let i = 0; i < n; i++) if (!map.mask[i]) none(i);
    if (map.empty != null) for (let i = 0; i < n; i++) if (d[i] === map.empty) none(i);
    if (d instanceof Uint8Array || d instanceof Uint16Array) return { q: d, bits: d instanceof Uint8Array ? 8 : 16, top: sz[2] ?? 0.1 * Math.max(map.w, map.h), lo: 0, solid };
    for (let i = 0; i < n; i++) if (Number.isNaN(+d[i])) none(i);
    // heights keep their height above 0 (HeightMap: the lowest point above the slab), unless some are below it
    let lo = 0, hi = -Infinity; for (let i = 0; i < n; i++) { if (solid && !solid[i]) continue; const v = +d[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
    const span = hi > lo ? hi - lo : 1, q = new Uint16Array(n);
    for (let i = 0; i < n; i++) q[i] = solid && !solid[i] ? 0 : Math.round((+d[i] - lo) / span * 65535);
    return { q, bits: 16, top: span, lo, solid };
  }
  function hmColours(map) {  // -> {pal: [rgb565], ci: Uint8Array} | null
    const n = map.w * map.h, to565 = (c) => { const v = typeof c === 'number' ? c : parseInt(String(c).replace('#', ''), 16) || 0; return ((v >> 19 & 31) << 11) | ((v >> 10 & 63) << 5) | (v >> 3 & 31); };
    if (map.colors && map.colorIndex) return { pal: map.colors.slice(0, 256).map(to565), ci: Uint8Array.from(map.colorIndex.subarray ? map.colorIndex.subarray(0, n) : map.colorIndex.slice(0, n)) };
    if (!map.rgba) return null;
    const px = map.rgba, cnt = new Uint32Array(4096), sum = new Float64Array(4096 * 3), bin = new Uint16Array(n);
    for (let i = 0; i < n; i++) { const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2], k = (r >> 4) << 8 | (g >> 4) << 4 | (b >> 4); bin[i] = k; cnt[k]++; sum[k * 3] += r; sum[k * 3 + 1] += g; sum[k * 3 + 2] += b; }
    const used = [...cnt.keys()].filter((k) => cnt[k]).sort((a, b) => cnt[b] - cnt[a]), top = used.slice(0, 256);
    const rgb = top.map((k) => [sum[k * 3] / cnt[k], sum[k * 3 + 1] / cnt[k], sum[k * 3 + 2] / cnt[k]]), of = new Int16Array(4096).fill(-1);
    top.forEach((k, i) => { of[k] = i; });
    for (const k of used) if (of[k] < 0) {  // a rarer colour: the nearest kept one
      const c = [sum[k * 3] / cnt[k], sum[k * 3 + 1] / cnt[k], sum[k * 3 + 2] / cnt[k]]; let best = 0, bd = Infinity;
      rgb.forEach((p, i) => { const dd = (p[0] - c[0]) ** 2 + (p[1] - c[1]) ** 2 + (p[2] - c[2]) ** 2; if (dd < bd) { bd = dd; best = i; } }); of[k] = best;
    }
    const ci = new Uint8Array(n); for (let i = 0; i < n; i++) ci[i] = of[bin[i]];
    return { pal: rgb.map(([r, g, b]) => ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3)), ci };
  }
  function hmSmaller(map, most) {  // the map at most `most` points a side (nearest point), for the quick first one
    const f = Math.max(map.w, map.h) / most; if (f <= 1) return map;
    const w = Math.max(2, Math.round(map.w / f)), h = Math.max(2, Math.round(map.h / f)), at = (x, y) => Math.round(y * (map.h - 1) / (h - 1)) * map.w + Math.round(x * (map.w - 1) / (w - 1));
    const pick = (a) => { const o = new a.constructor(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) o[y * w + x] = a[at(x, y)]; return o; };
    return { ...map, w, h, data: pick(map.data), ...(map.colorIndex ? { colorIndex: pick(map.colorIndex) } : {}), ...(map.ci ? { ci: pick(map.ci) } : {}), ...(map.solid ? { solid: pick(map.solid) } : {}) };
  }
  function heightsMesh(map, hb, col) {  // a board before 0.91: the relief's face as a mesh, for model()
    const { w, h } = map, sz = map.size ?? [w - 1, h - 1], P = new Float32Array(w * h * 3), I = new Uint32Array((w - 1) * (h - 1) * 6), dz = hb.top / (hb.bits === 8 ? 255 : 65535);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) { const k = j * w + i; P[k * 3] = i * sz[0] / (w - 1); P[k * 3 + 1] = (h - 1 - j) * sz[1] / (h - 1); P[k * 3 + 2] = hb.q[k] * dz; }
    const fc = col ? new Uint8Array((w - 1) * (h - 1) * 2) : null; let t = 0;
    const S = (k) => !hb.solid || hb.solid[k];  // a triangle with material at its 3 corners
    for (let j = 0; j + 1 < h; j++) for (let i = 0; i + 1 < w; i++) {
      const a = j * w + i, b = a + w;
      for (const tr of [[a, b, a + 1], [a + 1, b, b + 1]]) if (tr.every(S)) { I.set(tr, t * 3); if (fc) fc[t] = col.ci[a]; t++; }
    }
    return { positions: P, indices: I.subarray(0, t * 3), ...(col ? { colors: col.pal.map((c) => ((c >> 11 & 31) << 19) | ((c >> 5 & 63) << 10) | ((c & 31) << 3)), faceColor: fc } : {}) };
  }
  async function heights(id, map, o = {}) {
    if (state !== 'linked') return null;
    if (!(map?.w >= 2 && map?.h >= 2 && map.data?.length >= map.w * map.h)) throw new Error('heights: a map needs w, h (2 or more) and w * h heights in data');
    const hb = hmBits(map), col = hmColours(map);
    if (!fwAtLeast('0.91')) return model(id, heightsMesh(map, hb, col), o);
    const tok = (modelTok.get(id) ?? 0) + 1; modelTok.set(id, tok);
    modelSrc.delete(id); zoomTok.set(id, (zoomTok.get(id) ?? 0) + 1);  // the board makes the zoom level from the map
    const key = o.key ? String(o.key).slice(0, 64) : '';
    const live = () => modelTok.get(id) === tok && state === 'linked';
    if (key) {
      const asked = new Promise((resolve) => meshWait.set(`${id}:have`, resolve));
      await sendBulk({ t: 'mesh', id, key, use: true });
      const have = await Promise.race([asked, new Promise((r) => setTimeout(() => r(null), 5000))]);
      meshWait.delete(`${id}:have`);
      if (have?.have) { keptOnBoard[id] = key; return have; }
      if (!live()) return null;
    }
    const sz = map.size ?? [map.w - 1, map.h - 1];
    if (hb.solid && !fwAtLeast('0.92')) return model(id, heightsMesh(map, hb, col), o);  // a 0.91 board has no mask: the mesh
    const one = async (m, q, ci, k, solid) => {
      const n = m.w * m.h, nh = n * (hb.bits / 8), nm = solid ? Math.ceil(n / 8) : 0, bytes = new Uint8Array(nh + nm + (ci ? n : 0));
      bytes.set(new Uint8Array(q.buffer, q.byteOffset, nh), 0);  // little-endian, as the board reads it
      if (solid) for (let i = 0; i < n; i++) if (solid[i]) bytes[nh + (i >> 3)] |= 1 << (i & 7);  // 1 bit a point, LSB first
      if (ci) bytes.set(ci, nh + nm);
      const head = { w: m.w, h: m.h, bits: hb.bits, size: [sz[0], sz[1], hb.top], ...(solid ? { mask: true } : {}), ...(map.base != null ? { base: map.base } : {}), ...(map.walls === false ? { walls: false } : {}),
        ...(ci ? { fc: true, pal: col.pal } : {}), ...(o.light ? { light: o.light } : {}), ...(o.full ? { full: o.full } : {}), ...(k ? { key: k } : {}) };
      const max = device?.max ?? 15360, done = new Promise((resolve) => meshWait.set(`${id}:full`, resolve));
      for (let i = 0; i < bytes.length;) {
        if (!live()) { meshWait.delete(`${id}:full`); return null; }
        const step = Math.max(3, Math.floor((max - 160 - id.length - (i === 0 ? JSON.stringify(head).length : 0)) * 3 / 4 / 3) * 3);
        let bin = ''; const part = bytes.subarray(i, i + step);
        for (let j = 0; j < part.length; j += 0x8000) bin += String.fromCharCode(...part.subarray(j, j + 0x8000));
        await sendBulk({ t: 'heights', id, ...(i === 0 ? head : {}), data: btoa(bin), ...(i + step < bytes.length ? { more: true } : {}) });
        i += step;
      }
      const r = await Promise.race([done, new Promise((res) => setTimeout(() => res(null), 60000))]);
      meshWait.delete(`${id}:full`);
      return r;
    };
    // the quick one first (Fred: 1024 in 16 bits is ~3 min over Bluetooth): 128 points a side, under a second
    if (o.preview !== false && Math.max(map.w, map.h) > 160) {
      const s = hmSmaller({ ...map, data: hb.q, ci: col?.ci, solid: hb.solid }, 128);
      if (!await one(s, s.data, s.ci ?? null, key ? `${key}~` : '', s.solid ?? null) || !live()) return null;
    }
    return one(map, hb.q, col?.ci ?? null, key, hb.solid);
  }

  // ---- pictures (SPEC 4.8): the app's canvas or render on the device ----
  // image(id, source): source is a canvas, an ImageBitmap, an <img> or a JPEG Blob. It is drawn to fit the
  // device's box (from "sizes"), sent as JPEG in parts no bigger than hello.max, one picture in flight per
  // widget: while one is on its way, a newer one replaces any waiting one (latest wins, never a backlog).
  async function jpegFor(id, source, o) {
    if (source instanceof Blob && !o.refit) return new Uint8Array(await source.arrayBuffer());
    const [bw, bh] = imgBox.get(id) ?? [device?.screen?.w ?? 240, device?.screen?.h ?? 320];
    const bmp = source instanceof Blob ? await createImageBitmap(source) : source;
    const sw = bmp.width, sh = bmp.height;
    const k = o.fit === 'cover' ? Math.max(bw / sw, bh / sh) : Math.min(bw / sw, bh / sh);
    const w = Math.max(1, Math.round(o.fit === 'cover' ? bw : sw * k)), h = Math.max(1, Math.round(o.fit === 'cover' ? bh : sh * k));
    const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
    const g = c.getContext('2d');
    if (o.background) { g.fillStyle = o.background; g.fillRect(0, 0, w, h); }
    g.drawImage(bmp, (w - sw * k) / 2, (h - sh * k) / 2, sw * k, sh * k);
    const q = o.quality ?? 0.8;
    const blob = c.convertToBlob ? await c.convertToBlob({ type: 'image/jpeg', quality: q }) : await new Promise((r) => c.toBlob(r, 'image/jpeg', q));
    return new Uint8Array(await blob.arrayBuffer());
  }
  async function sendPicture(id, jpg) {
    const max = device?.max ?? 15360;
    const idb = new TextEncoder().encode(id);
    const bt = side ?? transport;  // the side link (cloud) when there is one
    if (bt?.sendBin) {  // Wi-Fi, cloud: binary parts [id length][id][more][bytes]
      const step = max - idb.length - 16;
      let c = side ? sideChain : chain;
      for (let i = 0; i < jpg.length; i += step) {
        const part = jpg.subarray(i, i + step), buf = new Uint8Array(2 + idb.length + part.length);
        buf[0] = idb.length; buf.set(idb, 1); buf[1 + idb.length] = i + step < jpg.length ? 1 : 0; buf.set(part, 2 + idb.length);
        lastTx = Date.now();
        c = c.then(() => bt.sendBin(buf)).catch((e) => { console.warn('espPanel: send failed', e); });
      }
      if (bt === side) sideChain = c; else chain = c;
      return c;
    }
    const step = Math.floor((max - 120 - idb.length) * 3 / 4 / 3) * 3;  // Bluetooth: JSON, base64 parts
    for (let i = 0; i < jpg.length; i += step) {
      let bin = ''; const part = jpg.subarray(i, i + step);
      for (let j = 0; j < part.length; j += 0x8000) bin += String.fromCharCode(...part.subarray(j, j + 0x8000));
      sendNow({ t: 'image', id, data: btoa(bin), ...(i + step < jpg.length ? { more: true } : {}) });
    }
    return chain;
  }
  function image(id, source, o = {}) {
    if (state !== 'linked') return Promise.resolve(null);
    const q = imgQ.get(id) ?? { busy: false, next: null, timer: 0 };
    imgQ.set(id, q);
    return new Promise((resolve) => {
      q.next?.resolve(null);  // replaced by a newer picture
      q.next = { source, o, resolve };
      if (!q.busy) imageNext(id);
    });
  }
  async function imageNext(id) {
    const q = imgQ.get(id);
    if (!q?.next || state !== 'linked') { if (q) q.busy = false; return; }
    const job = q.next; q.next = null; q.busy = true; q.job = job;
    try {
      await sendPicture(id, await jpegFor(id, job.source, job.o));
      q.timer = setTimeout(() => imageDone(id, null), 5000);  // no answer: do not stall the preview
    } catch (e) { report(`image ${id}: ${e.message}`); imageDone(id, null); }
  }
  function imageDone(id, shown) {
    const q = imgQ.get(id);
    if (!q?.busy) return;
    clearTimeout(q.timer);
    q.job?.resolve(shown); q.job = null; q.busy = false;
    imageNext(id);
  }

  // ---- the user's skin changes (reassignable: try a look without touching the app's code) ----
  function skinOverride() { try { return JSON.parse(load('skin', '{}')) ?? {}; } catch (e) { report(`skin override unreadable: ${e.message}`); return {}; } }
  function setSkinOverride(o) {  // { token: value } merged over the app's skin; a null value drops that change; {} or null drops all
    const cur = o ? { ...skinOverride(), ...o } : {};
    for (const k of Object.keys(cur)) if (cur[k] === null || cur[k] === undefined) delete cur[k];
    save('skin', JSON.stringify(cur));
    if (state === 'linked') refresh();
  }

  // ---- panels: where they are ----
  // nothing moves to the board unless the user chose it (Fred, 2026-12-19); opts.placement sets an app default
  // A panel that a boardSettings type names (`panels`) follows that type's boxes instead: on the board, and off the screen
  // only when "Off the app" is ticked. Any other panel on the board leaves the screen, as always
  const placement = (id) => bsCtl?.placeOf(id)?.where ?? load('place.' + id, opts.placement?.[id] ?? 'screen');
  const leavesScreen = (id) => bsCtl?.placeOf(id)?.off ?? true;  // asked of a panel on the board
  function setPlacement(id, where) {
    if (bsCtl?.placeOf(id)) { bsCtl.place(id, where === 'screen' ? 'screen' : 'device'); redrawControls(); return; }
    save('place.' + id, where === 'screen' ? 'screen' : 'device');
    if (state === 'linked') refresh(); else showOnScreen();
    redrawControls();
  }

  // ---- the ready-made placement control (one per app, same in every app) ----
  // A row of small switches, one per panel: "Tools: Board | Screen". It lives OUTSIDE the panels
  // (a panel on the board is hidden, so a button inside it could not bring it back). It takes the
  // app's own font and colours (inherit / currentColor); style it further with the .esp-place classes.
  const controls = new Set();
  function redrawControls() { for (const c of controls) c(); }
  // the panels for the Board | Screen switches, without building a layout: opts.panels() may reset what it learns as a
  // layout is made (panelProfile clears its widgets there and learns them again from items(); HeightMap: opening the
  // Board menu, which listed the panels that way, stopped every value to the board until the next layout). With
  // allPanels (every panel declared, shown or not) the switches need nothing else
  const switchPanels = () => opts.allPanels ? [] : panelsNow();
  function placementControl(container, { title = 'ESP panel' } = {}) {
    const root = document.createElement('div');
    root.className = 'esp-place';
    root.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;align-items:center;font:inherit;color:inherit';
    const draw = () => {
      for (const p of switchPanels()) knownPanels.set(p.id, p);
      // every panel the app declares, also one hidden now (a `when`): its switch is there before it shows
      try { for (const p of opts.allPanels?.() ?? []) if (!knownPanels.has(p.id)) knownPanels.set(p.id, p); } catch (e) { console.warn('espPanel: allPanels()', e); }
      root.replaceChildren();
      const head = document.createElement('span');
      head.className = 'esp-place-title';
      head.textContent = `${title}: ${state === 'linked' ? 'linked' : state === 'off' ? 'off' : state}`;
      head.style.opacity = '0.7';
      root.append(head);
      for (const p of knownPanels.values()) {
        const where = placement(p.id);
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'esp-place-switch';
        b.dataset.panel = p.id;
        b.dataset.where = where;
        b.title = where === 'device' ? `${p.title ?? p.id} goes to the board when linked: click to keep it on screen`
                                     : `${p.title ?? p.id} stays on screen: click to send it to the board`;
        b.textContent = `${p.title ?? p.id}: ${where === 'device' ? 'Board' : 'Screen'}`;
        b.style.cssText = 'font:inherit;color:inherit;background:transparent;border:1px solid currentColor;border-radius:6px;padding:2px 8px;cursor:pointer;'
          + (where === 'device' ? '' : 'opacity:0.6;');
        b.onclick = () => setPlacement(p.id, where === 'device' ? 'screen' : 'device');
        root.append(b);
      }
    };
    controls.add(draw);
    draw();
    container?.append(root);
    return { element: root, redraw: draw, remove() { controls.delete(draw); root.remove(); } };
  }

  // ---- the ready-made connect control (one per app, same in every app) ----
  // A status dot, one line of text and one button that does the right thing for the state:
  //   off -> "Connect" (Bluetooth on an https page, Wi-Fi on an http / file page), linking -> "Stop",
  //   linked -> "Disconnect", held by another app -> "Take over". On an http page with Bluetooth
  //   available, a small "Bluetooth" button is offered too (the board may be away from Wi-Fi).
  // Options are all reassignable: via 'auto' | 'bluetooth' | 'wifi', host (Wi-Fi), url (full ws:// address),
  // title, and labels { connect, stop, disconnect, takeOver, bluetooth } to rename the buttons.
  // It takes the app's own font and colours (inherit / currentColor); style it with the .esp-connect classes.
  const wsOk = () => typeof location === 'undefined' || location.protocol !== 'https:'; // https pages cannot open ws:// (mixed content)
  // ---- the cloud link (Palette 0.64, SPEC 8.8): the board keeps a connection to the hub on Fred's worker;
  // an app pairs ONCE with the 6-digit code on the board's waiting screen (per site: kept in this origin's
  // storage, shared by every app on it) and then reaches the board from anywhere, the iPad and the https live
  // sites included, at Wi-Fi speed. Keyed on the board and the pairing, never on a project's name.
  const CLOUD = (opts.cloud ?? 'https://projects-dansemur.dansemur.workers.dev').replace(/\/+$/, '');
  const cloudKey = 'espPanel.cloud';
  const cloudPairing = () => { try { return JSON.parse(storage?.getItem(cloudKey) || 'null'); } catch { return null; } };
  async function pairCloud(code) {
    const r = await fetch(`${CLOUD}/panel/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: String(code ?? ''), app: app.id }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.token) throw new Error(j.error ?? `pairing failed (${r.status})`);
    try { storage?.setItem(cloudKey, JSON.stringify({ board: j.board, name: j.name, token: j.token })); } catch (e) { report(`storage write failed: ${e.message}`); }
    return { board: j.board, name: j.name };
  }
  function forgetCloud() { try { storage?.removeItem?.(cloudKey); } catch (e) { console.warn('espPanel: storage', e); } }
  // ask for the code (the app may give its own dialog: opts.askCode() -> the code, or null to cancel)
  async function askAndPair(o = {}) {
    const ask = o.askCode ?? opts.askCode ?? (() => (typeof prompt === 'function' ? prompt('Cloud code shown on the board (6 digits):') : null));
    for (let i = 0; i < 3; i++) {
      const code = await ask();
      if (!code) { status('off', 'no cloud code given'); return false; }
      try { await pairCloud(code); return true; } catch (e) { report(e.message); if (/too many/.test(e.message)) { status('off', e.message); return false; } }
    }
    status('off', 'cloud code refused'); return false;
  }
  const bleOk = () => typeof navigator !== 'undefined' && !!navigator.bluetooth;
  // USB (0.80, Fred: "je veux android usb"): the board's own USB port (Espressif 0x303A). Android Chrome: WebUSB on the
  // board's CDC data interface (Web Serial there lists only wired ports the phone exposes, mostly none); a computer:
  // Web Serial (Windows keeps the CDC interface for its own driver, so WebUSB can't claim it there)
  const ESP_USB = 0x303a;
  const onAndroid = () => typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent ?? '');
  const usbWay = () => typeof navigator === 'undefined' ? null : onAndroid() ? (navigator.usb ? 'webusb' : null) : navigator.serial ? 'serial' : navigator.usb ? 'webusb' : null;
  const usbOk = () => !!usbWay();
  // ---- is the board on? (controls with hideWhenAway) ----
  // A quick check, every 3 s while the board is not seen (every 10 s after 2 minutes of nothing), eased
  // off the moment it answers (then a slow re-check to notice it going off: 10 s on Wi-Fi, 60 s on
  // Bluetooth, where each check briefly connects). Only while the page is in front: a hidden tab or a
  // closed app checks nothing. It never says hello, so it never takes the board.
  // On Bluetooth it first tries to just LISTEN for the board's announcement (no connect; Chrome flag
  // needed); an announcement shows the button at once, like the board starting it. Otherwise:
  //   http / local pages: a no-cors fetch of the board's /panel page (answers or not, in <= 4 s);
  //   https pages: a GATT connect to the board this browser already allowed (no picker), then let go.
  //   An https page that never paired: unknown, so the control stays shown (the first pick needs it).
  // While the link itself is retrying ('lost'), its retries are the check: hidden until it links.
  const awayCheck = { seen: undefined, timer: 0, busy: false, opts: new Set(), asked: false, since: 0, bleWait: null };
  const onVisible = () => { if (!document.hidden) awayKick(); };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
  async function boardAnswers(o) {
    if (load('kind', '') === 'cloud' && cloudPairing()) {  // the hub says if the board is on it
      try { const r = await fetch(`${CLOUD}/panel/status?token=${cloudPairing().token}`, { cache: 'no-store' }); return r.ok ? !!(await r.json()).online : null; } catch { return null; }
    }
    if (wsOk()) {
      const u = new URL((o.url ?? load('ws', '') ?? '') || `ws://${o.host ?? 'esp32-lab.local'}:82/panel`);
      const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 4000); // the first lookup of a .local name can be slow
      try { await fetch(`http://${u.hostname}/panel`, { mode: 'no-cors', cache: 'no-store', signal: ctl.signal }); return true; }
      catch { return false; } finally { clearTimeout(t); }
    }
    const id = load('ble', '');
    if (!id || !navigator.bluetooth?.getDevices) return null;
    // keep ONE device object: getDevices() gives a new copy each call, and Chrome stops the listening
    // below when the copy it runs on is thrown away (before 7a1ed27+1 the check kept none: the button
    // stayed hidden on a live site with the board on)
    let dev = awayCheck.dev?.id === id ? awayCheck.dev : null;
    if (!dev) {
      dev = (await navigator.bluetooth.getDevices()).find((d) => d.id === id);
      if (!dev) return null;
      awayCheck.dev = dev; awayCheck.heard = undefined;
    }
    if (dev.gatt.connected) return true;
    // best: hear the board's own Bluetooth announcement (it sends several a second while on and free),
    // with no connect at all. Chrome allows it only with the two chrome://flags (INTEGRATING step 4);
    // without them, the connect try below.
    if (awayCheck.heard !== 'no' && typeof dev.watchAdvertisements === 'function') {
      if (awayCheck.heard === undefined) {
        dev.addEventListener('advertisementreceived', () => {
          const was = awayCheck.lastAd; awayCheck.lastAd = Date.now(); awayCheck.heard = 'yes';
          if (!was || Date.now() - was > 5000) awayKick();
        });
        awayCheck.heard = 'starting'; awayCheck.lastAd = 0;
      }
      // nothing heard for 30 s while listening: start the listening again (a watch Chrome dropped
      // without saying would otherwise keep the button hidden for good)
      if (dev.watchingAdvertisements && Date.now() - Math.max(awayCheck.lastAd || 0, awayCheck.watchFrom || 0) > 30000) awayCheck.watchCtl?.abort();
      if (!dev.watchingAdvertisements) {  // first time, or Chrome stopped it (a link came and went)
        awayCheck.watchCtl = new AbortController();
        try { await dev.watchAdvertisements({ signal: awayCheck.watchCtl.signal }); awayCheck.watchFrom = Date.now(); if (awayCheck.heard !== 'yes') awayCheck.heard = 'starting'; }
        catch { awayCheck.heard = 'no'; }
        if (awayCheck.heard === 'starting') await new Promise((r) => setTimeout(r, 2500));  // the first announcements come within a second
      }
      if (Date.now() - (awayCheck.lastAd || 0) < 5000) return true;
      // nothing heard: the board is off, or (in a Chrome that listens but delivers nothing) unknown, so
      // the connect try below decides, until an announcement arrives
      if (awayCheck.heard === 'yes') return false;
    }
    if (state === 'lost') return false;   // retrying: the link's own tries; nothing heard means away
    if (awayCheck.bleWait) return false;  // the last try is still waiting: never two at once
    const letGo = () => { try { if (transport?.kind !== 'bluetooth' && dev.gatt.connected) dev.gatt.disconnect(); } catch (e) { console.warn('espPanel: let go', e); } };
    // a try that answers late is let go too: a check must never keep the board's one Bluetooth link
    const p = awayCheck.bleWait = dev.gatt.connect().then(() => { letGo(); return true; }, () => false).finally(() => { if (awayCheck.bleWait === p) awayCheck.bleWait = null; });
    // no answer in 4 s: give up, and cancel the try (disconnect() aborts a pending connect), so the next check can start
    return Promise.race([p, new Promise((ok) => setTimeout(() => {
      if (awayCheck.bleWait === p) { try { if (transport?.kind !== 'bluetooth') dev.gatt.disconnect(); } catch (e) { console.warn('espPanel: cancel', e); } awayCheck.bleWait = null; }
      ok(false);
    }, 4000))]);
  }
  // off: the check decides. lost (retrying): only the listening, which costs nothing (the retries are
  // the connect tries); before 0.33's client a 'lost' button was always hidden, so a board that was on
  // but refused the quiet reconnect (its one Bluetooth link held elsewhere) never showed its button
  const checkNow = () => state === 'off' || state === 'lost';
  function awayKick(delay = 0) {
    clearTimeout(awayCheck.timer);
    if (!awayCheck.opts.size || !checkNow()) return; // linked / linking: the link says it all
    if (typeof document !== 'undefined' && document.hidden) return; // resumes when the page is in front
    awayCheck.timer = setTimeout(async () => {
      if (!awayCheck.opts.size || awayCheck.busy || !checkNow() || (typeof document !== 'undefined' && document.hidden)) return; // the last such control may be gone
      awayCheck.busy = true;
      let r;
      try { r = await boardAnswers([...awayCheck.opts][0]); } catch (e) { console.warn('espPanel: board check', e); r = null; }
      awayCheck.busy = false;
      if (!checkNow()) return;
      if (r !== awayCheck.seen) { awayCheck.seen = r; awayCheck.since = Date.now(); redrawControls(); }
      awayKick(awayCheck.heard === 'yes' ? 3000  // only reading the last announcement: cheap
        : r ? (wsOk() ? 10000 : 60000) : Date.now() - awayCheck.since > 120000 ? 10000 : 3000);
    }, delay);
  }
  // shown or hidden, for a control with hideWhenAway
  function boardShown() {
    if (state === 'linked' || state === 'busy' || state === 'taken' || state === 'version') return true;
    if (state === 'lost') return awayCheck.seen === true && awayCheck.heard === 'yes'; // retrying: shown while the board is heard
    if (state === 'connecting') return awayCheck.seen === true || awayCheck.asked; // a quiet autoConnect stays hidden
    return awayCheck.seen === true || awayCheck.seen === null;            // off: the check's answer (null: cannot know)
  }

  // A user's Connect TAKES the board (Fred, 2026-12-20: a warning, not a refusal): if another app has
  // it, that app is told "taken" (its panels come back on its screen) and this one says whose it was.
  // Reconnects by themselves (autoConnect, retries) never take: two open apps never fight over it.
  // From a user click, in Fred's order ("USB first, Wi-Fi then Bluetooth", 0.80): an allowed board on a USB cable
  // (no chooser: a first USB board comes from the USB button), then Wi-Fi (ws:// on an http page, the cloud when
  // paired on https), then Bluetooth's chooser (which needs the click: the USB check takes a few ms, well inside it)
  function connectAuto(o = {}) {
    if ((o.via ?? 'auto') === 'auto' && o.usb !== false && usbOk()) {
      awayCheck.asked = true; takeNext = true; holder = null; retry = 0;
      status('connecting', 'USB?');
      const n = stopN;
      usbAllowed().then(async (has) => { if (n !== stopN) return; if (!has || !(await connectUsb(false))) { if (n === stopN) connectRest(o); } });
      return true;
    }
    return connectRest(o);
  }
  function connectRest(o = {}) {
    if (state === 'linked' && transport) { oneLink('connect'); return true; }  // linked already: no second link (it would take the board from this one)
    awayCheck.asked = true;
    takeNext = true; holder = null; retry = 0;
    const via = o.via ?? 'auto';
    const url = o.url ?? `ws://${o.host ?? 'esp32-lab.local'}:82/panel`;
    if (via === 'usb') { connectUsb(true); return true; }
    if (via === 'wifi' || (via === 'auto' && wsOk())) { save('kind', 'websocket'); connectWebSocket(url); return true; }
    // the cloud: asked for, or paired already (Wi-Fi speed from anywhere), or no Bluetooth here (the iPad). Otherwise
    // Bluetooth, which on a 0.77 board hands over to the cloud by itself (below: cloudcode)
    if (via === 'cloud' || (via === 'auto' && (cloudPairing() || !bleOk()))) {
      if (cloudPairing()) { connectCloud(); return true; }
      status('connecting', 'cloud: the code on the board');
      askAndPair(o).then((ok) => { if (ok) connectCloud(); });
      return true;
    }
    if (!bleOk()) {
      status('off', wsOk() ? 'this browser has no Bluetooth (use Chrome or Edge)'
                           : 'this page reaches the board by Bluetooth only, and this browser has none: use Chrome or Edge on a computer or Android');
      return false;
    }
    save('kind', 'bluetooth');
    connectBluetooth();
    return true;
  }
  // connectControl(el, opts): the full control (Settings): dot, the state in words, one button for the state.
  // connectButton(el, opts): the same, compact for a header or toolbar: ONE button holding the dot and a
  //   short word (Connect / Connecting… / Retrying… / Board / Take over); the full state is its tooltip.
  //   Clicking it does what the state needs; when linked it disconnects, or calls opts.onLinkedClick
  //   (e.g. open the app's ESP settings) when the app gives one.
  // connectButton also takes iconOnly: true (a board icon + the state dot, the word as the tooltip).
  // Anywhere the app likes: a header, a footer, a menu (pass that element). Both take
  // size: 'small' | 'medium' | 'large' and look: 'outline' | 'soft' | 'filled' | 'plain', and
  // hideWhenAway: true to show only while the board is on (a quick check, below).
  // Any number of them may be on the page: they all follow the same link.
  function connectControl(container, o = {}) {
    const compact = !!o.compact;
    const L = { connect: 'Connect', stop: 'Stop', disconnect: 'Disconnect', takeOver: 'Take over', bluetooth: 'Bluetooth', usb: 'USB',
                connecting: 'Connecting…', lost: 'Retrying…', ...(o.labels ?? {}) };
    const title = o.title ?? 'Board';
    if (L.linked === undefined) L.linked = title;
    let lastMsg = '';
    connectStyle();
    const root = document.createElement(compact ? 'span' : 'div');
    root.className = compact ? 'esp-connect esp-connect-compact' : 'esp-connect';
    // size 'small' | 'medium' | 'large', look 'outline' (the app's colours) | 'soft' (a tint of the state's
    // colour) | 'filled' (the state's colour, white text) | 'plain' (no border: a menu item): pick per app.
    // The look itself is the stylesheet above (connectStyle): restyle it with the app's own CSS.
    root.dataset.size = o.size ?? 'medium'; root.dataset.look = o.look ?? 'outline';
    const btn = (cls, text, fn) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = cls; b.textContent = text; b.onclick = fn;
      return b;
    };
    const take = () => { awayCheck.asked = true; takeNext = true; want = true; holder = null; retry = 0; reconnect(); };
    const draw = () => {
      root.replaceChildren();
      root.dataset.state = state;
      if (o.hideWhenAway) {
        const show = boardShown();
        root.style.display = show ? '' : 'none';  // the one inline style: hidden must win over the app's display rules
        root.dataset.away = show ? '' : '1';
        if (!show) return;
      }
      const dot = document.createElement('span');
      dot.className = 'esp-connect-dot';
      const via = (transport?.kind === 'bluetooth' ? 'Bluetooth' : transport?.kind === 'websocket' ? 'Wi-Fi' : transport?.kind === 'cloud' ? 'cloud' : transport?.kind === 'usb' ? 'USB' : '') + (side ? ' + cloud' : '');
      const who = holder?.app?.name ?? holder?.app?.id ?? 'another app';
      const words = state === 'linked' ? `${title}: linked${via ? ` (${via})` : ''}`
        : state === 'connecting' && boardUpd !== null ? `${title}: ${boardUpd >= 100 ? 'board restarting…' : `board updating ${boardUpd} %`}`
        : state === 'connecting' ? `${title}: connecting…`
        : state === 'lost' ? `${title}: lost, retrying…`
        : state === 'busy' ? `${title}: in use by ${who}`
        : state === 'taken' ? `${title}: taken by ${takenBy || who}`
        : state === 'version' ? `${title}: ${lastMsg}`
        : `${title}: off`;
      if (compact && o.menu !== false) {  // the Board menu (below): a click opens it, whatever the state
        const word = state === 'linked' ? L.linked : state === 'connecting' && boardUpd !== null ? (boardUpd >= 100 ? 'Restarting…' : `Updating ${boardUpd} %`)
          : state === 'connecting' ? L.connecting : state === 'lost' ? L.lost : state === 'version' ? title : L.connect;
        menuAnchors.set(root, o);
        const b = btn('esp-connect-button', '', (e) => openMenu(root, o));
        b.setAttribute('aria-haspopup', 'dialog'); b.setAttribute('aria-expanded', String(menuOpen?.anchor === root));
        const w = document.createElement('span'); w.className = 'esp-connect-word'; w.textContent = word;
        if (o.iconOnly) {
          const ic = document.createElement('span'); ic.className = 'esp-connect-icon'; ic.innerHTML = BOARD_ICON;
          b.setAttribute('aria-label', word); b.append(ic, dot);
          if (state === 'connecting' && boardUpd !== null) b.append(w);
        } else b.append(dot, w);
        b.title = [words, 'click for the board menu'].join(' · ');
        root.append(b);
        return;
      }
      if (compact) {
        const [word, act, hint] = state === 'linked' ? [L.linked, o.onLinkedClick ? () => o.onLinkedClick() : () => disconnect(), o.onLinkedClick ? '' : 'click to disconnect']
          : state === 'connecting' && boardUpd !== null ? [boardUpd >= 100 ? 'Restarting…' : `Updating ${boardUpd} %`, () => disconnect(), 'click to stop']
          : state === 'connecting' ? [L.connecting, () => disconnect(), 'click to stop']
          : state === 'lost' ? [L.lost, () => disconnect(), 'click to stop']
          : state === 'taken' ? [L.connect, take, 'click to take it back']
          : state === 'busy' ? [L.connect, take, 'click to take it']
          : state === 'version' ? [title, null, '']
          : [L.connect, () => connectAuto(o), ''];
        const b = btn('esp-connect-button', '', act);
        const w = document.createElement('span'); w.className = 'esp-connect-word'; w.textContent = word;
        if (o.iconOnly) {  // a small board icon + the state dot; the word is the tooltip and the accessible name
          const ic = document.createElement('span');
          ic.className = 'esp-connect-icon';
          ic.innerHTML = BOARD_ICON;
          b.setAttribute('aria-label', word);
          b.append(ic, dot);
          if (state === 'connecting' && boardUpd !== null) b.append(w);  // the board updating: the share in sight
        } else b.append(dot, w);
        b.title = [words, lastMsg && state !== 'version' && lastMsg !== 'turned off' ? lastMsg : '', hint].filter(Boolean).join(' · ');
        if (!act) b.disabled = true;
        root.append(b);
        return;
      }
      const text = document.createElement('span');
      text.className = 'esp-connect-text';
      text.textContent = words;
      if (lastMsg && state !== 'version') text.title = lastMsg;
      root.append(dot, text);
      if (state === 'linked') root.append(btn('esp-connect-button', L.disconnect, () => disconnect()));
      else if (state === 'connecting' || state === 'lost') root.append(btn('esp-connect-button', L.stop, () => disconnect()));
      else if (state === 'busy' || state === 'taken') root.append(btn('esp-connect-button', L.connect, take)); // Connect takes it
      else if (state !== 'version') {
        root.append(btn('esp-connect-button', L.connect, () => connectAuto(o)));
        if ((o.via ?? 'auto') === 'auto' && bleOk() && (wsOk() || cloudPairing())) root.append(btn('esp-connect-alt', L.bluetooth, () => connectAuto({ ...o, via: 'bluetooth' })));
        if ((o.via ?? 'auto') === 'auto' && usbOk() && o.usb !== false) root.append(btn('esp-connect-alt', L.usb, () => connectAuto({ ...o, via: 'usb' })));
        if (state === 'off' && lastMsg && lastMsg !== 'turned off') { const m = document.createElement('span'); m.className = 'esp-connect-msg'; m.textContent = lastMsg; root.append(m); }
      }
    };
    const onMsg = (m) => { lastMsg = m; };
    msgListeners.add(onMsg);
    controls.add(draw);
    if (o.hideWhenAway) { awayCheck.opts.add(o); awayKick(); }
    draw();
    container?.append(root);
    return { element: root, redraw: draw, remove() { controls.delete(draw); msgListeners.delete(onMsg); awayCheck.opts.delete(o); menuAnchors.delete(root); if (menuOpen?.anchor === root) closeMenu(); root.remove(); } };
  }
  const connectButton = (container, o = {}) => connectControl(container, { ...o, compact: true });

  // ---- the Board menu (client; Fred, 2026-12-22: "can the setting for the board be in the button, instead of setting
  // of each app", "button can be a button right"): a click on the Board button opens it, the same in every app. First
  // the link: its state, the action it needs, the other ways to link; then the board's settings the app has: its
  // boardSettings (modes, boxes, swap, keys), or else a Board | Screen switch per panel; then the app's own "More
  // settings" (onLinkedClick / more). A popover under the button, a sheet from the bottom on a narrow screen. Esc, a
  // click outside, or the button again closes it. connectButton(el, {menu: false}) keeps the old one-action button.
  let menuOpen = null;  // {anchor, close}
  const menuAnchors = new Map();  // the Board buttons on the page and their options, for link.openMenu()
  // link.openMenu() (HeightMap: the first link shows where the switches are): the menu of the first Board button in
  // sight, or a sheet when none shows. false: no Board button on the page
  function openMenuNow(o) {
    if (menuOpen) return true;
    const seen = [...menuAnchors.keys()].filter((a) => a.isConnected);
    const a = seen.find((x) => x.offsetParent !== null) ?? seen[0];
    if (!a) return false;
    openMenu(a, { ...menuAnchors.get(a), ...(o ?? {}) }, !(a.offsetParent !== null));
    return true;
  }
  const LUCIDE = (d) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const VIA_ICON = {
    websocket: LUCIDE('<path d="M12 20h.01"/><path d="M2 8.82a15 15 0 0 1 20 0"/><path d="M5 12.86a10 10 0 0 1 14 0"/><path d="M8.5 16.43a5 5 0 0 1 7 0"/>'),
    bluetooth: LUCIDE('<path d="m7 7 10 10-5 5V2l5 5L7 17"/>'),
    usb: LUCIDE('<circle cx="10" cy="7" r="1"/><circle cx="4" cy="20" r="1"/><path d="M4.7 19.3 19 5"/><path d="m21 3-3 1 2 2Z"/><path d="M9.26 7.68 5 12l2 5"/><path d="m10 14 5 2 3.5-3.5"/><path d="m18 12 1-1 1 1-1 1Z"/>'),
    cloud: LUCIDE('<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>'),
  };
  function closeMenu() { menuOpen?.close(); }
  function openMenu(anchor, o = {}, asSheet = false) {
    const again = menuOpen?.anchor === anchor;
    closeMenu();
    if (again) return;  // the button again: closed
    connectStyle();
    const doc = anchor.ownerDocument, win = doc.defaultView;
    const el = (tag, cls, text) => { const n = doc.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
    const sheet = asSheet || (win?.innerWidth ?? 800) < 600;
    const m = el('div', 'esp-menu' + (sheet ? ' esp-menu-sheet' : ''));
    m.setAttribute('role', 'dialog'); m.setAttribute('aria-label', o.title ?? 'Board'); m.tabIndex = -1;
    // the app's own colours: the first background that shows, up from the button, and the text colour of the element
    // that paints it (Sketch Studio: its footer button is dim on purpose, text-slate-400, and the whole menu took that
    // grey from the button); else the page's. Too little contrast with the background: near-black or near-white.
    // o.menuColors { bg, fg } sets them outright
    const cs = (e) => win.getComputedStyle(e);
    let bg = '', owner = null;
    for (let e = anchor; e && !bg; e = e.parentElement) { const c = cs(e).backgroundColor; if (c && c !== 'transparent' && !/rgba\([^)]*,\s*0\)/.test(c)) { bg = c; owner = e; } }
    bg = o.menuColors?.bg || bg || '#fff';
    let fg = o.menuColors?.fg || cs(owner ?? doc.body ?? anchor).color || '#222';
    const lum = (c) => { const h = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(String(c).trim());
      const n = h ? (h[1].length === 3 ? [...h[1]].map((x) => parseInt(x + x, 16)) : [0, 2, 4].map((i) => parseInt(h[1].slice(i, i + 2), 16)))
        : String(c).match(/[\d.]+/g)?.map(Number); if (!n || n.length < 3) return null;
      const l = n.slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2]; };
    const lb = lum(bg) ?? 1, lf = lum(fg);
    if (!o.menuColors?.fg && lf !== null && (Math.max(lb, lf) + 0.05) / (Math.min(lb, lf) + 0.05) < 4.5) fg = lb < 0.18 ? '#f2f2f2' : '#1c1c1c';
    m.style.setProperty('--esp-menu-bg', bg); m.style.setProperty('--esp-menu-fg', fg);
    m.style.colorScheme = lb < 0.18 ? 'dark' : 'light';
    m.style.fontFamily = cs(anchor).fontFamily;
    const back = sheet ? el('div', 'esp-menu-back') : null;
    const head = el('div', 'esp-menu-sec'); head.style.cssText = 'border:0;padding:0';
    // the menu's own words (menuLabels): the connect control's labels (B-spline's "Connect (Bluetooth)") don't fit here
    const L = { connect: 'Connect', stop: 'Stop', disconnect: 'Disconnect', takeOver: 'Take over', bluetooth: 'Bluetooth', usb: 'USB', restart: 'Restart board', swapTo: 'Swap to {mode}', swapBack: 'Swap back', ...(o.menuLabels ?? {}) };
    let lastMsg = '';
    const drawHead = () => {
      m.dataset.state = state;
      head.replaceChildren();
      const top = el('div', 'esp-menu-head'), ic = el('span', 'esp-menu-ic'), txt = el('div');
      ic.innerHTML = state === 'linked' ? (VIA_ICON[transport?.kind] ?? BOARD_ICON) : BOARD_ICON;
      const via = { websocket: 'Wi-Fi', bluetooth: 'Bluetooth', cloud: 'cloud', usb: 'USB' }[transport?.kind] ?? '';
      const who = holder?.app?.name ?? holder?.app?.id ?? 'another app';
      const t = state === 'linked' ? `Linked${via ? ` · ${via}${side ? ' + cloud' : ''}` : ''}`
        : state === 'connecting' && boardUpd !== null ? (boardUpd >= 100 ? 'Board restarting…' : `Board updating ${boardUpd} %`)
        : state === 'connecting' ? 'Connecting…' : state === 'lost' ? 'Lost, retrying…' : state === 'busy' ? `In use by ${who}`
        : state === 'taken' ? `Taken by ${takenBy || who}` : state === 'version' ? 'Needs an update' : 'Not linked';
      const dv = device?.device;
      const sub = state === 'linked' && dv ? [dv.name, dv.fw ? `version ${dv.fw}` : ''].filter(Boolean).join(' · ') : (lastMsg && lastMsg !== 'turned off' ? lastMsg : '');
      txt.className = 'esp-menu-txt';
      txt.append(el('div', 'esp-menu-title', t)); if (sub) txt.append(el('div', 'esp-menu-sub', sub));
      top.append(ic, txt);
      // the layout (Fred: "more pro and clean"): a link that is up or on its way keeps its one action on the title row;
      // off, Connect is the one big button, the other ways small links under it
      const btnOf = (text, fn, cls) => { const b = el('button', cls, text); b.type = 'button'; b.onclick = fn; return b; };
      const more = el('div', 'esp-menu-alts');
      const take = () => { awayCheck.asked = true; takeNext = true; want = true; holder = null; retry = 0; reconnect(); };
      let big = null;
      if (state === 'linked') {
        top.append(btnOf(L.disconnect, () => disconnect(), 'esp-menu-act esp-menu-danger'));
        if (['bluetooth', 'usb'].includes(transport?.kind) && fwAtLeast('0.89')) more.append(btnOf(L.restart, () => sendNow({ t: 'restart' }), 'esp-menu-link'));
      } else if (state === 'connecting' || state === 'lost') top.append(btnOf(L.stop, () => disconnect(), 'esp-menu-act'));
      else if (state === 'busy' || state === 'taken') big = btnOf(L.takeOver, take, 'esp-menu-primary');
      else if (state !== 'version') {
        big = btnOf(L.connect, () => connectAuto(o), 'esp-menu-primary');
        const alt = [];
        if ((o.via ?? 'auto') === 'auto' && bleOk() && (wsOk() || cloudPairing())) alt.push(btnOf(L.bluetooth, () => connectAuto({ ...o, via: 'bluetooth' }), 'esp-menu-link'));
        if ((o.via ?? 'auto') === 'auto' && usbOk() && o.usb !== false) alt.push(btnOf(L.usb, () => connectAuto({ ...o, via: 'usb' }), 'esp-menu-link'));
        if (alt.length) { more.append(el('span', 'esp-menu-or', 'or by')); more.append(...alt); }
      }
      head.append(top); if (big) head.append(big); if (more.childElementCount) head.append(more);
    };
    // the board's settings: the app's boardSettings, or a Board | Screen switch per panel
    const set = el('div', 'esp-menu-sec');
    let bsView = null;
    const drawPlaces = () => {
      if (bsCtl) return;
      for (const p of switchPanels()) knownPanels.set(p.id, p);
      try { for (const p of opts.allPanels?.() ?? []) if (!knownPanels.has(p.id)) knownPanels.set(p.id, p); } catch (e) { console.warn('espPanel: allPanels()', e); }
      set.replaceChildren();
      if (!knownPanels.size) { set.style.display = 'none'; return; }
      set.style.display = '';
      set.append(el('div', 'esp-menu-lab', 'On the board'));
      for (const p of knownPanels.values()) {
        const where = placement(p.id), row = el('div', 'esp-menu-row'), seg = el('span', 'esp-menu-seg');
        for (const [w, label] of [['device', 'Board'], ['screen', 'Screen']]) {
          const b = el('button', null, label); b.type = 'button'; b.setAttribute('aria-pressed', String(where === w));
          b.onclick = () => setPlacement(p.id, w); seg.append(b);
        }
        row.append(el('span', null, p.title ?? p.id), seg); set.append(row);
      }
    };
    if (bsCtl) bsView = bsCtl.mount(set, { connect: false, swapLabels: L }); else drawPlaces();
    if (sheet) m.append(el('div', 'esp-menu-grab'));
    m.append(head, set);
    const more = o.more ?? o.onLinkedClick;
    if (typeof more === 'function') { const b = el('button', 'esp-menu-more', o.moreLabel ?? 'More settings…'); b.type = 'button'; b.onclick = () => { closeMenu(); more(); }; m.append(b); }
    const draw = () => { drawHead(); drawPlaces(); };
    const onMsg = (x) => { lastMsg = x; };
    drawHead();
    if (back) doc.body.append(back);
    doc.body.append(m);
    // the top layer (Sketch Studio: its `body * { z-index: auto }` buried the menu under the canvas): a manual popover sits
    // above everything the page draws, whatever its z-index; manual: no light dismiss, Esc and outside clicks are ours below.
    // Without popovers (older browsers) the z-index stays
    if (typeof m.showPopover === 'function') {
      for (const n of [back, m]) if (n) { n.setAttribute('popover', 'manual'); try { n.showPopover(); } catch (e) { n.removeAttribute('popover'); } }
    }
    const place = () => {  // a popover under the button, inside the window
      if (sheet) return;
      const r = anchor.getBoundingClientRect(), w = m.offsetWidth, vw = win.innerWidth, vh = win.innerHeight;
      const left = Math.max(8, Math.min(r.right - w, vw - w - 8)), below = r.bottom + 8;
      m.style.left = `${left}px`;
      if (below + 200 < vh || r.top < vh / 2) { m.style.top = `${below}px`; m.style.maxHeight = `${vh - below - 8}px`; }
      else { m.style.bottom = `${vh - r.top + 8}px`; m.style.maxHeight = `${r.top - 16}px`; }
    };
    place();
    const outside = (e) => { if (!m.contains(e.target) && !anchor.contains(e.target)) closeMenu(); };
    const key = (e) => { if (e.key === 'Escape') { closeMenu(); anchor.querySelector('button')?.focus(); } };
    // a real resize moves the button: the popover closes. Not a synthetic one (B-spline sends `resize` for its 3D view when
    // a mode hides a panel, and picking a mode closed the menu): only when the window's size really changed
    const size0 = [win.innerWidth, win.innerHeight];
    const gone = () => { if (!sheet && (win.innerWidth !== size0[0] || win.innerHeight !== size0[1])) closeMenu(); };
    doc.addEventListener('pointerdown', outside, true); doc.addEventListener('keydown', key); win.addEventListener('resize', gone);
    controls.add(draw); msgListeners.add(onMsg);
    menuOpen = {
      anchor, element: m, o, sheet: asSheet,
      close() {
        if (menuOpen?.element !== m) return;
        menuOpen = null;
        controls.delete(draw); msgListeners.delete(onMsg); bsView?.remove();
        doc.removeEventListener('pointerdown', outside, true); doc.removeEventListener('keydown', key); win.removeEventListener('resize', gone);
        m.remove(); back?.remove();
        redrawControls();
      },
    };
    redrawControls();  // the button shows it is open (aria-expanded)
    m.focus({ preventScroll: true });  // the dialog, not its first button (Enter would disconnect; HeightMap's shots showed it ringed)
  }
  // the board, as a small outline (currentColor): a screen in a case with a cable. A drawn icon (no Lucide match),
  // kept in the asset library: https://fchabot-assets.pages.dev/custom-icons/board.svg (change it there first, then here)
  const BOARD_ICON = '<svg viewBox="0 0 24 24" width="1.15em" height="1.15em" fill="none" stroke="currentColor" stroke-width="2" '
    + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="2.5" width="12" height="16" rx="2"/>'
    + '<rect x="8.5" y="5" width="7" height="8" rx="0.5"/><path d="M12 18.5v3"/></svg>';
  function applyPlacement(ids) {
    const next = new Set(ids);
    for (const p of knownPanels.values()) {
      if (!p.element) continue;
      // an attribute, not style.display: the app may set display itself (views, tabs) and the two must not fight
      if (next.has(p.id)) { hideStyle(); p.element.setAttribute('data-esp-placed', leavesScreen(p.id) ? 'device' : 'both'); }  // 'both': on the board and still on screen
      else p.element.removeAttribute('data-esp-placed');
    }
    const off = new Set([...next].filter(leavesScreen)), differ = (a, b) => a.size !== b.size || [...a].some((i) => !b.has(i));
    const changed = differ(next, onDevice) || differ(off, offScreen);
    onDevice = next; offScreen = off;
    if (changed) onLayoutChange(new Set(onDevice), new Set(offScreen));
  }
  const showOnScreen = () => applyPlacement([]);

  // ---- layout ----
  // a thumbnail's id: from its text (svg / url), or a canvas's pixels now (so a changed canvas is a new id)
  async function thumbId(t) {
    const key = typeof t === 'string' ? t : t?.toDataURL?.() ?? String(t);
    let id = iconIdOf.get('thumb|' + key);
    if (!id) { id = await sha6('thumb|' + key + '|' + (device?.icon?.size ?? 32)); iconIdOf.set('thumb|' + key, id); iconSrc.set(id, { thumb: t }); }
    return id;
  }
  async function glyphId(icon, color) {  // 'ms:name' -> an icon id; the glyph is drawn when the board asks for it
    const name = icon.slice(3).trim(), key = 'ms|' + name + '|' + (color ?? '');
    let id = iconIdOf.get(key);
    if (!id) { id = await sha6(key + '|' + (device?.icon?.size ?? 32)); iconIdOf.set(key, id); iconSrc.set(id, { glyph: name, color }); }
    return id;
  }
  async function tintedSvgId(svg, color) {  // the app's SVG in one colour (iconColor)
    const key = 'tint|' + color + '|' + svg;
    let id = iconIdOf.get(key);
    if (!id) { id = await sha6(key + '|' + (device?.icon?.size ?? 32)); iconIdOf.set(key, id); iconSrc.set(id, { svg, color }); }
    return id;
  }
  async function svgId(svg) {  // the app's SVG (drawn in the ink colour) -> an icon id
    let id = iconIdOf.get(svg);
    if (!id) { id = await sha6(svg + '|' + (device?.icon?.size ?? 32)); iconIdOf.set(svg, id); iconSrc.set(id, svg); }
    return id;
  }
  const isMs = (v) => typeof v === 'string' && v.startsWith('ms:');
  const isLucide = (v) => typeof v === 'string' && v.startsWith('lucide:');
  // 'lucide:<name>' -> the icon's SVG from the asset site (null if it is not there: the control shows no icon)
  const lucideOf = (icon) => lucideSvg(icon.slice(7), opts.assetBase).catch((e) => { console.warn('espPanel:', e.message); return null; });
  // widget size (0.44): 'small' | 'normal' | 'large' on the layout (opts.size), a page, a row / grid /
  // columns / column, or a widget; the closest wins. Fred can override it per app on the board.
  const SIZES = ['small', 'normal', 'large'];

  async function prepareItems(items) {
    const out = [];
    for (const it of items ?? []) {
      const c = { ...it };
      const color = typeof c.iconColor === 'string' ? c.iconColor : undefined; delete c.iconColor;
      { const e = splitEmoji(c.label); if (e.label !== c.label) c.label = e.label; if (e.emoji && !c.icon && !c.svg && !c.thumb) c.thumb = e.emoji; }
      if (!c.svg && isLucide(c.icon)) { const svg = await lucideOf(c.icon); delete c.icon; if (svg) c.svg = svg; }
      if (!c.svg && isMs(c.icon)) c.icon = await glyphId(c.icon, color);
      if (c.svg && color) { c.icon = await tintedSvgId(c.svg, color); delete c.svg; }
      if (c.svg) { c.icon = await svgId(c.svg); delete c.svg; }
      if (c.thumb) { c.icon = await thumbId(c.thumb); delete c.thumb; }  // a colour thumbnail (SPEC 6 rgba4444)
      if (Array.isArray(c.options)) c.options = c.options.map((o) => { if (!o || typeof o !== 'object') return o; const e = splitEmoji(o.label); return e.label === o.label ? o : { ...o, label: e.label, ...(e.emoji && !o.icon && !o.thumb ? { thumb: e.emoji } : {}) }; });
      if (Array.isArray(c.options)) c.options = await Promise.all(c.options.map(async (o) => { if (!isLucide(o?.icon)) return o; const svg = await lucideOf(o.icon); const { icon, iconColor, ...rest } = o; return svg ? { ...rest, icon: iconColor ? await tintedSvgId(svg, iconColor) : await svgId(svg) } : rest; }));
      if (Array.isArray(c.options)) c.options = await Promise.all(c.options.map(async (o) => (o?.thumb ? (({ thumb, ...rest }) => rest)({ ...o, icon: await thumbId(o.thumb) }) : isMs(o?.icon) ? (({ iconColor, ...rest }) => rest)({ ...o, icon: await glyphId(o.icon, o.iconColor) }) : o)));
      if (Array.isArray(c.menu)) c.menu = await prepareItems(c.menu);  // a hold menu or a list's row menu, and submenus: their icons and emoji too (0.42)
      if (c.items) c.items = await prepareItems(c.items);
      out.push(c);
    }
    return out;
  }

  // drawers (0.41): [{id, edge: 'left'|'right'|'top'|'bottom', at: 0..1, size, icon | svg | label, items}]
  // a panel slides out from a tab on that edge; the app hears {id, kind: 'open' | 'close'}
  async function prepareDrawers(list) {
    const out = [];
    for (const d of (typeof list === 'function' ? list() : list) ?? []) {
      if (!d || typeof d !== 'object' || !d.id) continue;
      const { items, svg, icon, iconColor, label, ...rest } = d;
      const [tab] = await prepareItems([{ id: d.id, ...(svg ? { svg } : {}), ...(icon ? { icon } : {}), ...(iconColor ? { iconColor } : {}), ...(label ? { label } : {}) }]);
      let its = [];
      try { its = typeof items === 'function' ? items() : items; } catch (e) { console.error('espPanel: drawer items() failed for', d.id, e); }
      out.push({ ...rest, ...(tab.icon ? { icon: tab.icon } : {}), ...(tab.label ? { label: tab.label } : {}), items: await prepareItems(its) });
    }
    return out;
  }

  async function sync() {
    if (state !== 'linked') return;
    const all = panelsNow();
    for (const p of all) knownPanels.set(p.id, p);
    const mine = all.filter((p) => placement(p.id) === 'device');
    redrawControls(); // the panel set may have changed (a pane brought its own)
    const pages = [];
    for (const p of mine) {
      let items = [];
      try { items = typeof p.items === 'function' ? p.items() : p.items; } catch (e) { console.error('espPanel: items() failed for', p.id, e); }
      const page = { id: p.id, title: p.title ?? p.id, items: await prepareItems(items) };
      try { const z = typeof p.size === 'function' ? p.size() : p.size; if (SIZES.includes(z)) page.size = z; } catch (e) { console.error('espPanel: size() failed for', p.id, e); }  // this page's widget size (0.44)
      try { const h = typeof p.header === 'function' ? p.header() : p.header; if (h) page.header = String(h); } catch (e) { console.error('espPanel: header() failed for', p.id, e); }
      try {  // back: true | '<event id>' | {id, label}: a Back in the board's header bar on this page
        const b = typeof p.back === 'function' ? p.back() : p.back;
        if (b === true || typeof b === 'string') page.back = b;
        else if (b && typeof b === 'object') page.back = { id: b.id ?? 'esp.back', ...(b.label ? { label: String(b.label) } : {}) };
      } catch (e) { console.error('espPanel: back() failed for', p.id, e); }
      try { const dr = await prepareDrawers(p.drawers); if (dr.length) page.drawers = dr; } catch (e) { console.error('espPanel: drawers failed for', p.id, e); }  // this page's drawers (0.41)
      for (const [k, fn] of Object.entries(keyFns)) if (fn && !page.items.some((w) => w?.type === 'key' && String(w.key) === k)) page.items.push({ type: 'key', key: +k, id: `esp.key${k}` });
      pages.push(page);
    }
    // no pages: still send the (empty) layout, so the device drops the old one and shows its splash
    const msg = { t: 'layout', rev: ++rev, pages };
    try { if ((typeof opts.tabs === 'function' ? opts.tabs() : opts.tabs) === false) msg.tabs = false; } catch (e) { console.warn('espPanel: tabs()', e); } // no tab strip: the app moves between pages (showPage)
    try { if ((typeof opts.headerSize === 'function' ? opts.headerSize() : opts.headerSize) === 'small') msg.headerSize = 'small'; } catch (e) { console.warn('espPanel: headerSize()', e); } // a compact header: more room for controls (0.39)
    try { const z = typeof opts.size === 'function' ? opts.size() : opts.size; if (SIZES.includes(z)) msg.size = z; } catch (e) { console.warn('espPanel: size()', e); } // widget size for the whole layout (0.44); pages, rows and widgets may set their own
    try { const th = typeof opts.theme === 'function' ? opts.theme() : opts.theme; if (th) msg.theme = th; } catch (e) { console.warn('espPanel: theme()', e); }
    try {  // the skin (SPEC 5.3): the app's, then the user's own changes for this app on top
      const sk = typeof opts.skin === 'function' ? opts.skin() : opts.skin, mine = skinOverride();
      if (sk || Object.keys(mine).length) msg.skin = { ...sk, ...mine };
    } catch (e) { console.warn('espPanel: skin()', e); }
    try { const dr = await prepareDrawers(opts.drawers); if (dr.length) msg.drawers = dr; } catch (e) { console.warn('espPanel: drawers()', e); }  // drawers on every page (0.41)
    sendNow(msg);
    if (Object.keys(values).length) sendNow({ t: 'set', values });
    const page = load('page', '');
    if (page && pages.some((p) => p.id === page)) sendNow({ t: 'page', id: page });
    applyPlacement(mine.map((p) => p.id));
  }

  function refresh() {
    if (refreshQueued) return;
    refreshQueued = true;
    queueMicrotask(() => { refreshQueued = false; sync(); });
  }

  function set(vals) {
    // options sent with set may carry svg / thumb pictures: turn them into icon ids first (SPEC 6)
    const pics = Object.entries(vals).filter(([, o]) => Array.isArray(o?.options) && o.options.some((x) => x?.svg || x?.thumb));
    if (pics.length) {
      Promise.all(pics.map(async ([id, o]) => { vals[id] = { ...o, options: await prepareItems(o.options) }; }))
        .then(() => set(vals), (e) => console.warn('espPanel: options pictures', e));
      return;
    }
    mergeInto(values, vals);
    if (state !== 'linked') return;
    if (!pendingSet) { pendingSet = {}; queueMicrotask(() => { const v = pendingSet; pendingSet = null; sendNow({ t: 'set', values: v }); }); }
    mergeInto(pendingSet, vals);
  }

  async function sendIcons(ids) {
    const size = device?.icon?.size ?? 32;
    let batch = [];
    for (const id of ids) {
      const svg = iconSrc.get(id);
      if (!svg) continue;
      const colour = (device?.icon?.formats ?? []).includes('rgba4444');
      try {
        if (svg.glyph !== undefined && svg.color && colour) batch.push({ id, size, format: 'rgba4444', data: await thumbToRgba4444(await glyphCanvas(svg.glyph, size, opts.iconFont, svg.color), size) });
        else if (svg.glyph !== undefined) batch.push({ id, size, format: 'a4', data: await glyphToA4(svg.glyph, size, opts.iconFont) });
        else if (svg.svg !== undefined && colour) batch.push({ id, size, format: 'rgba4444', data: await thumbToRgba4444(await tintedSvgCanvas(svg.svg, size, svg.color), size) });
        else if (svg.svg !== undefined) batch.push({ id, size, format: 'a4', data: await svgToA4(svg.svg, size) });  // an older board: in the ink colour
        else if (svg.thumb !== undefined && colour) batch.push({ id, size, format: 'rgba4444', data: await thumbToRgba4444(svg.thumb, size, opts.assetBase) });
        else if (svg.thumb !== undefined) batch.push({ id, size, format: 'a4', data: await svgToA4(typeof svg.thumb === 'string' && svg.thumb.trim().startsWith('<svg') ? svg.thumb : '<svg/>', size) });  // an older board: the outline only
        else batch.push({ id, size, format: 'a4', data: await svgToA4(svg, size) });
      }
      catch (e) { console.warn('espPanel: icon', id, 'could not be drawn', e); }
      if (batch.length === 8) { sendNow({ t: 'icons', icons: batch }); batch = []; }
    }
    if (batch.length) sendNow({ t: 'icons', icons: batch });
  }

  // ---- receiving ----
  function received(text) {
    if (!transport) return;  // let go (taken, turned off): a shared Bluetooth link may still carry the device's words
    lastRx = Date.now();
    rxBuf += text;
    let nl;
    while ((nl = rxBuf.indexOf('\n')) >= 0) {
      const line = rxBuf.slice(0, nl).trim();
      rxBuf = rxBuf.slice(nl + 1);
      if (line.startsWith('{')) handle(line);
    }
  }

  function handle(line) {
    let m;
    try { m = JSON.parse(line); } catch (e) { report(`unreadable message from the device: ${line.slice(0, 80)}`); return; }
    switch (m.t) {
      case 'hello':
        // only an answer to this app's own hello on this link (0.86): on Bluetooth every tab of the browser hears the
        // board's hello for another tab, and taking it, this one sent its layout without a hello of its own
        if (!helloOwed) break;
        helloOwed = false;
        taking = false;
        boardUpd = null;
        clearTimeout(helloTimer);
        device = m;
        if (m.v !== PROTO_V) {
          if (PROTO_V > m.v) sendNow({ t: 'error', code: 'version', msg: `app speaks v${PROTO_V}`, about: 'hello' });
          status('version', `the device speaks protocol v${m.v}, this app v${PROTO_V}: update the ${PROTO_V > m.v ? 'device' : 'app'}`);
          showOnScreen();
          return;
        }
        retry = 0;
        // Bluetooth hands over to the cloud (0.77, Fred: "le bluetooth prouve que je suis la", "quand j'ai pas de
        // wifi on bascule sur bluetooth"): the board gives its cloud code over Bluetooth alone; with the board on the
        // cloud, this pairs and goes there (meshes 4-5 times faster); else, or after 2 s, it stays on Bluetooth
        // From 0.82 (Fred: "un lien pour un aspect et un autre pour un autre aspect"): Bluetooth stays the link
        // (touches, values, the view: quick), and the cloud opens beside it for the meshes and pictures (openSide)
        if (transport?.kind === 'bluetooth' && (opts.preferCloud ?? true) && fwAtLeast('0.82') && Date.now() - cloudFailAt > 60000) {
          askSide();
          linkedOn(m);
          break;
        }
        if (transport?.kind === 'bluetooth' && (opts.preferCloud ?? true) && fwAtLeast('0.77') && Date.now() - cloudFailAt > 60000) {
          sendNow({ t: 'cloudcode' });
          clearTimeout(cloudTry); cloudTry = setTimeout(() => { cloudTry = 0; linkedOn(m); }, 2000);
          break;
        }
        linkedOn(m);
        break;
      case 'cloudcode': {
        if (!cloudTry) break;
        clearTimeout(cloudTry); cloudTry = 0;
        if (fwAtLeast('0.82')) { if (m.up && m.code) openSide(m.code); break; }
        const hello = device;
        if (!m.up || !m.code) { linkedOn(hello); break; }
        (async () => {
          try { await pairCloud(m.code); } catch (e) { report(`cloud pairing over Bluetooth: ${e.message}`); linkedOn(hello); return; }
          const t = transport; transport = null; device = null;  // Bluetooth let go quietly (its drop sees no transport)
          try { t?.close(); } catch {}
          takeNext = true; save('kind', 'cloud'); connectCloud();
        })();
        break;
      }
      case 'motion': try { motionCb?.(m); } catch (e) { console.error('espPanel: motion callback', e); } break;
      case 'need': sendIcons(m.icons ?? []); break;
      case 'sizes': for (const [id, wh] of Object.entries(m.images ?? {})) imgBox.set(id, wh); for (const [id, wh] of Object.entries(m.models ?? {})) modelBox.set(id, wh); break;
      case 'shown': imageDone(m.id, m); break;
      case 'meshed': meshWait.get('have' in m ? `${m.id}:have` : `${m.id}:${m.level}`)?.(m); break;
      case 'kept': for (const k of Object.keys(keptOnBoard)) delete keptOnBoard[k]; Object.assign(keptOnBoard, m.models ?? {}); break;
      case 'event':
        if (m.rev !== rev && m.kind !== 'up') return; // from an older layout (SPEC 4.2); an "up" always counts: a jog must stop
        // the board shows this value already: keep it as the one to send with the next layout, so a resend never
        // brings back an older one (the app's answer goes on top if it changes it)
        if (m.kind === 'value' && 'value' in m && m.id in values) mergeInto(values, { [m.id]: { value: m.value } });
        // a model's pose too (B-spline, Fred: "when I rotate the view it jumps back before following again"): kept, not
        // sent, so an app never echoes it with set(). An echo landed after the release, behind mesh parts over
        // Bluetooth, and snapped the board back to that pose while the finger had already started the next turn
        if (m.kind === 'pose' && m.final) mergeInto(values, { [m.id]: Object.fromEntries(['yaw', 'pitch', 'zoom', 'x', 'y'].filter((k) => k in m).map((k) => [k, m[k]])) });
        if (m.kind === 'pose' && m.final && opts.zoomDetail !== false) zoomDetail(m.id, m);  // 0.73
        if (/^esp\.key\d$/.test(m.id ?? '')) { try { keyFns[m.id.slice(7)]?.(m.kind); } catch (e) { console.error('espPanel: key', e); } break; }
        onEvent(m);
        break;
      case 'page': if (m.id) save('page', m.id); break;
      case 'ping': sendNow({ t: 'pong', n: m.n }); break;
      case 'pong': break;
      case 'ota': otaWait?.(m); break;
      // the board updating itself from the site (0.81, Fred: "it looks frozen"): every 2 %, then it restarts and the
      // link comes back by itself; meanwhile the app shows it (state connecting, the words say so) and sends nothing
      case 'updating':
        if (m.pct < 0) { boardUpd = null; if (state === 'connecting') status('linked', 'the board\'s update failed: it runs as before'); break; }
        boardUpd = m.pct;
        status('connecting', m.pct >= 100 ? 'the board restarts into its update' : `the board is updating: ${m.pct} %`);
        break;
      case 'error':
        if (m.about === 'ota' || m.about === 'otapart') { otaWait?.(m); break; }
        if ((m.code === 'busy' || m.code === 'taken') && m.for && m.for !== app.id) break; // meant for another app on a shared Bluetooth link
        if (m.code === 'busy' && taking) break; // the "busy" sent on connect, before our take-over hello landed
        if (m.code === 'taken') { takenBy = m.by?.app?.name ?? (m.msg ?? '').replace(/^taken over by /, ''); toast(`${takenBy || 'Another app'} took the board`, 'info'); }
        if (m.code === 'busy' || m.code === 'taken') { refused(m.code, m.msg ?? '', m.holder ?? null); break; }
        if (m.code === 'bad-image') for (const id of imgQ.keys()) imageDone(id, null);
        if (m.code === 'bad-mesh' || m.code === 'too-big') for (const r of meshWait.values()) r(null);
        if (m.code === 'bad-json' && transport?.kind === 'bluetooth' && !bleSlow) { bleSlow = true; console.warn('espPanel: Bluetooth writes without an answer garbled a message: back to answered writes'); }
        onStatusCb({ state, message: `device: ${m.code} ${m.msg ?? ''}`, device: device?.device ?? null, transport: transport?.kind ?? null }); break;
      default: if (m.t?.startsWith('_')) onEvent(m); // dev-only answers (SPEC 8.2), for tests
    }
  }

  // ---- tilt (SPEC: Tilt, 0.39) ----
  // motion(10, ({x, y, z, roll, pitch}) => ...): readings a second (1..20) and what to do with each; motion(0) stops.
  // Kept across reconnects; the board stops by itself when the link drops.
  let motionRate = 0, motionCb = null;
  function motion(rate, cb) {
    motionRate = rate > 0 ? Math.min(20, Math.max(1, Math.round(rate))) : 0;
    motionCb = motionRate ? (cb ?? motionCb) : null;
    if (state === 'linked') sendNow({ t: 'motion', rate: motionRate });
  }

  // ---- link up / down ----
  function linkUp(t) {
    closeSide();  // a new link: any side link belonged to the old one
    transport = t;
    rxBuf = '';
    lastRx = Date.now();
    status('connecting', 'saying hello');
    taking = takeNext; takeNext = false;
    helloOwed = true;
    sendNow(taking ? { t: 'hello', v: PROTO_V, role: 'app', app, take: true } : { t: 'hello', v: PROTO_V, role: 'app', app });
    clearTimeout(helloTimer);
    helloTimer = setTimeout(() => { if (state === 'connecting') linkGone('the device did not answer'); }, 4000);
  }

  // the device is held by another app ("busy"), or another app took it ("taken"): stop, do not retry
  // (retrying would fight the other app). link.takeOver() takes it on purpose.
  let holder = null, takeNext = false, taking = false;
  let takenBy = '';  // the app that took the board from us
  function refused(code, msg, h) {
    holder = h;
    want = false;
    clearTimeout(helloTimer); clearTimeout(retryTimer);
    const t = transport;
    transport = null; device = null;
    try { t?.close(); } catch (e) { report(`closing the link failed: ${e.message}`); }
    showOnScreen();
    status(code, msg);
  }

  async function allowedBle() {  // the board's Bluetooth device this browser already allowed (no picker), if any
    if (bleDev) return bleDev;
    const id = load('ble', '');
    if (!id || !navigator.bluetooth?.getDevices) return null;
    try { return (await navigator.bluetooth.getDevices()).find((d) => d.id === id) ?? null; } catch { return null; }
  }
  // the link is up (after hello, or after a Bluetooth link that stayed): the app's status, then its panels
  function linkedOn(m) {
    {
      const from = m.took?.app?.name ?? '';  // this connect took the board from that app
      status('linked', from ? `took the board from ${from}` : '');
      if (awayCheck.asked) toast(from ? `Took the board from ${from}` : 'Board connected', 'ok');  // a connect the user asked for
      awayCheck.asked = false;
    }
    sync();
    if (motionRate) sendNow({ t: 'motion', rate: motionRate }); // tilt was on: on again after a reconnect
  }
  let cloudTry = 0, cloudFailAt = 0;  // a Bluetooth hello waiting for the cloud code (0.77); when the cloud last failed
  // The side link (0.82): on Bluetooth, the board's cloud code (asked over Bluetooth: someone is at the board)
  // pairs, and a second cloud connection says hello with "side": true. From then on the meshes and pictures go
  // there, 4-5 times faster, while touches, values and the view stay on Bluetooth. The cloud failing changes
  // nothing: Bluetooth carries everything, as before
  function askSide() {
    sendNow({ t: 'cloudcode' });
    clearTimeout(cloudTry); cloudTry = setTimeout(() => { cloudTry = 0; }, 3000);
  }
  function closeSide() {
    clearTimeout(sideRetry);
    const s = side; side = null;
    try { s?.close(); } catch {}
  }
  async function openSide(code) {
    if (side || transport?.kind !== 'bluetooth') return;
    const main = transport;
    try { await pairCloud(code); } catch (e) { report(`cloud beside Bluetooth: ${e.message}`); cloudFailAt = Date.now(); return; }
    const p = cloudPairing();
    if (!p || transport !== main) return;
    let ws, up = false, done = false;
    try { ws = new WebSocket(`${CLOUD.replace(/^http/, 'ws')}/panel/app?token=${p.token}`); } catch (e) { return; }
    ws.binaryType = 'arraybuffer';
    const s = { kind: 'cloud', send: async (text) => ws.send(text), sendBin: async (buf) => ws.send(buf), close: () => { done = true; try { ws.close(); } catch {} } };
    const drop = () => {
      if (done) return; done = true;
      try { ws.close(); } catch {}
      if (side === s) { side = null; redrawControls(); }
      if (!up) { cloudFailAt = Date.now(); return; }
      clearTimeout(sideRetry);  // it was up: try again in 20 s while Bluetooth stays
      sideRetry = setTimeout(() => { if (transport === main && !side && state === 'linked') askSide(); }, 20000);
    };
    ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', v: PROTO_V, role: 'app', app, side: true }) + '\n');
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return;
      if (e.data.startsWith('{"t":"_cloud"')) { try { if (JSON.parse(e.data).ev === 'closed') drop(); } catch {} return; }
      for (const raw of e.data.split('\n')) {
        const line = raw.trim();
        if (!line.startsWith('{')) continue;
        if (!up) {  // the board's first answer: {"t":"side","ok":true}, or a refusal
          let m = {}; try { m = JSON.parse(line); } catch {}
          if (m.t === 'side' && m.ok && transport === main && !side) { up = true; side = s; redrawControls(); } else drop();
          continue;
        }
        if (transport === main) handle(line);  // its answers (meshed, shown) are the board's like any other
      }
    };
    ws.onclose = drop;
  }
  function linkGone(why) {
    clearTimeout(helloTimer); clearTimeout(cloudTry); cloudTry = 0;
    closeSide();
    otaWait?.({ t: 'error', msg: `the link dropped: ${why}` });
    const t = transport;
    transport = null;
    device = null;
    for (const q of imgQ.values()) { clearTimeout(q.timer); q.job?.resolve(null); q.next?.resolve(null); }
    imgQ.clear(); imgBox.clear();
    try { t?.close(); } catch (e) { report(`closing the link failed: ${e.message}`); }
    showOnScreen(); // the panels come back at once (SPEC 8.7)
    if (!want) { status('off', why); return; }
    status('lost', why);
    // at most 4 s: the board shows up fast once it is on; 15 s while the hub says the board is not on it
    const delay = offlineWait ? 15000 : Math.min(4000, 1000 * 2 ** retry++);
    offlineWait = false;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(reconnect, delay);
  }

  const keepAlive = setInterval(() => {
    if (!transport || (state !== 'linked' && state !== 'connecting')) return;
    if (Date.now() - lastRx > 6000) { linkGone('no answer for 6 s'); return; }
    if (Date.now() - lastTx > 2000) sendNow({ t: 'ping', n: ++pingN });
  }, 500);

  // ---- transports ----
  async function bleOpen(dev) {
    bleDev = dev;
    save('ble', dev.id);
    status('connecting', `Bluetooth: ${dev.name ?? 'device'}`);
    if (!dev._espPanelWatch) {
      dev._espPanelWatch = true;
      dev.addEventListener('gattserverdisconnected', () => { if (transport?.kind === 'bluetooth') linkGone('Bluetooth disconnected'); });
    }
    const server = await dev.gatt.connect();
    const svc = await server.getPrimaryService(SERVICE);
    const rx = await svc.getCharacteristic(RX);
    const tx = await svc.getCharacteristic(TX);
    const dec = new TextDecoder();
    tx.addEventListener('characteristicvaluechanged', (e) => received(dec.decode(e.target.value, { stream: true })));
    const enc = new TextEncoder();
    linkUp({
      kind: 'bluetooth',
      async send(text) {
        const bytes = enc.encode(text);
        // 0.62: packets of mtu - 3 (at most 512), one in 8 answered: several go in one connection event instead of
        // one write and its answer per event, and none is split by the phone (512-byte writes on Android's 256
        // MTU were two packets and two answers each). All unanswered lost packets: the board's Bluetooth stack
        // drops what it can't buffer; one answer in 8 paces it. Measured from Windows (MTU 517, ble_speed_test.py):
        // 3 KB/s answered, 11 KB/s one in 8, 13-18 one in 16. A garbled message (bad-json) puts this link back
        // on answered 512-byte writes.
        const fast = !bleSlow && rx.properties?.writeWithoutResponse && device?.mtu > 23;
        const step = fast ? Math.min(512, device.mtu - 3) : BLE_WRITE;
        for (let i = 0, k = 0; i < bytes.length; i += step, k++) {
          const part = bytes.slice(i, i + step);
          if (fast && k % 8 !== 7 && i + step < bytes.length) await rx.writeValueWithoutResponse(part);
          else await rx.writeValueWithResponse(part);
        }
      },
      close() { if (dev.gatt.connected) dev.gatt.disconnect(); },
    });
    // the device says hello when it sees this. On the same queue as the writes, after our hello: Android
    // runs one Bluetooth operation at a time and refused the hello written alongside startNotifications
    // ("GATT operation already in progress"), so the device got a page before any hello and closed the link,
    // over and over (Fred's phone, B-spline, 2026-12-21). Windows queued the two, so it never showed there.
    const subscribed = chain.then(() => tx.startNotifications());
    chain = subscribed.catch(() => {});
    await subscribed;
  }

  async function connectBluetooth() {
    if (!navigator.bluetooth) { status('off', 'this browser has no Bluetooth (use Chrome or Edge)'); return false; }
    want = true;
    save('auto', '1');  // the user linked: the app links again by itself next time it opens
    try {
      const dev = await navigator.bluetooth.requestDevice({ filters: [{ services: [SERVICE] }] });
      await bleOpen(dev);
      return true;
    } catch (e) {
      if (e.name === 'NotFoundError') { want = false; status('off', 'no device chosen'); return false; }
      linkGone(e.message);
      return false;
    }
  }

  let offlineWait = false;
  function connectCloud() {
    const p = cloudPairing();
    if (!p) { status('off', 'not paired with a board on the cloud'); return; }
    want = true;
    save('kind', 'cloud');
    save('auto', '1');
    status('connecting', `cloud: ${p.name ?? p.board}`);
    let ws, why = '';
    try { ws = new WebSocket(`${CLOUD.replace(/^http/, 'ws')}/panel/app?token=${p.token}`); } catch (e) { linkGone(e.message); return; }
    ws.binaryType = 'arraybuffer';
    // the hub closes with a notice first ({t:'_cloud', ev:'closed', code, why}): close on it at once
    const shut = (code, reason) => {
      if (why) return;
      why = reason || 'cloud link closed';
      if (code === 4003) { forgetCloud(); want = false; why = 'the cloud pairing is no longer valid: connect again with the code on the board'; }
      if (code === 4004) offlineWait = true;
      if (state !== 'linked' || code === 4004) cloudFailAt = Date.now();  // never linked, or the board left the hub: Bluetooth next
      try { ws.close(); } catch {}
      if (transport?.kind === 'cloud' || state === 'connecting') linkGone(why);
    };
    ws.onopen = () => linkUp({ kind: 'cloud', send: async (text) => ws.send(text), sendBin: async (buf) => ws.send(buf), close: () => ws.close() });
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return;
      if (e.data.startsWith('{"t":"_cloud"')) { try { const m = JSON.parse(e.data); if (m.ev === 'closed') shut(m.code, m.why); } catch {} return; }
      received(e.data + (e.data.endsWith('\n') ? '' : '\n'));
    };
    ws.onclose = (e) => shut(e.code, e.reason);
  }

  // an allowed USB board plugged in now (no chooser): Web Serial and WebUSB list only those present
  async function usbAllowed() {
    if (opts.usb === false) return false;
    const way = usbWay();
    try {
      if (way === 'serial') return (await navigator.serial.getPorts()).some((p) => p.getInfo?.().usbVendorId === ESP_USB);
      if (way === 'webusb') return (await navigator.usb.getDevices()).some((d) => d.vendorId === ESP_USB);
    } catch (e) { /* a policy or an old browser: no USB */ }
    return false;
  }
  // the quiet ways after USB, in order (no chooser): the cloud when paired, else the Bluetooth board already allowed
  async function quietOther(why) {
    if (cloudPairing() && (opts.preferCloud ?? true)) { connectCloud(); return true; }
    const dev = await allowedBle();
    if (dev) { want = true; save('kind', 'bluetooth'); try { await bleOpen(dev); } catch (e) { linkGone(e.message); } return true; }
    want = false; status('off', why); return false;
  }
  // an allowed board plugged in while linked another way (or not at all, the app wanting a link): USB takes over
  // (Fred: "USB first, Wi-Fi then Bluetooth")
  if (typeof navigator !== 'undefined' && opts.usb !== false) {
    const plugged = async (e) => {
      const vid = e?.device?.vendorId ?? e?.target?.getInfo?.()?.usbVendorId ?? e?.port?.getInfo?.()?.usbVendorId;
      if (vid !== undefined && vid !== ESP_USB) return;
      if (transport?.kind === 'usb' || load('auto', '1') === '0' || !(await usbAllowed())) return;
      const t = transport; transport = null; device = null; clearTimeout(cloudTry); cloudTry = 0;  // the old link let go quietly
      try { t?.close(); } catch {}
      clearTimeout(retryTimer); takeNext = true; connectUsb(false);
    };
    try { if (usbWay() === 'webusb') navigator.usb.addEventListener('connect', plugged); else if (usbWay() === 'serial') navigator.serial.addEventListener('connect', plugged); } catch {}
  }
  // pick: show the browser's chooser when no board was allowed yet (a user's click); false: an allowed one only.
  // One attempt at a time (B-spline: a Connect during the quiet USB reconnect on load found the port's stream
  // locked by the first and ended "lost"): a second call gets the one in flight, and a linked USB stays
  let usbBusy = null;
  function connectUsb(pick = true) {
    if (transport?.kind === 'usb') return Promise.resolve(true);
    if (!usbBusy) usbBusy = openUsb(pick).finally(() => { usbBusy = null; });
    return usbBusy;
  }
  async function openUsb(pick) {
    const n0 = stopN;  // a Stop while it opens ends it (stopN)
    const way = usbWay();
    if (!way) { status('off', 'this browser has no USB for pages (Chrome on Android or a computer)'); return false; }
    want = true;
    save('kind', 'usb');
    save('auto', '1');
    status('connecting', 'USB');
    const enc = new TextEncoder(), dec = new TextDecoder();
    let gone = false;
    const lost = (why) => { if (gone) return; gone = true; if (transport?.kind === 'usb' || state === 'connecting') linkGone(why); };
    try {
      if (way === 'serial') {
        let port = (await navigator.serial.getPorts()).find((p) => p.getInfo?.().usbVendorId === ESP_USB);
        if (!port && pick) port = await navigator.serial.requestPort({ filters: [{ usbVendorId: ESP_USB }] });
        if (!port) { want = false; status('off', 'no USB board allowed yet: Connect, then USB'); return false; }
        if (!port.readable) await port.open({ baudRate: 115200, bufferSize: 1 << 16 });
        if (n0 !== stopN) { try { await port.close(); } catch {} return false; }  // stopped while it opened
        const writer = port.writable.getWriter(), reader = port.readable.getReader();
        port.ondisconnect = () => lost('USB unplugged');
        linkUp({ kind: 'usb', send: async (text) => writer.write(enc.encode(text)),
          close: async () => { gone = true; try { await reader.cancel(); } catch {} try { reader.releaseLock(); writer.releaseLock(); } catch {} try { await port.close(); } catch {} } });
        (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; received(dec.decode(value, { stream: true })); } } catch (e) { /* unplugged or closed */ } lost('USB closed'); })();
        return true;
      }
      let dev = (await navigator.usb.getDevices()).find((d) => d.vendorId === ESP_USB);
      if (!dev && pick) dev = await navigator.usb.requestDevice({ filters: [{ vendorId: ESP_USB }] });
      if (!dev) { want = false; status('off', 'no USB board allowed yet: Connect, then USB'); return false; }
      if (!dev.opened) await dev.open();
      if (!dev.configuration) await dev.selectConfiguration(1);
      // the CDC data interface (class 10): one bulk endpoint each way. No line-control request: on this chip some
      // DTR/RTS changes reset it (that's how esptool restarts it)
      let ifc = null, epIn = 0, epOut = 0;
      for (const i of dev.configuration.interfaces) {
        const alt = i.alternates[0];
        if (alt.interfaceClass !== 10) continue;
        for (const e of alt.endpoints) if (e.type === 'bulk') { if (e.direction === 'in') epIn = e.endpointNumber; else epOut = e.endpointNumber; }
        if (epIn && epOut) { ifc = i.interfaceNumber; break; }
      }
      if (ifc === null) throw new Error('no serial data interface on that USB device');
      await dev.claimInterface(ifc);
      if (n0 !== stopN) { try { await dev.close(); } catch {} return false; }  // stopped while it opened
      const onGone = (e) => { if (e.device === dev) { navigator.usb.removeEventListener('disconnect', onGone); lost('USB unplugged'); } };
      navigator.usb.addEventListener('disconnect', onGone);
      linkUp({ kind: 'usb',
        async send(text) { const b = enc.encode(text); for (let i = 0; i < b.length; i += 16384) await dev.transferOut(epOut, b.subarray(i, i + 16384)); },
        close: async () => { gone = true; navigator.usb.removeEventListener('disconnect', onGone); try { await dev.releaseInterface(ifc); } catch {} try { await dev.close(); } catch {} } });
      (async () => {
        try { for (;;) { const r = await dev.transferIn(epIn, 16384); if (r.status !== 'ok' || !r.data) { if (r.status === 'stall') await dev.clearHalt('in', epIn); continue; } received(dec.decode(r.data, { stream: true })); } }
        catch (e) { /* unplugged or closed */ }
        lost('USB closed');
      })();
      return true;
    } catch (e) {
      if (e.name === 'NotFoundError') { want = false; status('off', 'no device chosen'); return false; }
      linkGone(`USB: ${e.message}`);
      return false;
    }
  }

  // one link at a time (HeightMap, 2026-12-22: a second socket to the same board opened 0.2 s after a heights preview, said
  // hello with take, and the board gave it to that socket: "taken" closed both, and the whole map never went). A call
  // while linked does nothing and says where it came from; a socket still opening gives way to the new one.
  let wsOpening = null;
  function oneLink(what) { console.warn(`espPanel: ${what} while linked: ignored (one link at a time). Called from:\n${new Error().stack?.split('\n').slice(2, 6).join('\n') ?? ''}`); }
  function connectWebSocket(url) {
    if (transport && (state === 'linked' || state === 'connecting')) { oneLink('connectWebSocket'); return; }
    if (wsOpening) { const old = wsOpening; wsOpening = null; old.onopen = old.onclose = old.onmessage = null; try { old.close(); } catch {} }
    want = true;
    save('ws', url);
    save('auto', '1');
    status('connecting', url);
    let ws;
    try { ws = new WebSocket(url); } catch (e) { linkGone(e.message); return; }
    wsOpening = ws;
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => { if (wsOpening === ws) wsOpening = null; linkUp({ kind: 'websocket', send: async (text) => ws.send(text), sendBin: async (buf) => ws.send(buf), close: () => ws.close() }); };
    ws.onmessage = (e) => received(typeof e.data === 'string' ? e.data + (e.data.endsWith('\n') ? '' : '\n') : '');
    ws.onclose = () => { if (wsOpening === ws) wsOpening = null; if (transport?.kind === 'websocket' || state === 'connecting') linkGone('WebSocket closed'); };
  }

  // Reconnect to the device used last time, without the picker (Bluetooth needs a device the browser
  // already allowed; Chrome lists those in getDevices). Not after the user turned the link off. If the
  // device is not on yet, the usual retries (up to every 10 s) link as soon as it is.
  async function autoConnect() {
    if (load('auto', '1') === '0') return false;
    if (transport || state === 'connecting') return true; // already linking (two callers: one link)
    const n = stopN;
    const usbHere = await usbAllowed();
    if (n !== stopN) return false;  // stopped meanwhile
    // linked or linking meanwhile (HeightMap's board turns: the USB check took seconds in a headless Edge, the page linked
    // over Wi-Fi meanwhile, and this went on to a second socket that took the board from the first)
    if (transport || state === 'connecting' || state === 'linked') return true;
    if (usbHere) { connectUsb(false); return true; }  // USB first (0.80)
    if (load('kind', '') === 'usb') return quietOther('the USB board is not plugged in');
    if (load('kind', '') === 'cloud' && cloudPairing()) { connectCloud(); return true; }
    const ws = load('ws', '');
    if (load('kind', '') === 'websocket' && ws) { connectWebSocket(ws); return true; }
    const id = load('ble', '');
    if (!id || !navigator.bluetooth?.getDevices) return false;
    const dev = (await navigator.bluetooth.getDevices()).find((d) => d.id === id);
    if (!dev) return false;
    want = true;
    try { await bleOpen(dev); return true; } catch (e) { linkGone(e.message); return false; }
  }

  async function reconnect() {
    if (!want || transport) return;
    const usbHere = await usbAllowed();
    if (!want || transport || state === 'connecting' || state === 'linked') return;  // stopped, linked or linking meanwhile
    if (usbHere) { connectUsb(false); return; }  // USB first, while it is plugged in
    if (load('kind', '') === 'usb') { quietOther('USB unplugged'); return; }  // unplugged: the cloud, else Bluetooth
    if (load('kind', '') === 'cloud') {
      // the cloud failed just now (no Wi-Fi on the board, Fred: "quand j'ai pas de wifi on bascule sur bluetooth"):
      // the Bluetooth board this browser already allowed, no picker; it comes back to the cloud by itself (cloudcode)
      const dev = Date.now() - cloudFailAt < 30000 && (opts.preferCloud ?? true) ? await allowedBle() : null;
      if (dev) { offlineWait = false; try { await bleOpen(dev); } catch (e) { linkGone(e.message); } return; }
      connectCloud(); return;
    }
    if (bleDev) { try { await bleOpen(bleDev); } catch (e) { linkGone(e.message); } }
    else { const ws = load('ws', ''); if (ws) connectWebSocket(ws); }
  }

  // Bring a page to the front on the device (the user can still change tabs). Remembered, so it is also
  // the page shown when the panel is not on the device yet (it goes there with the next layout).
  function showPage(id) {
    save('page', id);
    if (state === 'linked' && onDevice.has(id)) sendNow({ t: 'page', id });
  }

  // Slide a drawer out (or in) on the board (0.41). Its tab must be on the page shown, or on every page.
  function drawer(id, open = true) {
    if (state === 'linked') sendNow({ t: 'drawer', id, open: !!open });
  }

  function disconnect() {
    stopN++;
    want = false;
    awayCheck.asked = false;
    save('auto', '0');  // turned off on purpose: stays off when the app opens again
    clearTimeout(retryTimer);
    linkGone('turned off');
  }

  // ---- boardSettings: the ESP tab every app shares (Fred 2026-12-22: "a shared config menu would also help", from
  // B-spline's: "B-spline a deja un bon debut"). The app declares its content TYPES and its MODES (data, not code); the
  // tab shows the connect control, a tile per mode (layoutPicture), per type "On the board" and "Off the app" boxes
  // (a box changed by hand makes the mode Custom), the alternate the swap flips to, and what BOOT and PWR do. Kept per
  // app and device. The app puts the pages on the board (pushContext, panels) and hides what offSite names:
  // onChange({mode, board, offSite, partOff, alt, onAlt, keys, swapped?, app?}) each time something changes, and once
  // at the start.
  //   a type:   panels?: ['ops', 'card.*'], the app's panels it stands for: the client then puts them on the board and
  //             takes them off the screen by the boxes, with no onChange work. when?: () => bool, drawn only then (the
  //             app's step or stage; a mode takes one too). site may be a function of { board, offSite }, read at each
  //             draw (null: no box). onScreen: false: nothing of it on screen, so no "Off the app" box.
  //             aside: () => bool: chosen, but stepping aside just now (its panels aren't sent): the picture draws it back on screen
  //   initial:  {board, offSite} or a function: the set to start from, before anything is stored (else the Board |
  //             Screen choices already made for the types' panels, else the default mode)
  //   types:    [{id, kind?: a PANEL_TYPES name (gives the label and the glyph), label, glyph?: '<svg..>' (Lucide), site?: {x, y, w, h} (0-100: where the app's window shows it)}]
  //   modes:    [{id, label, title?, board: [type ids], offSite?: [type ids], partOff?: [type ids]}]
  //   default:  a mode id (else the first)
  //   actions:  [{id, label, run()}]: more choices for the keys (the swap, the board's next page and nothing are built in)
  //   keys:     {1: 'next', 2: 'swap'} by default (1 = BOOT, 2 = PWR, Palette 0.87); the user picks in the tab. A key
  //             on 'swap' with no alternate does the board's own job (BOOT: the next page) until one is picked
  //   snapshot: () => any JSON: the app's own set beyond board / offSite (B-spline: a role, its exact switches), kept
  //             when the swap leaves the main set and handed back as onChange({swapped: 'back', app})
  // partOff (B-spline, 2026-12-22): types only partly off the app (one of a type's switches), drawn as a half box;
  // any makes the mode Custom. The alternate is a mode id, or a set of its own {board, offSite, partOff?, label?, app?}
  // ("Swap with: This set now" saves one, with the snapshot). The tab returns {state, swap, setMode, set, destroy}:
  // set({board, offSite, partOff, alt}) takes a change made elsewhere in the app (its own switches), without onChange
  // One state behind every view of it (the app's tab, the Board button's menu): makeBoardSettings(spec) holds it, mount()
  // draws a view of it anywhere, and a change in one view draws them all again (client, the Board menu)
  function makeBoardSettings(spec = {}) {
    // a type's `kind` fills in the label and the icon it doesn't give itself
    const typed = (t) => {
      const k = t.kind != null && Object.hasOwn(PANEL_TYPES, t.kind) ? PANEL_TYPES[t.kind] : null;
      if (t.kind != null && !k) console.warn(`espPanel: boardSettings: no panel type "${t.kind}" (PANEL_TYPES)`);
      // over the app's own object, not a copy: a getter (B-spline's `site`) is still read at each draw
      return Object.create(t, { label: { value: t.label ?? k?.label ?? t.id }, glyph: { value: t.glyph ?? k?.glyph } });
    };
    const ask = (v, what, ...a) => { try { return typeof v === 'function' ? v(...a) : v; } catch (e) { console.warn(`espPanel: boardSettings ${what}`, e); return undefined; } };
    // the types and modes that mean something now (the app's step or stage): the others are not drawn, their boxes are kept
    const shown = (t) => t.when === undefined || !!ask(t.when, `${t.id}: when()`);
    const types = (spec.types ?? []).map(typed), modes = spec.modes ?? [], actions = spec.actions ?? [];
    const inOrder = (a) => types.map((t) => t.id).filter((id) => (a ?? []).includes(id));
    const canLeave = (a) => inOrder(a).filter((id) => types.find((t) => t.id === id).onScreen !== false);  // onScreen false: nothing of it on screen to take off
    const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
    const modeOf = (b, o, p = []) => p.length ? 'custom' : modes.find((m) => same(inOrder(m.board), b) && same(canLeave(m.offSite), o) && !inOrder(m.partOff).length)?.id ?? 'custom';
    const def = modes.find((m) => m.id === spec.default) ?? modes[0];
    const fresh = { board: inOrder(def?.board), offSite: inOrder(def?.offSite), partOff: inOrder(def?.partOff), alt: '', onAlt: false, saved: null, keys: { 1: 'next', 2: 'swap', ...(spec.keys ?? {}) } };
    // a type's own panels: `panels: ['ops', 'card.*']` (ids, a trailing * for any ending)
    const has = (t, id) => (t.panels ?? []).some((p) => p === id || (p.endsWith('*') && id.startsWith(p.slice(0, -1))));
    // nothing stored yet: the app's own `initial` set, else the Board | Screen choices made before the app had modes (a
    // type goes to the board when one of its panels was there, and off the screen as it was then), else the default mode
    const before = () => {
      const i = ask(spec.initial, 'initial()');
      if (i) return { board: i.board, offSite: i.offSite ?? [], partOff: i.partOff ?? [] };
      const ids = new Set(types.flatMap((t) => (t.panels ?? []).filter((p) => !p.endsWith('*'))));
      for (const p of ask(opts.allPanels ?? (() => []), 'allPanels()') ?? []) ids.add(p.id);
      const was = [...ids].map((id) => [id, load('place.' + id, null)]).filter(([id, w]) => w && types.some((t) => has(t, id)));
      if (!was.length) return {};
      const board = types.filter((t) => was.some(([id, w]) => w === 'device' && has(t, id))).map((t) => t.id);
      return { board, offSite: board, partOff: [] };
    };
    let st;
    if (!load('boardSettings', '')) Object.assign(fresh, before());
    try { st = { ...fresh, ...JSON.parse(load('boardSettings', '') || '{}') }; } catch { st = { ...fresh }; }
    const tidy = () => { st.board = inOrder(st.board); st.offSite = canLeave(st.offSite); st.partOff = canLeave(st.partOff).filter((id) => !st.offSite.includes(id)); };
    tidy();
    const keep = () => save('boardSettings', JSON.stringify(st));
    const copy = (v) => v == null ? v : JSON.parse(JSON.stringify(v));
    const altSet = () => typeof st.alt === 'object' && st.alt ? st.alt : modes.find((m) => m.id === st.alt) ?? null;  // the set the swap goes to
    const state = () => ({ mode: modeOf(st.board, st.offSite, st.partOff), board: [...st.board], offSite: [...st.offSite], partOff: [...st.partOff], alt: copy(st.alt), onAlt: st.onAlt, keys: { ...st.keys } });
    const tell = (extra) => { if (types.some((t) => t.panels)) refresh(); try { spec.onChange?.({ ...state(), ...extra }); } catch (e) { console.error('espPanel: boardSettings onChange', e); } };
    const useSet = (m) => { if (m) { st.board = inOrder(m.board); st.offSite = inOrder(m.offSite); st.partOff = inOrder(m.partOff); tidy(); } };
    const useMode = (id) => useSet(modes.find((x) => x.id === id));
    function swap() {  // the main set <-> the alternate; back to the set the swap left, with the app's own snapshot
      const a = altSet();
      if (!a) return;
      if (!st.onAlt) {
        let app = null;
        try { app = copy(spec.snapshot?.() ?? null); } catch (e) { console.error('espPanel: boardSettings snapshot', e); }
        st.saved = { board: st.board, offSite: st.offSite, partOff: st.partOff, app };
        useSet(a); st.onAlt = true; keep(); redraw(); tell({ swapped: 'to', app: copy(a.app ?? null) });
      } else {
        const back = st.saved; useSet(back); st.onAlt = false; keep(); redraw(); tell({ swapped: 'back', app: copy(back?.app ?? null) });
      }
    }
    // a key on 'swap' with no alternate does the board's own job (null), and is wired again when the alternate changes
    const runFor = (choice) => choice === 'next' ? null : choice === 'swap' ? (altSet() ? swap : null) : choice === 'none' ? () => {} : actions.find((a) => a.id === choice)?.run ?? null;
    const wireKeys = () => {
      keyFns = {};
      // 'none' on PWR leaves the key alone: the board does nothing with key 2 unless a page asks for it (B-spline)
      for (const k of ['1', '2']) { if (k === '2' && st.keys[k] === 'none') continue; const run = runFor(st.keys[k]); if (run) keyFns[k] = (kind) => { if (kind === 'press') run(); }; }
      refresh();
    };
    const views = new Set();
    function redraw() { for (const v of views) v(); }
    function mount(container, { connect = true, swapLabels = null } = {}) {  // swapLabels {swapTo, swapBack}: with a Swap button (the menu)
      const doc = container?.ownerDocument ?? document;
      const el = (tag, cls, text) => { const n = doc.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
      connectStyle();
      const root = el('div', 'esp-settings');
      let connCtl = null;
      if (connect) { const conn = el('div', 'esp-settings-connect'); connCtl = connectControl(conn, spec.connect ?? {}); root.append(conn); }
      const body = el('div', 'esp-settings-body');
      root.append(body);
      container?.append(root);
      const fold = { open: null };  // the boxes' fold, open or shut, kept across redraws (null: shut unless Custom)
      const v = () => drawBody(body, el, fold, swapLabels);
      views.add(v); v();
      return { element: root, remove() { views.delete(v); connCtl?.remove?.(); root.remove(); } };
    }
    function drawBody(body, el, fold = { open: null }, swapLabels = null) {
      body.replaceChildren();
      const now = modeOf(st.board, st.offSite, st.partOff);
      body.append(el('div', 'esp-settings-label', 'Mode'));
      const tiles = el('div', 'esp-settings-tiles esp-settings-seg');
      tiles.setAttribute('role', 'radiogroup');
      // one preview of the set in use (Fred, 2026-12-22: "instead of many small preview, use only one that changes when
      // changing the mode tile"): the board and the app's window as they are now, Custom included; the tiles are words
      const pic = el('div', 'esp-settings-preview');
      const seen = types.filter(shown), aside = new Set(seen.filter((t) => t.aside !== undefined && ask(t.aside, `${t.id}: aside()`)).map((t) => t.id));  // chosen, but not on the board just now
      const on = st.board.filter((id) => !aside.has(id)), glyphs = seen.filter((t) => on.includes(t.id)).map((t) => t.glyph ?? '');
      const off = inOrder(st.offSite).filter((id) => !aside.has(id));
      let win = spec.window;
      try { if (typeof win === 'function') win = win(); } catch (e) { console.warn('espPanel: boardSettings window()', e); win = undefined; }
      pic.innerHTML = layoutPicture({ board: glyphs, site: seen.map((t) => [t, ask(t.site, `${t.id}: site()`, { board: [...on], offSite: [...off] })]).filter(([, r]) => r).map(([t, r]) => ({ glyph: t.glyph, ...r, leaves: off.includes(t.id) })), window: win, width: 256 });
      for (const m of modes.filter((x) => shown(x) || x.id === now)) {
        const b = el('button', 'esp-settings-tile' + (now === m.id ? ' on' : ''));
        b.type = 'button'; b.title = m.title ?? m.label;
        b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(now === m.id));
        b.append(el('span', 'esp-settings-name', m.label));
        b.addEventListener('click', () => { useMode(m.id); st.onAlt = false; keep(); redraw(); wireKeys(); tell(); });
        tiles.append(b);
      }
      body.append(tiles, pic);
      // the swap in one tap (B-spline, 2026-12-23: a phone's header has no room for its own Swap button). Only with an
      // alternate; greyed when its mode is already the one in use, as there is nothing to swap to
      const alt = swapLabels && altSet();
      if (alt) {
        const b = el('button', 'esp-settings-swap', st.onAlt ? swapLabels.swapBack : swapLabels.swapTo.replace('{mode}', () => alt.label ?? 'Custom'));
        b.type = 'button'; b.disabled = !st.onAlt && now === st.alt;
        b.addEventListener('click', swap);
        body.append(b);
      }
      // the boxes folded (Fred, 2026-12-22: "we can collapse the checkbox maybe?"): the tiles say it all; open them to
      // make your own set (open by itself on Custom)
      const det = el('details', 'esp-settings-fold');
      det.open = fold.open ?? now === 'custom';
      const sum = el('summary', 'esp-settings-sum');
      sum.append(el('span', null, now === 'custom' ? 'Custom: your own choice' : 'Choose page by page'), el('span', 'esp-settings-chev'));
      det.append(sum);
      det.addEventListener('toggle', () => { fold.open = det.open; });
      const table = el('div', 'esp-settings-types');
      table.append(el('span', 'esp-settings-head', ''), el('span', 'esp-settings-head', 'On the board'), el('span', 'esp-settings-head', 'Off the app'));
      for (const t of seen) {
        const box = (list, key) => {
          const c = el('input'); c.type = 'checkbox'; c.checked = list.includes(t.id); c.setAttribute('aria-label', `${t.label}: ${key === 'board' ? 'on the board' : 'off the app'}`);
          if (key === 'offSite' && st.partOff.includes(t.id)) { c.indeterminate = true; c.title = 'Partly off the app'; }  // a click makes it all off
          c.addEventListener('change', () => {
            st.partOff = st.partOff.filter((x) => x !== t.id);
            const cur = new Set(st[key]); if (c.checked) cur.add(t.id); else cur.delete(t.id);
            st[key] = inOrder([...cur]);
            if (key === 'board' && !c.checked) st.offSite = st.offSite.filter((x) => x !== t.id);  // off the board: back in the app
            if (key === 'offSite' && c.checked && !st.board.includes(t.id)) st.board = inOrder([...st.board, t.id]);  // off the app: on the board
            st.onAlt = false; keep(); redraw(); tell();
          });
          return c;
        };
        table.append(el('span', 'esp-settings-type', t.label), box(st.board, 'board'), t.onScreen === false ? el('span') : box(st.offSite, 'offSite'));
      }
      det.append(table);
      if (seen.length) body.append(det);
      const sel = (label, value, options, onPick) => {
        const row = el('label', 'esp-settings-row'); row.append(el('span', null, label));
        const s = el('select'); for (const [v, l] of options) { const o = el('option', null, l); o.value = v; s.append(o); }
        s.value = value; s.addEventListener('change', () => onPick(s.value)); row.append(s); return row;
      };
      body.append(el('div', 'esp-settings-label esp-settings-sep', 'Board buttons'));
      const choices = (k) => [...(k === '1' ? [['next', 'Next page']] : []), ['swap', 'Swap mode'], ...actions.map((a) => [a.id, a.label]), ['none', 'Nothing']];
      body.append(sel('BOOT, short press', st.keys['1'], choices('1'), (v) => { st.keys['1'] = v; keep(); redraw(); wireKeys(); tell(); }));
      body.append(sel('PWR, short press', st.keys['2'], choices('2'), (v) => { st.keys['2'] = v; keep(); redraw(); wireKeys(); tell(); }));
      const own = typeof st.alt === 'object' && st.alt;
      const altOpts = [['', 'None'], ...modes.map((m) => [m.id, m.label]), ...(own ? [['=own', own.label ?? 'Custom']] : []), ['=now', 'This set now']];
      body.append(sel('Swap with', own ? '=own' : st.alt, altOpts, (v) => {
        if (v === '=own') return;
        if (v === '=now') {  // the set on screen now, with the app's own snapshot, becomes the alternate
          let app = null;
          try { app = copy(spec.snapshot?.() ?? null); } catch (e) { console.error('espPanel: boardSettings snapshot', e); }
          st.alt = { board: [...st.board], offSite: [...st.offSite], partOff: [...st.partOff], label: 'Custom', app };
        } else st.alt = v;
        st.onAlt = false; keep(); redraw(); wireKeys(); tell();
      }));
      if (st.keys['1'] === 'swap' || st.keys['2'] === 'swap') if (!altSet()) body.append(el('div', 'esp-settings-note', 'Until you pick what to swap with, the button does its usual job'));
    }
    wireKeys(); tell();
    return {
      spec, views, mount,
      // a panel of the app -> where its types put it: { where: 'device' | 'screen', off: it leaves the screen }; null: no type's
      placeOf(id) {
        const mine = types.filter((t) => has(t, id)), on = mine.filter((t) => st.board.includes(t.id));
        return mine.length ? { where: on.length ? 'device' : 'screen', off: on.some((t) => st.offSite.includes(t.id)) } : null;
      },
      place(id, where) {  // a Board | Screen switch elsewhere (placementControl, the app): its types' boxes, both at once as there
        const mine = types.filter((t) => has(t, id)).map((t) => t.id), rest = (a) => a.filter((x) => !mine.includes(x));
        st.board = rest(st.board); st.offSite = rest(st.offSite); st.partOff = rest(st.partOff);
        if (where === 'device') { st.board.push(...mine); st.offSite.push(...mine); }
        tidy(); st.onAlt = false; keep(); redraw(); tell();
      },
      get state() { return state(); },
      swap,
      setMode(id) { useMode(id); st.onAlt = false; keep(); redraw(); wireKeys(); tell(); },
      set(p = {}) {  // a change made elsewhere in the app: kept and drawn, no onChange (the app made it); the swap's way back stays
        for (const k of ['board', 'offSite', 'partOff']) if (Array.isArray(p[k])) st[k] = p[k];
        if ('alt' in p) st.alt = copy(p.alt) ?? '';
        tidy(); keep(); redraw(); wireKeys();
      },
      release() { keyFns = {}; refresh(); },
      redraw() { redraw(); },  // the tab and the menu drawn again (a spec.window that changed: B-spline's Fusion mode landing late)
    };
  }
  // boardSettings(container, spec): the shared ESP tab in the app's settings, as before; the same spec also gives the
  // Board button's menu its Mode, boxes, swap and keys. container null: the menu only (no tab)
  let bsCtl = null;
  function boardSettings(container, spec = {}) {
    if (typeof document === 'undefined') return null;
    if (!bsCtl || bsCtl.spec !== spec) {
      bsCtl = makeBoardSettings(spec);
      if (menuOpen) { const { anchor, o, sheet } = menuOpen; closeMenu(); openMenu(anchor, o, sheet); }  // an open menu: the new state (B-spline: a remount left it on the old one)
    }
    const c = bsCtl, view = container ? c.mount(container, { connect: spec.connectControl !== false }) : null;
    return {
      get state() { return c.state; },
      swap: c.swap, setMode: c.setMode, set: c.set, redraw: c.redraw,
      // a newer boardSettings owns the keys now: an old tab's destroy leaves them (B-spline: a remount's late destroy cleared them)
      destroy() { view?.remove(); if (bsCtl === c) { c.release(); bsCtl = null; if (menuOpen) closeMenu(); } },
    };
  }

  return {
    boardSettings,                            // boardSettings(el, {types, modes, default, actions, keys, snapshot, onChange}): the shared ESP tab
    openMenu: (o) => openMenuNow(o),          // openMenu(): opens the Board button's menu (a sheet when the button is hidden); false: no Board button
    closeMenu: () => closeMenu(),
    keys(map) { keyFns = { ...map }; refresh(); },  // keys({1: fn | null, 2: fn | null}): the board's BOOT / PWR to the app (press, hold)
    connectBluetooth: async () => { save('kind', 'bluetooth'); return connectBluetooth(); },
    restartBoard() {                          // restarts the board (0.89): over Bluetooth or USB only, no password (someone is at it)
      if (state !== 'linked' || !['bluetooth', 'usb'].includes(transport?.kind)) throw new Error('a restart needs the board linked over Bluetooth or USB');
      if (!fwAtLeast('0.89')) throw new Error('this board restarts from here from 0.89 on');
      sendNow({ t: 'restart' });
    },
    installFirmware,                          // installFirmware(bin, {sha256, version, onProgress}): a version over Bluetooth (0.78)
    connectWebSocket: (url) => { save('kind', 'websocket'); connectWebSocket(url); },
    connectUsb: () => connectUsb(true),        // the board on a USB cable (0.80): Android Chrome (WebUSB) or a computer (Web Serial)
    autoConnect,
    connectCloud: (o = {}) => connectAuto({ ...o, via: 'cloud' }),  // the cloud link: asks for the board's code the first time (o.askCode)
    pairCloud,                                // pairCloud(code) -> {board, name}: pair with the 6 digits on the board's waiting screen
    forgetCloud,                              // forget the pairing (the next cloud connect asks for a code)
    get cloudPaired() { const p = cloudPairing(); return p ? { board: p.board, name: p.name } : null; },
    connect: connectAuto,                     // connect({via, host, url, askCode}) from a user click: Wi-Fi on http pages; on https the cloud when paired or without Bluetooth (the iPad), else Bluetooth
    connectControl,                           // connectControl(el, {title, via, host, labels}): the ready-made dot + text + button
    connectButton,                            // connectButton(el, {title, via, host, labels, onLinkedClick}): the compact one for a header
    disconnect,
    set,
    refresh,
    setPlacement,
    placement,
    get skinOverride() { return skinOverride(); }, // the user's skin changes for this app
    setSkinOverride,                              // setSkinOverride({ radius: 0, buttons: 'outline' }); null = back to the app's
    showPage,
    drawer,                                   // drawer(id, open = true): slide a drawer out / in (0.41)
    motion,                                   // motion(rate, cb): tilt readings {x, y, z, roll, pitch}; motion(0) stops (0.39)
    takeOver: () => { takeNext = true; want = true; holder = null; retry = 0; reconnect(); }, // after 'busy': take the device on purpose
    get holder() { return holder; }, // after 'busy': { app: {id, name}, via, for_s }
    placementControl,
    image,                                    // image(id, canvas | bitmap | img | jpeg Blob, {fit, quality, background}) -> Promise<shown | null>
    model,                                    // model(id, {positions, indices}, {light, full, key}) -> Promise<meshed | null> (0.59; key 0.65: a kept piece shows at once)
    heights,                                  // heights(id, {data, w, h, size, base, walls, colors, colorIndex | rgba, mask | empty | NaN}, {key}) -> Promise<meshed | null>: a relief as a height map (board 0.91)
    get kept() { return { ...keptOnBoard }; }, // the pieces the board keeps for this app: model id -> key (0.65, after hello)
    imageSize: (id) => imgBox.get(id) ?? null, // [w, h] of an image widget's box on the device, to render to fit
    get state() { return state; },
    get device() { return device; },
    get onDevice() { return new Set(onDevice); },
    get offScreen() { return new Set(offScreen); },  // the panels on the board that left the screen
    redrawSettings: () => bsCtl?.redraw(),    // the boardSettings tab and menu drawn again (the app's step changed); the profile calls it
    destroy() {
      closeMenu();  // B-spline: an open menu outlived the link
      disconnect(); clearInterval(keepAlive);
      clearTimeout(awayCheck.timer); awayCheck.opts.clear(); awayCheck.watchCtl?.abort();   // the board check stops with the link
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
    },
    _send: sendNow, // tests only (dev messages, SPEC 8.2)
  };
}
