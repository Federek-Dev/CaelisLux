import { CODECS, EXTRA, KEY, NEXT, SCREEN_LIMITS, TONE, createClock, packScreen } from './shared/screen.mjs';
import { createPace, createStrength, fitSize } from './screen-parts.mjs';
import { FRAME, RATE } from './sound-parts.mjs';

/**
 * Turns what you show into small pieces and sends them to the app's local part. The browser engine does the hard part, with
 * the graphics card if that can do it. It has a thread of its own, so the page stays quick.
 *
 * From screens.mjs: { line, pictures, tones, wish }: the address of the local part, two streams (the second one or null),
 * and { height, rate }. Back go { lost } when the line has ended, and { broken } when no encoder works here.
 */

/**
 * What is tried, in this order. Graphics cards know H.264. How strongly a picture is made smaller is decided here for each of
 * them, see createStrength(). Without such a card, the processor does it, with a control of its own and smaller pictures.
 */
const WAYS = [
  { codec: 0, isSteered: true, config: { hardwareAcceleration: 'prefer-hardware', bitrateMode: 'quantizer', avc: { format: 'annexb' } } },
  { codec: 1, most: { height: 720, rate: 30 }, config: { hardwareAcceleration: 'prefer-software', bitrateMode: 'variable', scalabilityMode: 'L1T2' } }, // every second picture can be left out
];
const [STILL, SOON] = [1000, 200]; // ms. When nothing moves on the screen, the last picture is sent again after that: soon until it's sharp
const BUSY = 3; // pictures that wait for the encoder. More are left out
const SECOND = 1000;
const STUCK = 2500; // without a picture, although it has some
const PATIENCE = 500; // ms between two sizes, while a window is being made larger or smaller
const QUIET = 25; // pieces of silence, then nothing is sent any more
const FIRST = 5; // pieces. The engine gives the very first one a time that lies more than 50 ms ahead
const MANY = 200; // pieces for the encoder. After a busy moment, a lot comes at once
const MUSIC = { codec: 'opus', sampleRate: RATE, numberOfChannels: 2, bitrate: 128_000, opus: { application: 'audio', signal: 'music', frameDuration: 20_000 } };

const start = performance.now();
const clock = () => performance.now() - start;
let socket = null;
let pace = null;
let wish = null;
let ways = [...WAYS];
let control = createStrength();
let encoder = null;
let form = null; // what the encoder makes now: { way, width, height, rate, bits }
let formAt = -Infinity;
let doneAt = 0; // when the encoder has finished a picture
let count = 0; // people who watch
let wantKey = true;
let last = null; // the picture on the screen
let sentAt = 0;
let nextAt = 0;
let making = false;
let sizes = []; // of the pictures in the last second: { at, bits }
let skipping = false; // until there's a picture that stands on its own
let sharp = false; // the last picture is as good as it gets
const made = new Map(); // what is known of pictures that the encoder still has, by their time

const send = (piece) => { if (socket.readyState === WebSocket.OPEN && socket.bufferedAmount < SCREEN_LIMITS.bytesBurst) socket.send(piece); };

// ---- Pictures ----

const describe = ({ way: { codec, isSteered, config }, width, height, rate, bits }) => ({ ...config, codec: CODECS[codec], width, height, latencyMode: 'realtime', ...isSteered ? { framerate: wish.rate } : { framerate: rate, bitrate: bits } });

function onPicture(way, chunk, details) {
  doneAt = clock();
  const known = made.get(chunk.timestamp);
  made.delete(chunk.timestamp);
  if (form?.way !== way || !count) return;
  const isKey = chunk.type === 'key';
  const bytes = new Uint8Array(chunk.byteLength);
  chunk.copyTo(bytes);
  const bits = bytes.length * 8;
  if (isKey) skipping = false;
  if (skipping) return;
  if (way.isSteered && known) {
    skipping = control.isTooLarge({ ...known, isKey, bits }, pace.now.bits);
    control.learn({ ...known, isKey, isLost: skipping, bits });
    if (skipping) {
      wantKey = true;
      return void encode(last);
    }
  }
  sizes.push({ at: clock(), bits });
  if (bytes.length <= SCREEN_LIMITS.picture) send(packScreen(isKey ? KEY : details?.svc?.temporalLayerId > 0 ? EXTRA : NEXT, Math.round(chunk.timestamp / 1000), bytes, way.codec));
  else wantKey = true;
}
/** This way doesn't work here, or not any more. The next picture takes the next one. */
function failed(way) {
  if (!ways.includes(way)) return;
  ways = ways.filter((one) => one !== way);
  if (form?.way === way) form = null;
  if (!ways.length) postMessage({ broken: true });
}
/** A new one for each size. Some of those in graphics cards stop without a word when it changes. */
function use(next) {
  if (encoder && encoder.state !== 'closed') encoder.close();
  made.clear();
  skipping = false;
  const mine = encoder = new VideoEncoder({ output(chunk, details) { if (encoder === mine) onPicture(next.way, chunk, details); }, error() { if (encoder === mine) failed(next.way); } });
  mine.configure(describe(next));
}
/** Prepares the encoder for a picture of this size. False: not now. */
async function prepare(frame) {
  const { bits, height: target, rate } = pace.now;
  const size = fitSize(frame.displayWidth, frame.displayHeight, target);
  if (form && form.width === size.width && form.height === size.height) {
    if (!form.way.isSteered && (form.rate !== rate || form.bits !== bits)) {
      Object.assign(form, { rate, bits });
      try { encoder.configure(describe(form)); } catch { failed(form.way); return false; }
    }
    return true;
  }
  if (form && clock() - formAt < PATIENCE) return true; // the old size for a moment longer
  for (const way of [...ways]) {
    const next = { way, ...size, rate, bits };
    const { supported } = await VideoEncoder.isConfigSupported(describe(next)).catch(() => ({}));
    if (!supported) continue; // perhaps only for this size
    if (way.most && (wish.height > way.most.height || wish.rate > way.most.rate)) {
      wish = { height: Math.min(wish.height, way.most.height), rate: Math.min(wish.rate, way.most.rate) };
      pace = createPace(wish);
      return prepare(frame);
    }
    try { use(next); } catch { failed(way); continue; }
    [form, formAt, wantKey] = [next, clock(), true];
    return true;
  }
  postMessage({ broken: true });
  return false;
}
/** `isStill`: it's the same picture as before. */
async function encode(picture, isStill = false) {
  if (making || !count || pace.now.hold) return;
  making = true;
  let frame;
  try {
    // With its own time, because the same picture can be sent twice.
    const now = clock();
    frame = new VideoFrame(picture, { timestamp: Math.round(now * 1000) });
    if (!await prepare(frame) || encoder.encodeQueueSize >= BUSY) return;
    const [isKey, pixels] = [wantKey, form.width * form.height];
    const { bits, rate } = pace.now;
    const strength = form.way.isSteered ? control.choose({ isKey, isStill, pixels, bits, rate }, now) : null;
    made.set(frame.timestamp, { isStill, pixels, strength });
    encoder.encode(frame, { keyFrame: isKey, ...strength !== null && { avc: { quantizer: strength } } });
    wantKey = false;
    sharp = strength === null || control.isSharp(strength);
    sentAt = clock();
  } catch { if (form) failed(form.way); } finally {
    frame?.close();
    making = false;
  }
}
async function readPictures(stream) {
  const reader = stream.getReader();
  for (;;) {
    const { value: frame, done } = await reader.read();
    if (done) return;
    last?.close();
    last = frame;
    const [now, pause] = [clock(), 1000 / pace.now.rate];
    if (now < nextAt - pause / 4) continue;
    nextAt = Math.max(nextAt + pause, now);
    await encode(frame);
  }
}
setInterval(() => {
  if (form && count && encoder.encodeQueueSize >= BUSY && clock() - Math.max(doneAt, formAt) > STUCK) failed(form.way);
  if (last && count && (wantKey || clock() - sentAt > (sharp ? STILL : SOON))) void encode(last, !wantKey);
}, 100);

// ---- Sound ----

/** Every piece gets the time when it was heard here. After a busy moment, many are ready at once, and whoever watches has to know that they are late. */
async function readTones(stream) {
  const heard = createClock(); // the engine's own time for the sound, compared to ours
  let begun = 0; // pieces, up to FIRST
  let silent = QUIET;
  let music = null; // { encoder, given, made, times }: samples that went in and came out, and when those that went in were heard
  const makeMusic = () => {
    const mine = music = { given: 0, made: 0, times: [] };
    mine.encoder = new AudioEncoder({
      output(chunk) {
        mine.made += FRAME;
        while (mine.times[1]?.from < mine.made) mine.times.shift(); // the newest part of it counts, because an older one may be from before a pause
        const bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes);
        if (count && bytes.length <= SCREEN_LIMITS.tone) send(packScreen(TONE, Math.max(0, Math.round(mine.times[0]?.at ?? clock())), bytes));
      },
      error() { if (music === mine) music = null; },
    });
    mine.encoder.configure(MUSIC);
  };
  const reader = stream.getReader();
  for (;;) {
    const { value: sound, done } = await reader.read();
    if (done) return;
    try {
      if (begun < FIRST) begun++;
      else heard.feed(sound.timestamp / 1000, clock());
      const samples = new Float32Array(sound.numberOfFrames);
      let quiet = true;
      for (let channel = 0; quiet && channel < sound.numberOfChannels; channel++) {
        sound.copyTo(samples, { planeIndex: channel, format: 'f32-planar' });
        quiet = samples.every((value) => Math.abs(value) < 1e-4);
      }
      silent = quiet ? silent + 1 : 0;
      if (silent === QUIET && count) send(packScreen(TONE, Math.round(clock()), new Uint8Array(0)));
      if (silent < QUIET && count) {
        if (!music) makeMusic();
        if (music.encoder.encodeQueueSize < MANY) {
          music.times.push({ from: music.given, at: Math.min(clock(), heard.due(sound.timestamp / 1000)) });
          music.given += sound.numberOfFrames;
          music.encoder.encode(sound);
        }
      }
    } catch { music = null; } finally { sound.close(); }
  }
}

onmessage = ({ data: { line, pictures, tones, wish: chosen } }) => {
  wish = chosen;
  pace = createPace(wish);
  socket = new WebSocket(line);
  socket.onmessage = ({ data }) => {
    const { key, ...need } = JSON.parse(data);
    if (key) { wantKey = true; return; }
    if (!count && need.count) wantKey = true;
    ({ count } = need);
    const now = clock();
    sizes = sizes.filter(({ at }) => now - at < SECOND);
    if (count) pace.feed({ ...need, used: sizes.reduce((sum, { bits }) => sum + bits, 0), strength: form?.way.isSteered ? control.mean : null }, now);
  };
  socket.onclose = () => postMessage({ lost: true });
  readPictures(pictures).catch(() => {});
  if (tones) readTones(tones).catch(() => {});
};
