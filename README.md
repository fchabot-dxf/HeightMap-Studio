# HeightMap Studio

Standalone browser-based Photo → Heightmap → 3D Relief STL / STEP generator powered by Depth Anything V2 (`Transformers.js` + WebGPU with automatic `q8` WASM fallback). No install, no server: everything runs in the browser.

## Features
- **Photo prep before analysis:** crop, rotate 90°, flip, brightness / contrast, Remove BG, Upscale 2x, and a Photo Brush (paint, erase, magic erase, blur, burn)
- **Four ways to get depth:** AI depth (Small / Base / Large; Auto picks Base on PC WebGPU, Small on phones), Texture Relief (stone / wood / grain), Photometric Stereo from 4 photos lit from 4 sides, or the live-camera Photometric 4-Shot
- **High detail (Off / 2x / 3x / 4x):** the AI runs on overlapping tiles and stitches them onto a whole-image pass
- **Relief tuning:** background cutoff, contrast, midtones, depth realism, smoothing with edge keep, photo detail, invert, sink into floor
- **Sculpt Depth** brushes on the finished heightmap, with undo / redo
- **Geometry:** width in mm or inches, depth Z, base thickness, solid (flat back + walls) or surface only, cut out 0 (holes), Rotate X / Y
- **Physical `px/mm` resolution control** (1.5–5.0 px/mm, grid up to 800 px)
- **Bit preview:** tints what a flat, ball or V bit can't reach, in 2D and 3D
- **2D heightmap + 3D orbit preview** with an adjustable light
- **Export:** binary STL (optional Simplify mesh, built in a worker), STEP, grayscale heightmap PNG
- **Projects:** autosave plus named saves in the browser (IndexedDB); an analysis cut off by closing the page restarts on the next visit
- **ESP Panel touch board** (optional): send any settings page (Photo, Size, Tune, Brush, Export) to the board over Bluetooth (Chrome / Edge on Android and PC) so the preview gets the whole screen; nothing moves until you choose it
- **PNG transparency masking** (`alpha < 128` stays at `0` height)

## Models and licences
The AI models are downloaded from Hugging Face the first time you use them (the app asks first and shows the size).
Some of them are for **non-commercial use only**:

| Used for | Model | Licence (from its Hugging Face model card) |
|---|---|---|
| Depth · Small | `onnx-community/depth-anything-v2-small` | `license: apache-2.0` |
| Depth · Base | `onnx-community/depth-anything-v2-base` | `license: cc-by-nc-4.0` (non-commercial) |
| Depth · Large | `onnx-community/depth-anything-v2-large` | `license: cc-by-nc-4.0` (non-commercial) |
| Remove BG | `briaai/RMBG-1.4` | `license: other`, `license_name: bria-rmbg-1.4`: "RMBG v1.4 is available as a source-available model for non-commercial use" ([licence](https://bria.ai/bria-huggingface-model-license-agreement/)) |
| Upscale 2x | `Xenova/swin2SR-classical-sr-x2-64` | `license: apache-2.0` |

Texture Relief and Photometric Stereo run in the app itself and need no model.
