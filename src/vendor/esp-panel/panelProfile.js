// panelProfile.js: an app's ESP Panel palette described as DATA (a profile) plus a small adapter.
//
// Every app is structured differently, so nothing here knows any app. An agent integrating an app
// writes two things in that app's repo (guide: panel/INTEGRATING.md):
//
//   1. a PROFILE (data): panels, widgets, which state each widget shows, which action it runs, which
//      sections appear when (contextual), and where each theme colour comes from.
//   2. an ADAPTER (the only code touching the app):
//        get(key)            -> the current value of a state key ('tool', 'snap.grid', 'line.length'...)
//        subscribe(onChange) -> call onChange() whenever that state may have changed; returns unsubscribe
//        run(action, ev)     -> do an action ('tool.line', 'undo'...); ev = the device event
//        set?(key, value, ev)-> write a bound value (widgets with `bind` and no `action`)
//        icon?(name)         -> SVG markup for an icon name
//        theme?()            -> { bg, panel, ... } colours, when the app keeps them in JS
//        onLayoutChange?(onDevice, offScreen) -> a panel left or came back: resize the main view (offScreen: those
//          of the board's that left the screen: all, unless a boardSettings type keeps one on both)
//
//   const link = mountPanelProfile(profile, adapter, { storage: localStorage, onStatus });
//   link.connectControl(toolbarEl);   // the ready-made connect (or connectButton.onclick = () => link.connect())
//
// Contextual by pane: any window pane can bring its own layout while it is active, and give it back:
//   const ctx = link.pushContext({ id: 'preview', panels: [...], adapter: { run, get } });  // partial adapter: falls back to the app's
//   ...                     // the most recently pushed context is shown on the device
//   ctx.release();          // the pane closed: the previous context, else the general palette (profile.panels)
// With no context and no general palette, the device shows its splash screen (it never keeps a stale layout).
//
// Profile widgets are SPEC 5 widgets plus these keys (all optional):
//   bind: 'key'          value shown = adapter.get(key); a value event writes it (adapter.set) unless `action`
//   action: 'name'       tap / value / edit events run adapter.run(name, ev)
//   (an `input` or `number` with bind and no action: an edit event asks on the app's screen, with
//    options.askText(label, current, item) -> Promise<string|null>, else the browser's prompt, and sets it)
// Panel keys besides id / title / items: when (shown only while true), front (a condition: the moment it
// becomes true, this page comes to the front on the device; or { changes: 'key', when?: cond }: whenever
// that value changes), header (the header bar's text on this page).
// profile.contexts: [{ id, panels }] declared up front (their placement switches show from the start);
// pushContext({ id }) then needs no panels.
//   label / min / max / step / big / unit / decimals / wrap / options: a value, or a function / {bind: 'key'} giving
//                        it now: sent with `set` when it changes, no new layout (a knob retargeted at runtime)
//                        (a list: bind to { rows, selected } or a rows array; its select / tick / menu /
//                        reorder events go to its action, with ev.row, ev.value, ev.item, ev.to)
//   lit / enabled / when: a condition. `when` on any item (sections too) leaves the item out while false:
//                        that is how a palette is contextual (a "Line" section: when {bind:'tool', eq:'line'}).
//   icon: 'name'         adapter.icon(name) -> SVG; or svg: '<svg...>' directly
// Conditions: 'key' (truthy) | {bind, eq} | {bind, in: [...]} | {bind, ne} | {not: cond} | {all: [...]} | {any: [...]}
//
// Skin (SPEC 5.3): profile.skin maps what the board can vary (hello.skin lists it) onto this app's look.
//   Colours: bg panel raised header headerInk text dim accent onAccent border good warn danger sectionInk sectionRule, each
//     '--css-var' (read on profile.skinFrom / themeFrom, default the page root) | '#rrggbb' or any CSS colour |
//     { from: 'css selector', prop: 'background-color' } (an element's computed colour: the safest, since
//     a variable's name does not always say what is painted).
//   radius (0..16), borderWidth (0..2): a number | '--css-var' | { from, prop: 'border-radius' }.
//   labelCase: 'none' | 'upper' | { from, prop: 'text-transform' };  labelWeight: 'regular' | 'bold' |
//     { from, prop: 'font-weight' };  density: 'normal' | 'compact';  buttons: 'filled' | 'outline' | 'flat';
//     active: 'fill' | 'ring';  tabs: 'underline' | 'pill'.
//   Any value may be a function returning one of these. profile.theme (colours only, older) still works.
//   adapter.skin?.() (or adapter.theme?.()) overrides; the user's own changes (link.setSkinOverride) win.
// Read again on every refresh, and when the page's class / style / data-theme attributes change
// (profile.themeWatch, default true).

import { createPanelLink, toHex } from './espPanel.js';

function test(cond, get) {
  if (cond === undefined || cond === null) return true;
  if (typeof cond === 'boolean') return cond;
  if (typeof cond === 'string') return !!get(cond);
  if (cond.not !== undefined) return !test(cond.not, get);
  if (cond.all) return cond.all.every((c) => test(c, get));
  if (cond.any) return cond.any.some((c) => test(c, get));
  const v = get(cond.bind);
  if ('eq' in cond) return v === cond.eq;
  if ('ne' in cond) return v !== cond.ne;
  if (cond.in) return cond.in.includes(v);
  return !!v;
}

export function readTheme(spec, root, extra) {
  const out = {};
  const rootEl = typeof root === 'string' ? document.querySelector(root) : root ?? document.documentElement;
  for (const [k, src] of Object.entries(spec ?? {})) {
    let raw = null;
    try {
      if (typeof src === 'string' && src.startsWith('--')) raw = rootEl && getComputedStyle(rootEl).getPropertyValue(src).trim();
      else if (typeof src === 'string') raw = src;
      else if (src?.from) { const el = document.querySelector(src.from); raw = el && getComputedStyle(el).getPropertyValue(src.prop ?? 'color').trim(); }
    } catch (e) { console.warn('panelProfile: theme', k, e); }
    const hex = toHex(raw);
    if (hex) out[k] = hex;
    else if (raw !== null) console.warn(`panelProfile: theme ${k}: "${raw}" is not a colour`);
  }
  for (const [k, v] of Object.entries(extra ?? {})) { const hex = toHex(v); if (hex) out[k] = hex; }
  return out;
}

const SKIN_COLOURS = new Set(['bg', 'panel', 'raised', 'header', 'headerInk', 'text', 'dim', 'accent', 'onAccent', 'border', 'good', 'warn', 'danger', 'sectionInk', 'sectionRule']);
const SKIN_CHOICES = { density: ['normal', 'compact'], labelCase: ['none', 'upper'], labelWeight: ['regular', 'bold'],
  buttons: ['filled', 'outline', 'flat'], active: ['fill', 'ring'], tabs: ['underline', 'pill'] };
export function readSkin(spec, root, extra) {
  const out = {};
  const rootEl = typeof root === 'string' ? document.querySelector(root) : root ?? document.documentElement;
  const css = (src) => {
    if (typeof src === 'string' && src.startsWith('--')) return rootEl ? getComputedStyle(rootEl).getPropertyValue(src).trim() : null;
    if (src?.from) { const el = document.querySelector(src.from); return el ? getComputedStyle(el).getPropertyValue(src.prop ?? 'color').trim() : null; }
    return src;
  };
  for (const [k, given] of Object.entries({ ...spec, ...extra })) {
    try {
      const raw = css(typeof given === 'function' ? given() : given);
      if (raw === null || raw === undefined || raw === '') { console.warn(`panelProfile: skin ${k}: nothing to read`); continue; }
      if (SKIN_COLOURS.has(k)) { const hex = toHex(raw); if (hex) out[k] = hex; else console.warn(`panelProfile: skin ${k}: "${raw}" is not a colour`); }
      else if (k === 'radius' || k === 'borderWidth') {
        const n = parseFloat(raw);
        if (Number.isFinite(n)) out[k] = Math.round(Math.min(k === 'radius' ? 16 : 2, Math.max(0, n)));
        else console.warn(`panelProfile: skin ${k}: "${raw}" is not a number`);
      } else if (SKIN_CHOICES[k]) {
        let v = String(raw).trim();
        if (k === 'labelCase' && !SKIN_CHOICES[k].includes(v)) v = v === 'uppercase' ? 'upper' : 'none';         // text-transform
        if (k === 'labelWeight' && !SKIN_CHOICES[k].includes(v)) v = (parseInt(v) || (v === 'bold' ? 700 : 400)) >= 600 ? 'bold' : 'regular';  // font-weight
        if (SKIN_CHOICES[k].includes(v)) out[k] = v;
        else console.warn(`panelProfile: skin ${k}: "${v}" is not one of ${SKIN_CHOICES[k].join(', ')}`);
      } else console.warn(`panelProfile: skin ${k}: not a skin token (see hello.skin)`);
    } catch (e) { console.warn('panelProfile: skin', k, e); }
  }
  return out;
}

export function mountPanelProfile(profile, appAdapter, options = {}) {
  const contexts = []; // pushed by panes; the last one is shown
  const top = () => contexts[contexts.length - 1] ?? null;
  // the adapter in force: the top context's own functions, else the app's
  const adapter = new Proxy({}, { get: (_, k) => top()?.adapter?.[k] ?? appAdapter[k] });
  const get = (key) => { try { return adapter.get(key); } catch (e) { console.warn('panelProfile: get', key, e); return undefined; } };
  const widgets = new Map(); // id -> profile widget (the ones in the current layout)
  let shape = '';            // which `when` conditions hold: a change means a new layout
  let lastValues = {};
  // values the board just sent (a drag): sent back only if the app changed them (rounded, limited). Echoing
  // every one made a drag over Bluetooth jump back: the echoes of older values landed after the newer
  // ones (Fred's phone, HeightMap, 2026-12-21)
  const boardSaid = new Map();
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  // the profile's items -> SPEC 5 items for the device, dropping what `when` excludes
  // items may be a list or a function giving the current list (a tool bar the user can change)
  const listOf = (items) => { try { return (typeof items === 'function' ? items() : items) ?? []; } catch (e) { options.onStatus?.({ state: null, message: `panelProfile: items() failed: ${e.message}` }); return []; } };

  // live props: these may be functions (or {bind: 'key'}); their current values go with `set`, so a
  // control can be retargeted (the "learn" knob: tap a setting in the app, the knob takes its range)
  // `options` too: a select's choices from a function (or {bind}), sent again whenever they change, with no
  // new layout (a choice that becomes unavailable: { id, label, enabled: false })
  const LIVE = ['label', 'min', 'max', 'step', 'big', 'unit', 'decimals', 'wrap', 'options'];
  const liveOf = (src) => { try { return typeof src === 'function' ? src() : src?.bind !== undefined ? get(src.bind) : src; } catch (e) { console.warn('panelProfile: live prop', e); return undefined; } };

  function iconOf(icon, w) {  // the app's own SVG for that name; else the Lucide icon of that name from the asset site
    if (!icon || w.svg) return;
    const named = /^(ms|lucide):/.test(String(icon));  // 'ms:<name>' (Material) or 'lucide:<name>' asked for by name
    const svg = named ? null : adapter.icon?.(icon);
    if (svg) w.svg = svg; else w.icon = named ? icon : 'lucide:' + icon;
  }
  // drawers (0.41): [{id, edge, at, size, icon, label, items, action?, when?}]: a panel that slides out from a
  // tab on that edge; its action (if any) runs with {kind: 'open' | 'close'}
  const drawersOf = (list) => () => listOf(list).filter((d) => test(d.when, get)).map(({ items, icon, action, when, ...d }) => {
    if (action) widgets.set(d.id, { id: d.id, action });
    iconOf(icon, d);
    return { ...d, items: resolve(items) };
  });

  // a hold menu (any widget) or a list's row menu, with submenus: [{id, label, icon, action?, when?, menu?}].
  // `when` hides an item; an item's `action` runs when it is chosen (else the widget's action, with ev.item)
  const menuOf = (list) => listOf(list).filter((m) => m && test(m.when, get)).map(({ action, when, icon, menu, ...m }) => {
    iconOf(icon, m);
    return menu ? { ...m, menu: menuOf(menu) } : m;
  });
  const findItem = (list, id) => { for (const m of listOf(list)) { if (m?.id === id) return m; const f = m?.menu && findItem(m.menu, id); if (f) return f; } return null; };

  function resolve(items, out = []) {
    for (const it of listOf(items)) {
      if (!test(it.when, get)) continue;
      const { bind, action, lit, enabled, when, icon, items: kids, ...w } = it;
      iconOf(icon, w);
      for (const k of LIVE) if (k in w && (typeof w[k] === 'function' || w[k]?.bind !== undefined)) { const x = liveOf(w[k]); if (x === undefined) delete w[k]; else w[k] = x; }
      if (kids) w.items = resolve(kids);
      if (w.menu) w.menu = menuOf(w.menu);  // (0.42)
      if (w.id) widgets.set(w.id, it);
      out.push(w);
    }
    return out;
  }

  const activePanels = () => (top() ? top().panels : profile.panels ?? []);

  function shapeKey() {
    const parts = [top()?.id ?? '-'];
    // the shape: which conditional items show, and which items a function gives right now
    const walk = (items) => { for (const it of listOf(items)) { parts.push(it.id ?? ''); if (it.when !== undefined) parts.push(test(it.when, get) ? 1 : 0); walk(it.items); walk(it.menu); } };  // menus too (0.42)
    const drw = (list) => { for (const d of listOf(list)) { parts.push(d.id ?? '', test(d.when, get) ? 1 : 0); walk(d.items); } };  // drawers too (0.41)
    for (const p of activePanels()) { parts.push(test(p.when, get) ? 1 : 0); walk(p.items); drw(p.drawers); }
    drw(profile.drawers);
    return parts.join('');
  }

  // the current value of every bound widget, for SPEC 4.4 set
  function valuesNow() {
    const v = {};
    for (const [id, it] of widgets) {
      const o = {};
      if (it.bind !== undefined) { const x = get(it.bind); if (x !== undefined) o.value = typeof x === 'number' || typeof x === 'boolean' || (x !== null && typeof x === 'object') ? x : String(x); }
      if (it.lit !== undefined) o.lit = test(it.lit, get);
      if (it.enabled !== undefined) o.enabled = test(it.enabled, get);
      for (const k of LIVE) if (typeof it[k] === 'function' || it[k]?.bind !== undefined) { const x = liveOf(it[k]); if (x !== undefined) o[k] = x; }
      if (Object.keys(o).length) v[id] = o;
    }
    return v;
  }

  const asLinkPanel = (p) => ({
    id: p.id,
    title: p.title,
    header: typeof p.header === 'function' ? () => p.header(get) : p.header,  // the header bar's text on this page (else the app name)
    // back: 'action' | { action, label?, when? }: a Back in the board's header bar; its tap runs the action
    back: p.back ? () => {
      const b = typeof p.back === 'string' ? { action: p.back } : p.back;
      if (!b?.action || !test(b.when, get)) return null;
      const id = `${p.id}.back`;
      widgets.set(id, { id, action: b.action });  // routed like a button (onEvent below)
      return { id, ...(b.label ? { label: typeof b.label === 'function' ? b.label(get) : b.label } : {}) };
    } : undefined,
    element: typeof p.element === 'string' ? document.querySelector(p.element) : p.element ?? null,
    items: () => resolve(p.items),
    drawers: p.drawers ? drawersOf(p.drawers) : undefined,  // this page's drawers (0.41)
    size: typeof p.size === 'function' ? () => p.size(get) : p.size,  // this page's widget size (0.44): 'small' | 'normal' | 'large'
  });
  // what the device shows now: the top context's panels, else the general palette; `when` on a panel too
  const panels = () => { widgets.clear(); return activePanels().filter((p) => test(p.when, get)).map(asLinkPanel); };

  // every panel declared (the general palette and the pushed contexts), shown or not: the placement switches
  // profile.contexts: [{ id, panels }] declared up front, so their switches show before the first push;
  // pushContext({ id }) with no panels then uses the declared ones
  const declared = profile.contexts ?? [];
  const allPanels = () => {
    const seen = new Set();
    return [...(profile.panels ?? []), ...declared.flatMap((c) => c.panels ?? []), ...contexts.flatMap((c) => c.panels)]
      .filter((p) => !seen.has(p.id) && seen.add(p.id)).map(asLinkPanel);
  };
  const link = createPanelLink({
    app: profile.app,
    panels,
    allPanels,
    storage: options.storage ?? null,
    tabs: profile.tabs === false ? false : undefined,  // profile.tabs: false: no tab strip, the app moves between pages
    headerSize: profile.headerSize === 'small' ? 'small' : undefined,
    size: typeof profile.size === 'function' ? () => profile.size(get) : profile.size,  // widget size for the whole panel (0.44); a page, row or widget may set its own
    iconFont: options.iconFont,  // where material-symbols-outlined.woff2 is, if not on the asset site (0.40)
    assetBase: options.assetBase,  // Fred's asset site (Noto emoji, Lucide by name); default fchabot-assets.pages.dev
    drawers: profile.drawers ? drawersOf(profile.drawers) : undefined,  // drawers on every page (0.41)
    toast: options.toast,  // undefined: the client's own toast; false: none; a function(text): the app's toast
    theme: () => readTheme(profile.theme, profile.themeFrom, adapter.theme?.()),
    skin: () => (profile.skin || adapter.skin ? readSkin({ ...profile.theme, ...profile.skin }, profile.skinFrom ?? profile.themeFrom, adapter.skin?.()) : null),
    onStatus: options.onStatus,
    onLayoutChange: (onDevice, offScreen) => adapter.onLayoutChange?.(onDevice, offScreen),
    onEvent(ev) {
      if (ev.t !== 'event') { options.onDevMessage?.(ev); return; }
      const it = widgets.get(ev.id);
      if (!it) return;
      const item = ev.kind === 'menu' && it.menu ? findItem(it.menu, ev.item) : null;  // a menu item with its own action (0.42)
      if (item?.action) adapter.run(item.action, ev);
      else if (it.action) adapter.run(it.action, ev);
      else if (it.bind !== undefined && ev.kind === 'value') { boardSaid.set(ev.id, ev.value); adapter.set?.(it.bind, ev.value, ev); }
      else if (it.bind !== undefined && ev.kind === 'edit' && (it.type === 'input' || it.type === 'number')) {
        // the board cannot type: ask on the app's own screen (options.askText replaces the browser's prompt)
        const label = typeof it.label === 'function' ? it.label(get) : it.label ?? it.id;
        const ask = options.askText ?? ((l, cur) => Promise.resolve(globalThis.prompt?.(l, cur) ?? null));
        setTimeout(async () => {
          let ans = null;
          try { ans = await ask(label, String(get(it.bind) ?? ''), it); } catch (e) { console.warn('panelProfile: askText', e); }
          if (ans === null || ans === undefined) return;  // cancelled
          if (it.type === 'number') { const n = Number(String(ans).replace(',', '.')); if (!Number.isFinite(n)) return; ans = n; }
          adapter.set?.(it.bind, ans, ev);
          update();
        }, 0);
      }
      options.onEvent?.(ev, it);
      update(); // the app's answer goes back at once (SPEC 7: the app's set wins)
    },
  });

  // a panel's `front` (a condition, like `when`): the moment it becomes true, that page comes to the front
  // on the device (choosing Polygon brings Tool options forward). Data, so the app's mapping decides it.
  // `front: { changes: 'tool', when?: cond }`: whenever that value changes (while `when` holds), so going
  // straight from Polygon to Fillet brings it forward again
  const frontWas = new Map();
  function fronts() {
    for (const p of activePanels()) {
      if (p.front === undefined) continue;
      if (p.front && typeof p.front === 'object' && p.front.changes !== undefined) {
        const v = JSON.stringify(get(p.front.changes) ?? null), prev = frontWas.get(p.id);
        if (prev !== undefined && v !== prev && test(p.front.when, get) && test(p.when, get)) link.showPage(p.id);
        frontWas.set(p.id, v);  // the first look only learns the value: no jump when the app opens
        continue;
      }
      const now = test(p.front, get) && test(p.when, get);
      if (now && !frontWas.get(p.id)) link.showPage(p.id);
      frontWas.set(p.id, now);
    }
  }
  function update() {
    const s = shapeKey();
    if (s !== shape) {
      shape = s; lastValues = {};
      for (const p of panels()) p.items(); // learn the new layout's widgets now, so their values go with it
      fronts();  // before the layout goes, so a page brought forward is the one it opens on
      link.refresh();
      link.redrawSettings();  // the menu's picture and boxes: this step's
    } else fronts();
    const now = valuesNow();
    const diff = {};
    for (const [id, o] of Object.entries(now)) {
      if (same(o, lastValues[id])) continue;
      if (boardSaid.has(id) && 'value' in o && same(o.value, boardSaid.get(id))) {  // the board has it already
        const { value, ...rest } = o, { value: was, ...restWas } = lastValues[id] ?? {};
        if (!same(rest, restWas)) diff[id] = rest;  // only what else changed (a live min, max, label)
        continue;
      }
      diff[id] = o;
    }
    boardSaid.clear();
    lastValues = now;
    if (Object.keys(diff).length) link.set(diff);
  }
  shape = shapeKey();
  const unsub = adapter.subscribe?.(() => update());

  let observer = null;
  if (profile.themeWatch !== false && (profile.theme || profile.skin)) {
    observer = new MutationObserver(() => link.refresh());
    for (const el of [document.documentElement, document.body]) observer.observe(el, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
  }

  function pushContext(ctx) {
    const c = { id: ctx.id ?? 'context', panels: ctx.panels ?? declared.find((d) => d.id === ctx.id)?.panels ?? [], adapter: ctx.adapter ?? null };
    contexts.push(c);
    update();
    return {
      release() { const i = contexts.indexOf(c); if (i >= 0) { contexts.splice(i, 1); update(); } },
      update,
    };
  }

  // seed the values so the first layout is sent with them
  for (const p of panels()) p.items();
  link.set(valuesNow());
  lastValues = valuesNow();
  fronts();  // learn the `front` values now, so the first change already counts
  // link to the board used last time, with no button (options.autoConnect: false to leave it to the app).
  // The browser asks the user to pick the board once; after that, opening the app and turning the board
  // on is enough, where the browser remembers allowed devices (Chrome's getDevices).
  if (options.autoConnect !== false) setTimeout(() => link.autoConnect().catch((e) => console.warn('panelProfile: autoConnect', e)), 0);

  return {
    // every call of the link, so a new one reaches profile apps with no line here (keys at 1a0f0b2 and openMenu at
    // c88a037 were missing until added by hand); the ones below are listed for their notes, or wrapped
    ...Object.fromEntries(Object.entries(link).filter(([, v]) => typeof v === 'function')),
    connectBluetooth: link.connectBluetooth,
    connectWebSocket: link.connectWebSocket,
    autoConnect: link.autoConnect,
    connect: link.connect,                   // connect() from a user click: Wi-Fi on http pages, Bluetooth on https
    boardSettings: link.boardSettings,       // the shared ESP tab (modes, swap, BOOT / PWR): INTEGRATING.md
    keys: link.keys,                         // keys({1: fn, 2: fn}): the board's BOOT / PWR to the app
    connectControl: link.connectControl,     // the ready-made connect (dot, text, one button): put it in a toolbar or menu
    connectButton: link.connectButton,       // the compact one (one button: dot + a word): for the app's header
    showPage: link.showPage,                 // showPage(panelId): bring that page to the front on the board
    takeOver: link.takeOver,                 // after 'busy': take the board on purpose
    get holder() { return link.holder; },    // after 'busy': who holds the board {app, via, for_s}
    disconnect: link.disconnect,
    setPlacement: link.setPlacement,
    placement: link.placement,
    refresh: link.refresh,
    update, // the adapter's subscribe already calls this; for apps that cannot announce changes
    pushContext,
    placementControl: link.placementControl, // the ready-made Board | Screen switches (put it in a toolbar or menu)
    get skinOverride() { return link.skinOverride; },
    setSkinOverride: link.setSkinOverride,   // the user's own skin changes for this app, kept across sessions
    image: link.image,                       // image(id, canvas, opts): show the app's canvas / render on the board
    drawer: link.drawer,                     // drawer(id, open = true): slide a drawer out / in from the app (0.41; on the profile from 0.48)
    motion: link.motion,                     // motion(rate, cb): tilt readings {x, y, z, roll, pitch}; motion(0) stops (0.39; on the profile from 0.48)
    imageSize: link.imageSize,               // [w, h] of that box on the board, to render to fit
    model: link.model,                       // model(id, {positions, indices}, {light, full}): a 3D piece the board turns itself (Palette 0.59; on the profile from 0.62)
    heights: link.heights,                   // heights(id, {data, w, h, size, colors | rgba}, {key}): a relief as a height map (Palette 0.91)
    set: link.set,                           // set({id: {...}}): send values now, e.g. a model's view {yaw, pitch, zoom} (props update() does not diff)
    get state() { return link.state; },
    get device() { return link.device; },
    get onDevice() { return link.onDevice; },
    get offScreen() { return link.offScreen; },
    _send: link._send,
    destroy() { unsub?.(); observer?.disconnect(); link.destroy(); },
  };
}
