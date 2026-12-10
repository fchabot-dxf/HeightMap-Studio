// src/mesh-worker.js — Module Web Worker for the STL with Simplify mesh: the page stays responsive while it runs.
// It runs the same heightmapToMesh and trisToBinaryStl as the page and the node tests (no second code path).
import { heightmapToMesh, trisToBinaryStl } from './heightmap.js';

self.addEventListener('message', (ev) => {
  const { raw, srcW, srcH, opts, label } = ev.data;
  let last = '';
  const onSimplifyProgress = (pass, fraction) => {
    const pct = Math.floor(100 * fraction), key = `${pass}:${pct}`;
    if (key === last) return;
    last = key;
    self.postMessage({ type: 'progress', pass, pct });
  };
  const { tris } = heightmapToMesh(raw, srcW, srcH, { ...opts, onSimplifyProgress });
  if (!tris.length) {
    self.postMessage({ type: 'done', stl: null });
    return;
  }
  const stl = trisToBinaryStl(tris, label);
  self.postMessage({ type: 'done', stl }, [stl.buffer]);
});
