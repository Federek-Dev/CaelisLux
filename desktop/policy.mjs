/** What the window may do. This file and main.mjs are sealed inside CaelisLux.exe. */

export function isLocalOrigin(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' && !url.username && !url.password && Number(url.port) > 0 && value === url.origin;
  } catch { return false; }
}

/** The window loads only its own page, and pictures the page made itself. For voice channels, it has lines to the same place, with sound and screens. Nothing comes from the Internet. */
export function allowRequest(value, origin) {
  if (!isLocalOrigin(origin) || typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    if (url.username || url.password) return false;
    if (url.protocol === 'http:' || url.protocol === 'blob:') return url.origin === origin;
    if (url.protocol === 'ws:') return url.host === new URL(origin).host && url.pathname.startsWith('/voice/');
    return value === 'data:,' || /^data:image\/(?:png|jpeg|gif);base64,[A-Za-z0-9+/=]*$/.test(value);
  } catch { return false; }
}

/**
 * The address of a website that the page wants to open, or null. It opens in the user's browser, never in this window.
 * Only the web, so that no link starts another program. The page asks the user first, with the same rules (links.mjs).
 */
export function webAddress(value) {
  if (typeof value !== 'string' || value.length > 2000) return null;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.hostname && !url.username && !url.password && url.href.length <= 2000 ? url.href : null;
  } catch { return null; }
}

/**
 * Copying text, showing a video in full screen, the microphone for voice channels and calls, and asking for a screen, see mayCapture().
 * Camera, location, reading the clipboard and so on stay off.
 */
const WINDOW_PERMISSIONS = Object.freeze(['clipboard-sanitized-write', 'fullscreen', 'media', 'display-capture']);

/**
 * `requester` is who asks, as Electron gives it: the page's address with a slash at the end. `media` is what the page wants to
 * hear or see: a list when it asks for it, and one word when it only looks which devices there are.
 */
export function allowPermission(permission, { ownWindow, isMainFrame, url, requester, origin, media } = {}) {
  return WINDOW_PERMISSIONS.includes(permission) && (permission !== 'media' || String(media) === 'audio') && ownWindow === true && isMainFrame === true && isLocalOrigin(origin) &&
    [url, requester].every((address) => typeof address === 'string' && address.startsWith(`${origin}/`));
}

const SOURCE = /^(?:screen|window):\d{1,20}:\d{1,5}$/;
const CHOICE_MS = 10_000;
/**
 * Whether the page may capture a window or a screen now: only its own top frame, right after a click, while you're in a
 * voice channel or a call, and only what you've just chosen from the list that this window has made. `chosen` is { source, until }, and `offered` the list.
 */
export function mayCapture({ ownFrame, gesture, origin, requester, talking, chosen, offered, now = Date.now() } = {}) {
  return ownFrame === true && gesture === true && talking === true && isLocalOrigin(origin) && [origin, `${origin}/`].includes(requester) &&
    Boolean(chosen) && offered.includes(chosen.source) && now < chosen.until;
}
export const choice = (source, sound, now = Date.now()) => ({ source, sound, until: now + CHOICE_MS });

/** The backend gets the user's environment without anything that changes how Node works. */
export function backendEnvironment(source) {
  const forbidden = /^(?:NODE_|ELECTRON_|SSLKEYLOGFILE$|OPENSSL_CONF$|OPENSSL_MODULES$)/i;
  return Object.fromEntries(Object.entries(source).filter(([key]) => !forbidden.test(key)));
}

const ACTIONS = ['mute', 'deafen', 'share', 'leave', 'open'];
const KEYS = /^(?:(?=Ctrl|Alt)(?:Ctrl\+)?(?:Alt\+)?(?:Shift\+)?(?:[A-Z0-9]|F(?:[1-9]|1\d|2[0-4])|Num\d|ScrollLock)|(?:Shift\+)?(?:F(?:[1-9]|1\d|2[0-4])|ScrollLock))$/;
const NEEDED = /^(?:Ctrl\+[ACFNOPRSTVWXYZ]|Alt\+F4|Alt\+Num\d)$/; // by other programs, for copying or closing a window
/** Whether these are keys for what a shortcut can do. The same rule as in shared/shortcuts.mjs, so that nothing else can take away keys that you type with. */
export const isShortcuts = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
  Object.entries(value).every(([action, keys]) => ACTIONS.includes(action) && typeof keys === 'string' && KEYS.test(keys) && !NEEDED.test(keys));

const isChoice = (value) => value === true || value === false || value === null;
const isColor = (value) => typeof value === 'string' && /^#[0-9a-f]{6}$/.test(value);

/**
 * Messages from the backend:
 *   ready { origin }     the page can be loaded
 *   busy                 another copy has the account open
 *   background { on }    whether CaelisLux keeps running without its window. null: nobody has decided yet
 *   startup { id, on }   starting with Windows: true or false changes it, null only asks. The answer is the same with what's true now
 *   request              someone wants to be your friend
 *   knock                someone wants to join a server that you help to run
 *   call { on }          a friend is calling you, or not any more
 *   voice { on, call }   whether you're in a voice channel, or (`call`) in a call with a friend
 *   sharing { on }       whether the others there can see your screen
 *   sources { id }       asks for the list of windows and screens. The answer has the same ID
 *   choose { source, sound }   what the page may capture next, and whether the sound of the PC belongs to it
 *   shortcuts { id, keys }     the keys for each action, see isShortcuts(). The answer has the same ID, and the actions whose keys another program has
 *   recording { on }     you're choosing new keys, so none of them count
 */
export function parseBackendMessage(message) {
  const keys = message && typeof message === 'object' && !Array.isArray(message) ? Object.keys(message).sort().join() : '';
  const { type, origin, on, call, id, bar, symbols, source, sound, keys: shortcuts } = message ?? {};
  if (keys === 'origin,type' && type === 'ready' && isLocalOrigin(origin)) return { type, origin };
  if (keys === 'on,type' && type === 'background' && isChoice(on)) return { type, on };
  if (keys === 'on,type' && ['call', 'sharing', 'recording'].includes(type) && typeof on === 'boolean') return { type, on };
  if (keys === 'call,on,type' && type === 'voice' && typeof on === 'boolean' && typeof call === 'boolean') return { type, on, call };
  if (keys === 'id,keys,type' && type === 'shortcuts' && Number.isSafeInteger(id) && isShortcuts(shortcuts)) return { type, id, keys: shortcuts };
  if (keys === 'id,type' && type === 'sources' && Number.isSafeInteger(id)) return { type, id };
  if (keys === 'sound,source,type' && type === 'choose' && typeof source === 'string' && SOURCE.test(source) && typeof sound === 'boolean') return { type, source, sound };
  if (keys === 'id,on,type' && type === 'startup' && isChoice(on) && Number.isSafeInteger(id)) return { type, id, on };
  if (keys === 'bar,symbols,type' && type === 'colors' && isColor(bar) && isColor(symbols)) return { type, bar, symbols };
  return keys === 'type' && ['busy', 'request', 'knock'].includes(type) ? { type } : null;
}

/**
 * What happens when the window is closed: 'quit', 'hide', or 'ask' as long as nobody has decided. A window that is
 * hidden already can't be closed by a person: then something else wants CaelisLux to end.
 */
export function onClose({ background, visible, stopping }) {
  if (stopping || !visible || background === false) return 'quit';
  return background ? 'hide' : 'ask';
}

/** How many unread messages the page's title tells of, such as "(3) Moon Club · CaelisLux". */
export const unreadIn = (title) => Number(/^\((\d{1,2})\+?\) /.exec(title)?.[1] ?? 0);
