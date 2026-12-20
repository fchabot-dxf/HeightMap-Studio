// tools/deploy.mjs — Deploy the live site (Cloudflare Pages, project heightmap-studio) with ONLY what the app serves:
// index.html and src/. Copied into .deploy/ (git-ignored) first, so tests, notes, .evidence/ and the like are never public.
// Usage: node tools/deploy.mjs        (add --dry to stage the files and list them without deploying)
import { cpSync, rmSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, '.deploy');
const SHIP = ['index.html', 'src'];

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT);
for (const p of SHIP) cpSync(path.join(ROOT, p), path.join(OUT, p), { recursive: true });

const files = [];
const walk = (dir) => { for (const n of readdirSync(dir)) { const f = path.join(dir, n); if (statSync(f).isDirectory()) walk(f); else files.push(path.relative(OUT, f).replace(/\\/g, '/')); } };
walk(OUT);
console.log(`staged ${files.length} files: ${files.join(', ')}`);
if (process.argv.includes('--dry')) process.exit(0);

const wrangler = process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler';
const r = spawnSync(wrangler, ['pages', 'deploy', OUT, '--project-name=heightmap-studio', '--branch=main'], { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' });
process.exit(r.status ?? 1);
