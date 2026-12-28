import { DamagedError, crc32, inspectVideo, pictureType, readElement, readOrientation } from './media.mjs';

/**
 * Takes location, camera and other hidden data out of pictures and videos before they are sent. This comes from
 * an earlier app. Pictures keep only what is needed to look right: pixels, colours, transparency, animation and which way
 * is up. In videos, the places with such data are overwritten with zeros, so nothing else in the file moves.
 *
 * Any doubt means: not sent.
 */

export class MetadataError extends Error {}

function fail() { throw new MetadataError('Hidden data couldn’t be removed.'); }

/** A TIFF structure containing only the orientation tag. */
function orientationTiff(orientation) {
  const tiff = Buffer.alloc(26);
  tiff.write('MM', 0, 'latin1');
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8); // one entry
  tiff.writeUInt16BE(0x0112, 10); // Orientation
  tiff.writeUInt16BE(3, 12); // SHORT
  tiff.writeUInt32BE(1, 14); // count
  tiff.writeUInt16BE(orientation, 18);
  tiff.writeUInt32BE(0, 22); // no next IFD
  return tiff;
}

function startsWith(bytes, offset, text) {
  return bytes.length >= offset + text.length && bytes.toString('latin1', offset, offset + text.length) === text;
}

function stripJpeg(bytes) {
  const out = [Buffer.from([0xff, 0xd8])];
  const removed = new Set();
  let jfif = null;
  let orientation = null;
  const kept = [];
  let offset = 2;
  let ended = false;
  while (offset < bytes.length && !ended) {
    if (bytes[offset] !== 0xff) fail();
    const markerStart = offset;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined) fail();
    if (marker === 0xd9) { kept.push(Buffer.from([0xff, 0xd9])); ended = true; break; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) fail();
    if (offset + 2 > bytes.length) fail();
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) fail();
    const body = bytes.subarray(offset + 2, offset + length);
    const segment = bytes.subarray(markerStart, offset + length);
    offset += length;

    if (marker === 0xda) {
      // Start of scan: copy the header, then the entropy-coded data up to the next real marker.
      let end = offset;
      while (end < bytes.length) {
        const next = bytes.indexOf(0xff, end);
        if (next < 0 || next + 1 >= bytes.length) fail();
        const following = bytes[next + 1];
        if (following === 0x00 || (following >= 0xd0 && following <= 0xd7) || following === 0xff) { end = next + 1; continue; }
        end = next;
        break;
      }
      kept.push(segment, bytes.subarray(offset, end));
      offset = end;
      continue;
    }
    if (marker === 0xe0) { // APP0
      if (startsWith(body, 0, 'JFIF\0') && body.length >= 14 && !jfif) {
        // Keep version and pixel density only; drop any embedded thumbnail.
        jfif = Buffer.concat([Buffer.from([0xff, 0xe0, 0x00, 0x10]), Buffer.from('JFIF\0', 'latin1'), body.subarray(5, 12), Buffer.from([0, 0])]);
        if (body.length > 14) removed.add('thumbnail');
      } else removed.add('APP0');
      continue;
    }
    if (marker === 0xe1) { // APP1: EXIF or XMP
      if (startsWith(body, 0, 'Exif\0\0')) {
        orientation ??= readOrientation(body.subarray(6));
        removed.add('EXIF');
      } else removed.add(startsWith(body, 0, 'http://ns.adobe.com/') ? 'XMP' : 'APP1');
      continue;
    }
    if (marker === 0xe2 && startsWith(body, 0, 'ICC_PROFILE\0')) { kept.push(segment); continue; }
    if (marker === 0xee && startsWith(body, 0, 'Adobe')) { kept.push(segment); continue; } // needed to decode colours
    if ((marker >= 0xe2 && marker <= 0xef) || marker === 0xfe) {
      removed.add(marker === 0xfe ? 'comment' : marker === 0xed ? 'IPTC' : `APP${marker - 0xe0}`);
      continue;
    }
    kept.push(segment);
  }
  if (!ended) fail();
  // Phones put more pictures behind the first one, and careless programs leave parts of older versions there.
  if (offset !== bytes.length) removed.add('appended data');
  if (jfif) out.push(jfif);
  if (orientation && orientation !== 1) {
    const exif = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), orientationTiff(orientation)]);
    const header = Buffer.from([0xff, 0xe1, 0, 0]);
    header.writeUInt16BE(exif.length + 2, 2);
    out.push(header, exif);
  }
  out.push(...kept);
  return { bytes: Buffer.concat(out), removed: [...removed] };
}

// Chunks needed to display a PNG correctly. Everything else (tEXt, zTXt, iTXt, eXIf, tIME, private chunks) is dropped.
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'cICP', 'mDCV', 'cLLI', 'bKGD', 'pHYs']);

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'latin1');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

function stripPng(bytes) {
  const out = [bytes.subarray(0, 8)];
  const removed = new Set();
  let orientation = null;
  let insertedOrientation = false;
  let offset = 8;
  let ended = false;
  const pending = [];
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) fail();
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    const chunk = bytes.subarray(offset, end);
    offset = end;
    if (type === 'eXIf') {
      orientation ??= readOrientation(chunk.subarray(8, 8 + length));
      removed.add('EXIF');
      continue;
    }
    if (!PNG_KEEP.has(type)) {
      removed.add(['tEXt', 'zTXt', 'iTXt'].includes(type) ? 'text' : type);
      continue;
    }
    if (type === 'IDAT' && !insertedOrientation) {
      insertedOrientation = true;
      // eXIf must come before the image data. Its position is only known once every pre-IDAT chunk is read.
      pending.push('orientation');
    }
    pending.push(chunk);
    if (type === 'IEND') { ended = true; break; }
  }
  if (!ended) fail();
  if (offset !== bytes.length) removed.add('appended data');
  for (const item of pending) {
    if (item === 'orientation') {
      if (orientation && orientation !== 1) out.push(pngChunk('eXIf', orientationTiff(orientation)));
    } else out.push(item);
  }
  return { bytes: Buffer.concat(out), removed: [...removed] };
}

function stripGif(bytes) {
  if (bytes.length < 14) fail();
  let offset = 13 + ((bytes[10] & 128) ? 3 * (2 ** ((bytes[10] & 7) + 1)) : 0);
  if (offset > bytes.length) fail();
  const out = [bytes.subarray(0, offset)];
  const removed = new Set();
  const skipBlocks = () => {
    while (offset < bytes.length) {
      const size = bytes[offset++];
      if (size === 0) return;
      offset += size;
    }
    fail();
  };
  while (offset < bytes.length) {
    const start = offset;
    const marker = bytes[offset++];
    if (marker === 0x3b) {
      if (offset !== bytes.length) removed.add('appended data');
      out.push(bytes.subarray(start, offset));
      return { bytes: Buffer.concat(out), removed: [...removed] };
    }
    if (marker === 0x21) {
      const label = bytes[offset++];
      if (label === 0xff) {
        if (offset + 12 > bytes.length || bytes[offset] !== 11) fail();
        const identifier = bytes.toString('latin1', offset + 1, offset + 12);
        offset += 12;
        skipBlocks();
        // Looping settings are needed for animation; other application data (such as XMP) is dropped.
        if (identifier === 'NETSCAPE2.0' || identifier === 'ANIMEXTS1.0') out.push(bytes.subarray(start, offset));
        else removed.add(identifier.startsWith('XMP Data') ? 'XMP' : 'application data');
      } else if (label === 0xfe) {
        skipBlocks();
        removed.add('comment');
      } else if (label === 0xf9) {
        if (offset + 6 > bytes.length) fail();
        offset += 6;
        out.push(bytes.subarray(start, offset));
      } else fail();
      continue;
    }
    if (marker !== 0x2c || offset + 9 > bytes.length) fail();
    const packed = bytes[offset + 8];
    offset += 9 + ((packed & 128) ? 3 * (2 ** ((packed & 7) + 1)) : 0);
    offset++; // LZW minimum code size
    if (offset > bytes.length) fail();
    skipBlocks();
    out.push(bytes.subarray(start, offset));
  }
  fail();
}

/** Returns { bytes, removed } with a cleaned copy of a PNG, JPEG or GIF, or throws MetadataError. */
export function cleanPicture(input) {
  const type = pictureType(input);
  if (!type) fail();
  let result;
  try { result = { png: stripPng, gif: stripGif, jpeg: stripJpeg }[type](input); } catch (error) {
    if (error instanceof MetadataError || error instanceof RangeError) fail();
    throw error;
  }
  if (pictureType(result.bytes) !== type || result.bytes.length > input.length + 64) fail();
  return result;
}

// ---- Videos ----
// MP4 and MOV consist of boxes: [size][type][contents]. Boxes with hidden data become "free" boxes of the same size.

const XMP_UUID = 'be7acfcb97a942e89c71999491e3afac';
const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'mvex', 'moof', 'traf']);
const METADATA = new Set(['udta', 'meta']);

function readBox(bytes, offset, limit) {
  if (offset + 8 > limit) throw new DamagedError('Damaged video.');
  let size = bytes.readUInt32BE(offset);
  const type = bytes.toString('latin1', offset + 4, offset + 8);
  let header = 8;
  if (size === 1) {
    if (offset + 16 > limit) throw new DamagedError('Damaged video.');
    const big = bytes.readBigUInt64BE(offset + 8);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new DamagedError('Damaged video.');
    size = Number(big);
    header = 16;
  } else if (size === 0) size = limit - offset;
  if (size < header || offset + size > limit) throw new DamagedError('Damaged video.');
  return { type, start: offset, header, end: offset + size };
}

function neutralize(bytes, box) {
  // Same size, so every offset in the file stays right. The payload is zeroed.
  bytes.write('free', box.start + 4, 'latin1');
  bytes.fill(0, box.start + box.header, box.end);
}

function cleanBoxes(bytes, start, end, depth, found) {
  if (depth > 8) throw new DamagedError('Damaged video.');
  for (let offset = start; offset < end;) {
    const box = readBox(bytes, offset, end);
    if (METADATA.has(box.type)) { neutralize(bytes, box); found.push(box.type); }
    else if (box.type === 'uuid' && box.end - box.start >= box.header + 16 &&
        bytes.toString('hex', box.start + box.header, box.start + box.header + 16) === XMP_UUID) { neutralize(bytes, box); found.push('xmp'); }
    else if (CONTAINERS.has(box.type)) cleanBoxes(bytes, box.start + box.header, box.end, depth + 1, found);
    offset = box.end;
  }
}

// -- WebM: EBML elements; Tags and Attachments become Void elements of exactly the same size.

const SEGMENT = 0x18538067;
const CLUSTER = 0x1f43b675;
const TOP_LEVEL = new Set([0x114d9b74, 0x1549a966, 0x1654ae6b, CLUSTER, 0x1c53bb6b, 0x1043a770, 0x1254c367, 0x1941a469]);
const WEBM_METADATA = new Set([0x1254c367 /* Tags */, 0x1941a469 /* Attachments */]);
const INFO = 0x1549a966;
const INFO_METADATA = new Set([0x7ba9 /* Title */, 0x4461 /* DateUTC */]);

function voidElement(bytes, element) {
  // Void = ID 0xEC + a size + zeros, covering exactly the bytes the old element used.
  const total = element.end - element.start;
  if (total < 2) throw new DamagedError('Damaged video.');
  bytes.fill(0, element.start, element.end);
  bytes[element.start] = 0xec;
  if (total - 2 <= 126) { bytes[element.start + 1] = 0x80 | (total - 2); return; }
  let size = total - 9; // an 8-byte size
  bytes[element.start + 1] = 0x01;
  for (let i = 8; i >= 2; i--) { bytes[element.start + i] = size % 256; size = Math.floor(size / 256); }
}

/** End of an unknown-size Cluster: the first element that belongs to the Segment rather than the Cluster. */
function clusterEnd(bytes, start) {
  for (let offset = start; offset < bytes.length;) {
    const child = readElement(bytes, offset);
    if (TOP_LEVEL.has(child.id)) return offset;
    if (child.unknown) throw new DamagedError('Damaged video.');
    offset = child.end;
  }
  return bytes.length;
}

function cleanWebm(bytes, found) {
  const header = readElement(bytes, 0);
  if (header.unknown) throw new DamagedError('Damaged video.');
  for (let offset = header.end; offset < bytes.length;) {
    const segment = readElement(bytes, offset);
    const end = segment.unknown ? bytes.length : segment.end;
    if (segment.id === SEGMENT) {
      for (let inner = segment.dataStart; inner < end;) {
        const child = readElement(bytes, inner);
        if (child.unknown) {
          if (child.id !== CLUSTER) throw new DamagedError('Damaged video.');
          inner = clusterEnd(bytes, child.dataStart);
          continue;
        }
        if (child.end > end) throw new DamagedError('Damaged video.');
        if (WEBM_METADATA.has(child.id)) { voidElement(bytes, child); found.push(child.id === 0x1254c367 ? 'tags' : 'attachments'); }
        else if (child.id === INFO) {
          for (let field = child.dataStart; field < child.end;) {
            const item = readElement(bytes, field);
            if (item.unknown || item.end > child.end) throw new DamagedError('Damaged video.');
            if (INFO_METADATA.has(item.id)) { voidElement(bytes, item); found.push(item.id === 0x7ba9 ? 'title' : 'date'); }
            field = item.end;
          }
        }
        inner = child.end;
      }
    }
    offset = end;
  }
}

/** Returns { bytes, removed } with a cleaned copy of an MP4, MOV or WebM video, or throws MetadataError. */
export function cleanVideo(input) {
  const video = inspectVideo(input);
  if (!video) fail();
  const bytes = Buffer.from(input);
  const removed = [];
  try {
    if (video.container === 'webm') cleanWebm(bytes, removed);
    else cleanBoxes(bytes, 0, bytes.length, 0, removed);
  } catch (error) {
    if (error instanceof DamagedError || error instanceof RangeError) fail();
    throw error;
  }
  return { bytes, removed };
}
