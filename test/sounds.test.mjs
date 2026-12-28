import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { RATE, RECIPES, loudnessOf, render, wavOf } from '../tools/sounds.mjs';

const made = Object.fromEntries(Object.entries(RECIPES).map(([name, recipe]) => [name, render(recipe)]));
const file = (name) => readFileSync(new URL(`../app/public/sound-${name}.wav`, import.meta.url));
/** How often it goes up through zero in a second: about its pitch, because these are simple sounds. */
function pitchOf([left], from, to) {
  let count = 0;
  for (let i = Math.round(from * RATE) + 1; i < to * RATE; i++) if (left[i - 1] < 0 && left[i] >= 0) count++;
  return count / (to - from);
}

/** Which of these tones (Hz) is the loudest in it. */
function loudestOf([left, right], from, to, tones) {
  const [first, count] = [Math.round(from * RATE), Math.round((to - from) * RATE)];
  const strength = (tone) => {
    let [a, b] = [0, 0];
    for (let i = 0; i < count; i++) {
      const value = (left[first + i] + right[first + i]) * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / count));
      a += value * Math.cos(2 * Math.PI * tone * i / RATE);
      b += value * Math.sin(2 * Math.PI * tone * i / RATE);
    }
    return Math.hypot(a, b);
  };
  return tones.toSorted((one, other) => strength(other) - strength(one))[0];
}

test('the files are what the recipes make', () => {
  for (const [name, sides] of Object.entries(made)) {
    const [mine, theirs] = [wavOf(sides), file(name)];
    assert.equal(theirs.length, mine.length, `${name}: run node tools/sounds.mjs`);
    let most = 0;
    for (let at = 44; at < mine.length; at += 2) most = Math.max(most, Math.abs(mine.readInt16LE(at) - theirs.readInt16LE(at)));
    assert.ok(most <= 2, `${name}: ${most}`);
  }
});

test('all sounds: short, not too loud, and without a click', () => {
  for (const [name, sides] of Object.entries(made)) {
    const [{ length }] = sides;
    const { loop, notes } = RECIPES[name];
    assert.ok(loop ? length === Math.round(loop * RATE) && notes.length > 3 : length < 1.3 * RATE, name); // long ones sound festive, and ringing is more than one sound
    const loud = loudnessOf(sides);
    assert.ok(loud > -32 && loud < -24.5, `${name}: ${loud}`);
    for (const side of sides) {
      assert.ok(side.every((value) => Math.abs(value) < 0.4), name);
      assert.ok(Math.abs(side[0]) < 0.0001 && Math.abs(side.at(-1)) < 0.0001, name);
      for (let i = 1; i < length; i++) assert.ok(Math.abs(side[i] - side[i - 1]) < 0.03, `${name} at ${i}`);
    }
  }
});

test('ringing: a little tune for the one who is called, and four quiet notes for the one who calls', () => {
  const { ringing, calling } = made;
  const tones = [196, 220, 247, 262, 294, 330, 370, 392, 440, 494];
  const heard = (sides, times) => times.map((at) => loudestOf(sides, at + 0.02, at + 0.13, tones));
  assert.deepEqual(heard(calling, [0, 0.15, 0.54, 0.69]), [294, 392, 294, 440]); // it begins like someone coming in
  assert.deepEqual(heard(ringing, [0, 0.15, 0.3, 0.45, 1.2, 1.35, 1.5, 1.65]), [196, 247, 294, 370, 220, 262, 330, 392]); // up, and up again from a bit higher
  assert.ok(loudnessOf(ringing) > loudnessOf(calling) + 5);
  // Between two turns, there's a pause.
  for (const [sides, from] of [[ringing, 2.8], [calling, 1.8]]) for (const side of sides) assert.ok(side.slice(Math.round(from * RATE)).every((value) => Math.abs(value) < 0.001));
});

test('what sounds alike would be taken for each other', () => {
  const { leave, left, shared, unshared } = made;
  // You leaving is lower, louder and closer than someone else leaving.
  assert.ok(pitchOf(left, 0.02, 0.11) > pitchOf(leave, 0.01, 0.08) * 1.15);
  assert.ok(pitchOf(left, 0.25, 0.5) > pitchOf(leave, 0.2, 0.35) * 1.08);
  assert.ok(loudnessOf(leave) > loudnessOf(left) + 2);
  assert.ok(left[0].length > leave[0].length * 1.5);
  // The start and the end of a shared screen are a pair: the same rhythm, and the last note tells which one it is.
  const tones = [196, 220, 247, 294, 330, 392, 440, 494];
  assert.deepEqual(RECIPES.unshared.notes.map(({ at, swell }) => [at, swell]), RECIPES.shared.notes.map(({ at, swell }) => [at, swell]));
  assert.equal(loudestOf(shared, 0.2, 0.4, tones), 440);
  assert.equal(loudestOf(unshared, 0.2, 0.4, tones), 247);
  // Neither of the two that leave ends there.
  assert.equal(loudestOf(leave, 0.2, 0.4, tones), 294);
  assert.equal(loudestOf(left, 0.2, 0.4, tones), 330);
});

test('deafening and hearing again are a pair', () => {
  const { deafened, undeafened } = made;
  const beginning = ({ notes }) => notes.map(({ at, to, pitch }) => (to ? [at, pitch] : [at]));
  assert.deepEqual(beginning(RECIPES.deafened), beginning(RECIPES.undeafened)); // the same rhythm, and the same notes at first
  const tones = [185, 220, 247, 277, 330, 370, 440, 494];
  assert.equal(loudestOf(undeafened, 0.25, 0.5, tones), 330);
  assert.equal(loudestOf(deafened, 0.25, 0.5, tones), 185);
  assert.ok(deafened[0].length <= undeafened[0].length);
});

test('up means coming or on, and down means going or off', () => {
  const near = (value, wanted) => assert.ok(Math.abs(value - wanted) < wanted * 0.12, `${value} instead of ${wanted}`);
  assert.ok(pitchOf(made.join, 0.15, 0.4) > pitchOf(made.join, 0.01, 0.09) * 1.2);
  assert.ok(pitchOf(made.leave, 0.2, 0.35) * 1.2 < pitchOf(made.leave, 0.01, 0.08));
  assert.ok(pitchOf(made.left, 0.25, 0.5) * 1.2 < pitchOf(made.left, 0.02, 0.11));
  near(pitchOf(made.muted, 0.1, 0.2), 247);
  near(pitchOf(made.unmuted, 0.1, 0.2), 330);
  assert.ok(pitchOf(made.undeafened, 0, 0.07) * 1.1 < pitchOf(made.undeafened, 0.25, 0.45));
});
