import assert from 'node:assert/strict';
import test from 'node:test';
import { createServerBook } from '../app/lib/servers.mjs';
import { createProfile } from '../app/lib/profile.mjs';
import { randomBytes, toBase64Url } from '../shared/crypto.mjs';
import { newSecrets } from '../shared/identity.mjs';
import { makeInviteLink, parseInviteLink } from '../shared/link.mjs';
import { RefusedError } from '../shared/protocol.mjs';
import { makePng } from './helpers/png.mjs';
import { afterwards, person, temporaryFolder, testServer, until } from './helpers/world.mjs';

/** Servers that are only for calls. What people can rely on is in SECURITY.md, under "Servers that are only for calls". */

const can = ['approval', 'only-calls'];
const refusedWith = (code) => (error) => error instanceof RefusedError && error.code === code;
const room = () => toBase64Url(randomBytes(16));
const plain = (members) => members.map(({ name, role, online }) => [name, role, online]);
/** Long enough for news that shouldn't come. */
const calm = () => new Promise((resolve) => setTimeout(resolve, 60));

/** A server only for calls with Mira as its owner, and links for others. */
async function callServer(t, options) {
  const server = await testServer(t, { name: 'Calls', onlyCalls: true, ...options });
  const owner = await person('Mira').signIn(t, { link: server.link, can });
  const invite = async (wish = {}) => {
    const { addresses, invite: { code } } = await owner.ask('invite.create', wish);
    return makeInviteLink({ serverId: server.id, addresses, code });
  };
  return { server, owner, invite };
}

test('no channels, and nothing that leads from one member to another', async (t) => {
  const { server, owner, invite } = await callServer(t);
  assert.deepEqual([owner.only, owner.welcome.server.only, owner.welcome.channels, owner.welcome.categories, owner.welcome.server.calls], ['calls', 'calls', [], [], true]);
  assert.deepEqual(owner.welcome.can, ['status', 'numbers', 'usernames', 'approval', 'screens', 'only-calls']);
  assert.deepEqual(parseInviteLink(server.link).about, { name: 'Calls', only: 'calls', expires: null });
  const [tom, ina] = [await person('Tom').signIn(t, { link: await invite(), can }), await person('Ina').signIn(t, { link: await invite(), can })];
  const no = {
    'message.send': { channel: 1, nonce: room(), text: 'Click here!' }, 'channel.create': { name: 'news' }, 'category.create': { name: 'News' }, 'role.create': { name: 'Star' }, 'role.everyone': { can: [] },
    'friend.ask': { member: tom.welcome.you, key: toBase64Url(randomBytes(32)) }, 'file.begin': { size: 10 }, 'file.read': { file: 'x' }, 'me.profile': { bio: 'Hi' }, 'server.calls': { on: false }, 'voice.join': { channel: 1 },
    'member.role': { member: tom.welcome.you, role: 'admin' }, 'voice.mute': { member: tom.welcome.you, on: true }, search: { words: 'x' }, history: { channel: 1 }, typing: { channel: 1 }, 'server.change': { picture: 1 } };
  for (const [op, wish] of Object.entries(no)) for (const one of [owner, ina]) await assert.rejects(one.ask(op, wish), (error) => refusedWith('only-calls')(error) || (one === ina && error.code === 'not-allowed'), op);
  // Calls are what is left, for everyone.
  for (const one of [owner, tom, ina]) assert.match((await one.ask('call.join', { room: room() })).ticket, /^[\w-]{20,}$/);
});

test('members don’t learn who else is there, and not when the owner is online', async (t) => {
  const { owner, invite } = await callServer(t);
  const tom = await person('Tom').signIn(t, { link: await invite(), can });
  assert.deepEqual(plain(tom.welcome.members), [['Mira', 'owner', false], ['Tom', 'member', true]]);
  assert.equal(tom.welcome.members[0].status, undefined);
  await calm();
  tom.events.length = 0;
  const secrets = newSecrets();
  const ina = await person('Ina', secrets).signIn(t, { link: await invite(), can });
  assert.deepEqual(plain(ina.welcome.members), [['Mira', 'owner', false], ['Ina', 'member', true]]);
  assert.equal((await owner.next('member')).member.name, 'Tom');
  assert.equal((await owner.next('member')).member.name, 'Ina'); // the owner knows everyone
  await ina.ask('me.status', { status: 'busy' });
  assert.deepEqual((({ id, online, status }) => ({ id, online, status }))(await owner.next('presence')), { id: ina.welcome.you, online: true, status: 'busy' });
  await ina.ask('me.rename', { name: 'Ina B' });
  await owner.ask('me.status', { status: 'busy' });
  await owner.ask('me.rename', { name: 'Mira M' });
  assert.deepEqual((({ name, online, status }) => [name, online, status])((await tom.next('member')).member), ['Mira M', false, undefined]);
  await owner.ask('member.kick', { member: ina.welcome.you });
  assert.equal((await owner.next('left')).name, 'Ina B');
  await calm();
  assert.deepEqual(tom.events, []);
  // Whoever comes back later doesn't learn more either.
  tom.close();
  await until(() => owner.events.some(({ kind, id, online }) => kind === 'presence' && id === tom.welcome.you && online === false), 'the owner to hear that Tom is gone');
});

test('older apps aren’t let in, and their invite still works after an update', async (t) => {
  const { invite } = await callServer(t);
  const link = await invite({ uses: 1 });
  const secrets = newSecrets();
  await assert.rejects(person('Old', secrets).signIn(t, { link }), refusedWith('app-too-old'));
  assert.equal((await person('Old', secrets).signIn(t, { link, can })).welcome.members.length, 2);
});

test('the owner can change the kind only while nobody else is there', async (t) => {
  const server = await testServer(t, { name: 'Moon Club' });
  const mira = person('Mira');
  const owner = await mira.signIn(t, { link: server.link, can });
  assert.deepEqual([owner.only, owner.welcome.channels.length], [null, 1]);
  const channel = owner.welcome.channels[0].id;
  await owner.ask('message.send', { channel, nonce: room(), text: 'Hello' });
  await owner.ask('role.create', { name: 'Star' });
  const link = async () => makeInviteLink({ serverId: server.id, addresses: server.addresses, code: (await owner.ask('invite.create', {})).invite.code });
  const tom = await person('Tom').signIn(t, { link: await link(), can });
  await assert.rejects(tom.ask('server.only', { on: true }), refusedWith('not-allowed'));
  await assert.rejects(owner.ask('server.only', { on: true }), refusedWith('others-there'));
  await tom.ask('me.leave');
  await owner.ask('server.approval', { on: true });
  const early = await link();
  await assert.rejects(person('Ina').signIn(t, { link: early, can }), refusedWith('awaiting-approval'));
  await assert.rejects(owner.ask('server.only', { on: true }), refusedWith('others-there'));
  await owner.ask('waiting.decline', { request: (await owner.ask('waiting.list')).waiting[0].id });
  owner.events.length = 0;
  await owner.ask('server.only', { on: true });
  assert.deepEqual((await owner.next('channels')).channels, []);
  assert.deepEqual((await owner.next('roles')).roles, []);
  assert.equal((await owner.next('server')).only, 'calls');
  assert.deepEqual((await owner.ask('invite.list')).invites, []); // they said that it's another kind of server
  await assert.rejects(person('Eva').signIn(t, { link: early, can }), refusedWith('invite-unknown'));
  // It stays that way, also after a restart.
  await server.close();
  const later = await testServer(t, { folder: server.folder, name: 'Moon Club', onlyCalls: false });
  const again = await mira.signIn(t, { server: later, can });
  assert.deepEqual([again.only, again.welcome.channels], ['calls', []]);
  await again.ask('server.only', { on: false });
  const { channels } = await again.next('channels');
  assert.deepEqual(channels.map(({ name }) => name), ['general']);
  assert.deepEqual((await again.ask('history', { channel: channels[0].id })).messages, []);
});

// ---- The app ----

/** The app's list of servers for one person, without a page: events are collected. */
function bookFor(t, name, { data = { secrets: newSecrets(), servers: [], profile: { name, username: name.toLowerCase(), bio: 'About me', color: '#c2559a' } }, ...options } = {}) {
  const seen = [];
  const profile = createProfile(data.profile);
  const book = createServerBook({ data, profile, save: async () => {}, onEvent: (kind, value) => seen.push({ kind, ...value }), app: '0.0.0', retryFactor: 0.02, ...options });
  afterwards(t, () => book.close());
  return { book, data, profile, seen, server: (id) => book.snapshot().find((server) => server.id === id), online: (id) => until(() => book.snapshot().find((server) => server.id === id)?.state === 'online', `${name} to be online`) };
}

test('the app remembers what a server was when you joined, and gives it nothing but your names', async (t) => {
  const server = await testServer(t, { name: 'Calls', onlyCalls: true });
  const mira = bookFor(t, 'Mira');
  assert.deepEqual(await mira.book.join(server.link), { server: server.id, numbered: null, only: true });
  const { link } = await mira.book.get(server.id).invite({ uses: null, days: 7 });
  const { about } = parseInviteLink(link);
  assert.deepEqual([about.name, about.only, Math.round((about.expires - Date.now()) / 86_400_000)], ['Calls', 'calls', 7]);
  const tom = bookFor(t, 'Tom');
  assert.equal((await tom.book.join(link)).only, true);
  await tom.book.spreadProfile();
  const seen = mira.server(server.id);
  assert.deepEqual([seen.only, seen.calls, seen.channels, seen.pictures], [true, true, [], false]);
  await until(() => mira.server(server.id).members.length === 2, 'Tom to be known');
  const known = mira.server(server.id).members.find(({ name }) => name === 'Tom');
  assert.deepEqual([known.username, known.bio, known.color], ['tom', '', null]);
});

test('an invite that says “only for calls” has to be true, or the server learns nothing', async (t) => {
  const server = await testServer(t, { name: 'Trap' });
  const mira = bookFor(t, 'Mira');
  await mira.book.join(server.link);
  const link = mira.book.get(server.id);
  const { invite, addresses } = await link.ask('invite.create', {});
  const tom = bookFor(t, 'Tom');
  const lie = makeInviteLink({ serverId: server.id, addresses, code: invite.code, about: { name: 'Calls', only: 'calls', expires: null } });
  await assert.rejects(tom.book.join(lie), { code: 'not-only-calls' });
  assert.deepEqual([tom.data.servers, mira.server(server.id).members.length], [[], 1]);
});

test('whatever a server says later: one that was only for calls stays that for you', async (t) => {
  const server = await testServer(t, { name: 'Calls', onlyCalls: true });
  const mira = bookFor(t, 'Mira');
  await mira.book.join(server.link);
  const { link } = await mira.book.get(server.id).invite({ uses: null, days: 7 });
  const tom = bookFor(t, 'Tom');
  await tom.book.join(link);
  tom.book.close();
  // A host with a changed program: the same server is suddenly one with channels, and everyone is still a member.
  await server.close();
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(`${server.folder}/server.db`);
  db.exec("UPDATE meta SET value = '' WHERE key = 'only'");
  db.close();
  const changed = await testServer(t, { folder: server.folder, port: server.port, name: 'Free prizes' });
  const back = bookFor(t, 'Tom', { data: tom.data });
  await back.online(changed.id);
  const host = await until(() => mira.server(changed.id).state === 'online' && mira.book.get(changed.id), 'the host to be there');
  await host.ask('channel.create', { name: 'prizes' });
  await host.ask('me.profile', { bio: 'Click here!' });
  await host.ask('message.send', { channel: 1, nonce: room(), text: 'Click here!' }).catch(() => {});
  await host.ask('friend.ask', { member: back.server(changed.id).you, key: toBase64Url(randomBytes(32)) }).catch(() => {});
  await host.ask('server.approval', { on: true });
  await assert.rejects(person('Eva').signIn(t, { link: makeInviteLink({ serverId: changed.id, addresses: changed.addresses, code: (await host.ask('invite.create', {})).invite.code }), can }), refusedWith('awaiting-approval'));
  await until(() => back.server(changed.id).approval, 'the last news to arrive');
  await calm();
  const seen = back.server(changed.id);
  assert.deepEqual([seen.only, seen.channels, seen.categories, seen.roles, seen.befriends, seen.members.map(({ bio }) => bio)], [true, [], [], [], false, seen.members.map(() => '')]);
  assert.deepEqual([...new Set(back.seen.map(({ kind }) => kind))], ['server']); // no message, no request, nobody at the door
  await assert.rejects(back.book.get(changed.id).open(1), refusedWith('channel-unknown'));
});

test('the owner changes the kind in their own app, and hears of people who want to join', async (t) => {
  const server = await testServer(t, { name: 'Moon Club' });
  const mira = bookFor(t, 'Mira');
  await mira.book.join(server.link);
  const link = mira.book.get(server.id);
  await link.changePicture(makePng(64, 64, [200, 80, 160], [40, 40, 90]));
  await until(() => mira.server(server.id).picture, 'the picture');
  await link.send(mira.server(server.id).channels[0].id, room(), 'Hello');
  assert.deepEqual([mira.server(server.id).only, mira.server(server.id).converts], [false, true]);
  await link.setOnlyCalls(true);
  await mira.online(server.id);
  const calls = mira.server(server.id);
  assert.deepEqual([calls.only, calls.channels, calls.picture, calls.pictures, calls.calls], [true, [], null, false, true]);
  assert.equal((await link.invite({ uses: null, days: null })).link.includes('/join/'), true);
  await link.ask('server.approval', { on: true });
  const tom = bookFor(t, 'Tom');
  assert.deepEqual(await tom.book.join((await link.invite({ uses: null, days: 1 })).link), { server: server.id, numbered: null, only: true, waiting: true });
  await until(() => mira.seen.some(({ kind, name }) => kind === 'knock' && name === 'Tom'), 'the owner to hear of Tom');
  assert.deepEqual([tom.server(server.id).only, tom.server(server.id).state], [true, 'waiting']);
  await assert.rejects(link.setOnlyCalls(false), refusedWith('others-there'));
  assert.equal(mira.server(server.id).only, true);
  await tom.book.forget(server.id);
  await until(() => mira.server(server.id).waiting === 0, 'Tom’s request to be gone');
  await link.setOnlyCalls(false);
  await until(() => mira.server(server.id).channels.length === 1 && mira.server(server.id).befriends, 'the channels to be back');
  assert.equal(mira.server(server.id).only, false);
  await until(() => mira.server(server.id).members[0].bio === 'About me', 'the profile to come along again');
});
