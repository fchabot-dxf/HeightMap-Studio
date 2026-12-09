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
