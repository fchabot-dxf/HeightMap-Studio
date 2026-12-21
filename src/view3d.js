// src/view3d.js — The 3D preview: a Three.js scene with OrbitControls (loaded from the CDN on first use; a failed load is
// tried again on the next redraw), and its light, aimed on the light disc (or the ESP board's dial, as an hm-set-light
// event on the disc). The light's direction is kept per device (localStorage), not in the project; exports never see it.
// The app says when the view is on screen (isShown) and gives it each relief to show.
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

  // 3D view light: its direction is kept per device (localStorage), not in the project; exports never see it.
  // Azimuth in degrees counter-clockwise from +X (the relief's right) seen from above, elevation above the relief.
  const LIGHT_KEY = 'hm-light';
  const LIGHT_POS = [80, -100, 220]; // the light as it always was: the default
  const LIGHT_DIST = Math.hypot(...LIGHT_POS);
  const LIGHT_DEFAULT = { az: Math.atan2(LIGHT_POS[1], LIGHT_POS[0]) * 180 / Math.PI, el: Math.atan2(LIGHT_POS[2], Math.hypot(LIGHT_POS[0], LIGHT_POS[1])) * 180 / Math.PI };
  const LIGHT_LOW = { az: 180, el: 12 }; // raking light from the left: shows the relief's detail
  const LIGHT_MIN_EL = 2;
  const lightDisc = $('light-disc'), lightDot = $('light-dot');
  let light = (() => {
    const [az, el] = String(localStorage.getItem(LIGHT_KEY) || '').split(',').map(Number);
    return Number.isFinite(az) && Number.isFinite(el) ? { az, el } : { ...LIGHT_DEFAULT };
  })();
  /** Show the light on the disc (centre = overhead, edge = on the horizon) and aim the 3D view's light. */
  function syncLight() {
    const r = ((90 - light.el) / 90) * 32, a = (light.az * Math.PI) / 180;
    lightDot.style.transform = `translate(${(r * Math.cos(a)).toFixed(1)}px, ${(-r * Math.sin(a)).toFixed(1)}px)`;
    lightDisc.setAttribute('aria-valuetext', `from ${Math.round(light.az)}°, ${Math.round(light.el)}° high`);
    lightDisc.dataset.az = light.az.toFixed(1); lightDisc.dataset.el = light.el.toFixed(1); // read by the ESP board (esp-panel.js)
    if (!threeState) return;
    const az = (light.az * Math.PI) / 180, el = (light.el * Math.PI) / 180;
    threeState.light.position.set(LIGHT_DIST * Math.cos(el) * Math.cos(az), LIGHT_DIST * Math.cos(el) * Math.sin(az), LIGHT_DIST * Math.sin(el));
  }
  function setLight(next) {
    light = { az: next.az, el: Math.max(LIGHT_MIN_EL, Math.min(90, next.el)) };
    localStorage.setItem(LIGHT_KEY, `${light.az.toFixed(2)},${light.el.toFixed(2)}`);
    syncLight();
  }
  const lightFromPointer = (ev) => {
    const b = lightDisc.getBoundingClientRect();
    const dx = ev.clientX - (b.left + b.width / 2), dy = (b.top + b.height / 2) - ev.clientY;
    setLight({ az: (Math.atan2(dy, dx) * 180) / Math.PI, el: 90 * (1 - Math.min(1, Math.hypot(dx, dy) / (b.width / 2))) });
  };
  let lightDrag = false;
  lightDisc.addEventListener('pointerdown', (ev) => {
    lightDrag = true;
    lightDisc.setPointerCapture(ev.pointerId);
    lightFromPointer(ev);
  });
  lightDisc.addEventListener('pointermove', (ev) => { if (lightDrag) lightFromPointer(ev); });
  for (const t of ['pointerup', 'pointercancel']) lightDisc.addEventListener(t, () => { lightDrag = false; });
  $('btn-light-low').addEventListener('click', () => setLight(LIGHT_LOW));
  // The ESP board's light dial and height slider (esp-panel.js): { az, el } in degrees, either one alone.
  lightDisc.addEventListener('hm-set-light', (ev) => setLight({ az: ev.detail.az ?? light.az, el: ev.detail.el ?? light.el }));
  $('btn-light-reset').addEventListener('click', () => {
    localStorage.removeItem(LIGHT_KEY);
    light = { ...LIGHT_DEFAULT };
    syncLight();
  });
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
