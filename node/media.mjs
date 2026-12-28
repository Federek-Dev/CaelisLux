import { PICTURE_LIMITS } from '../shared/files.mjs';

/**
 * Finds out from its contents what a file really is, never from its name. Only the structure is checked here, and
 * unpacking the picture stays with the browser that shows it. The checks come from an earlier app.
 */

export class DamagedError extends Error {}
const invalid = () => { throw new DamagedError('Not a picture that can be shown.'); };

function dimensions(width, height, { side, pixels }) {
  if (!width || !height || width > side || height > side || width * height > pixels) invalid();
}

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});
export function crc32(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) value = (value >>> 8) ^ crcTable[(value ^ byte) & 255];
  return (value ^ 0xffffffff) >>> 0;
}

/** 'png', 'gif', 'jpeg' or null, from the first bytes only. */
export function pictureType(bytes) {
  if (bytes.length < 14) return null;
  if (bytes.toString('hex', 0, 8) === '89504e470d0a1a0a') return 'png';
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('latin1', 0, 6))) return 'gif';
  return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff ? 'jpeg' : null;
}

/** Reads the orientation (1-8) from a TIFF structure (the body of EXIF). Returns null if absent or invalid. */
export function readOrientation(tiff) {
  if (!tiff || tiff.length < 8) return null;
  const order = tiff.toString('latin1', 0, 2);
  if (order !== 'II' && order !== 'MM') return null;
  const little = order === 'II';
  const u16 = (offset) => (little ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset));
  const u32 = (offset) => (little ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset));
  if (u16(2) !== 42) return null;
  const ifd = u32(4);
  if (ifd < 8 || ifd + 2 > tiff.length) return null;
  const count = u16(ifd);
  for (let index = 0; index < count; index++) {
    const entry = ifd + 2 + index * 12;
    if (entry + 12 > tiff.length) return null;
    if (u16(entry) === 0x0112 && u16(entry + 2) === 3 && u32(entry + 4) === 1) {
      const value = u16(entry + 8);
      return value >= 1 && value <= 8 ? value : null;
    }
  }
  return null;
}

function png(bytes, limits) {
  let offset = 8;
  let width, height, color;
  let data = false, dataEnded = false, palette = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) invalid();
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type) ||
        crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) invalid();
    const start = offset + 8;
    if (offset === 8 && type !== 'IHDR') invalid();
    if (['acTL', 'fcTL', 'fdAT'].includes(type)) invalid(); // an animated PNG
    if (type === 'IHDR') {
      if (offset !== 8 || length !== 13) invalid();
      width = bytes.readUInt32BE(start);
      height = bytes.readUInt32BE(start + 4);
      dimensions(width, height, limits);
      const depth = bytes[start + 8];
      color = bytes[start + 9];
      const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
      if (!depths[color]?.includes(depth) || bytes[start + 10] || bytes[start + 11] || bytes[start + 12] > 1) invalid();
    } else if (type === 'PLTE') {
      if (palette || data || !length || length > 768 || length % 3 || color === 0 || color === 4) invalid();
      palette = true;
    } else if (type === 'IDAT') {
      if (dataEnded || (color === 3 && !palette)) invalid();
      data = true;
    } else if (type === 'IEND') {
      if (length || !data || end !== bytes.length) invalid();
      return { mime: 'image/png', width, height, frames: 1 };
    } else {
      if (type[0] === type[0].toUpperCase()) invalid(); // Unknown critical chunk.
      if (data) dataEnded = true;
    }
    offset = end;
  }
  invalid();
}

function gif(bytes, limits) {
  if (bytes.length < 14) invalid();
  const width = bytes.readUInt16LE(6), height = bytes.readUInt16LE(8);
  dimensions(width, height, limits);
  let offset = 13 + ((bytes[10] & 128) ? 3 * (2 ** ((bytes[10] & 7) + 1)) : 0);
  let frames = 0;
  function blocks(requireData = false) {
    let count = 0;
    while (offset < bytes.length) {
      const length = bytes[offset++];
      if (length === 0) { if (requireData && !count) invalid(); return; }
      if (offset + length > bytes.length) invalid();
      offset += length;
      count++;
    }
    invalid();
  }
  while (offset < bytes.length) {
    const marker = bytes[offset++];
    if (marker === 0x3b) {
      if (!frames || offset !== bytes.length) invalid();
      return { mime: 'image/gif', width, height, frames };
    }
    if (marker === 0x21) {
      const label = bytes[offset++];
      if (label === 0xf9) {
        if (offset + 6 > bytes.length || bytes[offset] !== 4 || bytes[offset + 5] !== 0) invalid();
        offset += 6;
      } else if (label === 0xff) {
        if (offset + 12 > bytes.length || bytes[offset] !== 11) invalid();
        offset += 12;
        blocks();
      } else if (label === 0xfe) blocks();
      else invalid();
      continue;
    }
    if (marker !== 0x2c || offset + 9 > bytes.length) invalid();
    const left = bytes.readUInt16LE(offset), top = bytes.readUInt16LE(offset + 2);
    const frameWidth = bytes.readUInt16LE(offset + 4), frameHeight = bytes.readUInt16LE(offset + 6);
    if (!frameWidth || !frameHeight || left + frameWidth > width || top + frameHeight > height) invalid();
    const packed = bytes[offset + 8];
    offset += 9 + ((packed & 128) ? 3 * (2 ** ((packed & 7) + 1)) : 0);
    if (offset >= bytes.length || bytes[offset] < 2 || bytes[offset] > 8) invalid();
    offset++;
    frames++;
    if (frames > limits.frames || frames * width * height > limits.framePixels) invalid();
    blocks(true);
  }
  invalid();
}

function jpeg(bytes, limits) {
  let offset = 2, width, height, sawScan = false, turned = null;
  while (offset < bytes.length) {
    if (bytes[offset++] !== 0xff) invalid();
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9) {
      if (!width || !sawScan || offset !== bytes.length) invalid();
      // Phones store photos as the camera was held, with a note which way is up. The size is the one people see.
      return { mime: 'image/jpeg', width: turned >= 5 ? height : width, height: turned >= 5 ? width : height, frames: 1 };
    }
    if (marker === undefined || marker === 0 || marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || offset + 2 > bytes.length) invalid();
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) invalid();
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (![0xc0, 0xc1, 0xc2].includes(marker) || width || length < 8 || bytes[offset + 2] !== 8) invalid();
      height = bytes.readUInt16BE(offset + 3);
      width = bytes.readUInt16BE(offset + 5);
      dimensions(width, height, limits);
      const components = bytes[offset + 7];
      if (![1, 3, 4].includes(components) || length !== 8 + 3 * components) invalid();
    }
    if (marker === 0xe1 && bytes.toString('latin1', offset + 2, offset + 8) === 'Exif\0\0') turned ??= readOrientation(bytes.subarray(offset + 8, offset + length));
    if (marker === 0xdc) invalid(); // A later DNL must not redefine checked dimensions.
    offset += length;
    if (marker === 0xda) {
      if (!width || length < 6) invalid();
      sawScan = true;
      // Entropy bytes may contain escaped FF or restart markers, not segments.
      while (offset < bytes.length) {
        const next = bytes.indexOf(0xff, offset);
        if (next < 0) invalid();
        let code = next + 1;
        while (bytes[code] === 0xff) code++;
        if (bytes[code] === 0 || (bytes[code] >= 0xd0 && bytes[code] <= 0xd7)) offset = code + 1;
        else { offset = next; break; }
      }
    }
  }
  invalid();
}

/** { mime, width, height, frames } for an intact PNG, JPEG or GIF within the limits, otherwise null. */
export function inspectPicture(bytes, limits = PICTURE_LIMITS.chat) {
  const type = pictureType(bytes);
  if (!type || bytes.length > (type === 'gif' ? limits.animatedBytes ?? limits.bytes : limits.bytes)) return null;
  try { return { png, gif, jpeg }[type](bytes, limits); } catch (error) {
    // A cut-off file can also end in the middle of a number.
    if (error instanceof DamagedError || error instanceof RangeError) return null;
    throw error;
  }
}

// ---- Videos ----

const MP4_BRANDS = /^(isom|iso[2-9]|mp4[12v]|avc1|av01|hvc1|hev1|dash|M4V[ HP]?|mmp4|msnv|ndas|f4v |3g2a|3gp[4-9]|qt  )$/;

/** { mime, container } when the bytes are a video that a browser may be able to play, otherwise null. */
export function inspectVideo(bytes) {
  if (!bytes || bytes.length < 12) return null;
  if (bytes.toString('latin1', 4, 8) === 'ftyp') {
    const brand = bytes.toString('latin1', 8, 12);
    if (!MP4_BRANDS.test(brand)) return null;
    return brand === 'qt  ' ? { mime: 'video/quicktime', container: 'mov' } : { mime: 'video/mp4', container: 'mp4' };
  }
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    try {
      const header = readElement(bytes, 0);
      const end = header.unknown ? Math.min(bytes.length, 64) : header.end;
      for (let offset = header.dataStart; offset < end;) {
        const child = readElement(bytes, offset);
        if (child.unknown) return null;
        if (child.id === 0x4282 && bytes.toString('latin1', child.dataStart, child.end).replace(/\0+$/, '') === 'webm') {
          return { mime: 'video/webm', container: 'webm' };
        }
        offset = child.end;
      }
    } catch { return null; }
  }
  return null;
}

function readVint(bytes, offset, keepMarker) {
  const first = bytes[offset];
  if (first === undefined || first === 0) throw new DamagedError('Damaged video.');
  const length = Math.clz32(first) - 23;
  if (length > 8 || offset + length > bytes.length) throw new DamagedError('Damaged video.');
  let value = keepMarker ? first : first & (0xff >> length);
  let allOnes = (first & (0xff >> length)) === (0xff >> length);
  for (let i = 1; i < length; i++) {
    value = value * 256 + bytes[offset + i];
    if (bytes[offset + i] !== 0xff) allOnes = false;
  }
  return { value, length, allOnes };
}

export function readElement(bytes, offset) {
  const id = readVint(bytes, offset, true);
  const size = readVint(bytes, offset + id.length, false);
  const dataStart = offset + id.length + size.length;
  if (size.allOnes) return { id: id.value, start: offset, dataStart, end: null, unknown: true };
  const end = dataStart + size.value;
  if (!Number.isSafeInteger(end) || end > bytes.length) throw new DamagedError('Damaged video.');
  return { id: id.value, start: offset, dataStart, end, unknown: false };
}
