import { LOOK_LIMITS } from './look.mjs';

/**
 * Reads a font file that someone has chosen: TTF, OTF, WOFF, WOFF2, or the ZIP that Google Fonts gives you. The browser
 * itself checks the font, so a broken one never gets further than this.
 */

const MOST_ZIP = 200 * 1024 ** 2;
const NOT_A_FONT = 'This isn’t a font CaelisLux can use. It takes TTF, OTF, WOFF and WOFF2 files, or the ZIP from Google Fonts.';

/** Unpacks one file of a ZIP, up to the size a font may have. */
async function unpack(bytes, { at, packed, method }) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (view.getUint32(at, true) !== 0x04034b50) throw new Error('No file here.');
  const start = at + 30 + view.getUint16(at + 26, true) + view.getUint16(at + 28, true);
  const content = bytes.subarray(start, start + packed);
  if (method === 0) return content;
  if (method !== 8) throw new Error('Packed in another way.');
  const parts = [];
  let size = 0;
  for await (const part of new Blob([content]).stream().pipeThrough(new DecompressionStream('deflate-raw'))) {
    size += part.length;
    if (size > LOOK_LIMITS.fontBytes) throw new Error('Too big.');
    parts.push(part);
  }
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

/** The files in a ZIP: [{ name, at, packed, method }]. */
function listZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let end = bytes.length - 22;
  while (view.getUint32(end, true) !== 0x06054b50) end--; // before the start, this throws
  const files = [];
  let at = view.getUint32(end + 16, true);
  for (let left = Math.min(view.getUint16(end + 10, true), 2000); left > 0; left--) {
    if (view.getUint32(at, true) !== 0x02014b50) throw new Error('No entry here.');
    const [name, extra, comment] = [28, 30, 32].map((place) => view.getUint16(at + place, true));
    files.push({ name: new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + name)), method: view.getUint16(at + 10, true), packed: view.getUint32(at + 20, true), at: view.getUint32(at + 42, true) });
    at += 46 + name + extra + comment;
  }
  return files;
}

/** The best font of a ZIP: { name, bytes }, or null. One file with all weights is better than one with the usual weight. */
export async function fontFromZip(bytes) {
  const rank = ({ name }) => (/variablefont|\[[^\]]*wght/i.test(name) ? 0 : /regular/i.test(name) ? 1 : 2);
  try {
    const [best] = listZip(bytes).filter(({ name }) => /\.(ttf|otf|woff2?)$/i.test(name) && !/italic|oblique|__MACOSX/i.test(name)).sort((a, b) => rank(a) - rank(b));
    return best ? { name: best.name.split(/[\\/]/).pop(), bytes: await unpack(bytes, best) } : null;
  } catch { return null; }
}

/** "Inter-VariableFont_opsz,wght.ttf" is Inter. */
export const fontName = (file) => file.replace(/\.[^.]+$/, '').replace(/[-_ ]?(variablefont.*|\[.*\])$/i, '').replace(/[-_ ]regular$/i, '').replace(/[-_]+/g, ' ').trim() || 'My font';

/** Whether it has all weights in one file: then bold letters look different although no other file is there. */
function hasWeights(family) {
  const draw = (weight) => {
    const context = new OffscreenCanvas(260, 60).getContext('2d');
    context.font = `${weight} 40px "${family}"`;
    context.fillText('Hamburg', 4, 44);
    return context.getImageData(0, 0, 260, 60).data;
  };
  const [normal, bold] = [draw(400), draw(800)];
  return normal.some((value, index) => value !== bold[index]);
}

/** Resolves to { name, bytes, variable }. Otherwise the error says what people can do. */
export async function openFont(file) {
  if (file.size > MOST_ZIP) throw new Error('This file is too big.');
  let found = { name: file.name, bytes: new Uint8Array(await file.arrayBuffer().catch(() => { throw new Error('This file can’t be read.'); })) };
  if (found.bytes[0] === 0x50 && found.bytes[1] === 0x4b) found = await fontFromZip(found.bytes);
  if (!found) throw new Error('There is no font in this ZIP that CaelisLux can use.');
  if (found.bytes.length > LOOK_LIMITS.fontBytes) throw new Error(`A font can have up to ${LOOK_LIMITS.fontBytes / 1024 ** 2} MB.`);
  const face = new FontFace('caelis-trial', found.bytes, { weight: '100 900' });
  try { await face.load(); } catch { throw new Error(NOT_A_FONT); }
  document.fonts.add(face);
  try { return { name: fontName(found.name), bytes: found.bytes, variable: hasWeights('caelis-trial') }; } finally { document.fonts.delete(face); }
}
