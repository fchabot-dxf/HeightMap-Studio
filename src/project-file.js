// src/project-file.js — A saved project as ONE file (.hmproj), to keep outside the browser or move to another device
// (Fred, 2026-12-24: "save project to file"). Pure: no DOM; Blob and TextEncoder only, so Node tests run it directly.
//
// The file: the 8 bytes "HMPROJ1\n", a 4-byte little-endian length, that many bytes of JSON (the record, with each
// binary value replaced by {"$part": i}), then the parts one after another. The JSON's `parts` lists each part's kind
// (a typed array's name, or "blob" with its type) and byte length. Photos stay PNG and height maps stay raw floats, so
// a file is about the size of the project in the browser.

const MAGIC = 'HMPROJ1\n';
export const PROJECT_FILE_EXT = '.hmproj';
const ARRAYS = { Float32Array, Float64Array, Uint8Array, Uint16Array, Int16Array, Uint32Array, Int32Array };

/** The record as a file (a Blob). Blobs and typed arrays anywhere in it become parts; everything else is JSON. */
export async function encodeProjectFile(record) {
  const parts = [], bodies = [];
  const walk = (v) => {
    if (v instanceof Blob) {
      parts.push({ kind: 'blob', type: v.type || '', bytes: v.size });
      bodies.push(v);
      return { $part: parts.length - 1 };
    }
    if (ArrayBuffer.isView(v) && ARRAYS[v.constructor.name]) {
      parts.push({ kind: v.constructor.name, bytes: v.byteLength });
      bodies.push(new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice());
      return { $part: parts.length - 1 };
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, x] of Object.entries(v)) if (x !== undefined) o[k] = walk(x);
      return o;
    }
    return v;
  };
  const json = new TextEncoder().encode(JSON.stringify({ app: 'HeightMap Studio', format: 1, record: walk(record), parts }));
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, json.length, true);
  return new Blob([MAGIC, len, json, ...bodies], { type: 'application/octet-stream' });
}

/** The record back from a file's bytes (an ArrayBuffer). Throws "Not a HeightMap Studio project file" otherwise. */
export function decodeProjectFile(buf) {
  const bad = () => new Error('Not a HeightMap Studio project file');
  const u8 = new Uint8Array(buf);
  if (u8.length < 12 || new TextDecoder().decode(u8.subarray(0, 8)) !== MAGIC) throw bad();
  const n = new DataView(buf, 8, 4).getUint32(0, true);
  if (12 + n > u8.length) throw bad();
  let head;
  try { head = JSON.parse(new TextDecoder().decode(u8.subarray(12, 12 + n))); } catch { throw bad(); }
  if (!head || head.format !== 1 || !Array.isArray(head.parts)) throw bad();
  let at = 12 + n;
  const values = head.parts.map((p) => {
    if (at + p.bytes > u8.length) throw bad();
    const bytes = u8.slice(at, at + p.bytes); // a copy: its own buffer, aligned for any typed array
    at += p.bytes;
    if (p.kind === 'blob') return new Blob([bytes], { type: p.type || '' });
    const A = ARRAYS[p.kind];
    if (!A) throw bad();
    return new A(bytes.buffer);
  });
  const unwalk = (v) => {
    if (Array.isArray(v)) return v.map(unwalk);
    if (v && typeof v === 'object') {
      if (Number.isInteger(v.$part) && Object.keys(v).length === 1) {
        if (!(v.$part in values)) throw bad();
        return values[v.$part];
      }
      const o = {};
      for (const [k, x] of Object.entries(v)) o[k] = unwalk(x);
      return o;
    }
    return v;
  };
  return unwalk(head.record);
}

/** A file name for a project: its name without characters file systems refuse, plus .hmproj. */
export function projectFileName(name) {
  const base = String(name || 'relief').replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'relief';
  return base + PROJECT_FILE_EXT;
}
