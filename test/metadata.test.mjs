import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { inspectPicture, inspectVideo, readOrientation } from '../node/media.mjs';
import { MetadataError, cleanPicture, cleanVideo } from '../node/metadata.mjs';
import { PICTURE_LIMITS } from '../shared/files.mjs';

const JPEG = await readFile(new URL('./fixtures/sample.jpg', import.meta.url));
const PNG = await readFile(new URL('./fixtures/sample.png', import.meta.url));
const GIF = await readFile(new URL('./fixtures/animated.gif', import.meta.url));
// These checks came with the code from an earlier app.
const fixture = (name) => readFile(new URL(`./fixtures/${name}`, import.meta.url));
const SECRETS = ['SecretCam', 'GPS-48.8584N', 'XMP-secret', 'IPTC-secret', 'comment-secret', 'text-secret', 'late-secret', 'thumbnail-secret'];

function assertClean(bytes) {
  const text = bytes.toString('latin1');
  for (const secret of SECRETS) assert.equal(text.includes(secret), false, `${secret} must be removed`);
}

/** Big-endian TIFF with Make, Orientation and a GPS pointer, plus unreferenced "GPS" text. */
function exifTiff(orientation) {
  const tiff = Buffer.alloc(120);
  tiff.write('MM', 0, 'latin1');
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(3, 8);
  const entry = (index, tag, type, count, value) => {
    const at = 10 + index * 12;
    tiff.writeUInt16BE(tag, at); tiff.writeUInt16BE(type, at + 2); tiff.writeUInt32BE(count, at + 4);
    if (type === 3) tiff.writeUInt16BE(value, at + 8); else tiff.writeUInt32BE(value, at + 8);
  };
  entry(0, 0x010f, 2, 10, 60); // Make -> "SecretCam"
  entry(1, 0x0112, 3, 1, orientation);
  entry(2, 0x8825, 4, 1, 80); // GPS IFD
  tiff.writeUInt32BE(0, 46);
  tiff.write('SecretCam\0', 60, 'latin1');
  tiff.write('GPS-48.8584N 02.2945E', 80, 'latin1');
  return tiff;
}

const segment = (marker, body) => {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
};

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'latin1');
  data.copy(chunk, 8);
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, 8 + data.length)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + data.length);
  return chunk;
}

function pngChunks(bytes) {
  const list = [];
  for (let offset = 8; offset < bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    list.push({ type: bytes.toString('latin1', offset + 4, offset + 8), data: bytes.subarray(offset + 8, offset + 8 + length) });
    offset += 12 + length;
  }
  return list;
}

function jpegSegments(bytes) {
  const list = [];
  for (let offset = 2; offset < bytes.length;) {
    const marker = bytes[offset + 1];
    if (marker === 0xda || marker === 0xd9) { list.push({ marker }); break; }
    const length = bytes.readUInt16BE(offset + 2);
    list.push({ marker, body: bytes.subarray(offset + 4, offset + 2 + length) });
    offset += 2 + length;
  }
  return list;
}

test('JPEG: EXIF, GPS, XMP, IPTC, comments and thumbnails are removed; orientation and colour data stay', () => {
  const icc = segment(0xe2, Buffer.concat([Buffer.from('ICC_PROFILE\0\x01\x01', 'latin1'), Buffer.from('color-profile-bytes')]));
  const adobe = segment(0xee, Buffer.from([0x41, 0x64, 0x6f, 0x62, 0x65, 0, 100, 0, 0, 0, 0, 1]));
  const thumbJfif = segment(0xe0, Buffer.concat([Buffer.from('JFIF\0\x01\x02\x01\x00\x48\x00\x48\x01\x01', 'latin1'), Buffer.from('thumbnail-secret'.slice(0, 3))]));
  const original = jpegSegments(JPEG);
  assert.equal(original[0].marker, 0xe0, 'the fixture starts with JFIF');
  const firstSegmentLength = JPEG.readUInt16BE(4);
  const rest = JPEG.subarray(4 + firstSegmentLength);
  const dirty = Buffer.concat([
    JPEG.subarray(0, 2), thumbJfif,
    segment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), exifTiff(6)])),
    segment(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>XMP-secret</x:xmpmeta>', 'latin1')),
    segment(0xed, Buffer.from('Photoshop 3.0\0IPTC-secret', 'latin1')),
    segment(0xfe, Buffer.from('comment-secret', 'latin1')),
    icc, adobe, rest,
  ]);
  assert.equal(inspectPicture(dirty).mime, 'image/jpeg');
  const { bytes, removed } = cleanPicture(dirty);
  assertClean(bytes);
  assert.ok(removed.includes('EXIF') && removed.includes('XMP') && removed.includes('IPTC') && removed.includes('comment') && removed.includes('thumbnail'));
  const segments = jpegSegments(bytes);
  assert.deepEqual(segments.slice(0, 2).map((item) => item.marker), [0xe0, 0xe1], 'JFIF, then the orientation-only EXIF');
  assert.equal(segments[0].body.length, 14, 'JFIF without a thumbnail');
  assert.equal(readOrientation(segments[1].body.subarray(6)), 6);
  assert.ok(segments.some((item) => item.marker === 0xe2 && item.body.toString('latin1').startsWith('ICC_PROFILE')), 'ICC profile kept');
  assert.ok(segments.some((item) => item.marker === 0xee), 'Adobe colour transform kept');
  assert.deepEqual(inspectPicture(bytes), inspectPicture(dirty));
  const [stored, shown] = [inspectPicture(JPEG), inspectPicture(bytes)];
  assert.deepEqual([shown.width, shown.height], [stored.height, stored.width], 'the size as people see it');
  assert.ok(bytes.subarray(bytes.length - rest.length).equals(rest), 'image data is copied unchanged');
  assert.ok(dirty.toString('latin1').includes('SecretCam'), 'the input is not modified');
});

test('JPEG without metadata, or with orientation 1, gets no EXIF segment at all', () => {
  const plain = cleanPicture(JPEG).bytes;
  assert.ok(plain.equals(JPEG), 'a clean JPEG stays byte-identical');
  const upright = Buffer.concat([JPEG.subarray(0, 2), segment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), exifTiff(1)])), JPEG.subarray(2)]);
  const cleaned = cleanPicture(upright).bytes;
  assert.equal(jpegSegments(cleaned).some((item) => item.marker === 0xe1), false);
  assertClean(cleaned);
});

test('PNG: text, EXIF and time chunks are removed; orientation and colour chunks stay', () => {
  const chunks = pngChunks(PNG);
  const build = (list) => Buffer.concat([PNG.subarray(0, 8), ...list.map((item) => pngChunk(item.type, item.data))]);
  const ihdr = chunks[0];
  const others = chunks.slice(1, -1);
  const dirty = build([
    ihdr,
    { type: 'gAMA', data: Buffer.from([0, 0, 0xb1, 0x8f]) },
    { type: 'tEXt', data: Buffer.from('Comment\0text-secret', 'latin1') },
    { type: 'iTXt', data: Buffer.from('XML:com.adobe.xmp\0\0\0\0\0<x>XMP-secret</x>', 'latin1') },
    { type: 'eXIf', data: exifTiff(8) },
    { type: 'tIME', data: Buffer.from([7, 234, 10, 29, 12, 0, 0]) },
    ...others,
    { type: 'zTXt', data: Buffer.from('late\0\0late-secret', 'latin1') },
    chunks.at(-1),
  ]);
  assert.equal(inspectPicture(dirty).mime, 'image/png');
  const { bytes } = cleanPicture(dirty);
  assertClean(bytes);
  const types = pngChunks(bytes).map((item) => item.type);
  assert.deepEqual(types.filter((type) => type !== 'IDAT'), ['IHDR', 'gAMA', 'eXIf', 'IEND']);
  assert.ok(types.indexOf('eXIf') < types.indexOf('IDAT'), 'eXIf comes before the image data');
  assert.equal(readOrientation(pngChunks(bytes).find((item) => item.type === 'eXIf').data), 8);
  assert.deepEqual(inspectPicture(bytes), inspectPicture(dirty));
  assert.ok(cleanPicture(PNG).bytes.equals(PNG), 'a clean PNG stays byte-identical');
});

test('GIF: comments and XMP are removed; animation and looping stay', () => {
  const tableBits = GIF[10] & 128 ? 3 * (2 ** ((GIF[10] & 7) + 1)) : 0;
  const head = GIF.subarray(0, 13 + tableBits);
  const comment = Buffer.concat([Buffer.from([0x21, 0xfe, 14]), Buffer.from('comment-secret', 'latin1'), Buffer.from([0])]);
  const xmp = Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from('XMP DataXMP', 'latin1'), Buffer.from([10]), Buffer.from('XMP-secret', 'latin1'), Buffer.from([0])]);
  const dirty = Buffer.concat([head, comment, xmp, GIF.subarray(head.length)]);
  assert.equal(inspectPicture(dirty).frames, 2);
  const { bytes, removed } = cleanPicture(dirty);
  assertClean(bytes);
  assert.ok(removed.includes('XMP') && removed.includes('comment'));
  assert.deepEqual(inspectPicture(bytes), inspectPicture(GIF));
  assert.equal(bytes.toString('latin1').includes('NETSCAPE2.0'), GIF.toString('latin1').includes('NETSCAPE2.0'), 'looping is kept');
  assert.ok(cleanPicture(GIF).bytes.equals(GIF), 'a clean GIF stays byte-identical');
});

test('what hides behind the end of a picture is cut off', () => {
  // Phones append more pictures to a JPEG, and some editors leave the uncropped original behind the new one.
  for (const picture of [JPEG, PNG, GIF]) {
    const dirty = Buffer.concat([picture, Buffer.from('late-secret'), JPEG]);
    assert.equal(inspectPicture(dirty), null);
    const { bytes, removed } = cleanPicture(dirty);
    assert.ok(bytes.equals(picture));
    assert.deepEqual(removed, ['appended data']);
  }
});

test('damaged pictures are refused instead of being sent unchanged', () => {
  for (const picture of [JPEG, PNG, GIF]) for (const length of [picture.length - 10, 40, 14]) {
    assert.throws(() => cleanPicture(picture.subarray(0, length)), MetadataError);
    assert.equal(inspectPicture(picture.subarray(0, length)), null);
  }
  assert.throws(() => cleanPicture(Buffer.from('not a picture')), MetadataError);
});

test('videos: the place, the title and the device are gone, and nothing else moves', async () => {
  for (const [name, container, gone] of [['phone.mp4', 'mp4', ['loci', 'Holiday', 'ABC-123']], ['phone.mov', 'mov', ['48.8584', 'Holiday']],
    ['screen.webm', 'webm', ['48.8584', 'Holiday', 'ABC-123']], ['live.webm', 'webm', ['ABC-123']]]) {
    const video = await fixture(`video/${name}`);
    assert.equal(inspectVideo(video).container, container);
    for (const part of gone) assert.ok(video.includes(part), `${name} has ${part} before`);
    const { bytes, removed } = cleanVideo(video);
    assert.equal(bytes.length, video.length);
    for (const part of gone) assert.equal(bytes.includes(part), false, `${name}: ${part}`);
    assert.ok(removed.length);
    assert.throws(() => cleanVideo(video.subarray(0, 900)), MetadataError);
  }
});

test('what counts as a picture or a video is decided by the contents and the limits', () => {
  assert.deepEqual(inspectPicture(PNG), { mime: 'image/png', width: 320, height: 180, frames: 1 });
  assert.equal(inspectPicture(GIF).frames, 2);
  assert.equal(inspectPicture(GIF, { ...PICTURE_LIMITS.chat, frames: 1 }), null);
  assert.equal(inspectPicture(GIF, { ...PICTURE_LIMITS.chat, framePixels: 100 }), null);
  assert.equal(inspectPicture(PNG, { ...PICTURE_LIMITS.chat, side: 40 }), null);
  assert.equal(inspectPicture(PNG, { ...PICTURE_LIMITS.chat, pixels: 100 }), null);
  // An animated picture may have more bytes than a still one.
  assert.ok(inspectPicture(GIF, { ...PICTURE_LIMITS.chat, bytes: 10, animatedBytes: 10_000 }));
  assert.equal(inspectPicture(PNG, { ...PICTURE_LIMITS.chat, bytes: 10, animatedBytes: 10_000 }), null);
  for (const other of ['<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>', '<!doctype html><script></script>', '%PDF-1.7 and more', '']) {
    assert.equal(inspectPicture(Buffer.from(other)), null);
    assert.equal(inspectVideo(Buffer.from(other)), null);
  }
});
