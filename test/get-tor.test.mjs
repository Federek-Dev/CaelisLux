import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { readTrustedKey, SignatureError, verifyDetached } from '../scripts/openpgp.mjs';
import { getTor, pickTorFiles } from '../scripts/get-tor.mjs';

const fixture = (name) => new URL(`./fixtures/openpgp/${name}`, import.meta.url);
const read = (name) => readFile(fixture(name));
const text = async (name) => (await read(name)).toString('utf8');

test('signatures: only a good, current signing subkey of the trusted key over the exact file passes', async () => {
  const trusted = readTrustedKey(await text('trusted-key.asc'));
  const data = await read('payload.bin');
  const check = async (signature, key = trusted, bytes = data) => verifyDetached(bytes, await text(signature), key);
  assert.equal((await check('good.asc')).fingerprint.slice(-8), 'E5073B81');
  const goodText = await text('good.asc');
  assert.equal((await check('good-sha256.asc')).created, Date.UTC(2024, 5, 1) / 1000, 'signed on 2024-06-01');
  assert.ok(await check('expired-in-time.asc'), 'made while the subkey was still valid');
  const refused = async (signature, pattern, key, bytes) => assert.rejects(check(signature, key, bytes), (error) => error instanceof SignatureError && pattern.test(error.message));
  await refused('good.asc', /does not match/, trusted, Buffer.concat([data, Buffer.from('!')]));
  await refused('sha1.asc', /hash/);
  await refused('text.asc', /binary file/);
  await refused('revoked.asc', /revoked/);
  await refused('stranger.asc', /not made by/);
  await refused('expired-in-time.asc', /expired when the signature was made/, readTrustedKey(await text('trusted-key-expired-early.asc')));
  assert.throws(() => verifyDetached(data, goodText, trusted, { now: Date.UTC(2024, 0, 1) }), /dated in the future/);
  // One changed character in the armored signature: its checksum no longer matches.
  const lines = goodText.split('\n');
  const row = lines.findIndex((line) => /^[A-Za-z0-9+/]{60,}$/.test(line));
  lines[row] = (lines[row][0] === 'A' ? 'B' : 'A') + lines[row].slice(1);
  assert.throws(() => verifyDetached(data, lines.join('\n'), trusted), (error) => error instanceof SignatureError && /damaged/.test(error.message));
});

test('the Tor Browser developers’ key that comes with CaelisLux is read the same way GnuPG reads it', async () => {
  const trusted = readTrustedKey(await readFile(new URL('../scripts/tor-browser-developers.asc', import.meta.url), 'utf8'));
  assert.equal(trusted.primary.fingerprint, 'EF6E286DDA85EA2A4BA7DE684E2C6E8793298290');
  assert.equal(trusted.primary.canSign, false, 'the primary key only certifies');
  const day = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 10);
  const subkeys = Object.fromEntries(trusted.keys.filter((key) => !key.primary).map((key) => [key.fingerprint,
    { revoked: key.revoked, canSign: key.canSign, expires: key.expires ? day(key.created + key.expires) : null }]));
  assert.deepEqual(subkeys, {
    '05FA44253F6C19A8B7F518D42D000988589839A3': { revoked: true, canSign: true, expires: null },
    CAAE408AEBE2288E96FC5D5E157432CF78A65729: { revoked: false, canSign: true, expires: '2026-10-26' },
    '022DA248432D2A0E0F54E65E316C1FACD62D07D9': { revoked: false, canSign: true, expires: '2028-11-28' },
  });
});

test('only tor.exe is taken from the bundle', async () => {
  const files = pickTorFiles(gunzipSync(await read('fake-bundle.tar.gz')));
  assert.deepEqual([...files.keys()].sort(), ['tor.exe']);
  assert.match(files.get('tor.exe').toString(), /fake tor\.exe/);
});

/** A pretend Tor Project: release info, one broken mirror and one good one. */
function torProject({ archive, signature, version = '15.0.1' }) {
  const requests = [];
  const fetchFn = async (url) => {
    requests.push(url);
    const reply = (status, body) => ({ ok: status === 200, status, headers: new Headers(), arrayBuffer: async () => Buffer.from(body) });
    if (url === 'https://release.test/download-windows-x86_64.json') return reply(200, JSON.stringify({ version, binary: 'x' }));
    if (url.startsWith('https://broken.test/')) return reply(404, '');
    if (url === `https://good.test/${version}/tor-expert-bundle-windows-x86_64-${version}.tar.gz`) return reply(200, archive);
    if (url === `https://good.test/${version}/tor-expert-bundle-windows-x86_64-${version}.tar.gz.asc`) return reply(200, signature);
    return reply(404, '');
  };
  return { fetchFn, requests };
}

test('getting Tor: the current version is downloaded, checked, unpacked, and kept until a newer one exists', async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), 'caelislux-get-tor-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const out = path.join(folder, 'tor');
  const archive = await read('fake-bundle.tar.gz');
  const signature = await text('fake-bundle.tar.gz.asc');
  const options = { out, mirrors: ['https://broken.test', 'https://good.test'], releaseInfo: 'https://release.test/download-windows-x86_64.json',
    keyFile: fixture('trusted-key.asc'), log: () => {} };

  const project = torProject({ archive, signature });
  const first = await getTor({ ...options, fetchFn: project.fetchFn });
  assert.deepEqual(first.changed, true);
  assert.deepEqual((await readdir(out)).sort(), ['LICENSE.txt', 'tor.exe', 'version.json']);
  const info = JSON.parse(await readFile(path.join(out, 'version.json'), 'utf8'));
  assert.equal(info.version, '15.0.1');
  assert.equal(info.signedBy, '045874C1B774E0EA55C9BB41AB541E08E5073B81');
  assert.match(await readFile(path.join(out, 'LICENSE.txt'), 'utf8'), /3-clause BSD/);

  const again = torProject({ archive, signature });
  assert.equal((await getTor({ ...options, fetchFn: again.fetchFn })).changed, false, 'already the current version');
  assert.deepEqual(again.requests, ['https://release.test/download-windows-x86_64.json'], 'only the version is checked');

  const offline = async () => { throw new Error('offline'); };
  assert.equal((await getTor({ ...options, fetchFn: offline })).changed, false, 'offline: the existing Tor is kept');
  assert.equal((await getTor({ ...options, ifMissing: true, fetchFn: offline })).version, '15.0.1');

  // A newer release whose download was tampered with is refused, and the working copy stays.
  const tampered = Buffer.from(archive);
  tampered[tampered.length - 9] ^= 1;
  const bad = torProject({ archive: tampered, signature, version: '15.0.2' });
  await assert.rejects(getTor({ ...options, fetchFn: bad.fetchFn }), /does not match/);
  assert.equal(JSON.parse(await readFile(path.join(out, 'version.json'), 'utf8')).version, '15.0.1');
  assert.deepEqual((await readdir(folder)), ['tor'], 'nothing half-unpacked is left behind');
});

test('getting Tor fails clearly without a download, and never unpacks an unsigned one', async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), 'caelislux-get-tor-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const out = path.join(folder, 'tor');
  const options = { out, mirrors: ['https://good.test'], releaseInfo: 'https://release.test/download-windows-x86_64.json', keyFile: fixture('trusted-key.asc'), log: () => {} };
  await assert.rejects(getTor({ ...options, fetchFn: async () => { throw new Error('offline'); } }), /Could not find out which Tor/);
  const archive = await read('fake-bundle.tar.gz');
  const project = torProject({ archive, signature: await text('stranger.asc') });
  await assert.rejects(getTor({ ...options, fetchFn: project.fetchFn }), /not made by/);
  assert.equal(existsSync(out), false);
});

test('the current release is found from the update file, the older file, or the folder listing', async () => {
  const { currentVersion } = await import('../scripts/get-tor.mjs');
  const answers = {
    'https://a.test/download-windows-x86_64.json': [500, ''],
    'https://a.test/downloads.json': [200, '{"version":"nonsense"}'],
    'https://a.test/list/': [200, '<a href="14.5.9/">14.5.9/</a> <a href="15.0.1/">15.0.1/</a> <a href="15.5a2/">15.5a2/</a> <a href="15.0/">15.0/</a>'],
  };
  const fetchFn = async (url) => ({ ok: answers[url][0] === 200, status: answers[url][0], headers: new Headers(), arrayBuffer: async () => Buffer.from(answers[url][1]) });
  assert.equal(await currentVersion({ fetchFn, releaseInfo: Object.keys(answers) }), '15.0.1', 'the highest stable release, not the alpha');
  answers['https://a.test/download-windows-x86_64.json'] = [200, '{"version":"15.0.2","binary":"x"}'];
  assert.equal(await currentVersion({ fetchFn, releaseInfo: Object.keys(answers) }), '15.0.2');
});
