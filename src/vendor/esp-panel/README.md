# Vendored: the ESP Panel JS client

`espPanel.js` and `panelProfile.js` are copied **unchanged** from the esp32-lab repo (`D:\APPS\ESP32-S3-Touch-LCD-2.8`,
folder `panel/clients/js/`) at commit **d5663a08dc6d86e6b7af90a7a7244a35ee8fe0af** (d5663a0, 2026-12-21: a value from the board is sent back only
when the app changes it, so a drag over Bluetooth no longer jumps back (e96a30a); the value cache merges field by field,
so a set with only new options keeps the value (d5663a0, from HeightMap's ESP5); no API change). Before it: 6e07abf
(Bluetooth from Android: the hello was lost), 24c3f4a (colour picker, drawer reserve),
814aa5e (drawers, hold menus, widget size),
6ed6400 (Lucide and Noto), 9bb1add (hideWhenAway fix).

The protocol is that repo's `panel/SPEC.md`; the integration guide is its `panel/INTEGRATING.md`. **Never edit these two
files here.** The ESP Panel is a fixed API: a change is made in esp32-lab first (SPEC, firmware, clients, test), then the
files are copied again and this README names the new commit and hashes. HeightMap Studio's own side is `src/esp-panel.js`.

| file | sha256 (LF line endings) |
|---|---|
| espPanel.js | 4957013aa6ba65edbeea175523baf1d05e2619759e72cedddbd07b58fe33ebcb |
| panelProfile.js | df4568648c5339fec680231b4f93ecd13b687cecee94c98557adab5d56ac4adf |

`tests/esp-panel.test.js` checks these hashes.

HeightMap passes its own copied Lucide SVGs to the board (`adapter.icon`, from `src/icons.js`), so the client's by-name
Lucide fetch and the Material icon font (`ms:` names) are not used; no `material-symbols-outlined.woff2` is vendored.
