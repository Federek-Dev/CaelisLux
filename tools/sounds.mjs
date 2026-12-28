/**
 * Makes the sounds for voice channels and calls: app/public/sound-*.wav. Run it again after a change here: node tools/sounds.mjs
 *
 * The instrument is a soft electric piano, and a thumb piano when a friend calls. Up means coming or on, and down means going or off. Everything is calculated, so nobody
 * else has rights to it. Each of them was chosen by ear, so listen to a sound after changing it.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RATE = 48_000;
const LONGEST = 1.6; // seconds, for those that aren't played again and again
const [G2, A2, D3, E3, FIS3, G3, A3, B3, C4, CIS4, D4, E4, FIS4, G4, A4, B4] = [98, 110, 146.83, 164.81, 185, 196, 220, 246.94, 261.63, 277.18, 293.66, 329.63, 369.99, 392, 440, 493.88]; // Hz

/** What a strike is made of: [times the pitch of the note, how loud, how fast it fades (seconds)]. */
const INSTRUMENTS = {
  keys: { partials: [[1, 1, 0.21], [2, 0.36, 0.14], [3, 0.17, 0.09], [4, 0.05, 0.06], [5, 0.04, 0.045], [7, 0.03, 0.03]], attack: 0.006, knock: 0.02 },
  thumbs: { partials: [[1, 1, 0.3], [2, 0.1, 0.16], [5.4, 0.1, 0.045]], attack: 0.005, knock: 0.03 },
};

/**
 * Where the instrument stands. The echoes: how many, when the first one comes, over how long, how fast they fade (all in seconds), and
 * how loud. `wide` is how far the left and the right side are out of tune, and `hand` how fast a hand stops a note.
 */
const ROOMS = {
  near: { echoes: 160, first: 0.006, span: 0.08, fade: 0.03, level: 0.028, wide: 0.0007, hand: 0.022 },
  small: { echoes: 360, first: 0.008, span: 0.2, fade: 0.055, level: 0.034, wide: 0.0014, hand: 0.045 },
  large: { echoes: 700, first: 0.009, span: 0.36, fade: 0.1, level: 0.03, wide: 0.0007, hand: 0.022 },
};

/** Notes in a rhythm. Each one: [on which beat, pitch, level, after how many beats the hand stops it, ring, side]. A beat takes `beat` seconds. */
const tune = (beat, notes, more = {}) => notes.map(([on, pitch, level, end, ring = 0.85, side = null], i) => ({ at: +(on * beat).toFixed(3), pitch, level, ring, side: side ?? ((i * 2) % 3 - 1) * 0.22, end: +(end * beat).toFixed(3), ...more }));

/**
 * Each note: { at, pitch, level, ring, side, end, to, over, open, swell }. `ring` makes it fade faster or slower, `side` puts it to the left (-1) or
 * right (1), and at `end` the hand stops it. It can slide `to` another pitch within `over` seconds, while the sound gets duller
 * or clearer: `open` is [Hz at the start, Hz at the end]. With `swell` (seconds), it comes slowly instead of with a strike. `loud` is how loud it seems to the ear, in dB.
 * `on` is the instrument, if it isn't the piano. With `loop`, it's played again and again, and that's how long one turn takes (seconds).
 */
export const RECIPES = {
  // You, or someone else, came in.
  join: { room: 'near', loud: -26, notes: [{ at: 0, pitch: D4, level: 0.8, ring: 0.6, side: -0.2, end: 0.09 }, { at: 0.08, pitch: G4, level: 0.8, ring: 0.7, side: 0.2, end: 0.28 }] },
  // You left: the same way back.
  leave: { room: 'near', loud: -26, notes: [{ at: 0, pitch: G4, level: 0.75, ring: 0.6, side: 0.2, end: 0.1 }, { at: 0.09, pitch: D4, level: 0.9, ring: 0.8, side: -0.2, end: 0.3 }] },
  // Someone else left: higher, softer, and further away.
  left: { room: 'large', loud: -29, notes: [{ at: 0, pitch: B4, level: 0.7, ring: 0.8, side: 0.3 }, { at: 0.12, pitch: E4, level: 0.8, side: -0.3 }] },
  // Two short taps, held with the hand: down for muted, and up when the others can hear you again.
  muted: { room: 'small', loud: -27, notes: [{ at: 0, pitch: E4, level: 0.75, ring: 0.6, end: 0.05 }, { at: 0.075, pitch: B3, level: 1, ring: 0.7, end: 0.14 }] },
  unmuted: { room: 'small', loud: -27, notes: [{ at: 0, pitch: B3, level: 0.85, ring: 0.6, end: 0.05 }, { at: 0.075, pitch: E4, level: 0.95, ring: 0.7, end: 0.16 }] },
  // You come up again from under water, or go down. They're a pair: the same beginning and rhythm, but deafening sinks and gets duller.
  deafened: { room: 'large', loud: -27, notes: [{ at: 0, pitch: B3, to: FIS3, over: 0.15, level: 0.7, ring: 0.6, side: -0.3, open: [2200, 500] }, { at: 0, pitch: FIS4, to: CIS4, over: 0.15, level: 0.5, ring: 0.6, side: 0.3, open: [2200, 500] },
    { at: 0.16, pitch: FIS3, level: 0.6, ring: 0.65, side: -0.3, open: [1000, 450], over: 0.3 }, { at: 0.16, pitch: CIS4, level: 0.6, ring: 0.7, side: 0.3, open: [1000, 450], over: 0.3 }] },
  undeafened: { room: 'large', loud: -26, notes: [{ at: 0, pitch: B3, to: E4, over: 0.15, level: 0.7, ring: 0.6, side: -0.3, open: [300, 3400] }, { at: 0, pitch: FIS4, to: B4, over: 0.15, level: 0.5, ring: 0.6, side: 0.3, open: [300, 3400] },
    { at: 0.16, pitch: E4, level: 0.7, side: -0.3 }, { at: 0.16, pitch: B4, level: 0.6, side: 0.3 }] },
  // A screen opens: two notes that come slowly, and a tap on top.
  shared: { room: 'small', loud: -26, notes: [{ at: 0, pitch: G3, level: 0.6, ring: 1.6, side: -0.4, open: [300, 2600], over: 0.2, swell: 0.12, end: 0.42 }, { at: 0, pitch: D4, level: 0.6, ring: 1.6, side: 0, open: [300, 2600], over: 0.2, swell: 0.12, end: 0.42 }, { at: 0.17, pitch: A4, level: 0.7, ring: 0.9, side: 0.4, end: 0.45 }] },
  // And it closes: it begins just like the start, but the tap is lower and everything is darker. So they're a pair, and nobody has left.
  unshared: { room: 'small', loud: -27, notes: [{ at: 0, pitch: G3, level: 0.6, ring: 1.6, side: -0.4, open: [300, 1500], over: 0.2, swell: 0.12, end: 0.36 }, { at: 0, pitch: D4, level: 0.6, ring: 1.6, side: 0, open: [300, 1500], over: 0.2, swell: 0.12, end: 0.36 }, { at: 0.17, pitch: B3, level: 0.8, ring: 0.9, side: 0.4, end: 0.36 }] },
  // A friend calls you: it climbs up like a question, and then once more from a bit higher.
  ringing: { on: 'thumbs', room: 'small', loud: -25, loop: 3.55, notes: tune(0.15, [
    [0, G3, 0.75, 0.9, 0.95, -0.2], [1, B3, 0.7, 0.9, 0.95, 0.2], [2, D4, 0.75, 0.9, 0.95, 0], [3, FIS4, 0.82, 3.5, 1.3, -0.2],
    [8, A3, 0.75, 0.9, 0.95, 0.2], [9, C4, 0.7, 0.9, 0.95, 0], [10, E4, 0.75, 0.9, 0.95, -0.2], [11, G4, 0.82, 5, 1.3, 0.2],
    [3, G2, 0.3, 4, 1.7, -0.35], [3.047, D3, 0.282, 4, 1.7, 0.35], [11, A2, 0.3, 5, 1.7, -0.35], [11.047, E3, 0.282, 5, 1.7, 0.35]]) },
  // It rings for your friend: two steps, a short breath, and two more that go a bit higher, as if you heard them through a door.
  calling: { room: 'large', loud: -31, loop: 3.19, notes: tune(0.15, [[0, D4, 0.7, 0.9], [1, G4, 0.7, 3], [3.6, D4, 0.65, 5.9], [4.6, A4, 0.6, 8.8, 1.25]], { open: [900, 900] }) },
};

/** Numbers from -1 to 1 that look random but are the same every time. */
function makeNoise(seed) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 31 - 1;
  };
}

function strike(sides, note, { partials, attack, knock }, { wide, hand }, seed) {
  const { at, pitch, level, ring = 1, side = 0, end = Infinity, to = pitch, over = 1, open = null, swell = attack } = note;
  const start = Math.round(at * RATE);
  const noise = makeNoise(seed);
  sides.forEach((out, index) => {
    const loud = level * Math.sqrt(0.5 * (1 + (index ? side : -side) * 0.6));
    const detuned = 1 + (index ? wide : -wide); // makes it wider and a little alive
    const turns = partials.map(() => 0);
    let felt = 0;
    for (let i = start; i < out.length; i++) {
      const time = (i - start) / RATE;
      const moved = Math.min(1, time / over);
      const along = moved * moved * (3 - 2 * moved);
      const now = pitch * (to / pitch) ** along * detuned;
      const edge = open && open[0] * (open[1] / open[0]) ** along;
      const rise = time < swell ? 0.5 - 0.5 * Math.cos(Math.PI * time / swell) : 1;
      const held = time > end ? Math.exp((end - time) / hand) : 1;
      let value = 0;
      partials.forEach(([times, share, fade], p) => {
        const hertz = now * times;
        turns[p] += hertz / RATE;
        const dull = edge ? 1 / Math.sqrt(1 + (hertz / edge) ** 4) : 1;
        value += share * dull * Math.exp(-time / (fade * ring * (300 / pitch) ** 0.3)) * Math.sin(2 * Math.PI * turns[p]);
      });
      felt += 0.12 * (noise() - felt); // the mallet itself
      out[i] += loud * rise * held * (value + knock * 4 * felt * Math.exp(-time / 0.008));
    }
  });
}

/** Without its echoes, it would sound as if it came from inside your head. */
function addRoom(sides, { echoes, first, span, fade, level }) {
  return sides.map((dry, index) => {
    const noise = makeNoise(index ? 4242 : 1717);
    const all = Array.from({ length: echoes }, () => {
      const time = first + (noise() * 0.5 + 0.5) * span;
      return [Math.round(time * RATE), Math.sign(noise()) * Math.exp(-time / fade) * level];
    });
    const wet = new Float64Array(dry.length);
    for (const [late, share] of all) for (let i = late; i < dry.length; i++) wet[i] += dry[i - late] * share;
    let soft = 0;
    return dry.map((value, i) => value + (soft += 0.26 * (wet[i] - soft)));
  });
}

/**
 * The loudest moment (43 ms), in dB as the ear hears it. That's the A curve, which leaves out much of what is low or very high:
 * four filters against the low sounds, and two against the high ones.
 */
export function loudnessOf(sides) {
  const size = 2048;
  const powers = new Float64Array(Math.ceil(sides[0].length / size));
  for (const side of sides) {
    let line = Float64Array.from(side, (value) => value * 1.2589);
    for (const [hertz, high] of [[20.6, true], [20.6, true], [107.7, true], [737.9, true], [12_194, false], [12_194, false]]) {
      const share = 1 - Math.exp(-2 * Math.PI * hertz / RATE);
      let low = 0;
      line = line.map((value) => { low += share * (value - low); return high ? value - low : low; });
    }
    line.forEach((value, i) => { powers[Math.floor(i / size)] += value * value / size / sides.length; });
  }
  return 10 * Math.log10(Math.max(...powers));
}

/** Both sides of a sound, as numbers from -1 to 1. */
export function render({ on = 'keys', room, notes, loud, loop = null }) {
  let sides = [0, 1].map(() => new Float64Array(Math.ceil(Math.max(LONGEST, loop ?? 0) * RATE)));
  notes.forEach((note, index) => strike(sides, note, INSTRUMENTS[on], ROOMS[room], 11 + index * 7));
  sides = addRoom(sides, ROOMS[room]);
  const gain = 10 ** ((loud - loudnessOf(sides)) / 20);
  // It ends where nobody hears it any more, with a short fade.
  let length = sides[0].length;
  while (length > 0 && sides.every((side) => Math.abs(side[length - 1] * gain) < 0.0015)) length--;
  const fade = Math.round(0.06 * RATE);
  length = Math.min(length + fade, sides[0].length);
  const whole = loop ? Math.round(loop * RATE) : length;
  return sides.map((side) => {
    const out = new Float64Array(whole);
    out.set(side.slice(0, length).map((value, i) => value * gain * Math.min(1, (length - 1 - i) / fade)));
    return out;
  });
}

/** As a WAV file with 16 bits. */
export function wavOf(sides) {
  const data = Buffer.alloc(44 + sides[0].length * 4);
  data.write('RIFF', 0);
  data.writeUInt32LE(data.length - 8, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(2, 22);
  data.writeUInt32LE(RATE, 24);
  data.writeUInt32LE(RATE * 4, 28);
  data.writeUInt16LE(4, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(data.length - 44, 40);
  for (let i = 0; i < sides[0].length; i++) sides.forEach((side, index) => data.writeInt16LE(Math.max(-32_768, Math.min(32_767, Math.round(side[i] * 32_767))), 44 + i * 4 + index * 2));
  return data;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const folder = fileURLToPath(new URL('../app/public/', import.meta.url));
  for (const [name, recipe] of Object.entries(RECIPES)) {
    const sides = render(recipe);
    writeFileSync(path.join(folder, `sound-${name}.wav`), wavOf(sides));
    console.log(`sound-${name}.wav`, (sides[0].length / RATE).toFixed(2), 's');
  }
}
