/** The arithmetic behind voice channels: when something is loud enough to be sent, and how voices are played without gaps. */

export const RATE = 48_000; // samples per second
export const FRAME = 960; // samples in 20 ms, one piece of sound

/** How loud samples are, in decibels: 0 is as loud as it gets, and -100 is silence. */
export function loudness(samples) {
  let sum = 0;
  for (const value of samples) sum += value * value;
  return Math.max(-100, 10 * Math.log10(sum / samples.length + 1e-10));
}

const BLOCK = 25; // pieces
const BLOCKS = 6;
const ABOVE = 10; // decibels over the noise in the room
const LEAST = -50; // the browser makes quiet sounds louder, so a lower one would let everything through
const MOST = -35;
const SPEECH = -55; // the same for what surely is speech
const [SURE, STILL] = [0.8, 0.5]; // how likely it has to be speech, before and after it began
export const HOLD = 25; // pieces that are still sent after the last loud one, so that the ends of words stay
/**
 * Decides which pieces are sent. With `fixed`, that's everything above this many decibels. Without it (null), it's what
 * sound-filter.mjs takes for speech. If that isn't there, it listens to how quiet the room gets: there's a short pause in every
 * few seconds of speech, and what remains then is the noise.
 */
export function createGate(fixed = null) {
  let quietest = Array(BLOCKS).fill(LEAST - ABOVE);
  let count = 0;
  let loud = 0; // pieces in a row
  let left = 0;
  const gate = {
    fixed,
    get limit() { return gate.fixed ?? Math.min(MOST, Math.max(LEAST, Math.min(...quietest) + ABOVE)); },
    get open() { return left > 0; },
    /** One more piece, by its loudness and how likely it's speech, from 0 to 1 or null. Tells whether it's sent. */
    feed(level, speech = null) {
      if (count++ % BLOCK === 0) quietest = [...quietest.slice(1), level];
      else quietest[BLOCKS - 1] = Math.min(quietest[BLOCKS - 1], level);
      // Once it's open, a bit less is enough. A single click of a mouse or a key doesn't open it.
      const knows = gate.fixed === null && speech !== null;
      const enough = level > (knows ? SPEECH : gate.limit) - (left ? 4 : 0) && (!knows || speech > (left ? STILL : SURE));
      loud = enough ? loud + 1 : 0;
      if (loud > (left ? 0 : knows ? 2 : 1)) left = HOLD;
      else if (left) left--;
      return left > 0;
    },
    close() { loud = left = 0; },
  };
  return gate;
}

/** Pieces that were there before it was sure that someone speaks. Without them, the first sound of a word would be missing. */
export const BEFORE = 5;

const START = 3; // pieces that wait before a voice begins, 60 ms
const FEWEST = 2;
const LONGEST = 12;
const SPARE = 4; // more than this above the target, and the oldest ones go
const CALM = 500; // pieces without a gap, before it waits for less again
const STALE = 0.5; // seconds
const LONGEST_GAP = 3; // seconds. After that, it's something else that is said
const FADE = 0.985;
const RISE = 1.1; // per piece. After a loud word, a voice is back at its volume within a third of a second

/** The loudest moment, from 0 to 1. */
export const peakOf = (samples) => samples.reduce((peak, value) => Math.max(peak, Math.abs(value)), 0);

/**
 * Plays the voice of one person. Pieces arrive unevenly, so a few always wait. If they run out in the middle of a word, more
 * of them wait from then on, and fewer again after a while without a gap. After a jam, what is too old is left out.
 *
 * Wherever something is missing, the step in the sound is smoothed, or it would click.
 *
 * Whoever is turned up a lot stays clear when they get loud: then the whole voice gets quieter for that moment. If only the
 * loudest tips were cut off, it would sound distorted. The next piece already waits, so this begins before the loud word.
 */
export class Voice {
  gain = 1;
  patient = false; // plays everything, however much waits
  gaps = 0; // times when nothing was there in the middle of what someone said, and then it went on
  #pieces = []; // { samples, peak }
  #at = 0; // in the first one
  #playing = false;
  #ended = true; // a pause was announced, so an empty queue isn't a gap
  #empty = false; // the queue ran out without that. It's a gap once more comes: they may have muted themselves or left
  #target = START;
  #calm = 0;
  #last = 0; // the last sample that was played
  #step = 0; // what is left of the last step
  #pushed = 0;
  #from = 1; // how much quieter the first piece is made because it's loud, at its beginning and at its end
  #to = 1;

  get talking() { return this.#playing; }
  get target() { return this.#target; }
  get waiting() { return this.#pieces.length; }

  /** `time` is in seconds. With two sides, `loudest` is the peak of both, so that they stay together. */
  push(samples, time, loudest = null) {
    if (!this.#playing && time - this.#pushed > STALE) this.#pieces = [];
    if (this.#empty && time - this.#pushed < LONGEST_GAP) this.gaps++;
    this.#empty = false;
    this.#pushed = time;
    this.#ended = false;
    this.#pieces.push({ samples, peak: loudest ?? peakOf(samples) });
    if (!this.patient && this.#pieces.length > this.#target + SPARE) {
      this.#pieces.splice(0, this.#pieces.length - this.#target);
      this.#at = 0;
      this.#ease();
      this.#jump();
    }
  }
  pause() {
    this.#ended = true;
    this.#empty = false;
  }
  clear() {
    this.#pieces = [];
    this.#ended = true;
  }

  get #sample() {
    const { samples } = this.#pieces[0];
    return samples[this.#at] * this.gain * (this.#from + (this.#to - this.#from) * this.#at / samples.length);
  }
  /** From here on, the sound continues somewhere else. */
  #jump() { this.#step = this.#last - (this.#playing && this.#pieces.length ? this.#sample : 0); }

  /** What a piece can keep of its loudness, from 0 to 1. */
  #room({ peak }) { const size = peak * this.gain; return size > 0 ? limited(size) / size : 1; }
  /** For the piece that begins now. Tells whether it's louder than anyone could know before. */
  #ease() {
    const [piece, next] = this.#pieces;
    const [before, room] = [this.#to, this.#room(piece)];
    this.#from = Math.min(before, room);
    this.#to = Math.min(this.#from * RISE, room, next ? this.#room(next) : 1);
    return before > room;
  }

  /** Goes to the next piece. Tells whether there is one. */
  #next() {
    this.#at = 0;
    this.#pieces.shift();
    if (++this.#calm > CALM && this.#target > FEWEST) {
      this.#target--;
      this.#calm = 0;
    }
    // More wait than necessary, so everything comes late. A quiet moment is the best one to catch up.
    const late = !this.patient && this.#pieces.length > this.#target + 1 && this.#pieces[0].peak < 0.01;
    if (late) this.#pieces.shift();
    if (this.#pieces.length) {
      if (this.#ease() || late) this.#jump();
      return true;
    }
    this.#playing = false;
    if (!this.#ended) {
      this.#empty = true;
      this.#target = Math.min(LONGEST, this.#target + 1);
      this.#calm = 0;
    }
    this.#jump();
    return false;
  }

  /** Adds this voice to what is played. */
  addTo(output) {
    if (!this.#playing && this.#pieces.length && (this.#ended || this.#pieces.length >= this.#target)) {
      this.#playing = true;
      this.#ease();
      this.#jump();
    }
    if (!this.#playing && Math.abs(this.#step) < 1e-4) {
      this.#last = this.#step = 0;
      return;
    }
    for (let i = 0; i < output.length; i++) {
      const value = (this.#playing ? this.#sample : 0) + this.#step;
      this.#step *= FADE;
      this.#last = value;
      output[i] += value;
      if (this.#playing && ++this.#at === this.#pieces[0].samples.length) this.#next();
    }
  }
}

/** Keeps many voices together from being too loud. Up to 0.7 nothing changes, and nothing gets above 1. */
export const limited = (value) => {
  const size = Math.abs(value);
  return size <= 0.7 ? value : Math.sign(value) * (0.7 + 0.3 * Math.tanh((size - 0.7) / 0.3));
};
