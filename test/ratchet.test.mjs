import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import test from 'node:test';
import { newGateKey } from '../app/lib/friends/keys.mjs';
import { fileParts, packLetter, unpackLetter } from '../app/lib/friends/letters.mjs';
import { LETTER_OVERHEAD, open, seal, startRatchet } from '../app/lib/friends/ratchet.mjs';

/** Two devices that have just agreed on keys. */
function pair() {
  const shared = { friendship: randomBytes(32), secrets: [randomBytes(32), randomBytes(32)], addresses: ['one.onion', 'two.onion'] };
  const key = newGateKey();
  const sides = { first: startRatchet({ ...shared, first: true, key: key.publicKey }), second: startRatchet({ ...shared, first: false, key }) };
  assert.equal(sides.first.id, sides.second.id);
  return {
    sides,
    write(from, text) { const { state, letter } = seal(sides[from], Buffer.from(text)); sides[from] = JSON.parse(JSON.stringify(state)); return letter; },
    read(by, letter) { const opened = open(sides[by], letter); if (!opened) return null; sides[by] = JSON.parse(JSON.stringify(opened.state)); return opened.contents.toString(); },
  };
}

test('letters: both can write first, and every one opens once', () => {
  const { write, read } = pair();
  const [a, b] = [write('first', 'from the first'), write('second', 'from the second')];
  assert.equal(read('second', a), 'from the first');
  assert.equal(read('first', b), 'from the second');
  assert.equal(read('second', a), null);
  assert.equal(read('first', b), null);
  assert.equal(read('first', write('first', 'to myself')), null); // the server sends one back to its writer
  assert.equal(a.length, 'from the first'.length + LETTER_OVERHEAD);
});

test('letters: any order, with some lost, over many turns', () => {
  const { sides, write, read } = pair();
  const onWay = { first: [], second: [] };
  let [sent, opened] = [0, 0];
  for (let round = 0; round < 400; round++) {
    const from = randomInt(2) ? 'first' : 'second';
    for (let count = randomInt(4); count > 0; count--) onWay[from].push([write(from, `${from} ${sent}`), `${from} ${sent++}`]);
    const to = randomInt(2) ? 'first' : 'second';
    const waiting = onWay[to === 'first' ? 'second' : 'first'];
    for (let count = randomInt(4); count > 0 && waiting.length; count--) {
      const [[letter, text]] = waiting.splice(randomInt(waiting.length), 1);
      if (randomInt(10) === 0) continue; // lost
      assert.equal(read(to, letter), text);
      assert.equal(read(to, letter), null);
      opened++;
    }
  }
  assert.ok(opened > 100);
  assert.ok(sides.first.kept.length < 2001);
});

test('letters: a changed or foreign one is refused, and nothing is lost by it', () => {
  const { sides, write, read } = pair();
  const letter = write('first', 'the original');
  const before = JSON.stringify(sides.second);
  for (let at = 0; at < letter.length; at += 3) {
    const changed = Buffer.from(letter);
    changed[at] ^= 1;
    assert.equal(read('second', changed), null, `byte ${at}`);
  }
  for (const wrong of [Buffer.alloc(0), Buffer.from([1]), letter.subarray(0, -1), Buffer.concat([letter, Buffer.from([0])]), randomBytes(500), pair().write('first', 'someone else')]) assert.equal(read('second', wrong), null);
  assert.equal(JSON.stringify(sides.second), before);
  assert.equal(read('second', letter), 'the original');
});

test('letters: old keys are gone, and stolen ones are worthless after both have answered', () => {
  const { sides, write, read } = pair();
  const old = write('first', 'yesterday');
  assert.equal(read('second', old), 'yesterday');
  assert.equal(open(sides.second, old), null); // whoever steals the keys now can't open it any more
  // Someone has everything the second device knows, and sees all letters.
  const stolen = structuredClone(sides.second);
  read('first', write('second', 'a'));
  read('second', write('first', 'b'));
  read('first', write('second', 'c'));
  const later = write('first', 'private again');
  assert.equal(open(stolen, later), null);
  assert.equal(read('second', later), 'private again');
});

test('letters: too many missing ones aren’t searched for', () => {
  const { sides, write, read } = pair();
  let last;
  for (let count = 0; count < 1002; count++) last = write('first', 'x');
  assert.equal(read('second', last), null);
  assert.equal(sides.second.kept.length, 0);
  const other = pair();
  for (let count = 0; count < 1001; count++) last = other.write('first', 'y');
  assert.equal(other.read('second', last), 'y');
  assert.equal(other.sides.second.kept.length, 1000);
});

test('what is inside a letter: filled up to few sizes, and anything odd counts as nothing', () => {
  const messages = [{ t: 'message', text: 'Hi 🌙' }, { t: 'got', uid: 'x' }];
  const bytes = packLetter(messages);
  assert.equal(bytes.length, 1024);
  assert.deepEqual(unpackLetter(bytes), messages);
  assert.equal(packLetter([{ t: 'message', text: 'x'.repeat(1100) }]).length, 2048);
  assert.equal(packLetter([{ t: 'message', text: 'x'.repeat(65 * 1024) }]), null);
  const odd = (value) => { const text = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)); const head = Buffer.alloc(4); head.writeUInt32BE(text.length); return Buffer.concat([head, text]); };
  assert.deepEqual(unpackLetter(odd([null, 1, [], {}, { t: 1 }, { t: 'got' }])), [{ t: 'got' }]);
  for (const wrong of [odd('{'), odd({ t: 'got' }), Buffer.alloc(0), Buffer.alloc(1024), Buffer.from([255, 255, 255, 255, 1])]) assert.deepEqual(unpackLetter(wrong), []);
});

test('pieces of a file: each has its place, its size doesn’t tell much, and none can be exchanged', () => {
  const secret = randomBytes(32);
  const bytes = randomBytes(64 * 1024 + 1500);
  const parts = fileParts(secret, bytes.length);
  assert.equal(parts.count, 2);
  const sealed = [parts.seal(0, bytes.subarray(0, 64 * 1024)), parts.seal(1, bytes.subarray(64 * 1024))];
  assert.deepEqual(sealed.map(({ length }) => length), [64 * 1024 + 16, 2048 + 16]);
  assert.deepEqual(Buffer.concat(sealed.map((part, index) => parts.open(index, part))), bytes);
  assert.equal(parts.open(1, sealed[0]), null);
  assert.equal(parts.open(0, sealed[1]), null);
  assert.equal(fileParts(randomBytes(32), bytes.length).open(0, sealed[0]), null);
  assert.notDeepEqual(parts.name(0), parts.name(1));
});
