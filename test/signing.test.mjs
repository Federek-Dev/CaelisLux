import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readList, setupName } from '../app/lib/updates.mjs';
import { appTag, isOut, serverFolder, serverSetupName, serverTag } from '../tools/releases.mjs';
import { SigningError, describeRelease, makeKey, openKey, signList } from '../tools/signing.mjs';
import { temporaryFolder } from './helpers/world.mjs';

test('a key opens only with its password, and what it signs is what the app accepts', async (t) => {
  assert.throws(() => makeKey('too short'), SigningError);
  const { publicKey, file } = makeKey('a long enough password');
  assert.throws(() => openKey(file, 'a long enough passwore'), /password is wrong/);
  assert.throws(() => openKey('{}', 'a long enough password'), /isn’t the file/);
  const swapped = JSON.stringify({ ...JSON.parse(file), sealed: JSON.parse(makeKey('a long enough password').file).sealed });
  assert.throws(() => openKey(swapped, 'a long enough password'), /password is wrong/);
  assert.ok(!file.includes('PRIVATE') && file.includes(publicKey));

  const releases = temporaryFolder(t);
  for (const folder of ['1.0.1', 'server-1.0.0']) mkdirSync(path.join(releases, folder));
  const about = { version: '1.0.1', serverVersion: '1.0.0' };
  await assert.rejects(describeRelease(releases, about), /file is missing[^]*Build installer/);
  writeFileSync(path.join(releases, '1.0.1', setupName('1.0.1')), 'setup');
  await assert.rejects(describeRelease(releases, about), /1\.0\.0-Server-Setup\.sh[^]*Build server/);
  writeFileSync(path.join(releases, 'server-1.0.0', 'CaelisLux-1.0.0-Server-Setup.sh'), 'server');
  await assert.rejects(describeRelease(releases, { ...about, version: '1.0' }), /A version/);
  const list = await describeRelease(releases, about);
  assert.deepEqual(list, { app: { version: '1.0.1', size: 5, sha256: createHash('sha256').update('setup').digest('hex') }, server: { version: '1.0.0' } });
  const signed = signList(list, openKey(file, 'a long enough password'));
  assert.deepEqual(readList(signed, [publicKey]), { ...list, news: [] });
  assert.throws(() => readList(signed, [makeKey('another long password').publicKey]), /isn’t genuine/);
});

const git = (folder, ...args) => spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], { cwd: folder, windowsHide: true }).status === 0;
test('a version with a tag is out, for the app and the server separately', { skip: git('.', '--version') ? false : 'git isn’t installed' }, (t) => {
  const folder = temporaryFolder(t);
  assert.ok(git(folder, 'init') && git(folder, 'commit', '--allow-empty', '-m', 'x') && git(folder, 'tag', 'v1.0.1') && git(folder, 'tag', 'server-v1.0.0'));
  assert.deepEqual([appTag('1.0.1'), appTag('1.0.0'), appTag('1.0'), serverTag('1.0.0'), serverTag('1.0.1')].map((tag) => isOut(tag, folder)), [true, false, false, true, false]);
});

test('the documents lead to the present versions', () => {
  const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
  const { version, serverVersion } = JSON.parse(read('package.json'));
  if (version.includes('-') || serverVersion.includes('-')) return; // they name the last finished version meanwhile
  assert.ok(read('README.md').includes(setupName(version)) && read('README.md').includes(`badge/version-${version}-`));
  assert.ok(read('SERVER.md').includes(`/releases/tag/${serverTag(serverVersion)})`));
  for (const [name] of read('SERVER.md').matchAll(/CaelisLux-[\w.-]+-Server-Setup\.sh/g)) assert.equal(name, serverSetupName(serverVersion));
  assert.equal(serverFolder('1.0.0'), 'server-1.0.0');
});
