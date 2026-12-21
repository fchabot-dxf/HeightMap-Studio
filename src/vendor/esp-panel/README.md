# Vendored: the ESP Panel JS client

`espPanel.js` and `panelProfile.js` are copied **unchanged** from the esp32-lab repo (`D:\APPS\ESP32-S3-Touch-LCD-2.8`,
folder `panel/clients/js/`) at commit **814aa5e8ed517297459f28d11f7f00dd14876fad** (814aa5e, 2026-12-20: "Palette 0.45-0.47: widget size
(small / normal / large), with Fred's override per app on the board"); it brings drawers (0.41) and hold menus (0.42).
Before it: 6ed6400 (Lucide and Noto), 9bb1add (hideWhenAway fix).

The protocol is that repo's `panel/SPEC.md`; the integration guide is its `panel/INTEGRATING.md`. **Never edit these two
files here.** The ESP Panel is a fixed API: a change is made in esp32-lab first (SPEC, firmware, clients, test), then the
files are copied again and this README names the new commit and hashes. HeightMap Studio's own side is `src/esp-panel.js`.

| file | sha256 (LF line endings) |
|---|---|
| espPanel.js | 0666df722d7a6924ffffeeb5318b04aeff183be395b4b3eb8de19ed7469f3b59 |
| panelProfile.js | 64a74baa0cf97ae39179a53351d0a7d34c33b0b6a885fc02b7df9afecb556deb |

`tests/esp-panel.test.js` checks these hashes.

HeightMap passes its own copied Lucide SVGs to the board (`adapter.icon`, from `src/icons.js`), so the client's by-name
Lucide fetch and the Material icon font (`ms:` names) are not used; no `material-symbols-outlined.woff2` is vendored.
