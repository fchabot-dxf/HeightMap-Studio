// tests/esp-panel.test.js — The ESP board profile (src/esp-panel.js) against the page it drives, and the vendored client.
// Node only, no browser: the board loop itself is tested in app.browser.test.js (ESP1-ESP5) with a fake board.
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROFILE, text, NAMED_KEYS, reliefKey } from '../src/esp-panel.js';
import { ICONS, iconFile } from '../src/icons.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let checks = 0;
const ok = (cond, msg) => { if (!cond) throw new Error(msg); checks++; console.log(`ok - ${msg}`); };

// 1. The vendored client is byte for byte the pinned esp32-lab commit (line endings aside: git may check out CRLF).
const readme = readFileSync(path.join(ROOT, 'src/vendor/esp-panel/README.md'), 'utf8');
for (const f of ['espPanel.js', 'panelProfile.js']) {
  const want = readme.match(new RegExp(`\\| ${f.replace('.', '\\.')} \\| ([0-9a-f]{64}) \\|`))?.[1];
  const text = readFileSync(path.join(ROOT, 'src/vendor/esp-panel', f), 'utf8').replace(/\r\n/g, '\n');
  ok(want && createHash('sha256').update(text).digest('hex') === want, `${f} matches the sha256 in the vendor README`);
}

// 2. Every control the profile names exists in index.html (an id renamed there would silently drop off the board).
const html = readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const pageIds = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
const brushes = new Set([...html.matchAll(/data-brush="([^"]+)"/g)].map((m) => m[1]));
const refOk = (ref) => (ref.startsWith('tool-') ? brushes.has(ref.slice(5)) : pageIds.has(ref));
const items = [];
const walk = (list, page) => { for (const it of list ?? []) { items.push({ ...it, page }); walk(it.items, page); } };
for (const p of PROFILE.panels) {
  if (p.element) ok(pageIds.has(p.element.slice(1)), `page ${p.id}: its screen element ${p.element} exists`);
  walk(p.items, p.id);
}
const pageItems = items.length;
for (const d of PROFILE.drawers ?? []) walk(d.items, d.id); // drawers: their controls are checked like a page's
// esp-panel.js works out which pages the board shows from a page's `step` (stageIs): only the step forms. A settings
// page steps aside while the board shows the relief (its when: { all: [step, { not: 'board.3d' }] }); the 3D page has no step.
const stageForm = (c) => c && c.bind === 'stage' && Object.keys(c).length === 2 && (typeof c.eq === 'string' || Array.isArray(c.in));
const odd = PROFILE.panels.filter((p) => p.id !== '3d' && !stageForm(p.step)).map((p) => p.id);
ok(odd.length === 0, `every settings page's step is { bind: 'stage', eq | in }${odd.length ? `; not: ${odd}` : ''}`);
const not3d = (c) => JSON.stringify(c?.all ?? []).includes('{"not":"board.3d"}');
const stays = PROFILE.panels.filter((p) => p.id !== '3d' && !not3d(p.when)).map((p) => p.id);
ok(stays.length === 0, `every settings page steps aside for the 3D relief${stays.length ? `; not: ${stays}` : ''}`);
const page3d = PROFILE.panels.find((p) => p.id === '3d');
ok(page3d?.when === 'board.3d' && page3d.items.some((it) => it.type === 'model' && it.id === 'relief'), 'the 3D page: the relief model, while board.3d');
const refs = new Set();
const condRefs = (c) => (typeof c === 'string' ? [c] : c && typeof c === 'object' ? [c.bind, ...(c.all ?? []), ...(c.any ?? []), c.not].flatMap(condRefs) : []);
for (const it of items) {
  for (const k of [it.bind, it.action, ...condRefs(it.when), ...condRefs(it.enabled), ...condRefs(it.lit)]) {
    if (typeof k !== 'string' || NAMED_KEYS.includes(k)) continue;
    refs.add(k.includes(':') ? k.slice(k.indexOf(':') + 1) : k);
  }
}
const missing = [...refs].filter((r) => !refOk(r));
ok(missing.length === 0, `all ${refs.size} controls the profile names are in index.html${missing.length ? `: missing ${missing}` : ''}`);

// 3. Widget ids are unique across the board (SPEC 5.1: unique in a layout; every page can be on the board at once).
// on one board screen: the pages' ids (a drawer holds the View page's controls instead of that page, never with it)
const ids = items.slice(0, pageItems).filter((it) => it.id).map((it) => it.id);
const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
ok(dup.length === 0, `${ids.length} widget ids, none twice${dup.length ? `: ${dup}` : ''}`);

// 4. Page texts go to the board as one line, their own characters kept (the board maps signs itself since 0.37).
ok(text('  2× = 5 AI runs\n   · 45°  ') === '2× = 5 AI runs · 45°', 'text() keeps the page\'s words, on one line');
ok(text('a\u2009b\u00a0c') === 'a b c', 'text() turns other spaces into plain ones');

// 4b. The relief's content key (the board keeps a piece under it, Palette 0.65): the same mesh, the same key; any
// change (a height, the mask, the size, the base, the shape), another key; at most 64 characters (the client cuts longer
// ones, and two pieces could then share one).
{
  const w = 360, h = 293, data = new Float32Array(w * h).map((_, i) => Math.abs(Math.sin(i)) * 6);
  const map = { w, h, data, size: [120, 97.7], base: 2 };
  const k = reliefKey(map);
  const other = [
    { ...map, data: data.map((v, i) => (i === 4321 ? v + 0.001 : v)) },
    { ...map, mask: new Uint8Array(w * h).fill(1).fill(0, 0, 10) },
    { ...map, size: [121, 97.7] },
    { ...map, base: 3 },
    { ...map, base: undefined, walls: false },
    { ...map, w: h, h: w },
  ].map(reliefKey);
  ok(k === reliefKey({ ...map, data: data.slice() }) && new Set([k, ...other]).size === 7 && k.length <= 64, `reliefKey: content key ${k}`);
}

// 5. Icons (src/icons.js): every role used has a file, every file is a copied Lucide SVG with its licence comment.
const roles = Object.keys(ICONS);
const noFile = [], noLicence = [];
for (const r of roles) {
  let text;
  try { text = readFileSync(path.join(ROOT, 'src', iconFile(r)), 'utf8'); } catch { noFile.push(`${r} (${iconFile(r)})`); continue; }
  if (!ICONS[r].custom && !/^<!-- @license lucide-static v[\d.]+ - ISC -->/.test(text)) noLicence.push(r);
  if (!/<svg[\s>]/.test(text)) noFile.push(`${r} (no <svg>)`);
}
ok(noFile.length === 0, `${roles.length} icon roles, each with its SVG file${noFile.length ? `; missing: ${noFile}` : ''}`);
ok(noLicence.length === 0, `every Lucide icon file keeps its @license comment${noLicence.length ? `; not: ${noLicence}` : ''}`);
ok(/ISC License/.test(readFileSync(path.join(ROOT, 'src/icons/lucide/LICENSE'), 'utf8')), 'the Lucide ISC licence is next to the icons');
const srcFiles = readdirSync(path.join(ROOT, 'src')).filter((f) => f.endsWith('.js') && f !== 'icons.js');
const used = new Map([
  ...[...html.matchAll(/data-icon="([^"]+)"/g)].map((m) => [m[1], 'index.html']),
  ...srcFiles.flatMap((f) => [...readFileSync(path.join(ROOT, 'src', f), 'utf8').matchAll(/\bicon\('([^']+)'/g)].map((m) => [m[1], f])),
  ...items.filter((it) => it.icon).map((it) => [it.icon, `board ${it.page}`]),
  ...(PROFILE.drawers ?? []).filter((d) => d.icon).map((d) => [d.icon, `board drawer ${d.id}`]),
]);
const unknown = [...used].filter(([r]) => !ICONS[r]).map(([r, at]) => `${r} (${at})`);
ok(unknown.length === 0, `${used.size} icon roles used (page, src/*.js, board), all in the ICONS table${unknown.length ? `; unknown: ${unknown}` : ''}`);
ok(!/<svg(?![^>]*data-icon)[^>]*>\s*<(path|line|circle|rect|polyline|polygon)/.test(html), 'index.html draws no icon of its own (only <svg data-icon> placeholders)');

console.log(`esp-panel.test: ${checks} checks passed`);
