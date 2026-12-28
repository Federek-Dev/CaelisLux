import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { toBase64Url } from '../shared/crypto.mjs';
import { makeInviteLink } from '../shared/link.mjs';
import { SessionError } from '../shared/session.mjs';
import { dial as dialServer } from '../app/lib/dial.mjs';
import { befriend, createFakeTorNetwork, friendly, mailboxServer } from './helpers/friends.mjs';
import { onionFromSeed } from '../app/lib/friends/keys.mjs';
import { until } from './helpers/world.mjs';

const nonce = () => toBase64Url(randomBytes(16));
const say = (person, text, more = {}, friend = 2) => person.friends.send(friend, nonce(), text, more);
const attach = async (person, bytes, name, friend = 2) => ({ upload: await person.friends.upload(bytes, { channel: friend }), name });
const messages = async (person, friend = 2) => (await person.friends.open(friend)).messages;
const states = async (person) => (await messages(person)).filter(({ from }) => from === 1).map(({ state }) => state);
const reach = (person, wanted, what = wanted) => until(async () => (await states(person)).join() === wanted, `${person.name}’s messages to be “${what}”`);
const mailboxOf = (person, friend = 2) => person.friends.snapshot().friends.find(({ id }) => id === friend)?.mailbox;

/** Two friends. Those in `boxes` have a mailbox that the other one knows. */
async function twoFriends(t, { boxes = ['tom'], ...options } = {}) {
  const network = createFakeTorNetwork();
  const server = await mailboxServer(t);
  const [mira, tom] = [await friendly(t, 'Mira', { network, places: server.places, ...options }), await friendly(t, 'Tom', { network, places: server.places, ...options })];
  await befriend(mira, tom);
  await mira.online();
  const all = { mira, tom };
  for (const name of boxes) {
    await all[name].friends.chooseMailbox({ server: server.id });
    await until(() => mailboxOf(all[name === 'tom' ? 'mira' : 'tom']), `the news about ${name}’s mailbox`);
  }
  return { network, server, mira, tom };
}
/** Someone closes the app, and the other one has noticed. */
const leave = async (person, other) => { await person.stop(); await other.online(2, false); };
const items = (server) => { const db = new DatabaseSync(path.join(server.folder, 'mailboxes.db')); try { return db.prepare('SELECT * FROM items ORDER BY number').all(); } finally { db.close(); } };

/** Waits until this many things are in the mailboxes. The server has to be off for a look, so the pauses get longer: a slow computer needs time to go on. */
const holds = (server, count, pause = 400) => until(async () => {
  await server.stop();
  const there = items(server).length;
  await server.restart();
  return there === count || new Promise((resolve) => setTimeout(resolve, pause *= 1.5, false));
}, `${count} things in the mailbox`);

describe('messages for friends who are offline', { concurrency: 4 }, () => {
test('what is written while a friend is away waits in their mailbox, and arrives without you', async (t) => {
  const { server, mira, tom } = await twoFriends(t);
  assert.deepEqual(tom.friends.snapshot().mailbox, { server: server.id, name: 'Test server', state: 'ready', problem: null, trouble: null });
  assert.equal(mira.friends.snapshot().mailbox, null);
  await leave(tom, mira);
  const file = randomBytes(200_000);
  await say(mira, 'While you were away');
  await say(mira, 'and a file', { files: [await attach(mira, file, 'plan.pdf')] });
  await reach(mira, 'held,held');
  assert.equal(mira.friends.snapshot().friends[0].waiting, 2); // still not confirmed

  // The host sees sizes and numbers, and nothing else.
  await mira.stop();
  await server.stop();
  const there = items(server);
  assert.equal(there.filter(({ part }) => part).length, 4);
  assert.ok([1, 2].includes(there.filter(({ part }) => !part).length)); // both messages can be in one letter
  const drive = Buffer.concat(readdirSync(server.folder).filter((name) => /\.db/.test(name)).map((name) => readFileSync(path.join(server.folder, name))));
  for (const secret of ['While you', 'plan.pdf', file.subarray(1000, 1032), createHash('sha256').update(file).digest('hex'), mira.account.private.mailbox?.secret ?? 'mira.onion', tom.account.private.mailbox.secret]) assert.equal(drive.includes(secret), false);

  await server.restart();
  tom.start(); // Mira isn't there
  const arrived = await tom.until('message', ({ message }) => message.text === 'and a file');
  await until(async () => (await messages(tom)).every(({ files = [] }) => files.every(({ missing }) => !missing)), 'the file');
  assert.deepEqual(await tom.texts(), ['While you were away', 'and a file']);
  assert.deepEqual(await tom.friends.download(arrived.message.files[0].id), file);
  assert.equal(tom.friends.snapshot().members[1].online, false);
  await holds(server, 0);
  mira.start();
  await mira.online();
  await reach(mira, 'done,done');
  assert.deepEqual(await tom.texts(), ['While you were away', 'and a file']); // each one once
});

test('two friends who are never online together can still talk', async (t) => {
  const { mira, tom } = await twoFriends(t, { boxes: ['mira', 'tom'] });
  await leave(tom, mira);
  const { message: first } = await say(mira, 'Question?');
  await reach(mira, 'held');
  await mira.stop();
  for (let round = 1; round <= 3; round++) {
    tom.start();
    const asked = (await tom.until('message', ({ message }) => message.text.startsWith(round === 1 ? 'Question?' : `Mira ${round - 1}`))).message;
    await say(tom, `Tom ${round}`, { reply: asked.id });
    await until(async () => (await states(tom)).at(-1) === 'held', 'Tom’s answer to be left');
    await until(async () => tom.friends.snapshot().friends[0].waiting === 1, 'the earlier ones to be confirmed');
    await tom.stop();
    mira.start();
    const answered = (await mira.until('message', ({ message }) => message.text === `Tom ${round}`)).message;
    assert.equal(answered.reply.from, 1);
    await until(async () => (await states(mira)).every((state) => state === 'done'), 'the confirmation by letter');
    if (round === 1) assert.equal(answered.reply.id, first.id);
    await say(mira, `Mira ${round}`);
    await until(async () => (await states(mira)).at(-1) === 'held', 'Mira’s message to be left');
    await mira.stop();
  }
});

test('deleting: something that waits goes, and something that arrived goes with a letter', async (t) => {
  const { server, mira, tom } = await twoFriends(t, { boxes: ['mira', 'tom'] });
  await leave(tom, mira);
  const { message: mistake } = await say(mira, 'A mistake', { files: [await attach(mira, randomBytes(100_000), 'wrong.bin')] });
  const { message: later } = await say(mira, 'Deleted later');
  await reach(mira, 'held,held');
  await mira.friends.remove(2, mistake.id);
  await until(() => mira.friends.snapshot().friends[0].waiting === 1);
  await holds(server, 1); // the mistake is gone from there too, before Tom looks
  tom.start();
  await tom.online();
  await until(async () => (await tom.texts()).join() === 'Deleted later', 'only one message');
  assert.equal(tom.all('message').some(({ message }) => message.text === 'A mistake'), false);
  await reach(mira, 'done');
  await holds(server, 0); // while Tom is still here. If he left earlier, he would empty it the next time
  await leave(tom, mira);
  await mira.friends.remove(2, later.id);
  await holds(server, 1);
  await mira.stop();
  tom.start();
  await until(async () => (await messages(tom)).length === 0, 'the message to go');
});

test('changing: what waits in the mailbox and what arrived gets its new text by letter', async (t) => {
  const { server, mira, tom } = await twoFriends(t, { boxes: ['mira', 'tom'] });
  const { message: old } = await say(mira, 'Arived');
  await reach(mira, 'done');
  await leave(tom, mira);
  const { message: held } = await say(mira, 'Waitng');
  await reach(mira, 'done,held');
  await mira.friends.edit(2, old.id, 'Arrived');
  await mira.friends.edit(2, held.id, 'Waiting');
  await until(async () => (await messages(mira)).every(({ change }) => change === 'held'), 'both changes to be in the mailbox');
  await mira.stop();
  tom.start();
  await until(async () => (await tom.texts()).join() === 'Arrived,Waiting', 'the new texts');
  assert.ok((await messages(tom)).every(({ edited }) => edited > 0));
  await holds(server, 1); // only the confirmation for Mira, everything else was picked up
  await tom.stop();
  mira.start();
  await until(async () => (await messages(mira)).every(({ change, state }) => !change && state === 'done'), 'the confirmation');
});

test('deleting something from a letter leaves everything else in it again', async (t) => {
  const { server, mira, tom } = await twoFriends(t, { boxes: ['mira', 'tom'], times: { leave: 600 } }); // so that it's one letter
  const { message: old } = await say(mira, 'Arived');
  const { message: gone } = await say(mira, 'Unwanted');
  await reach(mira, 'done,done');
  await leave(tom, mira);
  const { message: mistake } = await say(mira, 'A mistake');
  await say(mira, 'Stays');
  await mira.friends.edit(2, old.id, 'Arrived');
  await mira.friends.remove(2, gone.id);
  const change = async () => (await messages(mira))[0].change;
  await until(async () => await change() === 'held', 'the letter');
  await mira.friends.remove(2, mistake.id);
  assert.equal(await change(), 'waiting');
  await until(async () => await change() === 'held', 'the new letter');
  await holds(server, 1);
  await mira.stop();
  tom.start();
  await until(async () => (await tom.texts()).join() === 'Arrived,Stays', 'everything but the mistake');
  assert.equal(tom.all('message').some(({ message }) => message.text === 'A mistake'), false);
});

test('without a mailbox any more, everything waits here again; another one takes its place', async (t) => {
  const { server, mira, tom } = await twoFriends(t);
  const other = await mailboxServer(t);
  const firstKey = mira.account.private.friends[0].mailbox.key;
  const { invite } = await other.host.ask('invite.create', {});
  await tom.friends.chooseMailbox({ link: makeInviteLink({ serverId: other.id, addresses: [`127.0.0.1:${other.port}`], code: invite.code }) });
  assert.equal(tom.friends.snapshot().mailbox.server, other.id);
  await until(() => mira.account.private.friends[0].mailbox?.server === other.id, 'the new mailbox');
  assert.notEqual(mira.account.private.friends[0].mailbox.key, firstKey);
  await until(() => tom.account.private.leaving.length === 0, 'the old one to be given up');
  await leave(tom, mira);
  await say(mira, 'Into the second one');
  await reach(mira, 'held');
  tom.start();
  await tom.online();
  await reach(mira, 'done');
  await tom.friends.chooseMailbox(null);
  await until(() => !mailboxOf(mira), 'the news');
  assert.equal(tom.friends.snapshot().mailbox, null);
  await until(() => tom.account.private.leaving.length === 0, 'the second one to be given up'); // or his app does it at the next start
  await leave(tom, mira);
  await say(mira, 'For later');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(await states(mira), ['done', 'waiting']);
  await server.stop();
  await other.stop();
  assert.equal(items(server).length + items(other).length, 0);
  const db = new DatabaseSync(path.join(server.folder, 'mailboxes.db'));
  assert.equal(db.prepare('SELECT count(*) AS count FROM mailboxes').get().count, 0);
  db.close();
});

test('the server is away for a while, or loses the mailboxes: nothing is lost', async (t) => {
  const { server, mira, tom } = await twoFriends(t);
  await leave(tom, mira);
  await say(mira, 'One');
  await reach(mira, 'held');
  await server.stop();
  await say(mira, 'Two');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(await states(mira), ['held', 'waiting']);
  await server.restart((folder) => { for (const name of readdirSync(folder)) if (name.startsWith('mailboxes.db')) rmSync(path.join(folder, name)); });
  // Its host has lost everything. Mira notices, and Tom's app makes the mailbox again.
  await reach(mira, 'waiting,waiting');
  await mira.stop();
  tom.start();
  await until(() => tom.friends.snapshot().mailbox?.state === 'ready', 'the mailbox to be back');
  await tom.stop();
  mira.start();
  await reach(mira, 'held,held');
  await mira.stop();
  tom.start();
  await until(async () => (await tom.texts()).join() === 'One,Two', 'both messages');
});

test('closed in the middle of a file, on either side, it goes on', async (t) => {
  const { server, mira, tom } = await twoFriends(t);
  await leave(tom, mira);
  const file = randomBytes(3_000_000);
  await say(mira, 'big', { files: [await attach(mira, file, 'big.bin')] });
  await until(() => mira.all('transfer').length > 1, 'the first pieces');
  await mira.stop();
  mira.start();
  await until(() => mira.friends.snapshot().tor.state === 'ready');
  await server.restart();
  await reach(mira, 'held');
  await mira.stop();
  tom.start();
  await until(() => tom.all('transfer').length > 1, 'the first pieces for Tom');
  await tom.stop();
  tom.start();
  await until(async () => (await messages(tom))[0]?.files[0].missing === undefined, 'the file');
  assert.deepEqual(await tom.friends.download(createHash('sha256').update(file).digest('hex')), file);
});

test('a friend comes online while a file is on its way to the mailbox', async (t) => {
  const { mira, tom } = await twoFriends(t);
  await leave(tom, mira);
  const files = [randomBytes(4_000_000), randomBytes(12_000_000)];
  await say(mira, 'two files', { files: [await attach(mira, files[0], 'a.bin'), await attach(mira, files[1], 'too big.bin')] });
  await until(() => mira.all('transfer').length > 1, 'the first pieces');
  tom.start();
  await reach(mira, 'done');
  const [message] = await messages(tom);
  for (const [index, { id }] of message.files.entries()) assert.deepEqual(await tom.friends.download(id), files[index]);
  assert.equal((await messages(tom)).length, 1);
});

test('large files wait for the friend, the rest arrives', async (t) => {
  const { mira, tom } = await twoFriends(t);
  await leave(tom, mira);
  await say(mira, 'one large, one small', { files: [await attach(mira, randomBytes(11_000_000), 'large.bin'), await attach(mira, randomBytes(1000), 'small.bin')] });
  await reach(mira, 'held-big');
  await mira.stop();
  tom.start();
  await until(async () => { const [message] = await messages(tom); return message && message.files[0].missing === 'coming' && !message.files[1].missing; }, 'the small one');
  mira.start();
  await reach(mira, 'done');
  assert.equal((await messages(tom))[0].files[0].missing, undefined);
});

test('a removed friend can’t leave anything, and one who is added again can', async (t) => {
  const { server, mira, tom } = await twoFriends(t);
  await leave(mira, tom);
  await tom.friends.removeFriend(2);
  await until(() => tom.account.private.mailbox.accesses.length === 0, 'the access to end');
  mira.start();
  await say(mira, 'Hello?');
  await reach(mira, 'unsent'); // her app was told that they're no longer friends
  const friend = await befriend(tom, mira);
  assert.equal(friend, 2);
  await until(() => mailboxOf(mira), 'the mailbox');
  await say(mira, 'Hello again');
  await until(async () => (await states(mira)).at(-1) === 'done', 'the message');
  await tom.stop();
  await mira.online(2, false);
  await say(mira, 'Again');
  await until(async () => (await states(mira)).at(-1) === 'held', 'the letter');
  await server.stop();
  assert.equal(items(server).length, 1);
});

test('a host who changes, repeats or mixes up things only causes a delay', async (t) => {
  const { server, mira, tom } = await twoFriends(t);
  await leave(tom, mira);
  for (const text of ['One', 'Two', 'Three']) await say(mira, text);
  await reach(mira, 'held,held,held');
  await say(mira, 'With a file', { files: [await attach(mira, randomBytes(100_000), 'file.bin')] });
  await reach(mira, 'held,held,held,held');
  await mira.stop();
  await server.restart((folder) => {
    const db = new DatabaseSync(path.join(folder, 'mailboxes.db'));
    const all = db.prepare('SELECT * FROM items ORDER BY number').all();
    const letters = all.filter(({ part }) => !part);
    const change = db.prepare('UPDATE items SET body = ? WHERE number = ?');
    const broken = Buffer.from(letters[0].body);
    broken[200] ^= 1;
    change.run(broken, letters[0].number);
    // The same letter twice, and random bytes as a letter.
    const add = db.prepare('INSERT INTO items (mailbox, access, id, part, day, size, body) VALUES (?, ?, ?, 0, ?, ?, ?)');
    add.run(all[0].mailbox, all[0].access, nonce(), all[0].day, letters.at(-1).size, letters.at(-1).body);
    add.run(all[0].mailbox, all[0].access, nonce(), all[0].day, 500, randomBytes(500));
    const piece = all.find(({ part }) => part);
    const wrong = Buffer.from(piece.body);
    wrong[5] ^= 1;
    change.run(wrong, piece.number);
    db.close();
  });
  tom.start();
  await until(async () => (await tom.texts()).at(-1) === 'With a file', 'what wasn’t changed');
  const got = await tom.texts();
  assert.equal(new Set(got).size, got.length);
  mira.start();
  await reach(mira, 'done,done,done,done');
  await until(async () => (await tom.texts()).slice().sort().join() === 'One,Three,Two,With a file', 'all of them');
  assert.equal((await messages(tom)).find(({ text }) => text === 'With a file').files[0].missing, undefined);
});

test('when the drive is full, letters stay in the mailbox', async (t) => {
  const { server, mira, tom } = await twoFriends(t);
  await leave(tom, mira);
  await say(mira, 'Don’t lose me');
  await reach(mira, 'held');
  await mira.stop();
  const { exec } = DatabaseSync.prototype;
  let full = false;
  // The drive is full exactly when the letter's message is saved.
  DatabaseSync.prototype.exec = function (sql) {
    if (full && sql === 'COMMIT' && this.location().includes(path.basename(tom.folder))) throw new Error('database or disk is full');
    return exec.call(this, sql);
  };
  t.after(() => { DatabaseSync.prototype.exec = exec; });
  tom.start();
  full = true;
  await until(() => tom.friends.snapshot().mailbox?.problem?.includes('full'), 'the problem to be shown');
  assert.equal(tom.friends.snapshot().mailbox.trouble, 'full');
  // It stays until something could be saved, also while it's tried again.
  const news = tom.all('friends').length;
  await until(() => tom.all('friends').length > news + 1, 'more attempts');
  assert.ok(tom.all('friends').slice(news).every(({ mailbox }) => mailbox.trouble === 'full' && mailbox.problem));
  assert.deepEqual(await tom.friends.retryMailbox(), { ready: false });
  assert.deepEqual(await tom.texts(), []);
  assert.equal(tom.all('message').length, 0);
  full = false;
  await until(async () => (await tom.texts()).join() === 'Don’t lose me', 'the message');
  await until(() => tom.friends.snapshot().mailbox.problem === null, 'the problem to go');
  assert.equal(tom.friends.snapshot().mailbox.trouble, null);
  await server.stop();
});

test('a warning comes when the mailbox’s server is away for long, but not for a short break or without Tor', async (t) => {
  const { server, mira, tom } = await twoFriends(t, { boxes: ['mira', 'tom'], times: { trouble: 1500 } });
  const box = (one) => one.friends.snapshot().mailbox;
  assert.equal(box(tom).trouble, null);
  // Mira's Tor ends too. Then nobody can tell whether the server is fine.
  mira.tor.start = async () => {};
  mira.tor.set('failed', 'No Tor');
  const start = Date.now();
  await server.stop();
  await until(() => box(tom).problem, 'the lost connection');
  assert.equal(box(tom).trouble, null);
  await until(() => box(tom).trouble === 'server', 'the warning');
  assert.ok(Date.now() - start >= 1400);
  assert.deepEqual(await tom.friends.retryMailbox(), { ready: false });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(box(mira).trouble, null);
  await server.restart();
  await until(() => box(tom).state === 'ready', 'the mailbox');
  assert.deepEqual([box(tom).trouble, box(tom).problem], [null, null]);
  assert.deepEqual(await tom.friends.retryMailbox(), { ready: true });
});

test('a mailbox that is switched off or gone is told at once, and one on a server that came back is used at once', async (t) => {
  const { server, tom } = await twoFriends(t, { times: { trouble: 60_000, visit: [50, 60_000] } });
  const box = () => tom.friends.snapshot().mailbox;
  const news = (state, mailboxes) => tom.friends.serverChanged({ id: server.id, state, mailboxes });
  news('online', true);
  await server.host.ask('server.mailboxes', { on: false });
  await until(() => box().trouble === 'off', 'the warning');
  assert.match(box().problem, /doesn’t offer mailboxes/);
  // The next attempt would come in a minute, but the app hears from the server that they are there again.
  news('online', false);
  await server.host.ask('server.mailboxes', { on: true });
  news('online', true);
  await until(() => box().state === 'ready', 'the mailbox');
  assert.equal(box().trouble, null);

  // On a server that isn't one of yours any more, nobody can make it again.
  server.places.find = () => null;
  await server.restart(async () => rmSync(path.join(server.folder, 'mailboxes.db')));
  await until(() => box().problem, 'the lost connection');
  await tom.friends.retryMailbox();
  await until(() => box().trouble === 'gone', 'the warning');
});

test('looking offline: everything goes through the mailboxes, and nothing tells that it was picked up', async (t) => {
  const { mira, tom } = await twoFriends(t, { boxes: ['mira', 'tom'] });
  const show = (status) => { mira.account.status = status; mira.friends.spreadStatus(); };
  const gets = (person, text) => until(async () => (await messages(person)).some((message) => message.text === text), `“${text}” for ${person.name}`);
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  show('hidden');
  await tom.online(2, false);
  tom.events.length = 0;
  await say(tom, 'One');
  await gets(mira, 'One');
  const file = randomBytes(300_000);
  await say(tom, 'Two', { files: [await attach(tom, file, 'two.bin')] });
  await gets(mira, 'Two');
  const [{ id }] = (await messages(mira)).at(-1).files;
  await until(async () => (await mira.friends.download(id).catch(() => null))?.equals(file), 'the file');
  await pause(400);
  assert.deepEqual(await states(tom), ['held', 'held']); // "In Mira's mailbox"
  assert.equal((await messages(mira)).at(-1).state ?? 'done', 'done');

  // Deleting something isn't an answer. Writing back is, and only then does Tom hear what has arrived.
  await say(mira, 'Oops');
  await gets(tom, 'Oops');
  await reach(tom, 'done,done');
  await reach(mira, 'done');
  await say(tom, 'Three');
  await gets(mira, 'Three');
  await mira.friends.remove(2, (await messages(mira)).find(({ text }) => text === 'Oops').id);
  await until(async () => !(await messages(tom)).some(({ text }) => text === 'Oops'), 'the message to go');
  await pause(200);
  assert.deepEqual(await states(tom), ['done', 'done', 'held']);
  assert.deepEqual(tom.all('friends').filter(({ members }) => members[1].online), []);

  // Tom is away when Mira appears again, so it's left for him, also when her app was started again meanwhile.
  await tom.stop();
  await mira.stop();
  assert.equal(mira.account.private.friends[0].unsaid.length, 1);
  mira.start();
  await until(() => mira.friends.snapshot().mailbox?.state === 'ready', 'Mira’s mailbox');
  await pause(300);
  assert.equal(mira.account.private.friends[0].unsaid.length, 1);
  show('online');
  await until(() => !mira.account.private.friends[0].unsaid, 'the confirmation to go out');
  await mira.stop();
  tom.start();
  await reach(tom, 'done,done,done');
});

test('looking offline: a message that is left again by itself doesn’t confirm anything', async (t) => {
  let deaf = false; // Tom's app can leave things, but not get to his own mailbox
  const dial = (options) => (deaf && options.mailbox?.as === 'owner' ? Promise.reject(new SessionError('Nobody there.', 'unreachable')) : dialServer(options));
  let left = 0; // Mira's letters
  const count = async (options) => {
    const found = await dialServer(options);
    const { session } = found;
    const send = session.sendPart;
    session.sendPart = (...values) => { left++; return send.apply(session, values); };
    return found;
  };
  const network = createFakeTorNetwork();
  const server = await mailboxServer(t);
  const [mira, tom] = [await friendly(t, 'Mira', { network, places: server.places, times: { renew: 500 }, dial: count }), await friendly(t, 'Tom', { network, places: server.places, dial })];
  await befriend(mira, tom);
  await mira.online();
  for (const [one, other] of [[mira, tom], [tom, mira]]) {
    await one.friends.chooseMailbox({ server: server.id });
    await until(() => mailboxOf(other), 'the news');
  }
  mira.account.status = 'hidden';
  mira.friends.spreadStatus();
  await tom.online(2, false);
  await tom.stop();
  await say(mira, 'From Mira');
  await reach(mira, 'held');
  deaf = true;
  tom.start();
  await say(tom, 'From Tom');
  await until(async () => (await messages(mira)).length === 2, 'Tom’s message');
  assert.equal(left, 1);
  await new Promise((resolve) => setTimeout(resolve, 600));
  mira.tor.set('ready'); // a new start of Tor looks for what there is to leave
  await until(() => left === 2, 'the letter to be left again');
  deaf = false;
  await tom.friends.retryMailbox();
  await until(async () => (await messages(tom)).length === 2, 'Mira’s message');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(await states(tom), ['held']);
});

test('looking offline: a new friend is only connected until both know what they need', async (t) => {
  const network = createFakeTorNetwork();
  const server = await mailboxServer(t);
  const [mira, tom] = [await friendly(t, 'Mira', { network, places: server.places, account: { status: 'hidden' } }), await friendly(t, 'Tom', { network, places: server.places })];
  for (const one of [mira, tom]) {
    await one.friends.chooseMailbox({ server: server.id });
    await until(() => one.friends.snapshot().mailbox?.state === 'ready', 'the mailbox');
  }
  await mira.friends.makeCode();
  const { text } = await until(() => { const { code } = mira.friends.snapshot(); return code?.state === 'ready' && code; }, 'the code');
  await tom.friends.useCode(text);
  await mira.online();
  await mira.online(2, false);
  assert.equal(mira.friends.snapshot().members[1].status, 'unknown');
  await say(tom, 'Hi Mira');
  await reach(tom, 'held');
  await until(async () => (await messages(mira)).length === 1, 'the message');
  await say(mira, 'Hi Tom');
  await until(async () => (await messages(tom)).length === 2, 'the answer');
  assert.deepEqual(tom.all('friends').filter(({ members }) => members[1]?.online), []);
  assert.equal(network.onions.has(onionFromSeed(Buffer.from(mira.account.private.seed, 'base64url')).address), false);
});

test('looking offline: the connection to a new friend waits for the keys and the mailbox, but not forever', async (t) => {
  const network = createFakeTorNetwork();
  const server = await mailboxServer(t);
  let slow = 0; // how long her server needs to let a friend in, in milliseconds
  const dial = async (options) => {
    const found = await dialServer(options);
    const { ask } = found.session;
    found.session.ask = async (op, ...more) => {
      if (op === 'friends') await new Promise((resolve) => setTimeout(resolve, slow));
      return ask(op, ...more);
    };
    return found;
  };
  const mira = await friendly(t, 'Mira', { network, places: server.places, account: { status: 'hidden' }, times: { acquaint: 50, acquaintMost: 1500 }, dial });
  await mira.friends.chooseMailbox({ server: server.id });
  await until(() => mira.friends.snapshot().mailbox?.state === 'ready', 'the mailbox');
  const meet = async (name, id) => {
    const friend = await friendly(t, name, { network });
    await mira.friends.makeCode();
    const { text } = await until(() => { const { code } = mira.friends.snapshot(); return code?.state === 'ready' && code; }, 'the code');
    await friend.friends.useCode(text);
    await mira.online(id);
    await mira.online(id, false);
    await say(friend, 'Hi Mira');
    return friend;
  };
  slow = 400;
  await reach(await meet('Tom', 2), 'held');
  slow = 4000; // too long, so it ends without that
  assert.deepEqual(await states(await meet('Ben', 3)), ['waiting']);
});

test('when Tor gets stuck on the way to a mailbox, it’s tried again soon', async (t) => {
  const { server, mira, tom } = await twoFriends(t, { boxes: [] });
  tom.tor.fake.hang(2);
  await tom.friends.chooseMailbox({ server: server.id });
  await until(() => mailboxOf(mira), 'the news');
  await leave(tom, mira);
  mira.tor.fake.hang(1);
  await say(mira, 'Still there');
  await reach(mira, 'held');
  tom.start();
  tom.tor.fake.hang(1);
  await until(async () => (await messages(tom)).length === 1, 'the message');
});

test('a mailbox that was made, but whose answer got lost, is used and not made twice', async (t) => {
  // The server hears everything, but the first answer never arrives.
  let cut = 1;
  const dial = async (options) => {
    const found = await dialServer(options);
    if (options.mailbox.as !== 'new' || !cut) return found;
    cut--;
    found.session.close();
    throw new SessionError('The connection to the server was lost.', 'closed');
  };
  const { server, tom } = await twoFriends(t, { boxes: [], dial });
  await tom.friends.chooseMailbox({ server: server.id });
  await until(() => tom.friends.snapshot().mailbox?.state === 'ready', 'the mailbox');
  await server.stop();
  const db = new DatabaseSync(path.join(server.folder, 'mailboxes.db'));
  try { assert.equal(db.prepare('SELECT count(*) AS n FROM mailboxes').get().n, 1); } finally { db.close(); }
  await server.restart();
});

test('a server that can’t be reached from outside, isn’t yours or doesn’t offer it is explained', async (t) => {
  const server = await mailboxServer(t);
  const mira = await friendly(t, 'Mira', { places: server.places });
  await assert.rejects(mira.friends.chooseMailbox({ server: 'x' }), /no longer in your list/);
  await assert.rejects(mira.friends.chooseMailbox({ link: 'nonsense' }));
  await server.host.ask('server.mailboxes', { on: false });
  await assert.rejects(mira.friends.chooseMailbox({ server: server.id }), /doesn’t offer mailboxes/);
  assert.equal(mira.friends.snapshot().mailbox, null);
  await server.stop();
  await assert.rejects(mira.friends.chooseMailbox({ server: server.id }));
  assert.equal(mira.friends.snapshot().choosing, false);
});
});
