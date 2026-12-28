import { KEY, TONE, createClock, unpackScreen } from './shared/screen.mjs';
import { FRAME, RATE } from './sound-parts.mjs';

/**
 * Turns the pieces of someone's screen into pictures again and paints them. It has a thread of its own, so nothing jerks
 * when the page is busy.
 *
 * From screens.mjs: { line, canvas, sound }: the address of the local part, what to paint on, and the way to the speakers.
 * Back go { size } whenever it's a different one, { playing } when pictures begin or stop to come, { newer } if the format is
 * unknown here, and { lost } when the line has ended.
 */

const SPARE = 40; // ms that every picture waits, so that uneven ones still move evenly
const MOST = 6; // pictures that wait. A decoder has only a few
const LARGEST = 4096;
const REPORT = 500;
const AWAY = 4000; // ms without a picture. A still screen sends one every second
const MUSIC = { codec: 'opus', sampleRate: RATE, numberOfChannels: 2 };

const clock = createClock();
let socket = null;
let canvas = null;
let paper = null;
let speakers = null;
let decoder = null;
let codec = null; // of the decoder
let fresh = false; // what comes next can be decoded
let mistakes = 0;
let askedAt = -Infinity;
let shownAt = null;
let playing = false;
let size = '';
let late = []; // of the pieces since the last report, in ms
let music = null;
const waiting = []; // { frame, due }

const now = () => performance.now();
const tell = (text) => { if (socket.readyState === WebSocket.OPEN) socket.send(text); };
function needKey() {
  fresh = false;
  if (now() - askedAt < 1500) return;
  askedAt = now();
  tell('key');
}

function makeDecoder(name) {
  if (decoder && decoder.state !== 'closed') decoder.close();
  const mine = decoder = new VideoDecoder({
    output(frame) {
      if (decoder !== mine || frame.displayWidth > LARGEST || frame.displayHeight > LARGEST) return frame.close();
      waiting.push({ frame, due: clock.due(frame.timestamp / 1000) + SPARE });
      while (waiting.length > MOST) waiting.shift().frame.close();
      return undefined;
    },
    error() {
      if (decoder !== mine) return;
      codec = null;
      mistakes++;
      needKey();
    },
  });
  // After several mistakes, it goes on without the graphics card.
  mine.configure({ codec: name, optimizeForLatency: true, ...mistakes > 2 && { hardwareAcceleration: 'prefer-software' } });
  codec = name;
}
function onPicture({ kind, time, codec: name, bytes }) {
  if (name === undefined) return postMessage({ newer: true });
  if (kind === KEY) {
    try { if (codec !== name || decoder.state !== 'configured') makeDecoder(name); } catch { codec = null; return needKey(); }
    fresh = true;
  }
  if (!fresh) return needKey();
  if (decoder.decodeQueueSize > 30) return needKey(); // this computer is too slow at the moment
  try { decoder.decode(new EncodedVideoChunk({ type: kind === KEY ? 'key' : 'delta', timestamp: time * 1000, data: bytes })); } catch { codec = null; needKey(); }
  return undefined;
}

function onTone(bytes) {
  if (!speakers) return;
  if (!bytes.length) return void speakers.postMessage(null);
  if (!music) {
    music = new AudioDecoder({
      output(sound) {
        // What a piece has to be, see shared/screen.mjs. Someone could send something else.
        if (sound.numberOfFrames === FRAME && sound.sampleRate === RATE && sound.numberOfChannels === 2) {
          const sides = [0, 1].map((planeIndex) => { const samples = new Float32Array(FRAME); sound.copyTo(samples, { planeIndex, format: 'f32-planar' }); return samples; });
          speakers.postMessage(sides, sides.map(({ buffer }) => buffer));
        }
        sound.close();
      },
      error() { music = null; },
    });
    music.configure(MUSIC);
  }
  if (music.decodeQueueSize < 50) music.decode(new EncodedAudioChunk({ type: 'key', timestamp: 0, data: bytes }));
}

/** With every picture of your own screen: the newest one whose time has come. */
function paint() {
  requestAnimationFrame(paint);
  let frame = null;
  while (waiting.length && waiting[0].due <= now()) {
    frame?.close();
    ({ frame } = waiting.shift());
  }
  if (!frame) return;
  const { displayWidth: width, displayHeight: height } = frame;
  if (size !== `${width} ${height}`) {
    size = `${width} ${height}`;
    Object.assign(canvas, { width, height });
    postMessage({ size: { width, height } });
  }
  paper.drawImage(frame, 0, 0);
  frame.close();
  shownAt = now();
  mistakes = 0;
  if (!playing) postMessage({ playing: playing = true });
}

onmessage = ({ data }) => {
  ({ canvas, sound: speakers } = data);
  paper = canvas.getContext('2d', { alpha: false });
  socket = new WebSocket(data.line);
  socket.binaryType = 'arraybuffer';
  socket.onmessage = ({ data: piece }) => {
    const known = typeof piece !== 'string' && unpackScreen(new Uint8Array(piece));
    if (!known) return;
    late.push(clock.feed(known.time, now()));
    if (known.kind === TONE) onTone(known.bytes);
    else onPicture(known);
  };
  socket.onclose = () => postMessage({ lost: true });
  setInterval(() => {
    if (late.length) tell(`late ${Math.min(99_999, Math.round(late.reduce((sum, one) => sum + one, 0) / late.length))}`);
    late = [];
    if (playing && now() - shownAt > AWAY) {
      postMessage({ playing: playing = false });
      needKey();
    }
  }, REPORT);
  paint();
};
