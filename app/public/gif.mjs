/**
 * Cuts a part out of an animated GIF. Browsers can't do that themselves: a canvas only takes the first picture. The
 * colours stay exactly as they are, because only their numbers are copied. Nothing in here needs a page.
 */

const damaged = () => new Error('This GIF is damaged.');

/** Takes a GIF apart: { width, height, head, palette, loop, frames }. Throws when something is wrong with it. */
export function readGif(bytes) {
  let at = 0;
  const need = (count) => { if (at + count > bytes.length) throw damaged(); };
  const byte = () => { need(1); return bytes[at++]; };
  const word = () => byte() | (byte() << 8);
  const take = (count) => { need(count); at += count; return bytes.subarray(at - count, at); };
  const colors = (flags) => (flags & 128 ? take(3 * 2 ** ((flags & 7) + 1)) : null);
  /** Data comes in blocks of up to 255 bytes. */
  function blocks() {
    const parts = [];
    for (let length = byte(); length; length = byte()) parts.push(take(length));
    const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let end = 0;
    for (const part of parts) { all.set(part, end); end += part.length; }
    return all;
  }

  if (!/^GIF8[79]a$/.test(String.fromCharCode(...take(6)))) throw damaged();
  const [width, height] = [word(), word()];
  const head = take(3); // colour table, background and pixel shape
  const palette = colors(head[0]);
  const frames = [];
  let loop = null; // how often it repeats. Without this, it plays once
  let control = null; // belongs to the next frame
  for (;;) {
    const kind = byte();
    if (kind === 0x3b) break;
    if (kind === 0x21) {
      const label = byte();
      const data = blocks();
      if (label === 0xf9 && data.length >= 4) control = { disposal: (data[0] >> 2) & 7, transparent: data[0] & 1 ? data[3] : null, delay: data[1] | (data[2] << 8) };
      else if (label === 0xff && /^(NETSCAPE2\.0|ANIMEXTS1\.0)$/.test(String.fromCharCode(...data.subarray(0, 11))) && data[11] === 1) loop = data[12] | (data[13] << 8);
      continue; // comments and the like are left out
    }
    if (kind !== 0x2c) throw damaged();
    const place = { left: word(), top: word(), width: word(), height: word() };
    const flags = byte();
    const own = colors(flags);
    const bits = byte();
    if (bits < 1 || bits > 8 || !place.width || !place.height) throw damaged();
    frames.push({ disposal: 0, transparent: null, delay: 0, ...control, ...place, interlaced: Boolean(flags & 64), flags, palette: own, bits, data: blocks() });
    control = null;
  }
  if (!width || !height || !frames.length) throw damaged();
  return { width, height, head, palette, loop, frames };
}

/** Unpacks the pixels of a frame (LZW). Each code stands for something that was already written further up. */
export function unpack(data, bits, count) {
  const pixels = new Uint8Array(count);
  const [start, length] = [new Uint32Array(4096), new Uint32Array(4096)];
  const clear = 1 << bits;
  let [size, next, written, last, lastLength] = [bits + 1, clear + 2, 0, -1, 0];
  let [at, buffer, filled] = [0, 0, 0];
  while (written < count) {
    while (filled < size) {
      if (at >= data.length) throw damaged();
      buffer |= data[at++] << filled;
      filled += 8;
    }
    const code = buffer & ((1 << size) - 1);
    buffer >>>= size;
    filled -= size;
    if (code === clear) { [size, next, last] = [bits + 1, clear + 2, -1]; continue; }
    if (code === clear + 1) break;
    if (last >= 0 && next < 4096) {
      start[next] = last;
      length[next++] = lastLength + 1;
      if (next === 1 << size && size < 12) size++;
    }
    const begin = written;
    if (code < clear) pixels[written++] = code;
    else {
      if (code >= next) throw damaged();
      const from = start[code];
      const many = Math.min(length[code], count - written);
      for (let i = 0; i < many; i++) pixels[written++] = pixels[from + i]; // may run into what it writes itself
    }
    last = begin;
    lastLength = written - begin;
  }
  if (written < count) throw damaged();
  return pixels;
}

/** Packs pixels the same way. Returns the finished blocks, with the empty one at the end. */
export function pack(pixels, bits) {
  const clear = 1 << bits;
  let out = new Uint8Array(Math.max(1024, pixels.length >> 1));
  let [length, block] = [1, 0]; // the first byte of each block says how long it is
  let [size, next, buffer, filled] = [bits + 1, clear + 2, 0, 0];
  const [keys, codes] = [new Int32Array(16384).fill(-1), new Uint16Array(16384)];
  function put(value) {
    if (length + 3 > out.length) { const more = new Uint8Array(out.length * 2); more.set(out); out = more; }
    out[length++] = value;
    if (length - block === 256) { out[block] = 255; block = length++; }
  }
  function write(code) {
    buffer |= code << filled;
    filled += size;
    while (filled >= 8) { put(buffer & 255); buffer >>>= 8; filled -= 8; }
  }
  write(clear);
  let prefix = pixels[0];
  for (let i = 1; i < pixels.length; i++) {
    const key = (prefix << 8) | pixels[i];
    let slot = Math.imul(key, 0x9e3779b1) >>> 18;
    while (keys[slot] !== -1 && keys[slot] !== key) slot = (slot + 1) & 16383;
    if (keys[slot] === key) { prefix = codes[slot]; continue; }
    write(prefix);
    if (next === 4096) {
      write(clear);
      keys.fill(-1);
      [size, next] = [bits + 1, clear + 2];
    } else {
      if (next >= 1 << size) size++;
      keys[slot] = key;
      codes[slot] = next++;
    }
    prefix = pixels[i];
  }
  write(prefix);
  if (next < 4096 && next >= 1 << size) size++;
  write(clear + 1);
  if (filled) put(buffer & 255);
  if (length - block > 1) { out[block] = length - block - 1; block = length++; }
  out[block] = 0;
  return out.subarray(0, block + 1);
}

/**
 * Cuts `part` ({ x, y, width, height } in whole pixels) out of a GIF from readGif() and gives it the size `width` ×
 * `height`, which may be smaller. Calls `pause()` between frames, so the page can stay responsive. Returns the bytes
 * of the new GIF, or null as soon as it needs more than `most`.
 */
export async function cutGif(gif, part, { width, height, most = Infinity, pause = () => {} }) {
  const word = (number) => [number & 255, number >> 8];
  // Which pixel of the old picture each new one shows.
  const columns = Array.from({ length: width }, (_, i) => part.x + Math.floor((i + 0.5) * part.width / width));
  const rows = Array.from({ length: height }, (_, i) => part.y + Math.floor((i + 0.5) * part.height / height));
  const from = (list, value) => { const index = list.findIndex((one) => one >= value); return index < 0 ? list.length : index; };

  const pieces = [];
  let size = 0;
  const add = (...bytes) => { for (const piece of bytes) { pieces.push(piece); size += piece.length; } };
  add(new TextEncoder().encode('GIF89a'), Uint8Array.from([...word(width), ...word(height), ...gif.head]));
  if (gif.palette) add(gif.palette);
  if (gif.loop !== null) add(Uint8Array.from([0x21, 0xff, 11, ...new TextEncoder().encode('NETSCAPE2.0'), 3, 1, ...word(gif.loop), 0]));

  for (const frame of gif.frames) {
    await pause();
    const [left, right] = [from(columns, frame.left), from(columns, frame.left + frame.width)];
    const [top, bottom] = [from(rows, frame.top), from(rows, frame.top + frame.height)];
    const empty = left >= right || top >= bottom;
    // A frame that lies outside still counts for the time: one invisible pixel takes its place.
    const place = empty ? [0, 0, 1, 1] : [left, top, right - left, bottom - top];
    const [disposal, transparent] = empty ? [1, 0] : [frame.disposal, frame.transparent];
    let pixels = new Uint8Array(1);
    if (!empty) {
      const all = unpack(frame.data, frame.bits, frame.width * frame.height);
      const lines = frame.interlaced ? interlacedLines(frame.height) : null;
      pixels = new Uint8Array(place[2] * place[3]);
      let at = 0;
      for (let row = top; row < bottom; row++) {
        const line = rows[row] - frame.top;
        const offset = (lines ? lines[line] : line) * frame.width - frame.left;
        for (let column = left; column < right; column++) pixels[at++] = all[offset + columns[column]];
      }
    }
    const bits = Math.max(2, frame.bits);
    add(Uint8Array.from([0x21, 0xf9, 4, (disposal << 2) | (transparent === null ? 0 : 1), ...word(frame.delay), transparent ?? 0, 0,
      0x2c, ...place.flatMap(word), frame.flags & ~64])); // no longer interlaced
    if (frame.palette) add(frame.palette);
    add(Uint8Array.of(bits), pack(pixels, bits));
    if (size > most) return null;
  }
  add(Uint8Array.of(0x3b));
  const bytes = new Uint8Array(size);
  let end = 0;
  for (const piece of pieces) { bytes.set(piece, end); end += piece.length; }
  return bytes;
}

/** Where each line of an interlaced frame is stored. */
function interlacedLines(height) {
  const lines = new Uint32Array(height);
  let stored = 0;
  for (const [first, step] of [[0, 8], [4, 8], [2, 4], [1, 2]]) for (let line = first; line < height; line += step) lines[line] = stored++;
  return lines;
}
