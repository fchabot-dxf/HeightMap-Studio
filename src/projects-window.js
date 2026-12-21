// src/projects-window.js — The Projects window: the saved projects as cards (newest first; listProjects leaves the
// autosave record out), with open, rename and delete on each card, and Save under a name. Storage is projects.js; what
// a project holds, and opening one, are the app's (serialize / restore).
import { saveProject, listProjects, deleteProject, renameProject } from './projects.js';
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
 */
export function mountProjectsWindow({ restore, serialize, setStatus, errText, getName, setName, hasWork }) {
  const projModal = $('proj-modal'), projListEl = $('proj-list'), projNameIn = $('in-proj-name'), projSaveBtn = $('btn-proj-save');
  // Projects window: the saved projects as cards, newest first (listProjects leaves the autosave record out).
  // The project cards' icons (src/icons.js): Delete, Rename, and the picture shown when a project has none.
  const PROJ_ICON = { trash: () => icon('delete', 16), pencil: () => icon('rename', 15), image: () => icon('no-thumb', 28) };
  let projThumbUrls = []; // the cards' thumbnail object URLs: revoked when the list is drawn again or the window closes
  let projListGen = 0;    // a newer draw (or a close) makes an older draw still reading storage stop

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

  function projectCard(it, now, fresh) {
    const name = it.name || 'relief', ts = it.updatedAt || now;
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
    const nameEl = projEl('span', 'proj-name', name); nameEl.title = name;
    const renameBtn = iconButton('proj-rename', `Rename ${name}`, PROJ_ICON.pencil());
    const nameRow = projEl('div', 'proj-name-row'); nameRow.append(nameEl, renameBtn);
    const date = projEl('span', 'proj-date', relativeDay(ts, now)); date.title = new Date(ts).toLocaleString();
    const sub = projEl('div', 'proj-sub'); sub.append(date, projEl('span', it.raw ? 'proj-chip hm' : 'proj-chip', it.raw ? 'Height map' : 'Photo only'));
    const info = projEl('div', 'proj-info'); info.append(nameRow, sub);
    const delBtn = iconButton('proj-del', `Delete ${name}`, PROJ_ICON.trash());
    card.append(open, info, delBtn);

    // A tap anywhere on the card opens it, except on its own controls (rename, delete, the delete question).
    card.addEventListener('click', (ev) => {
      if (ev.target.closest('button:not(.proj-open), input, .proj-confirm')) return;
      openSavedProject(it);
    });

    renameBtn.addEventListener('click', () => {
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
    });

    // Delete asks on the card itself: "Delete this project? [Delete] [Keep]".
    delBtn.addEventListener('click', () => {
      const yes = projEl('button', 'danger', 'Delete'), no = projEl('button', '', 'Keep');
      yes.type = 'button'; no.type = 'button';
      const btns = projEl('div'); btns.append(yes, no);
      const ask = projEl('div', 'proj-confirm'); ask.append(projEl('span', '', 'Delete this project?'), btns);
      card.append(ask);
      no.focus();
      no.addEventListener('click', () => ask.remove());
      yes.addEventListener('click', async () => {
        yes.disabled = true; no.disabled = true;
        try {
          await deleteProject(it.id);
        } catch (err) {
          setStatus(`Could not delete "${name}": ${errText(err)}`);
        }
        renderProjectList();
      });
    });
    return card;
  }

  async function renderProjectList(highlightId = null) {
    const gen = ++projListGen;
    let items;
    try {
      items = await listProjects();
    } catch (err) {
      if (gen !== projListGen) return;
      revokeProjThumbs();
      projListEl.textContent = '';
      setStatus(`Could not read saved projects: ${errText(err)}`);
      return;
    }
    if (gen !== projListGen) return;
    revokeProjThumbs();
    projListEl.textContent = '';
    if (!items.length) {
      const empty = projEl('div', 'proj-empty');
      empty.append(projEl('b', '', 'No saved projects yet'),
        projEl('span', '', "Save your current work above; it's also saved automatically and restored when you reopen the app."));
      projListEl.append(empty);
      return;
    }
    const now = Date.now();
    for (const it of items) projListEl.append(projectCard(it, now, it.id === highlightId));
  }

  function closeProjects() {
    projModal.hidden = true;
    projListGen++;
    revokeProjThumbs();
    projListEl.textContent = '';
  }

  $('btn-projects').addEventListener('click', () => {
    projNameIn.value = getName() || 'relief';
    projSaveBtn.disabled = !hasWork();
    renderProjectList();
    projModal.hidden = false;
  });
  $('btn-proj-close').addEventListener('click', closeProjects);
  // Esc and a click on the backdrop close the window (a press that started inside the window and ended outside does not).
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !projModal.hidden) closeProjects();
  });
  let projPressOnBackdrop = false;
  projModal.addEventListener('pointerdown', (ev) => { projPressOnBackdrop = ev.target === projModal; });
  projModal.addEventListener('click', (ev) => {
    if (ev.target === projModal && projPressOnBackdrop) closeProjects();
  });
  // Save (the button, or Enter in the name field): the new card comes first in the list, briefly highlighted.
  $('proj-save-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!hasWork()) return;
    const name = projNameIn.value.trim() || getName() || 'relief';
    setName(name);
    const id = `p_${Date.now()}`;
    try {
      await saveProject(await serialize(id, name));
    } catch (err) {
      setStatus(`Could not save the project: ${errText(err)}`);
      return;
    }
    renderProjectList(id);
  });
}
