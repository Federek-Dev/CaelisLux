import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createVault, filePermissionProtector } from '../app/lib/vault.mjs';
import { checkDatabase, createBackupReader, createUnpacker, readAbout, serverPlace, writeBackup } from '../node/backup.mjs';
import { testApp } from './helpers/app.mjs';
import { FAST, befriend, createFakeTorNetwork, friendly, mailboxServer, testTor } from './helpers/friends.mjs';
import { HOSTING_PORTS, afterwards, temporaryFolder, until } from './helpers/world.mjs';

const MB = 1024 ** 2;
const PASSWORD = 'a long enough password';

/** Reads a backup in pieces of `step` bytes. Resolves to what was in it: name -> bytes. */
async function readAll(bytes, { password = PASSWORD, step = 700_000 } = {}) {
  const found = {};
  const reader = createBackupReader({ password, onFile(name) { const parts = []; return { write: (part) => parts.push(Buffer.from(part)), end() { found[name] = Buffer.concat(parts); } }; } });
  for (let at = 0; at < bytes.length; at += step) await reader.push(bytes.subarray(at, at + step));
  await reader.end();
  return found;
}

test('a backup says which version made it, and only a newer one can’t be used', () => {
  const read = (app, version) => readAbout({ kept: new Map([['about.json', Buffer.from(JSON.stringify({ app, made: 1, kind: 'app' }))]]) }, version);
  for (const [app, version] of [['0.28.0', '1.0.0-pre.1'], ['1.0.0-pre.1', '1.0.0-pre.1'], ['1.0.0-pre.1', '1.0.0-pre.2'], ['1.0.0-pre.2', '1.0.0-pre.2.1'], ['1.0.0-pre.2.1', '1.0.0-pre.2'], ['1.0.0-pre.3', '1.0.0'], ['1.0.4', '1.0.0'], ['0.9.0', '0.10.0']]) assert.equal(read(app, version).app, app, `${app} in ${version}`);
  for (const [app, version] of [['1.0.0-pre.2', '1.0.0-pre.1'], ['1.0.0-pre.2.1', '1.0.0-pre.1'], ['1.0.0', '1.0.0-pre.9'], ['1.0.0-pre.1', '0.28.0'], ['0.29.0', '0.28.5']]) assert.throws(() => read(app, version), { code: 'newer' }, `${app} in ${version}`);
  for (const app of ['1.0', '1.0.0-beta.1', '', 1, null]) assert.throws(() => read(app, '1.0.0'), { code: 'damaged' }, String(app));
});

test('a backup file gives back exactly what went in, and only with the right password', async (t) => {
  const folder = temporaryFolder(t);
  const big = randomBytes(2 * MB + 5);
  writeFileSync(path.join(folder, 'big'), big);
  writeFileSync(path.join(folder, 'empty'), '');
  const file = path.join(folder, 'one.caelisbackup');
  const seen = [];
  await writeBackup({ file, password: PASSWORD, onProgress: (done) => seen.push(done), entries: [{ name: 'about.json', bytes: Buffer.from('{}') }, { name: 'big', file: path.join(folder, 'big') },
    { name: 'gone', file: path.join(folder, 'gone'), optional: true }, { name: 'empty', file: path.join(folder, 'empty') }] });
  assert.ok(seen.at(-1) >= 2 * big.length);
  const bytes = readFileSync(file);
  for (const step of [1000, MB + 16, bytes.length]) {
    const found = await readAll(bytes, { step });
    assert.deepEqual(Object.keys(found), ['about.json', 'big', 'empty']);
    assert.ok(found.big.equals(big) && found.empty.length === 0);
  }
  assert.equal(bytes.includes(big.subarray(0, 32)), false);
  await assert.rejects(readAll(bytes, { password: `${PASSWORD}!` }), { code: 'password' });

  // Changed, cut off, longer, or pieces in another order.
  const changed = (work) => { const copy = Buffer.from(bytes); return work(copy) ?? copy; };
  const piece = MB + 16;
  await assert.rejects(readAll(changed((copy) => { copy[piece + 100] ^= 1; })), { code: 'damaged' });
  for (const length of [33 + piece, 33 + 2 * piece, bytes.length - 1]) await assert.rejects(readAll(bytes.subarray(0, length)), /damaged/);
  await assert.rejects(readAll(Buffer.concat([bytes, Buffer.from('x')])), { code: 'damaged' });
  await assert.rejects(readAll(changed((copy) => Buffer.concat([copy.subarray(0, 33 + piece), copy.subarray(33 + 2 * piece), copy.subarray(33 + piece, 33 + 2 * piece)]))), { code: 'damaged' });
  await assert.rejects(readAll(changed((copy) => { copy[16] = 2; })), { code: 'newer' });
  await assert.rejects(readAll(big), /isn’t a backup/);
  await assert.rejects(readAll(Buffer.from('short')), /isn’t a backup/);

  // Whoever cancels it has nothing half-finished on the drive.
  const stop = new AbortController();
  const other = path.join(folder, 'two.caelisbackup');
  await assert.rejects(writeBackup({ file: other, password: PASSWORD, signal: stop.signal, onProgress: () => stop.abort(), entries: [{ name: 'big', file: path.join(folder, 'big') }] }), { code: 'cancelled' });
  assert.deepEqual(readdirSync(folder).sort(), ['big', 'empty', 'one.caelisbackup']);
});

test('a prepared backup can’t write to other places or bring commands along', async (t) => {
  const folder = temporaryFolder(t);
  for (const name of ['server/../../x', 'server/files/aa/../../x', `server/files/ab/${'c'.repeat(64)}`, 'server/files/aa', 'C:/x', '/x', 'server/server.db-wal', 'constructor', '__proto__']) {
    assert.equal(serverPlace(name), null, name);
    assert.throws(() => createUnpacker({ folder, place: serverPlace, memory: { 'about.json': 10 } }).onFile(name, 1), { code: 'damaged' }, name);
  }
  assert.equal(serverPlace(`server/files/ab/ab${'c'.repeat(62)}`), `server/files/ab/ab${'c'.repeat(62)}`);
  const unpacker = createUnpacker({ folder, place: serverPlace, memory: { 'about.json': 10 } });
  assert.throws(() => unpacker.onFile('about.json', 11), { code: 'damaged' });
  unpacker.onFile('server/server.db', 1).end();
  assert.throws(() => unpacker.onFile('server/server.db', 1), { code: 'damaged' }); // nothing comes twice
  assert.deepEqual(readdirSync(folder), ['server']);

  const make = (name, sql) => { const file = path.join(folder, name); const db = new DatabaseSync(file); db.exec(`CREATE TABLE a (x TEXT); ${sql}`); db.close(); return file; };
  checkDatabase(make('fine.db', 'CREATE INDEX i ON a (x)'), 0);
  assert.throws(() => checkDatabase(make('newer.db', 'PRAGMA user_version = 3'), 2), { code: 'newer' });
  for (const [name, sql] of [['trigger', 'CREATE TRIGGER t AFTER INSERT ON a BEGIN DELETE FROM a; END'], ['view', 'CREATE VIEW v AS SELECT 1'], ['virtual', 'CREATE VIRTUAL TABLE v USING fts5(x)']]) assert.throws(() => checkDatabase(make(`${name}.db`, sql)), { code: 'damaged' }, name);
  writeFileSync(path.join(folder, 'text.db'), 'This is no database at all, only some text that is long enough.'.repeat(20));
  assert.throws(() => checkDatabase(path.join(folder, 'text.db')), { code: 'damaged' });
});

/** The app on one PC, with everything in a folder of its own. `open()` starts it, also again after `app.close()`. */
async function pc(t, { network, more = {} } = {}) {
  const folder = temporaryFolder(t);
  const me = { folder, downloads: path.join(temporaryFolder(t), 'Downloads'), tor: network && await testTor(t, { network }) };
  const vault = () => createVault({ file: path.join(folder, 'account.vault'), protector: filePermissionProtector() });
  me.open = async () => {
    Object.assign(me, await testApp(t, { vault: vault(), data: folder, downloads: me.downloads, look: path.join(folder, 'look'), book: { retryFactor: 0.05 },
      ...network && { friends: { folder: path.join(folder, 'private'), tor: me.tor, times: FAST, publishing: { publishTimeoutMs: 3000, settleMs: 200 }, mailboxes: { outside: () => true } } },
      hosting: { folder: path.join(folder, 'server'), firewall: { supported: false }, trial: { router: { address: '127.0.0.1', port: 9 }, ports: HOSTING_PORTS } }, ...more }));
    await me.listen();
    await until(() => me.last('state')?.ready);
    return me;
  };
  me.send = async (action, bytes) => {
    const response = await fetch(`${me.app.origin}/api/${action}`, { method: 'POST', headers: { ...me.headers(), 'Content-Type': 'application/octet-stream' }, body: bytes });
    return { status: response.status, ...await response.json() };
  };
  /** Gives a backup to the app like the page does. Stops at the first problem, which is the answer then. */
  me.restore = async (bytes, password = PASSWORD) => {
    let answer = await me.ask('restore/begin', { password, size: bytes.length });
    for (let at = 0; answer.status === 200 && at < bytes.length; at += 3 * MB) answer = await me.send('restore/piece', bytes.subarray(at, at + 3 * MB));
    return answer.status === 200 ? me.ask('restore/check') : answer;
  };
  /** Puts the backup in place. What the page heard before doesn't count any more. */
  me.finish = async () => {
    me.events.length = 0;
    assert.deepEqual(await me.ask('restore/finish'), { status: 200, problem: null });
    return until(() => me.last('state'), 'the new state');
  };
  me.backup = async (wish = {}) => {
    const { status, name, error, code } = await me.ask('backup/make', { password: PASSWORD, server: false, key: 'k', ...wish });
    return status === 200 ? readFileSync(path.join(me.downloads, name)) : { status, error, code };
  };
  me.asides = () => readdirSync(folder).filter((name) => name.startsWith('before-restore-'));
  return me.open();
}

test('an account moves to another PC with its friends, chats, files and themes', async (t) => {
  const network = createFakeTorNetwork();
  const box = await mailboxServer(t);
  const old = await pc(t, { network });
  const tom = await friendly(t, 'Tom', { network, places: box.places });
  await tom.friends.chooseMailbox({ server: box.id });
  await old.ask('profile', { name: 'Mira', username: 'mira', bio: 'Hello' });
  await old.ask('friend/code');
  const { text } = await until(() => { const code = old.last('friends')?.code; return code?.state === 'ready' && code; }, 'the code');
  await tom.friends.useCode(text);
  await until(() => old.last('friends').members.find(({ id }) => id === 2)?.online, 'Tom to be online');
  const nonce = () => randomBytes(16).toString('base64url');
  const picture = randomBytes(150_000);
  const response = await fetch(`${old.app.origin}/api/upload`, { method: 'POST', headers: { ...old.headers(), 'Content-Type': 'application/octet-stream', 'X-Server': 'friends', 'X-Channel': '2', 'X-Name': 'data.bin', 'X-Key': 'u' }, body: picture });
  const { upload } = await response.json();
  await old.ask('send', { server: 'friends', channel: 2, nonce: nonce(), text: 'Look at this', files: [{ upload, name: 'data.bin' }] });
  await tom.until('message', ({ message }) => message.text === 'Look at this');
  const theme = { ...old.last('state').look, theme: 'ember' };
  await old.ask('look', theme);
  const chatsOf = (me) => { const [name] = readdirSync(path.join(me.folder, 'private')); return path.join(me.folder, 'private', name); };
  await until(() => old.last('friends').channels.length === 1);

  assert.equal((await old.backup({ password: 'short' })).status, 422);
  const bytes = await old.backup();
  assert.ok(Buffer.isBuffer(bytes), JSON.stringify(bytes));
  assert.match(readdirSync(old.downloads)[0], /^CaelisLux backup \d{4}-\d\d-\d\d\.caelisbackup$/);
  assert.ok(Math.abs(old.last('backup').at - Date.now()) < 60_000);
  await old.backup();
  assert.equal(readdirSync(old.downloads).length, 2); // the first one is still there
  assert.deepEqual(readdirSync(old.folder).filter((name) => name.startsWith('backup-')), []);
  const inside = await readAll(bytes);
  assert.deepEqual(Object.keys(inside).map((name) => name.replace(/[0-9a-f]{32}/, '…')).sort(), ['about.json', 'account.json', 'chats/chats.db', 'chats/files/…', 'look/look.json']);
  // The keys for letters aren't in it, although there are some.
  const count = (file) => { const db = new DatabaseSync(file); try { return db.prepare('SELECT count(*) AS count FROM agreements').get().count; } finally { db.close(); } };
  const copied = path.join(temporaryFolder(t), 'chats.db');
  writeFileSync(copied, inside['chats/chats.db']);
  assert.equal(count(copied), 0);
  await old.ask('send', { server: 'friends', channel: 2, nonce: nonce(), text: 'After the backup' });
  await tom.until('message', ({ message }) => message.text === 'After the backup');
  await old.app.close();
  assert.ok(count(path.join(chatsOf(old), 'chats.db')) > 0);

  // On the new PC, someone has looked around already.
  const fresh = await pc(t, { network });
  await fresh.ask('profile', { name: 'Nobody', username: 'nobody' });
  await tom.online(2, false);
  assert.equal((await fresh.restore(bytes, 'the wrong password')).code, 'password');
  assert.equal((await fresh.ask('restore/check')).status, 422); // it has to be chosen again
  assert.equal((await fresh.restore(bytes.subarray(0, -5))).code, 'password'); // so small that it's only one piece: it could be either
  assert.equal((await fresh.ask('restore/finish')).status, 422);
  assert.equal(existsSync(path.join(fresh.folder, 'restore-account')), false);
  assert.equal((await fresh.ask('profile', { bio: 'Still me' })).status, 200); // nothing has changed so far
  assert.equal((await until(() => fresh.last('profile')?.bio && fresh.last('profile'))).name, 'Nobody');
  const { status, made, ...what } = await fresh.restore(bytes);
  assert.deepEqual([status, what], [200, { name: 'Mira', servers: 0, friends: 1, server: false }]);
  assert.ok(Math.abs(made - Date.now()) < 60_000);
  assert.equal(readFileSync(path.join(fresh.folder, 'restore-account', 'account.vault'), 'utf8').includes('Mira'), false);
  const now = await fresh.finish();
  assert.deepEqual([now.profile.name, now.profile.bio, now.look.theme, now.friends.members.length, now.backup.at], ['Mira', 'Hello', 'ember', 2, made]);
  assert.equal(existsSync(path.join(fresh.folder, 'restore-account')), false);
  const [aside] = fresh.asides();
  assert.deepEqual(readdirSync(path.join(fresh.folder, aside)), ['account.vault']); // the account that was there before
  const { messages } = await fresh.ask('open', { server: 'friends', channel: 2 });
  assert.deepEqual(messages.map((message) => message.text), ['Look at this']);
  const file = await fetch(`${fresh.app.origin}/api/file/save`, { method: 'POST', headers: { ...fresh.headers(), 'Content-Type': 'application/json' }, body: JSON.stringify({ server: 'friends', file: messages[0].files[0].id, name: 'data.bin', key: 's' }) });
  assert.ok(readFileSync(path.join(fresh.downloads, (await file.json()).name)).equals(picture));

  // Tom finds the new PC under the same address, and both agree on new keys for letters.
  await tom.online(2);
  await until(() => fresh.last('friends').members.find(({ id }) => id === 2)?.online, 'Tom to be online again');
  await tom.friends.send(2, nonce(), 'Welcome back');
  await until(() => fresh.events.some(([kind, value]) => kind === 'message' && value.message.text === 'Welcome back'), 'the message');
  await until(() => fresh.last('friends').members.find(({ id }) => id === 2), 'the friend');
  await tom.stop();
  await until(() => !fresh.last('friends').members.find(({ id }) => id === 2)?.online, 'Tom to be gone');
  await fresh.ask('send', { server: 'friends', channel: 2, nonce: nonce(), text: 'For your mailbox' });
  tom.start();
  await tom.until('message', ({ message }) => message.text === 'For your mailbox');

  // The next start finds the same.
  await fresh.app.close();
  await fresh.open();
  assert.deepEqual([fresh.last('state').profile.name, fresh.asides().length], ['Mira', 1]);
});

test('the server on this PC comes along if you want, and moves to the other PC', async (t) => {
  const old = await pc(t);
  await old.ask('profile', { name: 'Mira', username: 'mira' });
  assert.deepEqual(await old.ask('backup/ask'), { status: 200, server: null });
  const { server } = await old.ask('host/create', { name: 'Moon Club' });
  const entry = await until(() => { const known = old.last('server'); return known?.state === 'online' && known.channels.length && known; }, 'the server');
  await old.ask('send', { server, channel: entry.channels[0].id, nonce: randomBytes(16).toString('base64url'), text: 'First!' });
  assert.ok((await old.ask('backup/ask')).server > 10_000);
  const without = await old.backup();
  const running = await old.backup({ server: true }); // it goes on meanwhile
  const states = old.events.filter(([kind]) => kind === 'server').map(([, { state }]) => state);
  assert.ok(states.slice(states.indexOf('online')).every((state) => state === 'online'), String(states));
  assert.equal(old.last('hosting').state, 'running');
  await old.ask('host/stop');
  const stopped = await old.backup({ server: true });
  assert.equal(existsSync(path.join(old.folder, 'server', 'copy.db')), false);
  await old.app.close();

  assert.deepEqual(Object.keys(await readAll(without)).filter((name) => name.startsWith('server/')), []);
  for (const bytes of [running, stopped]) assert.deepEqual(Object.keys(await readAll(bytes)).filter((name) => name.startsWith('server/')), ['server/server-key.json', 'server/server.db']);

  const fresh = await pc(t);
  await fresh.ask('host/create', { name: 'Nobody’s' }).catch(() => {}); // the server is made, but without a name nobody can join it
  assert.equal((await fresh.restore(running)).server, true);
  await fresh.finish();
  const back = await until(() => { const known = fresh.last('server'); return known?.id === server && known.state === 'online' && known; }, 'the server on the new PC');
  assert.deepEqual([back.name, back.hosted, back.members[0].role], ['Moon Club', true, 'owner']);
  const { messages } = await fresh.ask('open', { server, channel: back.channels[0].id });
  assert.deepEqual(messages.map(({ text }) => text), ['First!']);

  // A backup without the server leaves the one that is here alone. It can be brought back.
  assert.equal((await fresh.restore(without)).server, false);
  const { hosting } = await fresh.finish();
  assert.deepEqual([hosting.state, hosting.left], ['none', true]);
});

test('a restore that was interrupted goes on at the next start', async (t) => {
  const old = await pc(t);
  await old.ask('profile', { name: 'Mira', username: 'mira' });
  await old.ask('look', { ...old.last('state').look, theme: 'ember' });
  const bytes = await old.backup();
  const fresh = await pc(t);
  await fresh.ask('profile', { name: 'Nobody' });
  await fresh.ask('look', { ...old.last('state').look, theme: 'ocean' });
  await fresh.restore(bytes);
  // As if the PC went off right after the backup was accepted, or in the middle of moving.
  const staging = path.join(fresh.folder, 'restore-account');
  const kept = path.join(temporaryFolder(t), 'kept');
  cpSync(staging, kept, { recursive: true });
  await fresh.app.close();
  await fresh.open();
  assert.deepEqual([fresh.last('state').profile.name, existsSync(staging)], ['Nobody', false]); // nobody had said yes
  await fresh.app.close();
  for (const halfway of [false, true]) {
    cpSync(kept, staging, { recursive: true });
    writeFileSync(path.join(staging, 'ready.json'), JSON.stringify({ aside: `before-restore-${halfway}`, chats: null }));
    if (halfway) {
      mkdirSync(path.join(fresh.folder, 'before-restore-true'));
      renameSync(path.join(fresh.folder, 'look'), path.join(fresh.folder, 'before-restore-true', 'look'));
    }
    await fresh.open();
    assert.deepEqual([fresh.last('state').profile.name, fresh.last('state').look.theme], ['Mira', 'ember']);
    assert.deepEqual(readdirSync(path.join(fresh.folder, `before-restore-${halfway}`)).sort(), ['account.vault', 'look']);
    assert.equal(existsSync(staging), false);
    await fresh.app.close();
  }

  // It also helps when the account file is damaged.
  writeFileSync(path.join(fresh.folder, 'account.vault'), 'nothing');
  await fresh.open();
  assert.equal(fresh.last('state').problem.startOver, true);
  assert.equal((await fresh.restore(bytes)).name, 'Mira');
  assert.equal((await fresh.finish()).profile.name, 'Mira');
});

test('without enough space, nothing is started', async (t) => {
  const me = await pc(t);
  assert.match((await me.ask('restore/begin', { password: PASSWORD, size: 2 ** 50 })).error, /enough space/);
  assert.deepEqual(readdirSync(me.folder).filter((name) => name.startsWith('restore')), []);
  assert.equal((await me.ask('restore/begin', { password: PASSWORD, size: 0 })).status, 400);
  const words = (await me.ask('backup/password')).password.split('-');
  assert.equal(new Set(words).size >= 4 && words.length, 5);
  const without = await testApp(t);
  await without.listen();
  assert.equal((await without.ask('backup/ask')).status, 404);
});
