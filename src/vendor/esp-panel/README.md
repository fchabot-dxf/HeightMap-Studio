# Vendored: the ESP Panel JS client

`espPanel.js` and `panelProfile.js` are copied **unchanged** from the esp32-lab repo (`D:\APPS\ESP32-S3-Touch-LCD-2.8`,
folder `panel/clients/js/`) at commit **9bb1addd44671f1773a83a10e33118cb5034247c** (9bb1add, 2026-12-20: "Client:
hideWhenAway shows the button while a retrying link hears the board").

The protocol is that repo's `panel/SPEC.md`; the integration guide is its `panel/INTEGRATING.md`. **Never edit these two
files here.** The ESP Panel is a fixed API: a change is made in esp32-lab first (SPEC, firmware, clients, test), then the
files are copied again and this README names the new commit and hashes. HeightMap Studio's own side is `src/esp-panel.js`.

| file | sha256 (LF line endings) |
|---|---|
| espPanel.js | d7de5e13b8673dcb0f7c265d0caa733111955a86cac6e31597b8271e564ec1b2 |
| panelProfile.js | 0ca8c0074582dfa86750f80c61fda7a5003889bac854b5cf48924136062922db |

`tests/esp-panel.test.js` checks these hashes.
