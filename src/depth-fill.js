// src/depth-fill.js — Pure helper for the depth worker: fill NaN/Inf depth cells from their valid neighbours.

/**
 * Fill every non-finite cell of `grid` (W×H, row-major) with the mean of its finite 8-neighbours, growing inward one
 * ring per pass so a hole of any size closes from its edge. Each pass reads the previous pass only (order-independent).
 * Cells with `mask[i] === 0` (transparent) are never filled and never used as a source.
 * A cell no finite cell can reach (an island walled in by transparent cells) becomes 0.
 * Returns the number of cells that were non-finite (all of them are finite afterwards).
 */
export function fillNonFinite(grid, W, H, mask = null) {
  let todo = [];
  for (let i = 0; i < grid.length; i++) {
    if ((!mask || mask[i]) && !Number.isFinite(grid[i])) todo.push(i);
  }
  const count = todo.length;
  while (todo.length) {
    const left = [], done = [], vals = [];
    for (const i of todo) {
      const x = i % W, y = (i - x) / W;
      let sum = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if ((!dx && !dy) || xx < 0 || xx >= W) continue;
          const j = yy * W + xx;
          if (mask && !mask[j]) continue;
          const v = grid[j];
          if (Number.isFinite(v)) { sum += v; n++; }
        }
      }
      if (n) { done.push(i); vals.push(sum / n); } else left.push(i);
    }
    if (!done.length) {
      for (const i of left) grid[i] = 0;
      break;
    }
    for (let k = 0; k < done.length; k++) grid[done[k]] = vals[k];
    todo = left;
  }
  return count;
}
