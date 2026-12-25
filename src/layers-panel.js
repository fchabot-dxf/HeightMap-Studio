// src/layers-panel.js — the Layers panel (Fred, 2026-12-24; bspline's layer list is the reference): the layers top first,
// each row an eye, a thumbnail, the name, its blend and opacity. A tap on a row chooses the layer the tools work on.
// Rows reorder by dragging the row itself (no grip, no up / down buttons): with a mouse a drag starts once the pointer
// moves; on a touch screen hold the row, then move it (a quick swipe scrolls the list instead), and a hold let go without
// moving opens the row's menu, as a right-click does on a PC: Show only this, Rename, Duplicate, Delete. Under the list:
// add / duplicate / delete, then the chosen layer's opacity, blend and effects. The list's height is the user's: drag
// the bar under it (kept per device).
//
// The app owns the layers; this module draws them from what `model` gives and reports every action through `act`, so
// the app's undo, autosave and redraws take their normal path.
import { BLENDS, EFFECTS } from './layers.js';
import { icon } from './icons.js';

const $ = (id) => document.getElementById(id);
const HOLD_MS = 400;     // a touch held this long lifts the row (then a move drags it, a release opens its menu)
const SWIPE_PX = 8;      // a touch that moves this far before the hold is a scroll
const DRAG_PX = 5;       // a mouse that moves this far drags the row
const LIST_KEY = 'hm-layers-h';
const blendLabel = (id) => BLENDS.find((b) => b.id === id)?.label ?? 'Normal';
const fxLabel = (id) => EFFECTS.find((e) => e.id === id)?.label ?? id;
const noPx = (id) => !!EFFECTS.find((e) => e.id === id)?.noPx; // Invert: on or off, no size
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/**
 * model: { list() bottom first, chosen() id, solo() id or null }; thumb(layer, canvas) draws a row's picture.
 * act: { choose, eye, opacity(v 0..1, final), blend, addEffect(kind), effectPx(i, px), removeEffect(i), add, duplicate(id),
 * remove(id), move(id, index bottom first), rename(id, name), solo(id or null) }.
 */
export function mountLayersPanel({ model, act, thumb }) {
  const listEl = $('layer-list'), menuEl = $('layer-menu'), opEl = $('in-layer-op'), blendEl = $('in-layer-blend'), fxEl = $('layer-fx'), fxAdd = $('in-layer-fx-add');
  blendEl.innerHTML = BLENDS.map((b) => `<option value="${b.id}">${b.label}</option>`).join('');
  fxAdd.innerHTML = `<option value="">+ Add</option>${EFFECTS.map((e) => `<option value="${e.id}">${e.label}</option>`).join('')}`;

  const saved = Number(localStorage.getItem(LIST_KEY));
  if (saved > 0) listEl.style.maxHeight = `${saved}px`;

  let menuFor = null, renaming = null;

  function render() {
    const layers = model.list(), chosen = model.chosen(), solo = model.solo();
    const cur = layers.find((l) => l.id === chosen);
    $('layers-chosen').textContent = cur ? cur.name : '';
    const soloL = solo && layers.find((l) => l.id === solo);
    $('layers-solo').hidden = !soloL;
    if (soloL) $('layers-solo-name').textContent = soloL.name;
    listEl.innerHTML = [...layers].reverse().map((l) => `
      <div class="layer-row${l.id === chosen ? ' chosen' : ''}${solo && solo !== l.id ? ' dim' : ''}" role="option" data-id="${l.id}" aria-selected="${l.id === chosen}" tabindex="${l.id === chosen ? 0 : -1}">
        <button type="button" class="layer-eye" data-act="eye" aria-pressed="${l.visible}" aria-label="${l.visible ? 'Hide' : 'Show'} ${esc(l.name)}" title="${l.visible ? 'Hide' : 'Show'}">${icon(l.visible ? 'eye' : 'eye-off', 16)}</button>
        <canvas class="layer-thumb" width="32" height="32"></canvas>
        ${renaming === l.id ? `<input class="layer-rename" value="${esc(l.name)}" aria-label="Layer name" maxlength="40">` : `<span class="layer-name">${esc(l.name)}</span>`}
        <span class="layer-blend">${blendLabel(l.blend)}</span>
        <span class="layer-op">${Math.round((l.opacity ?? 1) * 100)}%</span>
      </div>`).join('');
    for (const row of listEl.querySelectorAll('.layer-row')) thumb(layers.find((l) => l.id === row.dataset.id), row.querySelector('canvas'));
    const input = listEl.querySelector('.layer-rename');
    if (input) { input.focus(); input.select(); }
    // the chosen layer's settings
    $('btn-layer-dup').disabled = !cur;
    $('btn-layer-del').disabled = !cur || layers.length < 2;
    $('layer-props').hidden = !cur;
    if (cur) {
      if (document.activeElement !== opEl) opEl.value = String(Math.round((cur.opacity ?? 1) * 100));
      $('val-layer-op').textContent = `${Math.round((cur.opacity ?? 1) * 100)}%`;
      blendEl.value = cur.blend || 'normal';
      fxEl.innerHTML = (cur.effects || []).map((fx, i) => `<span class="fx-chip" data-i="${i}">${fxLabel(fx.kind)}${noPx(fx.kind) ? '' : ` <input type="number" min="1" max="50" step="1" value="${fx.px}" aria-label="${fxLabel(fx.kind)} in px"> px`}<button type="button" data-act="fx-del" aria-label="Remove ${fxLabel(fx.kind)}">×</button></span>`).join('');
    }
  }

  // ---- rows: choose, eye, menu, drag ----
  const rowOf = (t) => t.closest?.('.layer-row');
  listEl.addEventListener('click', (ev) => {
    const row = rowOf(ev.target);
    if (!row || ev.target.closest('.layer-rename')) return;
    if (ev.target.closest('[data-act="eye"]')) { act.eye(row.dataset.id); return; }
    if (suppressClick) { suppressClick = false; return; }
    act.choose(row.dataset.id);
  });
  listEl.addEventListener('contextmenu', (ev) => {
    const row = rowOf(ev.target);
    if (!row) return;
    ev.preventDefault();
    openMenu(row.dataset.id, ev.clientX, ev.clientY);
  });
  listEl.addEventListener('keydown', (ev) => {
    const row = rowOf(ev.target);
    if (!row || ev.target.closest('.layer-rename')) return;
    const ids = [...listEl.querySelectorAll('.layer-row')].map((r) => r.dataset.id), i = ids.indexOf(row.dataset.id);
    if (ev.key === 'ContextMenu' || (ev.key === 'F10' && ev.shiftKey)) {
      const r = row.getBoundingClientRect(); openMenu(row.dataset.id, r.left + 40, r.bottom); ev.preventDefault();
    } else if ((ev.key === 'ArrowUp' || ev.key === 'ArrowDown') && ev.altKey) { // move the layer (top first on screen)
      const j = i + (ev.key === 'ArrowUp' ? -1 : 1);
      if (j >= 0 && j < ids.length) act.move(row.dataset.id, ids.length - 1 - j);
      ev.preventDefault();
    } else if (ev.key === 'ArrowUp' || ev.key === 'ArrowDown') {
      const j = Math.max(0, Math.min(ids.length - 1, i + (ev.key === 'ArrowUp' ? -1 : 1)));
      act.choose(ids[j]);
      listEl.querySelector(`[data-id="${ids[j]}"]`)?.focus();
      ev.preventDefault();
    } else if (ev.key === 'F2') { startRename(row.dataset.id); ev.preventDefault(); }
  });

  // A press on a row: a mouse drags once it moves; a touch drags only after a hold (before it, a move is a scroll), and a
  // hold let go without moving opens the menu.
  let press = null, suppressClick = false; // { id, row, x, y, touch, held, dragging, timer, pid }
  listEl.addEventListener('pointerdown', (ev) => {
    const row = rowOf(ev.target);
    if (!row || ev.target.closest('[data-act="eye"], .layer-rename') || (ev.pointerType === 'mouse' && ev.button !== 0)) return;
    const touch = ev.pointerType !== 'mouse';
    press = { id: row.dataset.id, row, x: ev.clientX, y: ev.clientY, touch, held: false, dragging: false, pid: ev.pointerId };
    if (touch) press.timer = setTimeout(() => { if (press) { press.held = true; row.classList.add('lifted'); } }, HOLD_MS);
  });
  listEl.addEventListener('pointermove', (ev) => {
    if (!press || ev.pointerId !== press.pid) return;
    const moved = Math.hypot(ev.clientX - press.x, ev.clientY - press.y);
    if (!press.dragging) {
      if (press.touch && !press.held) { if (moved > SWIPE_PX) endPress(); return; } // a swipe: the list scrolls
      if (!press.touch && moved < DRAG_PX) return;
      if (press.touch && moved < SWIPE_PX) return;
      press.dragging = true;
      press.row.classList.add('dragging');
      listEl.setPointerCapture(ev.pointerId);
    }
    // the dragged row goes before the first other row whose middle is under the pointer
    const others = [...listEl.querySelectorAll('.layer-row')].filter((r) => r !== press.row);
    const before = others.find((r) => { const b = r.getBoundingClientRect(); return ev.clientY < b.top + b.height / 2; });
    if (before) { if (press.row.nextElementSibling !== before) listEl.insertBefore(press.row, before); } else if (listEl.lastElementChild !== press.row) listEl.appendChild(press.row);
  });
  // a held touch must not scroll the list while it drags
  listEl.addEventListener('touchmove', (ev) => { if (press && (press.held || press.dragging)) ev.preventDefault(); }, { passive: false });
  const endPress = () => {
    if (!press) return;
    clearTimeout(press.timer);
    press.row.classList.remove('lifted', 'dragging');
    press = null;
  };
  const release = (ev, cancelled) => {
    if (!press || ev.pointerId !== press.pid) return;
    const p = press;
    endPress();
    if (p.dragging) {
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 0);
      const ids = [...listEl.querySelectorAll('.layer-row')].map((r) => r.dataset.id); // top first
      const to = ids.length - 1 - ids.indexOf(p.id);
      const from = model.list().findIndex((l) => l.id === p.id);
      if (!cancelled && to !== from) act.move(p.id, to); else render();
    } else if (p.held && !cancelled) {
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 0);
      const r = p.row.getBoundingClientRect();
      openMenu(p.id, r.left + 40, r.bottom);
    }
  };
  listEl.addEventListener('pointerup', (ev) => release(ev, false));
  listEl.addEventListener('pointercancel', (ev) => release(ev, true));

  // ---- the row menu ----
  function openMenu(id, x, y) {
    const l = model.list().find((k) => k.id === id);
    if (!l) return;
    menuFor = id;
    const soloOn = model.solo() === id;
    menuEl.innerHTML = `<div class="layer-menu-title">${esc(l.name)}</div>
      <button type="button" role="menuitem" data-m="solo">${icon('eye', 16)}<span>${soloOn ? 'Show all layers' : 'Show only this'}</span></button>
      <button type="button" role="menuitem" data-m="rename">${icon('rename', 16)}<span>Rename</span></button>
      <button type="button" role="menuitem" data-m="dup">${icon('duplicate', 16)}<span>Duplicate</span></button>
      <button type="button" role="menuitem" data-m="del">${icon('delete', 16)}<span>Delete</span></button>`;
    menuEl.hidden = false;
    const w = menuEl.offsetWidth, h = menuEl.offsetHeight;
    menuEl.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, x))}px`;
    menuEl.style.top = `${Math.max(8, Math.min(window.innerHeight - h - 8, y))}px`;
    menuEl.querySelector('button')?.focus();
  }
  const closeMenu = () => { menuEl.hidden = true; menuFor = null; };
  menuEl.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-m]');
    if (!b || !menuFor) return;
    const id = menuFor;
    closeMenu();
    if (b.dataset.m === 'solo') act.solo(model.solo() === id ? null : id);
    else if (b.dataset.m === 'rename') startRename(id);
    else if (b.dataset.m === 'dup') act.duplicate(id);
    else if (b.dataset.m === 'del') act.remove(id);
  });
  menuEl.addEventListener('keydown', (ev) => {
    const all = [...menuEl.querySelectorAll('button')], i = all.indexOf(document.activeElement);
    if (ev.key === 'Escape') { closeMenu(); ev.preventDefault(); }
    else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') { all[(i + (ev.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length].focus(); ev.preventDefault(); }
  });
  document.addEventListener('pointerdown', (ev) => { if (!menuEl.hidden && !menuEl.contains(ev.target)) closeMenu(); });

  // ---- rename in place ----
  function startRename(id) { renaming = id; render(); }
  listEl.addEventListener('keydown', (ev) => {
    if (!ev.target.matches('.layer-rename')) return;
    if (ev.key === 'Enter') { ev.preventDefault(); ev.target.blur(); }
    else if (ev.key === 'Escape') { ev.preventDefault(); renaming = null; render(); }
  });
  listEl.addEventListener('focusout', (ev) => {
    if (!ev.target.matches('.layer-rename') || !renaming) return;
    const id = renaming, name = ev.target.value.trim();
    renaming = null;
    if (name && name !== model.list().find((l) => l.id === id)?.name) act.rename(id, name); else render();
  });

  // ---- the buttons under the list, and the chosen layer's settings ----
  $('btn-layer-add').addEventListener('click', () => act.add());
  $('btn-layer-dup').addEventListener('click', () => { if (model.chosen()) act.duplicate(model.chosen()); });
  $('btn-layer-del').addEventListener('click', () => { if (model.chosen()) act.remove(model.chosen()); });
  $('btn-layers-showall').addEventListener('click', () => act.solo(null));
  opEl.addEventListener('input', () => { $('val-layer-op').textContent = `${opEl.value}%`; act.opacity(Number(opEl.value) / 100, false); });
  opEl.addEventListener('change', () => act.opacity(Number(opEl.value) / 100, true));
  blendEl.addEventListener('change', () => act.blend(blendEl.value));
  fxAdd.addEventListener('change', () => { if (fxAdd.value) act.addEffect(fxAdd.value); fxAdd.value = ''; });
  fxEl.addEventListener('change', (ev) => {
    const chip = ev.target.closest('.fx-chip');
    if (chip && ev.target.matches('input')) act.effectPx(Number(chip.dataset.i), Math.max(1, Math.min(50, Math.round(Number(ev.target.value) || 1))));
  });
  fxEl.addEventListener('click', (ev) => {
    const chip = ev.target.closest('.fx-chip');
    if (chip && ev.target.closest('[data-act="fx-del"]')) act.removeEffect(Number(chip.dataset.i));
  });

  // ---- the list's height: the bar under it ----
  const grip = $('layers-grip');
  let gripDrag = null;
  grip.addEventListener('pointerdown', (ev) => {
    gripDrag = { y: ev.clientY, h: listEl.getBoundingClientRect().height, pid: ev.pointerId };
    grip.setPointerCapture(ev.pointerId);
    ev.preventDefault();
  });
  grip.addEventListener('pointermove', (ev) => {
    if (!gripDrag || ev.pointerId !== gripDrag.pid) return;
    const rowH = listEl.querySelector('.layer-row')?.offsetHeight || 40;
    listEl.style.maxHeight = `${Math.round(Math.max(rowH, Math.min(480, gripDrag.h + ev.clientY - gripDrag.y)))}px`;
  });
  const gripEnd = (ev) => {
    if (!gripDrag || ev.pointerId !== gripDrag.pid) return;
    gripDrag = null;
    localStorage.setItem(LIST_KEY, String(parseInt(listEl.style.maxHeight, 10) || 0));
  };
  grip.addEventListener('pointerup', gripEnd);
  grip.addEventListener('pointercancel', gripEnd);

  return { render, closeMenu, openMenu };
}
