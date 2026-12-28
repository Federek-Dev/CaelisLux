/**
 * What there is of CaelisLux while its window is closed: the icon beside the clock, and notifications. Windows keeps
 * notifications in a file that isn't encrypted, so they never say who wrote, or what.
 */

const SCALES = [1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const SIZE = 16;
const DOT = [0xf5, 0x6f, 0xd9]; // blue, green, red: Caelis' pink

/** Draws a dot into the lower right corner of a square picture: `pixels` has 4 bytes for each, blue first. */
export function addDot(pixels, size) {
  const [middle, radius] = [size * 0.74, size * 0.24];
  const inside = (distance, edge) => Math.min(1, Math.max(0, edge + 0.5 - distance));
  const result = Buffer.from(pixels);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const distance = Math.hypot(x + 0.5 - middle, y + 0.5 - middle);
    const [gap, dot] = [inside(distance, radius + size * 0.08), inside(distance, radius)];
    const at = (y * size + x) * 4;
    for (let part = 0; part < 4; part++) result[at + part] = Math.round(result[at + part] * (1 - gap) + (DOT[part] ?? 255) * dot);
  }
  return result;
}

export const countText = (count) => `${count > 98 ? 'Many' : count} new ${count === 1 ? 'message' : 'messages'}`;

/** `electron` has Menu, Tray and nativeImage. Clicking the icon opens the window, and `leave` ends a talk: it goes on without a window. So does a screen that is shown there, until `unshare`. */
export function createTray({ Menu, Tray, nativeImage }, { file, open, quit, leave, unshare }) {
  const whole = nativeImage.createFromPath(file);
  const paint = (dot) => {
    const image = nativeImage.createEmpty();
    for (const scaleFactor of SCALES) {
      const size = SIZE * scaleFactor;
      const small = whole.resize({ width: size, height: size, quality: 'best' });
      const buffer = dot ? nativeImage.createFromBitmap(addDot(small.toBitmap(), size), { width: size, height: size }).toPNG() : small.toPNG();
      image.addRepresentation({ scaleFactor, width: size, height: size, buffer });
    }
    return image;
  };
  const icons = [paint(false), paint(true)];
  const tray = new Tray(icons[0]);
  let shown = null;
  let voice = null; // null: not known yet
  let calling = false;
  let sharing = false;
  let closed = false;
  const tellMore = () => {
    const news = [voice && (calling ? 'in a call' : 'in a voice channel'), sharing && 'sharing your screen', shown && countText(shown).toLowerCase()].filter(Boolean);
    tray.setToolTip(['CaelisLux', news.join(', ')].filter(Boolean).join(': '));
  };
  const set = (count) => {
    if (count === shown || closed) return; // the page still changes its title while everything ends
    if (Boolean(count) !== Boolean(shown)) tray.setImage(icons[count ? 1 : 0]);
    shown = count;
    tellMore();
  };
  /** Whether you're in a voice channel or (`call`) in a call with a friend, and show your screen there. */
  const setVoice = (on, screen = false, call = false) => {
    if ((on === voice && screen === sharing && call === calling) || closed) return;
    [voice, sharing, calling] = [on, screen, call];
    tray.setContextMenu(Menu.buildFromTemplate([{ label: 'Open CaelisLux', click: open }, ...sharing ? [{ label: 'Stop sharing your screen', click: unshare }] : [], ...on ? [{ label: call ? 'Hang up' : 'Leave the voice channel', click: leave }] : [],
      { type: 'separator' }, { label: 'Quit CaelisLux', click: quit }]));
    tellMore();
  };
  tray.on('click', open);
  set(0);
  setVoice(false);
  return { set, setVoice, close() { closed = true; tray.destroy(); } };
}

/** Notifications while the window is closed: one at a time, and a new one only after a while, so a lively channel doesn't fill the screen. */
export function createNews({ show, pause = 15_000 }) {
  let current = null;
  let told = null; // what it says
  let timer = null;
  let next = null;
  let last = -Infinity;
  const now = (text = next) => {
    timer = null;
    last = Date.now();
    current?.close();
    [current, told] = [show(text), text];
  };
  return {
    /** Something that can't wait. What was next comes after it. */
    urgent(text) {
      const waits = timer !== null;
      clearTimeout(timer);
      now(text);
      if (waits) timer = setTimeout(now, pause);
    },
    /** That is over, so nobody has to read it any more. */
    over(text) {
      if (told !== text) return;
      current?.close();
      [current, told] = [null, null];
    },
    tell(text) {
      next = text;
      timer ??= setTimeout(now, Math.max(0, last + pause - Date.now()));
    },
    /** The window is open again. */
    clear() {
      clearTimeout(timer);
      timer = null;
      last = -Infinity;
      current?.close();
      [current, told] = [null, null];
    },
  };
}
