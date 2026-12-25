// tests/app.browser.test.js — Headless-browser tests for the app UI (src/app.js + index.html).
// Serves a folder with `python -m http.server` on a free port, drives headless Edge/Chrome over CDP.
// No AI model is downloaded: `window.Worker` is replaced by a scripted fake before the page loads,
// and depth for the stale-map case comes from the app's own instant Texture Relief path.
// Usage: node tests/app.browser.test.js [rootDir]   (rootDir defaults to this repo)
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const BROWSERS = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch (err) {
      // taskkill exits non-zero when the process tree already ended: report it, nothing left to kill.
      console.log(`  (taskkill ${pid}: ${err.status === 128 ? 'already exited' : err.message})`);
    }
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch (err) { console.log(`  (kill ${pid}: ${err.code})`); }
  }
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.seq = 0; this.pending = new Map(); this.listeners = [];
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id); this.pending.delete(m.id);
        if (m.error) reject(new Error(`${m.error.message}`)); else resolve(m.result);
      } else if (m.method) {
        for (const l of this.listeners) l(m);
      }
    });
    this.open = new Promise((res, rej) => { this.ws.addEventListener('open', res); this.ws.addEventListener('error', rej); });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.seq;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
}

let server = null, browser = null, browserExited = null, cdp = null, profile = null;

// Windows: PIDs of processes still using the test profile (Edge helpers can outlive the main process).
function profileUsers(dir) {
  if (process.platform !== 'win32') return [];
  const needle = dir.replace(/'/g, "''");
  const out = execFileSync('powershell', ['-NoProfile', '-Command',
    `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains('${needle}') } | ForEach-Object { $_.ProcessId }`],
  { encoding: 'utf8' });
  return out.split(/\s+/).filter(Boolean).map(Number).filter((pid) => pid !== process.pid);
}

async function teardown() {
  if (cdp) {
    await Promise.race([cdp.send('Browser.close').catch((e) => console.log(`  (Browser.close: ${e.message})`)), sleep(2000)]);
    cdp.ws.close();
  }
  if (browser) {
    // Wait for the browser to really exit before its profile folder is removed; kill it if it does not.
    const exited = await Promise.race([browserExited.then(() => true), sleep(5000).then(() => false)]);
    if (!exited) killTree(browser.pid);
    for (let i = 0; profile && i < 25; i++) {
      const left = profileUsers(profile);
      if (!left.length) break;
      if (i === 10) for (const pid of left) killTree(pid);
      await sleep(200);
    }
  }
  if (server) killTree(server.pid);
  if (profile) {
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (err) {
      // A busy temp folder must not turn a green run red: say which folder was left and keep the exit code.
      console.log(`  note: could not remove the test profile ${profile} (${err.code || err.message}); it was left in place`);
    }
  }
}

async function main() {
  const port = await freePort();
  server = spawn('python', ['-m', 'http.server', String(port), '--bind', '127.0.0.1', '--directory', ROOT], { stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  const listening = () => new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1');
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => resolve(false));
  });
  for (let i = 0; ; i++) {
    if (await listening()) break;
    if (i > 100) throw new Error('static server did not start');
    await sleep(100);
  }

  const exe = BROWSERS.find((p) => existsSync(p));
  if (!exe) throw new Error('no Edge/Chrome found');
  profile = mkdtempSync(path.join(tmpdir(), 'hm-test-'));
  browser = spawn(exe, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--disable-extensions', '--window-size=760,900',
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', 'about:blank'], { stdio: 'ignore' });
  browserExited = new Promise((resolve) => browser.once('exit', resolve));
  const portFile = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; !existsSync(portFile) || readFileSync(portFile, 'utf8').split('\n').length < 2; i++) {
    if (i > 150) throw new Error('browser did not open a debugging port');
    await sleep(100);
  }
  const [dbgPort, wsPath] = readFileSync(portFile, 'utf8').split('\n');
  cdp = new Cdp(`ws://127.0.0.1:${dbgPort.trim()}${wsPath.trim()}`);
  await cdp.open;
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const S = (m, p) => cdp.send(m, p, sessionId);
  const consoleErrors = [];
  cdp.listeners.push((m) => {
    if (m.sessionId !== sessionId) return;
    if (m.method === 'Runtime.exceptionThrown') consoleErrors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
  });
  await S('Runtime.enable');
  await S('Page.enable');
  // keep the tab visible: headless Edge marks a created tab hidden after ~15 s idle, and a hidden tab gets no animation
  // frames (requestRender would never draw; seen on the real-board runs, 2026-12-22)
  await S('Emulation.setFocusEmulationEnabled', { enabled: true });
  await S('Page.bringToFront');
  await S('Emulation.setDeviceMetricsOverride', { width: 760, height: 900, deviceScaleFactor: 1, mobile: false });
  // Scripted stand-in for the AI worker: records what the app posts, lets the test send replies.
  await S('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__fake = { workers: [], posted: [] };
    // The STL mesh worker (Simplify mesh) and the ESP client's mesh cutter (a blob: worker that cuts the board's 3D
    // levels) are the real ones: they run no model.
    const RealWorker = window.Worker;
    window.__meshWorkers = [];
    window.Worker = class FakeWorker extends EventTarget {
      constructor(url, opts) {
        if (/mesh-worker[.]js/.test(String(url)) || String(url).startsWith('blob:')) { const w = new RealWorker(url, opts); window.__meshWorkers.push(w); return w; }
        super(); this.url = String(url); this.terminated = false; window.__fake.workers.push(this);
      }
      postMessage(m) {
        const c = { ...m }; delete c.bitmap; c.worker = window.__fake.workers.indexOf(this);
        if (m.bitmap) { // size + top-left pixel of the photo the job was sent
          const oc = new OffscreenCanvas(1, 1).getContext('2d');
          oc.drawImage(m.bitmap, 0, 0, 1, 1, 0, 0, 1, 1);
          c.bitmapSize = [m.bitmap.width, m.bitmap.height]; c.bitmapPx = Array.from(oc.getImageData(0, 0, 1, 1).data.slice(0, 3));
        }
        window.__fake.posted.push(c);
      }
      terminate() { this.terminated = true; }
      emit(data) { this.dispatchEvent(new MessageEvent('message', { data })); }
      fail(message) { this.dispatchEvent(new ErrorEvent('error', { message, cancelable: true })); }
    };
    // A clock the test can move: Date.now() runs \`offset\` ms ahead; advance(ms) moves it and fires the timers that fall due
    // (as a long wait would); skip(ms) moves it without firing them (as a phone that froze the page's timers).
    window.__clock = (() => {
      const realNow = Date.now.bind(Date), realSet = window.setTimeout.bind(window), realClear = window.clearTimeout.bind(window);
      const timers = new Map();
      let offset = 0;
      Date.now = () => realNow() + offset;
      window.setTimeout = (fn, ms, ...args) => {
        const id = realSet(() => { timers.delete(id); fn(...args); }, ms);
        timers.set(id, { fn, args, due: Date.now() + (Number(ms) || 0) });
        return id;
      };
      window.clearTimeout = (id) => { timers.delete(id); realClear(id); };
      return {
        skip(ms) { offset += ms; },
        advance(ms) {
          offset += ms;
          for (const [id, t] of [...timers].sort((a, b) => a[1].due - b[1].due)) {
            if (t.due > Date.now() || !timers.has(id)) continue;
            timers.delete(id); realClear(id); t.fn(...t.args);
          }
        },
      };
    })();
    // Slow storage: when __slowOpen is set, the next indexedDB.open hands its database over that many ms late (a busy
    // phone), so a save started first can finish after one started later.
    window.__slowOpen = 0;
    const realOpen = indexedDB.open.bind(indexedDB);
    indexedDB.open = (...a) => {
      const req = realOpen(...a), ms = window.__slowOpen;
      if (!ms) return req;
      window.__slowOpen = 0;
      let handler = null;
      Object.defineProperty(req, 'onsuccess', { configurable: true, get: () => handler, set: (fn) => { handler = fn; } });
      req.addEventListener('success', (e) => window.setTimeout(() => handler && handler.call(req, e), ms));
      return req;
    };
    // Counters: redraws of the 2D view, PNG/JPEG encodes, camera requests (the fake camera comes from browser flags).
    window.__count = { draw2d: 0, toBlob: 0 };
    const drawImage = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (...a) { if (this.canvas.id === 'view-2d') window.__count.draw2d++; return drawImage.apply(this, a); };
    const toBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (...a) { window.__count.toBlob++; return toBlob.apply(this, a); };
    window.__media = { calls: 0, streams: [], delay: 0 };
    if (navigator.mediaDevices) {
      const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (c) => {
        window.__media.calls++;
        const st = await gum(c);
        window.__media.streams.push(st);
        if (window.__media.delay) await new Promise((r) => setTimeout(r, window.__media.delay));
        return st;
      };
    }` });

  const ev = async (expression) => {
    const r = await S('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`page: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result.value;
  };
  const waitFor = async (expression, what, ms = 5000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await ev(expression)) return;
      await sleep(50);
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  const frame = () => ev('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');

  const reload = async () => {
    // Each case starts clean: no autosaved project to restore, no remembered download answers.
    await S('Storage.clearDataForOrigin', { origin: base, storageTypes: 'indexeddb,local_storage' });
    await S('Page.navigate', { url: `${base}/index.html` });
    await waitFor(`document.readyState === 'complete' && !!document.getElementById('btn-rotate')`, 'page load');
    await sleep(300);
  };

  // Page helpers (evaluated inside the page).
  await S('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__t = {
      // Loads a generated PNG through the app's own file input. fill(x, y) -> [r, g, b].
      async loadPhoto(w, h, kind, name = 'test.png') {
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const ctx = c.getContext('2d');
        if (kind === 'quad') {
          const q = [['#ff0000', '#00ff00'], ['#0000ff', '#ffffff']];
          for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) { ctx.fillStyle = q[j][i]; ctx.fillRect(i * w / 2, j * h / 2, w / 2, h / 2); }
        } else { ctx.fillStyle = kind; ctx.fillRect(0, 0, w, h); }
        const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
        const dt = new DataTransfer(); dt.items.add(new File([blob], name, { type: 'image/png' }));
        const input = document.getElementById('file-input');
        for (const r of document.querySelectorAll('#layer-list .layer-row')) r.__old = true; // the new photo draws new rows
        input.files = dt.files; input.dispatchEvent(new Event('change'));
      },
      px(x, y) { const c = document.getElementById('view-2d'); return Array.from(c.getContext('2d').getImageData(x, y, 1, 1).data.slice(0, 3)); },
      size() { const c = document.getElementById('view-2d'); return [c.width, c.height]; },
      // Crop box as drawn on the crop canvas: inside pixels keep the photo grey (128), outside is dimmed.
      cropBox() {
        const c = document.getElementById('view-2d'), W = c.width, H = c.height;
        const d = c.getContext('2d').getImageData(0, 0, W, H).data;
        const inside = (x, y) => { const p = (y * W + x) * 4; return Math.abs(d[p] - 128) < 6 && Math.abs(d[p + 1] - 128) < 6 && Math.abs(d[p + 2] - 128) < 6; };
        let x0 = W, x1 = -1, y0 = H, y1 = -1;
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (inside(x, y)) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        return { x0: x0 / W, x1: (x1 + 1) / W, y0: y0 / H, y1: (y1 + 1) / H };
      },
      setSlider(id, v, phase) {
        const el = document.getElementById(id);
        if (phase !== 'move') el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        el.value = String(v); el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      },
      // Tune's Curves, as a finished drag would set them (the app listens for hm-set-curve on the box); curve() reads them back
      setCurve(points, final = true) { document.getElementById('curve-box').dispatchEvent(new CustomEvent('hm-set-curve', { detail: { points, final } })); },
      curve() { return JSON.parse(document.getElementById('curve-box').dataset.curve || 'null'); },
      shown(id) { const el = document.getElementById(id); return !!el && !el.hidden && el.getClientRects().length > 0; },
      click(id) { document.getElementById(id).click(); },
      // the layered canvas (no steps): a height map's row, the photo chosen, choose a layer, pick a tool
      hasMap() { return !!document.querySelector('#layer-list [data-id="analysis"]'); },
      onPhoto() { return this.shown('photo-opts'); },
      choose(id) { document.querySelector('#layer-list [data-id="' + id + '"]').click(); },
      tool(t) { document.querySelector('#tool-bar [data-tool="' + t + '"]').click(); },
      layerNames() { return [...document.querySelectorAll('#layer-list .layer-row')].map((r) => r.querySelector('.layer-name, .layer-rename').textContent ?? ''); },
    };` });

  // ESP board: the tests never reach the real one. Its address and the cloud hub the client can link through (pairing
  // and status on projects-dansemur) are blocked, and every WebSocket is a fake board (SPEC 4) that
  // answers hello, records what the app sends, and sends board events: __board.event(id, kind, extra).
  await S('Network.enable');
  await S('Network.setBlockedURLs', { urls: ['*esp32-lab.local*', '*projects-dansemur*'] });
  await S('Page.addScriptToEvaluateOnNewDocument', { source: `
    const realFetch = window.fetch.bind(window);
    window.fetch = (url, ...a) => (/esp32-lab[.]local|projects-dansemur/.test(String(url?.url ?? url)) ? Promise.reject(new TypeError('blocked in tests')) : realFetch(url, ...a));
    window.__board = {
      sockets: [], rx: [], meshHead: {},
      // a 3D piece's levels (SPEC 4.9): the first part of each, with its head (nv, nt, key); the bytes are not kept
      meshes() { return this.rx.filter((m) => m.t === 'mesh' && m.nv !== undefined); },
      // a relief as a height map (SPEC 4.10, 0.91): the first part of each map, with its head (w, h, bits, size, mask, key)
      maps() { return this.rx.filter((m) => m.t === 'heights' && m.w !== undefined); },
      pictures() { return this.rx.filter((m) => m.t === 'picture' && !m.more); },
      get socket() { return this.sockets.at(-1); },
      layouts() { return this.rx.filter((m) => m.t === 'layout'); },
      layout() { return this.layouts().at(-1); },
      // the values the board holds now, as the real board keeps them (SPEC 4.4): a layout starts afresh, each set merges
      // field by field (a bare value is its {value}), and a value the user picks on the board shows there at once
      // (its own event, kept in rx as a 'shown' note). A set with only new options keeps the value shown.
      values() {
        const out = {}, entry = (x) => (x !== null && typeof x === 'object' && !Array.isArray(x) ? x : { value: x });
        const merge = (id, o) => { out[id] = { ...(out[id] ?? {}), ...entry(o) }; };
        for (const m of this.rx) {
          if (m.t === 'layout') for (const k of Object.keys(out)) delete out[k];
          else if (m.t === 'set') for (const [id, o] of Object.entries(m.values)) merge(id, o);
          else if (m.t === 'shown') merge(m.id, { value: m.value });
        }
        return out;
      },
      value(id) { const v = this.values()[id]; return v !== null && typeof v === 'object' && !Array.isArray(v) ? v.value : v; },
      ids(pageId) { const out = []; const walk = (items) => { for (const it of items ?? []) { if (it.id) out.push(it.id); walk(it.items); } }; walk(this.layout()?.pages.find((p) => p.id === pageId)?.items); return out; },
      event(id, kind, extra = {}) {
        if (kind === 'value' && 'value' in extra) this.rx.push({ t: 'shown', id, value: extra.value });
        this.socket.reply({ t: 'event', rev: this.layout().rev, id, kind, ...extra });
      },
    };
    window.WebSocket = class FakeBoard {
      constructor(url) { this.url = String(url); this.readyState = 0; window.__board.sockets.push(this); setTimeout(() => { this.readyState = 1; this.onopen?.({}); }, 0); }
      send(text) {
        if (typeof text !== 'string') {  // a picture's part over Wi-Fi: [id length][id][more][JPEG bytes]; the last one is shown
          const b = text instanceof ArrayBuffer ? new Uint8Array(text) : new Uint8Array(text.buffer, text.byteOffset, text.byteLength);
          const n = b[0], id = new TextDecoder().decode(b.subarray(1, 1 + n)), more = b[1 + n] === 1;
          window.__board.rx.push({ t: 'picture', id, more, size: b.length - 2 - n, jpeg: b[2 + n] === 0xff && b[3 + n] === 0xd8 });
          if (!more) this.reply({ t: 'shown', id });
          return;
        }
        for (const line of text.split('\\n')) {
          if (!line.trim()) continue;
          const m = JSON.parse(line); m.bytes = line.length; window.__board.rx.push(m);
          if (m.t === 'mesh' && m.data !== undefined) {  // a level's part: answer the last one, as the board does
            if (m.nv !== undefined) window.__board.meshHead[m.id] = m;
            m.data = m.data.length;
            const h = window.__board.meshHead[m.id];
            if (!m.more) this.reply({ t: 'meshed', id: m.id, level: m.level, nv: h.nv, nt: h.nt });
          }
          if (m.t === 'mesh' && m.use) this.reply({ t: 'meshed', id: m.id, key: m.key, have: false });  // keeps no piece: send it
          if (m.t === 'heights') {  // a map's part: the board answers the last one once it has built the levels
            if (m.w !== undefined) window.__board.meshHead[m.id] = m;
            m.data = m.data.length;
            if (!m.more) this.reply({ t: 'meshed', id: m.id, level: 'full', nv: 1, nt: 1, heights: true, key: window.__board.meshHead[m.id].key });
          }
          if (m.t === 'hello') this.reply({ t: 'hello', v: 1, role: 'device', device: { name: 'Fake board', kind: 'esp32', board: 'test', fw: '0.92' },
            screen: { w: 240, h: 320, shape: 'rect', touch: true }, inputs: ['touch'], icon: { size: 32, format: 'a4' }, max: 15360 });
        }
      }
      reply(m) { setTimeout(() => { if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(m) }); }, 0); }
      close() { if (this.readyState === 3) return; this.readyState = 3; setTimeout(() => this.onclose?.({}), 0); }
    };` });

  const results = [];
  const only = process.env.ONLY ? new RegExp(process.env.ONLY) : null; // ONLY="^(E5|15) " runs just those cases
  const test = async (name, fn) => {
    if (only && !only.test(name)) return;
    try {
      await reload();
      await fn();
      results.push([name, 'PASS']);
      console.log(`PASS ${name}`);
    } catch (err) {
      results.push([name, 'FAIL']);
      console.log(`FAIL ${name}\n     ${err.message}`);
    }
  };
  const eq = (a, b, msg) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); };
  const near = (a, b, tol, msg) => { if (!(Math.abs(a - b) <= tol)) throw new Error(`${msg}: got ${a}, want ${b} ±${tol}`); };
  const nearBox = (got, want, msg) => { for (const k of ['x0', 'x1', 'y0', 'y1']) near(+got[k].toFixed(3), want[k], 0.03, `${msg} ${k} (box ${JSON.stringify(got)})`); };
  const loadPhoto = async (w, h, kind, name) => {
    await ev(`__t.loadPhoto(${w}, ${h}, ${JSON.stringify(kind)}, ${JSON.stringify(name || 'test.png')})`);
    // the new photo alone on a new canvas: a fresh row, the 2D view at its size (fitted in 700 px, never enlarged)
    const k = Math.min(1, 700 / Math.max(w, h)), vw = w * k, vh = h * k;
    await waitFor(`__t.onPhoto() && !__t.hasMap() && (() => { const rows = document.querySelectorAll('#layer-list .layer-row'), [cw, ch] = __t.size();
      return rows.length === 1 && !rows[0].__old && Math.abs(cw - ${vw}) <= 1 && Math.abs(ch - ${vh}) <= 1; })()`, 'the photo, alone on a new canvas');
    await frame();
  };
  // a field of the autosaved record, read in the page: `(${autosavedRec})('photoW')` is a promise of it (undefined if none)
  const autosavedRec = `(k) => new Promise((res) => { const r = indexedDB.open('heightmap-studio-db'); r.onsuccess = () => { const g = r.result.transaction('projects').objectStore('projects').get('__autosave__'); g.onsuccess = () => { res(g.result?.[k]); r.result.close(); }; }; })`;
  // the Crop tool: the box's top-left corner dragged to `to`, then Apply crop (the photo's crop box shrinks with it)
  const cropFromCorner = async (to) => {
    await ev(`__t.tool('crop')`);
    await dragNorm([0.01, 0.01], to);
    await ev(`__t.click('btn-hm-crop'); __t.tool('off')`); await frame();
  };
  const dragNorm = async (from, to) => {
    const r = await ev(`(() => { const b = document.getElementById('view-2d').getBoundingClientRect(); return [b.left, b.top, b.width, b.height]; })()`);
    const at = (p) => ({ x: r[0] + p[0] * r[2], y: r[1] + p[1] * r[3] });
    const a = at(from), b = at(to);
    await S('Input.dispatchMouseEvent', { type: 'mouseMoved', x: a.x, y: a.y });
    await S('Input.dispatchMouseEvent', { type: 'mousePressed', x: a.x, y: a.y, button: 'left', buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 5; i++) {
      await S('Input.dispatchMouseEvent', { type: 'mouseMoved', x: a.x + (b.x - a.x) * i / 5, y: a.y + (b.y - a.y) * i / 5, button: 'left', buttons: 1 });
    }
    await S('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', buttons: 0, clickCount: 1 });
    await frame();
  };

  // Item 1: Undo/Redo after Rotate restores size, pixels and the original (Reset Photo Edits).
  await test('1 undo/redo after rotate restores W/H, pixels and original', async () => {
    await loadPhoto(200, 100, 'quad');
    eq(await ev('__t.size()'), [200, 100], 'loaded size');
    await ev(`__t.click('btn-rotate')`); await frame();
    eq(await ev('__t.size()'), [100, 200], 'rotated size');
    await ev(`__t.click('btn-undo')`); await frame();
    eq(await ev('__t.size()'), [200, 100], 'size after undo');
    eq(await ev('[__t.px(50,25), __t.px(150,25), __t.px(50,75), __t.px(150,75)]'),
      [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 255]], 'quadrants after undo');
    await ev(`__t.click('btn-redo')`); await frame();
    eq(await ev('__t.size()'), [100, 200], 'size after redo');
    eq(await ev('[__t.px(25,50), __t.px(75,50), __t.px(25,150), __t.px(75,150)]'),
      [[0, 0, 255], [255, 0, 0], [255, 255, 255], [0, 255, 0]], 'quadrants after redo (rotated CW)');
    await ev(`__t.click('btn-undo')`); await frame();
    await ev(`__t.click('btn-restore')`); await frame(); // Reset Photo Edits -> the un-rotated original
    eq(await ev('__t.size()'), [200, 100], 'size after reset');
    eq(await ev('[__t.px(50,25), __t.px(150,75)]'), [[255, 0, 0], [255, 255, 255]], 'pixels after reset');
  });

  // Item 2: a second drag applies relative to the slider value at drag start; Undo puts the slider back.
  await test('2 brightness does not compound; undo restores sliders', async () => {
    await loadPhoto(120, 80, '#646464'); // grey 100
    eq((await ev('__t.px(60,40)'))[0], 100, 'start grey');
    await ev(`__t.setSlider('in-pbright', 30)`); await frame();
    near((await ev('__t.px(60,40)'))[0], 177, 1, 'after +30');
    await ev(`__t.setSlider('in-pbright', 31)`); await frame();
    near((await ev('__t.px(60,40)'))[0], 179, 1, 'after second drag to +31 (not +61)');
    await ev(`__t.click('btn-undo')`); await frame();
    eq(await ev(`document.getElementById('in-pbright').value`), '30', 'slider after first undo');
    near((await ev('__t.px(60,40)'))[0], 177, 1, 'pixel after first undo');
    await ev(`__t.click('btn-undo')`); await frame();
    eq(await ev(`document.getElementById('in-pbright').value`), '0', 'slider after second undo');
    eq((await ev('__t.px(60,40)'))[0], 100, 'pixel after second undo');
    await ev(`__t.click('btn-redo')`); await frame();
    eq(await ev(`document.getElementById('in-pbright').value`), '30', 'slider after redo');
  });

  // Item 3: the Crop tool trims the canvas (the photo's crop box); Flip / Rotate carry that box with the photo, and a
  // height map made before is marked old.
  await test('3 crop, then flip/rotate carry the crop box and mark the height map stale', async () => {
    await loadPhoto(200, 100, 'quad'); // red | green over blue | white
    await ev(`__t.tool('crop')`);
    await dragNorm([0.99, 0.99], [0.5, 0.6]);
    await dragNorm([0.01, 0.01], [0.1, 0.2]);
    await ev(`__t.click('btn-hm-crop')`); await frame();
    eq(await ev('__t.size()'), [80, 40], 'the canvas is the box: 0.1-0.5 x 0.2-0.6 of the photo');
    eq(await ev('[__t.px(10, 5), __t.px(10, 35)]'), [[255, 0, 0], [0, 0, 255]], 'red over blue inside the box');
    await ev(`document.getElementById('in-model').value = 'texture'; __t.click('btn-analyze')`);
    await waitFor(`__t.hasMap()`, 'texture height map');
    // the photo alone again (eyes), so the view shows it in colour
    await ev(`document.querySelector('#layer-list [data-id="analysis"] .layer-eye').click()`);
    await ev(`document.querySelector('#layer-list [data-id="photo"] .layer-eye').click(); __t.choose('photo'); __t.tool('off')`); await frame();
    await ev(`__t.click('btn-flip')`); await frame();
    eq(await ev('[__t.size(), __t.px(10, 5), __t.px(70, 35)]'), [[80, 40], [255, 0, 0], [0, 0, 255]], 'after Flip H the box shows the same part (mirrored), not green / white');
    await ev(`__t.click('btn-rotate')`); await frame();
    eq(await ev('[__t.size(), __t.px(5, 40), __t.px(35, 40)]'), [[40, 80], [0, 0, 255], [255, 0, 0]], 'after Rotate the box turned with it');
    if (!(await ev(`__t.shown('stale-note')`))) throw new Error('height map not marked stale after rotate/flip');
  });

  // Item 4: a result for an older job is ignored; a new photo starts a new job number.
  await test('4 stale worker results are ignored', async () => {
    await loadPhoto(120, 80, '#808080', 'first.png');
    await ev(`document.getElementById('in-model').value = 'small'; __t.click('btn-analyze')`);
    await waitFor(`__fake.posted.some((m) => m.op === 'depth')`, 'job posted');
    const first = await ev(`__fake.posted.filter((m) => m.op === 'depth').at(-1)`);
    await loadPhoto(160, 80, '#808080', 'second.png');
    const depth = 'new Float32Array(Array.from({ length: 16 }, (_, i) => i / 15))';
    await ev(`__fake.workers[${first.worker}].emit({ id: ${first.id}, type: 'done', W: 4, H: 4, data: ${depth}, mask: null })`);
    await frame();
    if (await ev(`__t.hasMap()`)) throw new Error('old job result replaced the new photo (stage went to preview)');
    eq(await ev(`__t.layerNames()`), ['Photo'], 'still the photo alone');
    await ev(`__t.click('btn-analyze')`);
    await waitFor(`__fake.posted.filter((m) => m.op === 'depth').length === 2`, 'second job posted');
    const second = await ev(`__fake.posted.filter((m) => m.op === 'depth').at(-1)`);
    if (!(second.id > first.id)) throw new Error(`new job id ${second.id} not after ${first.id}`);
    await ev(`__fake.workers[${second.worker}].emit({ id: ${second.id}, type: 'done', W: 4, H: 4, data: ${depth}, mask: null })`);
    await waitFor(`__t.hasMap()`, 'current job result shown');
  });

  // Item 5: a worker crash ends "Loading…" with a visible message and returns to the photo.
  await test('5 worker crash shows a message and a way back', async () => {
    await loadPhoto(120, 80, '#808080');
    await ev(`document.getElementById('in-model').value = 'small'; __t.click('btn-analyze')`);
    await waitFor(`__fake.posted.some((m) => m.op === 'depth')`, 'job posted');
    const job = await ev(`__fake.posted.filter((m) => m.op === 'depth').at(-1)`);
    await ev(`__fake.workers[${job.worker}].fail('out of memory')`);
    await waitFor(`__t.onPhoto() && !__t.shown('progress-box')`, 'back to the photo');
    const msg = await ev(`__t.shown('status-line') ? document.getElementById('status-msg').textContent : ''`);
    if (!/out of memory/.test(msg)) throw new Error(`no visible crash message (status: ${JSON.stringify(msg)})`);
  });

  // Item 10: first download of a model asks once with its size; Yes is remembered; progress shows MB.
  await test('10 download question once per model, MB progress', async () => {
    await loadPhoto(120, 80, '#808080');
    await ev(`document.getElementById('in-model').value = 'small'; __t.click('btn-analyze')`);
    await waitFor(`__fake.posted.some((m) => m.op === 'depth')`, 'job posted');
    const job = await ev(`__fake.posted.filter((m) => m.op === 'depth').at(-1)`);
    const w = `__fake.workers[${job.worker}]`;
    await ev(`${w}.emit({ id: ${job.id}, type: 'confirm-download', file: 'small:q8', label: 'Small', mb: 27 })`);
    await waitFor(`__t.shown('dl-ask')`, 'download question');
    const q = await ev(`document.getElementById('dl-ask-msg').textContent`);
    if (!/Small.*27 MB/.test(q)) throw new Error(`question text: ${q}`);
    await ev(`__t.click('btn-dl-yes')`);
    await waitFor(`__fake.posted.some((m) => m.type === 'confirm-reply' && m.ok === true)`, 'yes reply');
    await ev(`${w}.emit({ id: ${job.id}, type: 'progress', phase: 'download', loadedMB: 13.5, totalMB: 27, progress: 50, backend: 'wasm', modelLabel: 'Small' })`);
    await frame();
    const p = await ev(`document.getElementById('progress-msg').textContent`);
    if (!p.includes('14 / 27 MB')) throw new Error(`progress text: ${p}`);
    await ev(`${w}.emit({ id: ${job.id}, type: 'confirm-download', file: 'small:q8', label: 'Small', mb: 27 })`);
    await waitFor(`__fake.posted.filter((m) => m.type === 'confirm-reply').length === 2`, 'remembered reply');
    if (await ev(`__t.shown('dl-ask')`)) throw new Error('asked twice for the same model');
  });

  // Item 6: one stream per tap, slot Camera disabled while live, every stop path ends the tracks.
  await test('6 camera: no double stream, stops on ended/pagehide/hidden/close-while-asking', async () => {
    await ev(`__t.click('btn-ps-empty')`);
    await ev(`__t.click('btn-ps-live'); __t.click('btn-ps-live')`); // double tap
    await waitFor(`__t.shown('ps-cam-wrap')`, 'live camera');
    await sleep(300);
    eq(await ev('__media.calls'), 1, 'getUserMedia calls after a double tap');
    const slotCams = `[...document.querySelectorAll('#ps-grid button')].filter((b) => b.textContent === 'Camera')`;
    eq(await ev(`${slotCams}.map((b) => b.disabled)`), [true, true, true, true], 'slot Camera buttons while live');
    const ended = (i) => ev(`__media.streams[${i}].getTracks().every((t) => t.readyState === 'ended')`);
    await ev(`__media.streams[0].getVideoTracks()[0].dispatchEvent(new Event('ended'))`);
    await waitFor(`!__t.shown('ps-cam-wrap')`, 'camera closed after track ended');
    eq(await ended(0), true, 'tracks stopped after ended');
    if (!/camera stopped/i.test(await ev(`document.getElementById('status-msg').textContent`))) throw new Error('no message after track ended');
    eq(await ev(`${slotCams}.map((b) => b.disabled)`), [false, false, false, false], 'slot Camera buttons after stop');
    await ev(`__t.click('btn-ps-live')`);
    await waitFor(`__t.shown('ps-cam-wrap')`, 'live camera 2');
    await ev(`window.dispatchEvent(new PageTransitionEvent('pagehide'))`);
    eq(await ended(1), true, 'tracks stopped on pagehide');
    await ev(`__t.click('btn-ps-live')`);
    await waitFor(`__t.shown('ps-cam-wrap')`, 'live camera 3');
    await ev(`Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); delete document.hidden;`);
    eq(await ended(2), true, 'tracks stopped when the page is hidden');
    await ev(`__media.delay = 400; __t.click('btn-ps-live'); __t.click('btn-ps-close')`); // closed while the permission is pending
    await sleep(800);
    eq(await ev('__media.streams.length'), 4, 'fourth stream arrived');
    eq(await ended(3), true, 'stream that arrived after Close is stopped');
  });

  // The 4-Light window (src/ps-capture.js) hands its depth to the app (onBuild): a height map layer of its own.
  await test('6b Photometric: four files, Build -> a height map from them', async () => {
    await ev(`__t.click('btn-ps-empty')`);
    eq(await ev(`[__t.shown('ps-modal'), document.getElementById('btn-ps-build').disabled]`), [true, true], 'window open, Build waits for 4 shots');
    // a dome lit from the left, right, top, bottom: each slot's File button picks its slot (the chooser itself needs a real tap)
    for (const [i, [lx, ly]] of [[-1, 0], [1, 0], [0, -1], [0, 1]].entries()) {
      await ev(`(async () => {
        const c = document.createElement('canvas'); c.width = 320; c.height = 240; const g = c.getContext('2d'), img = g.createImageData(320, 240);
        for (let y = 0; y < 240; y++) for (let x = 0; x < 320; x++) {
          const nx = (x - 160) / 100, ny = (y - 120) / 100, r2 = nx * nx + ny * ny, nz = r2 < 1 ? Math.sqrt(1 - r2) : 1;
          const n = r2 < 1 ? [nx, ny, nz] : [0, 0, 1], l = [${lx} * 0.7, ${ly} * 0.7, 0.71];
          const v = Math.max(0, n[0] * l[0] + n[1] * l[1] + n[2] * l[2]) * 230 + 15, p = (y * 320 + x) * 4;
          img.data[p] = img.data[p + 1] = img.data[p + 2] = v; img.data[p + 3] = 255;
        }
        g.putImageData(img, 0, 0);
        const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
        [...document.querySelectorAll('#ps-grid button')].filter((b) => b.textContent === 'File')[${i}].click();
        const dt = new DataTransfer(); dt.items.add(new File([blob], 'light${i}.png', { type: 'image/png' }));
        const f = document.getElementById('ps-file-in'); f.files = dt.files; f.dispatchEvent(new Event('change'));
      })()`);
      await waitFor(`document.querySelectorAll('#ps-grid img[src]').length === ${i + 1}`, `shot ${i + 1} in its slot`);
    }
    eq(await ev(`[document.getElementById('btn-ps-build').disabled, document.getElementById('btn-ps-build').textContent]`), [false, 'Build Heightmap'], 'Build ready');
    await ev(`__t.click('btn-ps-build')`);
    await waitFor(`!__t.shown('ps-modal') && __t.hasMap()`, 'the height map step');
    eq(await ev(`[document.getElementById('model-badge').textContent, __t.layerNames(), document.getElementById('btn-undo').disabled]`),
      ['Photometric · 4-Light', ['Photometric'], true], 'badge, its layer, no undo yet (it started the canvas)');
    await waitFor(`(${autosavedRec})('srcW').then((v) => v === 512)`, 'the shots decoded at 512 px wide (the grid, autosaved)', 8000);
  });

  // Item 7: the loaded photo is downscaled once to 2800 px (High detail 4x of the Base model's 700 px); undo memory is capped by bytes.
  await test('7 photo downscaled on load; undo capped by bytes', async () => {
    await loadPhoto(3000, 1500, '#808080', 'big.png');
    await waitFor(`(${autosavedRec})('photoW').then((v) => v === 2800)`, 'the autosave holds the photo at 2800 px', 8000);
    eq(await ev(`(${autosavedRec})('photoH')`), 1400, 'downscaled to 2800 x 1400 (from 3000 x 1500)');
    eq(await ev('__t.size()'), [700, 350], 'the photo shown at 700 px');
    await loadPhoto(2048, 2048, '#808080', 'square.png');
    for (let i = 0; i < 15; i++) await ev(`__t.click('btn-flip')`);
    let undos = 0;
    while (!(await ev(`document.getElementById('btn-undo').disabled`)) && undos < 30) { await ev(`__t.click('btn-undo')`); undos++; }
    // Each flip entry holds the photo and the flipped original: 2 x 16 MiB. 384 MiB / 32 MiB = 12 entries.
    eq(undos, 12, 'undo steps kept for 15 flips of a 2048x2048 photo (PC cap 384 MiB)');
  });

  // Item 8: slider input redraws once per frame; autosave encodes the photo only when it changed.
  await test('8 one redraw per frame; autosave re-encodes only a changed photo', async () => {
    await loadPhoto(400, 300, '#808080');
    await sleep(1500); // first autosave
    await ev(`__count.draw2d = 0; const el = document.getElementById('in-brush'); for (let i = 0; i < 20; i++) { el.value = String(3 + i); el.dispatchEvent(new Event('input')); }`);
    await frame();
    eq(await ev('__count.draw2d'), 1, 'photo redraws for 20 slider inputs in one frame');
    const c0 = await ev('__count.toBlob');
    await ev(`__t.choose('photo'); document.getElementById('in-brush').dispatchEvent(new Event('change'))`);
    await sleep(1500);
    eq((await ev('__count.toBlob')) - c0, 0, 'encodes for an autosave with an unchanged photo');
    const saved = await ev(`new Promise((res, rej) => { const r = indexedDB.open('heightmap-studio-db'); r.onerror = () => rej(r.error); r.onsuccess = () => { const g = r.result.transaction('projects').objectStore('projects').get('__autosave__'); g.onsuccess = () => { res(!!(g.result && g.result.photoBlob && g.result.photoBlob.size > 0)); r.result.close(); }; }; })`);
    eq(saved, true, 'autosave still holds the photo');
    await ev(`__t.click('btn-rotate')`);
    await sleep(1500);
    if (!((await ev('__count.toBlob')) - c0 >= 2)) throw new Error('changed photo was not re-encoded');
  });

  // HM-E item 1: High detail (tiled AI depth) is a PC option, off by default; progress names the tile; Cancel stops it.
  await test('E1 high detail: Off by default, level in the job, tile k of n, Cancel between tiles', async () => {
    await loadPhoto(120, 80, '#808080');
    eq([await ev(`__t.shown('in-hi-detail')`), await ev(`document.getElementById('in-hi-detail').value`), await ev(`document.getElementById('val-hi-detail').textContent`)], [true, '0', 'Off'], 'shown on PC, Off');
    await ev(`(() => { const m = document.getElementById('in-model'); m.value = 'texture'; m.dispatchEvent(new Event('change')); })()`);
    eq(await ev(`__t.shown('in-hi-detail')`), false, 'hidden for Texture Relief');
    await ev(`(() => { const m = document.getElementById('in-model'); m.value = 'small'; m.dispatchEvent(new Event('change')); })()`);
    await ev(`__t.click('btn-analyze')`);
    await waitFor(`__fake.posted.some((m) => m.op === 'depth')`, 'job posted');
    eq((await ev(`__fake.posted.filter((m) => m.op === 'depth').at(-1)`)).detail, 0, 'default job: High detail Off');
    await ev(`__t.click('btn-cancel-job')`);
    await waitFor(`__t.onPhoto()`, 'back to the photo');
    await ev(`__t.setSlider('in-hi-detail', 1)`);
    eq(await ev(`__t.shown('hi-detail-note')`), true, 'the note says what High detail does');
    await ev(`__t.click('btn-analyze')`);
    await waitFor(`__fake.posted.filter((m) => m.op === 'depth').length === 2`, 'tiled job posted');
    const job = await ev(`__fake.posted.filter((m) => m.op === 'depth').at(-1)`);
    eq([job.detail, job.mobile], [2, false], 'job message: 2x');
    const w = `__fake.workers[${job.worker}]`;
    await ev(`${w}.emit({ id: ${job.id}, type: 'progress', phase: 'infer', tile: 0, tiles: 6, backend: 'webgpu', modelLabel: 'Small' })`);
    eq(await ev(`document.getElementById('progress-msg').textContent`), 'Running Small (webgpu)… whole image', 'whole pass');
    await ev(`${w}.emit({ id: ${job.id}, type: 'progress', phase: 'infer', tile: 3, tiles: 6, backend: 'webgpu', modelLabel: 'Small' })`);
    eq([await ev(`document.getElementById('progress-msg').textContent`), await ev(`document.getElementById('progress-bar').style.width`)],
      ['Running Small (webgpu)… tile 3 of 6', '50%'], 'tile 3 of 6');
    await ev(`__t.click('btn-cancel-job')`);
    await waitFor(`__t.onPhoto() && !__t.shown('progress-box')`, 'Cancel goes back to the photo');
    eq(await ev(`${w}.terminated`), true, 'Cancel stops the worker between tiles');
    await ev(`${w}.emit({ id: ${job.id}, type: 'done', W: 4, H: 4, data: new Float32Array(16).fill(0.5), mask: null })`);
    await frame();
    eq(await ev(`__t.hasMap()`), false, 'a late result of the cancelled job is ignored');
  });

  // HM-E item 2, then Fred 2026-12-24: the 3D view's light is one button. A tap = the next light (Normal, Low light, Follows
  // you); press and drag over the view = aim it. Kept per device, not in the project; an old disc direction loads as aimed.
  await test('E2 3D light: one button, a tap for the next light, press and drag to aim, kept on this device', async () => {
    await loadPhoto(120, 80, 'quad');
    await ev(`document.getElementById('in-model').value = 'texture'; __t.click('btn-analyze')`);
    await waitFor(`__t.hasMap()`, 'texture height map');
    await ev(`[...document.querySelectorAll('#view-switch button')].find((b) => b.dataset.mode === '3d').click()`);
    await waitFor(`__t.shown('btn-light') && !!document.querySelector('#btn-light svg')`, 'the light button in the 3D view, its icon drawn');
    const st = () => ev(`(() => { const c = document.getElementById('light-ctl'), t = document.getElementById('light-tag');
      return { mode: c.dataset.mode, az: c.dataset.az, el: c.dataset.el, tag: t.hidden ? '' : t.textContent, stored: [localStorage.getItem('hm-light-mode'), localStorage.getItem('hm-light')] }; })()`);
    eq(await st(), { mode: 'normal', az: '-51.3', el: '59.8', tag: '', stored: [null, null] }, 'Normal: the old fixed light, from the front right; nothing stored');
    eq(await ev(`(() => { const b = document.getElementById('btn-light').getBoundingClientRect(); return [b.width >= 40, b.height >= 40, /Normal/.test(document.getElementById('btn-light').getAttribute('aria-label'))]; })()`),
      [true, true, true], 'at least 40 px to touch; its label names the light');
    await ev(`document.getElementById('btn-light').click()`);
    eq(await st(), { mode: 'low', az: '180.0', el: '12.0', tag: 'Low light', stored: ['low', null] }, 'a tap: Low light, raking from the left, its name shown');
    await ev(`document.getElementById('btn-light').click()`);
    eq([(await st()).mode, (await st()).tag], ['follow', 'Follows you'], 'next tap: the light follows the camera');
    await ev(`document.getElementById('btn-light').click()`);
    eq((await st()).mode, 'normal', 'and back to Normal');
    // aim: press the button, drag to half way up from the view's centre -> from the top (90 deg), 45 deg high
    const [bx, by] = await ev(`(() => { const r = document.getElementById('btn-light').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    const [cx, cy, R] = await ev(`(() => { const r = document.getElementById('view-3d').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2, Math.min(r.width, r.height) / 2]; })()`);
    await ev(`window.__turned = 0; document.addEventListener('pointermove', (e) => { if (!document.getElementById('btn-light').contains(e.target)) window.__turned++; }, true)`); // OrbitControls listens on the canvas
    await S('Input.dispatchMouseEvent', { type: 'mouseMoved', x: bx, y: by });
    await S('Input.dispatchMouseEvent', { type: 'mousePressed', x: bx, y: by, button: 'left', buttons: 1, clickCount: 1 });
    await S('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx + 30, y: cy + 10, button: 'left', buttons: 1 });
    await S('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy - R / 2, button: 'left', buttons: 1 });
    eq((await st()).tag, 'from 90°, 45° high', 'while aiming, the direction shows');
    await S('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy - R / 2, button: 'left', buttons: 0, clickCount: 1 });
    await frame();
    eq(await st(), { mode: 'custom', az: '90.0', el: '45.0', tag: 'Aimed, from 90°, 45° high', stored: ['custom', '90.00,45.00'] }, 'dragged over the view: an aimed light (the release is not a tap)');
    eq(await ev(`window.__turned`), 0, 'every move went to the button, none to the 3D view (it holds the pointer): the view did not turn while aiming');
    // the keyboard: Enter on the button is a tap; from an aimed light it goes back to Normal
    await ev(`document.getElementById('btn-light').focus()`);
    await S('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await S('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    eq((await st()).mode, 'normal', 'Enter on the button: the next light (Normal after an aimed one)');
    await ev(`document.getElementById('btn-light').click()`);
    await sleep(1300); // the autosave (1 s after the height map arrived)
    await S('Page.navigate', { url: `${base}/index.html` }); // same storage
    await waitFor(`document.readyState === 'complete' && document.getElementById('light-ctl')?.dataset.mode`, 'reload');
    eq((await st()).mode, 'low', 'kept after a reload');
    const rec = await ev(`new Promise((res) => { const r = indexedDB.open('heightmap-studio-db'); r.onsuccess = () => { const st = r.result.transaction('projects').objectStore('projects').get('__autosave__'); st.onsuccess = () => res(st.result ? JSON.stringify(st.result.settings) : null); }; })`);
    if (!rec || /light/i.test(rec)) throw new Error(`the autosaved project must exist and not carry the light: ${rec}`);
    // a direction stored by the old disc (no mode yet) loads as the aimed light
    await ev(`localStorage.removeItem('hm-light-mode'); localStorage.setItem('hm-light', '45.00,30.00')`);
    await S('Page.navigate', { url: `${base}/index.html` });
    await waitFor(`document.readyState === 'complete' && document.getElementById('light-ctl')?.dataset.mode`, 'reload');
    eq([(await st()).mode, (await st()).az, (await st()).el], ['custom', '45.0', '30.0'], 'an old disc direction is the aimed light');
    await ev(`localStorage.removeItem('hm-light-mode'); localStorage.removeItem('hm-light')`);
  });

  // HM-E item 3: Simplify mesh is an Export option, off by default; on, the STL is smaller (same mesh code as the tests).
  await test('S1 toolbar + brush card: Height with Raise | Lower, the photo Erase kind, the profile chip and its grid, the Custom curve, icons, fits the phone', async () => {
    await S('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }); await frame();
    const tool = (b) => ev(`__t.tool('${b}')`);
    const card = () => ev(`(() => { const vis = [...document.querySelectorAll('#tool-bar button')].filter((b) => !b.hidden);
      return { tools: vis.map((b) => b.textContent.trim()), icons: vis.map((b) => b.querySelector('svg')?.dataset.iconRole), small: vis.some((b) => b.getBoundingClientRect().width < 44 || b.getBoundingClientRect().height < 44),
        rows: new Set(vis.map((b) => Math.round(b.getBoundingClientRect().top))).size, dir: __t.shown('brush-dir'), kind: __t.shown('erase-kind'), prof: __t.shown('brush-profile-wrap') }; })()`);
    await loadPhoto(300, 220, 'quad');
    await waitFor(`!!document.querySelector('#tool-bar [data-tool="paint"] svg[data-icon-role]')`, 'the tool icons');
    await tool('paint'); await ev(`document.querySelector('#brush-dir [data-mode="lower"]').click()`);
    eq(await card(), { tools: ['Select', 'Crop', 'Height', 'Blur', 'Erase', 'Restore', 'Size', 'Tune'], icons: ['brush-off', 'brush-crop', 'brush-paint', 'brush-blur', 'brush-erase', 'brush-restore', 'tool-size', 'tool-tune'], small: false, rows: 1, dir: true, kind: false, prof: true },
      'one toolbar: 8 tools in one row on the phone, Height with its Raise | Lower switch');
    eq(await ev(`__t.shown('photo-opts')`), true, 'the photo chosen: its own settings under the layers');
    await tool('erase');
    eq([(await card()).kind, (await card()).prof], [true, true], 'Erase on the photo: Brush | Magic');
    await ev(`document.querySelector('#erase-kind [data-mode="magic"]').click()`);
    eq([(await card()).prof, await ev(`__t.shown('brush-size-row')`)], [false, false], 'Magic: one tap by colour, no size or profile');
    await ev(`document.querySelector('#erase-kind [data-mode="brush"]').click()`);
    await ev(`document.getElementById('in-model').value = 'texture'; __t.click('btn-analyze')`);
    await waitFor(`__t.hasMap()`, 'texture height map');
    await ev(`[...document.querySelectorAll('#view-switch button')].find((b) => b.dataset.mode === '2d').click()`);
    await tool('paint'); await frame();
    eq([await ev(`__t.layerNames()`), (await card()).dir, (await card()).kind], [['Texture', 'Photo'], true, false], 'the height map chosen: Height, no Erase kind');
    eq(await ev(`document.querySelector('#brush-dir [aria-pressed="true"]').dataset.mode`), 'lower', '... still Lower');
    // the profile: one chip beside Hardness, tapped open to the 9 shapes; a shape picked closes it
    const chip = () => ev(`[document.getElementById('brush-profile-chip').textContent.replace('▾', '').trim(), __t.shown('brush-profile'), __t.shown('brush-curve'), document.querySelector('#brush-profile-chip path')?.getAttribute('d')]`);
    const [name0, open0, , d0] = await chip();
    eq([name0, open0], ['Soft 2', false], 'the chip: Soft 2 (the normal brush), the grid folded');
    await ev(`__t.click('brush-profile-chip')`);
    eq(await ev(`[__t.shown('brush-profile'), [...document.querySelectorAll('#brush-profile button')].map((b) => b.textContent.trim()).join(), document.activeElement?.dataset.mode]`),
      [true, 'Linear,Dome,Soft 1,Soft 2,Soft 3,Spike,Plateau,Ring,Custom', 'soft2'], 'tapped open: the 9 shapes, the current one focused');
    await ev(`document.querySelector('#brush-profile [data-mode="dome"]').click()`);
    const [name1, open1] = await chip();
    eq([name1, open1], ['Dome', false], 'a shape picked: the chip says it, the grid folds');
    await ev(`__t.setSlider('in-hard', 20)`);
    if ((await chip())[3] === d0) throw new Error('the chip\'s shape should follow Hardness');
    // Custom: starts as the normal brush (6 points), a tap adds a point, a second tap on it removes it; kept on this device
    await ev(`__t.click('brush-profile-chip')`); await ev(`document.querySelector('#brush-profile [data-mode="custom"]').click()`); await frame();
    const dots = () => ev(`document.querySelectorAll('#brush-curve-box circle').length`);
    eq([(await chip())[2], await dots()], [true, 6], 'Custom: its curve box, 6 points on the normal shape');
    const at = await ev(`(() => { const r = document.getElementById('brush-curve-box').getBoundingClientRect(); return [r.left + r.width * 0.3, r.top + r.height * 0.15]; })()`);
    const press = async (x, y) => { await S('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 }); await S('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 }); };
    await press(at[0], at[1]); await frame();
    eq([await dots(), await ev(`JSON.parse(localStorage.getItem('hm-brush-curve')).length`)], [7, 7], 'a tap in the box adds a point there (and keeps the curve)');
    await press(at[0], at[1]); await frame();
    eq(await dots(), 6, 'a second tap on it removes it');
    await ev(`__t.click('btn-curve-reset')`); await ev(`__t.setSlider('in-hard', 70)`);
    await tool('erase');
    eq([(await card()).dir, (await card()).kind, (await card()).prof], [false, false, false], 'Erase on the height map: no switch, no profile (whole pixels)');
    // the strokes: Raise lifts the 2D view's grey under the stroke, Lower takes it down
    await tool('paint'); await ev(`__t.click('brush-profile-chip')`); await ev(`document.querySelector('#brush-profile [data-mode="soft2"]').click()`);
    await ev(`document.querySelector('#brush-dir [data-mode="raise"]').click()`);
    const grey = async () => { await frame(); await sleep(250); const [w, h] = await ev(`__t.size()`); return (await ev(`__t.px(${Math.round(w * 0.3)}, ${Math.round(h * 0.5)})`))[0]; };
    const g0 = await grey();
    await dragNorm([0.2, 0.5], [0.4, 0.5]); const g1 = await grey();
    await ev(`document.querySelector('#brush-dir [data-mode="lower"]').click()`);
    await dragNorm([0.2, 0.5], [0.4, 0.5]); await dragNorm([0.2, 0.5], [0.4, 0.5]); const g2 = await grey();
    if (!(g1 > g0 + 10 && g2 < g1 - 10)) throw new Error(`Raise / Lower: grey ${g0} -> ${g1} -> ${g2}`);
    // the photo chosen again: the same tool (Height, Lower: darkens it)
    await ev(`__t.choose('photo')`); await frame();
    eq(await ev(`[document.querySelector('#tool-bar [aria-pressed="true"]').dataset.tool, document.querySelector('#brush-dir [aria-pressed="true"]').dataset.mode]`), ['paint', 'lower'], 'the photo: Height + Lower');
    // a PC: the toolbar is a column at the left, one tool a row, none under 44 px
    await S('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }); await frame();
    eq([(await card()).rows, (await card()).small], [8, false], 'PC: a column of 8');
  });
  await test('S2 crop on the height map: a box on the 2D view, Apply crop trims the relief and the photo box, one undo step', async () => {
    await loadPhoto(400, 300, '#808080'); // grey: __t.cropBox() finds the box by it
    await ev(`document.getElementById('in-model').value = 'texture'; __t.click('btn-analyze')`);
    await waitFor(`__t.hasMap()`, 'texture height map');
    await ev(`[...document.querySelectorAll('#view-switch button')].find((b) => b.dataset.mode === '3d').click()`);
    const [w0, h0] = await ev(`__t.size()`);
    await ev(`__t.tool('crop')`); await frame();
    eq(await ev(`[__t.shown('hm-crop-row'), document.getElementById('btn-hm-crop').disabled, __t.shown('brush-profile-wrap'), __t.shown('brush-size-row'), document.querySelector('#view-switch [aria-pressed="true"]').dataset.mode]`),
      [true, true, false, false, '2d'], 'Crop: its row (nothing to crop yet), no profiles or sliders, the 2D view');
    await dragNorm([0.99, 0.5], [0.5, 0.2]); // the right side's handle to the middle: the left half stays (the side only moves)
    eq(await ev(`document.getElementById('btn-hm-crop').disabled`), false, 'a box smaller than the relief can be cropped');
    await ev(`__t.click('btn-hm-crop')`); await frame();
    const [w1, h1] = await ev(`__t.size()`);
    near(w1 / h1, (w0 / h0) / 2, 0.06, 'the relief keeps the left half');
    eq(await ev(`document.getElementById('btn-hm-crop').disabled`), true, 'the box starts over: the whole (new) relief');
    await ev(`__t.click('btn-undo')`); await frame();
    near((await ev(`__t.size()`))[0] / (await ev(`__t.size()`))[1], w0 / h0, 0.02, 'Undo: the whole relief again');
    await ev(`__t.click('btn-redo')`); await frame();
    near((await ev(`__t.size()`))[0] / (await ev(`__t.size()`))[1], (w0 / h0) / 2, 0.06, 'Redo: cropped again');
    // the photo box follows (a new Analyze reads the same place): the photo alone shows its crop, the left half (400 x 300)
    await ev(`__t.tool('off')`);
    await ev(`document.querySelector('#layer-list [data-id="analysis"] .layer-eye').click()`);
    await ev(`document.querySelector('#layer-list [data-id="photo"] .layer-eye').click(); __t.choose('photo')`); await frame();
    const [pw, ph] = await ev(`__t.size()`);
    near(pw / ph, (400 / 300) / 2, 0.06, 'the photo shows the left half');
  });
  await test('L1 every eye off: nothing shown, nothing to export (Rotate does not tilt an empty canvas)', async () => {
    await loadPhoto(200, 150, 'quad');
    await ev(`document.getElementById('in-model').value = 'texture'; __t.click('btn-analyze')`);
    await waitFor(`__t.hasMap()`, 'texture height map');
    await ev(`__t.setSlider('in-rot-x', 6)`); await frame();
    await ev(`document.querySelector('#layer-list [data-id="analysis"] .layer-eye').click()`); await frame();
    const alpha = () => ev(`(() => { const c = document.getElementById('view-2d'), x = c.getContext('2d'); return [x.getImageData(c.width >> 1, c.height >> 1, 1, 1).data[3], x.getImageData(c.width >> 2, c.height >> 2, 1, 1).data[3]]; })()`);
    eq(await alpha(), [0, 0], 'every eye off: the 2D view is see-through (no tilted floor)');
    await ev(`__t.click('btn-export')`);
    eq(await ev(`[__t.shown('export-empty-note'), document.getElementById('btn-stl').disabled, document.getElementById('btn-png').disabled, document.getElementById('btn-step').disabled]`), [true, true, true, true], 'the Export window says why and offers nothing');
    await ev(`__t.click('btn-export-close')`);
    await ev(`document.querySelector('#layer-list [data-id="analysis"] .layer-eye').click()`); await frame();
    eq((await alpha())[0], 255, 'an eye on: the relief is back');
    await ev(`__t.click('btn-export')`);
    eq(await ev(`[__t.shown('export-empty-note'), document.getElementById('btn-stl').disabled]`), [false, false], 'and can be exported');
    await ev(`__t.click('btn-export-close')`);
  });
  await test('E3 simplify mesh: off by default, smaller STL when on', async () => {
    await loadPhoto(160, 120, 'quad');
    await ev(`document.getElementById('in-model').value = 'texture'; __t.click('btn-analyze')`);
    await waitFor(`__t.hasMap()`, 'texture height map');
    await ev(`(() => { window.__stl = []; const make = URL.createObjectURL; URL.createObjectURL = (b) => { window.__stl.push(b); return make(b); };
      HTMLAnchorElement.prototype.click = function () {}; document.getElementById('btn-export').click(); })()`);
    eq([await ev(`document.getElementById('in-simplify').checked`), await ev(`__t.shown('simplify-tol-row')`)], [false, false], 'off, no tolerance shown');
    const stl = async () => {
      const n = await ev('window.__stl.length');
      await ev(`__t.click('btn-stl')`);
      await waitFor(`window.__stl.length > ${n}`, 'STL download', 20000);
      return ev(`window.__stl.at(-1).arrayBuffer().then((b) => [b.byteLength, new DataView(b).getUint32(80, true)])`);
    };
    const [fullBytes, fullTris] = await stl();
    await ev(`__t.click('in-simplify')`);
    eq([await ev(`__t.shown('simplify-tol-row')`), await ev(`document.getElementById('in-simplify-tol').value`)], [true, '0.02'], 'tolerance 0.02 mm shown');
    const [simpBytes, simpTris] = await stl();
    if (!(simpTris < fullTris / 2 && simpBytes === 84 + 50 * simpTris)) throw new Error(`simplified STL ${simpTris} tris / ${simpBytes} bytes vs full ${fullTris} / ${fullBytes}`);
    await ev(`__t.click('in-simplify')`);
    eq(await stl(), [fullBytes, fullTris], 'off again: the full STL');
  });

  // HM-E item 4: Bit preview tints what the bit can't reach in the 2D view; display only (STL and PNG unchanged).
  await test('E4 bit preview: off by default, tints the 2D view, exports unchanged, diameter follows the unit', async () => {
    await loadPhoto(160, 120, 'quad');
    await ev(`document.getElementById('in-model').value = 'texture'; __t.click('btn-analyze')`);
    await waitFor(`__t.hasMap()`, 'texture height map');
    await ev(`__t.setCurve([[0, 0], [1, 1]])`); await frame();
    await ev(`(() => { window.__blobs = []; const make = URL.createObjectURL; URL.createObjectURL = (b) => { window.__blobs.push(b); return make(b); };
      HTMLAnchorElement.prototype.click = function () {}; document.getElementById('btn-export').click(); })()`);
    const tinted = () => ev(`(() => { const c = document.getElementById('view-2d'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let p = 0; p < d.length; p += 4) if (d[p] > d[p + 1] + 60) n++; return n; })()`);
    const exportsNow = async () => {
      await ev(`__t.click('btn-stl')`); await ev(`__t.click('btn-png')`);
      await waitFor(`window.__blobs.length % 2 === 0 && window.__blobs.length > 0`, 'STL + PNG');
      return ev(`Promise.all(window.__blobs.slice(-2).map((b) => b.arrayBuffer().then((a) => Array.from(new Uint8Array(a)).reduce((h, v) => (h * 31 + v) >>> 0, 7) + ':' + a.byteLength)))`);
    };
    eq([await ev(`document.getElementById('in-bit-show').checked`), await ev(`document.getElementById('in-bit-shape').value`), await ev(`document.getElementById('in-bit-dia').value`), await tinted()], [false, 'flat', '3.175', 0], 'off by default: flat 3.175 mm, nothing tinted');
    const before = await exportsNow();
    await ev(`(() => { const s = document.getElementById('in-bit-shape'); s.value = 'v'; s.dispatchEvent(new Event('change')); })()`);
    eq(await ev(`__t.shown('bit-angle-row')`), true, 'V shows its angle');
    await ev(`__t.click('in-bit-show')`); await frame();
    const n = await tinted();
    if (!(n > 0)) throw new Error('nothing tinted for a 60 deg V on a 4-level step relief');
    eq(await exportsNow(), before, 'STL and PNG bytes with the preview on = off');
    await ev(`(() => { const u = document.getElementById('in-unit'); u.value = 'in'; u.dispatchEvent(new Event('change')); })()`);
    eq([await ev(`document.getElementById('in-bit-dia').value`), await ev(`document.getElementById('bit-unit').textContent`)], ['0.125', 'in'], 'diameter in inches');
    eq(await tinted(), n, 'same bit, same tint after the unit change');
    await ev(`__t.click('in-bit-show')`); await frame();
    eq(await tinted(), 0, 'off: no tint');
  });

  // HM-E follow-up 1: a 640 x 480 Simplify mesh runs in mesh-worker.js: progress with Cancel, the page's longest task < 100 ms.
  await test('E5 simplify in a worker: progress, Cancel, no long task on the page (640 x 480)', async () => {
    await loadPhoto(160, 120, '#808080');
    await ev(`document.getElementById('in-model').value = 'small'; __t.click('btn-analyze')`);
    await waitFor(`__fake.posted.some((m) => m.op === 'depth')`, 'job posted');
    const job = await ev(`__fake.posted.filter((m) => m.op === 'depth').at(-1)`);
    const dome = `Float32Array.from({ length: 640 * 480 }, (_, k) => { const x = k % 640, y = Math.floor(k / 640), r2 = ((x - 320) / 260) ** 2 + ((y - 240) / 200) ** 2; return r2 < 1 ? Math.sqrt(1 - r2) : 0; })`;
    await ev(`__fake.workers[${job.worker}].emit({ id: ${job.id}, type: 'done', W: 640, H: 480, data: ${dome}, mask: null })`);
    await waitFor(`__t.hasMap()`, 'height map');
    await ev(`(() => { for (const [id, v] of [['in-width', '128'], ['in-res', '5'], ['in-base', '2']]) { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event('input')); e.dispatchEvent(new Event('change')); } })()`);
    await frame();
    eq(await ev(`document.getElementById('val-res').textContent`), '5.0 px/mm · 640×480', 'export grid 640 x 480');
    await ev(`(() => { window.__stl = []; const make = URL.createObjectURL; URL.createObjectURL = (b) => { window.__stl.push(b); return make(b); };
      HTMLAnchorElement.prototype.click = function () {}; document.getElementById('btn-export').click(); __t.click('in-simplify');
      window.__lt = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lt.push([e.startTime, e.duration]); }).observe({ type: 'longtask' }); })()`);
    // The observer does see a long task on this page (a 120 ms busy loop), so an empty list below means none.
    await ev(`new Promise((res) => setTimeout(() => { const t = performance.now(); while (performance.now() - t < 120); setTimeout(res, 300); }, 0))`);
    const probe = await ev(`Math.max(0, ...window.__lt.map(([, d]) => d))`);
    if (!(probe >= 100)) throw new Error(`the long-task observer did not see a 120 ms task (${probe})`);
    // Cancel while it runs: the worker stops, nothing is downloaded.
    await ev(`__t.click('btn-stl')`);
    await waitFor(`/Simplifying… pass 1, [0-9]+%/.test(document.getElementById('progress-msg').textContent) && __t.shown('progress-box')`, 'progress', 20000);
    const shownMsg = await ev(`document.getElementById('progress-msg').textContent`);
    await ev(`__t.click('btn-cancel-job')`);
    eq([await ev(`__t.shown('progress-box')`), await ev(`__t.hasMap()`)], [false, true], 'Cancel hides the progress and keeps the height map');
    await sleep(3000);
    eq(await ev('window.__stl.length'), 0, `no STL after Cancel (progress was "${shownMsg}")`);
    // A full run: measure the page's longest task from the click to the download.
    const t0 = await ev('performance.now()');
    await ev(`__t.click('btn-stl')`);
    await waitFor(`window.__stl.length === 1`, 'simplified STL', 90000); // the worker's time is not what this checks: a busy machine is ~10x slower
    const t1 = await ev('performance.now()');
    const tasks = await ev(`window.__lt.filter(([s]) => s >= ${t0}).map(([, d]) => Math.round(d))`);
    const tris = await ev(`window.__stl[0].arrayBuffer().then((b) => new DataView(b).getUint32(80, true))`);
    const longest = Math.max(0, ...tasks);
    console.log(`     640 x 480 simplify: ${Math.round(t1 - t0)} ms in the worker, ${tris} triangles; page long tasks: [${tasks.join(', ')}] ms (longest ${longest})`);
    if (!(longest < 100)) throw new Error(`a page task took ${longest} ms during the simplify`);
    if (!(tris > 0 && tris < 100000)) throw new Error(`simplified triangle count ${tris}`);
    eq(await ev(`__t.shown('progress-box')`), false, 'progress hidden after the download');
  });

  // HM-E follow-up 2: the bit tint is skipped while a Size / Tune slider is dragged and comes back when it is let go.
  await test('E6 bit preview: no tint work while dragging a slider, back on release (12.7 mm V)', async () => {
    await loadPhoto(800, 600, 'quad'); // Texture Relief 640 x 480: the tint's grid is the full 360 x 270
    await ev(`document.getElementById('in-model').value = 'texture'; __t.click('btn-analyze')`);
    await waitFor(`__t.hasMap()`, 'texture height map');
    await ev(`(() => { document.getElementById('btn-export').click();
      const s = document.getElementById('in-bit-shape'); s.value = 'v'; s.dispatchEvent(new Event('change'));
      const d = document.getElementById('in-bit-dia'); d.value = '12.7'; d.dispatchEvent(new Event('change'));
      __t.click('in-bit-show'); document.getElementById('btn-export-close').click(); __t.tool('size'); })()`);
    await frame();
    const tinted = () => ev(`(() => { const c = document.getElementById('view-2d'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let p = 0; p < d.length; p += 4) if (d[p] > d[p + 1] + 60) n++; return n; })()`);
    const before = await tinted();
    if (!(before > 0)) throw new Error('no tint before the drag');
    // Time one redraw: a frame callback before the app's redraw and one after it, in the same frame.
    const timed = (act) => ev(`new Promise((res) => requestAnimationFrame(() => { let a = 0; requestAnimationFrame(() => { a = performance.now(); }); ${act}; requestAnimationFrame(() => res(performance.now() - a)); }))`);
    await ev(`document.getElementById('in-depth').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
    const drag = [];
    for (const v of [10, 9, 8, 7, 6, 5]) drag.push(await timed(`(() => { const e = document.getElementById('in-depth'); e.value = '${v}'; e.dispatchEvent(new Event('input', { bubbles: true })); })()`));
    const during = await tinted();
    const release = await timed(`document.getElementById('in-depth').dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))`);
    await frame();
    const after = await tinted();
    console.log(`     12.7 mm V: redraw while dragging Depth Z ${drag.map((t) => t.toFixed(1)).join(', ')} ms; on release (tint worked out) ${release.toFixed(1)} ms`);
    eq([during, after > 0], [0, true], 'no tint while dragging, tint back on release');
    if (!(Math.max(...drag) < release)) throw new Error('dragging should not pay for the tint');
  });

  // Item 11: iPadOS (Mac user agent + touch) counts as mobile: no Large, the worker is told mobile.
  await test('11 iPadOS is treated as mobile; High detail and the 800 px grid cap as on a PC', async () => {
    eq(await ev(`!!document.querySelector('#in-model option[value="large"]')`), true, 'desktop offers Large');
    const [ua, platform] = await ev('[navigator.userAgent, navigator.platform]');
    try {
      await asIpad();
      await test11();
    } finally {
      // The tests after this one run as the desktop again.
      await S('Emulation.setUserAgentOverride', { userAgent: ua, platform });
      await S('Emulation.setTouchEmulationEnabled', { enabled: false });
    }
  });
  async function asIpad() {
    await S('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15', platform: 'MacIntel' });
    await S('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  }
  async function test11() {
    await reload();
    eq(await ev(`[navigator.platform, navigator.maxTouchPoints]`), ['MacIntel', 5], 'emulated iPad');
    eq(await ev(`document.getElementById('model-badge').textContent`), 'Mobile', 'badge');
    eq(await ev(`!!document.querySelector('#in-model option[value="large"]')`), false, 'Large not offered');
    await loadPhoto(120, 80, '#808080');
    await ev(`__t.click('btn-analyze')`);
    await waitFor(`__fake.posted.some((m) => m.op === 'depth')`, 'job posted');
    const job = await ev(`__fake.posted.filter((m) => m.op === 'depth').at(-1)`);
    eq([job.model, job.mobile, job.detail], ['auto', true, 0], 'job message model/mobile/detail');
    await ev(`__t.click('btn-cancel-job')`);
    await waitFor(`__t.onPhoto()`, 'back on the photo');
    // High detail on a phone / tablet: offered (Off by default), sent, and the note says it is slow there.
    eq([await ev(`__t.shown('in-hi-detail')`), await ev(`document.getElementById('in-hi-detail').value`)], [true, '0'], 'High detail offered, Off');
    await ev(`__t.setSlider('in-hi-detail', 1); __t.click('btn-analyze')`);
    await waitFor(`__fake.posted.filter((m) => m.op === 'depth').length === 2`, 'High detail job posted');
    const hi = await ev(`__fake.posted.filter((m) => m.op === 'depth').at(-1)`);
    eq([hi.mobile, hi.detail], [true, 2], 'phone job: 2x');
    if (!/On a phone this can take several minutes[.]/.test(await ev(`document.getElementById('hi-detail-note').textContent`))) throw new Error('no phone line in the High detail note');
    // Grid limits as on a PC: 5 px/mm, cap 800 (was 4.5 and 480 on phones).
    await ev(`__fake.workers[${hi.worker}].emit({ id: ${hi.id}, type: 'done', W: 1000, H: 750, data: Float32Array.from({ length: 750000 }, (_, k) => (k % 1000) / 999), mask: null })`);
    await waitFor(`__t.hasMap()`, 'height map');
    eq(await ev(`document.getElementById('in-res').max`), '5', 'Resolution up to 5 px/mm');
    await ev(`(() => { const w = document.getElementById('in-width'); w.value = '200'; w.dispatchEvent(new Event('input', { bubbles: true })); w.dispatchEvent(new Event('change', { bubbles: true })); })(); __t.setSlider('in-res', 5)`);
    await frame();
    eq(await ev(`document.getElementById('val-res').textContent`), '5.0 px/mm · 800×600', '200 mm at 5 px/mm: the grid is capped at 800');
  }

  // HM-B2: base 0 = zero is nothing. Holes shows on and greyed with a hint, STEP says why it can't, an all-0 relief
  // gives a message instead of an empty STL; a base above 0 gives the user's own Holes choice back.
  await test('12 base 0: holes implied, STEP refused in words, no empty STL', async () => {
    await loadPhoto(120, 80, '#808080'); // flat photo -> texture relief that is 0 everywhere
    await ev(`document.getElementById('in-model').value = 'texture'; __t.click('btn-analyze')`);
    await waitFor(`__t.hasMap()`, 'texture height map');
    await ev(`(() => { window.__dl = 0; const click = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { if (this.download) { window.__dl++; return; } return click.call(this); }; })()`);
    const state = () => ev(`(() => { const h = document.getElementById('in-holes'), s = document.getElementById('btn-step'), n = document.getElementById('step-note'), t = document.getElementById('holes-hint');
      return { holes: h.checked, holesDisabled: h.disabled, hint: t.hidden ? '' : t.textContent, step: s.disabled, stepNote: n.hidden ? '' : n.textContent }; })()`);
    const setBase = async (v) => { await ev(`(() => { const b = document.getElementById('in-base'); b.value = '${v}'; b.dispatchEvent(new Event('input')); b.dispatchEvent(new Event('change')); })()`); await frame(); };
    eq(await ev(`document.getElementById('in-base').value`), '0', 'default base');
    let st = await state();
    eq([st.holes, st.holesDisabled, st.hint, st.step], [true, true, 'Base 0: nothing is left where the relief is 0', true], 'base 0: holes on + greyed, hint, STEP disabled');
    if (!/STEP needs a base above 0/.test(st.stepNote)) throw new Error(`STEP note: ${JSON.stringify(st.stepNote)}`);
    await ev(`__t.click('btn-stl')`); await frame();
    eq(await ev('window.__dl'), 0, 'downloads for an all-0 relief at base 0');
    const msg = await ev(`__t.shown('status-line') ? document.getElementById('status-msg').textContent : ''`);
    if (!/Nothing to export/.test(msg)) throw new Error(`no message for an empty STL (status: ${JSON.stringify(msg)})`);
    await setBase(2);
    st = await state();
    eq([st.holes, st.holesDisabled, st.hint, st.step, st.stepNote], [false, false, '', false, ''], 'base 2: the own Holes choice (off) is back, STEP enabled');
    await ev(`__t.click('btn-stl')`); await frame();
    eq(await ev('window.__dl'), 1, 'downloads at base 2 (a 2 mm slab)');
    await ev(`__t.click('in-holes')`); await frame(); // user turns Holes on at base 2
    await setBase(0);
    eq((await state()).holes, true, 'base 0 with Holes chosen');
    await setBase(1);
    eq([(await state()).holes, (await state()).holesDisabled], [true, false], 'base 1: the own Holes choice (on) is kept');
  });

  // HM-C: Rotate X / Rotate Y turn the relief; typed values, undo / redo per change, the overhang note, kept by the project.
  await test('13 rotate: flattens a lean, undo/redo, overhang note, kept after reload', async () => {
    await loadPhoto(120, 80, '#808080');
    await ev(`document.getElementById('in-model').value = 'small'; __t.click('btn-analyze')`);
    await waitFor(`__fake.posted.some((m) => m.op === 'depth')`, 'job posted');
    const job = await ev(`__fake.posted.filter((m) => m.op === 'depth').at(-1)`);
    // 60 x 40 depth: rows 0..19 a ramp (0 -> 0.3 left to right); rows 20..39 the same ramp plus a 0.5 block in columns 45..59 (peak 0.8).
    const depth = `Float32Array.from({ length: 2400 }, (_, k) => { const i = k % 60, j = Math.floor(k / 60); return 0.3 * i / 59 + (j >= 20 && i >= 45 ? 0.5 : 0); })`;
    await ev(`__fake.workers[${job.worker}].emit({ id: ${job.id}, type: 'done', W: 60, H: 40, data: ${depth}, mask: null })`);
    await waitFor(`__t.hasMap()`, 'height map');
    await ev(`__t.setCurve([[0, 0], [1, 1]]); __t.setSlider('in-smooth', 0)`); await frame();
    // Relief 0..1 = 0..0.8 of the depth; the ramp rises 0.3 / 0.8 of Depth Z (12 mm) over the 120 mm width.
    const lean = -(Math.atan((0.375 * 12) / 120) * 180) / Math.PI;
    const spread = () => ev(`(() => { const v = []; for (let x = 5; x < 55; x++) v.push(__t.px(x, 5)[0]); return Math.max(...v) - Math.min(...v); })()`);
    const typeRot = async (id, v) => { await ev(`(() => { const n = document.getElementById('${id}'); n.value = '${v}'; n.dispatchEvent(new Event('change', { bubbles: true })); })()`); await frame(); };
    const rotVals = () => ev(`[document.getElementById('num-rot-x').value, document.getElementById('in-rot-x').value, document.getElementById('num-rot-y').value]`);
    const leaning = await spread();
    if (!(leaning > 30)) throw new Error(`the ramp row should lean before rotating (grey spread ${leaning})`);
    await typeRot('num-rot-x', lean.toFixed(3));
    const flat = await spread();
    if (!(flat <= 1)) throw new Error(`Rotate X ${lean.toFixed(3)} deg should flatten the ramp row (grey spread ${flat})`);
    eq(await ev(`!document.getElementById('rot-note').hidden`), false, 'no overhang note for a small turn');
    await ev(`__t.click('btn-undo')`); await frame();
    eq([await spread(), (await rotVals())[0]], [leaning, '0'], 'undo: the lean and Rotate X 0 are back');
    await ev(`__t.click('btn-redo')`); await frame();
    eq([await spread(), (await rotVals())[0]], [flat, String(Number(lean.toFixed(3)))], 'redo: flat again');
    await ev(`__t.setSlider('in-rot-y', 3)`); await frame();
    eq((await rotVals())[2], '3', 'Rotate Y slider');
    await ev(`__t.click('btn-undo')`); await frame();
    eq((await rotVals()).slice(0, 3), [String(Number(lean.toFixed(3))), '-2', '0'], 'one undo step per slider drag (the slider shows the typed angle on its 0.5 step)');
    await typeRot('num-rot-x', 45); // the block's left face (71 deg) turned 45 deg hangs over itself
    eq(await ev(`!document.getElementById('rot-note').hidden`), true, 'overhang note at Rotate X 45');
    await typeRot('num-rot-x', 60);
    eq((await rotVals()).slice(0, 2), ['45', '45'], 'typed values are kept within -45..45');
    await ev(`__t.click('btn-rot-reset')`); await frame();
    eq([(await rotVals())[0], (await rotVals())[2], await spread(), await ev(`!document.getElementById('rot-note').hidden`)], ['0', '0', leaning, false], 'Reset sets both to 0');
    await ev(`__t.click('btn-undo')`); await frame();
    await ev(`__t.click('btn-undo')`); await frame(); // back past Reset and 45 to the typed lean (60, kept as 45, changed nothing)
    eq([(await rotVals())[0], await spread()], [String(Number(lean.toFixed(3))), flat], 'undo walks back to the typed lean');
    await ev(`document.getElementById('in-rot-x').dispatchEvent(new Event('change', { bubbles: true }))`);
    await sleep(1600); // autosave (1 s after the change)
    await S('Page.navigate', { url: `${base}/index.html` }); // same storage: the autosaved project comes back
    await waitFor(`document.readyState === 'complete' && __t.hasMap()`, 'restored project', 8000);
    await frame();
    eq([(await rotVals())[0], await spread()], [String(Number(lean.toFixed(3))), flat], 'the project keeps Rotate X after a reload');
  });

  // HM-D item 1: every Tune control is one undo step per drag / toggle, and redo brings it back, with the relief.
  await test('14 undo/redo for every Tune setting', async () => {
    await loadPhoto(120, 80, '#808080');
    await ev(`document.getElementById('in-model').value = 'small'; __t.click('btn-analyze')`);
    await waitFor(`__fake.posted.some((m) => m.op === 'depth')`, 'job posted');
    const job = await ev(`__fake.posted.filter((m) => m.op === 'depth').at(-1)`);
    const depth = `Float32Array.from({ length: 2400 }, (_, k) => { const i = k % 60, j = Math.floor(k / 60); return 0.5 + 0.4 * Math.sin(i / 6) * Math.cos(j / 5); })`;
    await ev(`__fake.workers[${job.worker}].emit({ id: ${job.id}, type: 'done', W: 60, H: 40, data: ${depth}, mask: null })`);
    await waitFor(`__t.hasMap()`, 'height map');
    await ev(`document.getElementById('in-base').value = '2'; document.getElementById('in-base').dispatchEvent(new Event('change'))`); await frame(); // Holes can be toggled
    const look = () => ev(`(() => { const v = []; for (let y = 2; y < 40; y += 6) for (let x = 2; x < 60; x += 6) v.push(__t.px(x, y)[0]); return v.join(','); })()`);
    const val = (id) => ev(id === 'curve' ? `JSON.stringify(__t.curve())` : `(() => { const e = document.getElementById('${id}'); return e.type === 'checkbox' ? String(e.checked) : e.value; })()`);
    const steps = [['curve', [[0.4, 0], [1, 1]]], ['in-smooth', '3'], ['curve', [[0.1, 0], [0.5, 0.8], [1, 1]]], ['in-detail', '70'], ['in-rot-x', '6'], ['in-rot-y', '-4'], ['curve', [[0, 1], [1, 0]]], ['in-holes', null]];
    const before = [], after = [], looks = [await look()]; // Curves come back three times: each value read right after its step
    for (const [id, v] of steps) {
      before.push(await val(id));
      if (id === 'curve') await ev(`__t.setCurve(${JSON.stringify(v)})`); else if (v === null) await ev(`__t.click('${id}')`); else await ev(`__t.setSlider('${id}', ${v})`);
      await frame();
      after.push(await val(id));
      looks.push(await look());
    }
    eq(after, [JSON.stringify([[0.4, 0], [1, 1]]), '3', JSON.stringify([[0.1, 0], [0.5, 0.8], [1, 1]]), '70', '6', '-4', JSON.stringify([[0, 1], [1, 0]]), 'true'], 'all set');
    for (let k = steps.length - 1; k >= 0; k--) {
      await ev(`__t.click('btn-undo')`); await frame();
      eq(await val(steps[k][0]), before[k], `undo ${steps[k][0]}`);
      eq(await look(), looks[k], `undo ${steps[k][0]}: relief as before that change`);
    }
    // one undo step per change, no more: the step left is the analysis itself (Undo would take the height map away)
    eq(await ev(`document.getElementById('btn-undo').disabled`), false, 'the analysis is the step before');
    await ev(`__t.click('btn-undo')`); await frame();
    eq([await ev(`__t.hasMap()`), await ev(`document.getElementById('btn-undo').disabled`)], [false, true], 'one undo step per change, no more (the last one: the analysis)');
    await ev(`__t.click('btn-redo')`); await frame();
    eq(await ev(`__t.hasMap()`), true, 'Redo: the height map back');
    for (let k = 0; k < steps.length; k++) {
      await ev(`__t.click('btn-redo')`); await frame();
      eq(await val(steps[k][0]), after[k], `redo ${steps[k][0]}`);
      eq(await look(), looks[k + 1], `redo ${steps[k][0]}: relief as after that change`);
    }
  });

  // HM-D item 2 + Curves (Fred, 2026-12-24): a project saved before Curves opens with the curve its old sliders made (here
  // one from before the height curve too: linear Contrast 200%, no Midtones -> Midtones +80); its Invert flips the curve.
  await test('15 old project: its sliders become the curve', async () => {
    await loadPhoto(120, 80, '#808080');
    await ev(`document.getElementById('in-model').value = 'texture'; __t.click('btn-analyze')`);
    await waitFor(`__t.hasMap()`, 'height map');
    await ev(`document.getElementById('in-smooth').dispatchEvent(new Event('change', { bubbles: true }))`);
    // Fire the pending (debounced) autosave now and wait for the save it makes: an earlier save's record would pass at once,
    // and the pending one would then land on top of the edit below (a race that lost on a busy machine).
    const due = await ev(`(() => { __clock.advance(1100); return Date.now(); })()`);
    await waitFor(`new Promise((res) => { const r = indexedDB.open('heightmap-studio-db'); r.onsuccess = () => { const g = r.result.transaction('projects').objectStore('projects').get('__autosave__'); g.onsuccess = () => { res(!!g.result && g.result.updatedAt >= ${due}); r.result.close(); }; }; })`, 'autosave', 8000);
    await ev(`new Promise((res, rej) => { const r = indexedDB.open('heightmap-studio-db'); r.onerror = () => rej(r.error); r.onsuccess = () => {
      const st = r.result.transaction('projects', 'readwrite').objectStore('projects'), g = st.get('__autosave__');
      g.onsuccess = () => { const rec = g.result; delete rec.settings.curve; rec.settings.cut = '40'; rec.settings.contrast = '200'; rec.settings.invert = true; delete rec.settings.midtones; delete rec.settings.edgeKeep; delete rec.settings.detail; delete rec.guide; const p = st.put(rec); p.onsuccess = () => { res(true); r.result.close(); }; }; }; })`);
    await S('Page.navigate', { url: `${base}/index.html` });
    await waitFor(`document.readyState === 'complete' && __t.hasMap()`, 'restored project', 8000);
    const { curveFromOldTune, midtonesForOldContrast } = await import(pathToFileURL(path.join(ROOT, 'src', 'heightmap.js')).href);
    eq(await ev(`__t.curve()`), curveFromOldTune({ cut: 40, contrast: 100, midtones: midtonesForOldContrast(2), invert: true }), 'cutoff 40%, Contrast 200% (Midtones +80), Invert: the same curve, flipped');
    eq(await ev(`[__t.curve()[0][1], __t.curve().at(-1)[0], __t.curve().at(-1)[1]]`), [1, 0.6, 0], 'flipped: high at the floor end, 0 from 60% up');
    eq(await ev(`[document.getElementById('in-detail').value, document.getElementById('detail-fld').hidden]`), ['0', true],
      'saved before Detail: 0%; no photo guide kept, so Detail is hidden');
  });

  // HM-D item 4: Edge keep uses the photo as its guide: a depth step under the photo's edge stays sharp, one where the photo
  // is flat is smoothed (a filter guided by the depth itself would keep both). Since Curves it is part of Smoothing (50% for
  // new work, no slider).
  await test('17 smoothing keeps the photo edge', async () => {
    await ev(`(async () => { const c = document.createElement('canvas'); c.width = 120; c.height = 80; const x = c.getContext('2d');
      x.fillStyle = '#303030'; x.fillRect(0, 0, 60, 80); x.fillStyle = '#d0d0d0'; x.fillRect(60, 0, 60, 80);
      const b = await new Promise((r) => c.toBlob(r, 'image/png')); const dt = new DataTransfer(); dt.items.add(new File([b], 'halves.png', { type: 'image/png' }));
      const i = document.getElementById('file-input'); i.files = dt.files; i.dispatchEvent(new Event('change')); })()`);
    await waitFor(`__t.onPhoto() && __t.size().join() === '120,80'`, 'the photo');
    await ev(`document.getElementById('in-model').value = 'small'; __t.click('btn-analyze')`);
    await waitFor(`__fake.posted.some((m) => m.op === 'depth')`, 'job posted');
    const job = await ev(`__fake.posted.filter((m) => m.op === 'depth').at(-1)`);
    // 120 x 80 depth: a step at x = 60 under the photo's edge, another at x = 30 where the photo is flat, plus noise.
    await ev(`(() => { let s = 7; const r = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648) - 0.5;
      __fake.workers[${job.worker}].emit({ id: ${job.id}, type: 'done', W: 120, H: 80, data: Float32Array.from({ length: 9600 }, (_, k) => 0.2 + ((k % 120) >= 30 ? 0.25 : 0) + ((k % 120) >= 60 ? 0.25 : 0) + 0.06 * r()), mask: null }); })()`);
    await waitFor(`__t.hasMap()`, 'height map');
    await ev(`__t.setCurve([[0, 0], [1, 1]]); __t.setSlider('in-smooth', 4)`); await frame();
    // Share of a step that happens between columns x - 1 and x, measured against the plateaus 12 px either side.
    const share = (x) => ev(`(() => { let j = 0, l = 0, r = 0; for (let y = 10; y < 70; y++) { j += __t.px(${x}, y)[0] - __t.px(${x - 1}, y)[0]; l += __t.px(${x - 12}, y)[0]; r += __t.px(${x + 12}, y)[0]; } return j / (r - l); })()`);
    const kept = [await share(30), await share(60)];
    if (!(kept[1] > 0.6 && kept[0] < 0.5 && kept[1] > kept[0] + 0.2))
      throw new Error(`share of a step in one pixel at x 30 (photo flat) / x 60 (photo edge), Smoothing 4: ${kept.map((v) => v.toFixed(3))}`);
  });

  // HM-D item 5: Detail adds the photo's fine texture to a flat AI depth, and 0% gives back the depth as it was.
  await test('18 detail adds the photo texture', async () => {
    await ev(`(async () => { const c = document.createElement('canvas'); c.width = 120; c.height = 80; const x = c.getContext('2d'), im = x.createImageData(120, 80);
      for (let k = 0; k < 9600; k++) { const g = 128 + 70 * Math.sin((2 * Math.PI * (k % 120)) / 8); im.data.set([g, g, g, 255], k * 4); }
      x.putImageData(im, 0, 0);
      const b = await new Promise((r) => c.toBlob(r, 'image/png')); const dt = new DataTransfer(); dt.items.add(new File([b], 'stripes.png', { type: 'image/png' }));
      const i = document.getElementById('file-input'); i.files = dt.files; i.dispatchEvent(new Event('change')); })()`);
    await waitFor(`__t.onPhoto() && __t.size().join() === '120,80'`, 'the photo');
    await ev(`document.getElementById('in-model').value = 'small'; __t.click('btn-analyze')`);
    await waitFor(`__fake.posted.some((m) => m.op === 'depth')`, 'job posted');
    const job = await ev(`__fake.posted.filter((m) => m.op === 'depth').at(-1)`);
    // Flat at mid-height; one pixel at 0 and one at 1 set the depth's range.
    await ev(`__fake.workers[${job.worker}].emit({ id: ${job.id}, type: 'done', W: 120, H: 80, data: Float32Array.from({ length: 9600 }, (_, k) => (k === 0 ? 0 : k === 9599 ? 1 : 0.5)), mask: null })`);
    await waitFor(`__t.hasMap()`, 'height map');
    await ev(`__t.setCurve([[0, 0], [1, 1]]); __t.setSlider('in-smooth', 0); __t.setSlider('in-detail', 0)`); await frame();
    eq(await ev(`!document.getElementById('detail-fld').hidden`), true, 'shown when the photo lines up with the depth');
    const row = () => ev(`(() => { const v = []; for (let x = 16; x < 104; x++) v.push(__t.px(x, 40)[0]); return v; })()`);
    const flat = await row();
    await ev(`__t.setSlider('in-detail', 100)`); await frame();
    const detailed = await row();
    let st = 0, ss = 0, tt = 0; const m = detailed.reduce((a, v) => a + v, 0) / detailed.length;
    detailed.forEach((v, k) => { const t = Math.sin((2 * Math.PI * (k + 16)) / 8); st += (v - m) * t; ss += (v - m) ** 2; tt += t * t; });
    const corr = st / Math.sqrt(ss * tt), swing = Math.max(...detailed) - Math.min(...detailed);
    // Strong stripes (+-70 of 255): the layer is at full size, DETAIL_STD 0.03 of the depth range (a sine peaks at 0.042).
    if (!(new Set(flat).size === 1 && corr > 0.8 && swing >= 15 && swing <= 31))
      throw new Error(`row before: ${new Set(flat).size} distinct; Detail 100%: correlation with the photo stripes ${corr.toFixed(3)} (needs 0.8), swing ${swing} (needs 15..31 of 255)`);
    await ev(`__t.setSlider('in-detail', 0)`); await frame();
    eq(await row(), flat, 'Detail 0% gives back the depth as it was');
  });

  // Header: Analyze (its own look), the view switch and Undo / Redo together, file actions in their own group (no steps:
  // one canvas of layers); nothing clipped and no sideways scroll at phone portrait / landscape sizes.
  await test('H1 header: Analyze distinct, view + undo, file group; fits at 390 x 844 and 844 x 390', async () => {
    await loadPhoto(400, 300, 'quad');
    eq(await ev(`[...document.querySelector('.hdr-flow').children].map((b) => b.id)`), ['btn-analyze', 'view-switch', 'undo-redo'], 'Analyze, view, undo');
    eq(await ev(`[...document.querySelectorAll('.hdr-files button')].map((b) => b.id)`), ['btn-clear', 'btn-projects', 'btn-camera', 'btn-upload', 'btn-export'], 'file group (Clear canvas first, Export last)');
    const bg = (id) => `getComputedStyle(document.getElementById('${id}')).backgroundColor`;
    const looks = await ev(`[${bg('btn-analyze')}, ${bg('btn-upload')}, ${bg('btn-projects')}, !!document.querySelector('#btn-analyze svg')]`);
    if (looks[0] === looks[1] || looks[0] === looks[2] || !looks[3]) throw new Error(`Analyze must look its own (colour + icon): ${JSON.stringify(looks)}`);
    await ev(`__t.click('btn-analyze')`); // the default model is an AI one: the loading stage, as before
    await waitFor(`__t.shown('progress-box') && !__t.shown('btn-analyze')`, 'analyzing');
    await ev(`__t.click('btn-cancel-job')`);
    await waitFor(`__t.shown('btn-analyze')`, 'back on the photo');
    const fits = () => ev(`(() => { const vw = innerWidth; const bad = [...document.querySelectorAll('header button')].filter((b) => b.getClientRects().length)
      .filter((b) => { const r = b.getBoundingClientRect(); return r.left < 0 || r.right > vw; }).map((b) => b.id || b.dataset.tab);
      return { scroll: document.documentElement.scrollWidth - vw, bad }; })()`);
    try {
      for (const [w, h] of [[390, 844], [844, 390]]) {
        await S('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
        await frame();
        eq(await fits(), { scroll: 0, bad: [] }, `header at ${w} x ${h}`);
      }
      eq(await ev(`[document.getElementById('btn-projects').getAttribute('aria-label'), getComputedStyle(document.querySelector('#btn-projects .lbl')).display]`), ['Projects', 'none'], 'icon-only file actions keep their names');
      // with a height map: still one row of buttons inside the screen
      await S('Emulation.setDeviceMetricsOverride', { width: 760, height: 900, deviceScaleFactor: 1, mobile: false });
      await ev(`document.getElementById('in-model').value = 'texture'; __t.click('btn-analyze')`);
      await waitFor(`__t.hasMap() && __t.shown('btn-export')`, 'height map with Export');
      for (const [w, h] of [[390, 844], [844, 390]]) {
        await S('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
        await frame();
        eq(await fits(), { scroll: 0, bad: [] }, `header with a height map at ${w} x ${h}`);
      }
    } finally {
      await S('Emulation.setDeviceMetricsOverride', { width: 760, height: 900, deviceScaleFactor: 1, mobile: false });
    }
  });

  // Leaving the app on a phone: the page is hidden (document.hidden / visibilityState stubbed, then visibilitychange, as a
  // real switch to another app fires it); the app's own code runs unchanged.
  const setHidden = (h) => ev(`(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => ${h} });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => '${h ? 'hidden' : 'visible'}' });
    document.dispatchEvent(new Event('visibilitychange'));
    if (!${h}) { delete document.hidden; delete document.visibilityState; }
  })()`);
  const title = () => ev('document.title');

  await test('B1 leaving the app: the job keeps running, progress in the tab title, result applied while hidden', async () => {
    await loadPhoto(120, 80, '#808080');
    await ev(`document.getElementById('in-model').value = 'small'; __t.click('btn-analyze')`);
    await waitFor(`__fake.posted.some((m) => m.op === 'depth')`, 'job posted');
    const job = await ev(`__fake.posted.filter((m) => m.op === 'depth').at(-1)`);
    const w = `__fake.workers[${job.worker}]`;
    eq(await title(), 'HeightMap Studio', 'title while shown');
    await setHidden(true);
    eq([await ev(`${w}.terminated`), await ev(`__t.shown('progress-box')`), await title()], [false, true, 'Analyzing… · HeightMap Studio'], 'hidden: job kept, title says so');
    await ev(`${w}.emit({ id: ${job.id}, type: 'progress', phase: 'download', loadedMB: 10.8, totalMB: 27, progress: 40, backend: 'wasm', modelLabel: 'Small' })`);
    eq(await title(), '40% · HeightMap Studio', 'download progress in the title');
    await ev(`${w}.emit({ id: ${job.id}, type: 'progress', phase: 'infer', tile: 3, tiles: 4, backend: 'wasm', modelLabel: 'Small' })`);
    eq(await title(), '75% · HeightMap Studio', 'tile progress in the title');
    await ev(`${w}.emit({ id: ${job.id}, type: 'done', W: 4, H: 4, data: new Float32Array(16).fill(0.5), mask: null })`);
    eq([await ev(`__t.hasMap()`), await ev(`__t.shown('progress-box')`), await title()], [true, false, '✓ Height map ready · HeightMap Studio'], 'result applied while hidden');
    await setHidden(false);
    eq([await title(), await ev(`__t.hasMap()`), await ev('__fake.posted.filter((m) => m.op === "depth").length')], ['HeightMap Studio', true, 1], 'back: title restored, height map there, nothing re-sent');
  });

  await test('B2 worker stopped while away: starts again once on return, same photo / crop / model / High detail', async () => {
    await loadPhoto(400, 300, 'quad');
    await cropFromCorner([0.6, 0.6]); // crop to the white quarter
    await ev(`(() => { const m = document.getElementById('in-model'); m.value = 'small'; m.dispatchEvent(new Event('change')); })(); __t.setSlider('in-hi-detail', 3); __t.click('btn-analyze')`);
    await waitFor(`__fake.posted.some((m) => m.op === 'depth')`, 'job posted');
    const first = await ev(`__fake.posted.filter((m) => m.op === 'depth').at(-1)`);
    eq([first.model, first.detail, first.bitmapPx], ['small', 4, [255, 255, 255]], 'first job: small, 4x, the white quarter');
    await setHidden(true);
    await ev(`__fake.workers[${first.worker}].fail('killed in the background')`);
    eq([await ev(`__t.shown('progress-box')`), await ev(`__t.shown('status-line')`), await ev('__fake.posted.filter((m) => m.op === "depth").length')], [true, false, 1], 'still hidden: nothing restarted yet, no message');
    await setHidden(false);
    await waitFor(`__fake.posted.filter((m) => m.op === 'depth').length === 2`, 'job sent again on return');
    const again = await ev(`__fake.posted.filter((m) => m.op === 'depth').at(-1)`);
    eq([again.model, again.detail, again.mobile, again.bitmapSize, again.bitmapPx], [first.model, first.detail, first.mobile, first.bitmapSize, first.bitmapPx], 'same inputs');
    if (!(again.id > first.id && again.worker !== first.worker)) throw new Error(`restart must be a new job on a new worker: ${JSON.stringify([first, again])}`);
    eq(await ev(`document.getElementById('status-msg').textContent`), 'The browser stopped the analysis while you were away; it started again.', 'status line');
    // Only once: stopped again while away -> the plain crash message, back on the photo.
    await setHidden(true);
    await ev(`__fake.workers[${again.worker}].fail('killed again')`);
    await setHidden(false);
    await waitFor(`__t.onPhoto() && !__t.shown('progress-box')`, 'back on the photo after a second stop');
    eq(await ev('__fake.posted.filter((m) => m.op === "depth").length'), 2, 'no second restart');
    if (!/killed again/.test(await ev(`document.getElementById('status-msg').textContent`))) throw new Error('no crash message after the second stop');
    // A late reply of the first (stopped) worker is ignored.
    await ev(`__fake.workers[${first.worker}].emit({ id: ${first.id}, type: 'done', W: 4, H: 4, data: new Float32Array(16).fill(0.5), mask: null })`);
    eq(await ev(`__t.hasMap()`), false, 'late reply of the stopped job ignored');
  });

  // High detail slider: Off / 2x / 3x / 4x sends that level; the note counts the passes for this crop and says when the
  // crop is too small for the level (the level itself is kept).
  await test('D1 high detail slider: each step sends its level; the note counts passes and flags a crop too small', async () => {
    await loadPhoto(1600, 1200, 'quad');
    await ev(`(() => { const m = document.getElementById('in-model'); m.value = 'small'; m.dispatchEvent(new Event('change')); })()`);
    const note = () => ev(`document.getElementById('hi-detail-note').textContent`);
    for (const [step, level, label] of [[0, 0, 'Off'], [1, 2, '2×'], [2, 3, '3×'], [3, 4, '4×']]) {
      await ev(`__t.setSlider('in-hi-detail', ${step}); __t.click('btn-analyze')`);
      await waitFor(`__fake.posted.filter((m) => m.op === 'depth').length === ${step + 1}`, `job ${label}`);
      eq([(await ev(`__fake.posted.filter((m) => m.op === 'depth').at(-1)`)).detail, await ev(`document.getElementById('val-hi-detail').textContent`)], [level, label], `slider ${label}`);
      await ev(`__t.click('btn-cancel-job')`);
      await waitFor(`__t.onPhoto()`, 'back on the photo');
    }
    // 1600 x 1200 with Small (518 px): 2x 1036 x 777 -> 6 tiles, 3x 1554 x 1166 -> 12, 4x the crop own 1600 px -> 12 (+1 run each).
    const n4 = await note();
    eq(n4, 'Sharper detail. Each step is slower and uses more memory. For this crop: 2× = 7 AI runs, 3× = 13, 4× = 13. This crop is a little small for 4×: it gets close to 4× but not all of it.', '4x note on a 1600 px crop');
    await ev(`__t.setSlider('in-hi-detail', 2)`);
    const n3 = await note();
    eq(n3, 'Sharper detail. Each step is slower and uses more memory. For this crop: 2× = 7 AI runs, 3× = 13, 4× = 13.', '3x fits a 1600 px crop: no warning');
    eq(await ev(`document.getElementById('in-hi-detail').value`), '2', 'the level is kept');
    // from the very corner: nothing covers the crop box's handle
    await cropFromCorner([0.6, 0.6]); // crop to 640 x 480
    const small = await note();
    if (!small.endsWith('This crop is too small for 3× to add detail (same as 2×).')) throw new Error(`3x on a 640 px crop: ${small}`);
    // A whole large photo (3000 x 2250, kept at 2800 x 2100) gets the full 4x with both models: no "small" note.
    await loadPhoto(3000, 2250, 'quad', 'big.png');
    for (const model of ['small', 'base']) {
      await ev(`(() => { const m = document.getElementById('in-model'); m.value = '${model}'; m.dispatchEvent(new Event('change')); })(); __t.setSlider('in-hi-detail', 3)`);
      const n = await note();
      if (/small for/.test(n)) throw new Error(`a 2800 px photo should get the full 4x with ${model}: ${n}`);
    }
    eq(await ev(`__t.shown('hi-detail-note')`), true, 'note shown');
  });

  // The AI worker (and every model it holds) is freed after 10 minutes without a job; time moves by the page clock above.
  await test('I1 AI models freed after 10 min idle, not before; a job at minute 9 keeps them; Analyze works after', async () => {
    const MIN = 60 * 1000;
    await loadPhoto(120, 80, '#808080');
    await ev(`document.getElementById('in-model').value = 'small'`);
    const analyze = async (n) => {
      await ev(`__t.choose('photo'); __t.click('btn-analyze')`);
      await waitFor(`__fake.posted.filter((m) => m.op === 'depth').length === ${n}`, `job ${n} posted`);
      return ev(`__fake.posted.filter((m) => m.op === 'depth').at(-1)`);
    };
    const finish = (j) => ev(`__fake.workers[${j.worker}].emit({ id: ${j.id}, type: 'done', W: 4, H: 4, data: new Float32Array(16).fill(0.5), mask: null })`);
    const dead = (j) => ev(`__fake.workers[${j.worker}].terminated`);
    const a = await analyze(1);
    await finish(a);
    await waitFor(`__t.hasMap()`, 'height map');
    await ev(`__clock.advance(${9.9 * MIN})`);
    eq(await dead(a), false, 'kept at 9.9 min');
    await ev(`__clock.advance(${0.2 * MIN})`);
    eq(await dead(a), true, 'freed at 10.1 min');
    eq(await ev(`__t.shown('status-line')`), false, 'no message when it frees');
    // After the free, Analyze starts a new worker.
    const b = await analyze(2);
    if (b.worker === a.worker) throw new Error('Analyze after the free must start a new worker');
    await finish(b);
    await waitFor(`__t.hasMap()`, 'height map 2');
    // A job started at minute 9 keeps the worker past minute 10, and the 10 minutes count again from its end.
    await ev(`__clock.advance(${9 * MIN})`);
    const c = await analyze(3);
    eq(c.worker, b.worker, 'the job at minute 9 reuses the loaded worker');
    await ev(`__clock.advance(${2 * MIN})`);
    eq(await dead(b), false, 'kept while a job runs (minute 11)');
    await finish(c);
    await waitFor(`__t.hasMap()`, 'height map 3');
    await ev(`__clock.advance(${9.9 * MIN})`);
    eq(await dead(b), false, 'kept 9.9 min after the last job');
    await ev(`__clock.advance(${0.2 * MIN})`);
    eq(await dead(b), true, 'freed 10.1 min after the last job');
    // A phone froze the timers while away: the check runs when the page is shown again. Not a "died while away" case.
    const d = await analyze(4);
    await finish(d);
    await waitFor(`__t.hasMap()`, 'height map 4');
    await setHidden(true);
    await ev(`__clock.skip(${11 * MIN})`);
    eq(await dead(d), false, 'timers frozen: still loaded while hidden');
    await setHidden(false);
    eq([await dead(d), await ev(`__fake.posted.filter((m) => m.op === 'depth').length`), await ev(`__t.shown('status-line')`)], [true, 4, false], 'freed on return, nothing restarted, no message');
  });

  // An analysis cut off by closing / reloading the page runs again by itself on the next start, once.
  const pendingSaved = () => ev(`new Promise((res, rej) => { const r = indexedDB.open('heightmap-studio-db'); r.onerror = () => rej(r.error);
    r.onsuccess = () => { const g = r.result.transaction('projects').objectStore('projects').get('__autosave__'); g.onsuccess = () => { res(g.result ? JSON.stringify(g.result.pendingAnalysis || null) : 'no record'); r.result.close(); }; }; })`);
  const reopen = async () => { // the same storage: as a reload, a tab closed and opened again, or a discarded tab
    await S('Page.navigate', { url: `${base}/index.html` });
    await waitFor(`document.readyState === 'complete' && !!document.getElementById('btn-rotate')`, 'page load');
  };
  const depthPosts = () => ev(`__fake.posted.filter((m) => m.op === 'depth')`);

  await test('C1 page closed during an analysis: started again once on the next start; a second cut-off is not', async () => {
    await loadPhoto(400, 300, 'quad');
    await cropFromCorner([0.6, 0.6]); // the white quarter
    await ev(`(() => { const m = document.getElementById('in-model'); m.value = 'small'; m.dispatchEvent(new Event('change')); })(); __t.setSlider('in-hi-detail', 1); __t.click('btn-analyze')`);
    await waitFor(`__fake.posted.some((m) => m.op === 'depth')`, 'job posted');
    const first = (await depthPosts()).at(-1);
    const saved = JSON.parse(await pendingSaved());
    eq([saved.model, saved.level, saved.restarts, saved.crop.x0 > 0.55], ['small', 2, 0, true], 'pending analysis stored before the job was sent');
    await reopen(); // the fake worker still holds its reply: the job never finished
    await waitFor(`__fake.posted.some((m) => m.op === 'depth')`, 'job sent again on the next start');
    await sleep(500);
    const again = await depthPosts();
    eq(again.length, 1, 'sent once');
    eq([again[0].model, again[0].detail, again[0].bitmapSize, again[0].bitmapPx], [first.model, first.detail, first.bitmapSize, first.bitmapPx], 'same model, level and crop');
    eq(await ev(`document.getElementById('status-msg').textContent`), "The last analysis didn't finish; it started again.", 'status line');
    eq(JSON.parse(await pendingSaved()).restarts, 1, 'the restart is counted in the record');
    await reopen(); // cut off again
    await waitFor(`__t.shown('status-line') && /stopped twice/.test(document.getElementById('status-msg').textContent)`, 'stopped-twice message');
    eq(await ev(`document.getElementById('status-msg').textContent`), 'The last analysis stopped twice before finishing. Try a lower High detail or a smaller model.', 'message');
    await sleep(500);
    eq([(await depthPosts()).length, await ev(`__t.onPhoto()`)], [0, true], 'no third start; the photo is back');
    for (let i = 0; i < 40 && (await pendingSaved()) !== 'null'; i++) await sleep(50);
    eq(await pendingSaved(), 'null', 'record cleared');
    await reopen();
    await sleep(500);
    eq([(await depthPosts()).length, await ev(`__t.shown('status-line')`)], [0, false], 'nothing on the start after that');
  });

  await test('C2 done and Cancel clear the pending analysis (no restart on the next start)', async () => {
    await loadPhoto(120, 80, '#808080');
    await ev(`document.getElementById('in-model').value = 'small'; __t.click('btn-analyze')`);
    await waitFor(`__fake.posted.some((m) => m.op === 'depth')`, 'job posted');
    let j = (await depthPosts()).at(-1);
    for (let i = 0; i < 40 && (await pendingSaved()) === 'null'; i++) await sleep(50);
    await ev(`__fake.workers[${j.worker}].emit({ id: ${j.id}, type: 'done', W: 4, H: 4, data: new Float32Array(16).fill(0.5), mask: null })`);
    for (let i = 0; i < 40 && (await pendingSaved()) !== 'null'; i++) await sleep(50);
    eq(await pendingSaved(), 'null', 'done clears it');
    await reopen();
    await waitFor(`__t.hasMap()`, 'the height map is back');
    await sleep(400);
    eq([(await depthPosts()).length, await ev(`__t.shown('status-line')`)], [0, false], 'after done: no restart');
    await ev(`__t.choose('photo'); __t.click('btn-analyze')`);
    await waitFor(`__fake.posted.some((m) => m.op === 'depth')`, 'job 2 posted');
    for (let i = 0; i < 40 && (await pendingSaved()) === 'null'; i++) await sleep(50);
    eq(JSON.parse(await pendingSaved()).restarts, 0, 'pending while it runs');
    await ev(`__t.click('btn-cancel-job')`);
    for (let i = 0; i < 40 && (await pendingSaved()) !== 'null'; i++) await sleep(50);
    eq(await pendingSaved(), 'null', 'Cancel clears it');
    await reopen();
    await sleep(500);
    eq([(await depthPosts()).length, await ev(`__t.shown('status-line')`)], [0, false], 'after Cancel: no restart');
  });

  await test('C3 Cancel while the first save is still being written: the record ends cleared (saves in order)', async () => {
    await loadPhoto(120, 80, '#808080');
    await sleep(1500); // the photo's autosave is written
    await ev(`document.getElementById('in-model').value = 'small'; window.__slowOpen = 800; __t.click('btn-analyze')`);
    await waitFor(`window.__slowOpen === 0`, 'the pending save has started (and is slow)');
    await ev(`__t.click('btn-cancel-job')`); // its own save starts now, while the first is still being written
    await sleep(1500);
    eq(await pendingSaved(), 'null', 'record cleared after both saves');
    await reopen();
    await sleep(500);
    eq([(await depthPosts()).length, await ev(`__t.shown('status-line')`)], [0, false], 'no restart on the next start');
  });

  // Projects window: a grid of cards (newest first, relative date, Height map / Photo only chip), tap a card to open it,
  // inline delete question, rename, Esc / backdrop close, empty state, the autosave record never listed.
  const cards = () => ev(`[...document.querySelectorAll('#proj-list .proj-card')].map((c) => ({ name: c.querySelector('.proj-name') ? c.querySelector('.proj-name').textContent : null,
    date: c.querySelector('.proj-date').textContent, chip: c.querySelector('.proj-chip').textContent, id: c.dataset.id }))`);
  const openProjects = async () => {
    await ev(`__t.click('btn-projects')`);
    await waitFor(`__t.shown('proj-modal') && !!document.querySelector('#proj-list .proj-card, #proj-list .proj-empty')`, 'projects window drawn');
  };
  const saveAs = async (name) => {
    if (!(await ev(`__t.shown('proj-modal')`))) await openProjects();
    const n = (await cards()).length;
    await ev(`document.getElementById('in-proj-name').value = ${JSON.stringify(name)}; __t.click('btn-proj-save')`);
    await waitFor(`document.querySelectorAll('#proj-list .proj-card').length === ${n + 1}`, `card for "${name}"`);
  };
  const key = async (k, code, text) => {
    await S('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: { Enter: 13, Escape: 27 }[k], text });
    await S('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: { Enter: 13, Escape: 27 }[k] });
  };
  const tapAt = async (selector) => {
    const [x, y] = await ev(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    await S('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await S('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  };
  const autosaved = () => ev(`new Promise((res) => { const r = indexedDB.open('heightmap-studio-db'); r.onsuccess = () => { const g = r.result.transaction('projects').objectStore('projects').get('__autosave__'); g.onsuccess = () => { res(!!g.result); r.result.close(); }; }; })`);

  await test('P1 projects: empty state; two saves -> two cards newest first, chips, highlight, Enter saves; autosave not listed; 256 px thumbnail; URLs revoked', async () => {
    await ev(`(() => { window.__urls = { made: [], revoked: [] }; const make = URL.createObjectURL, rev = URL.revokeObjectURL;
      URL.createObjectURL = (b) => { const u = make(b); window.__urls.made.push(u); return u; }; URL.revokeObjectURL = (u) => { window.__urls.revoked.push(u); return rev(u); }; })()`);
    await openProjects();
    eq(await ev(`document.querySelector('#proj-list .proj-empty').textContent`), "No saved projects yetSave your current work above; it's also saved automatically and restored when you reopen the app.", 'empty state');
    eq(await ev(`[document.querySelector('#proj-modal h2').textContent, document.getElementById('btn-proj-close').getAttribute('aria-label'), document.getElementById('btn-proj-save').disabled]`), ['Projects', 'Close', true], 'title, close icon, Save off with nothing loaded');
    await ev(`__t.click('btn-proj-close')`);
    await loadPhoto(400, 300, '#ff0000', 'alpha.png');
    await openProjects();
    eq(await ev(`document.getElementById('in-proj-name').value`), 'alpha', 'name field prefilled with the file name');
    await saveAs('alpha');
    await ev(`__t.click('btn-proj-close')`);
    await loadPhoto(400, 300, 'quad', 'beta.png');
    await ev(`document.getElementById('in-model').value = 'texture'; __t.click('btn-analyze')`);
    await waitFor(`__t.hasMap()`, 'texture height map');
    for (let i = 0; i < 60 && !(await autosaved()); i++) await sleep(50);
    eq(await autosaved(), true, 'the autosave record exists');
    await openProjects();
    await ev(`(() => { const i = document.getElementById('in-proj-name'); i.value = 'beta map'; i.focus(); })()`);
    await key('Enter', 'Enter', '\r'); // Enter in the name field saves
    await waitFor(`document.querySelectorAll('#proj-list .proj-card').length === 2`, 'second card');
    const list = await cards();
    eq(list.map(({ name, date, chip }) => [name, date, chip]), [['beta map', 'today', 'Height map'], ['alpha', 'today', 'Photo only']], 'cards, newest first');
    eq(list.some((c) => c.id === '__autosave__'), false, 'autosave not listed');
    eq(await ev(`[...document.querySelectorAll('#proj-list .proj-card')].map((c) => c.classList.contains('just-saved'))`), [true, false], 'the new card is highlighted');
    const thumb = await ev(`new Promise((res) => { const r = indexedDB.open('heightmap-studio-db'); r.onsuccess = () => { const g = r.result.transaction('projects').objectStore('projects').get(${JSON.stringify(list[0].id)});
      g.onsuccess = () => { r.result.close(); createImageBitmap(g.result.thumbBlob).then((b) => res([b.width, b.height])); }; }; })`);
    eq(thumb, [256, 192], 'new saves keep a 256 px thumbnail');
    const srcs = await ev(`[...document.querySelectorAll('#proj-list .proj-card img')].map((i) => i.src)`);
    eq([srcs.length, await ev(`${JSON.stringify(srcs)}.every((u) => __urls.made.includes(u) && !__urls.revoked.includes(u))`)], [2, true], 'thumbnails shown from live object URLs');
    await ev(`__t.click('btn-proj-close')`);
    eq(await ev(`[${JSON.stringify(srcs)}.every((u) => __urls.revoked.includes(u)), document.querySelectorAll('#proj-list img').length]`), [true, 0], 'closing revokes the thumbnail URLs');
  });

  await test('P2 projects: tap a card opens it; Esc / backdrop close; rename persists; delete asks inline (Keep keeps, Delete removes)', async () => {
    await ev(`window.__confirms = 0; window.confirm = () => { window.__confirms++; return true; }`);
    await loadPhoto(400, 300, '#ff0000', 'alpha.png');
    await saveAs('alpha');
    await ev(`__t.click('btn-proj-close')`);
    await loadPhoto(400, 300, '#0000ff', 'beta.png');
    await saveAs('beta');
    eq((await cards()).map((c) => c.name), ['beta', 'alpha'], 'two cards');
    await tapAt('#proj-list .proj-card:nth-child(2) .proj-name'); // a tap on the card (not on a button)
    await waitFor(`!__t.shown('proj-modal') && (() => { const c = document.getElementById('view-2d'); return __t.px(c.width >> 1, c.height >> 1).join() === '255,0,0'; })()`, 'alpha opened and the window closed');
    await frame();
    eq(await ev(`(() => { const c = document.getElementById('view-2d'); return __t.px(c.width >> 1, c.height >> 1); })()`), [255, 0, 0], 'the red photo is back');
    // Esc closes; a click on the backdrop closes; a click inside the window does not.
    await openProjects();
    await key('Escape', 'Escape');
    await waitFor(`!__t.shown('proj-modal')`, 'Esc closed it');
    await openProjects();
    await tapAt('#proj-title');
    eq(await ev(`__t.shown('proj-modal')`), true, 'a click inside keeps it open');
    await S('Input.dispatchMouseEvent', { type: 'mousePressed', x: 4, y: 4, button: 'left', buttons: 1, clickCount: 1 });
    await S('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 4, y: 4, button: 'left', buttons: 0, clickCount: 1 });
    await waitFor(`!__t.shown('proj-modal')`, 'backdrop click closed it');
    // Rename: Esc cancels (and leaves the window open), Enter keeps the new name, which is there after reopening.
    await openProjects();
    await ev(`document.querySelector('#proj-list .proj-card:nth-child(2) .proj-rename').click()`);
    eq(await ev(`[document.activeElement.className, document.activeElement.value]`), ['proj-rename-in', 'alpha'], 'inline name field');
    await ev(`document.activeElement.value = 'nope'`);
    await key('Escape', 'Escape');
    await frame();
    eq([(await cards()).map((c) => c.name), await ev(`__t.shown('proj-modal')`)], [['beta', 'alpha'], true], 'Esc cancels the rename only');
    await ev(`document.querySelector('#proj-list .proj-card:nth-child(2) .proj-rename').click()`);
    await ev(`document.activeElement.value = 'alpha renamed'`);
    await key('Enter', 'Enter', '\r');
    await waitFor(`[...document.querySelectorAll('#proj-list .proj-name')].some((n) => n.textContent === 'alpha renamed')`, 'renamed card');
    await ev(`__t.click('btn-proj-close')`);
    await openProjects();
    eq((await cards()).map((c) => c.name), ['beta', 'alpha renamed'], 'the new name after reopening (order kept)');
    // Delete: the trash asks on the card; Keep keeps it, Delete removes it. No browser confirm().
    await ev(`document.querySelector('#proj-list .proj-card:nth-child(1) .proj-del').click()`);
    eq(await ev(`[...document.querySelectorAll('#proj-list .proj-confirm')].map((q) => q.textContent)`), ['Delete this project?DeleteKeep'], 'inline question');
    const delBox = await ev(`(() => { const r = document.querySelector('#proj-list .proj-del').getBoundingClientRect(); return [r.width, r.height]; })()`);
    if (!(delBox[0] >= 32 && delBox[1] >= 32)) throw new Error(`trash target ${delBox} must be at least 32 x 32`);
    await tapAt('#proj-list .proj-confirm button:not(.danger)');
    await frame();
    eq([(await cards()).map((c) => c.name), await ev(`document.querySelectorAll('#proj-list .proj-confirm').length`), await ev(`__t.shown('proj-modal')`)], [['beta', 'alpha renamed'], 0, true], 'Keep keeps it');
    await ev(`document.querySelector('#proj-list .proj-card:nth-child(1) .proj-del').click()`);
    await tapAt('#proj-list .proj-confirm button.danger');
    await waitFor(`document.querySelectorAll('#proj-list .proj-card').length === 1`, 'one card left');
    eq((await cards()).map((c) => c.name), ['alpha renamed'], 'Delete removes it');
    eq(await ev('window.__confirms'), 0, 'no browser confirm()');
  });

  await test('P3 projects at 390 x 844 and 844 x 390: no sideways overflow, 2 columns on the phone, scrolls inside; relative dates', async () => {
    await loadPhoto(400, 300, 'quad', 'grid.png');
    for (const n of ['one', 'two', 'three', 'four', 'five', 'six', 'seven']) await saveAs(n); // 4 rows on a phone: the list scrolls
    await ev(`__t.click('btn-proj-close')`);
    const day = 86400000;
    const old = await ev(`new Promise((res) => { const r = indexedDB.open('heightmap-studio-db'); r.onsuccess = () => { const tx = r.result.transaction('projects', 'readwrite'), st = tx.objectStore('projects'), g = st.getAll();
      const ages = { one: ${40 * day}, two: ${3 * day}, three: ${day}, four: 60000, five: 2000, six: 1000, seven: 0 }; let oldTs = 0;
      g.onsuccess = () => { for (const rec of g.result) if (rec.id !== '__autosave__') { rec.updatedAt = Date.now() - ages[rec.name]; if (rec.name === 'one') oldTs = rec.updatedAt; st.put(rec); } };
      tx.oncomplete = () => { r.result.close(); res(new Date(oldTs).toLocaleDateString()); }; }; })`);
    await openProjects();
    eq((await cards()).map((c) => [c.name, c.date]), [['seven', 'today'], ['six', 'today'], ['five', 'today'], ['four', 'today'], ['three', 'yesterday'], ['two', '3 days ago'], ['one', old]], 'relative dates, newest first');
    await ev(`__t.click('btn-proj-close')`);
    const layout = () => ev(`(() => { const md = document.querySelector('#proj-modal .modal'), m = md.getBoundingClientRect(), l = document.getElementById('proj-list');
      const cs = [...l.querySelectorAll('.proj-card')].map((c) => c.getBoundingClientRect()), de = document.documentElement;
      return { page: de.scrollWidth <= de.clientWidth, modal: md.scrollWidth <= md.clientWidth, list: l.scrollWidth <= l.clientWidth,
        inView: m.left >= 0 && m.top >= 0 && m.right <= innerWidth && m.bottom <= innerHeight,
        cols: cs.filter((r) => Math.abs(r.top - cs[0].top) < 1).length, scrolls: l.scrollHeight > l.clientHeight,
        thumb: [...l.querySelectorAll('.proj-open')].map((t) => (t.offsetWidth / t.offsetHeight).toFixed(1)).filter((v, i, a) => a.indexOf(v) === i) }; })()`); // the picture keeps its shape
    try {
      await S('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
      await openProjects();
      await frame();
      eq(await layout(), { page: true, modal: true, list: true, inView: true, cols: 2, scrolls: true, thumb: ['1.3'] }, 'phone portrait');
      await ev(`__t.click('btn-proj-close')`);
      await S('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 1, mobile: false });
      await openProjects();
      await frame();
      const got = await layout();
      eq([got.page, got.modal, got.list, got.inView, got.scrolls, got.thumb], [true, true, true, true, true, ['1.8']], `phone landscape ${JSON.stringify(got)}`);
      const saveTop = () => ev(`document.getElementById('in-proj-name').getBoundingClientRect().top`);
      const top0 = await saveTop();
      await ev(`(() => { const l = document.getElementById('proj-list'); l.scrollTop = l.scrollHeight; })()`); await frame();
      eq([await saveTop(), await ev(`document.getElementById('proj-list').scrollTop > 0`)], [top0, true], 'the list scrolls; the save row stays put');
      await ev(`__t.click('btn-proj-close')`);
      await S('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await openProjects();
      await frame();
      const pc = await layout();
      eq([pc.page, pc.inView, pc.cols, pc.thumb], [true, true, 4, ['1.3']], 'PC 1280 x 800: 4 columns');
    } finally {
      await S('Emulation.setDeviceMetricsOverride', { width: 760, height: 900, deviceScaleFactor: 1, mobile: false });
    }
  });

  await test('P4 project folders: New folder names itself, Move to, open a folder, Save into it, the trail, a full folder is not deleted; To file -> Open file', async () => {
    // src/projects-window.js + projects.js (Fred, 2026-12-24: "save project to file but a way to make folders").
    const folderCards = () => ev(`[...document.querySelectorAll('#proj-list .proj-folder')].map((c) => [c.querySelector('.proj-name').textContent, c.querySelector('.proj-count').textContent])`);
    const projNames = () => ev(`[...document.querySelectorAll('#proj-list .proj-card:not(.proj-folder) .proj-name')].map((n) => n.textContent)`);
    const trail = () => ev(`[document.getElementById('proj-trail').textContent, document.getElementById('btn-proj-up').getClientRects().length > 0]`); // drawn, not only un-hidden
    await ev(`(() => { window.__blobs = []; const make = URL.createObjectURL; URL.createObjectURL = (b) => { window.__blobs.push(b); return make(b); };
      HTMLAnchorElement.prototype.click = function () { window.__dl = { name: this.download, blob: window.__blobs.at(-1) }; }; })()`);
    await loadPhoto(400, 300, '#ff0000', 'oak.png');
    await saveAs('oak');
    eq(await trail(), ['Projects', false], 'the top level: no Back button');
    // New folder: a card first in the list, its name field open on "New folder".
    await ev(`__t.click('btn-proj-newfolder')`);
    await waitFor(`document.activeElement && document.activeElement.className === 'proj-rename-in'`, 'the new folder\'s name field');
    eq(await ev(`document.activeElement.value`), 'New folder', 'it starts as "New folder"');
    await ev(`document.activeElement.value = 'Wood signs'`);
    await key('Enter', 'Enter', '\r');
    await waitFor(`document.querySelector('#proj-list .proj-folder .proj-name')?.textContent === 'Wood signs'`, 'named folder');
    eq([await folderCards(), await projNames()], [[['Wood signs', 'Empty']], ['oak']], 'folders first, then the projects');
    // Move to: the list of places, the current one greyed; Esc closes the list only.
    await ev(`document.querySelector('#proj-list .proj-move').click()`);
    eq(await ev(`[...document.querySelectorAll('.proj-menu .proj-menu-item')].map((b) => [b.querySelector('span').textContent, b.disabled])`), [['Projects (top)', true], ['Wood signs', false], ['New folder…', false]], 'Move to list');
    await key('Escape', 'Escape');
    eq([await ev(`!!document.querySelector('.proj-menu')`), await ev(`__t.shown('proj-modal')`)], [false, true], 'Esc closes the list, not the window');
    await ev(`document.querySelector('#proj-list .proj-move').click()`);
    await ev(`[...document.querySelectorAll('.proj-menu .proj-menu-item')].find((b) => b.querySelector('span').textContent === 'Wood signs').click()`);
    await waitFor(`document.querySelectorAll('#proj-list .proj-card:not(.proj-folder)').length === 0`, 'oak moved away');
    eq([await folderCards(), await ev(`document.querySelector('#proj-list .proj-empty')`)], [[['Wood signs', '1 project']], null], 'the folder counts it');
    // Open the folder: the trail, Back, oak inside; Save saves here.
    await tapAt('#proj-list .proj-folder .proj-name');
    await waitFor(`document.getElementById('proj-trail').textContent.includes('Wood signs')`, 'inside the folder');
    eq([await trail(), await projNames()], [['Projects›Wood signs', true], ['oak']], 'trail and contents');
    await saveAs('maple');
    eq(await projNames(), ['maple', 'oak'], 'saved into the folder shown');
    await ev(`__t.click('btn-proj-newfolder')`);
    await waitFor(`document.activeElement && document.activeElement.className === 'proj-rename-in'`, 'nested folder name field');
    await key('Enter', 'Enter', '\r');
    await waitFor(`!!document.querySelector('#proj-list .proj-folder .proj-name')`, 'nested folder');
    eq(await folderCards(), [['New folder', 'Empty']], 'a folder inside the folder');
    await tapAt('#proj-trail .proj-crumb'); // "Projects", back to the top
    await waitFor(`document.getElementById('proj-trail').textContent === 'Projects'`, 'back at the top');
    eq([await folderCards(), await projNames()], [[['Wood signs', '1 folder · 2 projects']], []], 'the top level after going back');
    // A folder with something in it is not deleted.
    await ev(`document.querySelector('#proj-list .proj-folder .proj-del').click()`);
    eq(await ev(`document.querySelector('#proj-list .proj-confirm').textContent`), 'Move or delete what is inside first.OK', 'full folder: says why');
    await tapAt('#proj-list .proj-confirm button');
    // To file: one .hmproj file of the current work; Open file brings it back into the folder shown and opens it.
    await ev(`(() => { document.getElementById('in-proj-name').value = 'red sign'; __t.click('btn-proj-tofile'); })()`);
    await waitFor(`!!window.__dl && window.__dl.name === 'red sign.hmproj'`, 'project file download');
    const head = await ev(`window.__dl.blob.arrayBuffer().then((b) => new TextDecoder().decode(new Uint8Array(b, 0, 8)))`);
    eq(head, 'HMPROJ1\n', 'the file starts with its signature');
    await ev(`__t.click('btn-proj-close')`);
    await loadPhoto(400, 300, '#0000ff', 'blue.png');
    await openProjects();
    await tapAt('#proj-list .proj-folder .proj-name');
    await waitFor(`document.getElementById('proj-trail').textContent.includes('Wood signs')`, 'inside the folder again');
    await ev(`(() => { const dt = new DataTransfer(); dt.items.add(new File([window.__dl.blob], 'red sign.hmproj'));
      const i = document.getElementById('proj-file-in'); i.files = dt.files; i.dispatchEvent(new Event('change')); })()`);
    await waitFor(`!__t.shown('proj-modal') && (() => { const c = document.getElementById('view-2d'); return __t.px(c.width >> 1, c.height >> 1).join() === '255,0,0'; })()`, 'the file opened');
    await frame();
    eq(await ev(`(() => { const c = document.getElementById('view-2d'); return __t.px(c.width >> 1, c.height >> 1); })()`), [255, 0, 0], 'the red photo from the file');
    await openProjects();
    eq(await projNames(), ['red sign', 'maple', 'oak'], 'kept in the folder it was opened in');
    // Another kind of file is refused in words.
    await ev(`(() => { const dt = new DataTransfer(); dt.items.add(new File(['not a project'], 'notes.hmproj'));
      const i = document.getElementById('proj-file-in'); i.files = dt.files; i.dispatchEvent(new Event('change')); })()`);
    await waitFor(`document.getElementById('status-line').textContent.includes('Not a HeightMap Studio project file')`, 'refused');
    eq(await projNames(), ['red sign', 'maple', 'oak'], 'nothing added');
    // Thumbnails | List: one row per card, kept on this device (Fred, 2026-12-24: "Allow list or thumbnails").
    const view = () => ev(`(() => { const l = document.getElementById('proj-list'), cs = [...l.querySelectorAll('.proj-card')].map((c) => c.getBoundingClientRect());
      return [l.classList.contains('as-list'), cs.filter((r) => Math.abs(r.top - cs[0].top) < 1).length, document.getElementById('btn-proj-list').getAttribute('aria-pressed'), localStorage.getItem('hm-proj-view')]; })()`);
    eq((await view()).slice(0, 3), [false, 4, 'false'], 'thumbnails by default (4 side by side here)');
    await tapAt('#btn-proj-list');
    eq(await view(), [true, 1, 'true', 'list'], 'List: one card per row, remembered');
    await ev(`__t.click('btn-proj-close')`);
    await openProjects();
    eq((await view())[0], true, 'still a list when the window opens again');
    await tapAt('#btn-proj-grid');
    eq(await view(), [false, 4, 'false', 'grid'], 'back to thumbnails');
  });

  // Fred, 2026-12-24: Tune's sliders become Curves ("a level setting with nodes"); Invert becomes a layer effect ("a normal
  // invert"); with the photo alone and Tune open the 2D view shows the relief's grey ("Tune doesnt affect photo"); Holes
  // moves to Size; the Blur brush reaches a quarter of its radius ("Blur isnt strong enough").
  await test('C1 Curves, the Invert effect, the photo under Tune, Holes in Size', async () => {
    await loadPhoto(120, 80, 'quad');
    const px2d = (u, v) => ev(`(() => { const c = document.getElementById('view-2d'); return [...c.getContext('2d').getImageData(Math.floor(${u} * c.width), Math.floor(${v} * c.height), 1, 1).data].slice(0, 3); })()`);
    const red = await px2d(0.25, 0.25);
    if (!(red[0] > 200 && red[1] < 60)) throw new Error(`the photo alone shows in colour: ${red}`);
    await ev(`__t.tool('tune')`); await frame();
    const grey = await px2d(0.25, 0.25);
    eq(grey[0] === grey[1] && grey[1] === grey[2], true, `Tune open: the relief's grey (${grey})`);
    eq(await ev(`__t.shown('curve-box') && !document.getElementById('in-cut')`), true, 'Curves in place of the old sliders');
    await ev(`__t.tool('off')`); await frame();
    eq((await px2d(0.25, 0.25))[0] > 200, true, 'Tune closed: the photo in colour again');
    // the photo's Invert: its negative on the 2D view (red -> cyan), and the relief from its grey flips
    await ev(`(() => { const s = document.getElementById('in-layer-fx-add'); s.value = 'invert'; s.dispatchEvent(new Event('change')); })()`); await frame();
    const neg = await px2d(0.25, 0.25);
    if (!(neg[0] < 60 && neg[1] > 200 && neg[2] > 200)) throw new Error(`the photo's Invert shows its negative: ${neg}`);
    eq(await ev(`[...document.querySelectorAll('.fx-chip')].map((c) => [c.textContent.trim().replace('×', '').trim(), !!c.querySelector('input')])`), [['Invert', false]], 'Invert: a chip with no size');
    await ev(`(() => { const s = document.getElementById('in-layer-fx-add'); s.value = 'invert'; s.dispatchEvent(new Event('change')); })()`); await frame();
    eq(await ev(`document.querySelectorAll('.fx-chip').length`), 1, 'one Invert per layer');
    await ev(`document.querySelector('.fx-chip [data-act="fx-del"]').click()`); await frame();
    // the height map's Invert: high becomes low, not baked (removing it gives the relief back)
    await ev(`document.getElementById('in-model').value = 'texture'; __t.click('btn-analyze')`);
    await waitFor(`__t.hasMap()`, 'texture height map');
    await ev(`__t.setCurve([[0, 0], [1, 1]]); __t.setSlider('in-smooth', 0)`); await frame();
    const look = () => ev(`(() => { const v = []; for (let y = 4; y < 80; y += 9) for (let x = 4; x < 120; x += 9) v.push(__t.px(x, y)[0]); return v; })()`);
    const plain = await look();
    await ev(`(() => { const s = document.getElementById('in-layer-fx-add'); s.value = 'invert'; s.dispatchEvent(new Event('change')); })()`); await frame();
    const inv = await look();
    const corr = (a, b) => { const ma = a.reduce((s, v) => s + v, 0) / a.length, mb = b.reduce((s, v) => s + v, 0) / b.length; let ab = 0, aa = 0, bb = 0; a.forEach((v, k) => { ab += (v - ma) * (b[k] - mb); aa += (v - ma) ** 2; bb += (b[k] - mb) ** 2; }); return ab / Math.sqrt(aa * bb); };
    if (!(corr(plain, inv) < -0.95)) throw new Error(`the height map's Invert flips the relief (correlation ${corr(plain, inv).toFixed(3)})`);
    await ev(`__t.click('btn-undo')`); await frame();
    eq(await look(), plain, 'one undo takes the effect away: the relief as it was');
    // Curves: a black level flattens the low part; the label shows the node being moved; Straight puts the line back
    await ev(`__t.setCurve([[0.5, 0], [1, 1]])`); await frame();
    const black = await look();
    eq(black.filter((v, k) => plain[k] <= Math.min(...plain) + 1).every((v) => v === Math.min(...black)), true, 'below the black level: all on the floor');
    await ev(`__t.tool('tune'); __t.click('btn-curve-straight')`); await frame();
    eq(await ev(`__t.curve()`), [[0, 0], [1, 1]], 'Straight');
    eq(await look(), plain, 'a straight curve: the relief as it is');
    // Holes lives in Size now
    await ev(`__t.tool('size')`); await frame();
    eq([await ev(`__t.shown('in-holes')`), await ev(`!!document.getElementById('in-holes').closest('#pane-size')`)], [true, true], 'Cut out 0 (Holes) under Base, in Size');
  });

  await test('N1 New file (templates, base height, absolute heights), the Export window, Clear canvas with one undo, brush size in units', async () => {
    // Fred, 2026-12-24: "clear canvas in header", "new file in modal" with a base height slider and mm + inch templates,
    // Export in the header opening a window, "can brush use units too".
    await ev(`(() => { window.__png = []; const make = URL.createObjectURL; URL.createObjectURL = (b) => { window.__png.push(b); return make(b); };
      HTMLAnchorElement.prototype.click = function () {}; })()`);
    eq([await ev(`__t.shown('btn-clear')`), await ev(`__t.shown('btn-export')`)], [false, false], 'nothing to clear or export on the empty screen');
    await openProjects();
    await ev(`__t.click('btn-proj-newfile')`);
    await waitFor(`__t.shown('new-modal') && !__t.shown('proj-modal')`, 'New file window instead of Projects');
    const tiles = await ev(`[...document.querySelectorAll('#new-tpls .tpl')].map((b) => b.querySelector('.dim').textContent)`);
    eq([tiles.length, tiles.includes('210 × 148 mm'), tiles.includes('10 × 8 in'), tiles.at(-1)], [12, true, true, 'your size'], 'mm and inch templates in one grid, then Custom');
    await ev(`[...document.querySelectorAll('#new-tpls .tpl')].find((b) => b.querySelector('.dim').textContent === '10 × 8 in').click()`);
    eq(await ev(`[document.getElementById('in-new-w').value, document.getElementById('in-new-h').value, document.getElementById('new-unit-w').textContent]`), ['254', '203.2', 'mm'], "an inch template in the app's unit (mm)");
    await ev(`__t.click('btn-new-swap')`);
    eq(await ev(`[document.getElementById('in-new-w').value, document.getElementById('in-new-h').value]`), ['203.2', '254'], 'the swap button turns it');
    await ev(`(() => { const w = document.getElementById('in-new-w'); w.value = '100'; w.dispatchEvent(new Event('input')); document.getElementById('in-new-h').value = '50'; })()`);
    eq(await ev(`document.querySelector('#new-tpls .tpl[aria-pressed="true"] b').textContent`), 'Custom', 'typing a size picks Custom');
    await ev(`__t.setSlider('in-new-base', 50); __t.click('btn-new-start')`);
    await waitFor(`!__t.shown('new-modal') && __t.hasMap()`, 'the blank canvas, ready to draw on');
    eq([await ev(`document.getElementById('in-width').value`), await ev(`__t.shown('btn-export')`), await ev(`__t.shown('btn-clear')`)], ['100', true, true], 'Width follows the new size; Export and Clear in the header');
    // Export window: the PNG of a flat 50 % canvas is mid grey (absolute heights: no stretch to the floor).
    await ev(`__t.click('btn-export')`);
    eq(await ev(`[__t.shown('export-modal'), document.activeElement.id]`), [true, 'btn-stl'], 'the Export window opens on Download STL');
    await ev(`__t.click('btn-png')`);
    await waitFor(`window.__png.length > 0`, 'PNG download');
    const grey = await ev(`createImageBitmap(window.__png.at(-1)).then((b) => { const c = new OffscreenCanvas(b.width, b.height), x = c.getContext('2d'); x.drawImage(b, 0, 0); return [b.width > b.height, x.getImageData(b.width >> 1, b.height >> 1, 1, 1).data[0]]; })`);
    eq(grey, [true, 128], 'a 2:1 canvas, its flat 50% base mid grey');
    await key('Escape', 'Escape');
    eq(await ev(`__t.shown('export-modal')`), false, 'Esc closes the Export window');
    // Brush size in the app's unit: Size 12 on a 100 mm relief = 2 * 12 / 320 * 100 = 7.5 mm across.
    await ev(`__t.tool('paint')`);
    eq(await ev(`document.getElementById('val-brush').textContent`), '7.5 mm', 'brush diameter in mm');
    // Clear canvas: everything goes in one step; Undo brings it back.
    await ev(`__t.click('btn-clear')`);
    await waitFor(`__t.shown('empty-state')`, 'the empty screen');
    eq([await ev(`__t.shown('btn-undo')`), await ev(`document.getElementById('btn-undo').disabled`), await ev(`__t.shown('btn-export')`)], [true, false, false], 'Undo offered after Clear canvas');
    await ev(`__t.click('btn-undo')`);
    await waitFor(`__t.hasMap() && document.getElementById('in-width').value === '100'`, 'the canvas back after Undo');
    await ev(`__t.click('btn-clear')`);
    await waitFor(`__t.shown('empty-state')`, 'cleared again');
    await loadPhoto(120, 80, 'quad');
    eq(await ev(`[__t.shown('undo-redo') ? document.getElementById('btn-undo').disabled : 'hidden']`), [true], 'new work: the cleared canvas can no longer come back over it');
  });

  await test('L2 Select moves the chosen layer: drag, Esc, arrows (one undo per burst); the height map takes its cut-outs; Crop keeps what showed', async () => {
    await loadPhoto(200, 150, '#808080');
    await ev(`document.getElementById('in-model').value = 'texture'; __t.click('btn-analyze')`);
    await waitFor(`__t.hasMap()`, 'texture height map');
    await ev(`__t.click('btn-layer-add'); __t.tool('paint'); document.querySelector('#brush-dir [data-mode="raise"]').click(); __t.setSlider('in-op', 100)`);
    for (let i = 0; i < 3; i++) await dragNorm([0.2, 0.3], [0.2, 0.7]); // a ridge at x = 0.2
    // where the ridge is: the brightest column of the middle row, as a share of the width
    const peak = async () => { await frame(); await sleep(150); return ev(`(() => { const [w, h] = __t.size(); let best = -1, at = 0; for (let x = 0; x < w; x++) { const g = __t.px(x, h >> 1)[0]; if (g > best) { best = g; at = x; } } return at / w; })()`); };
    near(await peak(), 0.2, 0.03, 'the ridge where it was drawn');
    await ev(`__t.tool('off')`);
    eq(await ev(`getComputedStyle(document.getElementById('view-2d')).cursor`), 'move', 'Select on a drawn layer: the move cursor');
    const undos = () => ev(`document.getElementById('btn-undo').disabled`);
    await dragNorm([0.5, 0.5], [0.8, 0.5]);
    near(await peak(), 0.5, 0.03, 'a drag moves the layer (0.3 of the width)');
    await ev(`__t.click('btn-undo')`); near(await peak(), 0.2, 0.03, 'Undo: back');
    await ev(`__t.click('btn-redo')`); near(await peak(), 0.5, 0.03, 'Redo: moved again');
    // Esc while dragging: back where it was, no undo step
    const r = await ev(`(() => { const b = document.getElementById('view-2d').getBoundingClientRect(); return [b.left, b.top, b.width, b.height]; })()`);
    const at = (fx) => ({ x: r[0] + fx * r[2], y: r[1] + 0.5 * r[3] });
    await S('Input.dispatchMouseEvent', { type: 'mousePressed', ...at(0.5), button: 'left', buttons: 1, clickCount: 1 });
    await S('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at(0.3), button: 'left', buttons: 1 });
    near(await peak(), 0.3, 0.03, 'following the pointer');
    await key('Escape', 'Escape');
    await S('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at(0.3), button: 'left', buttons: 0, clickCount: 1 });
    near(await peak(), 0.5, 0.03, 'Esc: back where it was');
    // the arrows: Shift = 10 px; a burst of presses is one undo step
    await ev(`document.activeElement?.blur()`);
    const w = (await ev(`__t.size()`))[0];
    for (let i = 0; i < 3; i++) {
      await S('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, modifiers: 8 });
      await S('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, modifiers: 8 });
    }
    const srcW = await ev(`(${autosavedRec})('srcW')`) || w;
    near(await peak(), 0.5 - 30 / srcW, 0.03, 'three Shift+Left: 30 canvas pixels left');
    await ev(`__t.click('btn-undo')`); near(await peak(), 0.5, 0.03, 'one Undo takes back the whole burst');
    eq(await undos(), false, 'the drag before it is still there to undo');
    // the height map moves with its cut-outs
    await ev(`__t.choose('analysis'); __t.tool('erase')`);
    await dragNorm([0.75, 0.5], [0.76, 0.5]);
    const alpha = (fx) => ev(`(() => { const c = document.getElementById('view-2d'); return c.getContext('2d').getImageData(Math.round(c.width * ${fx}), c.height >> 1, 1, 1).data[3]; })()`);
    eq(await alpha(0.75), 0, 'a cut-out at 0.75');
    await ev(`__t.tool('off')`);
    await dragNorm([0.5, 0.5], [0.4, 0.5]);
    await frame();
    eq([await alpha(0.65), await alpha(0.75)], [0, 255], 'the height map moved left 0.1: its cut-out with it');
    // Apply crop keeps what the box showed of each moved layer (the ridge stays put on the picture)
    await ev(`__t.choose('${await ev(`document.querySelector('#layer-list .layer-row').dataset.id`)}')`); // the drawn layer (top row)
    const before = await peak();
    await ev(`__t.tool('crop')`);
    await dragNorm([0.99, 0.5], [0.7, 0.5]);
    await ev(`__t.click('btn-hm-crop'); __t.tool('off')`);
    near(await peak(), before / 0.7, 0.04, 'after Apply crop the ridge is where it showed');
    eq(await alpha(0.65 / 0.7), 0, '... and the cut-out too');
  });
  await test('PH1 phone: a draggable bar between the preview and the settings; tap folds them; kept on this device', async () => {
    // src/phone-split.js (Fred 2026-12-23: the preview gets the phone's screen, "can we make it draggable"). The test
    // window (760 x 900) is the stacked layout.
    await loadPhoto(120, 80, 'quad');
    await ev(`document.getElementById('in-model').value = 'texture'; __t.click('btn-analyze')`);
    await waitFor(`__t.hasMap()`, 'texture height map');
    const geo = () => ev(`(() => { const m = document.querySelector('main').getBoundingClientRect(), h = document.getElementById('split-handle').getBoundingClientRect(),
      a = document.querySelector('main > aside'), s = document.getElementById('stage').getBoundingClientRect();
      return { main: m.height, top: m.top, bottom: m.bottom, handle: h.height, hy: h.top + h.height / 2, aside: a.offsetParent ? a.getBoundingClientRect().height : 0, stage: s.height,
        stored: localStorage.getItem('hm-phone-split') }; })()`);
    const mouse = async (type, y, buttons) => S('Input.dispatchMouseEvent', { type, x: 380, y, button: 'left', buttons, clickCount: 1 });
    const dragTo = async (y) => { const g = await geo(); await mouse('mouseMoved', g.hy, 0); await mouse('mousePressed', g.hy, 1);
      for (let i = 1; i <= 6; i++) await mouse('mouseMoved', g.hy + (y - g.hy) * i / 6, 1);
      await mouse('mouseReleased', y, 0); await frame(); };
    const tap = async () => { const g = await geo(); await mouse('mouseMoved', g.hy, 0); await mouse('mousePressed', g.hy, 1); await mouse('mouseReleased', g.hy, 0); await frame(); };
    let g = await geo();
    eq([g.handle, Math.abs(g.aside - 0.4 * g.main) <= 2, g.stage > g.aside], [28, true, true], `the bar shows; the settings take 40 %, the preview the rest ${JSON.stringify(g)}`);
    await dragTo(g.bottom - 0.6 * g.main - 14);
    g = await geo();
    eq([Math.abs(g.aside - 0.6 * g.main) <= 4, Math.abs(Number(g.stored) - 0.6) <= 0.01], [true, true], `dragged up: the settings take 60 %, kept ${JSON.stringify(g)}`);
    await dragTo(g.top + 10);
    g = await geo();
    eq(g.stage >= 140, true, `the preview always keeps 140 px ${JSON.stringify(g)}`);
    await dragTo(g.bottom - 0.3 * g.main - 14);
    const opened = (await geo()).aside;
    await tap();
    g = await geo();
    eq([g.aside, g.stored, Math.round(g.stage + g.handle) === Math.round(g.main)], [0, '0', true], 'a tap folds the settings: the preview takes all but the bar');
    await tap();
    eq(Math.abs((await geo()).aside - opened) <= 1, true, 'a second tap brings them back at their height');
    await dragTo((await geo()).bottom - 4);
    g = await geo();
    eq([g.aside, g.stored], [0, '0'], 'dragged to the bottom: folded');
    await S('Page.reload', {});
    await waitFor(`document.readyState === 'complete' && !!document.getElementById('btn-rotate')`, 'page load');
    await frame();
    eq([(await geo()).aside, await ev(`document.getElementById('split-handle').getAttribute('aria-expanded')`)], [0, 'false'], 'folded is kept on this device after a reload');
    await ev(`document.getElementById('split-handle').focus()`);
    await S('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }); await S('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await frame();
    eq((await geo()).aside > 0, true, 'Enter on the bar unfolds them');
    try {
      await S('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }); await frame();
      g = await geo();
      eq([g.handle, g.aside === g.main], [0, true], 'side by side (PC): no bar, the settings column is full height');
    } finally {
      await S('Emulation.setDeviceMetricsOverride', { width: 760, height: 900, deviceScaleFactor: 1, mobile: false });
    }
  });

  // ESP board (src/esp-panel.js), driven through the fake board installed above.
  const espReady = () => waitFor(`!!window.__esp && !!document.querySelector('#esp-connect .esp-connect')`, 'ESP board module');
  const toHeightmap = async () => {
    await loadPhoto(120, 80, 'quad');
    await ev(`document.getElementById('in-model').value = 'texture'; __t.click('btn-analyze')`);
    await waitFor(`__t.hasMap()`, 'texture height map');
    await espReady();
  };
  const linkBoard = async () => {
    const n = await ev(`__board.layouts().length`);
    await ev(`__esp.link.connectWebSocket('ws://fake-board/panel')`);
    await waitFor(`__esp.link.state === 'linked' && __board.layouts().length > ${n}`, 'linked to the fake board');
    await frame();
  };
  const pages = () => ev(`__board.layout().pages.map((p) => p.id)`);
  const drawers = () => ev(`(__board.layout().drawers ?? []).map((d) => d.id)`);
  const drawerIds = (id) => ev(`(() => { const out = []; const walk = (items) => { for (const it of items ?? []) { if (it.id) out.push(it.id); walk(it.items); } };
    walk((__board.layout().drawers ?? []).find((d) => d.id === ${JSON.stringify(id)})?.items); return out; })()`);
  const onScreen = () => ev(`(() => { const a = document.querySelector('aside'); return {
    aside: getComputedStyle(a).display !== 'none', full: document.querySelector('main').classList.contains('esp-full'),
    tabs: [...document.querySelectorAll('#tool-bar button')].filter((b) => getComputedStyle(b).display !== 'none' && ['paint', 'size', 'tune'].includes(b.dataset.tool)).map((b) => b.dataset.tool),
    placed: [...document.querySelectorAll('[data-esp-placed="device"]')].map((e) => e.id) }; })()`);

  // the Board menu's settings (client boardSettings, Fred 2026-12-23): its page rows, its mode tiles, its picture
  const menu = () => ev(`(() => { const m = document.querySelector('.esp-menu'); if (!m) return null; const svg = m.querySelector('.esp-settings-preview svg');
    return { rows: [...m.querySelectorAll('.esp-settings-type')].map((e) => e.textContent), offBoxes: m.querySelectorAll('.esp-settings-types input').length / 1,
      mode: m.querySelector('.esp-settings-tile.on')?.textContent ?? 'custom', more: !!m.querySelector('.esp-menu-more'),
      pic: svg && { phone: !!svg.querySelector(':scope > rect[height="0.7"]'), dashed: svg.querySelectorAll('[stroke-dasharray]').length } }; })()`);

  await test('ESP1 board: header button; linked, nothing moves until the user chooses; the Board menu holds the choices', async () => {
    await toHeightmap();
    await linkBoard();
    eq(await pages(), [], 'nothing on the board until the user chooses');
    eq(await onScreen(), { aside: true, full: false, tabs: ['paint', 'size', 'tune'], placed: [] }, 'every setting still on screen');
    // the first link opens the Board menu (client openMenu): the state, the modes, the pages of this step, the keys
    await waitFor(`!!document.querySelector('.esp-menu')`, 'the first link opens the Board menu');
    eq(await ev(`document.querySelector('.esp-menu-title')?.textContent`), 'Linked · Wi-Fi', 'the menu: linked over Wi-Fi');
    const m = await menu();
    eq([m.rows, m.offBoxes, m.mode, m.more], [['Size', 'Tune', 'Brush', 'Export', 'View', 'Canvas'], 12, 'Screen', false],
      'the pages (the height map chosen), an "Off the app" box for each (View and Canvas too), Screen mode, no window of our own');
    eq(await ev(`[...document.querySelectorAll('.esp-menu .esp-settings-row select')].map((s) => s.value)`), ['next', 'canvas', ''], 'BOOT: next page; PWR: Canvas / settings; nothing to swap with');
    eq(await ev(`document.activeElement === document.querySelector('.esp-menu')`), true, 'the menu holds the focus, not Disconnect (Enter must not disconnect)');
    await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
    eq(await ev(`!!document.querySelector('.esp-menu')`), false, 'Esc closes it');
    eq(await ev(`(() => { const b = document.querySelector('#esp-connect .esp-connect-button'); return !!b && b.getClientRects().length > 0; })()`), true, 'the header button shows while linked');
    await ev(`document.querySelector('#esp-connect .esp-connect-button').click()`);
    await waitFor(`!!document.querySelector('.esp-menu')`, 'the header button opens the Board menu');
    await ev(`[...document.querySelectorAll('.esp-menu .esp-settings-tile')].find((b) => b.textContent === 'Settings').click()`);
    await waitFor(`JSON.stringify(__board.layout().pages.map((p) => p.id)) === '["size","tune","brush","export"]'`, 'one tap: the settings on the board');
    eq([(await menu()).mode, (await onScreen()).full], ['Settings', true], 'Settings mode: the preview takes the whole window');
    await ev(`[...document.querySelectorAll('.esp-menu .esp-settings-tile')].find((b) => b.textContent === 'Screen').click()`);
    await waitFor(`__board.layout().pages.length === 0`, 'Screen: nothing on the board');
    await ev(`__esp.link.closeMenu()`);
    await ev(`__esp.link.disconnect()`);
    await linkBoard();
    await new Promise((r) => setTimeout(r, 300));
    eq(await ev(`!!document.querySelector('.esp-menu')`), false, 'the menu opens by itself on the first link only');
  });

  await test('ESP2 Tune on the board: leaves the screen; a drag is one undo step; changes made on the screen go back to the board', async () => {
    await toHeightmap();
    await ev(`__esp.link.setPlacement('tune', 'device')`);
    await linkBoard();
    eq(await pages(), ['tune'], 'Tune is on the board');
    eq(await ev(`!!document.querySelector('.esp-menu')`), false, 'a switch already on Board: the first link opens no menu');
    // the Board menu opened and closed must leave both directions working (3705a71 lost every widget: nothing went either way)
    await ev(`__esp.link.openMenu()`); await frame(); await ev(`__esp.link.closeMenu()`);
    const ids = await ev(`__board.ids('tune')`);
    for (const id of ['in-rot-x', 'in-rot-y', 'btn-rot-reset', 'in-smooth', 'in-detail', 'tune.undo']) if (!ids.includes(id)) throw new Error(`no ${id} on the board page: ${ids}`);
    eq(await onScreen(), { aside: true, full: false, tabs: ['paint', 'size'], placed: ['pane-tune'] }, 'Tune left the screen, its tool too');
    eq(await ev(`__board.value('in-smooth')`), 1, 'the board shows Smoothing');
    const sentBefore = await ev(`__board.rx.length`);
    await ev(`__board.event('in-smooth', 'value', { value: 3, final: false })`);
    await waitFor(`document.getElementById('in-smooth').value === '3' && document.getElementById('val-smooth').textContent === '3'`, 'dragging from the board moves the slider');
    await ev(`__board.event('in-smooth', 'value', { value: 4, final: true })`);
    await waitFor(`document.getElementById('in-smooth').value === '4'`, 'released on the board');
    await frame();
    // a drag is not sent back: over Bluetooth late echoes landed after newer values and the slider jumped back (Pixel, 2026-12-21)
    eq(await ev(`__board.rx.slice(${sentBefore}).filter((m) => m.t === 'set' && 'in-smooth' in m.values && (typeof m.values['in-smooth'] !== 'object' || 'value' in m.values['in-smooth'])).length`), 0, 'no echo of the drag to the board');
    eq(await ev(`__board.value('in-smooth')`), 4, 'the board keeps what it showed');
    await ev(`__t.click('btn-undo')`); await frame();
    eq(await ev(`document.getElementById('in-smooth').value`), '1', 'one undo goes back to before the drag (one step)');
    await waitFor(`__board.value('in-smooth') === 1`, 'the undo shows on the board');
    await ev(`__t.setSlider('in-rot-y', 5)`);
    await waitFor(`__board.value('in-rot-y') === 5`, 'a change on the screen shows on the board');
    await ev(`__t.setSlider('in-rot-x', 6)`);
    await ev(`__board.event('btn-rot-reset', 'tap')`);
    await waitFor(`document.getElementById('in-rot-x').value === '0'`, 'a board button runs the same button as the screen');
  });

  await test('ESP3 all to the board: the preview takes the whole window; pages follow the step; disconnect brings everything back', async () => {
    await toHeightmap();
    await linkBoard();
    await ev(`__esp.link.closeMenu(); __esp.tab.setMode('all')`);
    await waitFor(`document.querySelector('main').classList.contains('esp-full')`, 'whole window');
    eq(await pages(), ['size', 'tune', 'brush', 'export'], 'the pages (the height map chosen)');
    eq(await drawers(), ['drawer.view'], 'View is a drawer on every page (other pages are there)');
    eq((await onScreen()).aside, false, 'no side panel');
    eq(await ev(`['view-switch', 'light-ctl'].map((id) => document.getElementById(id).hasAttribute('data-esp-away'))`), [true, true],
      'View off the app (All): the view switch and the light leave the screen');
    // the menu's layout picture (client layoutPicture): the settings column dashed while all of this step's pages left
    // the screen (one block for the tabbed column), an upright narrow window drawn as a phone; it follows the boxes
    await ev(`__esp.link.openMenu()`); await frame();
    eq((await menu()).pic, { phone: true, dashed: 1 }, 'the picture: the settings column gone (dashed); an upright narrow window is a phone');
    await ev(`__esp.link.setPlacement('size', 'screen')`); await frame();
    eq([(await menu()).pic, (await menu()).mode], [{ phone: true, dashed: 0 }, 'custom'], 'Size back on screen: the column stays; the mode is Custom');
    await ev(`__esp.link.setPlacement('size', 'device')`); await frame();
    eq([(await menu()).pic, (await menu()).mode], [{ phone: true, dashed: 1 }, 'All'], 'and back: All again');
    await ev(`__esp.link.closeMenu()`);
    eq(await ev(`Math.round(document.getElementById('stage').getBoundingClientRect().width) === innerWidth`), true, 'the preview is as wide as the window');
    eq(await ev(`__board.layouts().every((m) => m.bytes < 15360)`), true, 'each layout fits the board over Wi-Fi too (15360 bytes)');
    await ev(`__board.event('tool-paint', 'tap')`);
    await waitFor(`document.querySelector('#tool-bar [data-tool="paint"]').getAttribute('aria-pressed') === 'true'`, 'a brush tool from the board');
    await waitFor(`__board.values()['tool-paint']?.lit === true`, 'the board lights it');
    eq(await ev(`__board.layout().pages.find((p) => p.id === 'brush').header`), 'Brush', 'the brush page: Brush (no steps)');
    await waitFor(`__board.value('brush-dir') === 'raise' && __board.value('brush-profile') === 'soft2'`, 'Height\'s switch and the profile on the board');
    await ev(`__board.event('brush-dir', 'value', { value: 'lower', final: true })`);
    await waitFor(`document.querySelector('#brush-dir [data-mode="lower"]').getAttribute('aria-pressed') === 'true'`, 'Lower from the board');
    eq(await ev(`__board.values()['brush-profile'].options.map((o) => o.label).join()`), 'Linear,Dome,Soft 1,Soft 2,Soft 3,Spike,Plateau,Ring,Custom', 'the 9 shapes on the board');
    await ev(`__board.event('brush-profile', 'value', { value: 'dome', final: true })`);
    await waitFor(`document.querySelector('#brush-profile [data-mode="dome"]').getAttribute('aria-pressed') === 'true' && /Dome/.test(document.getElementById('brush-profile-chip').textContent)`, 'Dome from the board: the chip says so');
    await ev(`__t.choose('photo')`);
    await waitFor(`JSON.stringify(__board.layout().pages.map((p) => p.id)) === '["photo","size","tune","brush","export"]'`, 'the photo chosen: its own page joins the others');
    await ev(`__esp.link.openMenu()`); await frame();
    eq((await menu()).rows, ['Photo', 'Size', 'Tune', 'Brush', 'Export', 'View', 'Canvas'], 'the menu offers the Photo page too');
    await ev(`__esp.link.closeMenu()`);
    eq(await drawers(), ['drawer.view'], 'the View drawer still');
    eq((await onScreen()).full, true, 'still the whole window');
    await ev(`__esp.link.disconnect()`);
    await waitFor(`!document.querySelector('main').classList.contains('esp-full')`, 'side panel back');
    eq(await ev(`[document.querySelectorAll('[data-esp-placed="device"]').length, document.querySelectorAll('[data-esp-away]').length, __t.shown('tool-bar')]`), [0, 0, true], 'every setting back on screen');
  });

  await test('ESP4 board text is the page text as is (the board maps signs since 0.37); icon-only header button on a phone, the header still fits', async () => {
    await toHeightmap();
    await linkBoard();
    await ev(`__esp.link.closeMenu(); __esp.tab.setMode('settings')`);
    await waitFor(`__board.layout().pages.length === 4`, 'all pages');
    await ev(`document.getElementById('in-unit').value = 'in'; document.getElementById('in-unit').dispatchEvent(new Event('change'))`);
    await waitFor(`__board.values()['in-width']?.unit === 'in'`, 'the width follows the unit, with no new layout');
    await ev(`__t.choose('photo')`);
    await ev(`(() => { const m = document.getElementById('in-model'); m.value = 'small'; m.dispatchEvent(new Event('change')); })()`); // AI depth: High detail applies
    await ev(`(() => { const s = document.getElementById('in-hi-detail'); s.value = '2'; s.dispatchEvent(new Event('input')); })()`);
    await waitFor(`__board.value('hi-detail-note')?.includes('3× =')`, 'the High detail note on the board');
    eq(await ev(`__board.value('hi-detail-note') === document.getElementById('hi-detail-note').textContent.replace(/\\s+/g, ' ').trim()`), true, 'the note as the page has it');
    eq(await ev(`__board.value('hi-detail-note').includes('3× =')`), true, 'its × kept (no ASCII copy)');
    try {
      await S('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
      await frame();
      eq(await ev(`[!!document.querySelector('#esp-connect .esp-connect-icon'), document.documentElement.scrollWidth <= document.documentElement.clientWidth]`), [true, true], 'board icon only, no sideways overflow');
    } finally {
      await S('Emulation.setDeviceMetricsOverride', { width: 760, height: 900, deviceScaleFactor: 1, mobile: false });
    }
  });

  await test('ESP5 View page: the step and 2D / 3D from the board, the 3D light both ways', async () => {
    await toHeightmap();
    await ev(`__esp.link.setPlacement('view', 'device')`);
    await linkBoard();
    eq([await pages(), await drawers()], [['view'], []], 'View alone on the board: its own page, no drawer');
    eq(await onScreen(), { aside: true, full: false, tabs: ['paint', 'size', 'tune'], placed: [] }, 'the screen keeps its settings (View has no panel there)');
    const viewAway = () => ev(`['view-switch', 'light-ctl'].map((id) => document.getElementById(id).hasAttribute('data-esp-away'))`);
    eq(await viewAway(), [true, true], 'View off the app (Fred, 2026-12-23: "hide them"): the view switch and the light leave the screen');
    await ev(`__esp.tab.set({ offSite: [] })`);
    await waitFor(`!document.getElementById('view-switch').hasAttribute('data-esp-away')`, 'View on the board only: its buttons back on the screen');
    eq([await viewAway(), await pages()], [[false, false], ['view']], 'on the board and on the screen');
    eq(await ev(`__board.value('view.mode')`), '2d', 'the board shows the view');
    eq(await ev(`__board.values()['view.mode'].options.map((o) => [o.id, o.enabled !== false])`), [['2d', true], ['3d', true], ['split', false]], 'Split greyed where the screen has no Split (narrow window)');
    eq(await ev(`__board.ids('view').includes('light.az')`), false, 'no light controls in 2D');
    await ev(`__board.event('view.mode', 'value', { value: '3d', final: true })`);
    await waitFor(`__t.shown('view-3d') && __board.ids('view').includes('light.az')`, '3D view, its light on the board');
    await ev(`__board.event('light.az', 'value', { value: 90, final: false })`);
    await waitFor(`document.getElementById('light-ctl').dataset.az === '90.0' && document.getElementById('light-ctl').dataset.mode === 'custom'`, 'the board turns the light (an aimed light)');
    await ev(`__board.event('light.el', 'value', { value: 30, final: true })`);
    await waitFor(`document.getElementById('light-ctl').dataset.el === '30.0' && document.getElementById('light-ctl').dataset.az === '90.0'`, 'the board raises the light, its direction kept');
    eq(await ev(`__board.values()['btn-light']?.label`), 'Light: Aimed (next)', 'the board\'s light button names the light');
    await ev(`__board.event('btn-light', 'tap')`);
    await waitFor(`document.getElementById('light-ctl').dataset.mode === 'normal'`, 'the board\'s button: the next light (Normal)');
    await ev(`document.getElementById('btn-light').click()`);
    await waitFor(`__board.value('light.az') === 180 && __board.value('light.el') === 12`, 'Low light on the screen shows on the board');
  });

  await test('ESP6 View drawer: with another page on the board, View slides out from every page; alone again, a page', async () => {
    await toHeightmap();
    await ev(`__esp.link.setPlacement('view', 'device'); __esp.link.setPlacement('tune', 'device')`);
    await linkBoard();
    eq([await pages(), await drawers()], [['tune'], ['drawer.view']], 'Tune a page, View its drawer');
    const d = await ev(`(({ edge, at, reserve, icon, label }) => ({ edge, at, reserve, icon: typeof icon, label }))(__board.layout().drawers[0])`);
    eq(d, { edge: 'bottom', at: 1, reserve: true, icon: 'string', label: 'View' }, 'the tab: bottom edge at the right, its strip kept free, the eye icon and View');
    eq(await drawerIds('drawer.view'), ['view.mode'], 'the view in the drawer (no light in 2D, no undo: the page has it)');
    await ev(`__board.event('view.mode', 'value', { value: '3d', final: true })`);
    await waitFor(`__t.shown('view-3d')`, '3D from the drawer');
    await waitFor(`__board.layout().drawers?.[0]?.items.some((it) => it.title === '3D light')`, 'the light joins the drawer');
    await ev(`__board.event('light.az', 'value', { value: 90, final: true })`);
    await waitFor(`document.getElementById('light-ctl').dataset.az === '90.0'`, 'the drawer turns the light');
    await ev(`__esp.link.setPlacement('tune', 'screen')`);
    await waitFor(`!(__board.layout().drawers ?? []).length && __board.layout().pages.map((p) => p.id).join() === 'view'`, 'View alone again: a page, no drawer');
    await ev(`__esp.link.setPlacement('view', 'screen'); __esp.link.setPlacement('size', 'device')`);
    await waitFor(`__board.layout().pages.map((p) => p.id).join() === 'size'`, 'Size on the board');
    eq(await drawers(), [], 'View on the screen: no drawer (nothing goes to the board unless its switch says so)');
  });

  await test('ESP7 3D on the board: PWR flips between the relief and the settings; the relief goes once still, never twice', async () => {
    await toHeightmap();
    await ev(`document.querySelector('#view-switch [data-mode="3d"]').click()`); // the Canvas follows the screen's 2D / 3D
    await ev(`__esp.link.setPlacement('tune', 'device')`);
    await linkBoard();
    eq(await pages(), ['tune'], 'Tune on the board');
    eq(await ev(`__board.layout().pages[0].items.filter((it) => it.type === 'key').map(({ id, key }) => [id, key])`), [['esp.key2', 2]], 'PWR (key 2) on the page (link.keys)');
    eq(await ev(`__board.maps().length`), 0, 'no relief sent while the board shows settings');
    await ev(`__board.event('esp.key2', 'press')`);
    await waitFor(`__board.layout().pages.map((p) => p.id).join() === '3d'`, 'PWR: the relief alone on the board');
    eq(await ev(`(({ type, id, fill, yaw, pitch, zoom }) => ({ type, id, fill, yaw, pitch, zoom }))(__board.layout().pages[0].items[0])`),
      { type: 'model', id: 'relief', fill: true, yaw: -17, pitch: 12, zoom: 1 }, 'the model widget, standing in a three-quarter turn');
    eq(await onScreen(), { aside: true, full: false, tabs: ['paint', 'size', 'tune'], placed: [] }, 'every setting back on the screen');
    // a height map (Fred: "les maps de hauteur au lieu d'un modele 3D"), never a mesh: the STL's grid (the test photo is
    // 120 x 80, under the 160 points that would send a quick 128-point map first), its size in mm, the base under it
    await waitFor(`__board.maps().some((m) => !m.key.endsWith('~'))`, 'the relief goes to the board as a height map');
    const heads = await ev(`__board.maps().map(({ id, key, w, h, bits, size, base, walls }) => ({ id, key, w, h, bits, size, base, walls }))`);
    const width = Number(await ev(`document.getElementById('in-width').value`));
    if (heads.length !== 1 || heads[0].id !== 'relief' || !/^hm-/.test(heads[0].key) || heads[0].w !== 120 || heads[0].h !== 80 || heads[0].bits !== 16
      || heads[0].base !== 0 || heads[0].walls !== undefined || Math.abs(heads[0].size[0] - width) > 1e-6 || !(heads[0].size[2] > 0))
      throw new Error(`relief map heads: ${JSON.stringify(heads)} (width ${width})`);
    eq(await ev(`__board.meshes().length`), 0, 'no mesh: the board builds the 3D from the map');
    const keys = () => ev(`[...new Set(__board.maps().map((m) => m.key.replace(/~$/, '')))]`);
    await ev(`__t.setSlider('in-brush', 30)`);
    await new Promise((r) => setTimeout(r, 1200));
    eq((await keys()).length, 1, 'a change that leaves the relief as it is sends nothing');
    // a drag on the board, zoomed in (the board makes its own zoom level from the map): the next relief still goes
    for (const [yaw, final] of [[-27, false], [-47, false], [-57, true]]) await ev(`__board.event('relief', 'pose', { yaw: ${yaw}, pitch: 12, zoom: 4.177, x: 0, y: 0, final: ${final} })`);
    await new Promise((r) => setTimeout(r, 600));
    await ev(`__t.setCurve([[0, 0], [0.5, 0.8], [1, 1]])`);
    await waitFor(`new Set(__board.maps().map((m) => m.key.replace(/~$/, ''))).size === 2`, 'a new relief once the slider is still');
    // cut-outs (Holes): the map says where there is no material (0.92); a whole slab: no mask
    const lastHead = () => ev(`(({ base, mask }) => ({ base, mask }))(__board.maps().at(-1))`);
    await ev(`(() => { const b = document.getElementById('in-base'); b.value = '2'; b.dispatchEvent(new Event('input')); b.dispatchEvent(new Event('change')); })()`);
    await waitFor(`__board.maps().at(-1).base === 2`, 'base 2 on the board');
    eq(await lastHead(), { base: 2 }, 'base 2, Holes off: the whole slab, no mask');
    await ev(`__t.setCurve([[0.6, 0], [1, 1]])`); await ev(`__t.click('in-holes')`);
    await waitFor(`__board.maps().at(-1).mask === true`, 'Holes: the cut-outs go as a mask');
    await ev(`__board.event('esp.key2', 'press')`);
    await waitFor(`__board.layout().pages.map((p) => p.id).join() === 'tune'`, 'PWR again: the settings back on the board');
    eq((await onScreen()).placed, ['pane-tune'], 'Tune left the screen again');
    // the Canvas "Off the app" (Fred, 2026-12-23: "off the app means setting take all space"): the preview leaves the
    // screen and the settings take it all; PWR brings the preview back, and the choice comes back with the next flip
    await ev(`__board.event('esp.key2', 'press')`);
    await waitFor(`__board.layout().pages.map((p) => p.id).join() === '3d'`, 'the relief');
    const canvasOff = () => ev(`(() => { const m = document.querySelector('main'), a = document.querySelector('aside');
      return [m.classList.contains('esp-canvas-off'), getComputedStyle(document.getElementById('stage')).display === 'none',
        getComputedStyle(a).display !== 'none' && a.getBoundingClientRect().height + document.getElementById('tool-bar').getBoundingClientRect().height >= m.getBoundingClientRect().height - 1]; })()`); // the toolbar and the settings
    eq(await canvasOff(), [false, false, false], 'the Canvas on the board only: the preview stays on the screen');
    await ev(`__esp.link.openMenu()`); await frame();
    eq([(await menu()).pic.dashed, await ev(`document.querySelectorAll('.esp-menu .esp-settings-preview .esp-pic-page[opacity="1"]').length`)], [0, 1],
      'the picture: nothing dashed (Tune is back on the screen), one page on the board');
    await ev(`__esp.link.closeMenu()`);
    await ev(`__esp.tab.set({ offSite: [...__esp.tab.state.offSite, '3d'] })`);
    await waitFor(`document.querySelector('main').classList.contains('esp-canvas-off')`, 'the Canvas off the app');
    eq(await canvasOff(), [true, true, true], 'the preview leaves the screen, the settings take the whole window');
    await ev(`__esp.link.openMenu()`); await frame();
    eq((await menu()).pic.dashed, 1, 'the picture: only the preview dashed (Tune steps aside, back on the screen: client aside)');
    await ev(`__esp.link.closeMenu()`);
    eq((await onScreen()).tabs, ['paint', 'size', 'tune'], 'every setting there (the board shows the relief alone)');
    await ev(`__board.event('esp.key2', 'press')`);
    await waitFor(`__board.layout().pages.map((p) => p.id).join() === 'tune'`, 'PWR: the settings on the board');
    eq((await canvasOff())[0], false, 'the preview back on the screen');
    await ev(`__board.event('esp.key2', 'press')`);
    await waitFor(`__board.layout().pages.map((p) => p.id).join() === '3d' && document.querySelector('main').classList.contains('esp-canvas-off')`, 'PWR again: the relief, the preview off the screen again (kept)');
    await ev(`__esp.tab.set({ offSite: __esp.tab.state.offSite.filter((id) => id !== '3d') })`);
    await waitFor(`!document.querySelector('main').classList.contains('esp-canvas-off')`, 'the preview back');
    // with no settings on the board, PWR keeps the relief (else the board would be left empty, and no PWR to come back)
    await ev(`__esp.link.setPlacement('tune', 'screen')`);
    await frame();
    await ev(`__board.event('esp.key2', 'press')`);
    await new Promise((r) => setTimeout(r, 300));
    eq(await pages(), ['3d'], 'PWR with nothing else on the board: the relief stays');
    // no steps: the photo chosen, the Canvas stays and PWR still flips (to the settings, now with Brush)
    await ev(`__esp.link.setPlacement('brush', 'device')`);
    await ev(`__t.choose('photo')`);
    await waitFor(`__t.onPhoto() && __board.layout().pages.map((p) => p.id).join() === '3d'`, 'the photo chosen: the Canvas stays on the board');
    await ev(`__board.event('esp.key2', 'press')`);
    await waitFor(`__board.layout().pages.map((p) => p.id).join() === 'brush'`, 'PWR: the settings (Brush)');
  });

  await test('ESP8 the Board | Screen switches set before the Board menu carry over once: on the board, off the screen only where they were', async () => {
    // as the ESP board window left them (client storage, espPanel.<app>.place.<page>): Tune, View and 3D on Board
    await ev(`for (const id of ['tune', 'view', '3d']) localStorage.setItem('espPanel.heightmap-studio.place.' + id, 'device')`);
    await S('Page.reload', {});
    await waitFor(`document.readyState === 'complete' && !!window.__esp?.tab`, 'page load');
    eq(await ev(`(({ board, offSite }) => ({ board, offSite }))(__esp.tab.state)`), { board: ['tune', 'view', '3d'], offSite: ['tune'] },
      'Tune on the board and off the screen; View and the Canvas on the board, still on the screen (they left nothing before)');
    await toHeightmap();
    await linkBoard();
    eq(await pages(), ['3d'], 'the Canvas was on: the board shows the relief alone');
    eq((await onScreen()).tabs, ['paint', 'size', 'tune'], 'every setting on the screen meanwhile');
    await ev(`__board.event('esp.key2', 'press')`);
    await waitFor(`__board.layout().pages.map((p) => p.id).join() === 'tune'`, 'PWR: Tune on the board (View its drawer)');
    eq([await drawers(), (await onScreen()).tabs], [['drawer.view'], ['paint', 'size']], 'Tune left the screen, View is the drawer');
  });

  await test('ESP9 the Canvas follows the 2D / 3D switch: the flat map as a picture in 2D, the relief in 3D, each sent once', async () => {
    await toHeightmap();
    await ev(`__esp.link.setPlacement('tune', 'device')`);
    await linkBoard();
    eq(await ev(`document.querySelector('#view-switch [aria-pressed="true"]').dataset.mode`), '2d', 'the screen in 2D');
    await ev(`__board.event('esp.key2', 'press')`);
    await waitFor(`__board.layout().pages.map((p) => p.id).join() === '3d'`, 'PWR: the Canvas on the board');
    eq(await ev(`__board.layout().pages[0].items.filter((it) => it.type !== 'key').map(({ type, id, fill }) => ({ type, id, fill }))`),
      [{ type: 'image', id: 'map2d', fill: true }], 'in 2D the Canvas is the flat map (an image widget filling the page)');
    await waitFor(`__board.pictures().length === 1`, 'the 2D map goes to the board as a picture');
    eq(await ev(`[__board.pictures()[0].id, __board.pictures()[0].jpeg, __board.maps().length]`), ['map2d', true, 0], 'a JPEG of the 2D view, no height map');
    await ev(`__t.setSlider('in-brush', 30)`);
    await new Promise((r) => setTimeout(r, 1000));
    eq(await ev(`__board.pictures().length`), 1, 'a change that leaves the map as it is sends nothing');
    await ev(`__t.setCurve([[0, 0], [0.5, 0.8], [1, 1]])`);
    await waitFor(`__board.pictures().length === 2`, 'a new map once the slider is still');
    await ev(`document.querySelector('#view-switch [data-mode="3d"]').click()`);
    await waitFor(`__board.layout().pages[0].items.some((it) => it.type === 'model') && __board.maps().some((m) => !m.key.endsWith('~'))`, '3D: the relief to turn, as a height map');
    eq(await ev(`__board.pictures().length`), 2, 'no picture in 3D');
    await ev(`document.querySelector('#view-switch [data-mode="2d"]').click()`);
    await waitFor(`__board.layout().pages[0].items.some((it) => it.type === 'image') && __board.pictures().length === 3`, 'back to 2D: the map again');
  });

  const failed = results.filter(([, r]) => r === 'FAIL').length;
  if (consoleErrors.length) console.log(`page exceptions:\n  ${consoleErrors.join('\n  ')}`);
  console.log(`app.browser.test: ${results.length - failed}/${results.length} passed (root ${ROOT})`);
  return failed;
}

let code = 1;
try { code = (await main()) ? 1 : 0; } catch (err) { console.log(`ERROR ${err.stack || err.message}`); code = 1; }
await teardown();
process.exit(code);
