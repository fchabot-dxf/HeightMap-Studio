// src/view3d.js — The 3D preview: a Three.js scene with OrbitControls (loaded from the CDN on first use; a failed load is
// tried again on the next redraw), and its light: one button, a tap for the next light (Normal, Low light, Follows you),
// press and drag over the view to aim it (or the ESP board's dial, as an hm-set-light event on #light-ctl). The light is
// kept per device (localStorage), not in the project; exports never see it.
// The app says when the view is on screen (isShown) and gives it each relief to show.
import { icon, iconsReady } from './icons.js';

const $ = (id) => document.getElementById(id);

/**
 * @param {object} o
 * @param {HTMLElement} o.el  the 3D view's box (the canvas goes in it)
 * @param {() => boolean} o.isShown  the 3D view is on screen now (draws only then)
 * @param {number[]} o.tint  the bit preview's colour, [r, g, b] 0..255
 * @returns {{ ready: () => Promise<void>, show: Function }}
 */
export function createView3d({ el: view3dEl, isShown, tint }) {
  let threeState = null;
  let threePromise = null;

  // 3D view light: one button (Fred, 2026-12-24: the disc "isn't very useful"). A tap goes to the next light: Normal (the
  // light as it always was), Low light (raking, shows detail), Follows you (fixed to the camera, a little to one side, so
  // turning the piece sweeps the light over it). Press the button and drag over the view to aim it: centre = overhead,
  // further out = lower; that direction is the Custom light, and the next tap goes back to Normal. Kept per device
  // (localStorage), not in the project; exports never see it. The ESP board's dial and height slider send an
  // hm-set-light event to #light-ctl and read its data-az / data-el (esp-panel.js).
  // Azimuth in degrees counter-clockwise from +X (the relief's right) seen from above, elevation above the relief.
  const LIGHT_KEY = 'hm-light', MODE_KEY = 'hm-light-mode';
  const LIGHT_POS = [80, -100, 220]; // the light as it always was: the default
  const LIGHT_DIST = Math.hypot(...LIGHT_POS);
  const LIGHT_DEFAULT = { az: Math.atan2(LIGHT_POS[1], LIGHT_POS[0]) * 180 / Math.PI, el: Math.atan2(LIGHT_POS[2], Math.hypot(LIGHT_POS[0], LIGHT_POS[1])) * 180 / Math.PI };
  const LIGHT_LOW = { az: 180, el: 12 }; // raking light from the left: shows the relief's detail
  const LIGHT_MIN_EL = 2;
  const MODES = {
    normal: { label: 'Normal', icon: 'light-normal' },
    low: { label: 'Low light', icon: 'light-low' },
    follow: { label: 'Follows you', icon: 'light-follow' },
    custom: { label: 'Aimed', icon: 'light-custom' },
  };
  const CYCLE = ['normal', 'low', 'follow'];
  const lightCtl = $('light-ctl'), lightBtn = $('btn-light'), lightTag = $('light-tag');
  // a direction stored by the old disc (hm-light, no mode yet) loads as the aimed light
  let custom = (() => {
    const [az, el] = String(localStorage.getItem(LIGHT_KEY) || '').split(',').map(Number);
    return Number.isFinite(az) && Number.isFinite(el) ? { az, el } : null;
  })();
  let mode = localStorage.getItem(MODE_KEY);
  if (!MODES[mode]) mode = custom ? 'custom' : 'normal';
  if (mode === 'custom' && !custom) mode = 'normal';
  const dirOf = (m) => (m === 'low' ? LIGHT_LOW : m === 'custom' ? custom : LIGHT_DEFAULT);
  const degText = ({ az, el }) => `from ${Math.round((az + 360) % 360)}°, ${Math.round(el)}° high`;

  let tagTimer = 0;
  /** Say which light is on, next to the button, for a moment (or until `stay` is undone). */
  function showTag(text, stay = false) {
    lightTag.textContent = text;
    lightTag.hidden = false;
    clearTimeout(tagTimer);
    if (!stay) tagTimer = setTimeout(() => { lightTag.hidden = true; }, 1400);
  }
  /** The button shows the light that is on; the 3D view's light follows (each frame instead, while it follows the camera). */
  function syncLight() {
    const m = MODES[mode];
    lightBtn.innerHTML = icon(m.icon, 20);
    const name = mode === 'custom' ? `Aimed, ${degText(custom)}` : m.label;
    lightBtn.setAttribute('aria-label', `3D light: ${name}. Tap for the next light; press and drag over the view to aim it.`);
    lightBtn.title = `3D light: ${name}. Tap: next light. Press and drag over the view: aim it.`;
    lightCtl.dataset.mode = mode; lightCtl.dataset.label = m.label;
    if (mode !== 'follow') { const d = dirOf(mode); lightCtl.dataset.az = d.az.toFixed(1); lightCtl.dataset.el = d.el.toFixed(1); } // read by the ESP board
    if (threeState && mode !== 'follow') {
      const d = dirOf(mode), az = (d.az * Math.PI) / 180, el = (d.el * Math.PI) / 180;
      threeState.light.position.set(LIGHT_DIST * Math.cos(el) * Math.cos(az), LIGHT_DIST * Math.cos(el) * Math.sin(az), LIGHT_DIST * Math.sin(el));
    }
  }
  function setMode(next, announce = true) {
    mode = next;
    localStorage.setItem(MODE_KEY, mode);
    syncLight();
    if (announce) showTag(MODES[mode].label);
  }
  function setCustom(next) {
    custom = { az: next.az, el: Math.max(LIGHT_MIN_EL, Math.min(90, next.el)) };
    localStorage.setItem(LIGHT_KEY, `${custom.az.toFixed(2)},${custom.el.toFixed(2)}`);
    setMode('custom', false);
  }
  /** Follows you: the light sits by the camera, a little to its right and above, aimed at the relief. */
  function followCamera() {
    const { camera, controls, light: dl } = threeState;
    const v = camera.position.clone().sub(controls.target), len = v.length();
    const right = new threeState.THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
    const up = new threeState.THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
    dl.position.copy(controls.target).add(v).addScaledVector(right, 0.5 * len).addScaledVector(up, 0.35 * len);
  }

  // A tap (a click, so Enter and Space too) goes to the next light; a press that moves aims it over the whole view, the
  // pointer captured by the button so the view doesn't turn meanwhile.
  let press = null, aimed = false;
  lightBtn.addEventListener('pointerdown', (ev) => {
    press = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, aiming: false };
    lightBtn.setPointerCapture(ev.pointerId);
  });
  lightBtn.addEventListener('pointermove', (ev) => {
    if (!press || ev.pointerId !== press.id) return;
    if (!press.aiming && Math.hypot(ev.clientX - press.x, ev.clientY - press.y) < 8) return;
    press.aiming = true;
    const b = view3dEl.getBoundingClientRect(), R = Math.max(40, Math.min(b.width, b.height) / 2);
    const dx = ev.clientX - (b.left + b.width / 2), dy = (b.top + b.height / 2) - ev.clientY;
    setCustom({ az: (Math.atan2(dy, dx) * 180) / Math.PI, el: 90 * (1 - Math.min(1, Math.hypot(dx, dy) / R)) });
    showTag(degText(custom), true);
  });
  const endPress = (ev) => {
    if (!press || ev.pointerId !== press.id) return;
    // a click may follow the release of an aim (or not, if the pointer ended elsewhere): swallow only that one
    if (press.aiming) { aimed = true; setTimeout(() => { aimed = false; }, 0); showTag(`Aimed, ${degText(custom)}`); }
    press = null;
  };
  lightBtn.addEventListener('pointerup', endPress);
  lightBtn.addEventListener('pointercancel', endPress);
  lightBtn.addEventListener('click', () => {
    if (aimed) { aimed = false; return; } // the end of an aim, not a tap
    setMode(CYCLE[CYCLE.indexOf(mode) + 1] ?? 'normal'); // from Follows you or an aimed light: back to Normal
  });
  // The ESP board's light dial and height slider (esp-panel.js): { az, el } in degrees, either one alone; an aimed light.
  lightCtl.addEventListener('hm-set-light', (ev) => {
    const d = mode === 'follow' ? LIGHT_DEFAULT : dirOf(mode);
    setCustom({ az: ev.detail.az ?? d.az, el: ev.detail.el ?? d.el });
  });
  iconsReady.then(syncLight);
  syncLight();

  const RELIEF_COLOR = 0xd8c3a5;
  async function buildThree() {
    const [THREE, { OrbitControls }] = await Promise.all([
      import('three'),
      import('three/addons/controls/OrbitControls.js'),
    ]);
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    renderer.domElement.style.display = 'block';
    view3dEl.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 5000);
    camera.up.set(0, 0, 1);
    camera.position.set(0, -140, 160);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    scene.add(new THREE.AmbientLight(0xffffff, 0.55));
    const dl = new THREE.DirectionalLight(0xffffff, 0.95);
    dl.position.set(...LIGHT_POS);
    scene.add(dl);
    const fill = new THREE.DirectionalLight(0x93c5fd, 0.25);
    fill.position.set(-100, 120, 80);
    scene.add(fill);
    const mesh = new THREE.Mesh(
      new THREE.BufferGeometry(),
      new THREE.MeshStandardMaterial({ color: RELIEF_COLOR, roughness: 0.72, metalness: 0.05, side: THREE.DoubleSide }),
    );
    scene.add(mesh);
    const tick = () => {
      if (isShown()) {
        const r = view3dEl.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          renderer.setSize(r.width, r.height, false);
          camera.aspect = r.width / r.height;
          camera.updateProjectionMatrix();
        }
        controls.update();
        if (mode === 'follow') followCamera();
        renderer.render(scene, camera);
      }
      requestAnimationFrame(tick);
    };
    tick();
    threeState = { THREE, mesh, camera, controls, light: dl };
    syncLight();
    return threeState;
  }

  /** Load Three.js and build the scene, once. */
  async function ready() {
    if (threeState) return;
    // A failed load (offline, CDN down) is not kept: the next redraw tries again.
    if (!threePromise) threePromise = buildThree().catch((err) => { threePromise = null; throw err; });
    await threePromise;
  }

  /** Show a relief (heightmapToMesh's result, in mm) and, if `last` is a bit preview of the same grid, its tint. */
  function show({ tris, widthMm: w, heightMm: h, totalDepthMm: d, W: gw, H: gh, data: gz, baseMm: gb, depthMm: gd }, last) {
    const geom = new threeState.THREE.BufferGeometry();
    // Center geometry around origin
    const centered = new Float32Array(tris.length);
    for (let i = 0; i < tris.length; i += 3) {
      centered[i] = tris[i] - w / 2;
      centered[i + 1] = tris[i + 1] - h / 2;
      centered[i + 2] = tris[i + 2] - d / 2;
    }
    geom.setAttribute('position', new threeState.THREE.BufferAttribute(centered, 3));
    geom.computeVertexNormals();
    // Bit preview: top vertices on a grid point the bit can't reach take the tint (vertex colours), the rest the relief colour.
    const bm = last && last.W === gw && last.H === gh ? last : null; // the last tint may be for another grid
    if (bm) {
      const { THREE } = threeState, base = new THREE.Color(RELIEF_COLOR), tint = new THREE.Color().setRGB(...tint.map((c) => c / 255), THREE.SRGBColorSpace);
      const col = new Float32Array(tris.length);
      for (let i = 0; i < tris.length; i += 3) {
        const gi = Math.round((tris[i] / w) * (gw - 1)), gj = Math.round(((h - tris[i + 1]) / h) * (gh - 1)), g = gj * gw + gi;
        const c = bm.miss[g] && Math.abs(tris[i + 2] - (gb + gz[g] * gd)) < 1e-3 ? tint : base;
        col[i] = c.r; col[i + 1] = c.g; col[i + 2] = c.b;
      }
      geom.setAttribute('color', new THREE.BufferAttribute(col, 3));
    }
    const mat = threeState.mesh.material;
    if (mat.vertexColors !== !!bm) {
      mat.vertexColors = !!bm;
      mat.color.set(bm ? 0xffffff : RELIEF_COLOR);
      mat.needsUpdate = true;
    }
    threeState.mesh.geometry.dispose();
    threeState.mesh.geometry = geom;
  }

  return { ready, show };
}
