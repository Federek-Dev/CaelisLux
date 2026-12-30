import { PAUSE, SOUND, VOICE_LIMITS, unpackVoice } from './shared/voice.mjs';
import { createFilter } from './sound-filter.mjs';
import { BEFORE, FRAME, HOLD, RATE, createGate, loudness } from './sound-parts.mjs';

/**
 * Between the microphone, the speakers, and the app's local part: turns speech into Opus and back, with the codec of the
 * browser engine. It has a thread of its own, see sound-worklet.mjs.
 *
 * From sound.mjs: { from, to }, the two ways to the worklet; { line }, the address of the local part or null; and `wish`es:
 * { gain, gate, noise, muted, hold, holding, testing, watching, even } and { people }. With `hold`, only what you say while `holding`
 * is sent, all of it. Back go { level, open, playing } while testing or watching,
 * { speaking }, { lost } with the address of a line that has ended, and { noFilter } if RNNoise doesn't work here.
 *
 * `even` is for private calls: every piece is as large as the others, because sizes would say something about what is said.
 *
 * In a test, you talk to an echo: as soon as you stop, you hear what the others would have heard. The microphone is off in the
 * meantime, so speakers can't make it howl.
 */

const SPEECH = { codec: 'opus', sampleRate: RATE, numberOfChannels: 1, bitrate: 48_000, opus: { application: 'voip', signal: 'voice', frameDuration: 20_000, complexity: 9 } };
const HEARD = { codec: 'opus', sampleRate: RATE, numberOfChannels: 1 };
const MOST = 40; // people whose voices are decoded. A channel has fewer
const AFTER = 10; // pieces that are still sent after you let go, or the end of a word would be missing
const SELF = 0; // the number under which you hear yourself in a test. No member has it
const LONGEST_ECHO = 500; // pieces, 10 seconds
const SHORTEST_ECHO = HOLD + BEFORE + 12; // a cough or a click isn't worth it

const wish = { gain: 1, gate: null, noise: 'off', muted: true, hold: false, holding: false, testing: false, watching: false, even: false };
const gate = createGate();
let filter; // RNNoise, see sound-filter.mjs. Null: it doesn't work here
let loading = false;
const voices = new Map(); // member -> { decoder, count }
let socket = null;
let player = null;
let encoder = null;
let before = []; // the last pieces that weren't sent
let speaking = false;
let left = 0; // pieces after you've let go of your key for push to talk
let [given, done] = [0, 0]; // pieces for the encoder, and those that came out
let echo = []; // what you've said in a test
let playing = null; // the timer until it was played

const send = (piece) => { if (socket?.readyState === WebSocket.OPEN && socket.bufferedAmount < VOICE_LIMITS.behind) socket.send(piece); };

// ---- What you say ----

function makeEncoder() {
  encoder = new AudioEncoder({
    output(chunk) {
      done++;
      const piece = new Uint8Array(1 + chunk.byteLength);
      piece[0] = SOUND;
      chunk.copyTo(piece.subarray(1));
      if (wish.testing) echo.push(piece.subarray(1));
      else if (piece.length <= 1 + VOICE_LIMITS.piece) send(piece);
      if (!speaking && done === given) sendPause();
    },
    error() { encoder = null; }, // the next piece gets a new one
  });
  [given, done] = [0, 0];
  encoder.configure({ ...SPEECH, bitrateMode: wish.even ? 'constant' : 'variable' });
}
function sendPause() {
  if (!wish.testing) return send(Uint8Array.of(PAUSE));
  const said = echo;
  echo = [];
  if (said.length < SHORTEST_ECHO) return undefined;
  for (const piece of said) hear(SELF, SOUND, piece);
  hear(SELF, PAUSE);
  postMessage({ level: -100, open: false, playing: true });
  playing = setTimeout(() => { playing = null; postMessage({ level: -100, open: false, playing: false }); }, said.length * 20 + 500);
  return undefined;
}
function setSpeaking(on) {
  if (speaking === on) return;
  speaking = on;
  postMessage({ speaking: on });
  if (!on && (!encoder || done === given)) sendPause(); // otherwise the last piece brings it along
}
function encode(samples) {
  if (!encoder) makeEncoder();
  if (encoder.encodeQueueSize > 25) return; // this computer is too slow at the moment
  const data = new AudioData({ format: 'f32-planar', sampleRate: RATE, numberOfFrames: FRAME, numberOfChannels: 1, timestamp: given++ * 20_000, data: samples });
  encoder.encode(data);
  data.close();
}
/** RNNoise takes out noise, and tells what is speech when nobody has set by hand how loud that is. */
const wantsFilter = () => wish.noise === 'strong' || (wish.noise === 'light' && wish.gate === null);
async function loadFilter() {
  loading = true;
  try { filter = await createFilter(await fetch('/rnnoise.wasm')); } catch { noFilter(); }
}
/** Then the browser takes out noise instead, and speech is what is louder than the room. */
function noFilter() {
  filter = null;
  postMessage({ noFilter: true });
}
function runFilter(samples) {
  try { return filter(samples); } catch { noFilter(); return null; }
}
const louder = (samples) => { for (let i = 0; i < samples.length; i++) samples[i] = Math.max(-1, Math.min(1, samples[i] * wish.gain)); return samples; };

/** A piece from the microphone. */
function onPiece({ data }) {
  if (wish.testing ? playing : wish.muted) return;
  if (wantsFilter() && filter === undefined) return; // it takes a moment at the start
  const heard = wantsFilter() && filter ? runFilter(data) : null;
  const taken = heard ? loudness(data) - loudness(heard.clean) : undefined;
  const clean = heard && louder(heard.clean);
  const samples = clean && wish.noise === 'strong' ? clean : louder(data);
  const level = loudness(clean ?? samples);
  const byKey = wish.hold && !wish.testing;
  const speech = gate.feed(level, heard?.speech, taken);
  left = wish.holding ? AFTER : Math.max(0, left - 1);
  const open = byKey ? left > 0 : speech;
  if (wish.testing || wish.watching) postMessage({ level, open, playing: false });
  if (wish.testing && echo.length > LONGEST_ECHO) return quiet();
  if (open) {
    setSpeaking(true);
    for (const piece of [...before, samples]) encode(piece);
    before = [];
  } else {
    setSpeaking(false);
    before = byKey ? [] : [...before.slice(1 - BEFORE), samples]; // nothing from before you press it
  }
  return undefined;
}
function quiet() {
  gate.close();
  left = 0;
  before = [];
  setSpeaking(false);
}

// ---- What the others say ----

function forget(member) {
  const voice = voices.get(member);
  voices.delete(member);
  if (voice && voice.decoder.state !== 'closed') voice.decoder.close();
}
function makeVoice(member) {
  const decoder = new AudioDecoder({
    output(sound) {
      // What a piece has to be, see shared/voice.mjs. Someone could send something else.
      if (sound.numberOfFrames === FRAME && sound.sampleRate === RATE) {
        const samples = new Float32Array(FRAME);
        sound.copyTo(samples, { planeIndex: 0, format: 'f32-planar' });
        player.postMessage({ member, samples }, [samples.buffer]);
      }
      sound.close();
      voice.done++;
      settle(member, voice);
    },
    error() { voices.delete(member); }, // something that isn't Opus. The next piece starts again
  });
  decoder.configure(HEARD);
  const voice = { decoder, count: 0, done: 0, pause: false };
  voices.set(member, voice);
  return voice;
}
/** A pause comes after everything that was said before it. */
function settle(member, voice) {
  if (!voice.pause || voice.done < voice.count) return;
  voice.pause = false;
  player.postMessage({ member, samples: null });
}
function hear(member, kind, bytes) {
  let voice = voices.get(member);
  if (kind === PAUSE) {
    if (!voice) return;
    voice.pause = true;
    return settle(member, voice);
  }
  if (kind !== SOUND || (!voice && voices.size >= MOST)) return;
  voice ??= makeVoice(member);
  if (member !== SELF && voice.decoder.decodeQueueSize > VOICE_LIMITS.burst) return;
  voice.pause = false;
  voice.decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: voice.count++ * 20_000, data: bytes }));
}

/** Null only ends the one before. */
function connect(address) {
  const before = socket;
  socket = null;
  before?.close();
  for (const member of [...voices.keys()]) if (member !== SELF) forget(member);
  if (!address) return;
  const mine = socket = new WebSocket(address);
  socket.binaryType = 'arraybuffer';
  socket.onmessage = ({ data }) => {
    const piece = typeof data !== 'string' && unpackVoice(new Uint8Array(data));
    if (piece && socket === mine && !wish.testing) hear(piece.member, piece.kind, piece.bytes);
  };
  socket.onclose = () => { if (socket === mine) { socket = null; postMessage({ lost: address }); } };
}

onmessage = ({ data: { line, from, to, people, ...change } }) => {
  if (to) player = to;
  if (from) from.onmessage = onPiece;
  if (line !== undefined) connect(line);
  if (people) for (const member of [...voices.keys()]) if (member !== SELF && !people.includes(member)) forget(member);
  if ('gate' in change) gate.fixed = change.gate;
  // Whatever was said before goes the way it was meant to.
  if (['muted', 'hold'].some((name) => name in change && change[name] !== wish[name]) || ('testing' in change && change.testing !== wish.testing)) {
    quiet();
    if (change.testing === false) {
      clearTimeout(playing);
      playing = null;
      echo = [];
      forget(SELF);
      player.postMessage({ member: SELF, samples: null });
    }
  }
  if ('even' in change && change.even !== wish.even && encoder) {
    encoder.close();
    encoder = null;
    speaking = false;
  }
  Object.assign(wish, change);
  if (wantsFilter() && !loading) void loadFilter();
};
