import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { UPDATE_KEYS } from '../app/lib/update-key.mjs';
import { UpdateError, createUpdates, isAllowed, readList, setupName } from '../app/lib/updates.mjs';
import { cleanVersion } from '../shared/version.mjs';
import { fakeReleases } from './helpers/releases.mjs';
import { afterwards, temporaryFolder, until } from './helpers/world.mjs';

/** An app with version 1.2.3 and a stand-in for GitHub. `started` has what was started, and `news` what the page heard. */
function appWith(t, github, { version = '1.2.3', folder = temporaryFolder(t), run, busy = () => false, ...more } = {}) {
  const [started, news] = [[], []];
  const updates = createUpdates({ version, folder, keys: github.keys, fetchFn: github.fetchFn, isBusy: busy, onChange: (now) => news.push(now),
    run: run ?? (async (file, { again }) => { started.push([path.basename(file), readFileSync(file, 'utf8'), again]); return { ended: new Promise(() => {}) }; }), ...more });
  afterwards(t, () => updates.close());
  return { updates, folder, started, news, files: () => readdirSync(folder) };
}
const refuses = (promise, words) => assert.rejects(promise, (error) => error instanceof UpdateError && words.test(error.message));

test('the list of versions counts only with the right signature, over exactly these bytes', () => {
  const { signed, makeList, keys, pair } = fakeReleases();
  const good = signed(makeList());
  assert.deepEqual(readList(good, keys), { app: makeList().app, server: { version: '1.2.4' }, news: [] });
  const other = generateKeyPairSync('ed25519');
  assert.ok(readList(signed({ ...makeList(), more: 1 }), [other.publicKey.export({ format: 'jwk' }).x, ...keys]), 'one of several keys is enough, and later versions may add something');
  const wrong = (bytes, by = keys) => assert.throws(() => readList(bytes, by), (error) => error instanceof UpdateError && /isn’t genuine/.test(error.message));
  wrong(signed(makeList(), other.privateKey));
  wrong(signed(makeList(), pair.privateKey, ''));
  wrong(signed(makeList(), pair.privateKey, 'something else\n'));
  wrong(good, []);
  wrong(good, ['']);
  const { list, signature } = JSON.parse(good);
  wrong(Buffer.from(JSON.stringify({ list: list.replace('1.2.4', '1.2.5'), signature })));
  wrong(Buffer.from(JSON.stringify({ list: `${list} `, signature })));
  for (const bad of ['', signature.slice(4), `${signature}AAAA`, null, 5]) wrong(Buffer.from(JSON.stringify({ list, signature: bad })));
  for (const bad of ['', '[]', 'null', '{}', '"x"', list, 'not JSON']) wrong(Buffer.from(bad));
  // Even the owner's own mistakes don't get through.
  for (const bad of [{ version: 'v1.2.4' }, { version: '../../1.2.4' }, { version: null }, { size: 0 }, { size: 1.5 }, { size: 2 ** 31 }, { size: '16' }, { sha256: 'A'.repeat(64) }, { sha256: 'ab' }, { sha256: null }]) wrong(signed(makeList(bad)));
  for (const bad of [[], 'text', null, { app: makeList().app }, { server: { version: '1.2.4' } }, { ...makeList(), server: { version: 4 } }]) wrong(signed(bad ?? 'null'));
});

test('files only come from GitHub, over HTTPS', () => {
  for (const good of ['https://github.com/x', 'https://release-assets.githubusercontent.com/x?y=1', 'https://objects.githubusercontent.com/x']) assert.equal(isAllowed(new URL(good)), true, good);
  for (const bad of ['http://github.com/x', 'https://github.com.example.org/x', 'https://github.com:8443/x', 'https://me@github.com/x', 'https://gist.github.com/x', 'https://evilgithubusercontent.com/x', 'https://githubusercontent.com.example.org/', 'file:///C:/x', 'https://127.0.0.1/x']) assert.equal(isAllowed(new URL(bad)), false, bad);
});

test('an update: found, downloaded after a click, checked, and started', async (t) => {
  const github = fakeReleases();
  const { updates, started, news, files } = appWith(t, github);
  assert.deepEqual(updates.snapshot(), { state: 'idle', version: null, server: null, looked: null, done: null });
  await refuses(updates.install(), /newest version already/);
  assert.equal(await updates.look(), '1.2.4');
  assert.deepEqual([updates.snapshot().state, updates.snapshot().server], ['idle', '1.2.4']);
  assert.equal(github.asked.length, 2, 'nothing is downloaded before the click');
  assert.ok(github.asked.every((address) => !address.includes('1.2.3')), 'and GitHub doesn’t learn which version this is');
  await Promise.all([updates.install(), updates.install()]); // two clicks
  assert.deepEqual(started, [[setupName('1.2.4'), 'a new setup file', true]]);
  assert.deepEqual(files(), [setupName('1.2.4')]);
  assert.deepEqual([...new Set(news.map(({ state }) => state))], ['idle', 'loading', 'ready', 'starting']);
  assert.ok(news.filter(({ state }) => state === 'loading').every(({ done }) => done >= 0 && done <= 100));
});

test('the same or an older version changes nothing, whoever signed it', async (t) => {
  for (const app of ['1.2.3', '1.2.2', '1.1.9', '0.9.0', '1.2.3-pre.5']) {
    const { updates, started } = appWith(t, fakeReleases({ app }));
    assert.equal(await updates.look(), null, app);
    await refuses(updates.install(), /newest version already/);
    assert.deepEqual(started, []);
  }
  const { updates } = appWith(t, fakeReleases({ app: '1.0.0', server: '1.0.1' }), { version: '1.0.0-pre.3' });
  assert.equal(await updates.look(), '1.0.0', 'a finished version follows its pre-releases');
});

test('a wrong list or setup file is never started, and doesn’t stay', async (t) => {
  const attack = async (change, words, more) => {
    const github = fakeReleases(more);
    change(github);
    const app = appWith(t, github);
    await refuses(app.updates.look().then(() => app.updates.install()), words);
    assert.deepEqual([app.started, app.files(), app.updates.snapshot().state], [[], [], 'idle']);
  };
  const other = generateKeyPairSync('ed25519');
  await attack(({ files, list, signed, makeList }) => files.set(list, signed(makeList({ version: '9.9.9' }), other.privateKey)), /list of versions isn’t genuine/);
  await attack(({ files, list }) => files.set(list, Buffer.alloc(20_000, ' ')), /isn’t genuine/);
  await attack(({ files, list }) => files.delete(list), /no list of versions/);
  await attack(({ files, list }) => files.set(list, new Response('x', { status: 503 })), /can’t answer at the moment \(503\)/);
  await attack(({ files, list }) => files.set(list, new Response(null, { status: 302, headers: { location: 'https://example.org/updates.json' } })), /unknown address/);
  await attack(({ files, list }) => files.set(list, new Response(null, { status: 302, headers: { location: 'http://github.com/updates.json' } })), /unknown address/);
  await attack(() => {}, /unknown address/, { hops: 9 }); // in circles
  await attack(({ files, file }) => files.set(file, Buffer.from('a bad setup file')), /wasn’t the genuine CaelisLux/);
  await attack(({ files, file }) => files.set(file, Buffer.from('a new setup file, and more')), /wasn’t the genuine CaelisLux/);
  await attack(({ files, file }) => files.set(file, Buffer.from('a new')), /cut off/);
  await attack(({ files, file }) => files.set(file, () => { throw new TypeError('fetch failed'); }), /Check your Internet connection/);
});

test('a download without an end stops where the list says, and one that says nothing more is given up', async (t) => {
  const github = fakeReleases();
  let sent = 0;
  github.files.set(github.file, () => new Response(new ReadableStream({ pull(to) { sent += 1000; to.enqueue(Buffer.alloc(1000)); } })));
  const endless = appWith(t, github);
  await endless.updates.look();
  await refuses(endless.updates.install(), /wasn’t the genuine/);
  assert.ok(sent < 10_000);
  github.files.set(github.file, (signal) => new Response(new ReadableStream({ start(to) { to.enqueue(Buffer.from('a new')); signal.addEventListener('abort', () => to.error(signal.reason)); } })));
  const silent = appWith(t, github, { times: { stalled: 100 } });
  await silent.updates.look();
  await refuses(silent.updates.install(), /didn’t work/);
  assert.deepEqual([silent.files(), silent.started], [[], []]);
});

test('the setup file is checked once more right before it starts', async (t) => {
  const github = fakeReleases();
  const { updates, folder, started, files } = appWith(t, github);
  updates.set({ look: true, auto: true });
  await updates.look();
  await until(() => updates.snapshot().state === 'ready');
  writeFileSync(path.join(folder, setupName('1.2.4')), 'a bad setup file');
  await refuses(updates.install(), /wasn’t the genuine/);
  assert.deepEqual([started, files(), updates.snapshot().state], [[], [], 'idle']);
  await updates.install();
  assert.equal(started.length, 1, 'and then it comes anew');
});

test('nobody is torn out of a call', async (t) => {
  let talking = true;
  const { updates, started } = appWith(t, fakeReleases(), { busy: () => talking });
  await updates.look();
  await refuses(updates.install(), /talking to someone/);
  assert.equal(updates.snapshot().state, 'idle');
  talking = false;
  const going = updates.install();
  talking = true; // a call came while it was downloading
  await refuses(going, /restart once you’ve stopped/);
  assert.deepEqual([updates.snapshot().state, started], ['ready', []]);
  talking = false;
  await updates.install();
  assert.equal(started.length, 1);
});

test('automatic updates: downloaded by themselves, and installed at the end', async (t) => {
  const github = fakeReleases();
  const { updates, started, folder } = appWith(t, github, { times: { first: 20 } });
  updates.set({ look: true, auto: true });
  await until(() => updates.snapshot().state === 'ready');
  assert.deepEqual(started, [], 'nothing starts while CaelisLux is in use');
  await updates.close();
  await updates.finish();
  assert.deepEqual(started, [[setupName('1.2.4'), 'a new setup file', false]], 'and it stays closed');
  // After a start without installing it, the same file is still good.
  const before = github.asked.length;
  const next = appWith(t, github, { folder });
  assert.equal(await next.updates.look(), '1.2.4');
  assert.deepEqual([next.updates.snapshot().state, github.asked.length], ['ready', before + 2]);
  // Whoever wants to be asked isn't surprised when they quit.
  next.updates.set({ look: true, auto: false });
  await next.updates.finish();
  assert.deepEqual(next.started, []);
});

test('a download by itself waits until you’ve hung up', async (t) => {
  const github = fakeReleases();
  let talking = true;
  const { updates } = appWith(t, github, { busy: () => talking, times: { first: 10, busy: 20 } });
  updates.set({ look: true, auto: true });
  await until(() => github.asked.length >= 6); // it looks again and again
  assert.ok(!github.asked.includes(github.file));
  talking = false;
  await until(() => updates.snapshot().state === 'ready');
});

test('switched off, it never asks GitHub by itself, but does after a click', async (t) => {
  const github = fakeReleases();
  const { updates } = appWith(t, github, { times: { first: 10, next: 10, again: 10 } });
  await new Promise((resolve) => { setTimeout(resolve, 60); });
  updates.set({ look: false, auto: true });
  await new Promise((resolve) => { setTimeout(resolve, 60); });
  assert.deepEqual(github.asked, []);
  assert.equal(await updates.look(), '1.2.4');
  await new Promise((resolve) => { setTimeout(resolve, 60); });
  assert.deepEqual([github.asked.length, updates.snapshot().state], [2, 'idle'], 'without the first switch, the second one does nothing');
  updates.set({ look: true, auto: false });
  await until(() => github.asked.length > 6);
  updates.set({ look: false, auto: false });
  await new Promise((resolve) => { setTimeout(resolve, 30); });
  const asked = github.asked.length;
  await new Promise((resolve) => { setTimeout(resolve, 80); });
  assert.equal(github.asked.length, asked);
});

test('a version that was taken back isn’t offered any more', async (t) => {
  const github = fakeReleases();
  const { updates } = appWith(t, github);
  assert.equal(await updates.look(), '1.2.4');
  github.files.set(github.list, github.signed(github.makeList({ version: '1.2.3' })));
  assert.equal(await updates.look(), null);
  assert.equal(updates.snapshot().version, null);
});

test('when Windows doesn’t let it start, or nothing happens, you can try again', async (t) => {
  let end = null;
  const runs = [async () => { throw Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }); }, async () => ({ ended: new Promise((resolve) => { end = resolve; }) })];
  const { updates } = appWith(t, fakeReleases(), { run: () => runs.shift()(), times: { gone: 10 } });
  await updates.look();
  await refuses(updates.install(), /virus scanner/);
  assert.equal(updates.snapshot().state, 'ready');
  await updates.install();
  assert.equal(updates.snapshot().state, 'starting');
  end(2);
  await until(() => updates.snapshot().state === 'ready');
});

test('setup files that have done their work are deleted, and nothing else', async (t) => {
  const folder = temporaryFolder(t);
  for (const name of [setupName('1.2.2'), setupName('1.2.3'), setupName('1.2.4'), `${setupName('1.2.5')}.part`, 'notes.txt', 'CaelisLux-1.0.0-Server-Setup.sh']) writeFileSync(path.join(folder, name), 'x');
  const { updates, files } = appWith(t, fakeReleases(), { folder });
  await updates.close();
  assert.deepEqual(files().sort(), ['CaelisLux-1.0.0-Server-Setup.sh', setupName('1.2.4'), 'notes.txt'].sort());
  assert.ok(existsSync(folder));
});

test('app and server have versions of their own, and the first two numbers are the same', () => {
  const { version, serverVersion } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(cleanVersion(version) && cleanVersion(serverVersion));
  assert.equal(serverVersion.split('.').slice(0, 2).join('.'), version.split('.').slice(0, 2).join('.'));
  for (const key of UPDATE_KEYS) assert.equal(Buffer.from(key, 'base64url').length, 32);
});
