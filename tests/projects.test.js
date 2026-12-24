// tests/projects.test.js — Project files (src/project-file.js: a project as one .hmproj file and back) and the Projects
// window's folder helpers (src/projects.js: placeOf, folderTree, folderTrail, uniqueName). No browser storage needed.
import assert from 'node:assert/strict';
import { encodeProjectFile, decodeProjectFile, projectFileName } from '../src/project-file.js';
import { placeOf, folderTree, folderTrail, uniqueName } from '../src/projects.js';

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; console.log(`ok - ${m}`); };
const same = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

// A project record as the app makes it: PNG blobs, typed arrays, nulls, nested settings.
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const raw = new Float32Array([0, 0.25, 0.5, 1, NaN, -0]);
const rec = {
  id: 'p_1', name: 'Oak leaf sign', updatedAt: 1766500000000, folder: 'f_a',
  photoBlob: new Blob([png], { type: 'image/png' }), thumbBlob: new Blob([png.slice(0, 4)], { type: 'image/png' }),
  photoW: 3, photoH: 2, crop: { x0: 0.1, y0: 0, x1: 1, y1: 0.9 }, srcW: 3, srcH: 2,
  raw, origRaw: raw.slice(), mask: new Uint8Array([1, 0, 1, 1, 0, 1]), origMask: null, guide: undefined,
  depthStale: false, pendingAnalysis: null,
  settings: { unit: 'mm', width: '120', invert: true, rotX: 0, list: [1, 'a', null] },
};

{
  const file = await encodeProjectFile(rec);
  const back = decodeProjectFile(await file.arrayBuffer());
  ok(back.name === rec.name && back.updatedAt === rec.updatedAt && back.folder === 'f_a' && back.photoW === 3, 'round trip: plain fields');
  ok(JSON.stringify(back.crop) === JSON.stringify(rec.crop) && JSON.stringify(back.settings) === JSON.stringify(rec.settings), 'round trip: nested settings and crop');
  ok(back.raw instanceof Float32Array && same(back.raw, raw) && back.origRaw instanceof Float32Array && same(back.origRaw, raw), 'round trip: Float32 height maps bit for bit (NaN and -0 kept)');
  ok(back.mask instanceof Uint8Array && same(back.mask, rec.mask), 'round trip: the cut-out mask');
  ok(back.origMask === null && !('guide' in back) && back.pendingAnalysis === null && back.depthStale === false, 'round trip: null stays null, undefined is left out');
  ok(back.photoBlob instanceof Blob && back.photoBlob.type === 'image/png' && same(new Uint8Array(await back.photoBlob.arrayBuffer()), png), 'round trip: the photo PNG, type kept');
  ok(file.size < 12 + 1200 + png.length + 4 + raw.byteLength * 2 + 6, `about the size of the parts (${file.size} bytes)`);
}

{
  // A typed array that is a window into a bigger buffer saves only its own bytes.
  const big = new Float32Array([9, 9, 1, 2, 3, 9]);
  const back = decodeProjectFile(await (await encodeProjectFile({ raw: big.subarray(2, 5) })).arrayBuffer());
  ok(same(back.raw, [1, 2, 3]), 'a subarray saves its own values only');
}

{
  const refuse = (buf, m) => { assert.throws(() => decodeProjectFile(buf), /Not a HeightMap Studio project file/); checks++; console.log(`ok - ${m}`); };
  refuse(new TextEncoder().encode('PK\x03\x04 not ours at all').buffer, 'another kind of file is refused in words');
  refuse(new ArrayBuffer(3), 'a too-short file is refused');
  const good = new Uint8Array(await (await encodeProjectFile(rec)).arrayBuffer());
  refuse(good.slice(0, good.length - 5).buffer, 'a cut-off file is refused');
}

ok(projectFileName('Oak: leaf/sign?') === 'Oak leaf sign.hmproj' && projectFileName('') === 'relief.hmproj', 'file names drop characters file systems refuse');

// Folders
{
  const folders = [
    { id: 'f_b', kind: 'folder', name: 'Wood signs', parent: null },
    { id: 'f_a', kind: 'folder', name: 'Gifts', parent: null },
    { id: 'f_c', kind: 'folder', name: 'Doors', parent: 'f_b' },
    { id: 'f_x', kind: 'folder', name: 'Lost', parent: 'f_gone' }, // its parent was deleted
    { id: 'f_p', kind: 'folder', name: 'Loop 1', parent: 'f_q' }, { id: 'f_q', kind: 'folder', name: 'Loop 2', parent: 'f_p' },
  ];
  const ids = new Set(folders.map((f) => f.id));
  ok(placeOf({ id: 'p1', folder: 'f_b' }, ids) === 'f_b' && placeOf({ id: 'p2' }, ids) === null && placeOf({ id: 'p3', folder: 'f_gone' }, ids) === null,
    'a project sits in its folder; one saved before folders, or whose folder is gone, sits at the top');
  const tree = folderTree(folders).map((t) => `${'-'.repeat(t.depth)}${t.folder.name}`);
  ok(JSON.stringify(tree.slice(0, 4)) === JSON.stringify(['Gifts', 'Lost', 'Wood signs', '-Doors']) && tree.length === 6 && tree.includes('Loop 1') && tree.includes('Loop 2'),
    `folder tree: by name, children under their parent, every folder once even in a loop (${tree.join(', ')})`);
  ok(folderTrail(folders, 'f_c').map((f) => f.name).join(' > ') === 'Wood signs > Doors' && folderTrail(folders, null).length === 0 && folderTrail(folders, 'nope').length === 0,
    'the trail from the top down to a folder');
  ok(folderTrail(folders, 'f_p').length <= 2, 'a trail through a loop ends');
  ok(uniqueName(['New folder', 'new folder 2'], 'New folder') === 'New folder 3' && uniqueName(['Gifts'], 'New folder') === 'New folder', 'new folders get a free name');
}

console.log(`projects.test: ${checks} checks passed`);
