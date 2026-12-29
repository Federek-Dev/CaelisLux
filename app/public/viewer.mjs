import { $, setText } from './dom.mjs';
import { copyPicture } from './pictures.mjs';

/**
 * Shows a picture large. The arrow keys go to the others in the channel.
 *
 * Shift and the wheel make it larger or smaller, around the pointer, and a click does it in one step. Who holds the mouse button
 * gets a magnifying glass: the wheel then changes its size, and with Shift how much it magnifies. Ctrl does the same as Shift,
 * because that's how the browser reports a pinch on a touchpad.
 */

const HOLD = 160; // ms until a click has become holding
const STILL = 4; // pixels that the hand may move in a click
const STEP = 0.0018; // how much one pixel of the wheel changes. A usual notch has 100, that's a fifth
const LENS = { least: 100, most: 640 }; // pixels
const POWER = { least: 1.25, most: 12 };
const WIDEST = 16_000; // pixels of a picture on the page

const viewer = $('viewer');
const stage = $('viewer-stage');
const picture = $('viewer-image');
const glass = $('viewer-lens');
const inside = $('viewer-lens-image');
let list = [];
let place = 0;
let save = null;
let zoom = 1; // compared to how it fits into the window
// The magnifying glass. How large and strong it is stays until CaelisLux ends.
let [size, power] = [240, 2];
let hold = null; // the mouse button is down: { x, y, id, timer, on }
let held = false; // and it wasn't a click

const between = (value, least, most) => Math.min(most, Math.max(least, value));

// ---- The size of the picture ----

/** How large it is on the page when it fits, compared to its real size. */
function fit() {
  const { width, height } = stage.getBoundingClientRect();
  const { paddingTop, paddingBottom, paddingLeft, paddingRight } = getComputedStyle(stage);
  return Math.min(1, (width - parseFloat(paddingLeft) - parseFloat(paddingRight)) / picture.naturalWidth, (height - parseFloat(paddingTop) - parseFloat(paddingBottom)) / picture.naturalHeight);
}
function draw() {
  const large = zoom > 1;
  stage.classList.toggle('actual', large);
  const known = picture.naturalWidth > 0;
  const now = known ? fit() * zoom : 1;
  picture.style.width = large ? `${picture.naturalWidth * now}px` : '';
  picture.style.height = large ? `${picture.naturalHeight * now}px` : '';
  setText($('viewer-zoom'), known ? `${Math.round(now * 100)}%` : '');
  $('viewer-zoom').setAttribute('aria-pressed', String(large));
  $('viewer-zoom').ariaLabel = $('viewer-zoom').title = large ? 'Fit into the window' : 'Zoom in';
}
/** `at`: what stays where it is, as a place in the window. Without it, that's the middle. */
function setZoom(wanted, at = null) {
  if (!picture.naturalWidth) return;
  const one = fit();
  const most = Math.max(1, Math.min(Math.max(8, 4 / one), WIDEST / (Math.max(picture.naturalWidth, picture.naturalHeight) * one)));
  const next = between(wanted, 1, most);
  if (next === zoom) return;
  const box = stage.getBoundingClientRect();
  const { x, y } = at ?? { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  const before = picture.getBoundingClientRect();
  const [across, down] = [(x - before.left) / before.width, (y - before.top) / before.height].map((part) => between(part, 0, 1));
  zoom = next < 1.01 ? 1 : next;
  draw();
  const after = picture.getBoundingClientRect();
  stage.scrollLeft += after.left + across * after.width - x;
  stage.scrollTop += after.top + down * after.height - y;
}
/** In one step: to its real size or at least twice as large, and back. */
const toggleZoom = (at) => setZoom(zoom > 1 ? 1 : Math.max(2, 1 / fit()), at);

// ---- The magnifying glass ----

const TIPS = { rest: 'Shift + scroll to zoom. Hold the mouse button for a magnifying glass.', glass: 'Scroll down for a larger glass, Shift + scroll up for a stronger one.' };

function drawGlass() {
  const on = Boolean(hold?.on);
  glass.hidden = !on;
  viewer.classList.toggle('with-lens', on);
  setText($('viewer-tip'), on ? TIPS.glass : TIPS.rest);
  if (!on) return;
  const wide = Math.min(size, innerWidth * 0.9, innerHeight * 0.9);
  const { left, top, width, height } = picture.getBoundingClientRect();
  Object.assign(glass.style, { width: `${wide}px`, height: `${wide}px`, left: `${hold.x - wide / 2}px`, top: `${hold.y - wide / 2}px` });
  Object.assign(inside.style, { width: `${width * power}px`, height: `${height * power}px`, transform: `translate(${wide / 2 - (hold.x - left) * power}px, ${wide / 2 - (hold.y - top) * power}px)` });
  setText($('viewer-lens-power'), `${power.toFixed(1)}×`);
}
function showGlass() {
  if (!hold || hold.on || !picture.naturalWidth) return;
  clearTimeout(hold.timer);
  hold.on = held = true;
  drawGlass();
}
function endHold() {
  if (!hold) return;
  clearTimeout(hold.timer);
  hold = null;
  drawGlass();
}

picture.draggable = false;
picture.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || event.pointerType === 'touch') return;
  hold = { x: event.clientX, y: event.clientY, from: [event.clientX, event.clientY], on: false, timer: setTimeout(showGlass, HOLD) };
  picture.setPointerCapture(event.pointerId);
});
picture.addEventListener('pointermove', (event) => {
  if (!hold) return;
  Object.assign(hold, { x: event.clientX, y: event.clientY });
  if (Math.hypot(hold.x - hold.from[0], hold.y - hold.from[1]) > STILL) showGlass();
  if (hold.on) drawGlass();
});
for (const end of ['pointerup', 'pointercancel', 'lostpointercapture']) picture.addEventListener(end, endHold);
// The end of holding is no click, wherever that is.
viewer.addEventListener('pointerdown', () => { held = false; }, true);
viewer.addEventListener('click', (event) => {
  if (held) event.stopPropagation();
  held = false;
}, true);

viewer.addEventListener('wheel', (event) => {
  const zooms = event.shiftKey || event.ctrlKey;
  const turn = event.deltaY || (event.shiftKey ? event.deltaX : 0); // with Shift, Windows turns the wheel into scrolling sideways
  const pixels = between(turn * (event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? 1 : 33), -300, 300);
  const factor = Math.exp(-pixels * STEP);
  if (hold) {
    event.preventDefault();
    if (zooms) power = between(power * factor, POWER.least, POWER.most);
    else size = between(size / factor, LENS.least, LENS.most); // down is larger, on purpose
    showGlass();
    drawGlass();
  } else if (zooms) {
    event.preventDefault(); // or a browser would zoom the whole page
    if (stage.contains(event.target)) setZoom(zoom * factor, { x: event.clientX, y: event.clientY });
  }
}, { passive: false });

// ---- The window ----

function show(index) {
  place = (index + list.length) % list.length;
  const { url, name, author } = list[place];
  endHold();
  zoom = 1;
  picture.src = inside.src = url;
  picture.alt = name;
  draw();
  setText($('viewer-caption'), `${author} · ${name}`);
  setText($('viewer-count'), list.length > 1 ? `${place + 1} of ${list.length}` : '');
  setText($('viewer-status'), '');
  $('viewer-prev').hidden = $('viewer-next').hidden = list.length < 2;
}

/** `pictures` is [{ url, name, author, … }]. `onSave` gets the one that is open and an element to say how it goes. */
export function openViewer(pictures, index, onSave) {
  list = pictures;
  save = onSave;
  $('viewer-save').hidden = !onSave;
  viewer.showModal();
  show(index);
  drawGlass();
  $('viewer-close').focus();
}

async function copy() {
  const one = list[place];
  const told = await copyPicture(one.url).then(() => 'Copied.', () => 'Copying didn’t work. Try again.');
  if (list[place] === one) setText($('viewer-status'), told);
}

picture.addEventListener('load', draw);
addEventListener('resize', () => { if (viewer.open) { draw(); drawGlass(); } });
$('viewer-prev').addEventListener('click', () => show(place - 1));
$('viewer-next').addEventListener('click', () => show(place + 1));
$('viewer-zoom').addEventListener('click', () => toggleZoom());
$('viewer-copy').addEventListener('click', () => void copy());
$('viewer-save').addEventListener('click', () => save(list[place], $('viewer-status')));
$('viewer-close').addEventListener('click', () => viewer.close());
picture.addEventListener('click', (event) => toggleZoom({ x: event.clientX, y: event.clientY }));
stage.addEventListener('click', (event) => { if (event.target === stage) viewer.close(); });
const MOVES = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] };
const SIZES = { '+': 1.25, '=': 1.25, '-': 0.8, 0: 0 };
viewer.addEventListener('keydown', (event) => {
  if (event.ctrlKey && !event.altKey && !event.shiftKey && !event.repeat && event.key.toLowerCase() === 'c' && getSelection().isCollapsed) {
    event.preventDefault();
    return void copy();
  }
  if (event.ctrlKey || event.altKey || event.metaKey) return;
  const [x, y] = MOVES[event.key] ?? [];
  if (event.key in SIZES) setZoom(zoom * SIZES[event.key]);
  else if (x !== undefined && zoom > 1) stage.scrollBy(x * 90, y * 90);
  else if (x && list.length > 1) show(place + x);
  else return;
  event.preventDefault();
});
viewer.addEventListener('close', () => {
  endHold();
  for (const node of [picture, inside]) node.removeAttribute('src');
  list = [];
});
