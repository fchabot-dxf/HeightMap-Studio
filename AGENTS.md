# HeightMap Studio — Agent Guide

Standalone browser-based **Photo -> AI Heightmap -> 3D Relief STL / STEP / PNG** application. Pure ES modules with no build step or bundler required.

## Repository Layout
- `index.html`: Single-page app shell, styles, responsive layout (desktop `2D | 3D | Split` view, mobile `2D | 3D` view).
- `src/app.js`: UI controller and the app's state, stage flow (`empty` -> `crop` -> `loading` -> `preview`), the AI jobs, pre-analysis `Photo Brush` and post-analysis `Heightmap Brush` tools (the Heightmap step's Brush tab, `edit-pane-sculpt`; one card for both steps: icon tools, the Heightmap step's one Height tool with a Raise | Lower switch, a Profile row, Hardness off for profiles without one), undo/redo, Clear canvas (header; Undo on the empty screen brings the work back), the Export window (header button, preview step only), brush size shown in mm / in, bit preview tint, the 2D view, autosave + project serialize / restore, and STL/STEP/PNG exports. Windows and views that need little of its state live in their own modules (below), mounted with what they need passed in; a module that imports a `let` from another can't assign it, so state stays here.
- `src/view3d.js`: the 3D preview (Three.js scene + OrbitControls, loaded on first use) and its light: one button (a tap: Normal, Low light, Follows you (fixed to the camera); press and drag over the view: aim it; kept per device as `hm-light-mode` + `hm-light`; the ESP board's dial sends `hm-set-light` to `#light-ctl` and reads its data-az / data-el / data-label). `app.js` says when it is shown and gives it each relief (`ready()`, `show(mesh, bitMiss)`).
- `src/ps-capture.js`: the Photometric 4-Light window (live camera / phone camera / files); the depth it builds goes back through `onBuild`, the only place it touches app state.
- `src/phone-split.js`: the bar between the preview and the settings when they are stacked (phone, under 780 px): drag it to share the window, drag it down or tap it to fold the settings away (Enter / arrows from the keyboard); the share is kept per device (`hm-phone-split`). The layout itself is CSS in `index.html` (`--split`, `main.settings-min`).
- `src/new-file.js`: the New file window (opened from the Projects window): size templates in mm and in (mixed, then Custom), a swap button, a Base height slider (% of Depth Z). The app makes a flat height map of that size (`depthKind` 'drawn': heights are absolute, `processDepthGrid`'s `absolute` option, so a flat canvas stays at its base) and Tune starts neutral.
- `src/projects-window.js`: the Projects window (folders first, then project cards: open, rename, Move to a folder, To file, delete; Save under a name into the folder shown; To file / Open file: the current work as one `.hmproj` file and back, opened into the folder shown; the trail "Projects › folder" and Back go up; a folder is deleted only when empty), given the app's `restore` / `serialize` / `downloadBlob`.
- `src/esp-panel.js`: The ESP Panel touch board (esp32-lab `panel/INTEGRATING.md`): a profile (data: which settings go on which board page, when) and an adapter that reads and drives the app's own controls in `index.html` (board changes fire the same input / change / click events as the screen, so undo, autosave and redraws take the normal path). Nothing moves to the board until the user chooses, in the client's Board menu (a click on the header Board button; the first link opens it, `link.openMenu`): its `boardSettings` (`boardSettingsSpec`: one type per board page, with its PANEL_TYPES `kind`, its `panels` and the steps it shows at, `when`; modes Screen / Settings / All; an "On the board" and an "Off the app" box per page; BOOT / PWR chosen by the user, with HeightMap's actions; one layout picture of the set in use, `WINDOW_LAYOUT`). The client places the pages and hides what leaves the screen; `syncScreen` follows its offScreen list (side tabs, the whole-window preview), and hides View's screen parts (`VIEW_ON_SCREEN`) or the preview (`esp-canvas-off`) for their "Off the app". The View controls (step, 2D/3D, the 3D light) are a page when alone on the board, else a drawer on every board page (`view.asDrawer`). Page texts go to the board as they are (`text()`: one line); the board (Palette 0.37+) maps accents and signs itself. The Canvas (`3d` page) puts the preview on the board instead of the settings, following the screen's 2D / 3D switch (`board.2d`): in 2D the 2D view as a picture (`link.image`, keyed by `pictureKey`), in 3D / Split the relief (a `model` widget: the board turns it itself); its "On the board" box is the flip, and the `canvas` action (`flip3d`, PWR by default) flips it at the Heightmap step, never to an empty board; with "Off the app" the settings take the whole window. The relief goes as a height map (`link.heights`, Palette 0.91; cut-outs as a mask, 0.92): `reliefHeightMap` in heightmap.js, the STL's grid and heights, given by app.js as `reliefMap`, sent after a quiet moment, keyed by `reliefKey`.
- `src/vendor/esp-panel/`: the esp32-lab client (`espPanel.js`, `panelProfile.js`), vendored unchanged at the commit its README names; never edit it here (API gaps go to the esp32-lab session).
- `src/icons.js`: every icon the app shows, in ONE table (role -> file); `src/icons/lucide/` holds the copied Lucide SVGs (one file per icon, `@license` comment kept, ISC `LICENSE`). Lucide is the only UI icon library: copy a new icon from `https://fchabot-assets.pages.dev/lucide/icons/<name>.svg`, add it to the table, and use `<svg data-icon="role" width height>` in the page or `icon(role, size)` in code. Don't draw icons; a custom one needs Fred's approval next to the closest Lucide options (via ESP32 FW). The ESP board gets the same SVGs (`adapter.icon`).
- `src/projects.js`: IndexedDB project persistence (`saveProject`, `getProject`, `listProjects`, `listLibrary`, `renameProject`, `moveProject`, `createFolder`, `deleteProject`). Folders (Fred, 2026-12-24) are records `{ kind: 'folder', name, parent }` in the same store (the database keeps version 1); a project names its folder in `folder`; an unknown folder means the top. Pure folder helpers: `placeOf`, `folderTree`, `folderTrail`, `uniqueName`.
- `src/project-file.js`: Pure project files (`.hmproj`): `encodeProjectFile` / `decodeProjectFile` (a signature, a JSON header, then the PNGs and height maps as they are), `projectFileName`.
- `src/depth-worker.js`: Web Worker using `@huggingface/transformers@3.5.1`:
  - Depth estimation: `Depth Anything V2` Small / Base / Large (Auto: PC WebGPU Base vs Mobile WASM Small), with "High detail" tiling.
  - Background removal: `briaai/RMBG-1.4`.
  - Upscale 2x: `Xenova/swin2SR-classical-sr-x2-64`.
- `src/depth-fill.js`: Pure helper for the depth worker: fills NaN/Inf depth cells from their valid neighbours (`fillNonFinite`).
- `src/depth-tiles.js`: Pure tile layout + stitching for "High detail" AI depth (tiles fitted to a whole-image pass by least-squares scale + offset, feather-blended).
- `src/mesh-simplify.js`: Pure top-surface simplifier for the STL's "Simplify mesh" option (half-edge collapses within a vertical tolerance; border and outline vertices fixed, so the solid stays watertight).
- `src/mesh-worker.js`: Module Web Worker that builds the STL when Simplify mesh is on (the same `heightmapToMesh` + `trisToBinaryStl`), with progress; Cancel terminates it.
- `src/moving-lamp.js`: Pure "Photos with a moving lamp" (Fred, 2026-12-24; in progress, not yet in the app): any number of hand-held photos of one relief, the lamp moved between shots, to a height map. Done so far: `alignPhotos` (homographies on lighting-proof feature images, coarse to fine with robust weights, only inside the piece's box (`region`; a centred box works on Fred's photos), every pair then a widest-path chain; optional two-mark rough fit `pre` / `similarityFrom2`). Next: lamp falloff, lamp directions, slopes, heights. Prototype (Python, ESP32 FW): esp32-lab `panel/tests/local/moving-lamp/`; Fred's photos there stay out of this repo.
- `src/brush-profiles.js`: Pure brush profiles: the shape of a dab's slope (Linear, Dome, Soft 1-3 (Soft 2, the default, is the old brush), Spike, Plateau, Ring, Custom: a curve through points, `curveFromPoints`; it starts as Soft 2, `curvePointsFromProfile`). Hardness is the flat top's share for every profile (100% = flat to the edge; Fred, as in bspline's brush). `profileAt`, `brushWeightAt`, `segmentDistance`, `profilePath` (one side: the centre at the left). heightmap.js paints with them (a Raise / Lower stroke reads the profile at each pixel's closest distance to the stroke's path, so a straight stroke's cross-section is the profile); the brush card picks one with a chip beside Hardness that opens a grid of the shapes, and Custom's curve box (kept per device, `hm-brush-curve`). Meant for the layered canvas too.
- `src/layers.js`: Pure layer maths for the layered canvas (JOB 2, not in the app yet): layers bottom first, `{ visible, opacity, blend, heights, dx, dy, effects }`, a 0 height see-through (as in bspline); blends Normal / Add / Subtract / Highest / Lowest (`blendPixel`), `composite` (hidden layers out, `solo` for "Show only this", a moved layer, effects cached per layer), effects Blur / Grow / Shrink (`blurHeights`, `morphHeights`: a disc), `photoToHeights` (the photo is an ordinary layer: its grey), undo per stroke (`takePatch` / `swapPatch`).
- `src/bit-reach.js`: Pure bit preview: the lowest a flat / ball / V bit can cut (opening of the air above the surface by the bit's shape); display only.
- `src/heightmap.js`: Pure-JS core (`processDepthGrid`, `gridSideForWidth`, `rotateHeightField`, `heightmapToMesh`, `trisToBinaryStl`, `heightmapToStep`, `photometricStereoDepth`, `textureShadingDepth`, `photoDetailLayer`, `reliefHeightMap`, `applyBrushDab`, `applyPhotoBrushDab`, `applyMagicErase`). Keep this file free of DOM/browser globals so Node tests run directly.
- `tests/`: Node ESM unit tests, one per pure module (`heightmap`, `depth-fill`, `depth-tiles`, `mesh-simplify`, `bit-reach`, `brush-profiles`, `moving-lamp`, `projects`: project files + folder helpers, `layers`), plus `app.browser.test.js` (headless browser run of the whole app). `npm test` runs them all.

## Verification
Run syntax checks and unit tests before every commit:
```powershell
node --check src/app.js
node --check src/heightmap.js
node --check src/depth-worker.js
node --check src/depth-fill.js
node --check src/depth-tiles.js
node --check src/mesh-simplify.js
node --check src/bit-reach.js
node --check src/brush-profiles.js
node --check src/project-file.js
node --check src/layers.js
node --check src/moving-lamp.js
node --check src/mesh-worker.js
node --check src/projects.js
node --check src/esp-panel.js
node --check src/view3d.js
node --check src/ps-capture.js
node --check src/projects-window.js
node --check src/new-file.js
node --check src/phone-split.js
node --check src/icons.js
node tests/heightmap.test.js
node tests/depth-fill.test.js
node tests/depth-tiles.test.js   # High detail tiling + stitching with a fake depth model
node tests/mesh-simplify.test.js # Simplify mesh: deviation <= tolerance by sampling (watertightness: heightmap.test.js matrix)
node tests/brush-profiles.test.js # Brush profiles: Soft = the old brush, each shape, a straight stroke's cross-section = the profile (Raise), Smooth / Photo brush take it
node tests/projects.test.js       # Project files: a record round-trips bit for bit (PNGs, height maps, settings), other files refused; folder tree / trail / free names
node tests/layers.test.js         # Layers: each blend + opacity, 0 see-through, hide / solo / move, blur keeps volume, grow / shrink by a disc, undo patch, 5 x 800 px timing
node tests/moving-lamp.test.js   # Moving lamp: synthetic hand-held photos lit from elsewhere align to < 0.5 px; the two-mark fit
node tests/bit-reach.test.js     # Bit preview: what a flat / ball / V bit can't reach (slot, pocket, valley) + timings
node tests/esp-panel.test.js     # ESP board profile: vendored client hashes, every named control exists in index.html, text() keeps the page's words; every icon role has its Lucide file + licence
node tests/app.browser.test.js   # headless Edge/Chrome + python http.server; no AI model is downloaded; a fake ESP board (never the real one); ONLY="^ESP" runs matching cases
```

### Shared CPU lock (heavy runs)
This PC is shared with other projects. Heavy runs (the full test list above, the browser suite, browser sweeps,
timing probes, long builds) go through the shared CPU lock, in one bash script started in the background (the wait
can be long). A single quick test or page check needs no lock.
```bash
source ~/.shared-cpu/cpu_lock.sh
trap 'cpu_lock_release heightmap' EXIT
cpu_lock_take heightmap "<what>" "<honest eta> min"
<the heavy run>
```
An eta of 5 min or less runs in the side lane beside the main holder, so don't understate it. Never remove another
project's lock. `bash ~/.shared-cpu/cpu_lock.sh status` shows who holds it.

## Deployment (Cloudflare Pages)
- Project name: `heightmap-studio` (`https://heightmap-studio.pages.dev`)
- Deploy with the script: it stages ONLY `index.html` and `src/` in `.deploy/` (git-ignored) and deploys that, so tests,
  notes and `.evidence/` are never public. Never `pages deploy .` from the repo root. `--dry` lists the staged files.
```powershell
node tools/deploy.mjs
```
- After deploying, check that `https://heightmap-studio.pages.dev/AGENTS.md` does not serve this file.

## Conventions
- Keep changes minimal, pure-JS, and dependency-free outside CDN ESM imports.
- Pre-analysis brushes edit `photoRgba` before `Analyze Depth`; post-analysis `Heightmap Brush` edits `raw`/`mask` without mutating the source photo.
- Always commit and push changes to `origin main`.
