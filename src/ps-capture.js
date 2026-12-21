// src/ps-capture.js — The Photometric 4-Light window: four shots of the same scene lit from the left, right, top and
// bottom (live camera, the phone's camera, or files), turned into a depth map by photometricStereoDepth (heightmap.js).
// It only works its own window (#ps-modal); the depth it builds goes to the app through onBuild, the only place that
// changes the app's state.
import { photometricStereoDepth } from './heightmap.js';

const $ = (id) => document.getElementById(id);

/**
 * @param {object} o
 * @param {(text: string) => void} o.setStatus  the app's status line
 * @param {(err: unknown) => string} o.errText
 * @param {(file: File, err: unknown) => string} o.decodeFailText  what to say when a picked photo can't be read
 * @param {number} o.buildSide  frames are decoded at this width, and built at this long side
 * @param {(res: {data: Float32Array, mask?: Uint8Array, W: number, H: number}) => void} o.onBuild
 * @returns {{ open: () => void, firstShotUrl: () => string | null }}  firstShotUrl: the source card's picture
 */
export function mountPsCapture({ setStatus, errText, decodeFailText, buildSide, onBuild }) {
  const psModal = $('ps-modal'), psGrid = $('ps-grid'), psBuildBtn = $('btn-ps-build');
  const psFileIn = $('ps-file-in'), psCamIn = $('ps-cam-in'), psElSlider = $('in-ps-el'), psElVal = $('val-ps-el');
  const psLiveBtn = $('btn-ps-live'), psCamWrap = $('ps-cam-wrap'), psVideo = $('ps-video'), psGhost = $('ps-ghost'), psSnapBtn = $('btn-ps-snap');
  const psLabels = ['Left Light', 'Right Light', 'Top Light', 'Bottom Light'];
  const psFrames = [null, null, null, null];
  let psActiveIdx = 0;
  let psStream = null;
  let psRequest = 0; // bumped by every start and stop: a camera that arrives for an older request is stopped at once
  let psStarting = false;

  function stopPsCamera() {
    psRequest++;
    psStarting = false;
    if (psStream) {
      for (const t of psStream.getTracks()) t.stop();
      psStream = null;
    }
    psVideo.srcObject = null;
    psCamWrap.hidden = true;
    psSnapBtn.hidden = true;
    psLiveBtn.textContent = 'Live Camera';
    renderPsSlots();
  }

  function nextPsSlot() {
    const idx = psFrames.findIndex((x) => !x);
    return idx >= 0 ? idx : 0;
  }

  function updatePsSnapUi() {
    const next = nextPsSlot();
    const done = psFrames.every(Boolean);
    psSnapBtn.textContent = done ? `Retake: ${psLabels[psActiveIdx]}` : `Capture: ${psLabels[next]}`;
    if (psFrames[0]?.url) {
      psGhost.src = psFrames[0].url;
      psGhost.hidden = false;
    } else {
      psGhost.hidden = true;
    }
  }

  function renderPsSlots() {
    psGrid.innerHTML = '';
    let count = 0;
    for (let i = 0; i < 4; i++) {
      if (psFrames[i]) count++;
      const slot = document.createElement('div');
      slot.className = 'ps-slot';
      const title = document.createElement('div');
      title.style.fontSize = '12px';
      title.textContent = psLabels[i];
      const img = document.createElement('img');
      if (psFrames[i]) img.src = psFrames[i].url;
      const row = document.createElement('div');
      row.className = 'row2';
      const bCam = document.createElement('button');
      bCam.type = 'button'; bCam.textContent = 'Camera';
      bCam.disabled = !!psStream || psStarting; // the live camera already holds the camera
      bCam.onclick = () => { psActiveIdx = i; psCamIn.click(); };
      const bFile = document.createElement('button');
      bFile.type = 'button'; bFile.textContent = 'File';
      bFile.onclick = () => { psActiveIdx = i; psFileIn.click(); };
      row.append(bCam, bFile);
      slot.append(title, img, row);
      psGrid.appendChild(slot);
    }
    psBuildBtn.disabled = count < 4;
    psBuildBtn.textContent = count < 4 ? `Build Heightmap (${count}/4)` : 'Build Heightmap';
    updatePsSnapUi();
  }

  psLiveBtn.addEventListener('click', async () => {
    if (psStream) { stopPsCamera(); return; }
    if (psStarting) return; // a double tap must not open a second stream
    const req = ++psRequest;
    psStarting = true;
    psLiveBtn.textContent = 'Starting…';
    renderPsSlots();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 960 } }, audio: false });
    } catch (err) {
      if (req === psRequest) {
        stopPsCamera();
        setStatus(`Camera unavailable: ${errText(err)}`);
      }
      return;
    }
    if (req !== psRequest || psModal.hidden || document.hidden) {
      // The modal was closed (or the page hidden) while the permission prompt was open.
      for (const t of stream.getTracks()) t.stop();
      return;
    }
    psStarting = false;
    psStream = stream;
    for (const t of stream.getTracks()) {
      t.addEventListener('ended', () => {
        if (psStream !== stream) return;
        stopPsCamera();
        setStatus('The camera stopped (unplugged, or taken by another app).');
      });
    }
    psVideo.srcObject = stream;
    psCamWrap.hidden = false;
    psSnapBtn.hidden = false;
    psLiveBtn.textContent = 'Stop Camera';
    renderPsSlots();
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopPsCamera(); });
  window.addEventListener('pagehide', stopPsCamera);

  const decodePsFrame = (src) => createImageBitmap(src, { resizeWidth: buildSide, resizeQuality: 'high' });
  const jpegBlob = (canvas) => new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('JPEG encoding failed'))), 'image/jpeg', 0.92);
  });

  psSnapBtn.addEventListener('click', async () => {
    if (!psStream || !psVideo.videoWidth) return;
    const idx = psFrames.every(Boolean) ? psActiveIdx : nextPsSlot();
    const c = document.createElement('canvas');
    c.width = psVideo.videoWidth; c.height = psVideo.videoHeight;
    c.getContext('2d').drawImage(psVideo, 0, 0);
    let blob, bmp;
    try {
      blob = await jpegBlob(c);
      bmp = await decodePsFrame(blob);
    } catch (err) {
      setStatus(`Could not capture the frame: ${errText(err)}`);
      return;
    }
    if (psFrames[idx]?.url) URL.revokeObjectURL(psFrames[idx].url);
    if (psFrames[idx]?.bmp?.close) psFrames[idx].bmp.close();
    psFrames[idx] = { bmp, url: URL.createObjectURL(blob) };
    psActiveIdx = (idx + 1) % 4;
    renderPsSlots();
  });

  const onPsPick = async (input) => {
    const f = input.files && input.files[0];
    input.value = '';
    if (!f) return;
    let bmp;
    try {
      bmp = await decodePsFrame(f);
    } catch (err) {
      setStatus(decodeFailText(f, err));
      return;
    }
    if (psFrames[psActiveIdx]?.url) URL.revokeObjectURL(psFrames[psActiveIdx].url);
    if (psFrames[psActiveIdx]?.bmp?.close) psFrames[psActiveIdx].bmp.close();
    psFrames[psActiveIdx] = { bmp, url: URL.createObjectURL(f) };
    renderPsSlots();
  };

  psFileIn.addEventListener('change', () => onPsPick(psFileIn));
  psCamIn.addEventListener('change', () => onPsPick(psCamIn));
  psElSlider.addEventListener('input', () => { psElVal.textContent = `${psElSlider.value}°`; });

  const open = () => { renderPsSlots(); psModal.hidden = false; };
  for (const b of [$('btn-ps-empty'), $('btn-ps-open')]) b.addEventListener('click', open);
  $('btn-ps-close').addEventListener('click', () => { stopPsCamera(); psModal.hidden = true; });

  psBuildBtn.addEventListener('click', () => {
    if (psFrames.some((x) => !x)) return;
    stopPsCamera();
    const ref = psFrames[0].bmp;
    const scale = Math.min(1, buildSide / Math.max(ref.width, ref.height));
    const W = Math.max(32, Math.round(ref.width * scale));
    const H = Math.max(32, Math.round(ref.height * scale));
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const ctx = c.getContext('2d');
    const rgbaList = psFrames.map(({ bmp }) => {
      ctx.clearRect(0, 0, W, H);
      ctx.drawImage(bmp, 0, 0, W, H);
      return ctx.getImageData(0, 0, W, H).data;
    });
    const res = photometricStereoDepth(rgbaList, W, H, Number(psElSlider.value) || 45);
    psModal.hidden = true;
    onBuild(res);
  });
  return { open, firstShotUrl: () => psFrames[0]?.url ?? null };
}
