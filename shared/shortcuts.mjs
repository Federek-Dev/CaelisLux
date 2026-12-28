/**
 * Shortcuts: keys that mute you, for example, also while you're in a game. They are written as "Ctrl+Shift+M", always in this
 * order. Two ways lead here from other programs:
 * - Windows tells when keys are pressed, and other programs don't get them any more. desktop/policy.mjs has the rule for these once
 *   more, because it's sealed inside CaelisLux.exe.
 * - Our small helper asks for keys that you also type with, see forHelper(). Other programs still get them.
 */

/** What a shortcut can do. `open` works all the time in the desktop app, the others only while you're in a voice channel. */
export const ACTIONS = ['mute', 'deafen', 'share', 'leave', 'open'];

/**
 * A key with a sign. Every keyboard has others on it, so the name has the number of the key in Windows, and then what is shown for
 * it: "Shift+Sign221}" is Shift + } on an American one. Only the number counts, see isSame(). The first five are around the
 * digits of the number pad.
 */
const SIGN = 'Sign(?:10[679]|11[01]|18[6-9]|19[0-4]|219|22[0-36])[^\\s\\p{C}]';
const NAME = new RegExp(`^(Ctrl\\+)?(Alt\\+)?(Shift\\+)?([A-Z0-9]|F(?:[1-9]|1\\d|2[0-4])|Num\\d|ScrollLock|${SIGN})$`, 'u');
const ONE_SIGN = new RegExp(`^${SIGN}$`, 'u');
const ALONE = /^(?:F\d+|ScrollLock)$/; // nobody types with these
const TYPED = /^(?:Shift\+)?(?:[A-Z0-9]|Num\d)$|Sign/;
const TAKEN = /^(?:Ctrl\+[ACFNOPRSTVWXYZ]|Alt\+F4|Alt\+Num\d)$/; // copying, saving, closing a window, or typing a special character

/** Push to talk is something else: one key that you hold, or a button of the mouse. Other programs get it as well, so it can be any of these. The numbers are those of Windows. */
export const TALK = 'talk';
const HELD = {
  ...Object.fromEntries([...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'].map((name) => [name, name.charCodeAt(0)])), Space: 32,
  ...Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`F${i + 1}`, 112 + i])), ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`Num${i}`, 96 + i])),
  Tab: 9, CapsLock: 20, ScrollLock: 145, Insert: 45, Delete: 46, Home: 36, End: 35, PageUp: 33, PageDown: 34,
  LeftShift: 160, RightShift: 161, LeftCtrl: 162, RightCtrl: 163, LeftAlt: 164, Mouse3: 4, Mouse4: 5, Mouse5: 6,
};
const NAMES = new Map(Object.entries(HELD).map(([name, code]) => [code, name]));
const SIDES = { ShiftLeft: 'LeftShift', ShiftRight: 'RightShift', ControlLeft: 'LeftCtrl', ControlRight: 'RightCtrl', AltLeft: 'LeftAlt' };
const BUTTONS = [null, 'Mouse3', null, 'Mouse4', 'Mouse5'];
const signOf = ({ keyCode, key = '' }) => { const name = `Sign${keyCode}${key.toUpperCase().length === key.length ? key.toUpperCase() : key}`; return ONE_SIGN.test(name) ? name : null; };
/** The number of a key for push to talk, or null. */
export const holdCode = (name) => (typeof name !== 'string' ? null : ONE_SIGN.test(name) ? Number(name.slice(4, 7)) : Object.hasOwn(HELD, name) ? HELD[name] : null);
/** The name of what is pressed for push to talk, from an event of the keyboard or the mouse, or null. */
export const heldBy = (event) => (event.type.startsWith('mouse') ? BUTTONS[event.button] : SIDES[event.code] ?? NAMES.get(event.keyCode) ?? signOf(event)) ?? null;
/** Keys that write something. */
export const writes = (keys) => /^(?:Shift\+)?(?:[A-Z0-9]$|Num\d$|Space$|Delete$|Sign)/.test(keys);
/** Whether both are the same keys. With Shift, for example, the same key has another sign. */
export const isSame = (one, other) => { const [first, second] = [one, other].map((keys) => keys?.replace(/(Sign\d{3}).+/u, '$1')); return first === second; };
/** What our helper has to look for, see tools/push-to-talk, or null if Windows tells about these keys itself. */
export function forHelper(action, keys) {
  if (action === TALK) return String(holdCode(keys));
  if (!TYPED.test(keys)) return null;
  const [, control, alt, shift, key] = NAME.exec(keys);
  return `${[control, alt, shift].filter(Boolean).join('') || '+'}${holdCode(key)}`;
}

/** Why keys can't be a shortcut: 'key', 'alone' or 'taken'. Null: they can. The one that opens CaelisLux works all the time, and the helper doesn't run all the time. */
export function problemWith(keys, action = null) {
  if (action === TALK) return holdCode(keys) === null ? 'key' : null;
  const [, control, alt, , key] = (typeof keys === 'string' && NAME.exec(keys)) || [];
  if (!key || (action === 'open' && ONE_SIGN.test(key))) return 'key';
  if (action === 'open' && !control && !alt && !ALONE.test(key)) return 'alone';
  return TAKEN.test(keys) ? 'taken' : null;
}

/** Takes what was saved. Without strange values, and nothing twice. */
export function readShortcuts(value) {
  const used = [];
  return Object.fromEntries([TALK, ...ACTIONS].flatMap((action) => {
    const keys = value?.[action];
    if (problemWith(keys, action) || used.some((one) => isSame(one, keys))) return [];
    used.push(keys);
    return [[action, keys]];
  }));
}

/** The name of a key by its number in Windows, which is also the one in the browser engine. The letter counts that is printed on it, on every keyboard. */
function nameOf(code) {
  if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90)) return String.fromCharCode(code);
  if (code >= 96 && code <= 105) return `Num${code - 96}`;
  if (code >= 112 && code <= 135) return `F${code - 111}`;
  return code === 145 ? 'ScrollLock' : null;
}
const modifiersOf = ({ ctrlKey, altKey, shiftKey }) => [ctrlKey && 'Ctrl', altKey && 'Alt', shiftKey && 'Shift'].filter(Boolean);
/**
 * What is pressed, from a keyboard event of the browser engine: { keys, held }. `keys` is null as long as only Ctrl, Alt or
 * Shift are down, and for a key that has no name here. `held` are the names of the first ones.
 */
export function pressed(event) {
  const held = modifiersOf(event);
  const key = nameOf(event.keyCode) ?? signOf(event);
  return { held, keys: key && !event.metaKey ? [...held, key].join('+') : null };
}
/** The parts to show, such as ['Ctrl', 'Num 5']. */
export function partsOf(keys) {
  const [, others, number, sign] = /^(.*?)(?:Sign(\d{3})(.+))?$/u.exec(keys);
  return [...others.split('+').filter(Boolean).map((part) => part.replace(/([a-z])(?=[A-Z\d])/g, '$1 ')), ...sign ? [number < 112 ? `Num ${sign}` : sign] : []];
}
