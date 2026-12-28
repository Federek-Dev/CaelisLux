import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import { createBlocks, readBlocks } from '../app/lib/blocks.mjs';
import { talkApart } from '../app/lib/friends/chat.mjs';
import { connectionKeys, onionFromSeed } from '../app/lib/friends/keys.mjs';
import { addClientAuth, socksConnect } from '../app/lib/friends/tor.mjs';
import { secure } from '../app/lib/friends/wire.mjs';
import { toBase64Url } from '../shared/crypto.mjs';
import { befriend, createFakeTorNetwork, friendly } from './helpers/friends.mjs';
import { afterwards, until } from './helpers/world.mjs';

const say = (person, text, friend = 2) => person.friends.send(friend, toBase64Url(randomBytes(16)), text);
/** Everyone has a list of blocked people, as in the app. */
const person = async (t, name, options) => {
  const asked = [];
  let blocks = null;
  const one = await friendly(t, name, { ...options, friends: { onAsk: (id) => asked.push(id), blocked: (address) => blocks?.byAddress(address) ?? null } });
  blocks = createBlocks({ account: one.account, save: async () => {} });
  const block = async (id = 2) => blocks.add(one.friends.whoIs(id), () => one.friends.blockFriend(id));
  return Object.assign(one, { asked, blocks, block });
};
const twoFriends = async (t, options = {}) => {
  const network = createFakeTorNetwork();
  const [mira, tom] = [await person(t, 'Mira', { network, ...options }), await person(t, 'Tom', { network, ...options })];
  await befriend(mira, tom);
  await mira.online();
  // Before that, Tor wouldn't find the other one, and then wouldn't look again for a while.
  for (const one of [mira, tom]) await until(() => one.friends.snapshot().tor.reachable, `${one.name}’s address`);
  return { network, mira, tom };
};
const leave = async (one, other) => { await one.stop(); await until(() => other.friends.snapshot().members.every(({ id, online }) => id === 1 || !online), 'the other one to notice'); };
const memberOf = (one, id = 2) => one.friends.snapshot().members.find((member) => member.id === id);
const entryOf = (one, id = 2) => one.account.private.friends.find((entry) => entry.id === id);
const wait = (one, look, what) => until(() => { const member = memberOf(one); return member && look(member) && member; }, `${one.name}: ${what}`);
const hasEnded = (one) => wait(one, ({ ended }) => ended, 'the end');
const knows = (one) => until(() => !entryOf(one).tell, `${one.name}’s news to arrive`);
const friendsAgain = async (...both) => { for (const one of both) await wait(one, ({ ended, online }) => !ended && online, 'being friends again'); };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('after a friendship', { concurrency: 4 }, () => {
test('removing keeps the chat on both sides, and one click asks to be friends again', async (t) => {
  const { mira, tom } = await twoFriends(t);
  const { words } = mira.friends.snapshot().friends[0];
  await mira.friends.setChecked(2, true);
  await say(mira, 'Hi Tom');
  await until(async () => (await tom.texts()).length === 1, 'the message');
  await mira.friends.removeFriend(2);
  await hasEnded(tom);
  await knows(mira);
  assert.deepEqual([memberOf(mira).mine, memberOf(tom).mine, memberOf(mira).again, memberOf(tom).again], [true, false, true, true]);
  for (const one of [mira, tom]) {
    assert.deepEqual([await one.texts(), one.friends.snapshot().friends, one.account.private.parting?.length ?? 0], [['Hi Tom'], [], 0]);
    await assert.rejects(say(one, 'Hello?'), { code: 'ended' });
  }

  // Tom asks, and nothing happens by itself.
  tom.events.length = mira.events.length = 0;
  await tom.friends.askAgain(2);
  await wait(mira, ({ asked }) => asked, 'the request');
  await wait(tom, ({ asking, heard }) => asking && heard, 'that it arrived');
  assert.deepEqual([mira.asked, tom.asked], [[2], []]);
  assert.deepEqual([memberOf(mira).ended > 0, memberOf(mira).online, memberOf(tom).online], [true, false, false]);

  // Mira says yes. It's the old chat with the old words.
  await mira.friends.askAgain(2);
  await friendsAgain(mira, tom);
  const [friend] = mira.friends.snapshot().friends;
  assert.deepEqual([friend.words, friend.checked, Object.keys(entryOf(mira)).filter((name) => ['ended', 'by', 'tell', 'asking', 'asked', 'since'].includes(name))], [words, true, []]);
  for (const one of [mira, tom]) assert.deepEqual(one.all('befriended').map(({ quiet }) => quiet), [true]);
  await say(tom, 'Good to be back');
  await until(async () => (await mira.texts()).join() === 'Hi Tom,Good to be back', 'the new message');
});

test('a request waits until both are there, also through a new start, and so does the answer', async (t) => {
  const { mira, tom } = await twoFriends(t);
  await leave(tom, mira);
  await mira.friends.removeFriend(2);
  await mira.friends.askAgain(2); // before Tom has heard anything
  tom.start();
  await friendsAgain(mira, tom); // for Tom it never ended

  await tom.friends.removeFriend(2);
  await hasEnded(mira);
  await knows(tom);
  await tom.stop();
  await mira.friends.askAgain(2);
  await pause(200);
  assert.deepEqual([memberOf(mira).asking, memberOf(mira).heard], [true, false]);
  await mira.stop();
  mira.start();
  tom.start();
  await wait(tom, ({ asked }) => asked, 'the request');
  await wait(mira, ({ heard }) => heard, 'that it arrived');
  await mira.stop();
  await tom.friends.askAgain(2); // the yes has to wait
  await pause(200);
  assert.ok(memberOf(tom).ended);
  mira.start();
  await friendsAgain(mira, tom);
  assert.equal(tom.asked.length, 1);
});

test('a request also arrives when the first attempt came too early', async (t) => {
  const { mira, tom } = await twoFriends(t);
  await mira.friends.removeFriend(2);
  await hasEnded(tom);
  await knows(mira);
  await mira.stop();
  await tom.friends.askAgain(2);
  await pause(300); // Tom's Tor now remembers for a long time that Mira isn't there
  assert.equal(memberOf(tom).heard, false);
  mira.start();
  await wait(mira, ({ asked }) => asked, 'the request');
  await wait(tom, ({ heard }) => heard, 'that it arrived');
});

test('declining, taking back, and asking too often', async (t) => {
  const { mira, tom } = await twoFriends(t, { times: { notify: 60_000 } });
  await mira.friends.removeFriend(2);
  await hasEnded(tom);
  await knows(mira);
  await tom.friends.askAgain(2);
  await wait(mira, ({ asked }) => asked, 'the request');
  await tom.friends.endAsking(2);
  await wait(mira, ({ asked }) => !asked, 'that it’s taken back');
  await tom.friends.askAgain(2);
  await wait(mira, ({ asked }) => asked, 'the second request');
  assert.deepEqual(mira.asked, [2]); // the second one is quiet
  await mira.friends.endAsking(2);
  await wait(tom, ({ declined, asking }) => declined && !asking, 'the no');
  await knows(mira);
  await tom.friends.askAgain(2); // a no doesn't stop anyone from asking again
  await wait(mira, ({ asked }) => asked, 'the third request');
  assert.deepEqual([memberOf(tom).declined, mira.asked], [false, [2]]);
  await mira.friends.endAsking(2);
  await wait(tom, ({ declined, asking }) => declined && !asking, 'the second no');

  // Whoever said no can still change their mind.
  await mira.friends.askAgain(2);
  await wait(tom, ({ asked }) => asked, 'the request from Mira');
  await tom.friends.askAgain(2);
  await friendsAgain(mira, tom);
});

test('a request that you’ve declined can still arrive after you’ve asked yourself', async (t) => {
  const { mira, tom } = await twoFriends(t, { times: { notify: 60_000 } });
  await mira.friends.removeFriend(2);
  await hasEnded(tom);
  await knows(mira);
  await tom.friends.askAgain(2);
  await wait(mira, ({ asked }) => asked, 'the request');
  await tom.stop();
  // From here on, the test is Tom's app, so it decides what arrives when.
  const [device] = tom.account.private.friends[0].devices;
  const { address } = onionFromSeed(Buffer.from(tom.account.private.seed, 'base64url'));
  const keys = connectionKeys(Buffer.from(device.friendship, 'base64url'), address, device.address);
  await tom.tor.start();
  const { control, readCookie, socks } = await until(() => tom.tor.where(), 'Tor');
  await addClientAuth({ control, readCookie, address: device.address, privateKey: Buffer.from(device.gate, 'base64url') });
  const connect = async () => {
    tom.tor.fake.forgetLookups();
    const wire = await secure(await socksConnect({ socks, host: device.address, port: 47481, timeout: 3000 }), keys);
    afterwards(t, () => wire.close());
    wire.send({ t: 'hello', protocol: [1, 1], app: '0.0.0', side: address < device.address ? 'first' : 'second', status: 'online', can: ['end', 'again'] });
    const hear = async (what) => { for (;;) { const { message } = await wire.next({ timeoutMs: 5000 }); if (message.t === what) return; } };
    await hear('hello');
    return { say: (t, more) => wire.send({ t, ...more }), hear };
  };
  const isAsking = ({ ended, asking }) => ended && asking;

  await mira.friends.endAsking(2);
  const first = await connect();
  await first.hear('no');
  await mira.friends.askAgain(2);
  first.say('ask'); // Tom's, from before the no
  await pause(100);
  assert.ok(isAsking(memberOf(mira)));
  first.say('ended', { again: true });

  // The same on a second connection, which began after that. Mira's app can't tell this one from a new request.
  const second = await connect();
  await second.hear('ask');
  second.say('ask');
  await wait(mira, ({ ended }) => !ended, 'taking Tom for a friend');
  const third = await connect();
  third.say('end', { again: true });
  await third.hear('ended');
  await wait(mira, isAsking, 'the request to go out once more');

  // But nobody can lead Mira's app round in circles with it.
  const fourth = await connect();
  await fourth.hear('ask');
  fourth.say('ask');
  await wait(mira, ({ ended }) => !ended, 'being friends again');
  const fifth = await connect();
  fifth.say('end', { again: true });
  await fifth.hear('ended');
  await wait(mira, ({ ended, asking }) => ended && !asking, 'the end');
});

test('an open request that has arrived is looked after now and then, also after a new start', async (t) => {
  const { mira, tom } = await twoFriends(t, { times: { poll: [300, 600, 1200] } });
  await mira.friends.removeFriend(2);
  await hasEnded(tom);
  await tom.friends.askAgain(2);
  await wait(tom, ({ heard }) => heard, 'that it arrived');
  await tom.stop();
  tom.start();
  await wait(tom, ({ heard }) => heard, 'that it’s still there');
  tom.events.length = 0;
  await pause(900); // every look is one piece of news here
  assert.ok(tom.all('friends').length < 8, `${tom.all('friends').length} times`);
  assert.equal(memberOf(tom).asking, true);
});

test('while you look offline, what has to do with the friendship waits', async (t) => {
  const { mira, tom } = await twoFriends(t);
  const show = (status) => { mira.account.status = status; mira.friends.spreadStatus(); };
  show('hidden');
  await until(() => !memberOf(tom).online, 'Mira to be gone');
  await mira.friends.removeFriend(2);
  await pause(500);
  assert.deepEqual([memberOf(tom).ended, memberOf(mira).status], [undefined, null]);
  show('online');
  await hasEnded(tom);
  await knows(mira);

  show('hidden');
  await tom.friends.askAgain(2);
  await pause(500);
  assert.deepEqual([memberOf(mira).asked, memberOf(tom).heard], [false, false]);
  await mira.friends.askAgain(2);
  await pause(300);
  assert.equal(memberOf(tom).asked, false);
  show('online');
  await friendsAgain(mira, tom);
});

test('both ask at the same moment', async (t) => {
  const { mira, tom } = await twoFriends(t);
  await mira.friends.removeFriend(2);
  await hasEnded(tom);
  await knows(mira);
  await Promise.all([mira.friends.askAgain(2), tom.friends.askAgain(2)]);
  await friendsAgain(mira, tom);
  await pause(300);
  await friendsAgain(mira, tom);
  assert.deepEqual([mira.friends.snapshot().friends.length, tom.friends.snapshot().friends.length], [1, 1]);
});

test('without the chat, the keys are gone too, and it takes a new code', async (t) => {
  const { network, mira, tom } = await twoFriends(t);
  await say(mira, 'Hi');
  await until(async () => (await tom.texts()).length === 1, 'the message');
  await mira.friends.removeFriend(2);
  await hasEnded(tom);
  await knows(mira);
  await tom.friends.askAgain(2);
  await wait(mira, ({ asked }) => asked, 'the request');
  await mira.friends.forgetFriend(2);
  assert.deepEqual([mira.friends.snapshot().channels, mira.account.private.friends], [[], []]);
  await wait(tom, ({ again, lost }) => !again && lost, 'that the keys are gone');
  await assert.rejects(tom.friends.askAgain(2), { code: 'code-needed' });
  await until(() => network.onions.size === 0, 'no addresses');
  assert.equal(await befriend(mira, tom), 2);
  await wait(tom, ({ ended, online }) => !ended && online, 'being friends again');
  assert.deepEqual(await tom.texts(), ['Hi']);
});

test('blocking: the keys go, they only hear that it’s over, and a new code doesn’t help', async (t) => {
  const { network, mira, tom } = await twoFriends(t);
  await say(mira, 'Hi');
  await until(async () => (await tom.texts()).length === 1, 'the message');
  tom.events.length = 0;
  await mira.block();
  await wait(tom, ({ ended, again, mine }) => ended && !again && !mine, 'the end');
  assert.equal(JSON.stringify(tom.events).replaceAll('"blocked":null', '').includes('block'), false);
  assert.deepEqual([Object.keys(entryOf(mira).devices[0]), await mira.texts()], [['address'], ['Hi']]);
  await until(() => network.onions.size === 0, 'no addresses');
  await assert.rejects(tom.friends.askAgain(2), { code: 'code-needed' });
  assert.deepEqual(mira.blocks.list().map(({ name, places }) => [name, places]), [['Tom', []]]);

  await mira.friends.makeCode();
  const { text } = await until(() => { const { code } = mira.friends.snapshot(); return code?.state === 'ready' && code; }, 'the code');
  await assert.rejects(tom.friends.useCode(text), ({ message }) => !/block/i.test(message));
  assert.match((await until(() => { const { code } = mira.friends.snapshot(); return code?.state === 'failed' && code; }, 'the reason')).problem, /You’ve blocked Tom/);
  assert.deepEqual([mira.friends.snapshot().friends, tom.friends.snapshot().friends], [[], []]);

  await mira.blocks.remove(mira.blocks.list()[0].id);
  await mira.friends.cancelCode();
  assert.equal(await befriend(mira, tom), 2);
  await friendsAgain(mira, tom);
  assert.deepEqual(await mira.texts(), ['Hi']);
});

test('blocking someone who was a friend, or who is offline', async (t) => {
  const { mira, tom } = await twoFriends(t);
  await mira.friends.removeFriend(2);
  await hasEnded(tom);
  await knows(mira);
  await tom.friends.askAgain(2);
  await wait(mira, ({ asked }) => asked, 'the request');
  await leave(tom, mira);
  await mira.block();
  assert.deepEqual([memberOf(mira).asked, memberOf(mira).again, mira.account.private.parting.length], [false, false, 1]);
  tom.start();
  await wait(tom, ({ again, declined }) => !again && !declined, 'that the keys are gone'); // no answer, and no no
  await until(() => !mira.account.private.parting.length, 'Mira to forget the keys');
});

test('the page can ask for news at any time, also while the end of a friendship is being saved', async (t) => {
  for (const end of ['removeFriend', 'block', 'forgetFriend']) {
    const { mira } = await twoFriends(t);
    let looks = 0;
    mira.whileSaving = () => { looks++; mira.friends.snapshot(); }; // block() took the keys before that, and the look failed
    await (end === 'block' ? mira.block() : mira.friends[end](2));
    assert.ok(looks > 0, end);
    assert.equal(mira.friends.snapshot().friends.length, 0);
  }
});

test('nothing changes when it can’t be saved', async (t) => {
  const { mira, tom } = await twoFriends(t);
  mira.cannotSave = true;
  await assert.rejects(mira.friends.removeFriend(2), /full/);
  await assert.rejects(mira.block(), /full/);
  await assert.rejects(mira.friends.forgetFriend(2), /full/);
  mira.cannotSave = false;
  assert.deepEqual([mira.blocks.list(), memberOf(mira).ended, Boolean(entryOf(mira).by), mira.account.private.parting?.length ?? 0], [[], undefined, false, 0]);
  await say(mira, 'Still here');
  await until(async () => (await tom.texts()).length === 1, 'the message');
});

test('the keys go when a request can’t be told for a long time', async (t) => {
  const { mira, tom } = await twoFriends(t, { times: { parting: 900, drive: 50 } });
  await mira.friends.removeFriend(2);
  await hasEnded(tom);
  await knows(mira);
  await tom.stop();
  await pause(1000);
  assert.equal(memberOf(mira).again, true); // with nothing to tell, they stay as long as the chat
  await mira.friends.askAgain(2);
  await wait(mira, ({ again, lost, asking }) => !again && lost && !asking, 'the end of trying');
});

test('what an app of someone who was a friend says is checked', async () => {
  const hear = async (said, ...messages) => {
    const sent = [];
    const wire = { send: ({ t }) => sent.push(t), close() {}, next: async () => { if (!messages.length) throw new Error('closed'); return { message: messages.shift() }; } };
    let heard = 0;
    const outcome = await talkApart(wire, { app: '0.0.0', side: 'first', graceMs: 0, news: () => said, hear: async ({ t }) => { heard++; return t === 'ask' ? { reply: { t: 'asked' } } : { done: true }; } });
    return [outcome, sent.join(), heard];
  };
  const hello = (can) => ({ t: 'hello', protocol: [1, 1], side: 'second', can });
  const error = console.error;
  console.error = () => {}; // a connection that ends like this isn't one of the known ways
  try {
    assert.deepEqual(await hear('end', hello(['end', 'again']), { t: 'ended', again: true }), ['done', 'hello,end', 1]);
    assert.deepEqual(await hear('ask', hello(['end'])), ['friends', 'hello', 0]); // 0.15.0 only has the keys while it's a friend
    assert.deepEqual(await hear('end', hello()), ['old', 'hello', 0]);
    assert.deepEqual(await hear(null, hello(['end', 'again']), { t: 'message', text: 'Hi' }, { t: 'profile' }, { t: 'ended' }), ['done', 'hello,none,end', 1]);
    assert.deepEqual(await hear(null, hello(['end', 'again']), { t: 'none' }), ['done', 'hello,none', 0]);
    assert.deepEqual(await hear('ask', hello(['end', 'again']), { t: 'none' }, { t: 'asked' }), ['done', 'hello,ask', 1]);
    const [outcome, , heard] = await hear(null, hello(['end', 'again']), ...Array(100).fill({ t: 'ask' }));
    assert.deepEqual([outcome, heard], ['lost', 20]);
  } finally { console.error = error; }
});

test('the list of blocked people: merged, checked, and unchanged when saving fails', async () => {
  const account = { blocked: [null, { id: 1 }, { id: 2, name: 'Old', address: 'x', places: [{ server: 'no', member: 1 }] }] };
  let full = false;
  const news = [];
  const blocks = createBlocks({ account, save: async () => { if (full) throw new Error('full'); }, onChange: (list) => news.push(list.length) });
  assert.deepEqual(blocks.list(), []);
  const [one, two] = [toBase64Url(Buffer.alloc(32, 1)), toBase64Url(Buffer.alloc(32, 2))];
  await blocks.add({ name: 'Leo', places: [{ server: one, member: 4 }] });
  await blocks.add({ name: 'Leo', places: [{ server: two, member: 9 }] });
  assert.deepEqual([blocks.has(one, 4), blocks.has(one, 5), blocks.any(two), blocks.list().length], [true, false, true, 2]);
  await blocks.add({ name: 'Leo K.', places: [{ server: one, member: 4 }, { server: two, member: 9 }] }); // it turns out to be one person
  assert.deepEqual(blocks.list().map(({ name, places }) => [name, places.length]), [['Leo K.', 2]]);
  full = true;
  await assert.rejects(blocks.remove(blocks.list()[0].id), /full/);
  await assert.rejects(blocks.add({ name: 'Ina', places: [{ server: one, member: 5 }] }), /full/);
  assert.deepEqual([blocks.list().length, news.length], [1, 3]);
  full = false;
  await blocks.remove(blocks.list()[0].id);
  assert.deepEqual([blocks.list(), readBlocks('x')], [[], []]);
});
});
