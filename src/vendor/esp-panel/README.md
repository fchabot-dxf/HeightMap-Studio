# Vendored: the ESP Panel JS client

`espPanel.js` and `panelProfile.js` are copied **unchanged** from the esp32-lab repo (`D:\APPS\ESP32-S3-Touch-LCD-2.8`,
folder `panel/clients/js/`) at commit **6ed64001ebaa9695c542044ddee24112867a6fa0** (6ed6400, 2026-12-20: "Palette 0.37-0.40 and the client:
radio, columns, vertical slider, compact header, tilt; Lucide and Noto"). Before it: 9bb1add (hideWhenAway fix).

The protocol is that repo's `panel/SPEC.md`; the integration guide is its `panel/INTEGRATING.md`. **Never edit these two
files here.** The ESP Panel is a fixed API: a change is made in esp32-lab first (SPEC, firmware, clients, test), then the
files are copied again and this README names the new commit and hashes. HeightMap Studio's own side is `src/esp-panel.js`.

| file | sha256 (LF line endings) |
|---|---|
| espPanel.js | bd8dbc61b7b725ab599b4b78a9023e846f32a8bf1182545704566b44f02bf1bc |
| panelProfile.js | 2524e5dc2cd8e9892c4f8d9db5945c1fb4c5791788b1a2ccafa4377ce5961830 |

`tests/esp-panel.test.js` checks these hashes.

HeightMap passes its own copied Lucide SVGs to the board (`adapter.icon`, from `src/icons.js`), so the client's by-name
Lucide fetch and the Material icon font (`ms:` names) are not used; no `material-symbols-outlined.woff2` is vendored.
