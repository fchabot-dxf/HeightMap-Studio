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

// Material Symbols (Outlined, Apache-2.0) by name: icon 'ms:content_cut' (0.40). The font sits next to
// this file (copy material-symbols-outlined.woff2 along with it) or at opts.iconFont; it loads only
// when an ms: icon is first used. Names: https://fonts.google.com/icons
const MS_FAMILY = 'EspPanel Material Symbols';
const msFonts = new Map(); // url -> Promise<boolean>
function loadMsFont(url) {
  if (!msFonts.has(url)) msFonts.set(url, (async () => {
    const f = new FontFace(MS_FAMILY, `url(${url})`);
    await f.load(); document.fonts.add(f); return true;
  })().catch((e) => { console.warn('espPanel: the Material Symbols font did not load from', url, e); return false; }));
  return msFonts.get(url);
}
const MS_DEFAULT_URL = () => new URL('./material-symbols-outlined.woff2', import.meta.url).href;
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
:where(.esp-connect-icon svg){display:block}
:where(.esp-toast){position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483647;
  background:#222;color:#fff;padding:8px 14px;border-radius:8px;font:inherit;font-size:14px;
  box-shadow:0 2px 10px rgba(0,0,0,.35);opacity:0;transition:opacity .2s;pointer-events:none;
  border-left:4px solid var(--esp-toast-c,#888888)}
:where(.esp-toast[data-kind=ok]){--esp-toast-c:#2ecc71}
:where(.esp-toast[data-kind=warn]){--esp-toast-c:#f0a020}
:where(.esp-toast[data-shown]){opacity:1}`;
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
    onStatusCb({ state: s, message, device: device?.device ?? null, transport: transport?.kind ?? null });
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
    if (transport?.sendBin) {  // Wi-Fi: binary parts [id length][id][more][bytes]
      const step = max - idb.length - 16;
      for (let i = 0; i < jpg.length; i += step) {
        const part = jpg.subarray(i, i + step), buf = new Uint8Array(2 + idb.length + part.length);
        buf[0] = idb.length; buf.set(idb, 1); buf[1 + idb.length] = i + step < jpg.length ? 1 : 0; buf.set(part, 2 + idb.length);
        const t = transport;
        lastTx = Date.now();
        chain = chain.then(() => t.sendBin(buf)).catch((e) => { console.warn('espPanel: send failed', e); });
      }
      return chain;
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
  const placement = (id) => load('place.' + id, opts.placement?.[id] ?? 'screen');
  function setPlacement(id, where) {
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
  function placementControl(container, { title = 'ESP panel' } = {}) {
    const root = document.createElement('div');
    root.className = 'esp-place';
    root.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;align-items:center;font:inherit;color:inherit';
    const draw = () => {
      for (const p of panelsNow()) knownPanels.set(p.id, p);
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
  const bleOk = () => typeof navigator !== 'undefined' && !!navigator.bluetooth;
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
  function connectAuto(o = {}) {  // from a user click: Bluetooth's picker needs one
    awayCheck.asked = true;
    takeNext = true; holder = null; retry = 0;
    const via = o.via ?? 'auto';
    const url = o.url ?? `ws://${o.host ?? 'esp32-lab.local'}:82/panel`;
    if (via === 'wifi' || (via === 'auto' && wsOk())) { save('kind', 'websocket'); connectWebSocket(url); return true; }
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
    const L = { connect: 'Connect', stop: 'Stop', disconnect: 'Disconnect', takeOver: 'Take over', bluetooth: 'Bluetooth',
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
      const via = transport?.kind === 'bluetooth' ? 'Bluetooth' : transport?.kind === 'websocket' ? 'Wi-Fi' : '';
      const who = holder?.app?.name ?? holder?.app?.id ?? 'another app';
      const words = state === 'linked' ? `${title}: linked${via ? ` (${via})` : ''}`
        : state === 'connecting' ? `${title}: connecting…`
        : state === 'lost' ? `${title}: lost, retrying…`
        : state === 'busy' ? `${title}: in use by ${who}`
        : state === 'taken' ? `${title}: taken by ${takenBy || who}`
        : state === 'version' ? `${title}: ${lastMsg}`
        : `${title}: off`;
      if (compact) {
        const [word, act, hint] = state === 'linked' ? [L.linked, o.onLinkedClick ? () => o.onLinkedClick() : () => disconnect(), o.onLinkedClick ? '' : 'click to disconnect']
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
        if ((o.via ?? 'auto') === 'auto' && wsOk() && bleOk()) root.append(btn('esp-connect-alt', L.bluetooth, () => connectAuto({ ...o, via: 'bluetooth' })));
        if (state === 'off' && lastMsg && lastMsg !== 'turned off') { const m = document.createElement('span'); m.className = 'esp-connect-msg'; m.textContent = lastMsg; root.append(m); }
      }
    };
    const onMsg = (m) => { lastMsg = m; };
    msgListeners.add(onMsg);
    controls.add(draw);
    if (o.hideWhenAway) { awayCheck.opts.add(o); awayKick(); }
    draw();
    container?.append(root);
    return { element: root, redraw: draw, remove() { controls.delete(draw); msgListeners.delete(onMsg); awayCheck.opts.delete(o); root.remove(); } };
  }
  const connectButton = (container, o = {}) => connectControl(container, { ...o, compact: true });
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
      if (next.has(p.id)) { hideStyle(); p.element.setAttribute('data-esp-placed', 'device'); }
      else p.element.removeAttribute('data-esp-placed');
    }
    const changed = next.size !== onDevice.size || [...next].some((i) => !onDevice.has(i));
    onDevice = next;
    if (changed) onLayoutChange(new Set(onDevice));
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
        taking = false;
        clearTimeout(helloTimer);
        device = m;
        if (m.v !== PROTO_V) {
          if (PROTO_V > m.v) sendNow({ t: 'error', code: 'version', msg: `app speaks v${PROTO_V}`, about: 'hello' });
          status('version', `the device speaks protocol v${m.v}, this app v${PROTO_V}: update the ${PROTO_V > m.v ? 'device' : 'app'}`);
          showOnScreen();
          return;
        }
        retry = 0;
        {
          const from = m.took?.app?.name ?? '';  // this connect took the board from that app
          status('linked', from ? `took the board from ${from}` : '');
          if (awayCheck.asked) toast(from ? `Took the board from ${from}` : 'Board connected', 'ok');  // a connect the user asked for
          awayCheck.asked = false;
        }
        sync();
        if (motionRate) sendNow({ t: 'motion', rate: motionRate }); // tilt was on: on again after a reconnect
        break;
      case 'motion': try { motionCb?.(m); } catch (e) { console.error('espPanel: motion callback', e); } break;
      case 'need': sendIcons(m.icons ?? []); break;
      case 'sizes': for (const [id, wh] of Object.entries(m.images ?? {})) imgBox.set(id, wh); break;
      case 'shown': imageDone(m.id, m); break;
      case 'event':
        if (m.rev !== rev && m.kind !== 'up') return; // from an older layout (SPEC 4.2); an "up" always counts: a jog must stop
        // the board shows this value already: keep it as the one to send with the next layout, so a resend never
        // brings back an older one (the app's answer goes on top if it changes it)
        if (m.kind === 'value' && 'value' in m && m.id in values) mergeInto(values, { [m.id]: { value: m.value } });
        onEvent(m);
        break;
      case 'page': if (m.id) save('page', m.id); break;
      case 'ping': sendNow({ t: 'pong', n: m.n }); break;
      case 'pong': break;
      case 'error':
        if ((m.code === 'busy' || m.code === 'taken') && m.for && m.for !== app.id) break; // meant for another app on a shared Bluetooth link
        if (m.code === 'busy' && taking) break; // the "busy" sent on connect, before our take-over hello landed
        if (m.code === 'taken') { takenBy = m.by?.app?.name ?? (m.msg ?? '').replace(/^taken over by /, ''); toast(`${takenBy || 'Another app'} took the board`, 'info'); }
        if (m.code === 'busy' || m.code === 'taken') { refused(m.code, m.msg ?? '', m.holder ?? null); break; }
        if (m.code === 'bad-image') for (const id of imgQ.keys()) imageDone(id, null);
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
    transport = t;
    rxBuf = '';
    lastRx = Date.now();
    status('connecting', 'saying hello');
    taking = takeNext; takeNext = false;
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

  function linkGone(why) {
    clearTimeout(helloTimer);
    const t = transport;
    transport = null;
    device = null;
    for (const q of imgQ.values()) { clearTimeout(q.timer); q.job?.resolve(null); q.next?.resolve(null); }
    imgQ.clear(); imgBox.clear();
    try { t?.close(); } catch (e) { report(`closing the link failed: ${e.message}`); }
    showOnScreen(); // the panels come back at once (SPEC 8.7)
    if (!want) { status('off', why); return; }
    status('lost', why);
    const delay = Math.min(4000, 1000 * 2 ** retry++); // at most 4 s: the board shows up fast once it is on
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
        for (let i = 0; i < bytes.length; i += BLE_WRITE) await rx.writeValueWithResponse(bytes.slice(i, i + BLE_WRITE));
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

  function connectWebSocket(url) {
    want = true;
    save('ws', url);
    save('auto', '1');
    status('connecting', url);
    let ws;
    try { ws = new WebSocket(url); } catch (e) { linkGone(e.message); return; }
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => linkUp({ kind: 'websocket', send: async (text) => ws.send(text), sendBin: async (buf) => ws.send(buf), close: () => ws.close() });
    ws.onmessage = (e) => received(typeof e.data === 'string' ? e.data + (e.data.endsWith('\n') ? '' : '\n') : '');
    ws.onclose = () => { if (transport?.kind === 'websocket' || state === 'connecting') linkGone('WebSocket closed'); };
  }

  // Reconnect to the device used last time, without the picker (Bluetooth needs a device the browser
  // already allowed; Chrome lists those in getDevices). Not after the user turned the link off. If the
  // device is not on yet, the usual retries (up to every 10 s) link as soon as it is.
  async function autoConnect() {
    if (load('auto', '1') === '0') return false;
    if (transport || state === 'connecting') return true; // already linking (two callers: one link)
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
    want = false;
    awayCheck.asked = false;
    save('auto', '0');  // turned off on purpose: stays off when the app opens again
    clearTimeout(retryTimer);
    linkGone('turned off');
  }

  return {
    connectBluetooth: async () => { save('kind', 'bluetooth'); return connectBluetooth(); },
    connectWebSocket: (url) => { save('kind', 'websocket'); connectWebSocket(url); },
    autoConnect,
    connect: connectAuto,                     // connect({via, host, url}) from a user click: Wi-Fi on http pages, Bluetooth on https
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
    imageSize: (id) => imgBox.get(id) ?? null, // [w, h] of an image widget's box on the device, to render to fit
    get state() { return state; },
    get device() { return device; },
    get onDevice() { return new Set(onDevice); },
    destroy() {
      disconnect(); clearInterval(keepAlive);
      clearTimeout(awayCheck.timer); awayCheck.opts.clear(); awayCheck.watchCtl?.abort();   // the board check stops with the link
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
    },
    _send: sendNow, // tests only (dev messages, SPEC 8.2)
  };
}
