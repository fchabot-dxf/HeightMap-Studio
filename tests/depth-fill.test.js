// tests/depth-fill.test.js — Unit tests for the depth worker's NaN/Inf fill (src/depth-fill.js).
import assert from 'node:assert/strict';
import { fillNonFinite } from '../src/depth-fill.js';

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };

// A ramp 0..1 left to right with a 3×3 NaN/Inf hole in the middle: filled from neighbours, not 0.
const W = 9, H = 7;
const g = new Float32Array(W * H);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) g[y * W + x] = x / (W - 1);
for (let y = 2; y <= 4; y++) for (let x = 3; x <= 5; x++) g[y * W + x] = (x + y) % 2 ? NaN : Infinity;
const filled = fillNonFinite(g, W, H);
ok(filled === 9, `counts the 9 non-finite cells (got ${filled})`);
ok(g.every(Number.isFinite), 'no non-finite cell left');
const mid = g[3 * W + 4];
ok(Math.abs(mid - 0.5) < 0.05, `centre of the hole follows the ramp (~0.5, got ${mid.toFixed(3)}), not a pit at 0`);
ok(g[3 * W + 3] < g[3 * W + 5], 'hole keeps the left-to-right slope');

// Transparent cells are neither filled nor used as a source; an unreachable island becomes 0.
const m = new Uint8Array([1, 1, 0, 1, 0, 0, 0, 0, 1]);
const g2 = new Float32Array([0.4, NaN, 0, 0.9, 0, 0, 0, 0, NaN]);
const n2 = fillNonFinite(g2, 3, 3, m);
ok(n2 === 2, `two unmasked non-finite cells (got ${n2})`);
ok(Math.abs(g2[1] - 0.65) < 1e-6, `cell 1 = mean of its unmasked neighbours 0.4 and 0.9 (got ${g2[1]})`);
ok(g2[8] === 0, 'island cell walled in by transparent cells -> 0');
ok(g2[2] === 0 && g2[4] === 0 && g2[5] === 0, 'transparent cells untouched');

// Nothing to fill.
ok(fillNonFinite(new Float32Array([0.1, 0.2]), 2, 1) === 0, 'all finite -> 0 filled');

console.log(`depth-fill.test: ${checks} checks passed`);
