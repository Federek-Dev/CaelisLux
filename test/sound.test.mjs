import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { createFilter } from '../app/public/sound-filter.mjs';
import { BEFORE, FRAME, HOLD, RATE, Voice, createGate, createReserve, limited, loudness } from '../app/public/sound-parts.mjs';
import { makeHum, makeRandom, makeTyping, makeVoice } from './helpers/sounds.mjs';

/** The arithmetic behind voice channels. The way through a real window is in page.test.mjs. */

const STEP = 128; // samples that the engine asks for at once
/** Pieces of one long tone, so that every gap or jump can be found. */
function toneMaker(size = 0.5, hertz = 300) {
  let at = 0;
  return () => Float32Array.from({ length: FRAME }, () => size * Math.sin(2 * Math.PI * hertz * at++ / RATE));
}
/** Plays a voice for some time. `arrivals` are [milliseconds, samples or null for a pause]. Gives what comes out. */
function listen(voice, arrivals, duration) {
  const out = new Float32Array(Math.ceil(duration / 1000 * RATE / STEP) * STEP);
  const coming = [...arrivals].sort((a, b) => a[0] - b[0]);
  for (let at = 0; at < out.length; at += STEP) {
    const time = at / RATE;
    while (coming.length && coming[0][0] <= time * 1000) { const [, samples] = coming.shift(); if (samples) voice.push(samples, time); else voice.pause(); }
    voice.addTo(out.subarray(at, at + STEP));
  }
  return out;
}
const biggestStep = (samples) => { let most = 0; for (let i = 1; i < samples.length; i++) most = Math.max(most, Math.abs(samples[i] - samples[i - 1])); return most; };
/** How long nothing could be heard between the first and the last sound, in milliseconds. */
function silence(samples) {
  const loud = [];
  for (let i = 0; i < samples.length; i += 48) loud.push(samples.subarray(i, i + 48).some((value) => Math.abs(value) > 0.005)); // one millisecond each
  const [first, last] = [loud.indexOf(true), loud.lastIndexOf(true)];
  return loud.slice(first, last).filter((on) => !on).length;
}
const TONE_STEP = 0.5 * 2 * Math.PI * 300 / RATE; // the biggest step within the tone itself

test('loudness and the limit for many voices', () => {
  assert.equal(loudness(new Float32Array(FRAME)), -100);
  assert.equal(Math.round(loudness(new Float32Array(FRAME).fill(1))), 0);
  assert.equal(Math.round(loudness(toneMaker()())), -9);
  assert.deepEqual([0, 0.3, -0.7].map(limited), [0, 0.3, -0.7]);
  let before = 0.7;
  for (const value of [0.8, 1, 2, 5, 25]) { const now = limited(value); assert.ok(now > before - 1e-9 && now <= 1, `${value}`); assert.equal(limited(-value), -now); before = now; }
});

test('the gate: opens for speech and stays open between words, and finds out how loud the room is', () => {
  const feed = (gate, level, count) => Array.from({ length: count }, () => gate.feed(level)).filter(Boolean).length;
  const quiet = createGate();
  assert.equal(feed(quiet, -75, 100), 0);
  assert.equal(quiet.feed(-20), false); // a single click isn't speech
  assert.equal(feed(quiet, -75, 5), 0);
  assert.equal(feed(quiet, -30, 50), 49);
  assert.equal(feed(quiet, -75, 100), HOLD - 1); // the end of the word
  assert.ok(BEFORE > 0);

  // With a loud fan in the room, only what is louder than that is sent, after a moment.
  const fan = createGate();
  feed(fan, -50, 200);
  assert.equal(feed(fan, -50, 100), 0);
  assert.equal(fan.limit, -40);
  assert.ok(feed(fan, -25, 50) > 45);
  // Someone who talks for a long time without a pause isn't taken for a fan.
  const speaker = createGate();
  assert.ok(feed(speaker, -22, 2000) > 1990);
  assert.ok(speaker.limit <= -35);

  const fixed = createGate(-30);
  assert.equal(feed(fixed, -35, 100), 0);
  assert.ok(feed(fixed, -25, 20) > 15);
  assert.equal(fixed.limit, -30);
  fixed.close();
  assert.equal(fixed.open, false);
});

test('the gate, when it knows what is speech: only that opens it, however loud the rest is', () => {
  const feed = (gate, level, speech, count) => Array.from({ length: count }, () => gate.feed(level, speech)).filter(Boolean).length;
  const gate = createGate();
  assert.equal(feed(gate, -15, 0.3, 200), 0); // a vacuum cleaner
  assert.equal(feed(gate, -30, 0.99, 2), 0); // too short for a word
  assert.equal(feed(gate, -30, 0.3, 1), 0);
  assert.equal(feed(gate, -30, 0.99, 20), 18);
  assert.equal(feed(gate, -40, 0.6, 50), 50); // the end of a word is less clear
  assert.equal(feed(gate, -30, 0.1, 100), HOLD - 1);
  assert.equal(feed(gate, -65, 0.99, 100), 0); // very quiet, and the filter took a lot out of it
  // What the filter leaves as it is can be quieter and less clear: a quiet microphone, or someone who sits far away.
  const near = (level, speech, taken, count) => { const one = createGate(); return Array.from({ length: count }, () => one.feed(level, speech, taken)).filter(Boolean).length; };
  assert.equal(near(-65, 0.99, 2, 50), 48);
  assert.equal(near(-40, 0.6, 12, 50), 48);
  assert.equal(near(-40, 0.6, 12, 2), 0); // still too short for a word
  assert.equal(near(-40, 0.6, 35, 50), 0); // a fan that sounds a bit like a voice
  assert.equal(near(-40, 0.4, 0, 50), 0);
  assert.equal(near(-75, 1, 0, 50), 0); // nobody could hear that
  assert.ok(BEFORE > 3); // what was said until it was sure
  // Whoever chooses by hand how loud it has to be gets just that.
  const fixed = createGate(-40);
  assert.ok(feed(fixed, -30, 0, 50) > 45);
  assert.equal(feed(createGate(-40), -45, 1, 50), 0);
});

test('taking out noise: a voice stays, and a keyboard or a hum is gone', async () => {
  const module = await readFile(new URL('../app/public/rnnoise.wasm', import.meta.url));
  // It's still the file from the package that app/licences/rnnoise.txt names.
  assert.equal(createHash('sha256').update(module).digest('hex'), 'b3b67c9eae8f0791aad468c708659e0850bb37b0fb9c8a8666f2d7b0b6869bc4');
  /** What is sent of a sound, and how loud each piece is before and after. */
  const listenTo = async (sound) => {
    const [filter, gate] = [await createFilter(module), createGate()];
    return Array.from({ length: Math.floor(sound.length / FRAME) }, (_, i) => {
      const samples = Float32Array.from(sound.slice(i * FRAME, (i + 1) * FRAME));
      const { speech, clean } = filter(samples);
      assert.equal(clean.length, FRAME);
      const [before, after] = [loudness(samples), loudness(clean)];
      return { before, after, sent: gate.feed(after, speech, before - after) };
    });
  };
  const loudest = (pieces, when) => Math.max(...pieces.map((piece) => piece[when]));
  const count = (pieces) => pieces.filter(({ sent }) => sent).length;
  const [voice, typing, hum] = await Promise.all([makeVoice(2), makeTyping(4), makeHum(4)].map(listenTo));
  assert.ok(count(voice) > 90, `${count(voice)}`);
  assert.ok(Math.abs(loudest(voice, 'after') - loudest(voice, 'before')) < 3);
  // The same voice from a quiet microphone, over its hiss. Until 1.0.1, nothing of it was sent.
  const random = makeRandom(3);
  const quiet = await listenTo(makeVoice(2).map((value) => value * 0.006 + random() * 0.0002));
  assert.ok(loudest(quiet, 'before') < -55, `${loudest(quiet, 'before')}`);
  assert.ok(count(quiet) > 90, `${count(quiet)}`);
  assert.equal(count(await listenTo(makeTyping(4).map((value) => value * 0.05))), 0);
  for (const noise of [typing, hum]) {
    assert.equal(count(noise), 0);
    assert.ok(loudest(noise, 'before') > -32, `${loudest(noise, 'before')}`);
    assert.ok(loudest(noise.slice(50), 'after') < -50, `${loudest(noise.slice(50), 'after')}`);
  }
  // Both at once: you're heard, and the pause after it is quiet although the typing goes on.
  const together = await listenTo([...makeVoice(2), ...makeTyping(2)].map((value, i) => value + makeTypingAt(i)));
  assert.ok(count(together.slice(0, 100)) > 90);
  assert.ok(count(together.slice(100)) <= HOLD + 2, `${count(together.slice(100))}`);
  // Silence stays silence, and what isn't the module isn't taken for it.
  assert.equal(loudest(await listenTo(new Float32Array(RATE)), 'after'), -100);
  await assert.rejects(createFilter(new Uint8Array(100)));
});
const typing = makeTyping(4);
const makeTypingAt = (i) => typing[i] * 0.5;

test('without RNNoise, the thread for sound says so and goes by how loud you are', async (t) => {
  const [told, pieces] = [[], []];
  class Encoder { encodeQueueSize = 0; configure() {} encode() { pieces.push(1); } }
  const stand = { fetch: async () => { throw new Error('gone'); }, postMessage: (news) => told.push(news), onmessage: null, AudioEncoder: Encoder, AudioData: class { close() {} } };
  const real = Object.fromEntries(Object.keys(stand).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(stand)) Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
  t.after(() => { for (const [name, was] of Object.entries(real)) if (was) Object.defineProperty(globalThis, name, was); else delete globalThis[name]; });
  // The app serves shared/ as a part of the page.
  const hooks = registerHooks({ resolve: (name, context, next) => next(name.startsWith('./shared/') ? new URL(`../${name.slice(2)}`, import.meta.url).href : name, context) });
  t.after(() => hooks.deregister());
  await import('../app/public/sound-worker.mjs');
  const from = {};
  globalThis.onmessage({ data: { from, to: { postMessage() {} } } });
  globalThis.onmessage({ data: { gain: 1, gate: null, noise: 'strong', muted: false, testing: false, watching: true } });
  const say = (sound) => { for (let at = 0; at + FRAME <= sound.length; at += FRAME) from.onmessage({ data: Float32Array.from(sound.slice(at, at + FRAME)) }); };
  say(makeVoice(1)); // nothing is sent before it's clear whether RNNoise works
  assert.deepEqual([told.length, pieces.length], [0, 0]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(told.splice(0), [{ noFilter: true }]);
  say(makeVoice(1));
  assert.ok(pieces.length > 45, `${pieces.length}`);
  assert.ok(told.some(({ speaking }) => speaking) && told.some(({ level, open }) => level > -25 && open));

  // Push to talk: only what is said while the key is held, all of it, and a fifth of a second more.
  const quiet = Float32Array.from({ length: FRAME * 50 }, () => 0);
  globalThis.onmessage({ data: { hold: true, holding: false } });
  assert.deepEqual(told.at(-1), { speaking: false });
  pieces.length = told.length = 0;
  say(makeVoice(1));
  assert.equal(pieces.length, 0);
  assert.ok(told.every(({ open }) => open === false));
  globalThis.onmessage({ data: { holding: true } });
  say(quiet);
  assert.equal(pieces.length, 50); // also what nobody would take for speech, and nothing from before
  globalThis.onmessage({ data: { holding: false } });
  say(makeVoice(1));
  assert.equal(pieces.length, 50 + 9);
  assert.deepEqual(told.filter(({ speaking }) => speaking !== undefined), [{ speaking: true }, { speaking: false }]);
  // Muted, nothing helps. And whoever is muted while they hold it doesn't go on for that moment.
  globalThis.onmessage({ data: { holding: true } });
  say(quiet);
  globalThis.onmessage({ data: { muted: true } });
  pieces.length = 0;
  say(quiet);
  globalThis.onmessage({ data: { holding: false } });
  globalThis.onmessage({ data: { muted: false } });
  say(quiet);
  assert.equal(pieces.length, 0);
  // In a test, you don't need the key.
  told.length = 0;
  globalThis.onmessage({ data: { testing: true } });
  say(makeVoice(1));
  assert.ok(told.some(({ open }) => open));
});

test('a voice: everything arrives in time, and nothing is missing or clicks', () => {
  const [voice, next] = [new Voice(), toneMaker()];
  const arrivals = Array.from({ length: 100 }, (_, i) => [i * 20, next()]);
  const out = listen(voice, [...arrivals, [2000, null]], 2400);
  assert.equal(silence(out), 0);
  assert.equal(voice.gaps, 0); // the end of what someone says isn't one
  assert.ok(biggestStep(out) < TONE_STEP * 1.6, `${biggestStep(out)}`);
  const start = out.findIndex((value) => Math.abs(value) > 0.01) / RATE * 1000;
  assert.ok(start > 35 && start < 50, `${start}`); // it waits for the third piece
  assert.equal(voice.talking, false);
  assert.equal(voice.target, 3);
  assert.equal(Math.max(...out.subarray(-STEP).map(Math.abs)), 0);
  // One short word is played as well, although it never fills the queue.
  const short = listen(new Voice(), [[0, toneMaker()()], [5, null]], 100);
  assert.ok(short.some((value) => value > 0.4));
});

test('a voice over an uneven way: a gap or two at first, then it waits for more', () => {
  const [voice, next] = [new Voice(), toneMaker()];
  // Always four pieces at once, every 80 milliseconds.
  const arrivals = Array.from({ length: 1000 }, (_, i) => [Math.ceil((i + 1) / 4) * 80, next()]);
  const out = listen(voice, arrivals, 20_000);
  assert.ok(silence(out) < 120, `${silence(out)}`);
  assert.equal(silence(out.subarray(RATE * 2)), 0);
  assert.ok(voice.target > 3 && voice.target <= 7, `${voice.target}`);
  assert.equal(voice.gaps, 2);
  assert.ok(biggestStep(out) < TONE_STEP * 2, `${biggestStep(out)}`);
  // Once the way is even again for a while, it waits for less.
  const later = listen(voice, Array.from({ length: 3000 }, (_, i) => [i * 20, next()]), 60_000);
  assert.ok(voice.target <= 3, `${voice.target}`);
  assert.ok(silence(later) < 60, `${silence(later)}`);
});

test('gaps count only when someone goes on, and not when they stop or leave', () => {
  const next = toneMaker();
  const word = (start) => Array.from({ length: 10 }, (_, i) => [start + i * 20, next()]);
  const gapsIn = (...parts) => { const voice = new Voice(); listen(voice, parts.flat(), 6000); return voice.gaps; };
  assert.equal(gapsIn(word(0)), 0); // gone, or muted
  assert.equal(gapsIn(word(0), word(600)), 1);
  assert.equal(gapsIn(word(0), word(600), word(1200)), 2);
  assert.equal(gapsIn(word(0), [[200, null]], word(600)), 0);
  assert.equal(gapsIn(word(0), [[500, null]], word(600)), 0); // the pause came late
  assert.equal(gapsIn(word(0), word(4000)), 0);
});

test('a voice after a jam: it doesn’t stay behind, and quiet moments help it to catch up', () => {
  const [voice, next] = [new Voice(), toneMaker()];
  const arrivals = Array.from({ length: 200 }, (_, i) => [i >= 50 && i < 100 ? 2000 : i * 20, next()]); // a second of it comes at once
  const out = listen(voice, arrivals, 4500);
  assert.ok(voice.waiting <= voice.target + 5, `${voice.waiting}`);
  assert.ok(biggestStep(out) < TONE_STEP * 2, `${biggestStep(out)}`);
  // What waits while someone breathes is left out, so the delay goes down to what is needed.
  const [slow, tone] = [new Voice(), toneMaker()];
  const breath = new Float32Array(FRAME).fill(0.001);
  for (let i = 0; i < 7; i++) slow.push(tone(), 0);
  listen(slow, Array.from({ length: 100 }, (_, i) => [i * 20 + 1, i % 10 < 5 ? tone() : breath]), 2000);
  assert.ok(slow.waiting <= slow.target + 1, `${slow.waiting}`);

  // What is left from long ago isn't played when someone speaks again.
  const old = new Voice();
  old.push(new Float32Array(FRAME).fill(0.9), 0);
  for (let i = 0; i < 3; i++) old.push(new Float32Array(FRAME).fill(0.1), 60 + i / 50);
  const heard = new Float32Array(FRAME * 2);
  old.addTo(heard);
  assert.ok(Math.max(...heard) < 0.2);
});

test('the sound of a screen: enough waits for the line, and it stays together with the pictures', () => {
  // What is usual at first, then what the line needs, and less again once it has been quiet for a while.
  const reserve = createReserve();
  assert.equal(reserve.feed(0, 0), 14);
  assert.equal(reserve.feed(400, 1000), 22);
  assert.equal(reserve.feed(5000, 2000), 50);
  assert.equal(reserve.feed(10, 50_000), 50);
  assert.equal(reserve.feed(10, 61_000), 50); // the last minute still counts
  assert.equal(reserve.feed(10, 122_000), 8);

  /** Sound over a line that stands still for `jam` ms every four seconds, played like in sound-worklet.mjs. */
  const over = (jam, pieces = 1500) => {
    const [voice, next, needs] = [new Voice({ steady: true }), toneMaker(), createReserve()];
    const arrivals = Array.from({ length: pieces }, (_, i) => { const at = i * 20; return at % 4000 >= 2000 && at % 4000 < 2000 + jam ? at - at % 4000 + 2000 + jam : at; });
    const out = new Float32Array(Math.ceil(pieces * 0.02 * RATE / STEP) * STEP);
    const waits = [];
    for (let at = 0, i = 0; at < out.length; at += STEP) {
      const ms = at / RATE * 1000;
      for (; arrivals[i] <= ms; i++) {
        const late = arrivals[i] - i * 20;
        voice.target = needs.feed(late, ms);
        voice.push(next(), ms / 1000, null, { mark: i * 20, late });
      }
      voice.addTo(out.subarray(at, at + STEP));
      if (voice.playing) waits.push(ms - voice.playing.mark - voice.playing.at);
    }
    return { voice, waits, silent: silence(out), later: silence(out.subarray(RATE * 5)) };
  };
  const usual = over(250);
  assert.equal(usual.silent, 0);
  assert.ok(Math.max(...usual.waits) < 300, `${Math.max(...usual.waits)}`); // what the pictures wait
  const weak = over(600);
  assert.ok(weak.silent > 200 && weak.silent < 400, `${weak.silent}`); // once, and as short as possible
  assert.equal(weak.later, 0);
  assert.ok(Math.abs(weak.waits.at(-1) - 600) < 60, `${weak.waits.at(-1)}`);

  // Too much waits: it catches up in small steps, also in the middle of music, and both sides do the same.
  const sides = [new Voice({ steady: true }), new Voice({ steady: true })];
  const makers = [toneMaker(), toneMaker(0.1)];
  sides.forEach((side, one) => { side.target = 10; for (let i = 0; i < 40; i++) side.push(makers[one](), 0, 0.5, { mark: i * 20 }); });
  const outs = sides.map((side, one) => listen(side, Array.from({ length: 1000 }, (_, i) => [i * 20 + 1, makers[one]()]), 20_000));
  assert.equal(sides[0].waiting, sides[1].waiting);
  assert.ok(sides[0].waiting <= 15 && sides[0].waiting >= 10, `${sides[0].waiting}`);
  assert.equal(silence(outs[0]), 0);
  assert.ok(biggestStep(outs[0]) < TONE_STEP * 2, `${biggestStep(outs[0])}`);
});

test('a test of the microphone plays everything, and a voice can be louder or silent', () => {
  const [voice, next] = [new Voice(), toneMaker()];
  voice.patient = true;
  const out = listen(voice, [...Array.from({ length: 200 }, () => [0, next()]), [1, null]], 4500);
  assert.equal(silence(out), 0);
  assert.equal(Math.round(out.findLastIndex((value) => Math.abs(value) > 0.01) / RATE * 10), 40);
  for (const gain of [0, 1.5]) {
    const other = Object.assign(new Voice(), { gain });
    const made = toneMaker();
    const peak = Math.max(...listen(other, Array.from({ length: 20 }, (_, i) => [i * 20, made()]), 400));
    assert.ok(Math.abs(peak - gain * 0.5) < 0.02, `${peak}`);
  }
});

test('someone who is turned up a lot stays clear when they get loud', () => {
  /** What comes out of the speakers for a tone, and how much of that isn't the tone, from 0 to 1. */
  const hear = (size, gain) => {
    const made = toneMaker(size);
    const out = listen(Object.assign(new Voice(), { gain }), Array.from({ length: 60 }, (_, i) => [i * 20, made()]), 1100).map(limited).subarray(RATE / 10);
    let [sine, cosine, all] = [0, 0, 0];
    const part = out.subarray(0, RATE); // whole waves
    part.forEach((value, i) => { const angle = 2 * Math.PI * 300 * i / RATE; sine += value * Math.sin(angle); cosine += value * Math.cos(angle); all += value * value; });
    return { peak: Math.max(...part.subarray(0, FRAME)), noise: Math.sqrt(Math.max(0, 1 - 2 * (sine ** 2 + cosine ** 2) / part.length / all)) };
  };
  const quiet = hear(0.1, 4);
  assert.ok(Math.abs(quiet.peak - 0.4) < 0.01 && quiet.noise < 0.01, JSON.stringify(quiet));
  for (const size of [0.5, 1]) { const loud = hear(size, 4); assert.ok(loud.peak > 0.85 && loud.peak <= 1 && loud.noise < 0.04, JSON.stringify(loud)); }
  // At 100%, even loud people sound as they always did.
  assert.ok(Math.abs(hear(0.6, 1).peak - 0.6) < 0.01);

  // One loud word among quiet ones: nothing clicks, and soon after it the voice is as loud as before.
  const [soft, loud] = [toneMaker(0.1), toneMaker(0.8)];
  const out = listen(Object.assign(new Voice(), { gain: 4 }), Array.from({ length: 100 }, (_, i) => { const both = [soft(), loud()]; return [i * 20, both[i >= 40 && i < 50 ? 1 : 0]]; }), 2000);
  const peak = (from, to) => out.subarray(RATE * from, RATE * to).reduce((most, value) => Math.max(most, Math.abs(value)), 0);
  assert.ok(Math.abs(peak(0.5, 0.7) - 0.4) < 0.01);
  assert.ok(peak(0.85, 1) <= 1.001, `${peak(0.85, 1)}`);
  assert.ok(Math.abs(peak(1.5, 1.9) - 0.4) < 0.01, `${peak(1.5, 1.9)}`);
  assert.ok(biggestStep(out) < 2 * Math.PI * 300 / RATE * 1.5, `${biggestStep(out)}`);
});
