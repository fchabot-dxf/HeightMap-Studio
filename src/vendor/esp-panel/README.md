# Vendored: the ESP Panel JS client

`espPanel.js` and `panelProfile.js` are copied **unchanged** from the esp32-lab repo (`D:\APPS\ESP32-S3-Touch-LCD-2.8`,
folder `panel/clients/js/`) at commit **b2413941672e044604e736b0d63b034affd390e6** (b241394, 2026-12-23: a new panel type, `toolbar` (Lucide rectangle-ellipsis), for Sketch Studio; HeightMap does not use it, nothing changes here; panelProfile.js unchanged; 56d5366: a type can step aside in the board picture (`aside`): HeightMap's settings and View, while the Canvas has the board, are drawn back on the screen; panelProfile.js unchanged; 32a6375: a long mode name wraps; 9e2e8a0: boardSettings places the app's panels itself (a type's `panels`), shows only this step's (`when`), keeps the choices already made (`initial`, else the old Board | Screen switches), `onScreen: false` types have no "Off the app" box, types on one `site` are one block, and onLayoutChange gets a second list (offScreen); panelProfile.js changed with it (it redraws the menu on each layout). HeightMap adopts boardSettings with this copy (Fred, 2026-12-23); a8ba583, 2026-12-23: the board in layoutPicture loses its footer; fb5199c: PANEL_TYPES, one name and one icon per kind of panel in every app (Fred), a type's `kind` in boardSettings, and the board picture shows every page (the front one big, the others as small tabs above it); HeightMap's windowPicture gets that board by this copy alone, and its Prep / Tune icons follow the kinds (image, sliders-horizontal; Fred, 2026-12-23); de19612: window regions in layoutPicture take a `glyph`; e990493: a one-tap Swap button in the Board menu, only with boardSettings' "Swap with" (HeightMap has no boardSettings yet); c4be9f7, 2026-12-22: the Board menu's popover ignores a synthetic resize; boardSettings redraw(), which HeightMap does not use; 8de390b, 2026-12-22: the Board menu takes its text colour from the page, not from the button (Sketch Studio's dim footer button had turned the menu grey); 8b0127b: each app draws its own window in the layout preview, `window: { shape, parts }` for boardSettings / layoutPicture; HeightMap uses neither, so it has no preview and nothing changes for it; aa18a15, 2026-12-22: the Board menu keeps its look over an app's button rules (menuWeight() adds a weighted copy of the menu rules under .esp-menu.esp-menu, over a button / select reset; the :where() rules stay, so HeightMap's look still wins on the header button and placementControl), and the board picture gets its chin; 2aea87d: the Board menu's look, approved by Fred: Disconnect on the status row, small
Board | Screen segments, Connect full width with "or by Bluetooth / USB", More settings as a row, the top layer;
de47270: the Board menu and placementControl list panels through allPanels, so
opening the menu no longer clears panelProfile's widgets (it had stopped every value both ways until the next layout,
found by HeightMap's ESP2); 15fe4bf: panelProfile passes every link call through (openMenu, closeMenu); c88a037: the Board menu takes the focus itself (not Disconnect), and link.openMenu() / closeMenu(); 3705a71: the Board menu: a plain click on connectButton opens one menu shared by every
app (a popover on a computer, a sheet on a phone) with the state, the connect actions, a Board | Screen switch per page
and HeightMap's window as "More settings…"; esp32-lab 4ec9221, Fred: "Yes, give them the Board menu"; a3e4b16: autoConnect and reconnect check the link again after their USB wait;
fd4b824: one link at a time: connect() and connectWebSocket() do nothing while linked,
with a warning naming the caller (an autoConnect still waiting on its USB check opened a second socket that took the
board from HeightMap's own link); panelProfile.js unchanged since 8fb94a2; 8fb94a2: `heights()`, a relief sent as a height map,
Palette 0.91, with no-material points (a mask) from 0.92; HeightMap's 3D page uses it; d22252d / c570e39 grew
`boardSettings` only; c1349ff: panelProfile passes `keys` and `boardSettings` through; 1a0f0b2 added them: `link.keys` for the board's BOOT / PWR, `boardSettings` the shared ESP tab,
which HeightMap does not use; 25a76b6: a Stop during the USB probe ends the connect; c56d6eb: PWR is key 2). Since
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
| espPanel.js | d8727bec95415d8a5f7800bee87eafad4fd696804fcc4476c433802f4099cdac |
| panelProfile.js | a792f70d38dd9074d7c350aef5f4f765bd328334da2fc7a279ef3b8878293193 |

`tests/esp-panel.test.js` checks these hashes.

HeightMap passes its own copied Lucide SVGs to the board (`adapter.icon`, from `src/icons.js`), so the client's by-name
Lucide fetch and the Material icon font (`ms:` names) are not used; no `material-symbols-outlined.woff2` is vendored.
