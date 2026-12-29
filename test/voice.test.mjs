import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { dial as dialServer } from '../app/lib/dial.mjs';
import { createVault, filePermissionProtector } from '../app/lib/vault.mjs';
import { createVoice } from '../server/lib/voice.mjs';
import { MIGRATIONS, openStore } from '../server/lib/store.mjs';
import { connectWebSocket } from '../node/websocket.mjs';
import { USUAL, forEveryone, readRules } from '../shared/access.mjs';
import { makeInviteLink } from '../shared/link.mjs';
import { RefusedError, SOCKET_PATH } from '../shared/protocol.mjs';
import { openSession } from '../shared/session.mjs';
import { PAUSE, SOUND, VOICE, VOICE_LIMITS, isPiece, packVoice, unpackVoice } from '../shared/voice.mjs';
import { testApp } from './helpers/app.mjs';
import { afterwards, person, temporaryFolder, testServer, until } from './helpers/world.mjs';

/** Voice channels: who can be in one, and who hears what. */

const refusedWith = (code) => (error) => error instanceof RefusedError && error.code === code;
const codeOf = (work) => work.then(() => null, (error) => error.code);
const sound = (...bytes) => Uint8Array.of(SOUND, ...bytes);
const silent = Uint8Array.of(PAUSE);

/** A server with a voice channel, its owner, and members. */
async function serverWith(t, ...names) {
  const server = await testServer(t);
  const owner = await person('Mira').signIn(t, { link: server.link });
  const { invite, addresses } = await owner.ask('invite.create', {});
  const link = makeInviteLink({ serverId: server.id, addresses, code: invite.code });
  const members = [];
  for (const name of names) members.push(await person(name).signIn(t, { link }));
  const { channel } = await owner.ask('channel.create', { name: 'Talk', kind: 'voice' });
  return { server, owner, members, link, channel, general: owner.welcome.channels[0].id };
}
/** The connection for sound. `heard` is what comes in: [member, kind, bytes]. */
async function line(t, server, voice) {
  const connection = await connectWebSocket({ host: '127.0.0.1', port: server.port, path: SOCKET_PATH });
  afterwards(t, () => connection.close());
  const session = await openSession({ connection, serverId: server.id, voice, app: '0.0.0' });
  session.heard = [];
  session.onsound = (data) => { const { member, kind, bytes } = unpackVoice(data); session.heard.push([member, kind, [...bytes]]); };
  session.ended = new Promise((resolve) => { session.onclose = resolve; });
  return session;
}
async function join(t, server, member, channel, state = { muted: false, deaf: false }) {
  const { ticket } = await member.ask('voice.join', { channel });
  return line(t, server, { ticket, ...state });
}
/** Who is in the channel, as a member was told the last time. */
const told = (member, channel) => member.events.filter((event) => event.kind === 'voice' && event.channel === channel).at(-1)?.people;
const here = (...members) => members.map(({ welcome }) => ({ member: welcome.you, muted: false, deaf: false, silenced: false }));
const settled = async (...sessions) => { for (const session of sessions) await session.ask('ping'); };

test('pieces of sound: only what can be one', () => {
  assert.deepEqual([sound(1), silent, sound(...Array(VOICE_LIMITS.piece).fill(7))].map(isPiece), [true, true, true]);
  for (const wrong of [new Uint8Array(0), Uint8Array.of(SOUND), Uint8Array.of(PAUSE, 1), Uint8Array.of(2, 1), sound(...Array(VOICE_LIMITS.piece + 1).fill(7))]) assert.equal(isPiece(wrong), false, String(wrong).slice(0, 20));
  assert.deepEqual(unpackVoice(packVoice(70_000, sound(5, 6))), { member: 70_000, kind: SOUND, bytes: Uint8Array.of(5, 6) });
  assert.deepEqual([unpackVoice(new Uint8Array(4)), unpackVoice(new Uint8Array(6 + VOICE_LIMITS.piece))], [null, null]);
});

test('talking: everyone else in the channel hears it, and everyone who can see it knows who is there', async (t) => {
  const { server, owner, members: [tom, ina, lena], channel, general } = await serverWith(t, 'Tom', 'Ina', 'Lena');
  assert.ok(owner.welcome.can.includes(VOICE));
  const shown = (await tom.next('channels')).channels.find(({ id }) => id === channel);
  assert.deepEqual([shown.kind, shown.speaks, shown.people, shown.writes], ['voice', true, [], true]);

  const [mira, first, second] = [await join(t, server, owner, channel), await join(t, server, tom, channel), await join(t, server, ina, channel)];
  await until(() => told(lena, channel)?.length === 3, 'the news');
  assert.deepEqual(told(lena, channel), here(owner, tom, ina));
  first.sendSound(sound(1, 2, 3));
  first.sendSound(silent);
  second.sendSound(sound(9));
  await until(() => mira.heard.length === 3 && first.heard.length === 1 && second.heard.length === 2, 'the sound');
  assert.deepEqual(second.heard, [[tom.welcome.you, SOUND, [1, 2, 3]], [tom.welcome.you, PAUSE, []]]);
  assert.deepEqual(first.heard, [[ina.welcome.you, SOUND, [9]]]); // nobody hears themselves

  // Someone who signs in later sees at once who is there, and the chat of the channel works like any other.
  const { message } = await lena.ask('message.send', { channel, nonce: 'AAAAAAAAAAAAAAAAAAAAAA', text: 'Hi' });
  assert.equal(message.text, 'Hi');
  await assert.rejects(tom.ask('voice.join', { channel: general }), refusedWith('not-understood'));
  await assert.rejects(tom.ask('voice.join', { channel: 99 }), refusedWith('channel-unknown'));

  first.close();
  await until(() => told(lena, channel)?.length === 2, 'the news that Tom has left');
  assert.deepEqual(told(lena, channel), here(owner, ina));
});

test('muted and deaf: the others see it, and the server passes nothing on', async (t) => {
  const { server, owner, members: [tom], channel } = await serverWith(t, 'Tom');
  const mira = await join(t, server, owner, channel, { muted: true, deaf: false });
  const first = await join(t, server, tom, channel);
  await until(() => told(tom, channel)?.length === 2);
  assert.deepEqual(told(tom, channel)[0], { member: owner.welcome.you, muted: true, deaf: false, silenced: false });
  mira.sendSound(sound(1)); // an app that says it's muted and sends anyway
  await settled(mira, first);
  assert.deepEqual(first.heard, []);
  await mira.ask('state', { muted: false, deaf: true });
  await until(() => told(tom, channel)[0].deaf);
  mira.sendSound(sound(2));
  first.sendSound(sound(3));
  await settled(mira, first, mira);
  assert.deepEqual([first.heard, mira.heard], [[[owner.welcome.you, SOUND, [2]]], []]);
  for (const wrong of [{}, { muted: 1, deaf: false }, { muted: true }]) assert.equal(await codeOf(mira.ask('state', wrong)), 'not-understood');
  assert.equal(await codeOf(mira.ask('voice.join', { channel })), 'not-understood'); // this connection is only for sound
});

test('tickets: each works once, for the one who got it, and not for long', async (t) => {
  const { server, owner, members: [tom], channel } = await serverWith(t, 'Tom');
  const { ticket } = await tom.ask('voice.join', { channel });
  const { ticket: newer } = await tom.ask('voice.join', { channel });
  assert.equal(await codeOf(line(t, server, { ticket })), 'ticket-unknown'); // only the newest counts
  await line(t, server, { ticket: newer });
  for (const wrong of [newer, 'x', null, undefined, {}]) assert.equal(await codeOf(line(t, server, { ticket: wrong })), 'ticket-unknown');
  // Whoever has left in the meantime can't use theirs any more.
  const { ticket: last } = await tom.ask('voice.join', { channel });
  await owner.ask('member.kick', { member: tom.welcome.you });
  assert.equal(await codeOf(line(t, server, { ticket: last })), 'ticket-unknown');
});

test('one place for everyone: another channel or device takes it, and the end of the first connection too', async (t) => {
  const { server, owner, members: [tom, ina], channel } = await serverWith(t, 'Tom', 'Ina');
  const { channel: other } = await owner.ask('channel.create', { name: 'Games', kind: 'voice' });
  const first = await join(t, server, tom, channel);
  const second = await join(t, server, tom, other);
  assert.equal((await first.ended).code, 'voice-elsewhere');
  await until(() => told(ina, other)?.length === 1);
  assert.deepEqual([told(ina, channel), told(ina, other)], [[], here(tom)]);
  tom.close();
  await second.ended;
  await until(() => told(ina, other).length === 0);
});

test('rights: who can’t see the channel is out at once, and who may not talk isn’t heard', async (t) => {
  const { server, owner, members: [tom, ina], channel } = await serverWith(t, 'Tom', 'Ina');
  const [mira, first, second] = [await join(t, server, owner, channel), await join(t, server, tom, channel), await join(t, server, ina, channel)];
  const { role } = await owner.ask('role.create', { name: 'Quiet' });
  await owner.ask('channel.change', { channel, name: 'Talk', rules: { everyone: { yes: [], no: [] }, roles: [{ role, yes: [], no: ['speak'] }] } });
  await owner.ask('member.give', { member: tom.welcome.you, role, on: true });
  await until(() => told(ina, channel).find(({ member }) => member === tom.welcome.you).silenced);
  assert.equal(tom.events.filter(({ kind }) => kind === 'channels').at(-1).channels.find(({ id }) => id === channel).speaks, false);
  first.sendSound(sound(1));
  second.sendSound(sound(2));
  await settled(first, second, mira, first);
  assert.deepEqual([mira.heard, first.heard], [[[ina.welcome.you, SOUND, [2]]], [[ina.welcome.you, SOUND, [2]]]]); // listening is fine

  await owner.ask('channel.change', { channel, name: 'Talk', rules: { everyone: { yes: [], no: ['see'] }, roles: [{ role, yes: ['see'], no: [] }] } });
  assert.equal((await second.ended).code, 'channel-unknown');
  await until(() => told(tom, channel).length === 2);
  assert.equal(await codeOf(ina.ask('voice.join', { channel })), 'channel-unknown');
  await owner.ask('channel.delete', { channel });
  assert.deepEqual([(await first.ended).code, (await mira.ended).code], ['channel-unknown', 'channel-unknown']);
});

test('muting for everyone and disconnecting: for admins and a role, and it stays', async (t) => {
  const { server, owner, members: [tom, ina, lena], link, channel } = await serverWith(t, 'Tom', 'Ina', 'Lena');
  const [first, second] = [await join(t, server, tom, channel), await join(t, server, ina, channel)];
  const [toms, inas, minas] = [tom, ina, owner].map(({ welcome }) => welcome.you);
  assert.equal(await codeOf(lena.ask('voice.mute', { member: toms, on: true })), 'not-allowed');
  const { role } = await owner.ask('role.create', { name: 'Hosts', powers: ['mute'] });
  await owner.ask('member.give', { member: lena.welcome.you, role, on: true });
  assert.equal(await codeOf(lena.ask('voice.mute', { member: minas, on: true })), 'not-allowed'); // nobody the owner
  assert.equal(await codeOf(lena.ask('member.kick', { member: toms })), 'not-allowed'); // and it's no right to kick
  assert.equal(await codeOf(lena.ask('voice.mute', { member: toms, on: 'yes' })), 'not-understood');
  await lena.ask('voice.mute', { member: toms, on: true });
  await until(() => told(ina, channel).find(({ member }) => member === toms).silenced);
  first.sendSound(sound(1));
  await settled(first, second);
  assert.deepEqual(second.heard, []);
  assert.equal(ina.events.findLast(({ kind, member }) => kind === 'member' && member.id === toms).member.silenced, true);
  assert.equal(await codeOf(tom.ask('voice.mute', { member: toms, on: false })), 'not-allowed');
  // Coming back doesn't help, also not by leaving the server.
  first.close();
  const again = await join(t, server, tom, channel);
  await until(() => told(ina, channel).some(({ member, silenced }) => member === toms && silenced));
  await lena.ask('voice.mute', { member: toms, on: false });
  await until(() => told(ina, channel).every(({ silenced }) => !silenced));
  again.sendSound(sound(4));
  await until(() => second.heard.length === 1, 'the sound');

  await lena.ask('voice.disconnect', { member: inas });
  assert.equal((await second.ended).code, 'voice-removed');
  await lena.ask('voice.disconnect', { member: inas }); // nothing to do
  await until(() => told(ina, channel).length === 1);
  await owner.ask('voice.mute', { member: toms, on: true });
  await owner.ask('member.kick', { member: toms });
  assert.equal((await again.ended).code, 'removed');
  assert.ok(link);
});

test('limits: how much one can send, how many can come, and whoever is silent for too long is gone', () => {
  let time = 0;
  const [sent, closed, news] = [new Map(), [], []];
  const store = { access: () => new Map([[1, { see: true, speak: true }]]), member: () => ({ silenced: false }), channels: () => [{ id: 1, kind: 'voice' }, { id: 2, kind: 'text' }] };
  const voice = createVoice({ store, tellIn: (channel, event) => news.push(event), turnAway: (client, code) => closed.push([client.name, code]), now: () => time });
  const client = (name) => { sent.set(name, 0); return { name, phase: 'open', member: name, connection: { waiting: 0, send: () => sent.set(name, sent.get(name) + 1) } }; };
  const sit = (name) => { const [main, end] = [client(name), client(name)]; return { main, end, seat: voice.sit(end, { ticket: voice.ticket(main, 1) }) }; };
  const people = Array.from({ length: VOICE_LIMITS.people }, (_, index) => sit(index + 1));
  assert.throws(() => sit(99), refusedWith('voice-full'));
  assert.throws(() => voice.ticket(client(99), 2), refusedWith('not-understood'));
  assert.equal(voice.peopleIn(1).length, VOICE_LIMITS.people);

  const [{ seat, end }, { end: slow }] = people;
  for (let i = 0; i < 500; i++) voice.hear(seat, sound(...Array(100).fill(1)));
  assert.equal(sent.get(3), VOICE_LIMITS.burst); // more at once is left out
  time += 1000;
  slow.connection.waiting = VOICE_LIMITS.behind + 1;
  for (let i = 0; i < 500; i++) voice.hear(seat, sound(1));
  assert.deepEqual([sent.get(3), sent.get(2)], [VOICE_LIMITS.burst + VOICE_LIMITS.perSecond, VOICE_LIMITS.burst]); // nobody waits for a slow line
  time += 60_000;
  const before = sent.get(3);
  for (let i = 0; i < 100; i++) voice.hear(seat, sound(...Array(VOICE_LIMITS.piece).fill(1)));
  assert.equal(sent.get(3) - before, Math.floor(VOICE_LIMITS.bytesBurst / (VOICE_LIMITS.piece + 1)));
  assert.throws(() => voice.hear(seat, Uint8Array.of(9, 9)), refusedWith('not-understood'));

  // A ticket ends after its time, and so does a place.
  const late = client(1);
  const ticket = voice.ticket(late, 1);
  time += VOICE_LIMITS.ticketMs + 1;
  assert.throws(() => voice.sit(client(1), { ticket }), refusedWith('ticket-unknown'));
  voice.ended(end);
  assert.equal(voice.peopleIn(1).length, VOICE_LIMITS.people - 1);
  assert.deepEqual(closed, []); // the app has closed this one itself
  voice.hear(seat, sound(1)); // too late, and nobody hears it
  voice.ended(people[4].main);
  assert.deepEqual(closed, [[5, 'closing']]);
  const { length } = news;
  voice.close();
  voice.ended(people[5].end);
  assert.equal(news.length, length);
});

test('a line that is dead without a word: the others don’t see a ghost for long', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let time = 0;
  const closed = [];
  const store = { access: () => new Map([[1, { speak: true }]]), member: () => ({}), channels: () => [{ id: 1, kind: 'voice' }] };
  const voice = createVoice({ store, tellIn() {}, turnAway: (client, code) => closed.push([client.member, code]), now: () => time });
  const seats = [1, 2].map((member) => { const main = { member, phase: 'open', connection: {} }; return voice.sit({ ...main }, { ticket: voice.ticket(main, 1) }); });
  time += VOICE_LIMITS.silentMs;
  voice.asks.ping(seats[0]);
  time += 1000;
  t.mock.timers.tick(5000);
  assert.deepEqual([closed, voice.peopleIn(1).map(({ member }) => member)], [[[2, 'closing']], [1]]);
  voice.close();
});

test('data from 0.24.0: everyone may talk as usual, and channels stay for text', (t) => {
  const file = path.join(temporaryFolder(t), 'server.db');
  const old = new DatabaseSync(file);
  old.exec(`${MIGRATIONS.slice(0, 11).join('')} PRAGMA user_version = 11;
    INSERT INTO members (account, name, role, joined_at) VALUES ('mira', 'Mira', 'owner', 1), ('tom', 'Tom', 'member', 1);
    INSERT INTO channels (name, name_key, created_at, rules) VALUES ('general', 'general', 1, '${JSON.stringify(readRules({ everyone: { yes: [], no: ['write'] }, roles: [] }))}');
    INSERT INTO meta (key, value) VALUES ('everyone', '{"yes":["see"],"no":["write","files","moderate"]}');`);
  old.close();
  const store = openStore(file);
  assert.deepEqual(store.everywhere().everyone, { yes: ['see', 'speak', 'share'], no: ['write', 'files', 'moderate'] });
  assert.deepEqual([store.channels()[0].kind, store.access(2).get(1).speak, store.access(2).get(1).write], ['text', true, false]);
  store.changeEveryone(USUAL.filter((what) => what !== 'speak'));
  assert.deepEqual([store.everywhere().everyone, store.access(2).get(1).speak], [forEveryone(['see', 'write', 'files', 'share']), false]);
  // Being muted stays with someone who comes back. The owner can't be muted.
  store.silence(2, true);
  assert.equal(store.member(2).silenced, true);
  store.leave(2);
  store.join({ account: 'tom', device: 'd', name: 'Tom', code: store.createInvite({}).code });
  assert.equal(store.member(2).silenced, true);
  store.join({ account: 'tom', device: 'd', name: 'Tom', code: store.createInvite({ role: 'owner' }).code });
  assert.equal(store.member(2).silenced, false);
  store.close();
});

// ---- The app ----

/** Someone with the app who is on the server. `talk()` is what the page knows, and line() connects like the page. */
async function appOn(t, link, name, options = {}) {
  const app = await testApp(t, options);
  await app.listen();
  await app.ask('profile', { name, username: name.toLowerCase() });
  const { server } = await app.ask('join', { link });
  await until(() => (app.last('server') ?? app.last('state')?.servers[0])?.state === 'online', 'the server');
  const entry = () => app.last('server');
  return Object.assign(app, {
    server, entry,
    talk: () => app.last('talk'),
    tell: (action, data = {}) => app.ask(action, { server, ...data }),
    people: (channel) => entry()?.channels.find(({ id }) => id === channel)?.people,
    async line(path, headers = { origin: app.app.origin }) {
      const socket = new WebSocket(app.app.origin.replace('http', 'ws') + path, { headers });
      socket.binaryType = 'arraybuffer';
      socket.heard = [];
      socket.onmessage = ({ data }) => { const { member, kind, bytes } = unpackVoice(new Uint8Array(data)); socket.heard.push([member, kind, [...bytes]]); };
      const ended = new Promise((resolve) => { socket.onclose = () => resolve('closed'); });
      const opened = new Promise((resolve) => { socket.onopen = () => resolve('open'); });
      socket.onerror = () => {};
      afterwards(t, () => socket.close());
      return Object.assign(socket, { ended, state: await Promise.race([opened, ended]) });
    },
  });
}

test('the app: joining, talking, and what the page hears about it', async (t) => {
  const { owner, members: [ina], server, link, channel, general } = await serverWith(t, 'Ina');
  const tom = await appOn(t, link, 'Tom');
  const second = await join(t, server, ina, channel);
  const you = tom.entry().you;
  assert.equal(tom.entry().voice, true);
  assert.deepEqual(tom.entry().channels.map(({ voice, speaks }) => [voice, speaks]), [[false, undefined], [true, true]]);
  assert.equal((await tom.tell('voice/join', { channel: general })).code, 'not-understood');
  await until(() => tom.talk()?.talk === null);

  const { line: address } = await tom.tell('voice/join', { channel, muted: false, deaf: false });
  assert.match(address, /^\/voice\/[0-9a-f]{64}$/);
  await until(() => tom.talk().talk.state === 'on', 'the connection');
  assert.deepEqual([tom.talk().talk.channel, tom.talk().talk.server], [channel, tom.server]);
  await until(() => tom.people(channel)?.length === 2, 'both in the list');
  assert.deepEqual(tom.people(channel).map(({ member }) => member), [ina.welcome.you, you]);
  await until(() => Number.isInteger(tom.talk().talk.delay), 'the delay');

  // Nobody else gets this line: not another website, and not with another address.
  assert.equal((await tom.line(address, {})).state, 'closed');
  assert.equal((await tom.line(address, { origin: 'https://example.com' })).state, 'closed');
  assert.equal((await tom.line(`/voice/${'0'.repeat(64)}`)).state, 'closed');
  assert.equal((await tom.line('/voice/')).state, 'closed');
  const page = await tom.line(address);
  assert.equal(page.state, 'open');
  page.send(sound(1, 2));
  page.send(Uint8Array.of(9, 9)); // not a piece
  page.send('hello');
  page.send(silent);
  second.sendSound(sound(7));
  await until(() => second.heard.length === 2 && page.heard.length === 1, 'the sound');
  assert.deepEqual([second.heard, page.heard], [[[you, SOUND, [1, 2]], [you, PAUSE, []]], [[ina.welcome.you, SOUND, [7]]]]);

  // For someone who wants to know more about the connection. Its address isn't told.
  const { details, ...rest } = await tom.ask('voice/details');
  assert.deepEqual(rest, { status: 200 });
  assert.deepEqual(Object.keys(details).sort(), ['got', 'losses', 'near', 'on', 'pings', 'sent']);
  assert.ok(details.on >= 0 && details.on < 60_000);
  assert.ok(details.pings.length > 0 && details.pings.every(({ ago, ms }) => ago >= 0 && Number.isInteger(ms)));
  assert.deepEqual([details.near, details.losses], [true, 0]);
  assert.deepEqual([details.sent, details.got], [70 + 3 + 70 + 1, 70 + 4 + 2]); // what is around a piece counts too

  await tom.ask('voice/state', { muted: true, deaf: false });
  await until(() => told(ina, channel).find(({ member }) => member === you).muted);
  page.send(sound(3));
  page.send(silent); // the end of the last word may come a moment later
  await until(() => second.heard.length === 3);
  assert.deepEqual(second.heard[2], [you, PAUSE, []]);
  // You don't hear whom you've blocked.
  assert.equal((await tom.tell('block', { member: ina.welcome.you })).status, 200);
  second.sendSound(sound(8));
  await settled(second);
  await tom.ask('unblock', { id: tom.last('blocked')[0].id });
  second.sendSound(sound(9));
  await until(() => page.heard.length === 2, 'the sound after unblocking');
  assert.deepEqual(page.heard[1][2], [9]);

  // Without the page's line, nobody stays in the channel.
  page.close();
  await until(() => tom.talk().talk === null, 'the end');
  await until(() => told(ina, channel).length === 1);
  assert.equal(second.heard.length, 3);
  assert.ok(owner);
});

test('the app: whoever clicks two channels quickly is in the second one, and leaving counts while you’re still joining', async (t) => {
  const { owner, link, channel } = await serverWith(t);
  const { channel: other } = await owner.ask('channel.create', { name: 'Games', kind: 'voice' });
  let slow = 0;
  const news = [];
  const tom = await appOn(t, link, 'Tom', { desktop: { background() {}, request() {}, startup: async () => null, voice: (on) => news.push(on) }, voice: { async dial(options) { await new Promise((resolve) => setTimeout(resolve, slow)); return dialServer(options); } } });
  await until(() => tom.people(other));
  const [first, second] = await Promise.all([tom.tell('voice/join', { channel }), tom.tell('voice/join', { channel: other })]);
  assert.deepEqual([first.status, first.line, second.status], [200, null, 200]); // no message about the first one
  const page = await tom.line(second.line);
  await until(() => told(owner, other)?.length === 1);
  assert.equal((told(owner, channel) ?? []).length, 0); // he may never have arrived there
  assert.deepEqual([page.readyState, tom.talk().talk.channel, tom.talk().talk.state], [WebSocket.OPEN, other, 'on']);
  slow = 100;
  const joining = tom.tell('voice/join', { channel });
  await until(() => tom.talk().talk?.channel === channel);
  await tom.ask('voice/leave');
  const third = await joining;
  assert.deepEqual([third.status, third.line], [200, null]);
  await until(() => tom.talk().talk === null && told(owner, other).length === 0);
  assert.equal(await page.ended, 'closed');
  // The window hears whether there's a talk, and can end it while it's closed.
  assert.deepEqual([news.at(0), news.at(-1), news.every((on, i) => on !== news[i - 1])], [true, false, true]);
  slow = 0;
  await tom.line((await tom.tell('voice/join', { channel })).line);
  assert.equal(news.at(-1), true);
  tom.app.leaveVoice();
  await until(() => tom.talk().talk === null);
  assert.equal(news.at(-1), false);
});

test('the app: a page that never comes for the sound doesn’t leave you in the channel', async (t) => {
  const { owner, link, channel } = await serverWith(t);
  const tom = await appOn(t, link, 'Tom', { voice: { lineMs: 150 } });
  assert.ok((await tom.tell('voice/join', { channel })).line);
  await until(() => told(owner, channel)?.length === 1);
  await until(() => told(owner, channel).length === 0, 'the end');
  assert.equal(tom.talk().talk, null);
  const page = await tom.line((await tom.tell('voice/join', { channel })).line);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual([page.readyState, tom.talk().talk.state], [WebSocket.OPEN, 'on']);
});

test('the app: why a talk ends, and coming back after a loss', async (t) => {
  const { owner, members: [ina], server, link, channel } = await serverWith(t, 'Ina');
  const times = { ping: 20, pong: 2000, first: 1, retry: 100, giveUp: 250 };
  let dials = 0;
  let broken = null;
  const opened = [];
  const tom = await appOn(t, link, 'Tom', { voice: { times, async dial(options) {
    dials++;
    if (broken) throw broken;
    const found = await dialServer(options);
    opened.push(found.session);
    return found;
  } } });
  const { you } = tom.entry();
  const come = async () => tom.line((await tom.tell('voice/join', { channel })).line);
  let page = await come();
  opened.at(-1).close(); // the line breaks
  await until(() => tom.talk().talk.state === 'connecting');
  await until(() => tom.talk().talk.state === 'on', 'the new connection');
  assert.deepEqual([dials, page.readyState], [2, WebSocket.OPEN]);
  const { details } = await tom.ask('voice/details');
  assert.equal(details.losses, 1);
  assert.equal(details.pings.filter(({ ms }) => ms === null).length, 1);
  const second = await join(t, server, ina, channel);
  page.send(sound(5));
  await until(() => second.heard.length === 1, 'the sound over the new connection');

  // After a while, it's over.
  broken = new Error('No way');
  opened.at(-1).close();
  await until(() => tom.talk().talk === null, 'giving up');
  assert.match(tom.talk().reason, /connection to the voice channel was lost/);
  assert.equal(await page.ended, 'closed');
  broken = null;

  page = await come();
  await owner.ask('voice.disconnect', { member: you });
  await until(() => tom.talk().talk === null);
  assert.equal(tom.talk().reason, 'You were disconnected from the voice channel.');
  await page.ended;
  // Leaving yourself needs no reason.
  page = await come();
  await tom.ask('voice/leave');
  await until(() => tom.talk().talk === null);
  assert.equal(tom.talk().reason, null);
  assert.deepEqual(await tom.ask('voice/details'), { status: 200, details: null });
  await page.ended;

  // The whole server is away for a moment: first the connection for messages comes back, then you.
  page = await come();
  const before = dials;
  await owner.ask('member.kick', { member: you });
  await until(() => tom.talk().talk === null && tom.entry().state === 'refused', 'the kick');
  assert.equal(dials, before);
  assert.match(tom.talk().reason, /kicked/);
});

test('the app: how you talk and hear is kept, and strange values aren’t', async (t) => {
  const { members: [ina], link } = await serverWith(t, 'Ina');
  const file = path.join(temporaryFolder(t), 'account.vault');
  const vault = () => createVault({ file, protector: filePermissionProtector() });
  const tom = await appOn(t, link, 'Tom', { vault: vault() });
  const usual = { input: null, output: null, inputVolume: 100, outputVolume: 100, gate: null, echo: true, noise: 'strong', boost: true, louder: false, deafScreens: false, screen: { height: 1080, rate: 30, sound: false, place: null } };
  assert.deepEqual(tom.last('state').voice, usual);
  const wish = { input: 'Microphone (USB)', output: 'Headphones', inputVolume: 150, outputVolume: 80, gate: -45, echo: false, noise: 'light', boost: false, louder: true, deafScreens: true, screen: { height: 720, rate: 60, sound: true, place: { x: 0.25, y: 1 } } };
  assert.deepEqual((await tom.ask('voice/settings', wish)).voice, { ...usual, ...wish });
  assert.deepEqual((await tom.ask('voice/settings', { input: 5, inputVolume: 900, gate: 3, noise: 'x', boost: 'x', louder: 'x', more: 1, screen: { height: 4000, sound: 1 } })).voice, { ...usual, ...wish, screen: usual.screen, input: null, inputVolume: 100, gate: null, noise: 'strong', boost: true, louder: false });
  for (const place of [{ x: -0.1, y: 0 }, { x: 0, y: 1.1 }, { x: '0', y: 0 }, { x: NaN, y: 0 }, { x: 0.5 }, [0, 0], 'left', 1]) assert.equal((await tom.ask('voice/settings', { screen: { place } })).voice.screen.place, null, JSON.stringify(place));
  assert.deepEqual((await tom.ask('voice/settings', { screen: { place: { x: 0, y: 0.5, z: 1 } } })).voice.screen.place, { x: 0, y: 0.5 });
  for (const [rate, kept] of [[15, 15], [60, 60], [30, 30], [240, 30], ['15', 30]]) assert.equal((await tom.ask('voice/settings', { screen: { height: 1080, rate, sound: false } })).voice.screen.rate, kept);
  // Until 0.25.0, noise was taken out or not.
  assert.equal((await tom.ask('voice/settings', { noise: false })).voice.noise, 'off');
  assert.equal((await tom.ask('voice/settings', { noise: true })).voice.noise, 'strong');
  const member = ina.welcome.you;
  for (const volume of [150, 400, 40]) assert.equal((await tom.tell('voice/volume', { member, volume })).status, 200);
  await until(() => tom.entry().volumes[member] === 40);
  for (const volume of [401, -1, 1.5, '5', null]) assert.equal((await tom.tell('voice/volume', { member, volume })).status, 400);
  // The sound of their screen has one of its own, up to 200%.
  assert.equal((await tom.tell('voice/volume', { member, volume: 90, screen: true })).status, 200);
  for (const volume of [201, 400, -1]) assert.equal((await tom.tell('voice/volume', { member, volume, screen: true })).status, 400);
  await until(() => tom.entry().screenVolumes[member] === 90);
  assert.equal(tom.entry().volumes[member], 40);
  await tom.app.close();
  const again = await testApp(t, { vault: vault() });
  await again.listen();
  await until(() => again.last('server')?.state === 'online');
  assert.deepEqual([again.last('server').volumes, again.last('server').screenVolumes], [{ [member]: 40 }, { [member]: 90 }]);
  assert.equal(again.last('state').voice.outputVolume, 80);
  await again.ask('voice/volume', { server: tom.server, member, volume: 100 });
  await until(() => !Object.keys(again.last('server').volumes).length);
  assert.deepEqual(again.last('server').screenVolumes, { [member]: 90 });
  await again.ask('voice/volume', { server: tom.server, member, volume: 100, screen: true });
  await until(() => !Object.keys(again.last('server').screenVolumes).length);
});
