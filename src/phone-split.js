// src/phone-split.js — the divider between the preview and the settings when they are stacked (phone, narrow window).
// Fred, 2026-12-23: the preview should get the phone's screen ("libérer l'espace du téléphone pour qu'on voit le
// preview"), with a draggable separation. Drag the bar to give the settings more or less of the window; drag it to
// the bottom (or tap it) and they fold away, leaving only the bar; tap again to bring them back at their last height.
// The share is kept per device. Side by side (wide windows) the divider is hidden and nothing here applies.
// CSS (index.html) does the layout from --split (the settings' share of <main>, 0..1) and main.settings-min.

const KEY = 'hm-phone-split';
export const SPLIT_DEFAULT = 0.4;  // the settings' share at first: the preview gets the larger part
const MIN_OPEN = 0.12;             // below this share a release folds the settings away
const MIN_PREVIEW_PX = 140;        // the preview always keeps this much (the CSS clamps the same)
const TAP_PX = 6;                  // a press that moves less than this is a tap

export function mountPhoneSplit({ main, handle, stacked = matchMedia('(max-width: 780px)') }) {
  let open = Number(localStorage.getItem(KEY));      // the last open share (a fold keeps it for the next tap)
  if (!(open >= MIN_OPEN && open < 1)) open = SPLIT_DEFAULT;
  let folded = localStorage.getItem(KEY) === '0';

  const maxShare = () => { const h = main.clientHeight; return h > 0 ? Math.max(MIN_OPEN, (h - handle.offsetHeight - MIN_PREVIEW_PX) / h) : 0.8; };
  const apply = (share) => {
    main.style.setProperty('--split', String(share));
    main.classList.toggle('settings-min', folded);
    handle.setAttribute('aria-valuenow', String(Math.round((folded ? 0 : share) * 100)));
    handle.setAttribute('aria-expanded', String(!folded));
  };
  const save = () => localStorage.setItem(KEY, folded ? '0' : open.toFixed(3));
  const settle = (share) => {
    folded = share < MIN_OPEN;
    if (!folded) open = Math.min(share, maxShare());
    apply(open); save();
  };
  apply(open);

  let drag = null; // { id, y0, moved }
  handle.addEventListener('pointerdown', (ev) => {
    if (!stacked.matches || (ev.pointerType === 'mouse' && ev.button !== 0)) return;
    drag = { id: ev.pointerId, y0: ev.clientY, moved: false };
    handle.setPointerCapture(ev.pointerId);
    handle.classList.add('dragging');
    ev.preventDefault();
  });
  const shareAt = (y) => { const r = main.getBoundingClientRect(); return (r.bottom - y - handle.offsetHeight / 2) / r.height; };
  handle.addEventListener('pointermove', (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    if (!drag.moved && Math.abs(ev.clientY - drag.y0) < TAP_PX) return;
    drag.moved = true;
    const share = Math.max(0, Math.min(maxShare(), shareAt(ev.clientY)));
    folded = false;                                   // shown live while dragging, folded only on release
    main.classList.remove('settings-min');
    main.style.setProperty('--split', String(Math.max(share, 0.02)));
  });
  const end = (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    const { moved } = drag;
    drag = null;
    handle.classList.remove('dragging');
    if (!moved) { folded = !folded; apply(open); save(); return; }  // a tap: fold / unfold
    settle(Math.max(0, Math.min(maxShare(), shareAt(ev.clientY))));
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', (ev) => { if (drag && ev.pointerId === drag.id) { drag = null; handle.classList.remove('dragging'); apply(open); } });

  // keyboard: the separator role's keys (arrows 5 %, Home folds, End the most, Enter / Space fold or unfold)
  handle.addEventListener('keydown', (ev) => {
    const cur = folded ? 0 : open;
    const to = { ArrowUp: cur + 0.05, ArrowDown: cur - 0.05, Home: 0, End: maxShare() }[ev.key];
    if (to !== undefined) { settle(Math.max(0, to)); ev.preventDefault(); return; }
    if (ev.key === 'Enter' || ev.key === ' ') { folded = !folded; apply(open); save(); ev.preventDefault(); }
  });
  return { get share() { return folded ? 0 : open; }, fold: (f = true) => { folded = f; apply(open); save(); } };
}
