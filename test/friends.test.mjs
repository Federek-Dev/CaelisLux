import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import { describe, test } from 'node:test';
import { toBase64Url } from '../shared/crypto.mjs';
import { greet } from '../app/lib/friends/chat.mjs';
import { codeWords, connectionKeys, newGateKey, onionFromSeed, openCode, parseCode, sealCode } from '../app/lib/friends/keys.mjs';
import { socksConnect } from '../app/lib/friends/tor.mjs';
import { secure } from '../app/lib/friends/wire.mjs';
import { befriend, createFakeTorNetwork, friendly } from './helpers/friends.mjs';
import { makeGif } from './helpers/gif.mjs';
import { until } from './helpers/world.mjs';

const nonce = () => toBase64Url(randomBytes(16));
const say = (person, text, more = {}, friend = 2) => person.friends.send(friend, nonce(), text, more);
const twoFriends = async (t, options = {}) => {
  const network = createFakeTorNetwork();
  const [mira, tom] = [await friendly(t, 'Mira', { network, ...options }), await friendly(t, 'Tom', { network, ...options })];
  await befriend(mira, tom);
  await mira.online();
  return { network, mira, tom };
};

// They mostly wait for each other, so several can run at the same time.
describe('private chats', { concurrency: 5 }, () => {
test('Tor that doesn’t work for long is reported, and “Try again” starts it anew', async (t) => {
  const { mira } = await twoFriends(t);
  const tor = () => mira.friends.snapshot().tor;
  assert.equal(tor().trouble, false);
  const { start } = mira.tor;
  mira.tor.start = async function () { this.starts++; this.set('failed', 'Tor ended unexpectedly.'); };
  mira.tor.set('failed', 'Tor ended unexpectedly.');
  assert.equal(tor().trouble, false); // it may come back by itself
  await until(() => tor().trouble, 'the trouble');
  assert.deepEqual(await mira.friends.retryTor(), { ready: false });
  assert.equal(tor().trouble, true);
  mira.tor.start = start;
  assert.deepEqual(await mira.friends.retryTor(), { ready: true });
  await until(() => !tor().trouble && mira.last('friends').tor.trouble === false, 'the end of the trouble');
});

test('without friends, nobody has to reach this device, so nothing is wrong', async (t) => {
  const network = createFakeTorNetwork();
  const mira = await friendly(t, 'Mira', { network });
  await mira.friends.makeCode();
  await until(() => mira.friends.snapshot().code?.state === 'ready', 'the code');
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(mira.friends.snapshot().tor.trouble, false);
});

test('a drive that fills up is noticed, also when another program does it', async (t) => {
  let free = 5 * 1024 ** 3;
  const { mira } = await twoFriends(t, { store: { space: () => free } });
  const space = () => mira.last('friends').space;
  assert.equal(space().low, false);
  free = 0.9 * 1024 ** 3;
  await until(() => space().low, 'the news');
  assert.deepEqual([space().free, space().spare], [free, 500 * 1024 ** 2]);
  free = 0.6 * 1024 ** 3;
  await until(() => space().free === free, 'the new number');
  // A little more than the limit isn't enough yet. Otherwise the warning could come and go all the time.
  free = 1.1 * 1024 ** 3;
  await until(() => space().free === free, 'the new number');
  assert.equal(space().low, true);
  free = 2 * 1024 ** 3;
  await until(() => !space().low, 'the end');
});

test('two people become friends with a code, write, and find everything again after a restart', async (t) => {
  const { network, mira, tom } = await twoFriends(t);
  assert.equal(mira.last('befriended').name, 'Tom');
  const [seen, seenByTom] = [mira.friends.snapshot(), tom.friends.snapshot()];
  assert.equal(seen.members[1].name, 'Tom');
  assert.equal(seenByTom.members[1].name, 'Mira');
  assert.equal(seen.friends[0].words.length, 6);
  assert.deepEqual(seen.friends[0].words, seenByTom.friends[0].words); // the safety words are the same
  assert.equal(seen.friends[0].checked, false);
  assert.equal(seen.channels[0].newest, null);

  const { message } = await say(mira, 'Hi Tom!');
  assert.equal(message.from, 1);
  const arrived = await tom.until('message');
  assert.deepEqual([arrived.server, arrived.channel, arrived.message.from, arrived.message.text], ['friends', 2, 2, 'Hi Tom!']);
  await until(async () => (await mira.friends.open(2)).messages[0].state === 'done', 'the confirmation');
  await say(tom, 'Hello!', { reply: arrived.message.id });
  const answer = (await mira.until('message', ({ message: one }) => one.text === 'Hello!')).message;
  assert.deepEqual(answer.reply, { id: 1, from: 1, text: 'Hi Tom!' });
  assert.equal(mira.friends.snapshot().channels[0].unread, 1);
  // What the home page shows of the chat.
  assert.deepEqual(mira.friends.snapshot().channels[0].newest, { from: 2, at: answer.at, text: 'Hello!', files: 0, file: null });
  assert.deepEqual(tom.friends.snapshot().channels[0].newest.from, 1);
  await mira.friends.read(2, answer.id);
  assert.equal(mira.friends.snapshot().channels[0].unread, 0);
  await tom.friends.ask('typing', { channel: 2 });
  assert.equal((await mira.until('typing')).member, 2);

  // The address of each is only open for the other, and the one from the code is gone.
  await until(() => [...network.onions.values()].length === 2 && [...network.onions.values()].every(({ published, clientAuth }) => published && clientAuth.length === 1), 'both addresses');

  await mira.stop();
  await tom.online(2, false);
  mira.start();
  await mira.online();
  await tom.online();
  assert.deepEqual(await mira.texts(), ['Hi Tom!', 'Hello!']);
  await say(tom, 'Back again?');
  await until(async () => (await mira.texts()).length === 3, 'the third message');
  assert.equal(mira.tor.fake.log.some(([kind, host]) => kind === 'socks' && !host.endsWith('.onion')), false); // never anything but Tor addresses
});

test('what is written to a friend who is offline waits and arrives once, in order', async (t) => {
  const { mira, tom } = await twoFriends(t);
  await tom.stop();
  await mira.online(2, false);
  for (const text of ['one', 'two', 'three']) assert.equal((await say(mira, text)).message.state, 'waiting');
  assert.equal(mira.friends.snapshot().friends[0].waiting, 3);
  const [same] = [nonce()];
  await mira.friends.send(2, same, 'four');
  await mira.friends.send(2, same, 'four'); // the page tries again after an error: still one message
  await mira.stop(); // it also survives a restart of the sender
  mira.start();
  tom.start();
  await until(async () => (await tom.texts()).length === 4, 'the messages');
  assert.deepEqual(await tom.texts(), ['one', 'two', 'three', 'four']);
  await until(() => mira.friends.snapshot().friends[0].waiting === 0, 'all confirmations');
  assert.equal(tom.friends.snapshot().channels[0].unread, 4);
});

test('closing the app leaves Tor time to say goodbye, but only when a friend is connected', async (t) => {
  const { mira, tom } = await twoFriends(t, { times: { goodbye: 4000 } });
  /** What `look` gives in the moment when Tor is stopped, and how long that took. */
  const closing = async (one, look) => {
    const { stop } = one.tor;
    const start = Date.now();
    let result;
    one.tor.stop = () => { result = [look(), Date.now() - start]; one.tor.stop = stop; return one.tor.stop(); };
    await one.stop();
    return result;
  };
  const [stillOnline, waited] = await closing(tom, () => mira.friends.snapshot().members[1].online);
  assert.equal(stillOnline, false); // Mira had heard it before
  assert.ok(waited >= 3900);
  const [, alone] = await closing(mira, () => null);
  assert.ok(alone < 3900);
});

test('pictures and files arrive, and a friend can’t get any other file', async (t) => {
  const { mira, tom } = await twoFriends(t);
  const picture = makeGif({ width: 40, height: 30, frames: 2 });
  const big = randomBytes(1_500_000);
  const files = [];
  for (const [bytes, name] of [[picture, 'cute.hta'], [big, 'data.bin']]) files.push({ upload: await mira.friends.upload(bytes, { channel: 2 }), name });
  await say(mira, 'Look', { files });
  const first = (await tom.until('message')).message;
  assert.equal(first.files.length, 2);
  const done = (await tom.until('changed', ({ message }) => message.files.every((file) => !file.missing))).message;
  assert.deepEqual(done.files.map(({ name, kind, width }) => [name, kind, width]), [['cute.hta.gif', 'picture', 40], ['data.bin', 'file', null]]);
  assert.deepEqual(await tom.friends.download(done.files[1].id), big);
  assert.ok(tom.all('transfer').length > 0);
  await until(async () => (await mira.friends.open(2)).messages[0].state === 'done', 'the confirmation');
  await assert.rejects(tom.friends.download('0'.repeat(64)), { code: 'file-unknown' });
  await assert.rejects(say(mira, '', { files: [{ upload: 999, name: 'x' }] }), { code: 'upload-unknown' });

  // An upload that is cancelled leaves nothing behind.
  const upload = await mira.friends.upload(Buffer.from('never sent'), { channel: 2 });
  const used = mira.friends.snapshot().space.used;
  await mira.friends.ask('file.cancel', { upload });
  assert.equal(mira.friends.snapshot().space.used, used - 10);
});

test('a big file goes on where it stopped when the connection was lost', async (t) => {
  const { mira, tom } = await twoFriends(t);
  const big = randomBytes(12_000_000);
  await say(mira, '', { files: [{ upload: await mira.friends.upload(big, { channel: 2 }), name: 'film.bin' }] });
  await tom.until('transfer');
  for (const socket of tom.tor.fake.sockets) socket.destroy();
  for (const socket of mira.tor.fake.sockets) socket.destroy();
  await tom.online(2, false);
  const id = createHash('sha256').update(big).digest('hex');
  await until(async () => (await tom.friends.open(2)).messages[0].files[0].missing === undefined, 'the file');
  assert.deepEqual(await tom.friends.download(id), big);
});

test('deleting: for both, only here, and before it was sent', async (t) => {
  const { mira, tom } = await twoFriends(t);
  const mine = (await say(mira, 'oops')).message;
  await tom.until('message');
  await until(async () => (await mira.friends.open(2)).messages[0].state === 'done', 'the confirmation');
  await tom.stop();
  await mira.online(2, false);
  const later = (await say(mira, 'also oops')).message;
  await mira.friends.remove(2, mine.id);
  await mira.friends.remove(2, later.id);
  tom.start();
  await tom.until('deleted');
  assert.deepEqual(await tom.texts(), []);
  await say(tom, 'What was that?');
  const theirs = (await mira.until('message', ({ message }) => message.from === 2)).message;
  await mira.friends.remove(2, theirs.id); // only on this device
  assert.deepEqual(await mira.texts(), []);
  assert.deepEqual(await tom.texts(), ['What was that?']);
  await say(tom, 'Next');
  await until(async () => (await mira.texts()).length === 1, 'the next message');
  await mira.friends.clearChat(2);
  assert.deepEqual(await mira.texts(), []);
});

test('changing a message: here, at the friend, in quotes, and once they are back', async (t) => {
  const network = createFakeTorNetwork();
  const [mira, tom] = [await friendly(t, 'Mira', { network }), await friendly(t, 'Tom', { network })];
  await befriend(mira, tom);
  await mira.online();
  const { message: first } = await say(mira, 'Helo');
  await tom.until('message', ({ message }) => message.text === 'Helo');
  const [theirs] = (await tom.friends.open(2)).messages;
  await say(tom, 'Hi', { reply: theirs.id });
  await mira.until('message', ({ message }) => message.text === 'Hi');

  const { message } = await mira.friends.edit(2, first.id, 'Hello');
  assert.ok(message.edited >= first.at);
  const news = await tom.until('changed', ({ message: { text } }) => text === 'Hello');
  assert.equal(news.message.edited, message.edited);
  for (const one of [mira, tom]) assert.deepEqual((await one.friends.open(2)).messages.map(({ text, reply }) => [text, reply?.text]), [['Hello', undefined], ['Hi', 'Hello']]);
  await until(async () => (await mira.friends.open(2)).messages[0].change === undefined, 'the friend to confirm the change');

  // Only one's own, and not without words.
  await assert.rejects(tom.friends.edit(2, theirs.id, 'No'), (error) => error.code === 'not-yours');
  await assert.rejects(mira.friends.edit(2, first.id, '  '), (error) => error.code === 'message-not-allowed');
  await assert.rejects(mira.friends.edit(2, 999, 'Hm'), (error) => error.code === 'message-unknown');

  // While the friend is away, the change waits. A message they don't know yet simply arrives with its new text.
  await tom.stop();
  await mira.online(2, false);
  await mira.friends.edit(2, first.id, 'Hello Tom');
  const { message: second } = await say(mira, 'Tomorow');
  await mira.friends.edit(2, second.id, 'Tomorrow');
  assert.deepEqual((await mira.friends.open(2)).messages.map(({ text, change }) => [text, change]), [['Hello Tom', 'waiting'], ['Hi', undefined], ['Tomorrow', undefined]]);
  tom.events.length = 0;
  tom.start();
  await until(async () => (await tom.texts()).join() === 'Hello Tom,Hi,Tomorrow', 'the changes to arrive');
  assert.equal(tom.all('message').some(({ message: { text } }) => text === 'Tomorow'), false);
  await until(async () => (await mira.friends.open(2)).messages.every(({ change, state }) => !change && state !== 'waiting'), 'everything to be confirmed');
});

test('searching private chats: in one, in all, and to the page around a message', async (t) => {
  const network = createFakeTorNetwork();
  const [mira, tom, lena] = [await friendly(t, 'Mira', { network }), await friendly(t, 'Tom', { network }), await friendly(t, 'Lena', { network })];
  await befriend(mira, tom);
  await befriend(mira, lena);
  const { message: one } = await say(mira, 'Pizza on Friday?');
  await say(mira, 'Or a film');
  const { message: two } = await mira.friends.send(3, nonce(), 'No pízza for me');
  const words = ({ found }) => found.map(({ channel, message }) => [channel, message.text]);
  assert.deepEqual(words(await mira.friends.search('pizza')), [[3, 'No pízza for me'], [2, 'Pizza on Friday?']]);
  assert.deepEqual(words(await mira.friends.search('friday PIZZA', { channel: 2 })), [[2, 'Pizza on Friday?']]);
  assert.deepEqual(words(await mira.friends.search('pizza', { before: two.id })), [[2, 'Pizza on Friday?']]);
  assert.deepEqual(await mira.friends.search('nothing'), { found: [], next: null });
  await assert.rejects(mira.friends.search(' '), (error) => error.code === 'not-understood');
  await assert.rejects(mira.friends.search('pizza', { channel: 9 }));
  const page = await mira.friends.around(2, one.id);
  assert.deepEqual([page.messages.map(({ text }) => text), page.more, page.later], [['Pizza on Friday?', 'Or a film'], false, false]);
  assert.deepEqual((await mira.friends.newer(2, one.id)).messages.map(({ text }) => text), ['Or a film']);
});

test('friends see each other’s profile with its pictures', async (t) => {
  const { mira, tom } = await twoFriends(t);
  const [avatar, other] = [makeGif({ width: 64, height: 64, frames: 2 }), makeGif({ width: 32, height: 32, frames: 1 })];
  const change = async (wish) => { mira.profile.change(wish); mira.friends.spreadProfile(); };
  await change({ name: 'Mira M.', bio: 'Hello', color: '#aa3355', design: 'waves', avatar: mira.profile.draft('avatar', avatar) });
  const seen = await until(() => tom.friends.snapshot().members.find(({ id, avatar: id2 }) => id === 2 && id2), 'the picture');
  assert.deepEqual([seen.name, seen.bio, seen.color, seen.design], ['Mira M.', 'Hello', '#aa3355', 'waves']);
  assert.equal(tom.friends.snapshot().channels[0].name, 'Mira M.');
  assert.ok((await tom.friends.download(seen.avatar)).length);
  await change({ avatar: mira.profile.draft('avatar', other) });
  await until(() => ![null, seen.avatar].includes(tom.friends.snapshot().members[1].avatar), 'the new picture');
  await assert.rejects(tom.friends.download(seen.avatar), { code: 'file-unknown' }); // the old one is gone
  await change({ avatar: null });
  await until(() => tom.friends.snapshot().members[1].avatar === null, 'no picture');
  assert.equal(tom.friends.snapshot().space.used, 0);
});

test('a friend sees your status, and when you look offline, this device really is', async (t) => {
  const { network, mira, tom } = await twoFriends(t);
  const { address } = onionFromSeed(Buffer.from(mira.account.private.seed, 'base64url'));
  const isThere = () => network.onions.has(address);
  const show = (status) => { mira.account.status = status; mira.friends.spreadStatus(); };
  await until(() => mira.friends.snapshot().tor.reachable && tom.friends.snapshot().tor.reachable, 'both addresses');
  assert.equal(isThere(), true);
  const seen = () => { const { online, status } = tom.friends.snapshot().members[1]; return online ? status : 'offline'; };
  assert.equal(seen(), 'online');
  for (const status of ['busy', 'away']) {
    show(status);
    await until(() => seen() === status, status);
  }
  assert.equal(tom.friends.snapshot().friends[0].statuses, true);

  // Without a mailbox, everything waits, and nothing tells the two apart from an app that is closed.
  const hides = async () => {
    await until(() => seen() === 'offline' && !isThere(), 'nobody to be there');
    tom.events.length = 0;
    await say(tom, 'Are you there?');
    await say(mira, 'Psst');
    tom.tor.fake.forgetLookups();
    tom.friends.retryAll();
    await new Promise((resolve) => setTimeout(resolve, 800)); // longer than the pauses between attempts
    assert.deepEqual([isThere(), seen(), tom.all('message').length], [false, 'offline', 1]);
    assert.deepEqual(tom.all('friends').filter(({ members }) => members[1].online), []);
    // Mira can't see Tom either, and that isn't worth a warning.
    const { members: [, friend], tor } = mira.friends.snapshot();
    assert.deepEqual([friend.online, friend.status, tor.reachable, tor.trouble], [false, 'unknown', true, false]);
  };
  show('hidden');
  await hides();
  await mira.stop();
  mira.start();
  await until(() => mira.friends.snapshot().tor.state === 'ready', 'Tor');
  await hides();

  show('busy');
  await until(() => seen() === 'busy', 'Mira to be back');
  for (const one of [mira, tom]) await until(async () => (await one.texts()).length === 4, 'what has waited');
  assert.equal(mira.friends.snapshot().members[1].status, 'online');
  show('hidden'); // and at once back again, while the address is on its way
  show('online');
  show('hidden');
  await hides();

  // Older apps say nothing about it, and later ones may know more.
  const answer = (hello) => greet({ send() {}, next: async () => ({ message: { t: 'hello', protocol: [1, 1], side: 'second', ...hello } }) }, { app: '0.0.0', side: 'first', status: 'busy' });
  assert.deepEqual([await answer({}), await answer({ status: 'hidden' }), await answer({ status: 'sleeping' }), await answer({ status: { a: 1 } })].map(({ status }) => status), [null, 'hidden', 'online', 'online']);
});

test('a friend with a changed app can’t open connections without end, or make this app save all the time', async (t) => {
  const { mira, tom } = await twoFriends(t);
  const before = mira.saves;
  for (let i = 0; i < 60; i++) { tom.profile.change({ name: `Tom ${i}` }); tom.friends.spreadProfile(); }
  await until(() => mira.friends.snapshot().members[1].name === 'Tom 59', 'the last name');
  assert.ok(mira.saves - before <= 2);
  await mira.stop();
  assert.equal(mira.account.private.friends[0].profile.name, 'Tom 59');
  assert.ok(mira.saves - before >= 1); // nothing is lost when the app closes before
  assert.ok(mira.saves - before <= 2, 'on a busy computer, the pause between two saves may just be over');

  mira.start();
  await mira.online();
  await tom.online();
  // Connections as Tom's device makes them, but more and more of them.
  const [device] = tom.account.private.friends[0].devices;
  const { address } = onionFromSeed(Buffer.from(tom.account.private.seed, 'base64url'));
  const keys = connectionKeys(Buffer.from(device.friendship, 'base64url'), address, device.address);
  const { socks } = tom.tor.where();
  tom.tor.fake.forgetLookups(); // Tom's app may have looked for Mira before she was back
  const wires = [];
  for (let i = 0; i < 10; i++) wires.push(await secure(await socksConnect({ socks, host: device.address, port: 47481, timeout: 20_000 }), keys));
  // Nobody listens on a wire that just waits, so each one asks for its end.
  const answers = await Promise.all(wires.map((wire) => wire.next().then(({ message }) => message.t, (error) => error.code)));
  assert.ok(answers.filter((answer) => answer === 'hello').length <= 4, answers.join());
  for (const wire of wires) wire.close();
});

test('a code works once, not for oneself, and wrong ones are explained', async (t) => {
  const network = createFakeTorNetwork();
  const people = [];
  for (const name of ['Mira', 'Tom', 'Eve']) people.push(await friendly(t, name, { network }));
  const [mira, tom, eve] = people;
  await mira.friends.makeCode();
  const { text, words } = await until(() => { const { code } = mira.friends.snapshot(); return code?.state === 'ready' && code; }, 'the code');
  assert.deepEqual(words, codeWords(parseCode(text)));
  await assert.rejects(mira.friends.useCode(text), /your own code/);
  await assert.rejects(tom.friends.useCode('hello'), { code: 'code' });
  await tom.friends.useCode(words.join(' ')); // as words
  await mira.online();
  await assert.rejects(eve.friends.useCode(text), { code: 'code-unknown' });
  assert.equal(eve.friends.snapshot().channels.length, 0);
  assert.equal(eve.friends.snapshot().joining, null);

  await mira.friends.makeCode();
  await mira.friends.cancelCode();
  assert.equal(mira.friends.snapshot().code, null);
  mira.profile.change({ name: 'Mira' });
  const nameless = await friendly(t, 'x', { network });
  await assert.rejects(nameless.friends.makeCode(), { code: 'name-not-allowed' });
});

test('a code for a request opens only with the right key, on the right server, for the right two', () => {
  const [mine, other, secret] = [newGateKey(), newGateKey(), randomBytes(16)];
  const about = ['server', 3, 5];
  const box = sealCode(secret, mine.publicKey, about);
  assert.match(box, /^[\w-]{86}$/);
  assert.notEqual(box, sealCode(secret, mine.publicKey, about));
  assert.deepEqual(openCode(box, mine, about), secret);
  for (const wrong of [['other', 3, 5], ['server', 5, 3], ['server', 3, 6]]) assert.equal(openCode(box, mine, wrong), null);
  assert.equal(openCode(box, other, about), null);
  for (const at of [0, 31, 32, 47, 48, 63]) {
    const bytes = Buffer.from(box, 'base64url');
    bytes[at] ^= 1;
    assert.equal(openCode(bytes.toString('base64url'), mine, about), null, `byte ${at}`);
  }
  for (const wrong of [null, '', 5, {}, 'A'.repeat(86), box.slice(1), `${box}A`]) assert.equal(openCode(wrong, mine, about), null);
});

test('a code expires', async (t) => {
  const mira = await friendly(t, 'Mira', { times: { code: 50 } });
  await mira.friends.makeCode();
  const { problem } = await until(() => { const { code } = mira.friends.snapshot(); return code?.state === 'failed' && code; }, 'the end');
  assert.match(problem, /expired/);
  await mira.friends.makeCode(); // and a new one can be made
  assert.equal(mira.friends.snapshot().code.state, 'preparing');
});

test('adding someone again keeps the chat, and a removed friend can’t come back in', async (t) => {
  const { network, mira, tom } = await twoFriends(t);
  await say(mira, 'before');
  await until(async () => (await tom.texts()).length === 1, 'the message');
  await mira.friends.setChecked(2, true);
  const words = mira.friends.snapshot().friends[0].words;
  assert.equal(await befriend(tom, mira), 2);
  await tom.online();
  assert.notDeepEqual(mira.friends.snapshot().friends[0].words, words);
  assert.equal(mira.friends.snapshot().friends[0].checked, false); // new keys have to be compared again
  await say(mira, 'after');
  await until(async () => (await tom.texts()).length === 2, 'the second message');
  assert.deepEqual(await mira.texts(), ['before', 'after']);

  await mira.friends.forgetFriend(2);
  assert.deepEqual(mira.friends.snapshot().channels, []);
  assert.deepEqual(mira.account.private.friends, []);
  await tom.online(2, false);
  await until(() => network.onions.size === 0, 'no addresses'); // nobody may come in, so there are none
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(tom.friends.snapshot().members[1].online, false);
  await assert.rejects(mira.friends.open(2), { code: 'channel-unknown' });
  await befriend(mira, tom); // as a new friend, with an empty chat
  assert.equal(mira.friends.snapshot().channels[0].id, 3);
});

test('three friends: everyone only sees their own chat', async (t) => {
  const { network, mira, tom } = await twoFriends(t);
  const eve = await friendly(t, 'Eve', { network });
  assert.equal(await befriend(eve, mira), 3);
  await mira.online(2);
  await say(mira, 'for Tom');
  await say(mira, 'for Eve', {}, 3);
  await until(async () => (await tom.texts()).length + (await eve.texts()).length === 2, 'both messages');
  assert.deepEqual([await tom.texts(), await eve.texts()], [['for Tom'], ['for Eve']]);
  await until(() => [...network.onions.values()].some(({ clientAuth }) => clientAuth.length === 2), 'Mira’s address for two');
});

test('Tor ends and comes back', async (t) => {
  const { mira, tom } = await twoFriends(t);
  await until(() => mira.friends.snapshot().tor.reachable && tom.friends.snapshot().tor.reachable, 'both to be reachable');
  mira.tor.set('failed', 'Tor ended unexpectedly.');
  mira.tor.fake.dropControlConnections();
  for (const { tor } of [mira, tom]) for (const socket of tor.fake.sockets) socket.destroy();
  await mira.online(2, false);
  await mira.until('friends', ({ tor }) => /ended/.test(tor.problem)); // it may be back by now
  await say(mira, 'still there?');
  await mira.online(); // it starts Tor again by itself
  await until(async () => (await tom.texts()).length === 1, 'the message');
});

test('without the key, nobody gets an answer, and Tor starts only when it’s needed', async (t) => {
  const alone = await friendly(t, 'Alone');
  assert.equal(alone.tor.starts, 0);
  assert.equal(alone.account.private, undefined);
  assert.deepEqual(alone.friends.snapshot().channels, []);
  const { network, mira } = await twoFriends(t);
  await until(() => mira.friends.snapshot().tor.reachable, 'Mira to be reachable');
  // Another program on this PC finds the port that Tor forwards to.
  const { localPort } = [...network.onions.values()][0];
  const answer = await new Promise((resolve) => {
    const socket = net.connect(localPort, '127.0.0.1', () => socket.write('GET / HTTP/1.1\r\n\r\n'));
    let got = Buffer.alloc(0);
    socket.on('data', (bytes) => { got = Buffer.concat([got, bytes]); });
    socket.on('error', () => {});
    socket.on('close', () => resolve(got));
  });
  assert.ok(answer.length <= 7); // at most a TLS alert
  assert.equal(mira.friends.snapshot().members[1].online, true);
});

test('when the account file can’t be saved, nobody becomes a friend', async (t) => {
  const network = createFakeTorNetwork();
  const [mira, tom] = [await friendly(t, 'Mira', { network }), await friendly(t, 'Tom', { network })];
  await mira.friends.makeCode();
  const { text } = await until(() => { const { code } = mira.friends.snapshot(); return code?.state === 'ready' && code; }, 'the code');
  mira.cannotSave = true;
  await assert.rejects(tom.friends.useCode(text), { code: 'lost' });
  await until(() => mira.friends.snapshot().code.state === 'failed', 'the failure');
  assert.deepEqual([mira.account.private.friends, tom.account.private.friends], [[], []]);
});
});
