import { ask } from './api.mjs';
import { $, say } from './dom.mjs';

/**
 * The channels and the members can be made wider and narrower at their edge: with the mouse, a finger or the arrow
 * keys. A double-click brings back the usual width. How narrow and wide they can be stands in index.html, on the
 * handles. lux.css sees to it that the chat keeps enough room in small windows.
 */
const HANDLES = { channels: 'channel-width', members: 'member-width' };
const STEP = 10;

export function createColumns() {
  const wishes = {}; // name -> width in pixels, or null for the usual one
  let timer = null;

  function wish(name, width) {
    const { ariaValueMin: least, ariaValueMax: most } = $(HANDLES[name]);
    wishes[name] = width === null ? null : Math.round(Math.min(Math.max(width, Number(least)), Number(most)));
    if (width === null) document.body.style.removeProperty(`--${name}-wish`);
    else document.body.style.setProperty(`--${name}-wish`, `${wishes[name]}px`);
  }
  const widthOf = (name) => $(HANDLES[name]).parentElement.offsetWidth;
  const tellWidth = (name) => { $(HANDLES[name]).ariaValueNow = widthOf(name); };

  /** Saves the width that is really there: in a small window, a column stays narrower than you pull it. */
  function keep(name) {
    if (wishes[name] !== null && widthOf(name)) wish(name, widthOf(name)); // 0: it has just been hidden
    tellWidth(name);
    ask('settings', { widths: { ...wishes } }).catch((error) => say(error.message));
  }

  for (const [name, id] of Object.entries(HANDLES)) {
    const handle = $(id);
    const side = name === 'channels' ? 1 : -1; // which way makes it wider
    let from = null; // { x, width, moved } while you pull

    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault(); // nothing gets marked, and the message box keeps the cursor
      handle.setPointerCapture(event.pointerId);
      from = { x: event.clientX, width: widthOf(name), moved: false };
      document.body.classList.add('resizing');
    });
    handle.addEventListener('pointermove', (event) => {
      if (!from || (!from.moved && Math.abs(event.clientX - from.x) < 3)) return;
      from.moved = true;
      wish(name, from.width + (event.clientX - from.x) * side);
    });
    handle.addEventListener('lostpointercapture', () => {
      const moved = from?.moved;
      from = null;
      document.body.classList.remove('resizing');
      if (moved) keep(name);
    });
    handle.addEventListener('dblclick', () => { wish(name, null); keep(name); });
    handle.addEventListener('focus', () => tellWidth(name));
    handle.addEventListener('keydown', (event) => {
      const next = { ArrowLeft: widthOf(name) - STEP * side, ArrowRight: widthOf(name) + STEP * side, Home: 0, End: Infinity, Enter: null }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      wish(name, next);
      tellWidth(name);
      clearTimeout(timer);
      timer = setTimeout(() => keep(name), 500);
    });
  }

  return {
    /** Takes over the widths from the account file. */
    load(widths) { for (const name of Object.keys(HANDLES)) wish(name, widths?.[name] ?? null); },
  };
}
