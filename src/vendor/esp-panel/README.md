# Vendored: the ESP Panel JS client

`espPanel.js` and `panelProfile.js` are copied **unchanged** from the esp32-lab repo (`D:\APPS\ESP32-S3-Touch-LCD-2.8`,
folder `panel/clients/js/`) at commit **25a76b6900ced62b045920cd873b98ac7298b05c** (25a76b6, 2026-12-22: "a Stop during the USB probe or open ends
the connect"; before it c56d6eb, "Palette 0.87: PWR is key 2"). Since
d5663a0 the client gained: one Connect (USB, then Wi-Fi / the cloud hub, then Bluetooth) and a USB button; the cloud link
(paired once with the code on the board) and a side link beside Bluetooth for meshes and pictures; installFirmware over
Bluetooth or USB; "board updating N %"; a side field in onStatus; the model widget; layoutPicture; and (901c2de, Palette
0.86) a hello it did not ask for is ignored, so two tabs on one Bluetooth link (HeightMap + Sketch Studio on Fred's
phone) no longer cut each other off. No API change for apps. Before it: d5663a0 (no echo of board drags, value cache
merged per field), e96a30a, 6e07abf (Bluetooth from Android: the hello was lost), 24c3f4a (colour picker, drawer reserve),
814aa5e (drawers, hold menus, widget size),
6ed6400 (Lucide and Noto), 9bb1add (hideWhenAway fix).

The protocol is that repo's `panel/SPEC.md`; the integration guide is its `panel/INTEGRATING.md`. **Never edit these two
files here.** The ESP Panel is a fixed API: a change is made in esp32-lab first (SPEC, firmware, clients, test), then the
files are copied again and this README names the new commit and hashes. HeightMap Studio's own side is `src/esp-panel.js`.

| file | sha256 (LF line endings) |
|---|---|
| espPanel.js | d584c2a16399690c808dfbf473b29714d2892294502dfd9f37b7c8754a230dd7 |
| panelProfile.js | 82e0d3c8fde9b95f3f92c0dbf21063888b115b34e3414e1ceaf73af6033a8e9e |

`tests/esp-panel.test.js` checks these hashes.

HeightMap passes its own copied Lucide SVGs to the board (`adapter.icon`, from `src/icons.js`), so the client's by-name
Lucide fetch and the Material icon font (`ms:` names) are not used; no `material-symbols-outlined.woff2` is vendored.
