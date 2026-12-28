import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { connectWebSocket } from '../node/websocket.mjs';
import { openMailboxes } from '../server/lib/mailboxes.mjs';
import { StoreError } from '../server/lib/store.mjs';
import { toBase64Url } from '../shared/crypto.mjs';
import { isOutside, makeInviteLink, parseInviteLink } from '../shared/link.mjs';
import { MAILBOXES, MAILBOX_LIMITS, accessId, mailboxId, packLeft, unpackLeft } from '../shared/mailbox.mjs';
import { RefusedError, SOCKET_PATH } from '../shared/protocol.mjs';
import { openSession } from '../shared/session.mjs';
import { afterwards, person, temporaryFolder, testServer, until } from './helpers/world.mjs';

const refusedWith = (code) => (error) => error instanceof RefusedError && error.code === code;
const newKey = () => toBase64Url(randomBytes(32));
const newItem = () => randomBytes(16);
const text = (bytes) => toBase64Url(bytes);

/** Opens a mailbox like the app does, without Tor. */
async function visit(t, server, mailbox) {
  const connection = await connectWebSocket({ host: '127.0.0.1', port: server.port, path: SOCKET_PATH });
  afterwards(t, () => connection.close());
  const session = await openSession({ connection, serverId: server.id, mailbox, app: '0.0.0' });
  session.events = [];
  session.onevent = (event) => session.events.push(event);
  session.ended = new Promise((resolve) => { session.onclose = resolve; });
  session.put = (item, bytes, part = false) => session.sendPart(0, packLeft(part, item, bytes));
  return session;
}
/** A server that offers mailboxes, with its owner and one member. */
async function holdingServer(t, options) {
  const server = await testServer(t, options);
  const owner = await person('Mira').signIn(t, { link: server.link });
  await owner.ask('server.mailboxes', { on: true });
  const invite = async (wish = {}) => (await owner.ask('invite.create', wish)).invite.code;
  const member = await person('Tom').signIn(t, { link: makeInviteLink({ serverId: server.id, addresses: [`127.0.0.1:${server.port}`], code: await invite() }) });
  const make = async (key = newKey()) => ({ key, session: await visit(t, server, { as: 'new', key, pass: { ticket: (await member.ask('mailbox.ticket')).ticket } }) });
  return { server, owner, member, invite, make };
}

test('mailboxes are off until the owner switches them on, and nobody else can', async (t) => {
  const server = await testServer(t);
  const owner = await person('Mira').signIn(t, { link: server.link });
  assert.ok(!owner.welcome.can.includes(MAILBOXES));
  await assert.rejects(owner.ask('mailbox.ticket'), refusedWith('mailbox-off'));
  await assert.rejects(visit(t, server, { as: 'new', key: newKey(), pass: { ticket: 'x' } }), refusedWith('mailbox-off'));
  const { invite } = await owner.ask('invite.create', {});
  const tom = await person('Tom').signIn(t, { link: makeInviteLink({ serverId: server.id, addresses: [`127.0.0.1:${server.port}`], code: invite.code }) });
  await owner.ask('member.role', { member: tom.welcome.you, role: 'admin' });
  await assert.rejects(tom.ask('server.mailboxes', { on: true }), refusedWith('not-allowed'));
  await assert.rejects(owner.ask('server.mailboxes', { on: 'yes' }), refusedWith('not-understood'));
  await owner.ask('server.mailboxes', { on: true });
  const news = await tom.next('server');
  assert.ok(news.can.includes(MAILBOXES));
  assert.equal(news.name, 'Test server');
});

test('a friend leaves something, the owner gets it at once, and only they can', async (t) => {
  const { server, make } = await holdingServer(t);
  const { key, session } = await make();
  assert.equal(session.welcome.used, 0);
  const [tomKey, annKey] = [newKey(), newKey()];
  await assert.rejects(visit(t, server, { as: 'friend', key: tomKey }), refusedWith('mailbox-unknown'));
  await session.ask('friends', { accesses: [await accessId(tomKey), await accessId(annKey)] });
  const [tom, ann] = [await visit(t, server, { as: 'friend', key: tomKey }), await visit(t, server, { as: 'friend', key: annKey })];
  assert.equal(tom.welcome.used, undefined);
  assert.equal(tom.welcome.mark, session.welcome.mark);

  const [letter, piece] = [newItem(), newItem()];
  await tom.put(letter, Buffer.from('sealed letter'));
  await tom.put(piece, randomBytes(MAILBOX_LIMITS.item), true);
  await tom.put(letter, Buffer.from('sealed letter')); // again, after a lost answer
  await until(() => session.events.length === 2, 'the news');
  const { items, more } = await session.ask('list', { after: 0 });
  assert.equal(more, false);
  assert.deepEqual(items.map(({ id, access, part, size }) => ({ id, access, part, size })), [
    { id: text(letter), access: await accessId(tomKey), part: false, size: 13 }, { id: text(piece), access: await accessId(tomKey), part: true, size: MAILBOX_LIMITS.item }]);
  assert.deepEqual((await session.ask('list', { after: items[0].number })).items.length, 1);
  assert.equal(Buffer.from((await session.ask('read', { item: text(letter) })).bytes).toString(), 'sealed letter');

  // Friends can only leave things and take their own ones back.
  for (const op of ['list', 'read', 'drop', 'friends', 'end', 'history', 'mailbox.ticket', 'constructor']) await assert.rejects(tom.ask(op, { after: 0, item: text(letter), items: [text(letter)], accesses: [] }), refusedWith('not-understood'), op);
  await ann.ask('back', { items: [text(letter)] });
  assert.equal((await session.ask('list', {})).items.length, 2);
  await assert.rejects(ann.put(letter, Buffer.from('another one')), refusedWith('not-understood'));
  await tom.ask('back', { items: [text(piece)] });
  await session.ask('drop', { items: [text(letter)] });
  assert.deepEqual((await session.ask('list', {})).items, []);
  await assert.rejects(session.ask('read', { item: text(letter) }), refusedWith('letter-unknown'));
  await assert.rejects(session.put(newItem(), Buffer.from('to myself')), refusedWith('not-understood'));

  // Another mailbox can't reach into this one, not even with the same numbers.
  const other = await make();
  await tom.put(letter, Buffer.from('for the first'));
  await assert.rejects(other.session.ask('read', { item: text(letter) }), refusedWith('letter-unknown'));
  await other.session.ask('drop', { items: [text(letter)] });
  await assert.rejects(other.session.ask('friends', { accesses: [await accessId(tomKey)] }), refusedWith('not-understood'));
  assert.equal((await session.ask('list', {})).items.length, 1);

  // Whoever is removed can't leave anything any more, not even over a connection that is still open.
  await session.ask('friends', { accesses: [await accessId(annKey)] });
  assert.deepEqual((await session.ask('list', {})).items, []);
  await assert.rejects(tom.put(newItem(), Buffer.from('still here')), refusedWith('mailbox-unknown'));
  await assert.rejects(visit(t, server, { as: 'friend', key: tomKey }), refusedWith('mailbox-unknown'));
  // The wrong key opens nothing, and the owner's one is stored nowhere.
  await assert.rejects(visit(t, server, { as: 'owner', key: newKey() }), refusedWith('mailbox-unknown'));
  await assert.rejects(visit(t, server, { as: 'owner', key: await mailboxId(key) }), refusedWith('not-understood'));
  await session.ask('end');
  await assert.rejects(visit(t, server, { as: 'owner', key }), refusedWith('mailbox-unknown'));
});

test('making a mailbox needs a ticket that works once, or an invite', async (t) => {
  const { server, member, invite, make } = await holdingServer(t);
  const { ticket } = await member.ask('mailbox.ticket');
  await visit(t, server, { as: 'new', key: newKey(), pass: { ticket } });
  for (const pass of [{ ticket }, { ticket: 'abc' }, { ticket: null }, {}, null, 'x', { invite: 5 }]) await assert.rejects(visit(t, server, { as: 'new', key: newKey(), pass }), refusedWith('ticket-unknown'), JSON.stringify(pass));
  const code = await invite({ uses: 1 });
  await visit(t, server, { as: 'new', key: newKey(), pass: { invite: code } });
  await assert.rejects(visit(t, server, { as: 'new', key: newKey(), pass: { invite: code } }), refusedWith('invite-used'));
  await assert.rejects(visit(t, server, { as: 'new', key: newKey(), pass: { invite: 'nonsense' } }), refusedWith('invite-unknown'));
  // The one from before opens without a ticket.
  const { key } = await make();
  await visit(t, server, { as: 'new', key });
  for (let more = 0; more < 3; more++) await member.ask('mailbox.ticket');
  await assert.rejects(member.ask('mailbox.ticket'), refusedWith('too-fast')); // five a day
  for (const wrong of [{ as: 'admin', key }, { as: 'owner', key: 'short' }, { as: 'owner' }, {}]) await assert.rejects(visit(t, server, wrong), refusedWith('not-understood'));
});

test('nothing on the server tells whose mailbox it is', async (t) => {
  const { server, make } = await holdingServer(t);
  const { key, session } = await make();
  const friend = newKey();
  await session.ask('friends', { accesses: [await accessId(friend)] });
  await (await visit(t, server, { as: 'friend', key: friend })).put(newItem(), Buffer.from('contents'));
  await server.close();
  const files = ['mailboxes.db', 'server.db'].map((name) => readFileSync(path.join(server.folder, name)));
  for (const secret of [key, friend]) for (const file of files) assert.equal(file.includes(secret), false);
  assert.equal(files[1].includes(await mailboxId(key)), false); // the members' database doesn't know it
  assert.equal(files[0].includes(await mailboxId(key)), true);
});

test('switching mailboxes off deletes them, and deleting the server too', async (t) => {
  const { server, owner, make } = await holdingServer(t);
  const { key, session } = await make();
  const friend = newKey();
  await session.ask('friends', { accesses: [await accessId(friend)] });
  const tom = await visit(t, server, { as: 'friend', key: friend });
  await owner.ask('server.mailboxes', { on: false });
  assert.equal((await session.ended).code, 'mailbox-off');
  assert.equal((await tom.ended).code, 'mailbox-off');
  await assert.rejects(visit(t, server, { as: 'owner', key }), refusedWith('mailbox-off'));
  await owner.ask('server.mailboxes', { on: true });
  await assert.rejects(visit(t, server, { as: 'owner', key }), refusedWith('mailbox-unknown'));
  const again = await make();
  await owner.ask('server.delete', { name: 'Test server' });
  assert.equal((await again.session.ended).code, 'deleted');
  await until(() => !existsSync(path.join(server.folder, 'mailboxes.db')) && !existsSync(path.join(server.folder, 'server.db')), 'the files to go');
});

test('mailboxes stay after a restart', async (t) => {
  const folder = temporaryFolder(t);
  const { server, make } = await holdingServer(t, { folder });
  const { key, session } = await make();
  const friend = newKey();
  await session.ask('friends', { accesses: [await accessId(friend)] });
  const item = newItem();
  await (await visit(t, server, { as: 'friend', key: friend })).put(item, Buffer.from('still there'));
  await server.close();
  const next = await testServer(t, { folder, newOwnerLink: true });
  const back = await visit(t, next, { as: 'owner', key });
  assert.equal(back.welcome.mark, session.welcome.mark);
  assert.equal(Buffer.from((await back.ask('read', { item: text(item) })).bytes).toString(), 'still there');
  // The link for a new owner makes an owner, and nothing else.
  await assert.rejects(visit(t, next, { as: 'new', key: newKey(), pass: { invite: parseInviteLink(next.link).code } }), refusedWith('invite-unknown'));
});

test('limits: for one friend, one mailbox, all of them, the drive, and the time', (t) => {
  const file = path.join(temporaryFolder(t), 'mailboxes.db');
  let now = Date.UTC(2026, 0, 1);
  let free = 1e12;
  const day = 24 * 60 * 60 * 1000;
  const boxes = openMailboxes(file, { total: 60 * 1024 * 1024, spare: 1000, now: () => now, space: () => free });
  afterwards(t, () => boxes.close());
  const put = (box, access, size) => boxes.put(box, access, { item: text(newItem()), part: true, bytes: Buffer.alloc(size, 7) });
  const MB = 1024 * 1024;
  boxes.make('a');
  boxes.make('b');
  boxes.allow('a', ['a1', 'a2', 'a3']);
  boxes.allow('b', ['b1']);
  for (let count = 0; count < 25; count++) put('a', 'a1', MB);
  assert.throws(() => put('a', 'a1', 1), refusedWith('mailbox-full')); // half is the most for one friend
  for (let count = 0; count < 25; count++) put('a', 'a2', MB);
  assert.throws(() => put('a', 'a3', 1), refusedWith('mailbox-full'));
  for (let count = 0; count < 10; count++) put('b', 'b1', MB);
  assert.throws(() => put('b', 'b1', 1), refusedWith('mailbox-full')); // all together
  boxes.allow('a', ['a2', 'a3']);
  assert.equal(boxes.used('a'), 25 * MB);
  put('b', 'b1', 1);
  free = 1500;
  assert.throws(() => put('b', 'b1', 600), refusedWith('mailbox-full')); // the server's own messages still need room
  free = 1e12;
  const many = boxes.list('a', 0);
  assert.equal(many.items.length, 25);

  boxes.allow('b', ['b1', 'b2']);
  boxes.allow('b', ['b2']);
  for (let count = 0; count < MAILBOX_LIMITS.itemsEach; count++) put('b', 'b2', 1);
  assert.throws(() => put('b', 'b2', 1), refusedWith('mailbox-full'));
  const page = boxes.list('b', 0);
  assert.deepEqual([page.items.length, page.more], [MAILBOX_LIMITS.list, true]);

  now += 30 * day;
  boxes.tidy();
  assert.equal(boxes.used('a'), 25 * MB);
  boxes.visit('a');
  now += day;
  boxes.tidy();
  assert.equal(boxes.used('a'), 0); // nobody picked it up for 30 days
  now += 60 * day;
  boxes.tidy();
  assert.deepEqual([boxes.has('a'), boxes.has('b')], [true, false]); // one was visited in the last 90 days
  assert.equal(boxes.behind('b2'), null);
});

test('mailboxes from a newer version aren’t touched, and unreadable things aren’t accepted', async (t) => {
  const folder = temporaryFolder(t);
  const first = await testServer(t, { folder });
  const mira = person('Mira');
  await (await mira.signIn(t, { link: first.link })).ask('server.mailboxes', { on: true });
  await first.close();
  const file = path.join(folder, 'mailboxes.db');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA user_version = 99');
  db.close();
  assert.throws(() => openMailboxes(file), StoreError);
  // The server itself still works, only without mailboxes.
  const lines = [];
  const next = await testServer(t, { folder, log: (line) => lines.push(line) });
  const owner = await mira.signIn(t, { server: next });
  assert.ok(!owner.welcome.can.includes(MAILBOXES));
  await assert.rejects(owner.ask('mailbox.ticket'), refusedWith('mailbox-off'));
  await assert.rejects(owner.ask('server.mailboxes', { on: true }), refusedWith('not-understood'));
  assert.ok(lines.some((line) => /newer version.*offers no mailboxes/.test(line)));
  await next.close();
  assert.equal(unpackLeft(Buffer.alloc(17)), null);
  assert.equal(unpackLeft(Buffer.concat([Buffer.from([2]), Buffer.alloc(30)])), null);
  assert.equal(unpackLeft(Buffer.alloc(18 + MAILBOX_LIMITS.item)), null);
  assert.equal(unpackLeft(packLeft(true, Buffer.alloc(16), Buffer.from([5]))).part, true);
});

test('which addresses can be reached from outside', () => {
  for (const address of ['1.2.3.4', 'chat.example.org:5000', '[2001:db8::1]:5', `${'a'.repeat(56)}.onion`]) assert.equal(isOutside(address), true, address);
  for (const address of ['10.0.0.1', '192.168.1.60:47480', '100.64.1.1', '172.20.0.1', '169.254.1.1', '127.0.0.1', '224.0.0.1', 'localhost', 'box', 'box.lan', '[fd00::1]:1', '[fe80::1]:1', '[::1]:1', '[::ffff:10.0.0.1]:1', 'not an address!', null]) assert.equal(isOutside(address), false, String(address));
});
