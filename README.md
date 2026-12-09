# HeightMap Studio

Standalone browser-based Photo → Heightmap → 3D Relief STL generator powered by Depth Anything V2 (`Transformers.js` + WebGPU with automatic `q8` WASM fallback).

## Features
- **Crop before AI analysis** so full model resolution focuses on your subject
- **PNG transparency masking** (`alpha < 128` stays at `0` height)
- **Eraser brush** to clean up stray background areas
- **Device-aware model:** `depth-anything-v2-base` on PC WebGPU, `depth-anything-v2-small` on Mobile / WASM
- **Physical `px/mm` resolution control** (`1.5–4.5 px/mm` mobile, up to `5.0 px/mm` PC)
- **2D Heightmap + 3D Orbit Preview**
- **Binary STL & Grayscale Heightmap PNG export**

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
