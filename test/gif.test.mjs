import assert from 'node:assert/strict';
import test from 'node:test';
import { cutGif, pack, readGif, unpack } from '../app/public/gif.mjs';
import { inspectPicture } from '../node/media.mjs';
import { cleanPicture } from '../node/metadata.mjs';
import { PICTURE_LIMITS } from '../shared/files.mjs';
import { makeGif, trickyGif } from './helpers/gif.mjs';

/** What a browser shows for each frame: numbers for the colours, -1 for see-through. Written apart from the code it checks. */
function play(bytes) {
  const gif = readGif(bytes);
  const { width, height } = gif;
  let canvas = Array(width * height).fill(-1);
  const colorOf = (frame, pixel) => { const list = frame.palette ?? gif.palette; return (list[pixel * 3] << 16) | (list[pixel * 3 + 1] << 8) | list[pixel * 3 + 2]; };
  const shown = gif.frames.map((frame) => {
    const before = [...canvas];
    const pixels = unpack(frame.data, frame.bits, frame.width * frame.height);
    const lines = Array.from({ length: frame.height }, (_, line) => line);
    const order = frame.interlaced ? [...lines.filter((n) => n % 8 === 0), ...lines.filter((n) => n % 8 === 4), ...lines.filter((n) => n % 4 === 2), ...lines.filter((n) => n % 2 === 1)] : lines;
    order.forEach((line, row) => { for (let i = 0; i < frame.width; i++) {
      const pixel = pixels[row * frame.width + i];
      if (pixel !== frame.transparent) canvas[(frame.top + line) * width + frame.left + i] = colorOf(frame, pixel);
    } });
    const picture = [...canvas];
    if (frame.disposal === 2) for (let y = 0; y < frame.height; y++) canvas.fill(-1, (frame.top + y) * width + frame.left, (frame.top + y) * width + frame.left + frame.width);
    if (frame.disposal === 3) canvas = before;
    return { picture, delay: frame.delay };
  });
  return { width, height, loop: gif.loop, shown };
}

test('packing: what goes in comes out again, for every length and number of colours', () => {
  let seed = 1;
  const random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed >> 8; };
  for (const bits of [2, 3, 5, 7, 8]) {
    // Around the places where codes get longer and where the table is full.
    for (const count of [1, 2, 3, 4, 5, 28, 29, 30, 31, 125, 126, 253, 254, 255, 256, 257, 509, 510, 3838, 3839, 3840, 3841, 4094, 4095, 4096, 20_000]) {
      for (const make of [() => random() % (1 << bits), () => 1, (_, i) => (i >> 4) % (1 << bits)]) {
        const pixels = Uint8Array.from({ length: count }, make);
        const blocks = pack(pixels, bits);
        const parts = [];
        let at = 0;
        while (blocks[at]) { parts.push(blocks.subarray(at + 1, at + 1 + blocks[at])); at += 1 + blocks[at]; }
        assert.equal(at, blocks.length - 1);
        assert.deepEqual(unpack(Buffer.concat(parts), bits, count), pixels, `${bits} bits, ${count} pixels`);
      }
    }
  }
});

test('a part of a GIF moves exactly like the whole one', async () => {
  const source = trickyGif();
  const whole = play(source);
  assert.ok(new Set(whole.shown.map(({ picture }) => picture.join())).size > 20); // the test picture really moves
  for (const part of [{ x: 0, y: 0, width: 120, height: 80 }, { x: 0, y: 21, width: 120, height: 40 }, { x: 37, y: 11, width: 60, height: 20 }, { x: 119, y: 79, width: 1, height: 1 }]) {
    const bytes = await cutGif(readGif(source), part, part);
    const cut = play(bytes);
    assert.deepEqual([cut.width, cut.height, cut.loop, cut.shown.length], [part.width, part.height, 3, whole.shown.length]);
    cut.shown.forEach(({ picture, delay }, index) => {
      const expected = [];
      for (let y = 0; y < part.height; y++) expected.push(...whole.shown[index].picture.slice((part.y + y) * 120 + part.x, (part.y + y) * 120 + part.x + part.width));
      assert.equal(delay, whole.shown[index].delay);
      assert.deepEqual(picture, expected, `frame ${index} of ${JSON.stringify(part)}`);
    });
    // The app and the server have to accept it, and comments are gone.
    assert.deepEqual(inspectPicture(Buffer.from(bytes)), { mime: 'image/gif', width: part.width, height: part.height, frames: 24 });
    assert.ok(cleanPicture(Buffer.from(bytes)));
    assert.equal(Buffer.from(bytes).includes('secret'), false);
  }
});

test('a GIF can get smaller, and stops when it needs too much space', async () => {
  const gif = readGif(makeGif({ width: 300, height: 200, frames: 6 }));
  const part = { x: 0, y: 50, width: 300, height: 100 };
  const half = await cutGif(gif, part, { width: 150, height: 50 });
  assert.deepEqual(inspectPicture(Buffer.from(half), PICTURE_LIMITS.banner), { mime: 'image/gif', width: 150, height: 50, frames: 6 });
  const { shown } = play(half);
  const full = play(await cutGif(gif, part, part)).shown;
  assert.equal(shown[3].picture[10 * 150 + 20], full[3].picture[21 * 300 + 41]);
  assert.equal(await cutGif(gif, part, { ...part, most: 1000 }), null);
  let pauses = 0;
  await cutGif(gif, part, { ...part, pause: async () => { pauses++; } });
  assert.equal(pauses, 6);
});

test('damaged GIFs are noticed', async () => {
  const good = makeGif({ width: 20, height: 20, frames: 2 });
  for (const bad of [Buffer.from('GIF89a'), Buffer.from('nothing like a GIF'), good.subarray(0, good.length - 1), good.subarray(0, 900)]) assert.throws(() => readGif(bad), /damaged/);
  const gif = readGif(good);
  gif.frames[1].data = gif.frames[1].data.subarray(0, 50);
  await assert.rejects(cutGif(gif, { x: 0, y: 0, width: 20, height: 20 }, { width: 20, height: 20 }), /damaged/);
});
