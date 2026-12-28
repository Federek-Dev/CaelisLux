import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import { sayEnd } from '../app/lib/friends/chat.mjs';
import { toBase64Url } from '../shared/crypto.mjs';
import { befriend, createFakeTorNetwork, friendly } from './helpers/friends.mjs';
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
/** Someone closes the app, and the other one has noticed. */
const leave = async (person, other) => { await person.stop(); await other.online(2, false); };
const memberOf = (person, id = 2) => person.friends.snapshot().members.find((member) => member.id === id);
const hasEnded = (person) => until(() => memberOf(person)?.ended, `${person.name} to hear about the end`);
const settled = (person) => until(() => person.account.private.parting?.length === 0, `${person.name} to forget the keys`);
const states = async (person) => (await person.friends.open(2)).messages.map(({ state }) => state);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// They mostly wait for each other, so several can run at the same time.
describe('the end of a friendship', { concurrency: 4 }, () => {
test('the friend’s app hears of it at once, keeps the chat to read, and forgets the keys', async (t) => {
  const { network, mira, tom } = await twoFriends(t);
  tom.profile.change({ bio: 'I like tea' });
  tom.friends.spreadProfile();
  await say(mira, 'Hi Tom');
  await until(async () => (await tom.texts()).length === 1, 'the first message');
  await say(tom, 'Hi Mira');
  await until(async () => (await states(tom)).join() === 'done,done', 'the second message');
  tom.events.length = 0;
  await mira.friends.forgetFriend(2);
  assert.deepEqual([mira.friends.snapshot().members.length, mira.friends.snapshot().channels, mira.account.private.friends], [1, [], []]);
  await assert.rejects(mira.friends.open(2), { code: 'channel-unknown' });

  await tom.until('friends', ({ members }) => members[1].ended);
  const now = tom.friends.snapshot();
  assert.deepEqual([now.friends, now.channels.map(({ id, name }) => [id, name])], [[], [[2, 'Mira']]]);
  assert.deepEqual([memberOf(tom).online, memberOf(tom).status], [false, null]);
  assert.deepEqual(await tom.texts(), ['Hi Tom', 'Hi Mira']);
  assert.deepEqual([...new Set(tom.events.map(([kind]) => kind))], ['friends']); // nothing that makes a sound
  for (const attempt of [() => say(tom, 'Why?'), () => tom.friends.upload(Buffer.from('x'), { channel: 2 }), () => tom.friends.ask('typing', { channel: 2 }), () => tom.friends.setChecked(2, true)]) await assert.rejects(attempt, { code: 'ended' });

  // Neither of them has the keys any more, and nobody can come in.
  await settled(mira);
  const [entry] = tom.account.private.friends;
  assert.deepEqual([Object.keys(entry.devices[0]), entry.mailbox], [['address'], undefined]);
  await until(() => network.onions.size === 0, 'no addresses');

  // It's the same after a new start.
  await tom.stop();
  tom.start();
  assert.ok(memberOf(tom).ended);
  assert.deepEqual(await tom.texts(), ['Hi Tom', 'Hi Mira']);
  const [first] = (await tom.friends.open(2)).messages;
  await tom.friends.remove(2, first.id);
  assert.deepEqual(await tom.texts(), ['Hi Mira']);
  await tom.friends.clearChat(2);
  assert.deepEqual(await tom.texts(), []);
  await tom.friends.forgetFriend(2); // only the chat, and nobody has to be told
  assert.deepEqual([tom.friends.snapshot().channels, tom.account.private.friends, tom.account.private.parting], [[], [], []]);
});

test('someone who is offline hears of it later, also after a new start, and nothing else', async (t) => {
  const { mira, tom } = await twoFriends(t);
  await say(mira, 'Secret plan');
  await until(async () => (await tom.texts()).length === 1, 'the message');
  await leave(tom, mira);
  await mira.friends.forgetFriend(2);
  const [entry, ...more] = mira.account.private.parting;
  assert.deepEqual([Object.keys(entry), Object.keys(entry.devices[0]).sort(), more], [['at', 'devices'], ['address', 'friendship', 'gate', 'theirGate'], []]); // no name, no profile
  await mira.stop();
  mira.start();
  assert.deepEqual([mira.friends.snapshot().friends, mira.friends.snapshot().channels], [[], []]);
  mira.profile.change({ name: 'Mira without Tom' });
  mira.events.length = tom.events.length = 0;

  tom.start();
  await say(tom, 'Are you there?');
  await hasEnded(tom);
  await settled(mira);
  assert.deepEqual(await states(tom), ['done', 'unsent']);
  assert.equal(memberOf(tom).name, 'Mira');
  assert.deepEqual([...new Set(mira.events.map(([kind]) => kind))], ['friends']);
  assert.ok(mira.all('friends').every(({ members, channels }) => members.length === 1 && !channels.length));
  assert.ok(tom.all('friends').every(({ members }) => !members[1].online)); // she doesn't appear for a moment either
});

test('both remove each other while they can’t reach each other', async (t) => {
  const { network, mira, tom } = await twoFriends(t);
  await leave(tom, mira);
  await mira.friends.forgetFriend(2);
  await mira.stop();
  tom.start();
  await tom.friends.forgetFriend(2);
  mira.start();
  await settled(mira);
  await settled(tom);
  for (const person of [mira, tom]) assert.deepEqual([person.friends.snapshot().members.length, person.account.private.friends], [1, []]);
  await until(() => network.onions.size === 0, 'no addresses');
});

test('it’s told again when the other app couldn’t save it', async (t) => {
  const { mira, tom } = await twoFriends(t);
  tom.cannotSave = true;
  await mira.friends.forgetFriend(2);
  await tom.online(2, false);
  await pause(200);
  assert.equal(memberOf(tom).ended, undefined);
  assert.equal(mira.account.private.parting.length, 1);
  tom.cannotSave = false;
  await hasEnded(tom);
  await settled(mira);
});

test('a friend who can’t be removed because nothing can be saved stays', async (t) => {
  const { mira, tom } = await twoFriends(t);
  mira.cannotSave = true;
  await assert.rejects(mira.friends.forgetFriend(2), /full/);
  mira.cannotSave = false;
  assert.deepEqual([mira.account.private.friends.length, mira.account.private.parting.length], [1, 0]);
  await say(mira, 'Still here');
  await until(async () => (await tom.texts()).length === 1, 'the message');
});

test('files on their way stop on both sides', async (t) => {
  const { mira, tom } = await twoFriends(t);
  const send = async (person) => say(person, '', { files: [{ upload: await person.friends.upload(randomBytes(12 * 1024 ** 2), { channel: 2 }), name: 'film.bin' }] });
  await Promise.all([send(tom), send(mira)]);
  await tom.until('transfer');
  await mira.friends.forgetFriend(2);
  await hasEnded(tom);
  const { messages } = await tom.friends.open(2);
  assert.deepEqual(messages.filter(({ from }) => from === 1).map(({ state }) => state), ['cut']);
  assert.deepEqual(messages.filter(({ from }) => from === 2).map(({ files }) => files[0].missing), ['gone']);
  await settled(mira);
});

test('who becomes a friend again gets the old chat back, and doesn’t hear about the old end', async (t) => {
  const { mira, tom } = await twoFriends(t);
  await say(mira, 'before');
  await until(async () => (await tom.texts()).length === 1, 'the message');
  await mira.friends.forgetFriend(2);
  await hasEnded(tom);
  assert.equal(await befriend(mira, tom), 2);
  await mira.online(3);
  assert.equal(memberOf(tom).ended, undefined);
  await say(tom, 'after');
  await until(async () => (await mira.texts(3)).join() === 'after', 'the new message');
  assert.deepEqual(await tom.texts(), ['before', 'after']);

  // This time Tom isn't told before they add each other again.
  tom.cannotSave = true;
  await mira.friends.forgetFriend(3);
  await until(() => mira.account.private.parting.length === 1, 'the goodbye');
  await tom.online(2, false);
  await mira.friends.makeCode();
  const { text } = await until(() => { const { code } = mira.friends.snapshot(); return code?.state === 'ready' && code; }, 'the code');
  tom.cannotSave = false;
  // Either he hears of the end first, or the new friendship wins. Afterwards they are friends.
  assert.equal(await tom.friends.useCode(text).then(({ friend }) => friend), 2);
  await tom.online();
  await mira.online(4);
  await settled(mira);
  await pause(300);
  assert.deepEqual([memberOf(tom).online, memberOf(tom).ended], [true, undefined]);
  await say(tom, 'and again');
  await until(async () => (await mira.texts(4)).join() === 'and again', 'the newest message');
});

test('the keys go after a while, and when the friend doesn’t have them any more', async (t) => {
  const { network, mira, tom } = await twoFriends(t, { times: { parting: 5000, drive: 50 } });
  const eve = await friendly(t, 'Eve', { network });
  await befriend(eve, mira);
  await leave(tom, mira);
  await mira.friends.forgetFriend(2);
  await pause(200);
  assert.equal(mira.account.private.parting.length, 1);
  await settled(mira);
  assert.equal(mira.friends.snapshot().friends.length, 1);

  // Eve has removed Mira without telling, as older versions do, but her device is there for Leo.
  const leo = await friendly(t, 'Leo', { network, times: { parting: 60_000 } });
  await befriend(leo, eve);
  await leave(eve, mira).catch(() => {}); // Mira knows her as number 3
  await mira.online(3, false);
  eve.account.private.friends = eve.account.private.friends.filter(({ profile }) => profile.name !== 'Mira');
  eve.start();
  await eve.online(3);
  const at = Date.now();
  mira.tor.fake.forgetLookups();
  await mira.friends.forgetFriend(3);
  await settled(mira);
  assert.ok(Date.now() - at < 4800, 'before the time is up');
});

test('only a real answer counts, whatever the other app says', async () => {
  const hear = async (...messages) => {
    const sent = [];
    const wire = { send: ({ t }) => sent.push(t), close() {}, next: async () => { if (!messages.length) throw new Error('closed'); return messages.shift(); } };
    return [await sayEnd(wire, { app: '0.0.0', side: 'first', graceMs: 0 }), sent.join()];
  };
  const hello = (more = {}) => ({ message: { t: 'hello', protocol: [1, 1], side: 'second', ...more } });
  assert.deepEqual(await hear(hello()), ['old', 'hello']);
  assert.deepEqual(await hear(hello({ can: 'end' })), ['old', 'hello']);
  assert.deepEqual(await hear(hello({ can: ['end'] })), ['lost', 'hello,end']);
  assert.deepEqual(await hear(hello({ can: ['something', 'end'] }), { message: { t: 'message', text: 'No!' } }, { piece: Buffer.alloc(3), number: 1 }, { message: { t: 'ended' } }), ['told', 'hello,end']);
  assert.deepEqual(await hear({ message: { t: 'message' } }), ['lost', 'hello']);
});
});
