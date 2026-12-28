import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { dial } from '../app/lib/dial.mjs';
import { createServerBook, retryDelay } from '../app/lib/servers.mjs';
import { createLasting } from '../app/lib/lasting.mjs';
import { createProfile } from '../app/lib/profile.mjs';
import { VaultError, createVault, dpapiScript, filePermissionProtector } from '../app/lib/vault.mjs';
import { randomBytes, signingKey, toBase64Url } from '../shared/crypto.mjs';
import { keysForServer, newSecrets, serverIdOf } from '../shared/identity.mjs';
import { LinkError, makeInviteLink, parseInviteLink } from '../shared/link.mjs';
import { RefusedError, SIGN, serverProofParts } from '../shared/protocol.mjs';
import { SessionError, openSession } from '../shared/session.mjs';
import { afterwards, person, temporaryFolder, testServer, until } from './helpers/world.mjs';
import { VERSION } from '../server/lib/server.mjs';

const nonce = () => toBase64Url(randomBytes(16));

/** The app's server list for one person, without a page: events are collected. */
function bookFor(t, { name = 'Mira', data = { secrets: newSecrets(), servers: [], profile: { name, username: name.toLowerCase() } }, ...options } = {}) {
  const seen = [];
  const saved = { count: 0 };
  const profile = createProfile(data.profile);
  const book = createServerBook({ data, profile, save: async () => { saved.count++; }, onEvent: (kind, value) => seen.push({ kind, ...value }), app: '0.0.0', retryFactor: 0.02, ...options });
  afterwards(t, () => book.close());
  const all = (kind) => seen.filter((event) => event.kind === kind);
  return { book, profile, data, seen, saved, all, server: (id) => book.snapshot().find((server) => server.id === id) };
}

test('join, chat, close, open again: everything is still there', async (t) => {
  const server = await testServer(t);
  const mira = bookFor(t);
  await mira.book.join(server.link);
  assert.deepEqual(mira.data.servers.map(({ id, name, addresses }) => ({ id, name, addresses })), [{ id: server.id, name: 'Test server', addresses: server.addresses }]);
  assert.ok(mira.saved.count >= 1);
  const link = mira.book.get(server.id);
  const [{ id: channel }] = link.channels;
  const invite = await link.invite({ uses: null, days: 7 });
  assert.equal(invite.onlyHere, true);

  const tom = bookFor(t, { name: 'Tom' });
  await tom.book.join(`Come here: ${invite.link}`);
  await tom.book.get(server.id).open(channel);
  const used = nonce();
  await link.send(channel, used, 'Hello Tom');
  assert.equal(mira.all('message')[0].nonce, used); // so the page can replace the waiting one
  const [arrived] = await until(() => tom.all('message').length && tom.all('message'));
  assert.equal(arrived.message.text, 'Hello Tom');
  assert.equal(tom.server(server.id).channels[0].unread, 1);
  await tom.book.get(server.id).read(channel, arrived.message.id);
  assert.equal(tom.server(server.id).channels[0].unread, 0);
  await until(() => mira.server(server.id).members.length === 2);
  tom.book.close();
  await until(() => mira.server(server.id).members.some((member) => member.name === 'Tom' && !member.online));

  const again = bookFor(t, { data: structuredClone(tom.data) });
  await until(() => again.server(server.id).state === 'online');
  assert.deepEqual((await again.book.get(server.id).open(channel)).messages.map((message) => message.text), ['Hello Tom']);
});

test('after a lost connection it comes back by itself and catches up', async (t) => {
  const first = await testServer(t);
  let unreachable = false;
  const mira = bookFor(t, { dial: async (options) => { if (unreachable) throw new Error('unreachable'); return dial(options); } });
  await mira.book.join(first.link);
  const link = mira.book.get(first.id);
  const [{ id: channel }] = link.channels;
  const tom = person('Tom');
  await tom.signIn(t, { link: (await link.invite({ uses: null, days: null })).link });
  await link.open(channel);
  await link.send(channel, nonce(), 'before');
  unreachable = true;
  await first.close();
  await until(() => link.state === 'offline');
  // The next attempt may already have failed for another reason, so this looks at everything the page was told.
  await until(() => mira.all('server').some(({ reason }) => /shutting down/.test(reason ?? '')), 'the reason');
  await assert.rejects(link.send(channel, nonce(), 'lost'), /not connected/);
  assert.deepEqual((await link.open(channel)).messages.map((message) => message.text), ['before']); // still readable

  // The server comes back on the same port, and Tom writes before Mira's app is there again.
  const second = await testServer(t, { folder: first.folder, port: first.port });
  const session = await tom.signIn(t, { server: second });
  await session.ask('message.send', { channel, nonce: nonce(), text: 'while you were away' });
  unreachable = false;
  await until(() => link.state === 'online' && mira.all('history').length, 'the connection to come back');
  assert.deepEqual(mira.all('history').at(-1).messages.map((message) => message.text), ['before', 'while you were away']);
});

test('a server that stays away is reported after a while, and only until it’s back', async (t) => {
  const first = await testServer(t);
  let problem = null;
  const { book } = bookFor(t, { awayAfter: 400, dial: async (options) => { if (problem) throw problem; return dial(options); } });
  await book.join(first.link);
  const link = book.get(first.id);
  const trouble = () => book.snapshot()[0].trouble;
  // A short break isn't worth a word.
  problem = new SessionError('x', 'unreachable');
  await first.close();
  await until(() => link.state === 'offline');
  const second = await testServer(t, { folder: first.folder, port: first.port });
  problem = null;
  await until(() => link.state === 'online', 'the connection to come back');
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(trouble(), null);

  problem = new SessionError('x', 'unreachable');
  const start = Date.now();
  await second.close();
  await until(() => trouble() === 'away', 'the trouble');
  assert.ok(Date.now() - start >= 380);
  problem = new SessionError('x', 'wrong-server');
  await until(() => trouble() === 'wrong-server', 'the other trouble');
  // Waiting doesn't help against an old version, so this is told at once.
  problem = new RefusedError('app-too-old');
  await until(() => trouble() === 'app-too-old', 'the version');
  problem = null;
  await testServer(t, { folder: first.folder, port: first.port });
  assert.equal(await link.retry(), true);
  assert.equal(trouble(), null);
});

test('time in standby doesn’t count as trouble', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  let told = 0;
  const lasting = createLasting(60_000, () => { told++; });
  lasting.start();
  t.mock.timers.setTime(8 * 3600_000);
  t.mock.timers.tick(1); // the timer fires hours too late
  assert.deepEqual([told, lasting.on], [0, false]);
  t.mock.timers.tick(59_000);
  lasting.start(); // again, which changes nothing
  assert.equal(told, 0);
  t.mock.timers.tick(1000);
  assert.deepEqual([told, lasting.on], [1, true]);
  lasting.stop();
  assert.equal(lasting.on, false);
  t.mock.timers.tick(120_000);
  assert.equal(told, 1);
});

test('a server that was off when the app started: refreshing connects at once', async (t) => {
  const first = await testServer(t);
  const before = bookFor(t);
  await before.book.join(first.link);
  before.book.close();
  await first.close();

  // By itself, this app would only try again after a quarter of an hour.
  let dials = 0;
  const mira = bookFor(t, { data: before.data, retryFactor: 1000, dial: (options) => { dials++; return dial(options); } });
  const link = mira.book.get(first.id);
  await until(() => link.state === 'offline');
  assert.match(link.reason, /can’t be reached/);
  assert.ok(link.retryAt > Date.now() + 10 * 60_000);
  assert.deepEqual(await Promise.all([link.retry(), link.retry()]), [false, false]); // still off, and one attempt is enough for both
  assert.equal(dials, 2);
  const second = await testServer(t, { folder: first.folder, port: first.port });
  assert.equal(await link.retry(), true);
  assert.equal(link.channels.length, 1);
  assert.equal(await link.retry(), true); // stays as it is
  assert.equal(dials, 3);

  // The same for all servers at once, as when you come back to the window.
  await second.close();
  await until(() => link.state === 'offline');
  await testServer(t, { folder: first.folder, port: first.port });
  mira.book.retryAll();
  await until(() => link.state === 'online');
  mira.book.retryAll();
  assert.equal(dials, 4);
});

test('a server that is off is tried again every 15 seconds at the latest', () => {
  const off = new SessionError('x', 'unreachable');
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 99].map((failures) => retryDelay(off, failures)), [1000, 2000, 4000, 8000, 15_000, 15_000, 15_000, 15_000]);
  assert.deepEqual([4, 5, 99].map((failures) => retryDelay(new SessionError('x', 'wrong-server'), failures)), [15_000, 30_000, 60_000]);
  assert.equal(retryDelay(new RefusedError('app-too-old'), 0), 300_000);
});

test('a server gets a new name: the list follows at once, or at the next connection', async (t) => {
  const first = await testServer(t);
  const [mira, tom] = [bookFor(t), bookFor(t, { name: 'Tom' })];
  await mira.book.join(first.link);
  const link = mira.book.get(first.id);
  await tom.book.join((await link.invite({ uses: null, days: null })).link);
  await link.ask('server.change', { name: 'Moon Club' });
  await until(() => [mira, tom].every((one) => one.server(first.id).name === 'Moon Club'));
  assert.deepEqual([mira, tom].map((one) => one.data.servers[0].name), ['Moon Club', 'Moon Club']); // also in the account file

  // Tom isn't there for the next one.
  tom.book.close();
  await link.ask('server.change', { name: 'Star Club' });
  const later = bookFor(t, { data: tom.data });
  assert.equal(later.server(first.id).name, 'Moon Club');
  await until(() => later.server(first.id).name === 'Star Club');
});

test('a deleted server: the owner’s list drops it, the others keep saying why', async (t) => {
  const server = await testServer(t);
  const [mira, tom] = [bookFor(t), bookFor(t, { name: 'Tom' })];
  await mira.book.join(server.link);
  await tom.book.join((await mira.book.get(server.id).invite({ uses: null, days: 1 })).link);
  const general = tom.server(server.id).channels[0].id;
  await tom.book.get(server.id).open(general);
  await assert.rejects(tom.book.delete(server.id, 'Test server'), (error) => error.code === 'not-allowed');
  await assert.rejects(mira.book.delete(server.id, 'Other'), (error) => error.code === 'server-name-differs');
  assert.equal(mira.server(server.id).state, 'online');

  await mira.book.delete(server.id, 'Test server');
  assert.deepEqual([mira.data.servers, mira.book.snapshot(), mira.all('removed')[0].server], [[], [], server.id]);
  await until(() => tom.server(server.id).state === 'refused');
  const { deleted, reason, retryAt, channels, members } = tom.server(server.id);
  assert.deepEqual({ deleted, retryAt, channels, members }, { deleted: true, retryAt: null, channels: [], members: [] });
  assert.match(reason, /owner deleted it/);
  await assert.rejects(tom.book.get(server.id).open(general), (error) => error.code === 'channel-unknown');

  // The app remembers it: there is nobody left to ask.
  tom.book.close();
  let dialled = 0;
  const later = bookFor(t, { data: structuredClone(tom.data), dial: async () => { dialled++; throw new Error('gone'); } });
  assert.deepEqual([later.server(server.id).state, later.server(server.id).deleted, dialled], ['refused', true, 0]);
  await later.book.forget(server.id);
  assert.deepEqual(later.data.servers, []);

  // The host can put back a copy. An invite link then brings the server back.
  const copy = await testServer(t);
  const ana = bookFor(t, { name: 'Ana' });
  await ana.book.join(copy.link);
  ana.book.close();
  ana.data.servers[0].deleted = true;
  const back = bookFor(t, { data: ana.data });
  assert.equal(back.server(copy.id).state, 'refused');
  await back.book.join(copy.link);
  assert.deepEqual([back.server(copy.id).state, back.server(copy.id).deleted, back.data.servers[0].deleted], ['online', false, undefined]);
});

test('a server that refuses your picture still gets the rest of your profile', async (t) => {
  const server = await testServer(t);
  const data = { secrets: newSecrets(), servers: [], profile: { name: 'Mira', username: 'mira' } };
  const profile = createProfile(data.profile);
  const mira = bookFor(t, { data, profile, async dial(options) {
    const found = await dial(options);
    const { ask } = found.session;
    found.session.ask = (op, wish) => (op === 'me.profile' && wish.avatar ? Promise.reject(new RefusedError('picture-not-allowed')) : ask(op, wish));
    return found;
  } });
  await mira.book.join(server.link);
  const picture = (name) => readFile(new URL(`fixtures/${name}`, import.meta.url));
  profile.change({ bio: 'Hi!', avatar: profile.draft('avatar', await picture('animated.gif')), banner: profile.draft('banner', await picture('sample.png')) });
  const failed = await mira.book.spreadProfile();
  assert.deepEqual(failed.map(({ code }) => code), ['picture-not-allowed']);
  const [me] = mira.server(server.id).members;
  assert.deepEqual([me.bio, me.avatar, me.banner], ['Hi!', null, profile.banner]);
});

test('messages kept in memory: no doubles, a gap starts over, and a limit', async (t) => {
  const server = await testServer(t);
  const mira = bookFor(t);
  await mira.book.join(server.link);
  const link = mira.book.get(server.id);
  const [{ id: channel }] = link.channels;
  await link.open(channel);
  let last = 0;
  // A made-up connection, so no real one has to send hundreds of messages.
  const fake = (pages) => ({
    session: {
      welcome: { server: { name: 'Test server' }, you: 1, members: [], channels: [{ id: channel, name: 'general', topic: '', read: 0, unread: 0 }] },
      closed: false, close() {}, set onevent(listener) { this.listener = listener; },
      async ask(op) { return op === 'history' ? { ok: true, former: [], ...pages.shift() } : {}; },
    },
    address: '127.0.0.1:1',
  });
  const messages = (count) => Array.from({ length: count }, () => ({ id: ++last, from: 2, at: 1, text: `m${last}` }));
  const start = fake([{ messages: messages(100), more: false }]);
  link.adopt(start);
  await until(() => mira.all('history').length === 1);
  for (const message of messages(150)) { start.session.listener({ kind: 'message', channel, message }); start.session.listener({ kind: 'message', channel, message }); }
  let kept = await link.open(channel);
  assert.deepEqual([kept.messages.length, kept.messages[0].id, kept.messages.at(-1).id, kept.more], [200, 51, 250, true]);
  last = 1000;
  link.adopt(fake([{ messages: messages(100), more: true }]));
  await until(() => mira.all('history').length === 2);
  kept = await link.open(channel);
  assert.deepEqual([kept.messages.length, kept.messages[0].id, kept.more], [100, 1001, true]);
});

test('a ban that also deletes: what came before is loaded again, and quotes of it are gone', async (t) => {
  const server = await testServer(t);
  const mira = bookFor(t);
  await mira.book.join(server.link);
  const link = mira.book.get(server.id);
  const write = (id, from, more) => ({ id, from, at: 1, text: `m${id}`, ...more });
  // Everything that was loaded of the first channel is from the same person. The second one has a reply to them.
  const spam = Array.from({ length: 50 }, (_, index) => write(100 + index, 3));
  const pages = { 7: [{ messages: spam, more: true }, { messages: [write(1, 2), write(2, 2)], more: false }], 8: [{ messages: [write(90, 3), write(91, 2, { reply: { id: 90, from: 3, text: 'm90' } })], more: false }] };
  const session = { closed: false, close() {}, set onevent(listener) { this.listener = listener; },
    welcome: { server: { name: 'Test server' }, you: 1, members: [], channels: [7, 8].map((id) => ({ id, name: `c${id}`, topic: '', read: 0, unread: 0 })) },
    async ask(op, { channel } = {}) { return op === 'history' ? { ok: true, former: [], ...pages[channel].shift() } : {}; } };
  link.adopt({ session, address: '127.0.0.1:1' });
  for (const id of [7, 8]) await link.open(id);
  // Only in one channel, where nobody has looked: nothing changes here.
  session.listener({ kind: 'purged', member: 3, channel: 9 });
  assert.equal((await link.open(7)).messages.some(({ from }) => from === 3), true);
  session.listener({ kind: 'purged', member: 3 });
  const [{ messages, more }] = await until(() => mira.all('history').length && mira.all('history'), 'the older messages');
  assert.deepEqual([messages.map(({ id }) => id), more], [[1, 2], false]);
  assert.deepEqual((await link.open(7)).messages.map(({ id }) => id), [1, 2]);
  assert.deepEqual((await link.open(8)).messages.map(({ id, reply }) => [id, reply]), [[91, { id: 90 }]]);
  assert.equal(mira.all('history').length, 1);

  // The same when the last one is deleted by itself.
  pages[7].push({ messages: [write(1, 2)], more: false });
  session.listener({ kind: 'deleted', channel: 7, message: 2 });
  session.listener({ kind: 'deleted', channel: 7, message: 1 });
  assert.deepEqual((await link.open(7)).messages, []); // nothing is left on the server either, so it isn't asked
  assert.equal(pages[7].length, 1);
});

test('what others delete goes from memory too, also after a lost connection', async (t) => {
  const server = await testServer(t);
  const mira = bookFor(t);
  await mira.book.join(server.link);
  const link = mira.book.get(server.id);
  const [{ id: channel }] = link.channels;
  const tom = bookFor(t, { name: 'Tom' });
  await tom.book.join((await link.invite({ uses: null, days: 7 })).link);
  const his = tom.book.get(server.id);
  await his.open(channel);
  const write = async (text, more) => (await link.send(channel, nonce(), text, more)).message.id;
  const texts = async () => (await his.open(channel)).messages.map((message) => message.text);
  const first = await write('first');
  const second = await write('second', { reply: first });
  await until(async () => (await texts()).length === 2);
  await link.remove(channel, first);
  await until(() => tom.all('deleted').length);
  assert.deepEqual((await his.open(channel)).messages.map(({ id, reply }) => [id, reply]), [[second, { id: first }]]);

  his.stopTrying();
  tom.book.close();
  const again = bookFor(t, { data: tom.data });
  await until(() => again.server(server.id).state === 'online');
  const back = again.book.get(server.id);
  await back.open(channel);
  await server.close();
  await until(() => again.server(server.id).state !== 'online');
  const restarted = await testServer(t, { folder: server.folder, port: server.port });
  await until(() => mira.server(server.id).state === 'online');
  await link.remove(channel, second);
  await write('third');
  assert.equal(restarted.id, server.id);
  await until(() => again.server(server.id).state === 'online');
  await until(async () => (await back.open(channel)).messages.map((message) => message.text).join() === 'third');
});

test('someone who is banned hears it, and their app stops trying', async (t) => {
  const server = await testServer(t);
  const mira = bookFor(t);
  await mira.book.join(server.link);
  const link = mira.book.get(server.id);
  const tom = bookFor(t, { name: 'Tom' });
  await tom.book.join((await link.invite({ uses: null, days: 7 })).link);
  await link.ask('member.ban', { member: tom.server(server.id).you, messages: false });
  await until(() => tom.server(server.id).state === 'refused');
  assert.match(tom.server(server.id).reason, /banned/);
  assert.equal(tom.server(server.id).retryAt, null);
});

/** A server that proves who it is and then says anything: `answers()` gives what it sends after a sign-in, all at once like several frames in one packet. */
async function strangeServer(answers, answerTo, about = {}) {
  const server = await signingKey(randomBytes(32));
  const id = await serverIdOf(server.publicText);
  const connect = () => {
    const tls = toBase64Url(randomBytes(32));
    return {
      fingerprint: tls, close() { this.onclose?.(); },
      say(message) { this.onmessage(JSON.stringify(message)); },
      async send(text) {
        const message = JSON.parse(text);
        if (message.t === 'hello') {
          const serverNonce = toBase64Url(randomBytes(32));
          const proof = await server.sign(SIGN.server, serverProofParts({ protocol: 1, key: server.publicText, clientNonce: message.nonce, serverNonce, tls }));
          this.say({ ...about, t: 'hello', protocol: 1, key: server.publicText, nonce: serverNonce, tls, proof });
        } else if (message.t === 'sign-in') for (const answer of answers()) this.say(answer);
        else if (message.t === 'ask') this.say({ t: 'answer', id: message.id, ...answerTo?.(message) });
      },
    };
  };
  return { id, connect };
}

test('the version of a server reaches the page, also once it’s offline, and only if it is one', async (t) => {
  const server = await testServer(t);
  const mira = bookFor(t);
  await mira.book.join(server.link);
  assert.equal(mira.server(server.id).version, VERSION);
  await server.close();
  await until(() => mira.server(server.id).state !== 'online', 'the end of the connection');
  assert.equal(mira.server(server.id).version, VERSION);
  for (const [app, wanted] of [['0.1.2', '0.1.2'], ['<b>1</b>', null], [12, null], ['1.2.3'.repeat(5000), null], [undefined, null]]) {
    const { id, connect } = await strangeServer(() => [{ t: 'welcome', server: { name: 'Odd' }, you: 1, can: [], members: [{ id: 1, name: 'Mira', role: 'owner' }], channels: [{ id: 7, name: 'general', topic: '' }] }], null, { app });
    const tom = bookFor(t, { dial: async ({ keys }) => ({ session: await openSession({ connection: connect(), serverId: id, keys, app: 'x' }), address: '127.0.0.1:1' }) });
    await tom.book.join(makeInviteLink({ serverId: id, addresses: ['127.0.0.1:1'], code: nonce() }));
    assert.equal(tom.server(id).version, wanted);
  }
});

test('odd answers about someone’s past are cut down to what the page can show', async (t) => {
  const { id, connect } = await strangeServer(() => [{ t: 'welcome', server: { name: 'Odd' }, you: 1, can: ['numbers'], members: [{ id: 1, name: 'Mira', role: 'owner', number: '<b>' }], channels: [{ id: 7, name: 'general', topic: '' }] }]);
  const mira = bookFor(t, { dial: async ({ keys }) => ({ session: await openSession({ connection: connect(), serverId: id, keys, app: 'x' }), address: '127.0.0.1:1' }) });
  await mira.book.join(makeInviteLink({ serverId: id, addresses: ['127.0.0.1:1'], code: nonce() }));
  assert.equal(mira.server(id).members[0].number, null);
  const link = mira.book.get(id);
  const answers = [{}, { names: 'x', banned: 'yes', invited: 5 }, { names: Array(900).fill({ name: 'x'.repeat(500), until: 'soon' }), usernames: [{ username: '<b>', until: -1 }, { username: 'luna', until: 5 }, {}], invited: { by: { id: 3, name: 5, number: 1 }, others: [{ id: 4, name: 'Eva', banned: 1, number: 482917 }] } }];
  link.ask = async () => answers.shift();
  assert.deepEqual(await link.past(1), { names: [], usernames: [], banned: false, invited: null });
  assert.deepEqual(await link.past(1), { names: [], usernames: [], banned: false, invited: { by: null, others: [] } });
  const { names, usernames, invited } = await link.past(1);
  assert.deepEqual(usernames, [{ username: '', until: 0 }, { username: 'luna', until: 5 }, { username: '', until: 0 }]);
  assert.deepEqual([names.length, names[0].name.length, names[0].until], [50, 100, 0]);
  assert.deepEqual([invited.by.name, invited.by.number, invited.others[0].banned, invited.others[0].number], ['5', null, false, 482917]);
});

test('nonsense in an answer is only an error message, never a crash', async (t) => {
  let answer;
  const { id, connect } = await strangeServer(() => [{ t: 'welcome', server: { name: 'Odd' }, you: 1, can: ['search'], members: [{ id: 1, name: 'Mira', role: 'owner' }], channels: [{ id: 7, name: 'general', topic: '' }] }], () => ({ ok: true, ...answer }));
  const mira = bookFor(t, { dial: async ({ keys }) => ({ session: await openSession({ connection: connect(), serverId: id, keys, app: 'x' }), address: '127.0.0.1:1' }) });
  await mira.book.join(makeInviteLink({ serverId: id, addresses: ['127.0.0.1:1'], code: nonce() }));
  const link = mira.book.get(id);
  const message = { id: 1, from: 1, at: 5, text: 'Hello' };
  for (answer of [{}, { messages: 'x' }, { messages: [null] }, { messages: [{ text: 'No number' }] }, { messages: [message], former: '<b>' }, { messages: [message], former: [null] }]) {
    await assert.rejects(link.open(7), (error) => error instanceof SessionError && /unexpected/.test(error.message), JSON.stringify(answer));
    if (!answer.former) await assert.rejects(link.search('hello'), (error) => error instanceof SessionError, JSON.stringify(answer));
  }
  answer = { messages: [message], former: null };
  assert.equal((await link.open(7)).messages.length, 1);
});

test('a server that sends nonsense only loses its connection', async (t) => {
  const good = { t: 'welcome', server: { name: 'Odd' }, you: 1, can: [], members: [{ id: 1, name: 'Mira', role: 'owner' }], channels: [{ id: 7, name: 'general', topic: '', read: 0, unread: 0 }] };
  let welcome = good;
  let connection;
  const { id, connect } = await strangeServer(() => [welcome]);
  const mira = bookFor(t, { dial: async ({ keys }) => ({ session: await openSession({ connection: connection = connect(), serverId: id, keys, app: 'x' }), address: '127.0.0.1:1' }) });
  const link = makeInviteLink({ serverId: id, addresses: ['127.0.0.1:1'], code: nonce() });

  // At the start: it doesn't get into the list.
  for (const members of [undefined, {}, [null], [{ name: 'No number' }]]) {
    welcome = { ...good, members };
    await assert.rejects(mira.book.join(link), (error) => error instanceof SessionError && /unexpected/.test(error.message));
  }
  for (const channels of [undefined, [null], [{ name: 'No number' }]]) {
    welcome = { ...good, channels };
    await assert.rejects(mira.book.join(link), /unexpected/);
  }
  assert.deepEqual([mira.data.servers.length, mira.book.snapshot().length], [0, 0]);

  // Later on: it's offline for a moment, and the app goes on.
  welcome = good;
  await mira.book.join(link);
  connection.say({ t: 'event', kind: 'message', channel: 7, message: { id: 1, from: 1, at: 1e300, text: 5, files: 'none', reply: { id: 'x' } } });
  assert.deepEqual(mira.all('message').at(-1).message, { id: 1, from: 1, at: 0, text: '5' });
  const odd = [{ kind: 'left', id: {}, name: 'Nobody' }, { kind: 'message', channel: 7 }, { kind: 'message', channel: 7, message: { id: 2, text: 'From nobody' } }, { kind: 'message', channel: 7, message: { text: 'No number' } }, { kind: 'member' }, { kind: 'member', member: { id: 'one' } }, { kind: 'channels' }, { kind: 'channels', channels: [null] }];
  for (const event of odd) {
    await until(() => mira.server(id).state === 'online', 'the next connection');
    const before = connection;
    assert.doesNotThrow(() => before.say({ t: 'event', ...event }), JSON.stringify(event));
    assert.notEqual(mira.server(id).state, 'online', JSON.stringify(event));
    await until(() => connection !== before, 'another try');
  }
  // A refusal can't bring it down either, whatever its reason is.
  await until(() => mira.server(id).state === 'online', 'the next connection');
  assert.doesNotThrow(() => connection.say({ t: 'refused', code: { toString: 1 } }));
  await until(() => mira.server(id).state !== 'online', 'the end of the connection');
  // Numbers and roles that can't be right.
  await until(() => mira.server(id).state === 'online', 'the next connection');
  connection.say({ t: 'event', kind: 'read', channel: 7, read: 'x', unread: { length: 5 } });
  connection.say({ t: 'event', kind: 'member', member: { id: 2, name: 'T'.repeat(5000), role: { toString: 1 }, joined: 'yesterday' } });
  const { channels: [channel], members } = mira.server(id);
  assert.deepEqual([channel.read, channel.unread], [0, 0]);
  const tom = members.find((member) => member.id === 2);
  assert.deepEqual([tom.name.length, tom.role, tom.joined], [100, 'member', 0]);
  connection.say({ t: 'event', kind: 'roles', roles: [{ id: 3, name: 'R'.repeat(500), color: 'url(x)', apart: 'yes', manages: 1, powers: { length: 1 } }, { id: 4, name: 'S', powers: ['ban', 'dance'] }] });
  connection.say({ t: 'event', kind: 'member', member: { id: 2, name: 'Tom', roles: [3, 'x', 3, -1, null, 4] } });
  connection.say({ t: 'event', kind: 'channels', channels: [{ id: 7, name: 'general', category: {}, limited: 'yes', writes: 0, moderates: 'x', rules: { everyone: 'all', roles: { length: 1 } } }, { id: 8, name: 'b', category: 5, writes: false, attaches: true, rules: { everyone: { yes: ['write', 'dance'], no: [] }, roles: [] } }], categories: Array(900).fill({ id: 5, name: 'C'.repeat(500), rules: [] }), everywhere: { everyone: 'all' } });
  const { roles, categories, channels: [first, second], members: people } = mira.server(id);
  assert.deepEqual(roles, [{ id: 3, name: 'R'.repeat(100), color: null, apart: false, manages: false, powers: [] }, { id: 4, name: 'S', color: null, apart: false, manages: false, powers: ['ban', 'dance'] }]);
  assert.deepEqual(people.find((member) => member.id === 2).roles, [3, 4]);
  const closed = { everyone: { yes: [], no: ['see'] }, roles: [] };
  assert.deepEqual([first.category, first.limited, first.writes, first.attaches, first.moderates, first.rules], [null, false, true, true, false, closed]);
  assert.deepEqual([second.category, second.limited, second.writes, second.attaches, second.moderates, second.rules], [5, false, false, false, false, { everyone: { yes: ['write', 'dance'], no: [] }, roles: [] }]);
  assert.deepEqual([categories.length, categories[0].name.length, categories[0].rules], [50, 100, closed]);
  assert.deepEqual(mira.server(id).everywhere, closed);
  for (const powers of [{ yours: 'ban', everyone: [] }, { yours: ['ban'] }, { yours: [5], everyone: [] }, 'ban', null, { yours: Array(500).fill('ban'), everyone: [] }]) {
    connection.say({ t: 'event', kind: 'channels', channels: [{ id: 7, name: 'general' }], categories: [], powers });
    assert.equal(mira.server(id).powers, null);
  }
  connection.say({ t: 'event', kind: 'channels', channels: [{ id: 7, name: 'general' }], categories: [], powers: { yours: ['ban'], everyone: [], more: 1 } });
  assert.deepEqual(mira.server(id).powers, { yours: ['ban'], everyone: [] });
  connection.say({ t: 'event', kind: 'channels', channels: [{ id: 7, name: 'general' }], categories: [] });
  assert.deepEqual([mira.server(id).everywhere, mira.server(id).powers], [null, null]); // from an older server, or for someone who can't change channels
  // The same with a welcome, after it was fine once.
  await until(() => mira.server(id).state === 'online');
  welcome = { ...good, members: 'nobody' };
  connection.close();
  await until(() => /unexpected/.test(mira.server(id).reason ?? '') && mira.server(id).state === 'offline', 'the reason');
  welcome = good;
  await until(() => mira.server(id).state === 'online', 'a good start');
  assert.deepEqual(mira.server(id).channels.map(({ name }) => name), ['general']);
});

test('contents of a file only count when they come as binary pieces', async () => {
  // A list with an invented length would make the app reserve gigabytes.
  const { id: serverId, connect } = await strangeServer(() => [{ t: 'welcome' }], () => ({ ok: true, size: 9, bytes: { length: 3e9 } }));
  const session = await openSession({ connection: connect(), serverId, keys: await keysForServer(newSecrets(), serverId), app: 'x' });
  const answer = await session.ask('read', { item: 'x' });
  assert.deepEqual([answer.size, 'bytes' in answer], [9, false]);
});

test('news that arrives together with the welcome isn’t lost', async () => {
  const { id: serverId, connect } = await strangeServer(() => [{ t: 'welcome' }, { t: 'event', kind: 'message', n: 1 }, { t: 'event', kind: 'message', n: 2 }]);
  const session = await openSession({ connection: connect(), serverId, keys: await keysForServer(newSecrets(), serverId), app: 'x' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const seen = [];
  session.onevent = (event) => seen.push(event.n);
  assert.deepEqual(seen, [1, 2]);
});

test('the first address that is really this server wins', async (t) => {
  const server = await testServer(t);
  const stranger = await testServer(t);
  const silent = net.createServer(() => {}).listen(0, '127.0.0.1');
  await once(silent, 'listening');
  afterwards(t, () => silent.close());
  const invite = parseInviteLink(server.link);
  const addresses = [`127.0.0.1:${silent.address().port}`, 'nowhere.invalid', stranger.addresses[0], server.addresses[0]];
  const keys = await keysForServer(newSecrets(), server.id);
  const wish = { serverId: server.id, keys, app: 'x', headStartMs: 20, timeoutMs: 3000 };
  const started = Date.now();
  const found = await dial({ ...wish, addresses, join: { code: invite.code, name: 'Mira' } });
  assert.equal(found.address, server.addresses[0]);
  assert.ok(Date.now() - started < 2000);
  found.session.close();
  // The most telling problem is reported.
  await assert.rejects(dial({ ...wish, addresses: ['nowhere.invalid', stranger.addresses[0]] }), (error) => error.code === 'wrong-server');
  await assert.rejects(dial({ ...wish, addresses: ['nowhere.invalid'] }), (error) => error.code === 'unreachable');
  await assert.rejects(dial({ ...wish, keys: await keysForServer(newSecrets(), server.id), addresses: [stranger.addresses[0], server.addresses[0]] }), (error) => error.code === 'not-a-member' && error.verified);
  await assert.rejects(dial({ ...wish, addresses: [`127.0.0.1:${silent.address().port}`], timeoutMs: 100 }), (error) => error.code === 'unreachable');
  const stop = new AbortController();
  const waiting = dial({ ...wish, addresses: [`127.0.0.1:${silent.address().port}`], signal: stop.signal });
  stop.abort();
  await assert.rejects(waiting, (error) => error.code === 'stopped');
});

test('joining: mistakes, joining twice, and new addresses for a server you know', async (t) => {
  const server = await testServer(t);
  const mira = bookFor(t);
  await assert.rejects(mira.book.join('hello'), LinkError);
  await assert.rejects(mira.book.join(server.link, ' '), (error) => error.code === 'username-not-allowed');
  await assert.rejects(bookFor(t, { name: '' }).book.join(server.link), (error) => error.code === 'name-not-allowed');
  assert.deepEqual(mira.data.servers, []);
  await mira.book.join(server.link);
  const { serverId, code } = parseInviteLink(server.link);
  // The link is used up, but Mira is a member already, so it still brings the new address.
  await mira.book.join(makeInviteLink({ serverId, code, addresses: ['new.invalid', server.addresses[0]] }));
  assert.equal(mira.book.snapshot().length, 1);
  assert.equal(mira.data.servers.length, 1);
  assert.deepEqual(mira.data.servers[0].addresses, [server.addresses[0], `new.invalid:47480`]);
  await until(() => mira.server(server.id).state === 'online');

  const link = mira.book.get(server.id);
  const invite = await link.invite({ uses: null, days: 1 });
  const tom = bookFor(t, { name: 'Tom' });
  await Promise.all([tom.book.join(invite.link), tom.book.join(invite.link)]); // a double click
  assert.equal(tom.data.servers.length, 1);
  assert.deepEqual(await bookFor(t).book.join(invite.link), { server: server.id, numbered: 'mira2' }); // another Mira
});

test('usernames on a server before 0.14.0, and in an account file from before', async (t) => {
  const server = await testServer(t);
  const owner = await person('Mira', newSecrets(), 'mira').signIn(t, { link: server.link });
  const { invite } = await owner.ask('invite.create', {});
  const link = makeInviteLink({ serverId: server.id, addresses: server.addresses, code: invite.code });
  let old = true;
  // An older server knows nothing of numbers, and a username stays forever.
  const dialOld = async ({ join, ...options }) => {
    const found = await dial({ ...options, join: join && { ...join, fit: old ? false : join.fit } });
    if (old) found.session.welcome.can = found.session.welcome.can.filter((name) => name !== 'usernames');
    return found;
  };
  const mira = bookFor(t, { dial: dialOld });
  await assert.rejects(mira.book.join(link), (error) => error.code === 'username-taken');
  assert.deepEqual(await mira.book.join(link, 'mira_two'), { server: server.id, numbered: null });
  assert.deepEqual([mira.server(server.id).usernames, mira.profile.username, mira.data.servers[0].usernameFor], [false, 'mira', null]);

  const tom = bookFor(t, { name: 'Tom', dial: dialOld });
  await tom.book.join(link);
  tom.profile.change({ username: 'thomas' });
  assert.deepEqual((await tom.book.spreadProfile()).map(({ code }) => code), ['username-fixed']);
  assert.equal(tom.server(server.id).username, 'tom');
  tom.book.close();
  // After the server's update, the new one arrives by itself. The one that was chosen only for this server stays.
  old = false;
  const later = bookFor(t, { data: structuredClone(tom.data), dial: dialOld });
  await until(() => later.server(server.id).username === 'thomas');
  mira.book.close();
  const file = structuredClone(mira.data);
  delete file.servers[0].usernameFor;
  const again = bookFor(t, { data: file, dial: dialOld });
  again.profile.change({ username: 'stella' });
  await until(() => again.server(server.id).state === 'online');
  assert.deepEqual([await again.book.spreadProfile(), again.server(server.id).username], [[], 'mira_two']);
  // A file from before, with the same username as in the profile: a change that came while the server was away still arrives.
  later.book.close();
  const before = structuredClone(later.data);
  delete before.servers[0].usernameFor;
  assert.equal(before.profile.username, 'thomas');
  const offline = bookFor(t, { data: before, dial: async () => { throw new Error('away'); } });
  offline.profile.change({ username: 'tom' });
  offline.book.close();
  const online = bookFor(t, { data: structuredClone(offline.data) });
  await until(() => online.server(server.id).username === 'tom');
});

test('leaving, and a server that no longer knows you', async (t) => {
  const server = await testServer(t);
  const mira = bookFor(t);
  await mira.book.join(server.link);
  const { link } = await mira.book.get(server.id).invite({ uses: null, days: 1 });
  const tom = bookFor(t, { name: 'Tom' });
  await tom.book.join(link);
  const other = bookFor(t, { data: structuredClone(tom.data) }); // the same account and device, a second time
  await until(() => other.server(server.id).state === 'online');
  await assert.rejects(mira.book.leave(server.id), (error) => error.code === 'owner-stays');
  await tom.book.leave(server.id);
  assert.deepEqual([tom.data.servers, tom.book.snapshot(), tom.all('removed')[0].server], [[], [], server.id]);
  await until(() => other.server(server.id).state === 'refused');
  assert.match(other.server(server.id).reason, /not a member/);
  assert.equal(other.server(server.id).retryAt, null);
  await until(() => mira.server(server.id).former.some((member) => member.name === 'Tom'));
  await other.book.forget(server.id);
  assert.deepEqual(other.data.servers, []);
  assert.throws(() => other.book.get(server.id), /no longer in your list/);
});

test('the account file: encrypted, saved in order, and never overwritten when it can’t be opened', async (t) => {
  const file = path.join(temporaryFolder(t), 'folder', 'account.vault');
  const make = (protector = filePermissionProtector()) => createVault({ file, protector });
  const vault = make();
  assert.equal(await vault.open(), null);
  const data = { secrets: newSecrets(), servers: [{ name: 'Secret club' }] };
  await Promise.all([vault.save({ ...data, step: 1 }), vault.save({ ...data, step: 2 }), vault.save({ ...data, step: 3 })]);
  assert.equal((await make().open()).step, 3);
  const text = await readFile(file, 'utf8');
  assert.ok(!text.includes('Secret club') && !text.includes(data.secrets.account));
  assert.deepEqual(await readdir(path.dirname(file)), ['account.vault']); // no leftovers

  const envelope = JSON.parse(text);
  const changed = { ...envelope, data: envelope.data.replace(/^./, (letter) => (letter === 'A' ? 'B' : 'A')) };
  for (const bad of ['', '{', '{}', JSON.stringify(changed), JSON.stringify({ ...envelope, version: 2 }), JSON.stringify({ ...envelope, nonce: 'AAAA' })]) {
    await writeFile(file, bad);
    await assert.rejects(make().open(), (error) => error instanceof VaultError && error.code === 'damaged', bad.slice(0, 40));
  }
  await writeFile(file, JSON.stringify({ ...envelope, protector: 'dpapi' }));
  await assert.rejects(make().open(), (error) => error.code === 'locked');
  const broken = make();
  await broken.open().catch(() => {});
  await broken.setAside();
  assert.equal(await broken.open(), null);
  assert.match((await readdir(path.dirname(file)))[0], /^account\.vault\.unreadable-/);

  // A folder where the file should be: saving fails with a clear message and leaves nothing behind.
  const blocked = path.join(temporaryFolder(t), 'account.vault');
  await mkdir(path.join(blocked, 'inside'), { recursive: true });
  await assert.rejects(createVault({ file: blocked, protector: filePermissionProtector() }).save(data), (error) => error.code === 'write');
  assert.deepEqual(await readdir(path.dirname(blocked)), ['account.vault']);
});

test('Windows locks the account file to your Windows account', { skip: process.platform !== 'win32' }, async (t) => {
  assert.throws(() => dpapiScript('Delete'), TypeError);
  const file = path.join(temporaryFolder(t), 'account.vault');
  await createVault({ file }).save({ hello: 'world' });
  assert.equal(JSON.parse(await readFile(file, 'utf8')).protector, 'dpapi');
  assert.deepEqual(await createVault({ file }).open(), { hello: 'world' });
});

test('a changed message has its new text everywhere: on the page, in quotes and in what is kept', async (t) => {
  const server = await testServer(t);
  const mira = bookFor(t);
  await mira.book.join(server.link);
  const link = mira.book.get(server.id);
  const [{ id: channel }] = link.channels;
  const invite = await link.invite({ uses: null, days: 7 });
  const tom = bookFor(t, { name: 'Tom' });
  await tom.book.join(invite.link);
  const other = tom.book.get(server.id);
  assert.equal(tom.server(server.id).edits, true);
  await other.open(channel);
  await link.open(channel);
  const { message: first } = await link.send(channel, nonce(), 'Helo');
  await until(() => tom.all('message').length === 1);
  await other.send(channel, nonce(), 'Hi', { reply: first.id });
  await until(() => mira.all('message').length === 2);

  const { message } = await link.edit(channel, first.id, 'Hello');
  assert.ok(message.edited > 0);
  assert.deepEqual(mira.all('changed'), [{ kind: 'changed', server: server.id, channel, message }]);
  await until(() => tom.all('changed').length === 1);
  assert.deepEqual(tom.all('changed')[0].message, message);
  for (const one of [link, other]) assert.deepEqual((await one.open(channel)).messages.map(({ text, reply }) => [text, reply?.text]), [['Hello', undefined], ['Hi', 'Hello']]);
  assert.equal(tom.server(server.id).channels[0].unread, 0); // a change isn't news, and Tom has written since
  await assert.rejects(other.edit(channel, first.id, 'No'), (error) => error.code === 'not-yours');
});

test('searching goes on until a page is full, and leaves out whom you’ve blocked', async (t) => {
  const server = await testServer(t);
  const mira = bookFor(t);
  await mira.book.join(server.link);
  const link = mira.book.get(server.id);
  const [{ id: channel }] = link.channels;
  const invite = await link.invite({ uses: null, days: 7 });
  const blocked = new Set();
  const tom = bookFor(t, { name: 'Tom', blocked: { has: (_, member) => blocked.has(member), any: () => blocked.size > 0 } });
  await tom.book.join(invite.link);
  const sent = [];
  for (const text of ['One pizza', 'Two', 'Three pizzas']) sent.push((await link.send(channel, nonce(), text)).message);
  const other = tom.book.get(server.id);
  const { found, next } = await other.search('PIZZA');
  assert.deepEqual([found.map((one) => [one.channel, one.message.text]), next], [[[channel, 'Three pizzas'], [channel, 'One pizza']], null]);
  assert.deepEqual((await other.search('pizza', { channel, before: sent[2].id })).found.map(({ message }) => message.text), ['One pizza']);
  const page = await other.around(channel, sent[1].id);
  assert.deepEqual([page.messages.length, page.more, page.later], [3, false, false]);
  assert.deepEqual((await other.newer(channel, sent[1].id)).messages.map(({ id }) => id), [sent[2].id]);
  blocked.add(link.you);
  assert.deepEqual((await other.search('pizza')).found, []);
});

test('waiting to be let in: the server is in the list, and it works by itself after a yes', async (t) => {
  const server = await testServer(t);
  const mira = bookFor(t);
  await mira.book.join(server.link);
  const link = mira.book.get(server.id);
  await link.ask('server.approval', { on: true });
  await until(() => mira.server(server.id).approval);
  const invite = await link.invite({ uses: null, days: 7 });

  const tom = bookFor(t, { name: 'Tom' });
  assert.deepEqual(await tom.book.join(invite.link), { server: server.id, numbered: null, waiting: true });
  const shown = tom.server(server.id);
  assert.deepEqual([shown.state, shown.name, shown.trouble, shown.members, shown.channels], ['waiting', 'Test server', null, [], []]);
  assert.equal(shown.reason, 'The owner or an admin has to let you in first.');
  assert.deepEqual(await until(() => mira.all('knock')[0]), { kind: 'knock', server: server.id, name: 'Tom' });
  await until(() => mira.server(server.id).waiting === 1);
  // Also after a restart.
  tom.book.close();
  const later = bookFor(t, { data: structuredClone(tom.data) });
  assert.equal(later.server(server.id).state, 'waiting');
  const [{ id: request, username, by }] = await link.applicants();
  assert.deepEqual([username, by], ['tom', link.you]);
  await link.ask('waiting.admit', { request });
  await until(() => later.server(server.id).state === 'online');
  assert.deepEqual(later.all('admitted'), [{ kind: 'admitted', server: server.id, name: 'Test server', numbered: null }]);
  assert.equal(later.data.servers[0].waiting, undefined);
  await until(() => mira.server(server.id).waiting === 0);

  // Someone else with the same username gets a number, and hears a no.
  const second = bookFor(t, { name: 'Tom' });
  await second.book.join(invite.link);
  await link.ask('waiting.admit', { request: (await link.applicants())[0].id });
  assert.equal((await until(() => second.all('admitted')[0])).numbered, 'tom2');
  const third = bookFor(t, { name: 'Lena' });
  await third.book.join(invite.link);
  await link.ask('waiting.decline', { request: (await link.applicants())[0].id });
  await until(() => third.server(server.id).state === 'refused');
  assert.equal(third.server(server.id).reason, 'The owner or an admin declined your request to join.');
  // Asking again with the link, and taking it back.
  assert.equal((await third.book.join(invite.link)).waiting, true);
  assert.equal(third.book.snapshot().length, 1);
  assert.equal(third.server(server.id).state, 'waiting');
  await third.book.forget(server.id);
  assert.deepEqual(third.data.servers, []);
  await until(async () => !(await link.applicants()).length);
});
