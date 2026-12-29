/** The arithmetic behind shared screens: how large and how good the pictures can be on this line. */

/** What a picture may need, in bits per second, when the line is good enough. */
const FULL = { 1080: { 15: 3_000_000, 30: 5_000_000, 60: 8_000_000 }, 720: { 15: 1_700_000, 30: 2_800_000, 60: 4_500_000 } };
/** Height and pictures per second. With fewer bits, smaller pictures look better than large ones that are full of blocks. The last number: from how many bits on, if nothing better is known. */
const STEPS = {
  60: [[1080, 60, 3_500_000], [720, 60, 1_800_000], [720, 30, 1_000_000], [540, 30, 500_000], [360, 30, 350_000], [360, 15, 0]],
  30: [[1080, 30, 1_800_000], [720, 30, 900_000], [540, 30, 450_000], [360, 30, 350_000], [360, 15, 0]],
  15: [[1080, 15, 1_100_000], [720, 15, 550_000], [540, 15, 350_000], [360, 15, 0]],
};
const LEAST = 250_000;
const START = 1_500_000; // enough for a clear picture, and not too much for most lines
const TONES = 20_000; // bytes per second for the sound
const [LAG, MUCH, EASY] = [180, 400, 70]; // ms that something waits in your own line. Voices have to get through it too
const [LATE, TOO_LATE, FINE] = [250, 900, 120]; // ms that the others are behind
const WAIT = 1500; // ms until a change can show whether it helps
const CALM = 2500; // without trouble, before it tries more
const [AGAIN, LONGEST] = [6000, 60_000]; // ms until a larger size gets another try. Each one that fails doubles it
const [BLURRED, CLEAR] = [38, 34]; // strengths, see createStrength(). Above the first one, a smaller picture looks better

/**
 * Finds out how much the line can take, for `wish` ({ height, rate }). It begins small and soon gets better, as long as
 * nothing waits in your own line and most of the others get everything in time. When something waits, it goes below what the
 * line can take, and near that point it's careful from then on.
 */
export function createPace(wish) {
  const full = FULL[wish.height][wish.rate];
  const steps = STEPS[wish.rate].filter(([height]) => height <= wish.height);
  let bits = START;
  let most = full;
  let edge = Infinity; // where it was too much
  let changedAt = -Infinity;
  let raisedAt = -Infinity;
  let lagAt = -Infinity;
  let lateAt = -Infinity;
  let before = { lag: 0, late: 0, at: 0, rise: 0 }; // `rise` is how many ms later they get in each ms
  let hold = false;
  let [largerAt, smallerAt, patience] = [-Infinity, -Infinity, AGAIN];
  let tried = false; // it's larger than before, and nobody knows yet whether that works
  let step = steps.findIndex(([, , from]) => bits >= from);

  /** How much stronger the pictures would have to be made smaller, one step up. */
  const more = () => 6 * Math.log2((steps[step - 1][0] / steps[step][0]) ** 2 * (steps[step - 1][1] / steps[step][1]) ** 0.7);
  function choose(strength, now) {
    const known = strength !== null;
    // While there's more and more of it, nobody knows yet how good this size will look.
    const smaller = step < steps.length - 1 && now - raisedAt > WAIT && (known ? strength > BLURRED : bits < steps[step][2]);
    // Larger only when there's clearly enough for it, or it would go back and forth.
    const larger = step > 0 && (known ? strength + more() <= CLEAR : bits >= steps[step - 1][2] * 1.2);
    if (tried && now - largerAt > 2 * AGAIN) [tried, patience] = [false, AGAIN];
    if (smaller && now - Math.max(largerAt, smallerAt) > WAIT) {
      if (tried) patience = Math.min(LONGEST, patience * 2);
      [step, smallerAt, tried] = [step + 1, now, false];
    } else if (larger && now - smallerAt > patience && now - Math.max(largerAt, lagAt) > WAIT) [step, largerAt, tried] = [step - 1, now, true];
  }
  function change(to, now) {
    bits = to;
    changedAt = now;
  }
  return {
    /** With `hold`, nothing new should be sent until the line is free again. */
    get now() { return { bits: Math.round(bits), height: steps[step][0], rate: steps[step][1], hold }; },
    /**
     * News about the line, see app/lib/screens.mjs. `used` is how many bits per second there really were, `strength` how strongly
     * the pictures had to be made smaller, or null if nobody knows, and `now` is in ms.
     */
    feed({ late, most: allowed, lag, room, used, strength = null }, now) {
      if (late !== null && late !== before.late) before = { ...before, late, at: now, rise: Math.min(2, (late - before.late) / Math.max(250, now - before.at)) };
      most = Math.max(LEAST, Math.min(full, (allowed - TONES) * 8));
      hold = lag > (hold ? LAG : MUCH);
      if (lag > LAG) {
        lagAt = now;
        if (room) edge = room * 8;
        if (room && bits > edge * 0.8) change(edge * 0.75, now);
        else if (!room && lag > before.lag - 20 && now - changedAt > WAIT) change(bits * 0.6, now);
      } else if (late > LATE && now - lagAt > CALM) {
        // While it gets better by itself, less wouldn't help. How fast it gets worse tells what their lines can take.
        if (before.rise >= -0.05 && now - changedAt > WAIT) {
          const room = Math.min(bits, used) / (1 + 1.5 * Math.max(0, before.rise));
          if (now - lateAt > CALM) edge = room;
          change(room * (late > TOO_LATE ? 0.5 : 0.75), now);
        }
        lateAt = now;
      } else if (lag < EASY && !(late >= FINE) && now - Math.max(lagAt, lateAt) > CALM && used > bits * 0.75) {
        const near = bits > edge * 0.8;
        if (now - changedAt > (near ? 2 * WAIT : WAIT / 2)) {
          if (!near && bits < most) raisedAt = now;
          change(near ? bits * 1.05 : Math.min(bits * 1.35, edge * 0.85), now);
        }
        if (bits > edge * 1.15) edge = Infinity; // the line has got better
      }
      before.lag = lag;
      bits = Math.max(LEAST, Math.min(most, bits));
      choose(strength, now);
    },
  };
}

const [WEAKEST, STRONGEST, HALF] = [20, 46, 6]; // H.264 counts from 0 to 51, and 6 more make a picture half as large
const FIRST = 0.25; // seconds of the line for a picture that stands on its own
const [DETAILS, MOTION] = [25, 3]; // before anything is known: a picture that is hard to make small
/**
 * How strongly each picture has to be made smaller, so that all of them fit. Encoders of graphics cards have a control of
 * their own, but that one doesn't care about changes, and lets a first picture be as large as a second of all others.
 */
export function createStrength() {
  let [key, next] = [DETAILS, MOTION]; // bits for each pixel, if it wasn't made smaller at all
  let debt = 0; // bits that were too many
  let paidAt = null;
  let mean = null;
  let last = STRONGEST;
  return {
    /** Of the pictures lately, or null. */
    get mean() { return mean; },
    /** Nothing would be seen of more. */
    isSharp: (strength) => strength <= WEAKEST + 2,
    /** For the next picture. `bits` and `rate` are for one second, and `now` is in ms. With `isStill`, it's the same picture again, only better. */
    choose({ isKey, isStill = false, pixels, bits, rate }, now) {
      debt = Math.max(-bits * 0.1, debt - bits * (now - (paidAt ?? now)) / 1000);
      paidAt = now;
      const fair = bits / rate;
      const room = isKey ? bits * FIRST : fair * Math.max(0.25, Math.min(1.5, 1 - debt / (bits * 0.4)));
      const strength = Math.max(WEAKEST, isStill && !isKey ? last - HALF : Math.min(STRONGEST, Math.round(HALF * Math.log2((isKey ? key : next) * pixels / room))));
      last = strength;
      if (!isKey && !isStill) mean = mean === null ? strength : mean + (strength - mean) * Math.min(1, 1.5 / rate);
      return strength;
    },
    /**
     * A page that suddenly shows something else can become one giant picture, because the ones before were tiny. Then one that
     * stands on its own is much smaller. `perSecond` is how many bits the line can take.
     */
    isTooLarge: ({ isKey, pixels, bits }, perSecond) => !isKey && bits > 2.5 * Math.max(perSecond * FIRST, key * pixels / 2 ** (STRONGEST / HALF)),
    /** How many bits it got. With `isLost`, they weren't sent. */
    learn({ isKey, isStill = false, isLost = false, pixels, bits, strength }) {
      if (!isLost) debt += bits;
      if (isStill && !isKey) return; // that tells nothing about pictures that move
      const seen = bits * 2 ** (strength / HALF) / pixels;
      const mix = (old) => old + (seen - old) * (seen > old ? 0.5 : 0.15);
      if (isKey) key = seen; else next = Math.max(0.01, mix(next));
    },
  };
}

const SPARE = 40; // ms that every picture waits, so that uneven ones still move evenly
const [EASE, FAR, MOST] = [20, 100, 1500]; // ms: how much this changes at a time, from where on it does at once, and the limit
const SILENT = 5000; // ms without sound
/** How long the pictures wait: as long as the sound does. Without sound, only for a moment. Everything is in ms. */
export function createHold() {
  let hold = SPARE;
  let heardAt = -Infinity;
  const go = (to) => { hold = Math.abs(to - hold) > FAR ? to : hold + Math.max(-EASE, Math.min(EASE, to - hold)); };
  return {
    get now() { return hold; },
    /** The sound is `wait` later at the moment than the fastest way here. This comes about four times a second. */
    hear(wait, now) {
      const to = Math.max(SPARE, Math.min(MOST, wait));
      if (now - heardAt > SILENT) hold = to; // it has just begun
      else go(to);
      heardAt = now;
    },
    look(now) { if (now - heardAt > SILENT) go(SPARE); },
  };
}

/** The size of the pictures for a window of this size: the same shape, and not more to see than in a picture of 16 to 9 with this height. */
export function fitSize(width, height, target) {
  const scale = Math.min(1, Math.sqrt(target * target * 16 / 9 / (width * height)));
  const even = (value) => Math.max(2, Math.round(value * scale / 2) * 2);
  return { width: even(width), height: even(height) };
}
