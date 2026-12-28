import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { LOOK_LIMITS, cleanLook, dress, familyOf, isFontId, paint, themeOf } from '../public/look.mjs';
import { cleanServerName } from '../../shared/text.mjs';
import { FileError } from './files.mjs';
import { writeSafely } from './vault.mjs';

/**
 * The look of the app: the chosen theme, your own ones, and your fonts. They stand in a folder of their own beside the
 * account, not encrypted: they are colours and font files, and the window needs them before the account is open.
 */

const TYPES = { ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2' };

/**
 * The kind of a font file, or null when it isn't a complete one. The browser then checks every part of it again before
 * it draws a letter, in its own closed-off process. Nothing in here looks into the font itself.
 */
/** The names of the files in this folder: the look itself and your fonts. */
export const isLookFile = (name) => /^(?:look\.json|own-[0-9a-f]{24}\.(?:ttf|otf|woff|woff2))$/.test(name);

export function fontKind(bytes) {
  if (bytes.length < 44) return null;
  const mark = bytes.toString('latin1', 0, 4);
  // Both kinds for the web say how long they are.
  if (mark === 'wOFF' || mark === 'wOF2') return bytes.readUInt32BE(8) === bytes.length ? (mark === 'wOFF' ? 'woff' : 'woff2') : null;
  if (mark !== '\0\x01\0\0' && mark !== 'true' && mark !== 'OTTO') return null;
  const tables = bytes.readUInt16BE(4);
  if (!tables || tables > 128 || 12 + tables * 16 > bytes.length) return null;
  for (let at = 12; at < 12 + tables * 16; at += 16) if (bytes.readUInt32BE(at + 8) + bytes.readUInt32BE(at + 12) > bytes.length) return null;
  return mark === 'OTTO' ? 'otf' : 'ttf';
}

/** Without a folder (tests), everything stays in memory. `tellWindow` gets the colours for the bar of the window. */
export async function createLook({ folder = null, tellWindow = () => {} } = {}) {
  const file = folder && path.join(folder, 'look.json');
  const placeOf = ({ id, kind }) => path.join(folder, `${id}.${kind}`);
  const memory = new Map(); // id -> bytes, without a folder
  let fonts = []; // { id, name, kind, variable }
  let look = cleanLook(null);

  if (file) {
    try {
      const stored = JSON.parse(await readFile(file, 'utf8'));
      for (const { id, name, kind, variable } of Array.isArray(stored.fonts) ? stored.fonts.slice(0, LOOK_LIMITS.fonts) : []) {
        if (isFontId(id) && Object.hasOwn(TYPES, kind) && cleanServerName(name)) fonts.push({ id, name: cleanServerName(name), kind, variable: variable === true });
      }
      look = cleanLook(stored, fonts);
    } catch (error) {
      // Then the app looks as usual. The file is kept, in case someone wants to repair it.
      fonts = [];
      if (error.code !== 'ENOENT') await rename(file, `${file}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`).catch(() => {});
    }
  }

  let writing = Promise.resolve();
  /** One after the other, so an older state never replaces a newer one. */
  function save() {
    if (!file) return Promise.resolve();
    const next = writing.then(() => writeSafely(file, JSON.stringify({ ...look, fonts }))).catch(() => {
      throw new FileError('Your look couldn’t be saved. Is the drive full or write-protected?');
    });
    writing = next.catch(() => {});
    return next;
  }
  const colors = () => paint(themeOf(look).colors);
  const tell = () => tellWindow(colors().window);
  tell();

  return {
    snapshot: () => ({ ...look, fonts: fonts.map(({ id, name, variable }) => ({ id, name, variable })) }),

    /** The same colours and fonts as the page sets by itself after a change, so they are right from the first moment. */
    css() {
      const { variables, scheme } = colors();
      const rules = Object.entries({ 'color-scheme': scheme, ...variables, ...dress(look) }).map(([name, value]) => `${name}:${value};`);
      return `:root { ${rules.join(' ')} }\n${fonts.map(({ id, variable }) => `@font-face { font-family:"${familyOf(id)}"; src:url("/font/${id}"); font-display:block;${variable ? ' font-weight:100 900;' : ''} }`).join('\n')}\n`;
    },

    async change(wish) {
      look = cleanLook(wish, fonts);
      tell();
      await save();
    },

    async addFont({ name, variable, bytes }) {
      if (fonts.length >= LOOK_LIMITS.fonts) throw new FileError(`You already have ${LOOK_LIMITS.fonts} fonts. Remove one first.`);
      const kind = fontKind(bytes);
      if (!kind) throw new FileError('This isn’t a font CaelisLux can use. It takes TTF, OTF, WOFF and WOFF2 files.');
      const clean = cleanServerName(Array.from(name).slice(0, LOOK_LIMITS.name).join('')) ?? 'My font';
      const font = { id: `own-${randomBytes(12).toString('hex')}`, name: clean, kind, variable };
      if (folder) {
        await mkdir(folder, { recursive: true });
        await writeSafely(placeOf(font), bytes).catch(() => { throw new FileError('The font couldn’t be saved. Is the drive full or write-protected?'); });
      } else memory.set(font.id, bytes);
      fonts.push(font);
      await save();
      return { id: font.id, name: font.name, variable };
    },

    async removeFont(id) {
      const font = fonts.find((entry) => entry.id === id);
      if (!font) return;
      fonts = fonts.filter((entry) => entry !== font);
      look = cleanLook(look, fonts); // whatever used it gets the usual one
      await save();
      if (folder) await rm(placeOf(font), { force: true }).catch(() => {});
      memory.delete(id);
    },

    /** A font for the page: { type, bytes }, or null. */
    async font(id) {
      const font = fonts.find((entry) => entry.id === id);
      const bytes = font && await (folder ? readFile(placeOf(font)).catch(() => null) : memory.get(id));
      return bytes ? { type: TYPES[font.kind], bytes } : null;
    },
  };
}

