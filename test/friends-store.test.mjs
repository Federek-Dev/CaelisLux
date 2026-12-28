import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CodeError, codeText, codeWords, connectionKeys, friendshipKey, isGateKey, keyOfAddress, meetingPoint, newCode, newGateKey, onionFromSeed, parseCode, safetyWords, signAsAddress, signedByAddress } from '../app/lib/friends/keys.mjs';
import { createChat } from '../app/lib/friends/chat.mjs';
import { STATE, openChatStore } from '../app/lib/friends/store.mjs';
import { toBase64Url } from '../shared/crypto.mjs';
import { NEWEST_PRIVATE, OLDEST_PRIVATE, PRIVATE_LIMITS, readFriendProfile, readGet, readPrivateMessage } from '../shared/private.mjs';
import { makeGif } from './helpers/gif.mjs';
import { afterwards, temporaryFolder, until } from './helpers/world.mjs';

const uid = () => toBase64Url(randomBytes(16));
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const GB = 1024 ** 3;

function testStore(t, options = {}) {
  const folder = options.folder ?? temporaryFolder(t);
  const store = openChatStore({ folder, key: Buffer.alloc(32, 7), limit: () => 2 * GB, space: () => 100 * GB, ...options });
  let open = true;
  store.close = ((close) => () => { if (open) close(); open = false; })(store.close);
  afterwards(t, () => store.close());
  return Object.assign(store, { folder });
}
const words = (text, more = {}) => ({ uid: uid(), at: 1_700_000_000_000, text, reply: null, files: [], ...more });
/** Receives a whole file as a friend's app would send it. */
function receive(store, friend, bytes, name = hash(bytes)) {
  store.receive(friend, name, bytes.length);
  let last;
  for (let at = 0; at < bytes.length; at += PRIVATE_LIMITS.piece) last = store.receivePiece(friend, name, bytes.subarray(at, at + PRIVATE_LIMITS.piece));
  return last;
}

test('a code can be read as letters or as words, and mistakes are explained', () => {
  const secret = newCode();
  assert.match(codeText(secret), /^([A-Z2-7]{4}-){6}[A-Z2-7]{4}$/);
  assert.equal(codeWords(secret).length, 12);
  for (const form of [codeText(secret), codeText(secret).toLowerCase().replaceAll('-', ''), ` ${codeText(secret).replaceAll('-', ' ')} `, codeWords(secret).join(' '), codeWords(secret).map((word, index) => `${index + 1}. ${word}`).join('\n')]) {
    assert.deepEqual(parseCode(form), secret);
  }
  const text = codeText(secret);
  // Always the same typo: one in 256 fits the checksum by chance, and then the code only leads to nobody.
  const fixed = codeText(Buffer.alloc(16, 7));
  const wrong = (fixed[0] === 'A' ? 'B' : 'A') + fixed.slice(1);
  for (const [form, message] of [['', /Paste the code/], [wrong, /typos/], [text.slice(0, 20), /28 letters and numbers, but this has/], ['caelislux://join/abc', /invite link for a server/],
    [codeWords(secret).slice(1).join(' '), /12 words, but this has 11/], [[...codeWords(secret).slice(1), 'qwertz'].join(' '), /Word 12/], ['x'.repeat(500), /too long/]]) {
    assert.throws(() => parseCode(form), (error) => error instanceof CodeError && message.test(error.message), form);
  }
});

test('keys: both friends get the same ones, and nobody can claim another address', () => {
  const [mira, tom] = [randomBytes(32), randomBytes(32)].map((seed) => ({ seed, secret: randomBytes(32), ...onionFromSeed(seed) }));
  assert.equal(keyOfAddress(mira.address).length, 32);
  assert.equal(keyOfAddress(mira.address.replace(/^./, (char) => (char === 'a' ? 'b' : 'a'))), null);
  const friendship = friendshipKey(mira, tom);
  assert.notDeepEqual(friendship, friendshipKey(tom, mira));
  // A connection has other keys in the other direction, so an app can't be connected to itself.
  assert.deepEqual(connectionKeys(friendship, mira.address, tom.address), connectionKeys(friendship, mira.address, tom.address));
  assert.notDeepEqual(connectionKeys(friendship, mira.address, tom.address).psk, connectionKeys(friendship, tom.address, mira.address).psk);
  assert.deepEqual(safetyWords(friendship, mira.address, tom.address), safetyWords(friendship, tom.address, mira.address));
  assert.notDeepEqual(safetyWords(friendship, mira.address, tom.address), safetyWords(randomBytes(32), mira.address, tom.address));
  const proof = signAsAddress(mira.seed, 'label', ['one', 'two']);
  assert.ok(signedByAddress(mira.address, proof, 'label', ['one', 'two']));
  for (const [address, label, parts] of [[tom.address, 'label', ['one', 'two']], [mira.address, 'other', ['one', 'two']], [mira.address, 'label', ['one', 'three']]]) assert.equal(signedByAddress(address, proof, label, parts), false);
  assert.ok(isGateKey(newGateKey().publicKey));
  assert.equal(isGateKey(Buffer.alloc(32)), false); // would give a secret that everybody knows
  const code = newCode();
  assert.deepEqual(meetingPoint(code), meetingPoint(code));
  assert.notEqual(meetingPoint(code).address, meetingPoint(newCode()).address);
});

test('what a friend’s app sends is only taken when it is allowed', () => {
  const file = { id: 'a'.repeat(64), size: 5, name: '../evil\u202Egpj.exe' };
  const good = { uid: uid(), at: 1000, text: ' Hi \n', reply: null, files: [] };
  assert.deepEqual(readPrivateMessage(good, 5000), { ...good, text: ' Hi' });
  assert.equal(readPrivateMessage({ ...good, at: 9_999_999_999_999 }, 5000).at, 5000); // never from the future
  const received = readPrivateMessage({ ...good, text: '', files: [file] });
  assert.doesNotMatch(received.files[0].name, /[/\\\u202E]/);
  for (const change of [{ uid: 'short' }, { uid: 5 }, { at: -1 }, { at: '5' }, { text: '' }, { text: 'x'.repeat(4001) }, { text: 5 }, { reply: 'x' }, { files: 'x' }, { files: [null] },
    { files: [{ ...file, id: 'A'.repeat(64) }] }, { files: [{ ...file, size: 0 }] }, { files: [{ ...file, size: 51 * 1024 ** 2 }] }, { files: Array(11).fill(file) }]) assert.equal(readPrivateMessage({ ...good, ...change }), null, JSON.stringify(change).slice(0, 80));
  assert.deepEqual(readFriendProfile({ name: 'x\u202E', bio: 5, color: 'red', design: 'url(x)', avatar: { id: 'x', size: 1 }, banner: { id: 'b'.repeat(64), size: 10 } }),
    { name: 'Friend', bio: '', color: null, design: null, avatar: null, banner: { id: 'b'.repeat(64), size: 10 } });
  const get = { number: 1, uid: good.uid, file: file.id, offset: 0 };
  assert.deepEqual(readGet(get), get);
  for (const change of [{ offset: 5 }, { offset: -65536 }, { number: 0 }, { number: 2 ** 33 }, { file: '../x' }, { uid: 'x' }]) assert.equal(readGet({ ...get, ...change }), null);
});

test('messages stay after a restart, and nothing readable is on the drive', (t) => {
  const store = testStore(t);
  const hello = words('The secret meeting is at noon');
  const { message } = store.add(2, hello, { mine: true });
  assert.deepEqual(message, { id: 1, uid: hello.uid, from: 'me', at: hello.at, text: hello.text, state: 'waiting' });
  assert.equal(store.add(2, hello, { mine: true }).added, false); // the same one again changes nothing
  const answer = words('I will be there', { reply: hello.uid });
  store.add(2, answer, { mine: false });
  store.add(3, words('Someone else'), { mine: false });
  const picture = makeGif({ width: 30, height: 20, frames: 1 });
  const kept = store.keep(2, picture);
  store.add(2, words('', { files: [{ id: kept.id, size: kept.size, name: 'holiday.exe' }] }), { mine: true });
  assert.deepEqual(store.chat(2), { read: 0, last: 4, unread: 1 });
  store.markRead(2, 2);
  store.close();

  for (const name of readdirSync(store.folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name))) {
    const bytes = readFileSync(name);
    for (const secret of ['secret meeting', 'holiday', 'GIF8', kept.id, hello.uid]) assert.equal(bytes.includes(secret), false, `${name} shows “${secret}”`);
    assert.doesNotMatch(name, new RegExp(kept.id));
  }

  const again = testStore(t, { folder: store.folder });
  const { messages, more } = again.page(2, null, 50);
  assert.equal(more, false);
  assert.deepEqual(messages.map(({ text, from }) => [from, text]), [['me', hello.text], ['friend', answer.text], ['me', '']]);
  assert.deepEqual(messages[1].reply, { id: 1, from: 'me', text: hello.text });
  assert.deepEqual(messages[2].files, [{ id: kept.id, size: kept.size, name: 'holiday.exe.gif', kind: 'picture', width: 30, height: 20 }]); // named after what it really is
  assert.deepEqual(again.bytes(2, kept.id), picture);
  assert.equal(again.bytes(3, kept.id), null); // another chat doesn't have it
  assert.deepEqual(again.chat(2), { read: 2, last: 4, unread: 0 });
  assert.deepEqual(again.page(2, 3, 1).messages.map(({ id }) => id), [2]);
  assert.equal(again.page(2, 3, 1).more, true);
  again.close();
  // With another key, or after someone changed the file, nothing opens.
  const other = testStore(t, { folder: store.folder, key: Buffer.alloc(32, 8) });
  assert.throws(() => other.page(2, null, 50));
});

test('a message waits until the friend has it with all its files', (t) => {
  const store = testStore(t);
  const file = store.keep(2, Buffer.from('some contents'));
  const [first, second] = [words('one'), words('two', { files: [{ id: file.id, size: file.size, name: 'a.txt' }] })];
  store.add(2, first, { mine: true });
  store.add(2, second, { mine: true });
  assert.equal(store.waiting(2), 2);
  assert.equal(store.nextWaiting(2, 0).uid, first.uid);
  assert.deepEqual(store.nextWaiting(2, 1).files, second.files);
  assert.equal(store.nextWaiting(2, 2), null);
  assert.equal(store.settle(2, first.uid, STATE.done), 1);
  assert.equal(store.settle(2, first.uid, STATE.arrived), null); // never backwards
  assert.equal(store.settle(2, second.uid, STATE.arrived), 2);
  assert.equal(store.nextWaiting(2, 0).uid, second.uid);
  assert.equal(store.settle(2, uid(), STATE.done), null);
  const reader = store.reader(2, second.uid, file.id);
  assert.equal(reader.read(0).toString(), 'some contents');
  reader.close();
  assert.equal(store.reader(2, first.uid, file.id), null); // not in that message
  assert.equal(store.reader(3, second.uid, file.id), null); // not in that chat
  const theirs = words('mine now');
  store.add(2, theirs, { mine: false });
  assert.equal(store.settle(2, theirs.uid, STATE.refused), null); // a friend can't change the state of their own message
});

test('a file arrives in pieces, also after a break, and a wrong one is thrown away', (t) => {
  const store = testStore(t);
  const bytes = randomBytes(PRIVATE_LIMITS.piece * 2 + 1000);
  const id = hash(bytes);
  const message = words('look', { files: [{ id, size: bytes.length, name: 'data.bin' }] });
  store.add(2, message, { mine: false });
  assert.equal(store.page(2, null, 5).messages[0].files[0].missing, 'coming');
  assert.deepEqual(store.lacking(2, message.uid), [{ id, size: bytes.length }]);
  assert.equal(store.isWhole(2, message.uid), false);
  store.receive(2, id, bytes.length);
  store.receivePiece(2, id, bytes.subarray(0, PRIVATE_LIMITS.piece));
  assert.equal(store.receivePiece(2, id, bytes.subarray(0, 10)), null); // pieces have one size
  assert.equal(store.receive(2, id, bytes.length).received, PRIVATE_LIMITS.piece); // goes on where it stopped
  store.receivePiece(2, id, bytes.subarray(PRIVATE_LIMITS.piece, PRIVATE_LIMITS.piece * 2));
  assert.equal(store.receivePiece(2, id, bytes.subarray(PRIVATE_LIMITS.piece * 2)).done, 'right');
  assert.deepEqual(store.bytes(2, id), bytes);
  assert.equal(store.isWhole(2, message.uid), true);

  const promised = hash(Buffer.from('a cat picture'));
  store.add(2, words('', { files: [{ id: promised, size: 4, name: 'cat.png' }] }), { mine: false });
  assert.equal(receive(store, 2, Buffer.from('evil'), promised).done, 'wrong');
  assert.equal(store.has(2, promised), false);
  assert.deepEqual(store.giveUp(2, promised), [2]);
  assert.equal(store.page(2, null, 5).messages[1].files[0].missing, 'gone');
  assert.equal(readdirSync(path.join(store.folder, 'files')).length, 1);
  // Someone who changes a file on the drive only gets an error.
  const name = path.join(store.folder, 'files', readdirSync(path.join(store.folder, 'files'))[0]);
  const sealed = readFileSync(name);
  sealed[100] ^= 1;
  writeFileSync(name, sealed);
  assert.throws(() => store.bytes(2, id));
});

test('deleted messages don’t come back', (t) => {
  const store = testStore(t);
  const [mine, theirs] = [words('mine'), words('theirs')];
  store.add(2, mine, { mine: true });
  store.add(2, theirs, { mine: false });
  assert.equal(store.remove(2, 1), true); // the friend has to hear about it
  assert.deepEqual(store.deletions(2), [mine.uid]);
  assert.equal(store.remove(2, 2), false);
  assert.equal(store.remove(2, 2), null);
  assert.deepEqual(store.add(2, theirs, { mine: false }), { message: null, added: false });
  store.confirmDeletion(2, mine.uid);
  assert.deepEqual(store.deletions(2), []);

  const file = store.keep(2, Buffer.from('twice'));
  const files = [{ id: file.id, size: file.size, name: 'x.txt' }];
  const [one, two] = [store.add(2, words('a', { files }), { mine: true }), store.add(2, words('b', { files, reply: theirs.uid }), { mine: true })];
  assert.deepEqual(two.message.reply, { id: 0 }); // what it answers is gone
  store.remove(2, one.message.id);
  assert.ok(store.has(2, file.id)); // the other message still shows it
  assert.equal(store.removeTheirs(2, two.message.uid), null); // a friend can't delete your messages
  store.remove(2, two.message.id);
  assert.equal(store.has(2, file.id), false);
  assert.deepEqual(readdirSync(path.join(store.folder, 'files')), []);
});

test('when the space is used up, the oldest files go first, and never those that wait', (t) => {
  let limit = 10_000;
  let free = 100 * GB;
  const store = testStore(t, { limit: () => limit, space: () => free, spare: 1000 });
  const send = (friend, size, mine) => {
    const bytes = randomBytes(size);
    const message = words('', { files: [{ id: hash(bytes), size, name: 'x.bin' }] });
    if (mine) store.keep(friend, bytes);
    store.add(friend, message, { mine });
    if (!mine) receive(store, friend, bytes);
    return { ...message, file: hash(bytes) };
  };
  const waiting = send(2, 4000, true);
  const old = send(2, 3000, false);
  const other = send(3, 2000, false);
  const bytes = randomBytes(3000);
  const { removed } = store.keep(2, bytes);
  assert.deepEqual(removed, [{ friend: 2, message: 2 }]); // out of the chat that needs the most
  assert.equal(store.message(2, 2).files[0].missing, 'gone');
  assert.ok(store.has(2, waiting.file) && store.has(3, other.file) && !store.has(2, old.file));
  assert.throws(() => store.keep(2, randomBytes(9000)), { code: 'private-full' });
  assert.equal(store.receive(3, 'f'.repeat(64), 9000), null);
  store.settle(2, waiting.uid, STATE.done); // now it may go
  limit = 3000;
  free = 10; // a full drive is the best reason to lower the limit, so this has to work then
  store.tidy();
  free = 100 * GB;
  assert.ok(!store.has(2, waiting.file));
  assert.ok(store.usage().used <= 3000 || !store.has(3, other.file));
  limit = 100_000;
  free = 1500;
  assert.throws(() => store.keep(2, randomBytes(600)), /drive is too full/);
  assert.deepEqual(store.usage().free, 1500);
  store.clear(2);
  assert.deepEqual(store.page(2, null, 5).messages, []);
  assert.equal(store.add(2, { uid: old.uid, at: 5, text: 'x', reply: null, files: [] }, { mine: false }).message, null);
  store.forget(2);
  store.forget(3);
  assert.deepEqual(readdirSync(path.join(store.folder, 'files')), []);
});

test('a file over two connections at once: pieces that came twice count once', async (t) => {
  // After a loss, both apps connect again, so there can be two for a moment. The file is asked for on both.
  const store = testStore(t);
  const { piece } = PRIVATE_LIMITS;
  const bytes = randomBytes(piece * 6 + 1000);
  const message = words('look', { files: [{ id: hash(bytes), size: bytes.length, name: 'data.bin' }] });
  const on = new Proxy({}, { get: () => () => {} });
  const connect = () => {
    const [coming, sent] = [[], []];
    let waiting = null;
    const turn = () => { if (waiting && coming.length) { const next = waiting; waiting = null; next(coming.shift()); } };
    const wire = { closed: false, heardAt: Date.now(), saidAt: Date.now(), send: (value) => sent.push(value), sendPiece: async () => {}, next: () => new Promise((resolve) => { waiting = resolve; turn(); }), close(error) { wire.closed = true; wire.reason = error; } };
    void createChat({ wire, store, friend: 2, app: '1.0.0', side: 'second', status: () => 'online', mine: () => ({ name: 'Tom' }), picture: () => null, on }).run();
    const hear = (value) => { coming.push(value); turn(); };
    return { wire, sent, hear,
      /** The friend's app says hello and sends the message. Gives the place from which the file is wanted. */
      async start() {
        hear({ message: { t: 'hello', app: '1.0.0', protocol: [OLDEST_PRIVATE, NEWEST_PRIVATE], side: 'first', status: 'online' } });
        hear({ message: { t: 'message', ...message } });
        return (await until(() => sent.find(({ t }) => t === 'get'), 'the wish')).offset;
      },
      give(index) { hear({ piece: bytes.subarray(index * piece, (index + 1) * piece), number: 1 }); } };
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const old = connect();
  assert.equal(await old.start(), 0);
  old.give(0);
  await settle();
  const fresh = connect();
  assert.equal(await fresh.start(), piece); // it goes on where the other one is
  for (const index of [1, 2, 3]) old.give(index); // what was still on its way
  await settle();
  for (const index of [1, 2, 3, 4, 5]) fresh.give(index);
  await settle();
  old.give(4);
  old.give(5);
  old.give(6); // the old one is even faster in the end
  await settle();
  assert.equal(store.page(2, null, 5).messages[0].files[0].missing, undefined);
  assert.ok(store.bytes(2, hash(bytes)).equals(bytes));
  fresh.give(6);
  await settle();
  assert.deepEqual([old, fresh].map(({ wire }) => wire.reason), [undefined, undefined]);
  for (const { sent } of [old, fresh]) assert.ok(sent.some(({ t, uid: which, whole }) => t === 'got' && which === message.uid && whole), 'the friend hears that it’s complete');
});
