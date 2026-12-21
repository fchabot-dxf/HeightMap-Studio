# Vendored: the ESP Panel JS client

`espPanel.js` and `panelProfile.js` are copied **unchanged** from the esp32-lab repo (`D:\APPS\ESP32-S3-Touch-LCD-2.8`,
folder `panel/clients/js/`) at commit **24c3f4a6032ac0616de712b86ea69243ebb6d9f9** (24c3f4a, 2026-12-20: "Palette 0.48: colour picker (box,
wheel, sliders), drawer tabs that keep their strip free"). Before it: 814aa5e (drawers, hold menus, widget size),
6ed6400 (Lucide and Noto), 9bb1add (hideWhenAway fix).

The protocol is that repo's `panel/SPEC.md`; the integration guide is its `panel/INTEGRATING.md`. **Never edit these two
files here.** The ESP Panel is a fixed API: a change is made in esp32-lab first (SPEC, firmware, clients, test), then the
files are copied again and this README names the new commit and hashes. HeightMap Studio's own side is `src/esp-panel.js`.

| file | sha256 (LF line endings) |
|---|---|
| espPanel.js | 0666df722d7a6924ffffeeb5318b04aeff183be395b4b3eb8de19ed7469f3b59 |
| panelProfile.js | 54201bbba4d0d59a5d2475004450b9d6e6565c40ac1ae3d2fa79a185cf531ab9 |

`tests/esp-panel.test.js` checks these hashes.

HeightMap passes its own copied Lucide SVGs to the board (`adapter.icon`, from `src/icons.js`), so the client's by-name
Lucide fetch and the Material icon font (`ms:` names) are not used; no `material-symbols-outlined.woff2` is vendored.
