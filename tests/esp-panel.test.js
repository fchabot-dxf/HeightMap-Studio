// tests/esp-panel.test.js — The ESP board profile (src/esp-panel.js) against the page it drives, and the vendored client.
// Node only, no browser: the board loop itself is tested in app.browser.test.js (ESP1-ESP5) with a fake board.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROFILE, ascii, NAMED_KEYS } from '../src/esp-panel.js';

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
const ids = items.filter((it) => it.id).map((it) => it.id);
const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
ok(dup.length === 0, `${ids.length} widget ids, none twice${dup.length ? `: ${dup}` : ''}`);

// 4. What the profile itself says is plain ASCII (the board's font); texts read from the page go through ascii().
const bad = [];
const scan = (v, at) => {
  if (typeof v === 'string') { if (/[^\x20-\x7e]/.test(v)) bad.push(`${at}: ${v}`); } else if (Array.isArray(v)) v.forEach((x, i) => scan(x, `${at}[${i}]`));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) scan(x, `${at}.${k}`);
};
scan(PROFILE.panels, 'panels');
ok(bad.length === 0, `profile words are ASCII${bad.length ? `: ${bad}` : ''}`);
ok(ascii('2× = 5 AI runs · 45° – ok…') === '2x = 5 AI runs - 45 deg - ok...', 'ascii() turns the page\'s symbols into board words');
ok(ascii('a\u2009b\u00a0c') === 'a b c', 'ascii() turns other characters into spaces');

console.log(`esp-panel.test: ${checks} checks passed`);
