import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { connectWebSocket } from '../node/websocket.mjs';
import { Allowance, Allowances, Counter, addressKey } from '../server/lib/limits.mjs';
import { localAddresses, startServer, withNumbers } from '../server/lib/server.mjs';
import { MIGRATIONS, StoreError, openStore } from '../server/lib/store.mjs';
import { randomBytes, toBase64Url } from '../shared/crypto.mjs';
import { keysForServer, newSecrets } from '../shared/identity.mjs';
import { makeInviteLink, parseInviteLink } from '../shared/link.mjs';
import { RefusedError, SOCKET_PATH, memberNumber } from '../shared/protocol.mjs';
import { SessionError, openSession } from '../shared/session.mjs';
import { afterwards, person, temporaryFolder, testServer, until } from './helpers/world.mjs';

const nonce = () => toBase64Url(randomBytes(16));
const refusedWith = (code) => (error) => error instanceof RefusedError && error.code === code;

/** A server with Mira as its owner, and a link for others. */
async function serverWithOwner(t, options) {
  const server = await testServer(t, options);
  const mira = person('Mira');
  const owner = await mira.signIn(t, { link: server.link });
  const invite = async (wish = {}) => {
    const answer = await owner.ask('invite.create', wish);
    return makeInviteLink({ serverId: server.id, addresses: answer.addresses, code: answer.invite.code });
  };
  return { server, mira, owner, invite, general: owner.welcome.channels[0].id };
}

test('the first person becomes the owner, others join with an invite, and they chat', async (t) => {
  const { owner, invite, general } = await serverWithOwner(t);
  assert.equal(owner.welcome.server.name, 'Test server');
  assert.deepEqual(owner.welcome.members.map(({ name, role, online }) => ({ name, role, online })), [{ name: 'Mira', role: 'owner', online: true }]);
  assert.deepEqual(owner.welcome.channels, [{ id: general, name: 'general', kind: 'text', topic: '', category: null, limited: false, writes: true, attaches: true, moderates: true, rules: { everyone: { yes: [], no: [] }, roles: [] }, read: 0, unread: 0 }]);

  await owner.ask('message.send', { channel: general, nonce: nonce(), text: 'Is anyone here?' });
  const joao = await person('João').signIn(t, { link: await invite() });
  const joined = await owner.next('member');
  assert.equal(joined.member.name, 'João');
  assert.equal(joined.member.online, true);
  assert.equal(joao.welcome.channels[0].unread, 0); // written before he joined

  const { message } = await joao.ask('message.send', { channel: general, nonce: nonce(), text: ' Hello 🌙\r\nhow are you?' });
  assert.equal(message.text, ' Hello 🌙\nhow are you?');
  assert.equal(message.from, joao.welcome.you);
  const event = await owner.next('message');
  assert.deepEqual(event.message, message);
  assert.equal(event.channel, general);
  assert.deepEqual(joao.events.filter((entry) => entry.kind === 'message'), []); // the answer was enough

  const history = await joao.ask('history', { channel: general });
  assert.deepEqual(history.messages.map((entry) => entry.text), ['Is anyone here?', ' Hello 🌙\nhow are you?']);
  assert.equal(history.more, false);

  joao.close();
  assert.deepEqual(await owner.next('presence'), { t: 'event', kind: 'presence', id: joao.welcome.you, online: false });
});

test('messages and accounts are still there after a restart', async (t) => {
  const { server, mira, owner, invite, general } = await serverWithOwner(t);
  const tom = person('Tom');
  const first = await tom.signIn(t, { link: await invite() });
  await owner.ask('message.send', { channel: general, nonce: nonce(), text: 'Remember this' });
  await first.next('message');
  await server.close();
  assert.ok(refusedWith('closing')(await first.ended));

  const again = await testServer(t, { folder: server.folder, name: null });
  assert.equal(again.link, null); // there is an owner already
  assert.equal(again.id, server.id);
  assert.equal(again.name, 'Test server');
  const session = await tom.signIn(t, { server: again });
  assert.equal(session.welcome.channels[0].unread, 1);
  const { messages } = await session.ask('history', { channel: general });
  assert.deepEqual(messages.map((message) => message.text), ['Remember this']);
  assert.deepEqual(await session.ask('read', { channel: general, message: messages[0].id }).then((answer) => answer.read), messages[0].id);
  session.close();
  assert.equal((await tom.signIn(t, { server: again })).welcome.channels[0].unread, 0);
  assert.equal((await mira.signIn(t, { server: again })).welcome.members.find((member) => member.name === 'Mira').role, 'owner');
});

test('invites: single use, unknown, revoked, expired', async (t) => {
  const { server, owner, invite } = await serverWithOwner(t);
  await assert.rejects(person('Eve').signIn(t, { link: server.link }), refusedWith('invite-used'));
  const single = await invite({ uses: 1 });
  await person('Ana').signIn(t, { link: single });
  await assert.rejects(person('Bea').signIn(t, { link: single }), refusedWith('invite-used'));
  const { code: _, ...parts } = parseInviteLink(single);
  await assert.rejects(person('Bea').signIn(t, { link: makeInviteLink({ ...parts, code: nonce() }) }), refusedWith('invite-unknown'));
  const open = await invite();
  const [listed] = (await owner.ask('invite.list')).invites;
  assert.equal(listed.by, owner.welcome.you);
  assert.equal('code' in listed || 'code_hash' in listed, false);
  await owner.ask('invite.revoke', { invite: listed.id });
  await assert.rejects(person('Bea').signIn(t, { link: open }), refusedWith('invite-unknown'));
  for (const wrong of [{ uses: 0 }, { uses: 1001 }, { uses: '1' }, { days: 0 }, { days: 366 }, { days: 1.5 }]) {
    await assert.rejects(owner.ask('invite.create', wrong), refusedWith('not-understood'));
  }
});

test('names are checked by the server, and several people can have the same one', async (t) => {
  const { owner, invite } = await serverWithOwner(t);
  const link = await invite();
  for (const name of ['', 'x', 'a\u202Eb', 'Tom @mira', 7]) await assert.rejects(person(name).signIn(t, { link }), refusedWith('name-not-allowed'));
  const tom = await person('Tom').signIn(t, { link });
  await assert.rejects(tom.ask('me.rename', { name: 'x' }), refusedWith('name-not-allowed'));
  assert.equal((await tom.ask('me.rename', { name: ' Tommy ' })).name, 'Tommy');
  await owner.next('member');
  assert.equal((await owner.next('member')).member.name, 'Tommy');
  assert.equal((await tom.ask('me.rename', { name: 'Mira' })).name, 'Mira');
  assert.equal((await owner.next('member')).member.name, 'Mira');
});

test('usernames: one person each, with a number where it is taken', async (t) => {
  const { owner, invite, general } = await serverWithOwner(t);
  assert.equal(owner.welcome.members[0].username, null); // joined without one, as before 0.3.0
  const link = await invite();
  const tom = person('Tom', newSecrets(), 'tom');
  const session = await tom.signIn(t, { link });
  assert.deepEqual([(await owner.next('member')).member.username, session.welcome.members.at(-1).username], ['tom', 'tom']);
  assert.deepEqual((await session.ask('me.username', { username: 'TOM' })).username, 'tom'); // the same one again changes nothing

  // Taken, or looking like someone else's: nobody gets in, and the invite isn't used up by trying.
  const single = await invite({ uses: 1 });
  for (const username of ['tom', 'TOM', 't.o.m', 't_0_m']) await assert.rejects(person('Tom', newSecrets(), username).signIn(t, { link: single }), refusedWith('username-taken'), username);
  for (const username of ['', 'x', 'to m', 'tóm']) await assert.rejects(person('Tom', newSecrets(), username).signIn(t, { link: single }), refusedWith('username-not-allowed'), username);
  await assert.rejects(person('Eve', newSecrets(), 'tom').signIn(t, { link: single.replace(/.$/, (end) => (end === 'A' ? 'Q' : 'A')) }), (error) => error.code !== 'username-taken'); // without an invite, nobody learns who is here
  const twin = await person('Tom', newSecrets(), 'T.o.m').signIn(t, { link: single, fit: true });
  assert.deepEqual(twin.welcome.members.map(({ name, username }) => [name, username]), [['Mira', null], ['Tom', 'tom'], ['Tom', 't.o.m2']]);
  const third = await person('Tom', newSecrets(), 'tom').signIn(t, { link, fit: true });
  assert.equal(third.welcome.members.at(-1).username, 'tom3'); // tom2 looks like t.o.m2

  // Members from before usernames existed get theirs later.
  await assert.rejects(owner.ask('me.username', { username: 'Tom' }), refusedWith('username-taken'));
  await assert.rejects(owner.ask('me.username', { username: 7 }), refusedWith('username-not-allowed'));
  assert.equal((await owner.ask('me.username', { username: 'mira' })).username, 'mira');
  assert.deepEqual([(await twin.next('member')).member.username, (await twin.next('member')).member.username], ['tom3', 'mira']);

  // Everyone can change it, and hears of it. Nobody else gets the old one, so nobody can pose as them.
  await owner.next('member');
  await owner.next('member');
  assert.equal((await session.ask('me.username', { username: 'luna' })).username, 'luna');
  assert.equal((await owner.next('member')).member.username, 'luna');
  for (const username of ['tom', 't_om']) await assert.rejects(person('Eve', newSecrets(), username).signIn(t, { link }), refusedWith('username-taken'));
  await assert.rejects(twin.ask('me.username', { username: 'tom' }), refusedWith('username-taken'));
  await assert.rejects(session.ask('me.username', { username: 'sol' }), refusedWith('username-wait')); // once a day, but back is always possible
  assert.deepEqual((await owner.ask('member.past', { member: session.welcome.you })).usernames.map(({ username }) => username), ['tom']);
  assert.equal((await session.ask('me.username', { username: 'tom' })).username, 'tom');
  assert.equal((await owner.next('member')).member.username, 'tom');
  await session.ask('me.username', { username: 'tom', fit: true }); // nothing new, so nobody is told
  assert.deepEqual(owner.events.filter(({ kind }) => kind === 'member'), []);

  // After leaving, it stays reserved, and whoever comes back has it again.
  await session.ask('message.send', { channel: general, nonce: nonce(), text: 'bye' });
  await session.ask('me.leave');
  assert.equal((await owner.next('left')).username, 'tom');
  assert.deepEqual((await owner.ask('history', { channel: general })).former.map(({ name, username }) => [name, username]), [['Tom', 'tom']]);
  for (const username of ['tom', 'luna']) await assert.rejects(person('Eve', newSecrets(), username).signIn(t, { link }), refusedWith('username-taken'));
  const back = await person('Thomas', tom.secrets, 'thomas').signIn(t, { link });
  const { name, username } = back.welcome.members.find(({ id }) => id === back.welcome.you);
  assert.deepEqual([name, username], ['Thomas', 'tom']);
});

test('changing a username: once a day, and the last five stay reserved', (t) => {
  let time = 1_000_000;
  const file = path.join(temporaryFolder(t), 'server.db');
  const old = new DatabaseSync(file);
  old.exec(`${MIGRATIONS[0]} ${MIGRATIONS[1]} PRAGMA user_version = 2;
    INSERT INTO members (account, name, name_key, role, joined_at) VALUES ('a', 'Mira', 'mira', 'owner', 1), ('b', 'Tom', 'tom', 'member', 2);`);
  old.close();
  const store = openStore(file, { now: () => time });
  afterwards(t, () => store.close());
  const [mira, tom] = store.members();
  const earlier = () => store.past(mira.id).usernames.map(({ username }) => username);
  const nextDay = () => { time += 24 * 3600_000; };
  store.chooseUsername(mira.id, 'mira');
  store.chooseUsername(mira.id, 'mira_1'); // the first change needs no waiting
  store.chooseUsername(mira.id, 'mi.ral'); // it looks the same, so it's no change that others could notice
  assert.deepEqual(earlier(), ['mira']);
  time += 23 * 3600_000;
  assert.throws(() => store.chooseUsername(mira.id, 'mira2'), refusedWith('username-wait'));
  assert.equal(store.member(mira.id).username, 'mi.ral');
  nextDay();
  for (const username of ['mira2', 'mira3', 'mira4', 'mira5', 'mira6']) { store.chooseUsername(mira.id, username); nextDay(); }
  assert.deepEqual(earlier(), ['mira5', 'mira4', 'mira3', 'mira2', 'mi.ral']);
  assert.throws(() => store.chooseUsername(tom.id, 'mira2'), refusedWith('username-taken'));
  store.chooseUsername(tom.id, 'mira'); // the oldest one is free again
  assert.throws(() => store.chooseUsername(mira.id, 'mira'), refusedWith('username-taken'));
  assert.equal(store.chooseUsername(mira.id, 'mira', { fit: true }), 'mira2'); // one of the earlier ones, and nobody else's
  assert.deepEqual(earlier(), ['mira6', 'mira5', 'mira4', 'mira3', 'mi.ral']);
});

test('server data from 0.2.0: everyone is still there, without a username, and names may repeat', (t) => {
  const file = path.join(temporaryFolder(t), 'server.db');
  const old = new DatabaseSync(file);
  old.exec(`${MIGRATIONS[0]} ${MIGRATIONS[1]} PRAGMA user_version = 2;
    INSERT INTO members (account, name, name_key, role, joined_at) VALUES ('a', 'Mira', 'mira', 'owner', 1), ('b', 'Tom', 'tom', 'member', 2);
    INSERT INTO members (account, name, joined_at, left_at) VALUES ('c', 'Ana', 3, 4);`);
  old.close();
  const store = openStore(file);
  afterwards(t, () => store.close());
  assert.deepEqual(store.members().map(({ name, username, role }) => [name, username, role]), [['Mira', null, 'owner'], ['Tom', null, 'member']]);
  const [mira, tom] = store.members();
  store.rename(tom.id, 'Mira');
  store.chooseUsername(mira.id, 'mira');
  assert.throws(() => store.chooseUsername(tom.id, 'm_i_ra'), refusedWith('username-taken'));
  store.chooseUsername(tom.id, 'tom');
  assert.deepEqual(store.members().map(({ name, username }) => [name, username]), [['Mira', 'mira'], ['Mira', 'tom']]);
  // Everyone gets an ID, those who left too, and nobody pretends to know how they came here.
  const numbers = [1, 2, 3].map((id) => store.member(id).number);
  assert.ok(numbers.every((number) => memberNumber(number)) && new Set(numbers).size === 3, String(numbers));
  assert.deepEqual(store.past(3), { names: [], usernames: [], banned: false, invited: null });
  assert.deepEqual(store.past(tom.id).names.map(({ name }) => name), ['Tom']);
});

test('an ID for everyone: it stays, whatever name someone takes, and is another one on every server', async (t) => {
  const { server, owner, invite } = await serverWithOwner(t);
  const two = await serverWithOwner(t);
  const tom = person('Tom', newSecrets(), 'tom');
  const numberOf = (session, id = session.welcome.you) => session.welcome.members.find((member) => member.id === id).number;
  const first = await tom.signIn(t, { link: await invite() });
  const number = numberOf(first);
  assert.equal(memberNumber(number), number);
  assert.equal((await owner.next('member')).member.number, number);
  assert.notEqual(numberOf(owner), number);
  assert.notEqual(numberOf(await tom.signIn(t, { link: await two.invite() })), number);

  await first.ask('me.rename', { name: 'Somebody else' });
  assert.deepEqual([(await owner.next('member')).member].map((member) => [member.name, member.number]), [['Somebody else', number]]);
  await first.ask('me.leave');
  assert.equal((await owner.next('left')).number, number);
  const back = await person('Third name', tom.secrets, 'third').signIn(t, { link: await invite() });
  assert.equal(numberOf(back), number);
  assert.deepEqual([0, 99_999, 1_000_000, 123456.5, '482917', null, undefined].map(memberNumber), Array(7).fill(null));
});

test('someone’s past: earlier names, who invited them and who else came that way, only for admins', async (t) => {
  const { owner, invite, general } = await serverWithOwner(t);
  const link = await invite();
  const [tom, eva] = [person('Tom', newSecrets(), 'tom'), person('Eva', newSecrets(), 'eva')];
  const first = await tom.signIn(t, { link });
  const other = await eva.signIn(t, { link });
  const past = (member) => owner.ask('member.past', { member }).then(({ names, banned, invited }) => ({ names: names.map(({ name }) => name), banned, by: invited?.by?.name ?? null, others: invited?.others.map(({ name, banned: out }) => [name, out]) ?? null }));
  const [t1, e1] = [first.welcome.you, other.welcome.you];
  assert.deepEqual(await past(t1), { names: [], banned: false, by: 'Mira', others: [['Eva', false]] });
  assert.deepEqual(await past(owner.welcome.you), { names: [], banned: false, by: null, others: [] }); // came with the host's own link
  await assert.rejects(first.ask('member.past', { member: e1 }), refusedWith('not-allowed'));
  for (const member of [undefined, 0, 'x', 999]) await assert.rejects(owner.ask('member.past', { member }), refusedWith('member-unknown'));

  // The newest one comes first. A name that someone takes again isn't an earlier one.
  for (const name of ['Tim', 'Timo', 'Tom']) { await first.ask('me.rename', { name }); await new Promise((resolve) => setTimeout(resolve, 3)); }
  assert.deepEqual((await past(t1)).names, ['Timo', 'Tim']);

  // Whoever leaves quickly can still be banned, and can't come back with another link or name.
  await other.ask('message.send', { channel: general, nonce: nonce(), text: 'Something nasty' });
  await other.ask('me.leave');
  await owner.next('left');
  await assert.rejects(owner.ask('member.kick', { member: e1 }), refusedWith('member-unknown'));
  await owner.ask('member.ban', { member: e1, messages: true });
  assert.equal((await owner.ask('history', { channel: general })).messages.length, 0);
  assert.equal((await past(e1)).banned, true);
  assert.deepEqual((await past(t1)).others, [['Eva', true]]);
  const { banned } = await owner.ask('ban.list');
  assert.deepEqual(banned.map(({ name, number }) => [name, memberNumber(number) !== null]), [['Eva', true]]);
  const again = await invite();
  await assert.rejects(person('Evelyn', eva.secrets, 'evelyn').signIn(t, { link: again }), refusedWith('banned'));
  await owner.ask('ban.lift', { member: e1 });
  const back = await person('Evelyn', eva.secrets, 'evelyn').signIn(t, { link: again });
  assert.deepEqual(await past(back.welcome.you), { names: ['Eva'], banned: false, by: 'Mira', others: [] }); // with another link this time
});

test('earlier names don’t pile up', (t) => {
  let time = 1;
  const store = openStore(':memory:', { now: () => time++ });
  afterwards(t, () => store.close());
  const { code } = store.createInvite({});
  const id = store.join({ account: 'a', device: 'b', name: 'Name 0', code });
  for (let i = 1; i <= 50; i++) store.rename(id, `Name ${i}`);
  const { names } = store.past(id);
  assert.deepEqual([names.length, names[0].name, names.at(-1).name], [20, 'Name 49', 'Name 30']);
});

test('strangers, other devices and wrong servers are turned away', async (t) => {
  const { server, mira } = await serverWithOwner(t);
  await assert.rejects(person('Eve').signIn(t, { server }), refusedWith('not-a-member'));
  // The right account on a device that was never approved.
  await assert.rejects(person('Mira', { ...mira.secrets, device: newSecrets().device }).signIn(t, { server }), refusedWith('device-not-approved'));
  // Another server at the address from the invite: the app stops before it says who you are.
  const other = await testServer(t);
  await assert.rejects(mira.signIn(t, { server: { id: server.id, port: other.port } }), (error) => error instanceof SessionError && error.code === 'wrong-server');
});

test('someone in between can’t pass messages on: the proof covers the certificate', async (t) => {
  const { server, mira } = await serverWithOwner(t);
  const sent = [];
  const connection = await connectWebSocket({ host: '127.0.0.1', port: server.port, path: SOCKET_PATH });
  t.after(() => connection.close());
  // What the app sees when another program shows its own certificate and passes everything on.
  const between = { send(text) { sent.push(JSON.parse(text)); connection.send(text); }, close() { connection.close(); }, fingerprint: toBase64Url(randomBytes(32)) };
  connection.onmessage = (text) => between.onmessage(text);
  await assert.rejects(openSession({ connection: between, serverId: server.id, keys: await keysForServer(mira.secrets, server.id), app: 'x', join: { code: nonce(), name: 'Mira' } }), (error) => error.code === 'wrong-server');
  assert.deepEqual(sent.map((message) => message.t), ['hello']); // no account, no invite code
});

test('a sign-in can’t be used a second time', async (t) => {
  const { server, mira } = await serverWithOwner(t);
  const dial = async () => {
    const connection = await connectWebSocket({ host: '127.0.0.1', port: server.port, path: SOCKET_PATH });
    t.after(() => connection.close());
    return connection;
  };
  const connection = await dial();
  let signIn;
  const spy = { send(text) { if (text.includes('"sign-in"')) signIn = text; connection.send(text); }, close() { connection.close(); }, fingerprint: connection.fingerprint };
  connection.onmessage = (text) => spy.onmessage(text);
  await openSession({ connection: spy, serverId: server.id, keys: await keysForServer(mira.secrets, server.id), app: 'x' });
  const second = await dial();
  const answers = [];
  second.onmessage = (text) => answers.push(JSON.parse(text));
  second.send(JSON.stringify({ t: 'hello', protocol: [1, 1], app: 'x', nonce: JSON.parse(signIn).proof.slice(0, 43).replace(/.$/, 'A') }));
  await until(() => answers.length === 1);
  second.send(signIn);
  await until(() => answers.length === 2);
  assert.deepEqual(answers[1], { t: 'refused', code: 'not-understood' });
});

test('versions: a clear answer when there is no common protocol', async (t) => {
  const { server } = await serverWithOwner(t);
  const ask = async (text) => {
    const connection = await connectWebSocket({ host: '127.0.0.1', port: server.port, path: SOCKET_PATH });
    return new Promise((resolve) => { connection.onmessage = (answer) => { connection.close(); resolve(JSON.parse(answer)); }; connection.send(text); });
  };
  const hello = (protocol) => JSON.stringify({ t: 'hello', protocol, app: '9', nonce: toBase64Url(randomBytes(32)), somethingNew: true });
  assert.equal((await ask(hello([7, 9]))).code, 'app-too-new');
  assert.equal((await ask(hello([1, 9]))).protocol, 1);
  for (const bad of ['{}', 'x', '{"t":"sign-in"}', '{"t":"ask","id":1,"op":"history"}', '{"t":"hello","protocol":[1,1],"nonce":"short"}']) {
    assert.equal((await ask(bad)).code, 'not-understood', bad);
  }
});

test('the same message sent twice appears once', async (t) => {
  const { owner, invite, general } = await serverWithOwner(t);
  const tom = await person('Tom').signIn(t, { link: await invite() });
  const same = nonce();
  const [first, second] = await Promise.all([1, 2].map(() => tom.ask('message.send', { channel: general, nonce: same, text: 'once' })));
  assert.deepEqual(first.message, second.message);
  await tom.ask('message.send', { channel: general, nonce: nonce(), text: 'after' });
  await until(() => owner.events.filter((event) => event.kind === 'message').length >= 2);
  assert.deepEqual(owner.events.filter((event) => event.kind === 'message').map((event) => event.message.text), ['once', 'after']);
});

test('channels: only the owner and admins change them', async (t) => {
  const { owner, invite, general } = await serverWithOwner(t);
  const tom = await person('Tom').signIn(t, { link: await invite() });
  for (const [op, data] of [['server.change', { name: 'x' }], ['server.delete', { name: 'Test server' }], ['channel.create', { name: 'x' }], ['channel.change', { channel: general, name: 'x' }], ['channel.delete', { channel: general }], ['invite.create', {}], ['invite.list', {}], ['invite.revoke', { invite: 1 }]]) {
    await assert.rejects(tom.ask(op, data), refusedWith('not-allowed'), op);
  }
  await assert.rejects(owner.ask('channel.delete', { channel: general }), refusedWith('channel-last'));
  const { channel: id } = await owner.ask('channel.create', { name: 'music', topic: 'What are you listening to?' });
  assert.deepEqual((await tom.next('channels')).channels.map((channel) => channel.name), ['general', 'music']);
  await assert.rejects(owner.ask('channel.create', { name: 'Music' }), refusedWith('channel-name-taken'));
  await assert.rejects(owner.ask('channel.create', { name: '' }), refusedWith('channel-name'));
  await owner.ask('channel.change', { channel: id, name: 'songs' });
  assert.deepEqual((await tom.next('channels')).channels[1], { id, name: 'songs', kind: 'text', topic: '', category: null, limited: false, writes: true, attaches: true, moderates: false });
  await tom.ask('message.send', { channel: id, nonce: nonce(), text: 'la la' });
  await owner.ask('channel.delete', { channel: id });
  await assert.rejects(tom.ask('history', { channel: id }), refusedWith('channel-unknown'));
  await assert.rejects(tom.ask('message.send', { channel: id, nonce: nonce(), text: 'la' }), refusedWith('channel-unknown'));
});

test('a new name for the server reaches everyone, and stays when it starts again with the same options', async (t) => {
  const { server, owner, invite } = await serverWithOwner(t);
  const tom = await person('Tom').signIn(t, { link: await invite() });
  for (const bad of ['', '   ', 'x'.repeat(41), 'a\u0007b', 5, undefined]) await assert.rejects(owner.ask('server.change', { name: bad }), refusedWith('server-name'), String(bad));
  await owner.ask('server.change', { name: '  Moon   Club ' });
  assert.equal((await tom.next('server')).name, 'Moon Club');
  assert.equal((await owner.next('server')).name, 'Moon Club');
  const ana = await person('Ana').signIn(t, { link: await invite() });
  assert.equal(ana.welcome.server.name, 'Moon Club');
  // An admin may do it too.
  await owner.ask('member.role', { member: tom.welcome.you, role: 'admin' });
  await tom.ask('server.change', { name: 'Star Club' });
  await server.close();
  // Hosts use the same start options every time. Only another name there counts.
  for (const [option, name] of [['Test server', 'Star Club'], [null, 'Star Club'], ['Sun Club', 'Sun Club'], [null, 'Sun Club'], ['Test server', 'Test server']]) {
    const again = await testServer(t, { folder: server.folder, name: option });
    assert.equal(again.name, name);
    await again.close();
  }
});

test('deleting the server: only the owner, only with its name, and then everything is gone', async (t) => {
  const { server, owner, invite, general } = await serverWithOwner(t);
  const [tom, ana] = [await person('Tom').signIn(t, { link: await invite() }), await person('Ana').signIn(t, { link: await invite() })];
  await owner.ask('member.role', { member: tom.welcome.you, role: 'admin' });
  await tom.ask('message.send', { channel: general, nonce: nonce(), text: 'Hi!' });
  for (const other of [tom, ana]) await assert.rejects(other.ask('server.delete', { name: 'Test server' }), refusedWith('not-allowed'));
  for (const name of ['test server', '', undefined]) await assert.rejects(owner.ask('server.delete', { name }), refusedWith('server-name-differs'));
  assert.equal(existsSync(path.join(server.folder, 'deleted')), false);
  writeFileSync(path.join(server.folder, 'notes.txt'), 'not the server’s');

  assert.equal((await owner.ask('server.delete', { name: 'Test server' })).ok, true);
  for (const one of [owner, tom, ana]) assert.deepEqual((({ code, verified }) => [code, verified])(await one.ended), ['deleted', true]);
  await server.deleted;
  assert.deepEqual(readdirSync(server.folder), ['notes.txt']);

  // The same folder can hold a new server. It has nothing to do with the old one.
  const next = await testServer(t, { folder: server.folder });
  assert.notEqual(next.id, server.id);
  const mira = await person('Mira').signIn(t, { link: next.link });
  assert.deepEqual([mira.welcome.members.length, mira.welcome.channels.length], [1, 1]);
  await next.close();

  // Stopped in the middle of erasing: the next start finishes it.
  writeFileSync(path.join(server.folder, 'deleted'), '');
  const last = await testServer(t, { folder: server.folder });
  assert.notEqual(last.id, next.id);
  assert.ok(last.link);
  assert.equal(existsSync(path.join(server.folder, 'deleted')), false);
});

test('requests between members: passed on only to the one they are for, and only with an answer', async (t) => {
  const { owner, mira, server, invite } = await serverWithOwner(t);
  const can = ['friends'];
  const [joao, tina, old] = [person('João'), person('Tina'), person('Old')];
  const [a, b, c] = [await joao.signIn(t, { link: await invite(), can }), await tina.signIn(t, { link: await invite(), can }), await old.signIn(t, { link: await invite() })];
  const [key, box] = [toBase64Url(randomBytes(32)), toBase64Url(randomBytes(64))];
  const ask = (from, to, wish = {}) => from.ask('friend.ask', { member: to.welcome.you, key, ...wish });
  const friendNews = (one) => one.next('friend').then(({ t: type, kind, ...news }) => news);
  assert.deepEqual(a.welcome.can, ['friends', 'edits', 'search', 'levels', 'leaders', 'voice', 'status', 'numbers', 'usernames', 'approval', 'screens', 'only-calls']);

  await ask(a, b);
  assert.deepEqual(await friendNews(b), { step: 'ask', member: a.welcome.you, key });
  await assert.rejects(c.ask('friend.answer', { member: a.welcome.you, box }), refusedWith('request-unknown')); // it wasn't for them
  await b.ask('friend.answer', { member: a.welcome.you, box });
  assert.deepEqual(await friendNews(a), { step: 'code', member: b.welcome.you, box });
  await assert.rejects(b.ask('friend.answer', { member: a.welcome.you, box }), refusedWith('request-unknown')); // once
  // Whoever can't find the other one says so, and only once.
  await c.ask('friend.stop', { member: a.welcome.you });
  await a.ask('friend.stop', { member: b.welcome.you });
  await a.ask('friend.stop', { member: b.welcome.you });
  assert.deepEqual(await friendNews(b), { step: 'stop', member: a.welcome.you });
  assert.deepEqual([a, b].flatMap((one) => one.events.filter(({ kind }) => kind === 'friend')), []);

  await assert.rejects(ask(a, c), refusedWith('friends-not-possible'));
  await assert.rejects(ask(a, a), refusedWith('not-understood'));
  await assert.rejects(ask(a, b, { member: 99 }), refusedWith('member-unknown'));
  await assert.rejects(ask(a, b, { key: 'short' }), refusedWith('not-understood'));
  await assert.rejects(b.ask('friend.answer', { member: a.welcome.you, box: 'short' }), refusedWith('not-understood'));

  await ask(a, b);
  await a.ask('friend.stop', { member: b.welcome.you });
  assert.deepEqual([(await friendNews(b)).step, (await friendNews(b)).step], ['ask', 'stop']);
  await ask(b, a);
  await a.ask('friend.answer', { member: b.welcome.you, box: null });
  assert.equal((await friendNews(b)).step, 'no');
  // After a no, anyone may ask again.
  await ask(b, a);
  assert.deepEqual([(await friendNews(a)).step, (await friendNews(a)).step], ['ask', 'ask']);
  await a.ask('friend.answer', { member: b.welcome.you, box: null });
  assert.equal((await friendNews(b)).step, 'no');

  await ask(a, b);
  b.close();
  assert.deepEqual(await friendNews(a), { step: 'stop', member: b.welcome.you });
  await assert.rejects(ask(a, b), refusedWith('member-offline'));
  const again = await tina.signIn(t, { server, can });
  await ask(a, again);
  await ask(a, again);
  await assert.rejects(ask(a, again), refusedWith('too-fast'));
  assert.deepEqual([owner, c].flatMap((one) => one.events.filter(({ kind }) => kind === 'friend')), []);
  assert.ok(mira);
});

test('a status: the others see it, and whoever looks offline isn’t given away', async (t) => {
  const { server, invite, general } = await serverWithOwner(t);
  const can = ['friends'];
  const [joao, tina] = [person('João'), person('Tina')];
  const first = await joao.signIn(t, { link: await invite(), can });
  const other = await tina.signIn(t, { link: await invite(), can });
  assert.equal(first.welcome.can.includes('status'), true);
  const id = first.welcome.you;
  const seen = (session) => { const { online, status } = session.welcome.members.find((member) => member.id === id); return [online, status]; };
  const news = (rest) => ({ t: 'event', kind: 'presence', id, ...rest });
  assert.deepEqual([first.welcome.status, ...seen(other)], ['online', true, 'online']);
  for (const status of ['away', 'busy', 'online']) {
    await first.ask('me.status', { status });
    assert.deepEqual(await other.next('presence'), news({ online: true, status }));
  }
  for (const status of [undefined, null, 1, 'offline', 'toString']) await assert.rejects(first.ask('me.status', { status }), refusedWith('not-understood'));

  // Nothing gives someone away who looks offline: no typing, no answer to a request, and other news says offline too.
  await first.ask('me.status', { status: 'hidden' });
  assert.deepEqual(await other.next('presence'), news({ online: false }));
  await first.ask('typing', { channel: general });
  await assert.rejects(other.ask('friend.ask', { member: id, key: toBase64Url(randomBytes(32)) }), refusedWith('member-offline'));
  await first.ask('me.rename', { name: 'João P' });
  const { member } = await other.next('member');
  assert.deepEqual([member.online, member.status], [false, undefined]);
  await first.ask('message.send', { channel: general, nonce: nonce(), text: 'Still here' }); // and messages work as always
  assert.equal((await other.next('message')).message.text, 'Still here');

  // Coming and going isn't told either. The app says the status when it signs in, so nobody sees "online" for a moment.
  first.close();
  await first.ended;
  const again = await joao.signIn(t, { server, can, status: 'hidden' });
  assert.equal(again.welcome.status, 'hidden');
  assert.deepEqual(seen(await person('Late').signIn(t, { link: await invite() })), [false, undefined]);
  assert.deepEqual(other.events.filter(({ kind, id: who }) => ['typing', 'presence'].includes(kind) && (who === id || kind === 'typing')), []);
  await again.ask('me.status', { status: 'away' });
  assert.deepEqual(await other.next('presence'), news({ online: true, status: 'away' }));

  // The server doesn't keep it: whoever comes back without one is simply online. That's also how older apps sign in.
  again.close();
  assert.deepEqual(await other.next('presence'), news({ online: false }));
  const third = await joao.signIn(t, { server, status: undefined });
  assert.equal(third.welcome.status, 'online');
  assert.deepEqual(await other.next('presence'), news({ online: true, status: 'online' }));
  // Too many changes at once are refused.
  await assert.rejects(async () => { for (let i = 0; i < 20; i++) await third.ask('me.status', { status: i % 2 ? 'busy' : 'away' }); }, refusedWith('too-fast'));
});

test('leaving: messages stay, and coming back needs an invite', async (t) => {
  const { server, owner, invite, general } = await serverWithOwner(t);
  const tom = person('Tom');
  const first = await tom.signIn(t, { link: await invite() });
  const second = await tom.signIn(t, { server });
  await first.ask('message.send', { channel: general, nonce: nonce(), text: 'bye' });
  await first.ask('me.leave');
  assert.equal((await owner.next('left')).name, 'Tom');
  assert.ok(refusedWith('not-a-member')(await second.ended));
  await first.ended;
  await assert.rejects(tom.signIn(t, { server }), refusedWith('not-a-member'));
  const { messages, former } = await owner.ask('history', { channel: general });
  assert.deepEqual(former, [{ id: messages[0].from, name: 'Tom', username: null, number: first.welcome.members.find(({ id }) => id === first.welcome.you).number }]);
  await assert.rejects(owner.ask('me.leave'), refusedWith('owner-stays'));

  const link = await invite();
  const other = await person('Tom').signIn(t, { link });
  assert.notEqual(other.welcome.you, first.welcome.you);
  const back = await person('Tom B', tom.secrets).signIn(t, { link });
  assert.equal(back.welcome.you, first.welcome.you); // the same account, so the old messages are theirs again
});

test('a new owner link moves ownership, and the old owner becomes an admin', async (t) => {
  const { server, mira, owner, invite } = await serverWithOwner(t);
  const tom = person('Tom');
  await tom.signIn(t, { link: await invite() });
  await server.close();
  await owner.ended;
  const again = await testServer(t, { folder: server.folder, newOwnerLink: true });
  const session = await tom.signIn(t, { link: again.link });
  assert.deepEqual(session.welcome.members.map(({ name, role }) => [name, role]), [['Mira', 'admin'], ['Tom', 'owner']]);
  assert.ok((await (await mira.signIn(t, { server: again })).ask('invite.create')).invite.code); // an admin still can
});

test('too much at once is slowed down, and silence is cut off', async (t) => {
  const { owner, general } = await serverWithOwner(t);
  const results = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => owner.ask('message.send', { channel: general, nonce: nonce(), text: `spam ${i}` })));
  const sent = results.filter((result) => result.status === 'fulfilled').length;
  assert.ok(sent >= 10 && sent <= 12, `${sent} went through`);
  assert.ok(results.filter((result) => result.status === 'rejected').every((result) => result.reason.code === 'too-fast'));
  await assert.rejects(owner.ask('nonsense'), refusedWith('not-understood'));
  await assert.rejects(owner.ask('constructor'), refusedWith('not-understood'));
  await assert.rejects(owner.ask('history', { channel: general, limit: 5000 }), refusedWith('not-understood'));
});

test('limits', () => {
  let time = 0;
  const allowance = new Allowance(3, 1, () => time);
  assert.deepEqual([1, 2, 3, 4].map(() => allowance.take()), [true, true, true, false]);
  time = 1500;
  assert.deepEqual([allowance.take(), allowance.take()], [true, false]);
  const many = new Allowances(1, 1, () => time);
  assert.deepEqual([many.take('a'), many.take('a'), many.take('b')], [true, false, true]);
  const counter = new Counter(2);
  assert.deepEqual([counter.add('a'), counter.add('a'), counter.add('a'), counter.add('b')], [true, true, false, true]);
  counter.remove('a');
  assert.equal(counter.add('a'), true);
  assert.equal(addressKey('::ffff:10.0.0.5'), '10.0.0.5');
  assert.equal(addressKey('2001:DB8:0:7::1'), addressKey('2001:db8:0:7:ffff:1:2:3'));
  assert.notEqual(addressKey('2001:db8:0:7::1'), addressKey('2001:db8:0:8::1'));
  assert.equal(addressKey('fe80::1%eth0'), 'fe80:0:0:0');
  assert.deepEqual(localAddresses({ a: [{ address: '127.0.0.1', internal: true, family: 'IPv4' }, { address: '192.168.1.5', internal: false, family: 'IPv4' }], b: [{ address: '169.254.1.1', internal: false, family: 'IPv4' }, { address: 'fe80::1', internal: false, family: 'IPv6' }] }), ['192.168.1.5']);
});

test('the data folder: one server at a time, and no silent new start without the key', async (t) => {
  const server = await testServer(t);
  await assert.rejects(startServer({ folder: server.folder, port: 0, local: true }), (error) => error instanceof StoreError && /already running/.test(error.message));
  await assert.rejects(startServer({ folder: temporaryFolder(t), port: server.port, local: true }), /already in use/);
  await server.close();
  const file = path.join(server.folder, 'server-key.json');
  const key = readFileSync(file);
  writeFileSync(file, 'damaged');
  await assert.rejects(startServer({ folder: server.folder, port: 0, local: true }), /damaged/);
  rmSync(file);
  await assert.rejects(startServer({ folder: server.folder, port: 0, local: true }), /missing/);
  assert.equal(existsSync(file), false);
  writeFileSync(file, key);
  assert.equal((await testServer(t, { folder: server.folder })).id, server.id);
});

test('the store: pages of history, expired invites, a full server, newer data', (t) => {
  let time = 1_000_000;
  const store = openStore(':memory:', { now: () => time, maxMembers: 2 });
  const join = (name, code) => store.join({ account: `account ${name}`, device: `device ${name}`, name, code });
  const owner = join('Mira', store.createInvite({ role: 'owner', uses: 1 }).code);
  const [{ id: channel }] = store.channels();
  for (let i = 1; i <= 25; i++) store.addMessage(owner, channel, `n${i}`, `text ${i}`);
  const last = store.history(channel, null, 10);
  assert.deepEqual([last.messages[0].text, last.messages.at(-1).text, last.more], ['text 16', 'text 25', true]);
  const middle = store.history(channel, last.messages[0].id, 10);
  assert.deepEqual([middle.messages[0].text, middle.messages.at(-1).text, middle.more], ['text 6', 'text 15', true]);
  const start = store.history(channel, middle.messages[0].id, 10);
  assert.deepEqual([start.messages[0].text, start.messages.length, start.more], ['text 1', 5, false]);

  const invite = store.createInvite({ memberId: owner, lifetimeMs: 1000 });
  time += 1000;
  assert.throws(() => join('Late', invite.code), refusedWith('invite-expired'));
  assert.deepEqual(store.invites(), []);
  const open = store.createInvite({ memberId: owner });
  const tom = join('Tom', open.code);
  assert.throws(() => join('Third', open.code), refusedWith('server-full'));
  assert.equal(store.unreadIn(tom, channel).unread, 0);
  for (let i = 0; i < 150; i++) store.addMessage(owner, channel, `m${i}`, 'x');
  assert.equal(store.unreadIn(tom, channel).unread, 100); // counted up to 100, shown as 99+
  assert.equal(store.unreadIn(owner, channel).unread, 0); // your own messages are never unread
  const top = store.markRead(tom, channel, 9999);
  assert.equal(store.markRead(tom, channel, 1), top); // never back
  assert.equal(store.unreadIn(tom, channel).unread, 0);
  assert.throws(() => { for (let i = 0; i < 60; i++) store.createInvite({ memberId: owner }); }, refusedWith('invite-limit'));
  store.close();

  const file = path.join(temporaryFolder(t), 'server.db');
  openStore(file).close();
  assert.equal(readFileSync(file).includes('general'), true);
  const bytes = readFileSync(file);
  bytes.writeUInt32BE(99, 60); // the version number in the file
  writeFileSync(file, bytes);
  assert.throws(() => openStore(file), /newer version/);
  writeFileSync(file, 'not a database, but long enough to be looked at '.repeat(20));
  assert.throws(() => openStore(file), StoreError);
});

test('what a new server starts with: two categories with a channel each, and only once', (t) => {
  const file = path.join(temporaryFolder(t), 'server.db');
  const look = (store) => store.categories().map((category) => [category.name, store.channels().filter((channel) => channel.category === category.id).map(({ name, kind }) => [name, kind])]);
  const store = openStore(file);
  assert.deepEqual(look(store), [['Text Channels', [['general', 'text']]], ['Voice Channels', [['Lounge', 'voice']]]]);
  assert.equal(store.channels().length, 2); // and none beside them
  // It's only a start: whatever the owner makes of it stays, also when the server starts again.
  const [text, voice] = store.categories();
  store.deleteChannel(store.channels()[1].id);
  store.deleteCategory(voice.id);
  store.changeCategory(text.id, { name: 'Chat' });
  store.close();
  const again = openStore(file);
  assert.deepEqual(look(again), [['Chat', [['general', 'text']]]]);
  // Without channels, because it was only for calls, it begins anew.
  again.setOnlyCalls(true);
  again.close();
  const third = openStore(file);
  afterwards(t, () => third.close());
  assert.deepEqual([third.channels(), third.categories()], [[], []]);
  third.setOnlyCalls(false);
  assert.deepEqual(look(third), [['Text Channels', [['general', 'text']]], ['Voice Channels', [['Lounge', 'voice']]]]);
});

test('the server program: owner link, clear errors, clean stop', async (t) => {
  const main = fileURLToPath(new URL('../server/main.mjs', import.meta.url));
  const run = (...options) => {
    const child = spawn(process.execPath, [main, ...options], { stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => child.kill());
    const output = { text: '', code: once(child, 'exit').then(([code]) => code), child };
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output.text += chunk; });
    return output;
  };
  const folder = temporaryFolder(t);
  const server = run('--local', '--port', '0', '--data', folder, '--name', 'Friends');
  const link = (await until(() => /caelislux:\S+(?=\s)/.exec(server.text), 'the owner link'))[0];
  assert.match(server.text, /"Friends"/);
  const mira = person('Mira');
  assert.equal((await mira.signIn(t, { link })).welcome.server.name, 'Friends');
  server.child.kill();
  await server.code;

  // When the owner deletes the server, the program ends without an error.
  const again = run('--local', '--port', '0', '--data', folder, '--new-owner-link');
  const owner = await mira.signIn(t, { link: (await until(() => /caelislux:\S+(?=\s)/.exec(again.text), 'the new owner link'))[0] });
  await owner.ask('server.delete', { name: 'Friends' });
  assert.equal(await again.code, 0);
  assert.match(again.text, /The owner deleted this server/);
  assert.deepEqual(readdirSync(folder), []);

  const wrong = [run('--port', 'x'), run('--name', ''), run('--address', 'http://x'), run('--unknown')];
  assert.deepEqual(await Promise.all(wrong.map((output) => output.code)), [1, 1, 1, 1]);
  const help = run('--help');
  assert.equal(await help.code, 0);
  assert.match(help.text, /--new-owner-link/);
});

test('invites have the present number of a name too', async () => {
  const find = async (host, { family }) => {
    assert.equal(family, 4);
    if (host === 'gone.example.org') throw new Error('ENOTFOUND');
    return { address: host === 'me.example.org' ? '127.0.0.1' : '203.0.113.7' };
  };
  assert.deepEqual(await withNumbers(['home.duckdns.org:47480', 'gone.example.org:5000', 'me.example.org:1', '192.168.1.201:47480', '[2001:db8::1]:47480'], find),
    ['home.duckdns.org:47480', '203.0.113.7:47480', 'gone.example.org:5000', 'me.example.org:1', '192.168.1.201:47480', '[2001:db8::1]:47480']);
  assert.deepEqual(await withNumbers(['home.duckdns.org:47480', '203.0.113.7:47480'], find), ['home.duckdns.org:47480', '203.0.113.7:47480']);
  assert.equal((await withNumbers(Array.from({ length: 6 }, (_, index) => `h${index}.org:47480`), async (host) => ({ address: `203.0.113.${host[1]}` }))).length, 8);
});
