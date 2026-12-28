import assert from 'node:assert/strict';
import test from 'node:test';
import { createCallKeys, markOf, newCallId, newCallKey } from '../app/lib/call-keys.mjs';
import { MOST_SEALED, SEAL, SEALED, STEP, isRoom, isSealedPiece } from '../shared/calls.mjs';
import { EXTRA, KEY, TONE, isScreenPiece, packScreen, timeOf } from '../shared/screen.mjs';
import { PAUSE, SOUND, VOICE_LIMITS } from '../shared/voice.mjs';

/** The encryption of private calls: only the other one can open it, and nothing twice. */

const pair = () => { const [key, id] = [newCallKey(), newCallId()]; return [createCallKeys(key, id, true), createCallKeys(key, id, false), key, id]; };
const speech = (length, fill = 7) => { const data = new Uint8Array(1 + length).fill(fill); data[0] = SOUND; return data; };

test('sound: the other one gets it as it was, and its size says nothing', () => {
  const [mira, tom] = pair();
  assert.equal(mira.room, tom.room);
  assert.ok(isRoom(mira.room));
  const sizes = new Set();
  for (const piece of [Uint8Array.of(PAUSE), speech(1), speech(80), speech(120), speech(STEP - 3)]) {
    const sealed = mira.sealSound(piece);
    assert.ok(isSealedPiece(sealed));
    assert.equal(sealed[0], SEALED);
    sizes.add(sealed.length);
    assert.deepEqual([...tom.openSound(sealed)], [...piece]);
  }
  assert.deepEqual([...sizes], [1 + SEAL + STEP]);
  const largest = mira.sealSound(speech(VOICE_LIMITS.piece));
  assert.equal(largest.length, MOST_SEALED);
  assert.equal(tom.openSound(largest).length, 1 + VOICE_LIMITS.piece);
  // What was said isn't in it anywhere, and the same words look different every time.
  const words = speech(100, 65);
  const [first, second] = [mira.sealSound(words), mira.sealSound(words)];
  assert.equal(first.includes(Buffer.alloc(4, 65)), false);
  assert.notDeepEqual(first.subarray(5), second.subarray(5));
});

test('what was changed, repeated or comes from somewhere else is thrown away', () => {
  const [mira, tom] = pair();
  const [first, second] = [mira.sealSound(speech(50, 1)), mira.sealSound(speech(50, 2))];
  for (const place of [1, 4, 5, 60, second.length - 1]) {
    const changed = Uint8Array.from(second);
    changed[place] ^= 1;
    assert.equal(tom.openSound(changed), null, String(place));
  }
  assert.ok(tom.openSound(second));
  assert.deepEqual([tom.openSound(second), tom.openSound(first)], [null, null]); // twice, and an older one
  assert.equal(mira.openSound(mira.sealSound(speech(9))), null); // back to whoever sent it
  const [, other] = pair();
  assert.equal(other.openSound(mira.sealSound(speech(9))), null);
  assert.equal(tom.openScreen(mira.sealSound(speech(9))), null);
  assert.deepEqual([new Uint8Array(0), Uint8Array.of(SOUND, 1), new Uint8Array(1 + SEAL + STEP)].map((data) => tom.openSound(data)), [null, null, null]);
  assert.ok(tom.openSound(mira.sealSound(speech(9)))); // and none of this has disturbed the call
});

test('screens: the server sees the kind and the time and can’t change them', () => {
  const [mira, tom] = pair();
  const picture = packScreen(KEY, 1234, Uint8Array.of(1, 2, 3, 4), 0);
  const sealed = tom.sealScreen(picture);
  assert.deepEqual([sealed[0], timeOf(sealed), sealed.length], [KEY, 1234, picture.length + SEAL]);
  assert.ok(isScreenPiece(sealed, SEAL));
  assert.deepEqual([...mira.openScreen(sealed)], [...picture]);
  for (const place of [0, 4]) { // another kind, or another time
    const changed = Uint8Array.from(tom.sealScreen(picture));
    changed[place] = place ? changed[place] + 1 : EXTRA;
    assert.equal(mira.openScreen(changed), null);
  }
  const pause = packScreen(TONE, 9, new Uint8Array(0));
  assert.deepEqual([...mira.openScreen(tom.sealScreen(pause))], [...pause]);
  assert.equal(mira.openScreen(picture), null); // one that isn't encrypted
});

test('marks of servers: the same for both, different in every call, and without the name', () => {
  const [, , key, id] = pair();
  assert.equal(markOf(key, id, 'server one'), markOf(key, id, 'server one'));
  assert.ok(isRoom(markOf(key, id, 'server one'))); // 16 bytes
  assert.equal(new Set([markOf(key, id, 'server one'), markOf(key, id, 'server two'), markOf(newCallKey(), id, 'server one'), markOf(key, newCallId(), 'server one')]).size, 4);
});
