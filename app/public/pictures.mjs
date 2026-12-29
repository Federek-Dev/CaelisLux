import { closeDialog, openDialog } from './dialogs.mjs';
import { button, el, initial, paintTone, setText } from './dom.mjs';
import { cutGif, readGif } from './gif.mjs';
import { contrast } from './look.mjs';

/** Profile pictures: showing them, and making a new one small enough before it's sent anywhere. */

let root = '';
export const setMediaRoot = (value) => { root = value; };
/** The address of a picture or video. `server` is "me" for your own profile. */
export const mediaUrl = (server, file) => `${root}${encodeURIComponent(server)}/${file}`;

// ---- Colours ----

export const TONES = ['#7a37cf', '#c2559a', '#3f6fd8', '#2b9a83', '#c98a2b', '#d0574f', '#5146c9', '#5b6478']; // Caelis' avatar colours
/** Someone's own colour, or the one they get by their number. */
export const accentOf = ({ id, color }) => color ?? TONES[id % TONES.length];

const parse = (color) => [1, 3, 5].map((at) => parseInt(color.slice(at, at + 2), 16));
function brightness(rgb) {
  const [r, g, b] = rgb.map((value) => (value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
let ground = { brightness: 0.007, end: 255 };
/** The colour behind the messages, which belongs to the theme. */
export function setGround(color) { ground = { brightness: brightness(parse(color)), end: contrast('#ffffff', color) > contrast('#000000', color) ? 255 : 0 }; }
/** The same colour, made lighter or darker until a name in it can be read on the background. */
export function readable(color) {
  let rgb = parse(color);
  const apart = () => (ground.end ? (brightness(rgb) + 0.05) / (ground.brightness + 0.05) : (ground.brightness + 0.05) / (brightness(rgb) + 0.05));
  while (apart() < 5.5) rgb = rgb.map((value) => value + (ground.end - value) * 0.08);
  return `rgb(${rgb.map(Math.round).join(' ')})`;
}
export const inkOn = (color) => (brightness(parse(color)) > 0.4 ? '#17101f' : '#fff');

// ---- Faces ----

const failed = new Map(); // address -> when it couldn't be loaded

/** Shows someone's picture, or their first letter on their colour. `person` has id, name, color, avatar and server. */
export function paintFace(node, { id, name, color, avatar, server, avatarUrl }) {
  const address = avatarUrl ?? (avatar ? mediaUrl(server, avatar) : null);
  // A picture that didn't load, for example without a connection, gets another chance after a while.
  const usable = address && Date.now() - (failed.get(address) ?? 0) > 20_000;
  if (!usable) setText(node, initial(name));
  else if (node.querySelector('img')?.getAttribute('src') !== address) {
    // Always a new element. The one from before would show someone else until this picture is there.
    const picture = Object.assign(el('img', 'face-picture'), { alt: '', draggable: false, src: address }); // fills its face, wherever that is
    picture.onerror = () => {
      failed.set(address, Date.now());
      if (picture.parentElement === node) node.replaceChildren(initial(name));
    };
    node.replaceChildren(picture);
  }
  paintTone(node, id);
  node.style.backgroundColor = usable ? 'transparent' : color ?? '';
  node.style.color = color ? inkOn(color) : '';
}

const toBlob = (canvas, type, quality) => new Promise((resolve) => canvas.toBlob(resolve, type, quality));

// ---- Copying ----

/** Puts a picture into the clipboard. That takes only PNG, so it becomes one here. Of a GIF, it's the first picture. Has to come soon after a click. */
export function copyPicture(address) {
  const make = async () => {
    const picture = Object.assign(new Image(), { src: address });
    await picture.decode();
    const canvas = Object.assign(el('canvas'), { width: picture.naturalWidth, height: picture.naturalHeight });
    canvas.getContext('2d').drawImage(picture, 0, 0);
    const png = await toBlob(canvas, 'image/png');
    if (!png) throw new Error('This picture is too large to copy.');
    return png;
  };
  return navigator.clipboard.write([new ClipboardItem({ 'image/png': make() })]);
}

// ---- Making a picture fit ----

function hasHoles(canvas) {
  const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
  for (let i = 3; i < data.length; i += 4) if (data[i] < 250) return true;
  return false;
}

/** The smallest good version of a drawing: JPEG, or PNG when parts of it are transparent. */
async function compress(canvas, most) {
  if (hasHoles(canvas)) {
    const png = await toBlob(canvas, 'image/png');
    if (png.size <= most) return png;
  }
  for (const quality of [0.9, 0.8, 0.7, 0.55, 0.4]) {
    const jpeg = await toBlob(canvas, 'image/jpeg', quality);
    if (jpeg.size <= most) return jpeg;
  }
  throw new Error('This picture can’t be made small enough. Try another one.');
}

/**
 * Lets someone choose the part of a picture they want. Gives { x, y, width, height } in the picture's own pixels, or
 * null when they close the window. It shows the file itself, so a GIF moves meanwhile.
 */
function crop(url, size, { width, height, shape, note }) {
  return new Promise((resolve) => {
    const picture = Object.assign(el('img'), { src: url, alt: '', draggable: false });
    const frame = el('div', `crop ${shape}`, picture);
    Object.assign(frame, { tabIndex: 0, role: 'img', ariaLabel: 'Drag the picture to the right place, or use the arrow keys' });
    frame.style.aspectRatio = `${width} / ${height}`;
    const cover = Math.max(width / size.width, height / size.height);
    let zoom = 1;
    let [x, y] = [size.width / 2, size.height / 2]; // the point of the picture in the middle

    const part = () => ({ width: width / (cover * zoom), height: height / (cover * zoom) });
    function draw() {
      const { width: wide, height: high } = part();
      x = Math.min(Math.max(x, wide / 2), size.width - wide / 2);
      y = Math.min(Math.max(y, high / 2), size.height - high / 2);
      // In percent of the frame, so it stays right when the window changes its size.
      Object.assign(picture.style, { width: `${size.width / wide * 100}%`, height: `${size.height / high * 100}%`,
        left: `${-(x - wide / 2) / wide * 100}%`, top: `${-(y - high / 2) / high * 100}%` });
    }
    const move = (dx, dy) => { x -= dx / (cover * zoom); y -= dy / (cover * zoom); draw(); };

    frame.addEventListener('pointerdown', (event) => frame.setPointerCapture(event.pointerId));
    frame.addEventListener('pointermove', (event) => {
      if (!frame.hasPointerCapture(event.pointerId)) return;
      const ratio = width / frame.clientWidth;
      move(event.movementX * ratio, event.movementY * ratio);
    });
    frame.addEventListener('keydown', (event) => {
      const step = { ArrowLeft: [8, 0], ArrowRight: [-8, 0], ArrowUp: [0, 8], ArrowDown: [0, -8] }[event.key];
      if (!step) return;
      event.preventDefault();
      move(...step);
    });
    const slider = el('input', 'crop-zoom');
    Object.assign(slider, { type: 'range', min: 1, max: 4, step: 0.01, value: 1, ariaLabel: 'Zoom' });
    const setZoom = (value) => { zoom = Math.min(4, Math.max(1, value)); slider.value = zoom; draw(); };
    slider.addEventListener('input', () => setZoom(Number(slider.value)));
    frame.addEventListener('wheel', (event) => { event.preventDefault(); setZoom(zoom * (event.deltaY < 0 ? 1.1 : 1 / 1.1)); }, { passive: false });

    let result = null;
    const use = () => {
      const { width: wide, height: high } = part();
      result = { x: x - wide / 2, y: y - high / 2, width: wide, height: high };
      closeDialog();
    };
    draw();
    const what = shape === 'wide' ? 'banner' : 'picture';
    openDialog(`Place your ${what}`, note ? el('p', 'setting-warning', note) : null, el('p', 'dialog-text', 'Drag it to the right place, and zoom with the slider.'), frame, slider,
      el('div', 'dialog-actions', button('button button-secondary', 'Cancel', closeDialog), el('span', 'spacer'), button('button button-primary', `Use ${what}`, use)))
      .then(() => resolve(result));
    frame.focus();
  });
}

/**
 * Browsers can show more kinds of pictures than CaelisLux sends. This turns such a file into a PNG or JPEG. Animated
 * ones and those the browser can't open come back unchanged.
 */
export async function usualFormat(file) {
  if (!/^image\/(webp|avif|bmp)$/.test(file.type)) return file;
  const start = new TextDecoder('latin1').decode(await file.slice(0, 200).arrayBuffer());
  if (/ANIM|avis/.test(start)) return file;
  let bitmap;
  try { bitmap = await createImageBitmap(file); } catch { return file; }
  try {
    const canvas = Object.assign(el('canvas'), { width: bitmap.width, height: bitmap.height });
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    const picture = await compress(canvas, 10 * 1024 ** 2);
    return new File([picture], file.name.replace(/\.\w+$/, '') + (picture.type === 'image/png' ? '.png' : '.jpg'), { type: picture.type });
  } catch { return file; } finally { bitmap.close(); }
}

// Above this, taking a GIF apart would take too long or need too much memory.
const GIF_BYTES = 50 * 1024 ** 2;
const GIF_PIXELS = 400 * 1024 ** 2; // of all its frames together

/** A GIF that can keep moving, taken apart, or null. */
async function movingGif(file, { frames }) {
  if (file.type !== 'image/gif' || file.size > GIF_BYTES) return null;
  try {
    const gif = readGif(new Uint8Array(await file.arrayBuffer()));
    const pixels = gif.frames.reduce((sum, frame) => sum + frame.width * frame.height, 0);
    return gif.frames.length <= frames && pixels <= GIF_PIXELS ? gif : null;
  } catch { return null; }
}

/** Cuts the chosen part out of a GIF. If it needs too much space, it gets smaller until it fits. */
async function fitGif(file, gif, part, limits) {
  const [x, y] = [Math.round(part.x), Math.round(part.y)];
  const whole = { x, y, width: Math.max(1, Math.min(Math.round(part.width), gif.width - x)), height: Math.max(1, Math.min(Math.round(part.height), gif.height - y)) };
  const all = whole.width === gif.width && whole.height === gif.height;
  const most = Math.min(1, limits.side / whole.width, limits.side / whole.height, Math.sqrt(limits.pixels / (whole.width * whole.height)),
    Math.sqrt(limits.framePixels / gif.frames.length / (whole.width * whole.height)));
  if (all && most === 1 && file.size <= limits.animatedBytes) return file;
  let rested = performance.now();
  const pause = async () => {
    if (performance.now() - rested < 25) return;
    await new Promise((resolve) => setTimeout(resolve));
    rested = performance.now();
  };
  for (let scale = most; whole.width * scale >= 64 && whole.height * scale >= 64; scale *= 0.8) {
    const size = { width: Math.floor(whole.width * scale), height: Math.floor(whole.height * scale) };
    const bytes = await cutGif(gif, whole, { ...size, most: limits.animatedBytes, pause });
    if (bytes) return new Blob([bytes], { type: 'image/gif' });
  }
  throw new Error('This GIF is too big. Try a shorter one.');
}

/**
 * Makes a chosen file into a picture for a person or a server, or into a banner: { width, height, shape, limits } say
 * what fits. `shape` is 'round', 'soft' (a square with round corners) or 'wide'. A GIF keeps moving. `onWork` is called when that takes a moment. Returns a Blob, or null when someone changed their mind.
 */
export async function makePicture(file, { width, height, shape, limits }, onWork) {
  let bitmap;
  try { bitmap = await createImageBitmap(file); } catch { throw new Error('This file isn’t a picture that CaelisLux can open.'); }
  const url = URL.createObjectURL(file);
  try {
    const gif = await movingGif(file, limits);
    const note = !gif && file.type === 'image/gif' ? 'This GIF is too big or damaged, so only its first picture is used.' : null;
    const part = await crop(url, gif ?? bitmap, { width, height, shape, note });
    if (!part) return null;
    if (gif && gif.frames.length > 1) {
      onWork?.();
      return await fitGif(file, gif, part, limits);
    }
    const canvas = Object.assign(el('canvas'), { width, height });
    const context = canvas.getContext('2d');
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, part.x, part.y, part.width, part.height, 0, 0, width, height);
    return await compress(canvas, limits.bytes);
  } finally {
    bitmap.close();
    URL.revokeObjectURL(url);
  }
}
