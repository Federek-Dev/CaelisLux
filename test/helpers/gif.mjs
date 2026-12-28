/** Animated GIFs for tests. Their pixels aren't compressed, so this doesn't depend on the code it checks. */

const word = (number) => [number & 255, number >> 8];

/** `frames` are { left, top, width, height, pixels, delay, disposal, transparent, interlaced, palette }. 128 colours. */
export function buildGif({ width, height, palette, frames, loop = 0 }) {
  const parts = [Buffer.from([...Buffer.from('GIF89a'), ...word(width), ...word(height), 0xf6, 0, 0]), palette,
    Buffer.from([0x21, 0xff, 11, ...Buffer.from('NETSCAPE2.0'), 3, 1, ...word(loop), 0]), Buffer.from([0x21, 0xfe, 6, ...Buffer.from('secret'), 0])];
  for (const { left = 0, top = 0, width: wide = width, height: high = height, pixels, delay = 8, disposal = 0, transparent = null, interlaced = false, palette: own = null } of frames) {
    parts.push(Buffer.from([0x21, 0xf9, 4, (disposal << 2) | (transparent === null ? 0 : 1), ...word(delay), transparent ?? 0, 0,
      0x2c, ...word(left), ...word(top), ...word(wide), ...word(high), (own ? 0x86 : 0) | (interlaced ? 0x40 : 0)]));
    if (own) parts.push(own);
    parts.push(Buffer.from([7]));
    const lines = Array.from({ length: high }, (_, line) => line);
    const order = interlaced ? [[0, 8], [4, 8], [2, 4], [1, 2]].flatMap(([first, step]) => lines.filter((line) => line >= first && (line - first) % step === 0)) : lines;
    // Codes of 8 bits without any compression: starting over (128) early enough keeps them from growing.
    const codes = [];
    let count = 0;
    for (const line of order) {
      for (let i = 0; i < wide; i++) {
        if (count++ % 120 === 0) codes.push(128);
        codes.push(pixels[line * wide + i]);
      }
    }
    codes.push(129);
    for (let i = 0; i < codes.length; i += 255) {
      const block = codes.slice(i, i + 255);
      parts.push(Buffer.from([block.length, ...block]));
    }
    parts.push(Buffer.from([0]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

export const rainbow = (turn = 0) => Buffer.from(Array.from({ length: 128 }, (_, i) => [128 + Math.round(127 * Math.sin(i / 20 + turn)), i * 2, 255 - i]).flat());

/** A GIF of about width × height × frames bytes, for the size limits. Its colours move sideways. */
export function makeGif({ width, height, frames, delay = 8 }) {
  return buildGif({ width, height, palette: rainbow(), frames: Array.from({ length: frames }, (_, frame) => ({
    delay, pixels: Uint8Array.from({ length: width * height }, (__, i) => (i % width + Math.floor(i / width) + frame * 6) % 128) })) });
}

/** A small GIF with everything that makes them difficult: parts of the picture, see-through pixels, clearing, own colours, interlacing. */
export function trickyGif({ width = 120, height = 80, frames = 24 } = {}) {
  let seed = 7;
  const random = (most) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % most; };
  const list = [{ pixels: Uint8Array.from({ length: width * height }, (_, i) => (i * 7 + Math.floor(i / width) * 3) % 128), disposal: 1 }];
  for (let i = 1; i < frames; i++) {
    const place = { left: random(width - 10), top: random(height - 10) };
    const size = { width: 1 + random(width - place.left), height: 1 + random(height - place.top) };
    const transparent = i % 2 ? random(128) : null;
    // Partly flat areas, partly noise, so the packing meets long and short repetitions.
    const pixels = Uint8Array.from({ length: size.width * size.height }, (_, at) => (at % 5 === 0 && transparent !== null ? transparent : at % size.width < size.width / 2 ? i : random(128)));
    list.push({ ...place, ...size, pixels, transparent, disposal: i % 4, interlaced: i % 3 === 0, delay: 3 + random(20), palette: i % 5 === 0 ? rainbow(i) : null });
  }
  return buildGif({ width, height, palette: rainbow(), frames: list, loop: 3 });
}
