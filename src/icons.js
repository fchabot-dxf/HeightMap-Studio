// src/icons.js — Every icon HeightMap Studio shows, in ONE table: role -> icon file. Change an icon here, nowhere else.
//
// Icons are Lucide (Fred's one UI icon library), copied into src/icons/lucide/ one file per icon with their licence
// comment (lucide-static 1.94.0, ISC: src/icons/lucide/LICENSE), from https://fchabot-assets.pages.dev/lucide/icons/.
// Served with the app, so they work offline. A custom icon goes in src/icons/custom/, marked `custom: '<file>'`
// here, and only after Fred approved it (shared at fchabot-assets.pages.dev/custom-icons/, copied from
// D:/APPS/fred-assets/custom-icons/ with width / height 24 added so it sizes like the others). One so far: Tune's
// feature-mesh, coloured (it keeps its own fills).
//
// In the page: <svg data-icon="role" width="16" height="16"></svg> is a placeholder of the right size, replaced by the
// icon (its other attributes, such as class, kept). In code: icon(role, size) gives the markup once iconsReady resolved.
export const ICONS = {
  projects: { lucide: 'folder' },
  camera: { lucide: 'camera' },
  'open-photo': { lucide: 'image' },
  analyze: { lucide: 'sparkles' },
  undo: { lucide: 'undo-2' },
  redo: { lucide: 'redo-2' },
  'tab-prep': { lucide: 'image' }, // the shared panel kinds' icons (esp32-lab PANEL_TYPES: photo, settings; Fred, 2026-12-23)
  'tab-brush': { lucide: 'brush' },
  'tab-size': { lucide: 'ruler' },
  'tab-tune': { lucide: 'sliders-horizontal' },
  'tab-sculpt': { lucide: 'brush' },
  'tab-export': { lucide: 'download' },
  replace: { lucide: 'folder' },
  'take-photo': { lucide: 'camera' },
  close: { lucide: 'x' },
  rename: { lucide: 'pencil' },
  delete: { lucide: 'trash-2' },
  'no-thumb': { lucide: 'image' },
  // the Projects window's folders and project files (Fred, 2026-12-24)
  folder: { lucide: 'folder' },
  'new-folder': { lucide: 'folder-plus' },
  'move-to-folder': { lucide: 'folder-input' },
  'to-file': { lucide: 'file-down' },
  'open-file': { lucide: 'file-up' },
  back: { lucide: 'chevron-left' },
  'view-grid': { lucide: 'layout-grid' }, // the Projects window: thumbnails or a list (kept per device)
  'view-list': { lucide: 'list' },
  'new-file': { lucide: 'file-plus' }, // New file (a blank canvas: size templates, Base height; new-file.js)
  swap: { lucide: 'arrow-left-right' }, // New file: turn width x height
  export: { lucide: 'download' }, // the header's Export button (opens the Export window)
  'clear-canvas': { lucide: 'brush-cleaning' }, // the header's Clear canvas (one undo step)
  'view-drawer': { lucide: 'eye' }, // the ESP board's View drawer tab (Fred: eye or sun)
  'light-normal': { lucide: 'sun' }, // the 3D light button, one icon per light (view3d.js)
  'light-low': { lucide: 'sunset' },
  'light-follow': { lucide: 'flashlight' },
  'light-custom': { lucide: 'lamp-desk' },
  // the brush card's tools (app.js syncBrushLabels; Fred, 2026-12-24: Paint and Height both the brush)
  'brush-crop': { lucide: 'crop' }, // the Photo step's Off (the picture is cropped then)
  'brush-off': { lucide: 'mouse-pointer-2' }, // the Heightmap step's Select (no brush; Fred, 2026-12-24)
  'brush-paint': { lucide: 'brush' }, // Photo Paint, Heightmap Height
  'brush-burn': { lucide: 'flame' },
  'brush-blur': { lucide: 'droplet' }, // Blur on both steps
  'brush-erase': { lucide: 'eraser' },
  'brush-magic': { lucide: 'wand-sparkles' },
  'brush-restore': { lucide: 'history' },
  'brush-raise': { lucide: 'arrow-up-from-line' }, // Height's Raise | Lower switch
  'brush-lower': { lucide: 'arrow-down-to-line' },
  // the toolbar's Size and Tune (Fred, 2026-12-24: Tune is his feature-mesh, approved 2026-12-23 in b-spline)
  'tool-size': { lucide: 'ruler' },
  'tool-tune': { custom: 'feature-mesh' },
  // the Layers panel (layers-panel.js): its title, each row's eye, add / duplicate / delete
  layers: { lucide: 'layers' },
  eye: { lucide: 'eye' },
  'eye-off': { lucide: 'eye-off' },
  'layer-add': { lucide: 'plus' },
  duplicate: { lucide: 'copy' },
};
export const iconFile = (role) => { const e = ICONS[role]; return e && (e.custom ? `icons/custom/${e.custom}.svg` : `icons/lucide/${e.lucide}.svg`); };

const markup = new Map(); // file -> the <svg> element's markup (the licence comment stays in the file)
// loaded in a page only: Node tests import ICONS / iconFile and read the files themselves
// A failed load is tried twice more (0.3 s, then 1 s later): ~45 files at once can meet a busy server or a weak phone
// link, and one refused request would otherwise leave that icon blank until a reload (seen in a local test run).
export const iconsReady = typeof document === 'undefined' ? Promise.resolve() : Promise.all([...new Set(Object.keys(ICONS).map(iconFile))].map(async (file) => {
  for (const wait of [0, 300, 1000]) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    try {
      const r = await fetch(new URL(`./${file}`, import.meta.url));
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const text = await r.text();
      markup.set(file, text.slice(text.indexOf('<svg')).trim());
      return;
    } catch (err) {
      if (wait === 1000) console.warn(`icons: ${file} not loaded`, err); // a missing icon leaves its placeholder (blank, same size)
    }
  }
}));

/** The icon's SVG markup at `size` px, hidden from screen readers (the button names itself); '' until loaded. */
export function icon(role, size = 16) {
  const src = markup.get(iconFile(role));
  if (!src) return '';
  return src.replace(/\swidth="[^"]*"/, ` width="${size}"`).replace(/\sheight="[^"]*"/, ` height="${size}"`).replace('<svg', '<svg aria-hidden="true"');
}

/** Replace every <svg data-icon> placeholder under `root` by its icon, at the placeholder's size, keeping its class. */
export function fillIcons(root = document) {
  for (const ph of root.querySelectorAll('svg[data-icon]')) {
    const html = icon(ph.dataset.icon, Number(ph.getAttribute('width')) || 16);
    if (!html) continue;
    const t = document.createElement('template');
    t.innerHTML = html;
    const svg = t.content.firstElementChild;
    if (ph.getAttribute('class')) svg.setAttribute('class', `${svg.getAttribute('class') ?? ''} ${ph.getAttribute('class')}`.trim());
    svg.dataset.iconRole = ph.dataset.icon;
    ph.replaceWith(svg);
  }
}
