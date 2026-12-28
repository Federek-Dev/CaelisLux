import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { MIGRATIONS, openStore } from '../server/lib/store.mjs';
import { randomBytes, toBase64Url } from '../shared/crypto.mjs';
import { makeInviteLink } from '../shared/link.mjs';
import { APPROVAL, EDITS, RefusedError, SEARCH } from '../shared/protocol.mjs';
import { createFinder, findPlaces, readWords } from '../shared/search.mjs';
import { person, temporaryFolder, testServer } from './helpers/world.mjs';

/** On a server: changing messages, searching, and letting people in one by one. */

const nonce = () => toBase64Url(randomBytes(16));
const refusedWith = (code) => (error) => error instanceof RefusedError && error.code === code;

async function serverWithOwner(t, options) {
  const server = await testServer(t, options);
  const mira = person('Mira');
  const owner = await mira.signIn(t, { link: server.link });
  const invite = async (wish = {}) => {
    const answer = await owner.ask('invite.create', wish);
    return makeInviteLink({ serverId: server.id, addresses: answer.addresses, code: answer.invite.code });
  };
  const general = owner.welcome.channels[0].id;
  const say = async (session, text, more = {}) => (await session.ask('message.send', { channel: general, nonce: nonce(), text, ...more })).message;
  return { server, mira, owner, invite, general, say };
}
async function upload(session, bytes) {
  const { upload: number } = await session.ask('file.begin', { size: bytes.length });
  await session.sendPart(number, bytes);
  return number;
}

test('only the author changes a message, and everyone sees that it was changed', async (t) => {
  const { owner, invite, general, say } = await serverWithOwner(t);
  assert.ok([EDITS, SEARCH, APPROVAL].every((feature) => owner.welcome.can.includes(feature)));
  const tom = await person('Tom').signIn(t, { link: await invite() });
  const first = await say(tom, 'Helo');
  assert.equal(first.edited, undefined);
  const answer = await say(owner, 'Hi!', { reply: first.id });
  await owner.next('message');

  const { message } = await tom.ask('message.edit', { message: first.id, text: '  Hello\r\nyou ' });
  assert.deepEqual([message.id, message.text, message.at, message.from], [first.id, '  Hello\nyou', first.at, first.from]);
  assert.ok(message.edited >= first.at);
  assert.deepEqual(await owner.next('edited'), { t: 'event', kind: 'edited', channel: general, message });
  assert.ok(!tom.events.some(({ kind }) => kind === 'edited')); // the answer was enough

  // The history and quotes have the new text, and the old one is gone.
  const { messages } = await owner.ask('history', { channel: general });
  assert.deepEqual(messages.map(({ id, text, edited, reply }) => [id, text, edited !== undefined, reply?.text]), [[first.id, '  Hello\nyou', true, undefined], [answer.id, 'Hi!', false, 'Hello you']]);

  await assert.rejects(owner.ask('message.edit', { message: first.id, text: 'I said nothing' }), refusedWith('not-yours')); // not even the owner
  await assert.rejects(tom.ask('message.edit', { message: 999, text: 'x' }), refusedWith('message-unknown'));
  for (const text of ['', '   ', 'x'.repeat(4001), 5, null]) await assert.rejects(tom.ask('message.edit', { message: first.id, text }), refusedWith('message-not-allowed'));
  await assert.rejects(tom.ask('message.edit', { message: 'x', text: 'y' }), refusedWith('not-understood'));
  // The same text again changes nothing, and the message isn't new.
  assert.equal((await tom.ask('message.edit', { message: first.id, text: '  Hello\nyou' })).message.edited, message.edited);
  assert.equal((await tom.ask('message.edit', { message: answer.id, text: 'x' }).catch(({ code }) => code)), 'not-yours');
});

test('a message with files keeps them when it changes, and may lose its text', async (t) => {
  const { owner, say } = await serverWithOwner(t);
  const sent = await say(owner, 'My list', { files: [{ upload: await upload(owner, Buffer.from('milk')), name: 'list.txt' }] });
  const { message } = await owner.ask('message.edit', { message: sent.id, text: '' });
  assert.equal(message.text, '');
  assert.deepEqual(message.files, sent.files);
});

test('looking for words: every word counts, capitals and accents don’t', () => {
  const find = (text, words) => createFinder(words)(text);
  assert.ok(find('Der Żółw läuft', 'zolw LAUFT'));
  assert.ok(find('It’s here', "it's"));
  assert.ok(find('Straße', 'STRASSE'));
  assert.ok(!find('one two', 'one three'));
  assert.equal(readWords('   '), null);
  assert.equal(readWords('x'.repeat(101)), null);
  assert.equal(createFinder(5), null);
  const marked = (text, words) => findPlaces(text, words).map(([start, end]) => text.slice(start, end));
  assert.deepEqual(marked('Der Żółw läuft, zolw!', 'zolw'), ['Żółw', 'zolw']);
  assert.deepEqual(marked('e\u0301te\u0301 and été', 'ete'), ['e\u0301te\u0301', 'été']);
  assert.deepEqual(marked('aaa b', 'a aa'), ['aaa']);
  assert.deepEqual(marked('nothing', 'x'), []);
});

test('searching a server: in one channel or in all of them, also file names, the newest first', async (t) => {
  const { owner, invite, general, say } = await serverWithOwner(t);
  const { channel: music } = await owner.ask('channel.create', { name: 'music' });
  const tom = await person('Tom').signIn(t, { link: await invite() });
  const first = await say(tom, 'Pizza tonight?');
  const other = (await owner.ask('message.send', { channel: music, nonce: nonce(), text: 'PIZZA song' })).message;
  const file = await say(owner, '', { files: [{ upload: await upload(owner, Buffer.from('x')), name: 'pizza list.txt' }] });
  await say(owner, 'Something else');

  const all = await tom.ask('search', { words: 'pizza' });
  assert.deepEqual(all.messages.map(({ id, channel }) => [id, channel]), [[file.id, general], [other.id, music], [first.id, general]]);
  assert.equal(all.next, null);
  assert.deepEqual((await tom.ask('search', { words: 'pizza', channel: music })).messages.map(({ id }) => id), [other.id]);
  // Page by page.
  const page = await tom.ask('search', { words: 'pizza', limit: 2 });
  assert.equal(page.messages.length, 2);
  assert.deepEqual((await tom.ask('search', { words: 'pizza', limit: 2, before: page.next })).messages.map(({ id }) => id), [first.id]);
  await tom.ask('me.leave');
  assert.deepEqual((await owner.ask('search', { words: 'tonight' })).former.map(({ name }) => name), ['Tom']);

  for (const wish of [{}, { words: '' }, { words: 'x', channel: 'y' }, { words: 'x', limit: 1000 }, { words: 'x', before: -1 }]) await assert.rejects(owner.ask('search', wish), refusedWith('not-understood'));
  await assert.rejects(owner.ask('search', { words: 'x', channel: 99 }), refusedWith('channel-unknown'));
});

test('the messages around one that is far back, and from there to the newest', async (t) => {
  const { owner, general } = await serverWithOwner(t);
  const store = openStore(':memory:');
  const me = store.join({ account: 'a', device: 'b', name: 'Mira', code: store.createInvite({ role: 'owner' }).code });
  const [{ id: channel }] = store.channels();
  for (let i = 1; i <= 100; i++) store.addMessage(me, channel, `n${i}`, `text ${i}`);
  const ids = ({ messages }) => [messages[0]?.id, messages.at(-1)?.id, messages.length];
  const middle = store.pageFrom(channel, { around: 40 }, 20);
  assert.deepEqual([...ids(middle), middle.more, middle.later], [31, 50, 20, true, true]);
  const next = store.pageFrom(channel, { after: 50 }, 20);
  assert.deepEqual([...ids(next), next.more, next.later], [51, 70, 20, true, true]);
  const end = store.pageFrom(channel, { after: 80 }, 20);
  assert.deepEqual([...ids(end), end.more, end.later], [81, 100, 20, true, false]);
  const start = store.pageFrom(channel, { around: 1 }, 20);
  assert.deepEqual([...ids(start), start.more, start.later], [1, 20, 20, false, true]);
  // One that was deleted meanwhile still leads to its neighbours.
  store.deleteMessage(40);
  assert.ok(store.pageFrom(channel, { around: 40 }, 20).messages.some(({ id }) => id === 41));
  assert.deepEqual(store.pageFrom(channel, { after: 100 }, 20).messages, []);
  // A search takes breaks, and still finds everything in the end.
  const found = [];
  for (let before = null, steps = 0; steps < 200; steps++) {
    const answer = store.search(createFinder('text'), { before, limit: 7 });
    found.push(...answer.messages);
    if (answer.next === null) break;
    before = answer.next;
  }
  assert.equal(found.length, 99);
  store.close();

  await assert.rejects(owner.ask('history', { channel: general, before: 5, around: 3 }), refusedWith('not-understood'));
  assert.deepEqual(await owner.ask('history', { channel: general, around: 1 }).then(({ messages, more, later }) => [messages, more, later]), [[], false, false]);
});

test('with approval, a link is only a request until the owner or an admin says yes', async (t) => {
  const { server, owner, invite } = await serverWithOwner(t);
  assert.equal(owner.welcome.server.approval, false);
  assert.equal(owner.welcome.waiting, 0);
  const early = await person('Early').signIn(t, { link: await invite() });
  await owner.next('member');
  assert.equal(early.welcome.waiting, undefined); // only for those who can answer
  await assert.rejects(early.ask('server.approval', { on: true }), refusedWith('not-allowed'));
  await assert.rejects(early.ask('waiting.list'), refusedWith('not-allowed'));
  await owner.ask('server.approval', { on: true });
  assert.equal((await early.next('server')).approval, true);

  const link = await invite({ uses: 2 });
  const tom = person('Tom', undefined, 'tom');
  const app = { can: [APPROVAL] };
  const waits = async (one, options) => { const error = await one.signIn(t, { ...app, ...options }).then(() => null, (reason) => reason); assert.ok(error, 'nobody may get in'); return [error.code, error.place]; };
  assert.deepEqual(await waits(tom, { link }), ['awaiting-approval', 'Test server']);
  const { count, asked } = await owner.next('waiting');
  assert.deepEqual([count, asked], [1, 'Tom']);
  assert.ok(!early.events.some(({ kind }) => kind === 'waiting'));
  // Asking again changes nothing, with the link or without it, and doesn't use it up.
  assert.equal((await waits(tom, { link }))[0], 'awaiting-approval');
  assert.equal((await waits(tom, { server }))[0], 'awaiting-approval');
  const { waiting } = await owner.ask('waiting.list');
  assert.deepEqual(waiting.map(({ name, username, by, number }) => ({ name, username, by, number })), [{ name: 'Tom', username: 'tom', by: owner.welcome.you, number: null }]);
  assert.equal((await owner.ask('invite.list')).invites.find(({ max }) => max === 2).uses, 1);
  assert.equal(owner.welcome.members.length, 1);

  // An app that doesn't know about this can only be told to update, and nobody waits for it.
  await assert.rejects(person('Old').signIn(t, { link }), refusedWith('app-too-old'));
  assert.equal((await owner.ask('waiting.list')).waiting.length, 1);

  await owner.ask('waiting.admit', { request: waiting[0].id });
  const { member } = await owner.next('member');
  assert.deepEqual([member.name, member.username, member.online], ['Tom', 'tom', false]);
  assert.ok(Number.isInteger(member.number));
  const inside = await tom.signIn(t, { server, ...app });
  assert.equal(inside.welcome.you, member.id);
  assert.deepEqual((await owner.ask('member.past', { member: member.id })).invited.by.id, owner.welcome.you);
  await assert.rejects(owner.ask('waiting.admit', { request: waiting[0].id }), refusedWith('waiting-unknown'));
});

test('a no, a ban, and taking the request back', async (t) => {
  const { server, owner, invite } = await serverWithOwner(t);
  await owner.ask('server.approval', { on: true });
  const link = await invite();
  const app = { can: [APPROVAL] };
  const outcome = (one, options) => one.signIn(t, { ...app, ...options }).then(() => 'in', ({ code }) => code);
  const first = async () => (await owner.ask('waiting.list')).waiting[0]?.id;
  const tom = person('Tom', undefined, 'tom');
  assert.equal(await outcome(tom, { link }), 'awaiting-approval');
  await owner.ask('waiting.decline', { request: await first() });
  assert.equal(await outcome(tom, { server }), 'declined');
  assert.equal(await first(), undefined);
  // With a link, they can ask again, as with friends. Whoever doesn't want that uses the ban.
  assert.equal(await outcome(tom, { link }), 'awaiting-approval');
  await owner.ask('waiting.decline', { request: await first(), ban: true });
  assert.equal(await outcome(tom, { server }), 'banned');
  assert.equal(await outcome(tom, { link }), 'banned');
  const { banned } = await owner.ask('ban.list');
  assert.deepEqual(banned.map(({ name }) => name), ['Tom']);
  await owner.ask('ban.lift', { member: banned[0].id });
  assert.equal(await outcome(tom, { link }), 'awaiting-approval');

  assert.equal(await outcome(tom, { link, join: { withdraw: true } }), 'not-a-member');
  assert.equal(await first(), undefined);
  assert.equal(await outcome(tom, { server }), 'not-a-member');

  // Switched off, a link works at once. Someone who was waiting gets in with one, too.
  const lena = person('Lena');
  assert.equal(await outcome(lena, { link }), 'awaiting-approval');
  await owner.ask('server.approval', { on: false });
  assert.equal(await outcome(lena, { server }), 'awaiting-approval'); // without a link, it still takes a yes
  assert.equal(await outcome(lena, { link }), 'in');
  assert.equal(await first(), undefined);
  // Someone who was here before waits like everyone else, and admins see that they know each other.
  await owner.ask('server.approval', { on: true });
  await owner.ask('member.kick', { member: (await owner.next('member')).member.id });
  assert.equal(await outcome(lena, { server }), 'removed');
  assert.equal(await outcome(lena, { link }), 'awaiting-approval');
  const [again] = (await owner.ask('waiting.list')).waiting;
  assert.ok(Number.isInteger(again.number));
  await owner.ask('waiting.admit', { request: again.id });
  assert.equal(await outcome(lena, { server }), 'in');
});

test('the store: how many can wait, a no that is forgotten, and data from 0.17.0', (t) => {
  let time = 1_000_000;
  const store = openStore(':memory:', { now: () => time, maxMembers: 2 });
  const { code: hosts } = store.createInvite({ role: 'owner', uses: 1 });
  store.join({ account: 'mira', device: 'd', name: 'Mira', code: hosts, approval: true, canWait: false }); // the host's own link needs nobody's yes
  assert.ok(store.hasOwner());
  const { code } = store.createInvite({});
  const ask = (name) => store.join({ account: name, device: `d ${name}`, name, code, approval: true });
  for (let i = 0; i < 100; i++) assert.equal(ask(`Person ${i}`), null);
  assert.throws(() => ask('One more'), refusedWith('waiting-limit'));
  assert.equal(ask('Person 5'), null); // is waiting already
  const [first, second, third] = store.waiting();
  store.decline(first.id);
  assert.equal(ask('One more'), null);
  assert.equal(store.request('Person 0').declined, time);
  time += 31 * 24 * 3600_000;
  store.decline(second.id);
  ask('Another');
  assert.equal(store.request('Person 0'), null);
  assert.ok(store.request('Person 1'));
  store.admit(third.id);
  assert.throws(() => store.admit(store.waiting()[0].id), refusedWith('server-full'));
  assert.equal(store.waiting().length, 99); // the one that didn't fit goes on waiting
  store.close();

  const file = path.join(temporaryFolder(t), 'server.db');
  const old = new DatabaseSync(file);
  old.exec(`${MIGRATIONS.slice(0, 5).join('')} PRAGMA user_version = 5;
    INSERT INTO members (account, name, role, joined_at) VALUES ('mira', 'Mira', 'owner', 1); INSERT INTO channels (name, name_key, created_at) VALUES ('general', 'general', 1);
    INSERT INTO messages (channel_id, member_id, nonce, text, sent_at) VALUES (1, 1, 'n', 'From before', 1);`);
  old.close();
  const updated = openStore(file);
  assert.deepEqual(updated.history(1, null, 10).messages, [{ id: 1, from: 1, at: 1, text: 'From before' }]);
  assert.equal(updated.editMessage(1, 'New').text, 'New');
  updated.close();
});
