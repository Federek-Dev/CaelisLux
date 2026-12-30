/** Sounds for tests, made by arithmetic: something like a voice, someone who types, and a hum. All between -1 and 1. */

const VOWELS = [[730, 1090, 2440], [270, 2290, 3010], [570, 840, 2410], [530, 1840, 2480], [300, 870, 2240]]; // where they are loud, in hertz
const LOUD = 0.12; // each syllable, on average

/** Four syllables per second. RNNoise takes it for speech, a tone wouldn't be enough. */
export function makeVoice(seconds, rate = 48_000) {
  const out = new Float32Array(seconds * rate);
  const past = VOWELS[0].map(() => [0, 0]);
  const random = makeRandom(5);
  const long = rate / 4; // one syllable
  let [phase, last] = [0, 0];
  for (let i = 0; i < out.length; i++) {
    const [syllable, within] = [Math.floor(i / long), i % long / long];
    phase = (phase + (150 - 30 * within + 15 * Math.sin(syllable * 2) + random()) / rate) % 1;
    const pulse = phase < 0.6 ? 0.5 - 0.5 * Math.cos(Math.PI * phase / 0.4) : 0; // the vocal cords
    const push = pulse - last + 0.002 * random();
    last = pulse;
    const [from, to] = [syllable, syllable + 1].map((number) => VOWELS[number % VOWELS.length]);
    for (const [n, hertz] of from.entries()) { // the mouth, on its way to the next vowel
      const now = hertz + (to[n] - hertz) * Math.max(0, within - 0.6);
      const width = Math.exp(-Math.PI * (70 + 40 * n) / rate);
      const [one, two] = past[n];
      past[n] = [push * now / 500 + 2 * width * Math.cos(2 * Math.PI * now / rate) * one - width * width * two, one];
      out[i] += past[n][0] * [1, 0.7, 0.4][n];
    }
  }
  for (let start = 0; start < out.length; start += long) {
    const part = out.subarray(start, start + long);
    const factor = LOUD / Math.sqrt(part.reduce((sum, value) => sum + value * value, 0) / part.length);
    part.forEach((value, i) => { part[i] = Math.max(-1, Math.min(1, value * factor * Math.min(1, i / long * 10, (1 - i / long) * 6))); });
  }
  return out;
}

/** The same numbers every time, between -1 and 1. */
export function makeRandom(seed) {
  let state = seed;
  return () => { state = (state * 48_271) % 2_147_483_647; return state / 1_073_741_823.5 - 1; };
}

/** Seven keys per second, each one down and up again. */
export function makeTyping(seconds, rate = 48_000) {
  const out = new Float32Array(seconds * rate);
  const random = makeRandom(7);
  for (let key = 0; key < seconds * 7; key++) {
    for (const [delay, loud] of [[0, 0.3], [0.07, 0.12]]) {
      const start = Math.round((key / 7 + 0.03 + 0.01 * random() + delay) * rate);
      for (let i = 0; i < 0.04 * rate && start + i < out.length; i++) out[start + i] += loud * Math.exp(-i / rate * 250) * random();
    }
  }
  return out;
}

/** A fan or a PC: a deep hum with a hiss. */
export function makeHum(seconds, rate = 48_000) {
  const random = makeRandom(11);
  let deep = 0;
  return Float32Array.from({ length: seconds * rate }, (_, i) => { deep = deep * 0.97 + random() * 0.03; return deep * 0.3 + 0.02 * Math.sin(2 * Math.PI * 120 * i / rate) + 0.004 * random(); });
}
