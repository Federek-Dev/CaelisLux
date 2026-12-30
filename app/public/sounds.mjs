/** Caelis' sounds, played with the Web Audio API from this page's own files. tools/sounds.mjs makes those for voice channels. */

const SOUNDS = { message: ['/sound-message.wav', 0.9], notification: ['/sound-notification.mp3', 0.9], connected: ['/sound-connected.wav', 0.8] };
/**
 * For voice channels. `join` is for everyone who comes, `leave` for you and `left` for someone else. They come from the speakers that you've chosen there.
 * "Do not disturb" doesn't silence them: whoever is in one has chosen to be there.
 */
const VOICE = ['join', 'leave', 'left', 'muted', 'unmuted', 'deafened', 'undeafened', 'shared', 'unshared'];
/** These say what is true now. So when you change it again at once, the one before stops. */
const STATES = ['muted', 'unmuted', 'deafened', 'undeafened'];
/** For calls: `ringing` when a friend calls you, and `calling` while it rings for them. They go on until someone answers. */
const RINGS = ['ringing', 'calling'];
for (const name of [...VOICE, ...RINGS]) SOUNDS[name] = [`/sound-${name}.wav`, 1];

const contexts = { page: null, voice: null };
const buffers = new Map();
const playedAt = new Map();
let speaker = '';
let state = null; // { source, gain } of the last one of STATES
let on = true;
let quiet = false; // "do not disturb"

export function setSounds(value) { on = value; }
export function setQuiet(value) { quiet = value; }

function contextFor(name) {
  const kind = VOICE.includes(name) || RINGS.includes(name) ? 'voice' : 'page';
  if (!contexts[kind]) {
    contexts[kind] = new AudioContext();
    if (kind === 'voice' && speaker) contexts.voice.setSinkId(speaker).catch(() => {});
  }
  return contexts[kind];
}
/** The speakers for voice channels. '' are the usual ones. */
export function setSpeaker(id) {
  speaker = id;
  contexts.voice?.setSinkId(id).catch(() => {}); // it stays where it is
}

function load(name) {
  if (!buffers.has(name)) {
    const coming = fetch(SOUNDS[name][0]).then((response) => response.arrayBuffer()).then((bytes) => contextFor(name).decodeAudioData(bytes));
    coming.catch(() => buffers.delete(name));
    buffers.set(name, coming);
  }
  return buffers.get(name);
}
/** You're about to be in a voice channel. Then everything has to be heard at once, also while a game keeps the PC busy. */
export function prepareVoice() { for (const name of VOICE) load(name).catch(() => {}); }

/** Plays a sound, unless sounds are off. `force` is for "Listen" in the settings. */
export async function play(name, { force = false } = {}) {
  // Several messages at once give one sound.
  if (((!on || (quiet && !VOICE.includes(name))) && !force) || Date.now() - (playedAt.get(name) ?? 0) < 300) return;
  playedAt.set(name, Date.now());
  try {
    const context = contextFor(name);
    const buffer = await load(name);
    // A browser allows sound only after a click or a key. Until then it stays silent instead of catching up later.
    if (context.state !== 'running') await Promise.race([context.resume(), new Promise((resolve) => setTimeout(resolve, 300))]);
    if (context.state !== 'running') return;
    const source = new AudioBufferSourceNode(context, { buffer });
    const gain = new GainNode(context, { gain: SOUNDS[name][1] });
    source.connect(gain).connect(context.destination);
    if (STATES.includes(name)) {
      if (state) {
        state.gain.gain.setTargetAtTime(0, context.currentTime, 0.012);
        state.source.stop(context.currentTime + 0.08);
      }
      state = { source, gain };
    }
    source.start();
  } catch { /* Without a sound, then. */ }
}

/** Plays a sound of a call again and again, until you call what this gives back. `own`: you're the one who calls, so it's heard with "do not disturb" too. */
export function ring(name, { own = false } = {}) {
  if (!on || (quiet && !own)) return () => {};
  let ended = false;
  let end = () => { ended = true; };
  void (async () => {
    try {
      const context = contextFor(name);
      const buffer = await load(name);
      await context.resume();
      if (ended) return;
      const source = new AudioBufferSourceNode(context, { buffer, loop: true });
      const gain = new GainNode(context, { gain: SOUNDS[name][1] });
      source.connect(gain).connect(context.destination);
      source.start();
      end = () => {
        gain.gain.setTargetAtTime(0, context.currentTime, 0.03);
        source.stop(context.currentTime + 0.2);
      };
    } catch { /* The card is there without a sound, too. */ }
  })();
  return () => end();
}
