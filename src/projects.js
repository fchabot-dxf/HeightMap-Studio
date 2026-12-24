// src/projects.js — IndexedDB project persistence across browser sessions.
// Folders (Fred, 2026-12-24) live in the same store as the projects, as records { id: 'f_…', kind: 'folder', name,
// parent }, so the database keeps its version; a project names its folder in `folder`. A missing or unknown folder
// means the top level (projects saved before folders are there). The pure helpers below (folderTree, folderTrail,
// placeOf, uniqueName) work on plain lists, so Node tests run them.

const DB_NAME = 'heightmap-studio-db';
const STORE = 'projects';
const VERSION = 1;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveProject(record) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(record);
    tx.oncomplete = () => { db.close(); resolve(record.id); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

export async function getProject(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get(id);
    req.onsuccess = () => { db.close(); resolve(req.result || null); };
    req.onerror = () => { db.close(); reject(req.error); };
  });
}

export async function listProjects() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).getAll();
    req.onsuccess = () => {
      db.close();
      const items = (req.result || []).filter((r) => r.id !== '__autosave__' && r.kind !== 'folder');
      items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      resolve(items);
    };
    req.onerror = () => { db.close(); reject(req.error); };
  });
}

/** The Projects window's whole library in one read: the folders (by name) and the projects (newest first). */
export async function listLibrary() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).getAll();
    req.onsuccess = () => {
      db.close();
      const all = (req.result || []).filter((r) => r.id !== '__autosave__');
      const folders = all.filter((r) => r.kind === 'folder').sort((a, b) => byName(a, b));
      const projects = all.filter((r) => r.kind !== 'folder').sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      resolve({ folders, projects });
    };
    req.onerror = () => { db.close(); reject(req.error); };
  });
}

/** Changes some fields of a saved record in place (everything else stays). Resolves false when no record has that id. */
async function patchRecord(id, patch) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const st = tx.objectStore(STORE);
    let found = false;
    const req = st.get(id);
    req.onsuccess = () => {
      if (!req.result) return;
      found = true;
      st.put({ ...req.result, ...patch });
    };
    tx.oncomplete = () => { db.close(); resolve(found); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

/** Renames a saved project or folder in place (its date and everything else stay). Resolves false when no record has that id. */
export function renameProject(id, name) {
  return patchRecord(id, { name });
}

/** Puts a saved project in a folder (null: the top level). */
export function moveProject(id, folder) {
  return patchRecord(id, { folder: folder || null });
}

/** A new folder inside `parent` (null: the top level); resolves its record. */
export async function createFolder(name, parent = null) {
  const rec = { id: `f_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, kind: 'folder', name, parent: parent || null, updatedAt: Date.now() };
  await saveProject(rec);
  return rec;
}

export async function deleteProject(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(id);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

// ---- pure folder helpers (no storage) ----

function byName(a, b) {
  return String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true, sensitivity: 'base' });
}

/** Where a record sits: its folder (a project's `folder`, a folder's `parent`) when that folder exists, else null (top). */
export function placeOf(rec, folderIds) {
  const at = rec.kind === 'folder' ? rec.parent : rec.folder;
  return at && folderIds.has(at) && at !== rec.id ? at : null;
}

/** Every folder once, depth first, each level by name: [{ folder, depth }] (for the "Move to" list). Cycles end at top. */
export function folderTree(folders) {
  const ids = new Set(folders.map((f) => f.id)), kids = new Map();
  for (const f of [...folders].sort(byName)) {
    const p = placeOf(f, ids);
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(f);
  }
  const out = [], seen = new Set();
  const visit = (p, depth) => {
    for (const f of kids.get(p) || []) {
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      out.push({ folder: f, depth });
      visit(f.id, depth + 1);
    }
  };
  visit(null, 0);
  for (const f of folders) if (!seen.has(f.id)) { seen.add(f.id); out.push({ folder: f, depth: 0 }); } // in a cycle
  return out;
}

/** The folders from the top down to `id` (inclusive); [] for the top level or an unknown id. */
export function folderTrail(folders, id) {
  const byId = new Map(folders.map((f) => [f.id, f])), ids = new Set(byId.keys()), trail = [];
  for (let at = id; at && byId.has(at) && !trail.includes(byId.get(at)); at = placeOf(byId.get(at), ids)) trail.unshift(byId.get(at));
  return trail;
}

/** `base`, or "base 2", "base 3"… : the first one no name in `names` takes (case ignored). */
export function uniqueName(names, base) {
  const taken = new Set([...names].map((n) => String(n).toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base} ${i}`.toLowerCase())) return `${base} ${i}`;
}
