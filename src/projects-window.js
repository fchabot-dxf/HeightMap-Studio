// src/projects-window.js — The Projects window: folders first, then the saved projects as cards (newest first; the
// autosave record stays out), with open, rename, move to a folder, save to a file and delete on each card, Save under a
// name (into the folder shown), To file (the current work as one .hmproj file), Open file and New file (new-file.js).
// Folders (Fred, 2026-12-24): a tap opens one, the trail above the cards goes back up; New folder makes one where you
// are; a folder is deleted only when empty. Thumbnails | List, kept per device. Storage is projects.js, the file format
// project-file.js; what a project holds, and opening one, are the app's (serialize / restore).
import { saveProject, listLibrary, deleteProject, renameProject, moveProject, createFolder, placeOf, folderTree, folderTrail, uniqueName } from './projects.js';
import { encodeProjectFile, decodeProjectFile, projectFileName } from './project-file.js';
import { icon } from './icons.js';

const $ = (id) => document.getElementById(id);

/**
 * @param {object} o
 * @param {(rec: object) => Promise<void>} o.restore  open a saved project in the app
 * @param {(id: string, name: string) => Promise<object>} o.serialize  the app's work as a project record
 * @param {(text: string) => void} o.setStatus  the app's status line
 * @param {(err: unknown) => string} o.errText
 * @param {() => string} o.getName  the current project name
 * @param {(name: string) => void} o.setName
 * @param {() => boolean} o.hasWork  a photo or a height map to save
 * @param {(blob: Blob, name: string) => void} o.downloadBlob  hands a file to the browser's downloads
 * @param {() => void} o.onNewFile  opens the New file window (new-file.js)
 */
export function mountProjectsWindow({ restore, serialize, setStatus, errText, getName, setName, hasWork, downloadBlob, onNewFile }) {
  const projModal = $('proj-modal'), projListEl = $('proj-list'), projNameIn = $('in-proj-name'), projSaveBtn = $('btn-proj-save');
  const toFileBtn = $('btn-proj-tofile'), trailEl = $('proj-trail'), upBtn = $('btn-proj-up'), fileIn = $('proj-file-in');
  // The cards' icons (src/icons.js).
  const PROJ_ICON = {
    trash: () => icon('delete', 16), pencil: () => icon('rename', 15), image: () => icon('no-thumb', 28), folder: () => icon('folder', 40),
    move: () => icon('move-to-folder', 16), toFile: () => icon('to-file', 16), menuFolder: () => icon('folder', 16), newFolder: () => icon('new-folder', 16),
  };
  let projThumbUrls = []; // the cards' thumbnail object URLs: revoked when the list is drawn again or the window closes
  let projListGen = 0;    // a newer draw (or a close) makes an older draw still reading storage stop
  let here = null;        // the folder shown (null: the top level); kept while the page is open
  let lib = { folders: [], projects: [] }; // the last library read, for the trail and the Move list
  let menu = null;        // the open "Move to" list, if any

  function revokeProjThumbs() {
    for (const u of projThumbUrls) URL.revokeObjectURL(u);
    projThumbUrls = [];
  }

  /** "today", "yesterday", "3 days ago" (up to 6 days), else the date; counted in calendar days on this device. */
  function relativeDay(ts, now) {
    const day0 = (t) => new Date(t).setHours(0, 0, 0, 0);
    const days = Math.round((day0(now) - day0(ts)) / 86400000);
    if (days === 0) return 'today';
    if (days === 1) return 'yesterday';
    if (days > 1 && days < 7) return `${days} days ago`;
    return new Date(ts).toLocaleDateString();
  }

  function projEl(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text != null) e.textContent = text;
    return e;
  }
  function iconButton(className, label, svg) {
    const b = projEl('button', `proj-icon ${className}`);
    b.type = 'button'; b.title = label; b.setAttribute('aria-label', label); b.innerHTML = svg;
    return b;
  }

  async function openSavedProject(it) {
    try {
      await restore(it);
      closeProjects();
    } catch (err) {
      setStatus(`Could not load "${it.name || 'relief'}": ${errText(err)}`);
    }
  }

  /** The inline name field of a card (a project's or a folder's): Enter or leaving it keeps the name, Esc cancels. */
  function startRename(nameRow, nameEl, renameBtn, it) {
    const name = it.name || (it.kind === 'folder' ? 'Folder' : 'relief');
    const input = projEl('input', 'proj-rename-in');
    input.type = 'text'; input.value = name; input.enterKeyHint = 'done'; input.setAttribute('aria-label', 'New name');
    nameRow.replaceChildren(input);
    input.focus(); input.select();
    let done = false;
    const finish = async (keep) => {
      if (done) return;
      done = true;
      const next = input.value.trim();
      if (!keep || !next || next === name) { nameRow.replaceChildren(nameEl, renameBtn); return; }
      try {
        await renameProject(it.id, next);
      } catch (err) {
        setStatus(`Could not rename "${name}": ${errText(err)}`);
      }
      renderProjectList();
    };
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
      else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); finish(false); } // cancels the rename only
    });
    input.addEventListener('blur', () => finish(true));
  }

  /** A question over the card: the words, then its buttons ([label, className, action]); the last one gets the focus. */
  function askOnCard(card, words, buttons) {
    const btns = projEl('div'), ask = projEl('div', 'proj-confirm');
    for (const [label, cls, act] of buttons) {
      const b = projEl('button', cls, label);
      b.type = 'button';
      b.addEventListener('click', () => act(ask, btns));
      btns.append(b);
    }
    ask.append(projEl('span', '', words), btns);
    card.append(ask);
    btns.lastChild.focus();
  }

  /** The name row and its rename button, the same on both kinds of card. */
  function nameParts(it, fallback) {
    const name = it.name || fallback;
    const nameEl = projEl('span', 'proj-name', name); nameEl.title = name;
    const renameBtn = iconButton('proj-rename', `Rename ${name}`, PROJ_ICON.pencil());
    const nameRow = projEl('div', 'proj-name-row'); nameRow.append(nameEl, renameBtn);
    renameBtn.addEventListener('click', () => startRename(nameRow, nameEl, renameBtn, it));
    return { name, nameEl, renameBtn, nameRow };
  }

  function folderCard(f, inside) {
    const { name, nameEl, renameBtn, nameRow } = nameParts(f, 'Folder');
    const card = projEl('div', 'proj-card proj-folder');
    card.dataset.id = f.id;
    const open = projEl('button', 'proj-open');
    open.type = 'button'; open.setAttribute('aria-label', `Open folder ${name}`); open.innerHTML = PROJ_ICON.folder();
    const n = inside.projects, k = inside.folders;
    const words = [k ? `${k} folder${k > 1 ? 's' : ''}` : '', n ? `${n} project${n > 1 ? 's' : ''}` : ''].filter(Boolean).join(' · ') || 'Empty';
    const sub = projEl('div', 'proj-sub'); sub.append(projEl('span', 'proj-count', words));
    const info = projEl('div', 'proj-info'); info.append(nameRow, sub);
    const delBtn = iconButton('proj-del', `Delete folder ${name}`, PROJ_ICON.trash());
    const acts = projEl('div', 'proj-actions'); acts.append(delBtn);
    card.append(open, info, acts);
    card.addEventListener('click', (ev) => {
      if (ev.target.closest('button:not(.proj-open), input, .proj-confirm')) return;
      goTo(f.id);
    });
    delBtn.addEventListener('click', () => {
      if (n + k) {
        askOnCard(card, 'Move or delete what is inside first.', [['OK', '', (ask) => ask.remove()]]);
        return;
      }
      askOnCard(card, 'Delete this folder?', [
        ['Delete', 'danger', async (ask, btns) => {
          for (const b of btns.children) b.disabled = true;
          try { await deleteProject(f.id); } catch (err) { setStatus(`Could not delete "${name}": ${errText(err)}`); }
          renderProjectList();
        }],
        ['Keep', '', (ask) => ask.remove()],
      ]);
    });
    renameBtn.title = `Rename folder ${name}`;
    return { card, nameEl };
  }

  function projectCard(it, now, fresh) {
    const { name, nameRow } = nameParts(it, 'relief');
    const ts = it.updatedAt || now;
    const card = projEl('div', fresh ? 'proj-card just-saved' : 'proj-card');
    card.dataset.id = it.id;
    const open = projEl('button', 'proj-open');
    open.type = 'button'; open.setAttribute('aria-label', `Open ${name}`);
    if (it.thumbBlob) {
      const url = URL.createObjectURL(it.thumbBlob);
      projThumbUrls.push(url);
      const img = projEl('img'); img.alt = ''; img.src = url;
      open.append(img);
    } else {
      open.innerHTML = PROJ_ICON.image();
    }
    const date = projEl('span', 'proj-date', relativeDay(ts, now)); date.title = new Date(ts).toLocaleString();
    const sub = projEl('div', 'proj-sub'); sub.append(date, projEl('span', it.raw ? 'proj-chip hm' : 'proj-chip', it.raw ? 'Height map' : 'Photo only'));
    const info = projEl('div', 'proj-info'); info.append(nameRow, sub);
    const moveBtn = iconButton('proj-move', `Move ${name} to a folder`, PROJ_ICON.move());
    const fileBtn = iconButton('proj-file', `Save ${name} to a file`, PROJ_ICON.toFile());
    const delBtn = iconButton('proj-del', `Delete ${name}`, PROJ_ICON.trash());
    const acts = projEl('div', 'proj-actions'); acts.append(moveBtn, fileBtn, delBtn);
    card.append(open, info, acts);

    // A tap anywhere on the card opens it, except on its own controls (rename, the buttons, the delete question).
    card.addEventListener('click', (ev) => {
      if (ev.target.closest('button:not(.proj-open), input, .proj-confirm')) return;
      openSavedProject(it);
    });
    moveBtn.addEventListener('click', () => openMoveMenu(it, moveBtn));
    fileBtn.addEventListener('click', () => saveToFile(it, name));
    // Delete asks on the card itself: "Delete this project? [Delete] [Keep]".
    delBtn.addEventListener('click', () => {
      askOnCard(card, 'Delete this project?', [
        ['Delete', 'danger', async (ask, btns) => {
          for (const b of btns.children) b.disabled = true;
          try { await deleteProject(it.id); } catch (err) { setStatus(`Could not delete "${name}": ${errText(err)}`); }
          renderProjectList();
        }],
        ['Keep', '', (ask) => ask.remove()],
      ]);
    });
    return card;
  }

  /** The trail above the cards: "Projects", or "Projects › Wood signs › Doors" with the upper parts as links. */
  function drawTrail() {
    const trail = folderTrail(lib.folders, here);
    trailEl.textContent = '';
    upBtn.hidden = !trail.length;
    const crumb = (label, id, last) => {
      if (last) { const b = projEl('b', '', label); b.setAttribute('aria-current', 'location'); return b; }
      const a = projEl('button', 'proj-crumb', label);
      a.type = 'button';
      a.addEventListener('click', () => goTo(id));
      return a;
    };
    trailEl.append(crumb('Projects', null, !trail.length));
    trail.forEach((f, i) => {
      trailEl.append(projEl('span', 'proj-sep', '›'), crumb(f.name || 'Folder', f.id, i === trail.length - 1));
    });
  }

  function goTo(id) {
    here = id || null;
    renderProjectList();
  }

  async function renderProjectList(highlightId = null, renameId = null) {
    const gen = ++projListGen;
    closeMoveMenu();
    try {
      lib = await listLibrary();
    } catch (err) {
      if (gen !== projListGen) return;
      revokeProjThumbs();
      projListEl.textContent = '';
      setStatus(`Could not read saved projects: ${errText(err)}`);
      return;
    }
    if (gen !== projListGen) return;
    const ids = new Set(lib.folders.map((f) => f.id));
    if (here && !ids.has(here)) here = null; // the folder shown was deleted
    drawTrail();
    revokeProjThumbs();
    projListEl.textContent = '';
    const folders = lib.folders.filter((f) => placeOf(f, ids) === here);
    const projects = lib.projects.filter((p) => placeOf(p, ids) === here);
    if (!folders.length && !projects.length) {
      const empty = projEl('div', 'proj-empty');
      if (here) empty.append(projEl('b', '', 'This folder is empty'), projEl('span', '', 'Save your work here, or move projects in with the folder button on their card.'));
      else empty.append(projEl('b', '', 'No saved projects yet'), projEl('span', '', "Save your current work above; it's also saved automatically and restored when you reopen the app."));
      projListEl.append(empty);
      return;
    }
    const count = (fid) => ({ projects: lib.projects.filter((p) => placeOf(p, ids) === fid).length, folders: lib.folders.filter((f) => placeOf(f, ids) === fid).length });
    let toRename = null;
    for (const f of folders) {
      const { card } = folderCard(f, count(f.id));
      projListEl.append(card);
      if (f.id === renameId) toRename = card;
    }
    const now = Date.now();
    for (const it of projects) projListEl.append(projectCard(it, now, it.id === highlightId));
    if (toRename) { toRename.scrollIntoView({ block: 'nearest' }); toRename.querySelector('.proj-rename').click(); }
  }

  /** A new folder where you are (or inside `parent`), its name field open. */
  async function newFolder(parent = here) {
    const names = lib.folders.filter((f) => (f.parent || null) === parent).map((f) => f.name);
    try {
      return await createFolder(uniqueName(names, 'New folder'), parent);
    } catch (err) {
      setStatus(`Could not make a folder: ${errText(err)}`);
      return null;
    }
  }

  // ---- "Move to": every folder (indented under its parent), the top level first, and New folder… at the end ----
  function closeMoveMenu() {
    if (!menu) return;
    menu.el.remove();
    const back = menu.from;
    menu = null;
    if (back && back.isConnected) back.focus();
  }
  function openMoveMenu(it, from) {
    closeMoveMenu();
    const ids = new Set(lib.folders.map((f) => f.id)), at = placeOf(it, ids);
    const el = projEl('div', 'proj-menu');
    el.setAttribute('role', 'menu'); el.setAttribute('aria-label', `Move ${it.name || 'relief'} to`);
    el.append(projEl('div', 'proj-menu-title', `Move "${it.name || 'relief'}" to`));
    const item = (label, svg, depth, act, current) => {
      const b = projEl('button', current ? 'proj-menu-item here' : 'proj-menu-item');
      b.type = 'button'; b.setAttribute('role', 'menuitem');
      b.style.paddingLeft = `${10 + depth * 16}px`;
      b.innerHTML = svg;
      b.append(projEl('span', '', label));
      if (current) { b.disabled = true; b.setAttribute('aria-disabled', 'true'); b.title = 'It is here'; }
      b.addEventListener('click', act);
      el.append(b);
      return b;
    };
    const moveTo = async (fid) => {
      try { await moveProject(it.id, fid); } catch (err) { setStatus(`Could not move "${it.name || 'relief'}": ${errText(err)}`); }
      renderProjectList();
    };
    item('Projects (top)', PROJ_ICON.menuFolder(), 0, () => moveTo(null), at === null);
    for (const { folder, depth } of folderTree(lib.folders)) item(folder.name || 'Folder', PROJ_ICON.menuFolder(), depth, () => moveTo(folder.id), at === folder.id);
    item('New folder…', PROJ_ICON.newFolder(), 0, async () => {
      const f = await newFolder(here);
      if (!f) return;
      try { await moveProject(it.id, f.id); } catch (err) { setStatus(`Could not move "${it.name || 'relief'}": ${errText(err)}`); }
      renderProjectList(null, f.id);
    });
    projModal.append(el);
    // Below the button, or above it when there is no room; kept inside the window.
    const r = from.getBoundingClientRect(), m = el.getBoundingClientRect(), vw = innerWidth, vh = innerHeight;
    el.style.left = `${Math.max(8, Math.min(r.left, vw - m.width - 8))}px`;
    el.style.top = `${r.bottom + 4 + m.height <= vh - 8 ? r.bottom + 4 : Math.max(8, r.top - 4 - m.height)}px`;
    menu = { el, from };
    const first = el.querySelector('.proj-menu-item:not([disabled])');
    if (first) first.focus();
    el.addEventListener('keydown', (ev) => {
      const items = [...el.querySelectorAll('.proj-menu-item:not([disabled])')], i = items.indexOf(document.activeElement);
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        items[(i + (ev.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
      }
    });
  }

  // ---- project files ----
  async function saveToFile(rec, name) {
    try {
      downloadBlob(await encodeProjectFile(rec), projectFileName(name));
      setStatus(`Saved "${name}" as a file (${projectFileName(name)})`);
    } catch (err) {
      setStatus(`Could not save "${name}" as a file: ${errText(err)}`);
    }
  }
  /** Open file: the project goes into the folder shown, then opens in the app. */
  async function openFile(file) {
    let rec;
    try {
      rec = decodeProjectFile(await file.arrayBuffer());
      if (!rec || typeof rec !== 'object' || rec.kind === 'folder' || !(rec.photoBlob || rec.raw)) throw new Error('Not a HeightMap Studio project file');
    } catch (err) {
      setStatus(`Could not open "${file.name}": ${errText(err)}`);
      return;
    }
    const name = rec.name || file.name.replace(/\.hmproj$/i, '') || 'relief';
    rec = { ...rec, id: `p_${Date.now()}`, name, folder: here, updatedAt: Date.now(), pendingAnalysis: null };
    try {
      await saveProject(rec);
    } catch (err) {
      setStatus(`Could not keep "${name}" in Projects: ${errText(err)}`);
    }
    await openSavedProject(rec);
  }

  function closeProjects() {
    closeMoveMenu();
    projModal.hidden = true;
    projListGen++;
    revokeProjThumbs();
    projListEl.textContent = '';
  }

  $('btn-projects').addEventListener('click', () => {
    projNameIn.value = getName() || 'relief';
    projSaveBtn.disabled = !hasWork();
    toFileBtn.disabled = !hasWork();
    renderProjectList();
    projModal.hidden = false;
  });
  $('btn-proj-close').addEventListener('click', closeProjects);
  // Thumbnails or a list, kept on this device (Fred, 2026-12-24: "Allow list or thumbnails").
  const VIEW_KEY = 'hm-proj-view';
  const setView = (v) => {
    const list = v === 'list';
    projListEl.classList.toggle('as-list', list);
    $('btn-proj-grid').setAttribute('aria-pressed', String(!list));
    $('btn-proj-list').setAttribute('aria-pressed', String(list));
    try { localStorage.setItem(VIEW_KEY, list ? 'list' : 'grid'); } catch { /* private mode: this visit only */ }
  };
  let savedView = 'grid';
  try { savedView = localStorage.getItem(VIEW_KEY) || 'grid'; } catch { /* no storage */ }
  setView(savedView);
  $('btn-proj-grid').addEventListener('click', () => setView('grid'));
  $('btn-proj-list').addEventListener('click', () => setView('list'));
  upBtn.addEventListener('click', () => {
    const trail = folderTrail(lib.folders, here);
    goTo(trail.length > 1 ? trail[trail.length - 2].id : null);
  });
  $('btn-proj-newfolder').addEventListener('click', async () => {
    const f = await newFolder(here);
    if (f) renderProjectList(null, f.id);
  });
  $('btn-proj-openfile').addEventListener('click', () => { fileIn.value = ''; fileIn.click(); });
  $('btn-proj-newfile').addEventListener('click', () => { closeProjects(); onNewFile(); });
  fileIn.addEventListener('change', () => { if (fileIn.files && fileIn.files[0]) openFile(fileIn.files[0]); });
  toFileBtn.addEventListener('click', async () => {
    if (!hasWork()) return;
    const name = projNameIn.value.trim() || getName() || 'relief';
    setName(name);
    let rec;
    try { rec = await serialize(`p_${Date.now()}`, name); } catch (err) { setStatus(`Could not save "${name}" as a file: ${errText(err)}`); return; }
    saveToFile({ ...rec, pendingAnalysis: null }, name);
  });
  // Esc closes the Move list first, else the window; a click on the backdrop closes the window (a press that started
  // inside the window and ended outside does not); a press outside the Move list closes it.
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape' || projModal.hidden) return;
    if (menu) closeMoveMenu();
    else closeProjects();
  });
  let projPressOnBackdrop = false;
  projModal.addEventListener('pointerdown', (ev) => {
    projPressOnBackdrop = ev.target === projModal && !menu;
    if (menu && !menu.el.contains(ev.target)) { const m = menu; menu = null; m.el.remove(); }
  });
  projModal.addEventListener('click', (ev) => {
    if (ev.target === projModal && projPressOnBackdrop) closeProjects();
  });
  // Save (the button, or Enter in the name field): the new card comes first in the list, briefly highlighted, in the
  // folder shown.
  $('proj-save-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!hasWork()) return;
    const name = projNameIn.value.trim() || getName() || 'relief';
    setName(name);
    const id = `p_${Date.now()}`;
    try {
      await saveProject({ ...(await serialize(id, name)), folder: here });
    } catch (err) {
      setStatus(`Could not save the project: ${errText(err)}`);
      return;
    }
    renderProjectList(id);
  });
}
