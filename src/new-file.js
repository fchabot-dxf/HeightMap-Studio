// src/new-file.js — The New file window (Fred, 2026-12-24): a blank drawing canvas instead of a photo. Size templates
// in mm and in inches in one grid (each tile in its own unit; the fields use the app's unit), width x height with a
// swap button, and a Base height slider (the blank canvas's level, % of Depth Z: 0 = flat on the floor, raise only;
// 50 % = raise and carve). Opened from the Projects window; Start hands { wMm, hMm, base } to the app (onStart).

const $ = (id) => document.getElementById(id);

/** The templates: name, width x height in their own unit (landscape; the swap button turns them). */
export const NEW_FILE_TEMPLATES = [
  { name: 'Coaster', w: 90, h: 90, unit: 'mm' },
  { name: 'Square', w: 150, h: 150, unit: 'mm' },
  { name: 'A5', w: 210, h: 148, unit: 'mm' },
  { name: 'A4', w: 297, h: 210, unit: 'mm' },
  { name: 'Sign', w: 300, h: 150, unit: 'mm' },
  { name: 'Coaster', w: 4, h: 4, unit: 'in' },
  { name: 'Photo', w: 7, h: 5, unit: 'in' },
  { name: 'Frame', w: 10, h: 8, unit: 'in' },
  { name: 'Letter', w: 11, h: 8.5, unit: 'in' },
  { name: 'Sign', w: 12, h: 6, unit: 'in' },
  { name: 'Panel', w: 16, h: 12, unit: 'in' },
];
const MM = { mm: 1, in: 25.4 };

/**
 * @param {object} o
 * @param {() => 'mm'|'in'} o.unit  the app's unit
 * @param {(size: { wMm: number, hMm: number, base: number }) => void} o.onStart  base: 0..1 of Depth Z
 */
export function mountNewFile({ unit, onStart }) {
  const modal = $('new-modal'), grid = $('new-tpls'), wIn = $('in-new-w'), hIn = $('in-new-h'), baseIn = $('in-new-base');
  let picked = 2; // A5 the first time; then the last one used (or -1: Custom)
  const fmt = (v) => String(Number(v.toFixed(unit() === 'in' ? 3 : 1)));
  const inUnit = (mm) => mm / MM[unit()];

  function drawTiles() {
    grid.textContent = '';
    const tiles = [...NEW_FILE_TEMPLATES.map((t, i) => ({ ...t, i })), { name: 'Custom', i: -1 }];
    for (const t of tiles) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tpl';
      b.dataset.i = String(t.i);
      b.setAttribute('aria-pressed', String(t.i === picked));
      const shape = document.createElement('span');
      shape.className = t.w ? 'shape' : 'shape custom';
      if (t.w) { const k = 30 / Math.max(t.w, t.h); shape.style.width = `${Math.round(t.w * k)}px`; shape.style.height = `${Math.round(t.h * k)}px`; }
      const name = document.createElement('b'); name.textContent = t.name;
      const dim = document.createElement('span'); dim.className = 'dim'; dim.textContent = t.w ? `${t.w} × ${t.h} ${t.unit}` : 'your size';
      b.append(shape, name, dim);
      b.addEventListener('click', () => pick(t.i));
      grid.append(b);
    }
  }
  function pick(i) {
    picked = i;
    for (const b of grid.children) b.setAttribute('aria-pressed', String(Number(b.dataset.i) === i));
    if (i < 0) { wIn.focus(); return; }
    const t = NEW_FILE_TEMPLATES[i];
    wIn.value = fmt(inUnit(t.w * MM[t.unit]));
    hIn.value = fmt(inUnit(t.h * MM[t.unit]));
  }
  const toCustom = () => { if (picked >= 0) { picked = -1; for (const b of grid.children) b.setAttribute('aria-pressed', String(b.dataset.i === '-1')); } };
  wIn.addEventListener('input', toCustom);
  hIn.addEventListener('input', toCustom);
  $('btn-new-swap').addEventListener('click', () => { [wIn.value, hIn.value] = [hIn.value, wIn.value]; });
  const syncBase = () => { $('val-new-base').textContent = `${baseIn.value}%`; };
  baseIn.addEventListener('input', syncBase);

  function open() {
    for (const id of ['new-unit-w', 'new-unit-h']) $(id).textContent = unit();
    drawTiles();
    if (picked >= 0) pick(picked);
    syncBase();
    modal.hidden = false;
    grid.querySelector('[aria-pressed="true"]')?.focus();
  }
  const close = () => { modal.hidden = true; };
  $('btn-new-close').addEventListener('click', close);
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && !modal.hidden) close(); });
  let pressOnBackdrop = false;
  modal.addEventListener('pointerdown', (ev) => { pressOnBackdrop = ev.target === modal; });
  modal.addEventListener('click', (ev) => { if (ev.target === modal && pressOnBackdrop) close(); });
  $('new-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const w = Number(wIn.value) * MM[unit()], h = Number(hIn.value) * MM[unit()];
    if (!(w >= 5) || !(h >= 5)) { (w >= 5 ? hIn : wIn).focus(); return; } // at least 5 mm a side
    close();
    onStart({ wMm: w, hMm: h, base: Number(baseIn.value) / 100 });
  });
  return { open };
}
