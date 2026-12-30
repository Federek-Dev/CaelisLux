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
// The filter takes 0 to 12 decibels from a voice, also from one that is quiet or far away, and over 30 from a fan, hiss or breathing.
const KEPT = 20; // if it took less, STILL is enough from the start,
const FAINT = -70; // and it can be this quiet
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
    /**
     * One more piece, by its loudness and how likely it's speech, from 0 to 1 or null. `taken`: how many decibels the filter
     * took out of it. Tells whether it's sent.
     */
    feed(level, speech = null, taken = Infinity) {
      if (count++ % BLOCK === 0) quietest = [...quietest.slice(1), level];
      else quietest[BLOCKS - 1] = Math.min(quietest[BLOCKS - 1], level);
      // Once it's open, a bit less is enough. A single click of a mouse or a key doesn't open it.
      const knows = gate.fixed === null && speech !== null;
      const kept = taken < KEPT;
      const enough = level > (!knows ? gate.limit : kept ? FAINT : SPEECH) - (left ? 4 : 0) && (!knows || speech > (left || kept ? STILL : SURE));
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

const PIECE = 20; // ms
/** For the sound of a screen, in pieces: 0.16 s are always kept, and up to a second on a line that needs it. */
const RESERVE = { least: 8, most: 50, spare: 2 };
const REMEMBERS = 60_000; // ms in which the latest piece counts, and up to twice as long
const USUAL = 240; // ms: how late one is on many home lines. Until the line is known better, it goes by this
const HURRY = 25; // pieces from which one is left out to catch up, 4 percent
const AGES = 75; // pieces too many. The computer was asleep, for example

/**
 * How much of a screen's sound has to wait so that it has no gaps. It comes over the same line as the pictures, and a large
 * picture holds it up. So this goes by how late the latest piece was. feed() gives the number of pieces.
 */
export function createReserve() {
  let [latest, next, since] = [USUAL, 0, null];
  return {
    /** Both in ms: how late a piece came, and the time. */
    feed(late, now) {
      since ??= now;
      if (now - since > REMEMBERS) [latest, next, since] = [next, 0, now];
      next = Math.max(next, late);
      latest = Math.max(latest, late);
      return Math.min(RESERVE.most, Math.max(RESERVE.least, Math.ceil(latest / PIECE) + RESERVE.spare));
    },
  };
}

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
 *
 * With `steady`, it's the sound of a screen: createReserve() says how many pieces wait, and it catches up in small steps,
 * because music has no pauses. Nobody answers to it, so it may come a bit later than a voice.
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
  #steady;
  #hurry = 0; // pieces since the last one that was left out

  constructor({ steady = false } = {}) {
    this.#steady = steady;
    if (steady) this.#target = RESERVE.least;
  }

  get talking() { return this.#playing; }
  get target() { return this.#target; }
  set target(count) { this.#target = count; }
  /** The mark of the piece that is played, and how many ms of it are over, or null. */
  get playing() { return this.#playing ? { mark: this.#pieces[0].mark, at: this.#at / RATE * 1000 } : null; }
  get waiting() { return this.#pieces.length; }

  /** `time` is in seconds. With two sides, `loudest` is the peak of both, so that they stay together. For `mark`, see `playing`. `late`: by how many ms this piece is. */
  push(samples, time, loudest = null, { mark = null, late = 0 } = {}) {
    if (!this.#playing && time - this.#pushed > STALE) this.#pieces = [];
    if (this.#empty && time - this.#pushed < LONGEST_GAP) this.gaps++;
    this.#empty = false;
    this.#pushed = time;
    this.#ended = false;
    this.#pieces.push({ samples, peak: loudest ?? peakOf(samples), mark, late });
    if (!this.patient && this.#pieces.length > this.#target + (this.#steady ? AGES : SPARE)) {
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
    if (!this.#steady && ++this.#calm > CALM && this.#target > FEWEST) {
      this.#target--;
      this.#calm = 0;
    }
    // More wait than necessary, so everything comes late. A quiet moment is the best one to catch up.
    const late = !this.patient && this.#pieces.length > this.#target + 1 && (this.#pieces[0].peak < 0.01 || (this.#steady && ++this.#hurry >= HURRY && this.#pieces.length > this.#target + SPARE));
    if (late) {
      this.#pieces.shift();
      this.#hurry = 0;
    }
    if (this.#pieces.length) {
      if (this.#ease() || late) this.#jump();
      return true;
    }
    this.#playing = false;
    if (!this.#ended) {
      this.#empty = true;
      if (!this.#steady) this.#target = Math.min(LONGEST, this.#target + 1);
      this.#calm = 0;
    }
    this.#jump();
    return false;
  }

  /** Whether enough waits to begin. What comes late has waited on its way already. */
  get #ready() { return this.#pieces.length > 0 && (this.#ended || this.#pieces.length + (this.#steady ? this.#pieces[0].late / PIECE : 0) >= this.#target); }

  /** Adds this voice to what is played. */
  addTo(output) {
    if (!this.#playing && this.#ready) {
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
