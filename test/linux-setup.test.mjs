import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { parseInviteLink } from '../shared/link.mjs';
import { NODE, makeSetup, makeStarter, programFiles } from '../tools/linux/build.mjs';
import { NO_LINUX, fakeNames, freePort, linux, setupFile } from './helpers/linux.mjs';
import { fakeRouter } from './helpers/router.mjs';
import { person, temporaryFolder } from './helpers/world.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (file) => readFileSync(path.join(ROOT, file), 'utf8');

/** Signs in on the stand-in system, which only listens on 127.0.0.1. */
function enter(t, someone, link, port) {
  const { serverId, code } = parseInviteLink(link);
  return someone.signIn(t, { server: { id: serverId, port }, ...someone.joined ? {} : { join: { code, name: someone.name, username: null } } })
    .then((session) => { someone.joined = true; return session; });
}
const install = (port) => ['--yes', '--name', 'Trial & error', '--port', String(port)];

test('the setup file for Linux holds the whole server and Node.js, and is the same every time', () => {
  const node = { version: '1.2.3', folder: 'node', bytes: Buffer.from('packed') };
  const setup = makeSetup({ version: '7.8.9', node });
  assert.deepEqual(makeSetup({ version: '7.8.9', node }), setup);
  const value = (name) => new RegExp(`^${name}='(.*)'$`, 'm').exec(setup.toString('latin1'))[1];
  assert.deepEqual(['VERSION', 'NODE_VERSION', 'NODE_FOLDER', 'NODE_SIZE'].map(value), ['7.8.9', '1.2.3', 'node', '6']);
  assert.equal(setup.subarray(-6).toString(), 'packed');
  const program = setup.subarray(-6 - Number(value('PROGRAM_SIZE')), -6);
  assert.equal(createHash('sha256').update(program).digest('hex'), value('PROGRAM_SHA256'));
  const script = setup.subarray(0, setup.length - 6 - program.length).toString('utf8');
  assert.ok(script.startsWith('#!/usr/bin/env bash\n') && script.endsWith('\nmain "$@"\nexit\n') && !script.includes('\r'));

  // Reads the archive and follows the imports: nothing may be missing.
  const tar = gunzipSync(program);
  const files = new Map();
  for (let at = 0; tar[at]; ) {
    const head = tar.subarray(at, at + 512);
    const size = parseInt(head.toString('latin1', 124, 135), 8);
    files.set(head.toString('utf8', 0, head.indexOf(0)), tar.toString('utf8', at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  assert.equal(JSON.parse(files.get('package.json')).version, '7.8.9');
  assert.equal(Object.hasOwn(JSON.parse(files.get('package.json')), 'serverVersion'), false, 'or the server would say another version');
  assert.deepEqual([...files.keys()].filter((name) => !name.endsWith('/')), programFiles());
  for (const [name, text] of files) {
    for (const [, target] of text.matchAll(/^import .* from '(\.[^']+)'/gm)) assert.ok(files.has(path.posix.join(path.posix.dirname(name), target)), `${name} needs ${target}`);
  }
});

test('the starter for Windows names the setup file of its version, in the way that Windows reads it', () => {
  const starter = makeStarter('7.8.9');
  assert.match(starter, /CaelisLux-7\.8\.9-Server-Setup\.sh/);
  assert.ok(starter.startsWith('@echo off\r\n') && !/[^\r]\n|@VERSION@/.test(starter) && /^[\x20-\x7e\r\n]*$/.test(starter));
});

test('Node.js for Linux has the same version as for Windows', () => {
  assert.equal(/\$caelisVersion = '([\d.]+)'/.exec(read('scripts/ensure-node.ps1'))[1], NODE.version);
  assert.ok(NODE.folder.includes(NODE.version));
});

test('the server reads its settings from a file', (t) => {
  const file = path.join(temporaryFolder(t), 'server.conf');
  const start = (text, ...more) => {
    writeFileSync(file, text);
    const { status, stderr } = spawnSync(process.execPath, [path.join(ROOT, 'server/main.mjs'), '--config', file, ...more], { encoding: 'utf8' });
    return [status, stderr.trim()];
  };
  assert.deepEqual(start('# My server\n\nname = Home\r\nprot = 5\n'), [1, `Line 4 of ${file} can't be used: prot = 5`]);
  assert.deepEqual(start('port = 5\nport = 6\n'), [1, `${file} has more than one line for "port".`]);
  assert.deepEqual(start('port =\n'), [1, `Line 1 of ${file} can't be used: port =`]);
  assert.deepEqual(start('open-port = maybe\n'), [1, 'open-port has to be yes or no.']);
  assert.deepEqual(start('port = 99999\n'), [1, '--port needs a number from 1 to 65535.']);
  assert.deepEqual(start('address = chat.example.org\naddress = https://no\n'), [1, "This address can't be used: https://no"]);
  assert.deepEqual(start('port = 5000\nstorage = 3\n', '--storage', 'much'), [1, '--storage needs a number of gigabytes, such as 20 or 0.5.']); // the option counts more
  assert.match(spawnSync(process.execPath, [path.join(ROOT, 'server/main.mjs'), '--config', `${file}.missing`], { encoding: 'utf8' }).stderr, /settings can't be read/);
});

test('tells a name service the address, and only speaks up when something is new or wrong', async (t) => {
  const duck = await fakeNames(t);
  let service = 'duckdns';
  const file = path.join(temporaryFolder(t), 'duckdns.conf');
  const report = (token = duck.token, name = duck.name, ...more) => new Promise((resolve) => {
    writeFileSync(file, `# DuckDNS\nname = ${name}\ntoken = ${token}\n`);
    execFile(process.execPath, [path.join(ROOT, 'server/name.mjs'), '--service', service, '--config', file, '--url', duck.url, ...more], (error, stdout, stderr) => {
      assert.ok(!(stdout + stderr).includes(token));
      resolve([error?.code ?? 0, (stdout + stderr).trim()]);
    });
  });
  assert.deepEqual(await report(), [0, 'home.duckdns.org leads to 203.0.113.7 now.']);
  assert.deepEqual(duck.asked, [{ domains: 'home', token: duck.token, verbose: 'true' }]);
  assert.deepEqual(await report(), [0, '']);
  duck.address = '203.0.113.8';
  assert.deepEqual(await report(), [0, 'home.duckdns.org leads to 203.0.113.8 now.']);
  assert.deepEqual(await report(duck.token, duck.name, '--say'), [0, '203.0.113.8']);
  assert.deepEqual(await report('b'.repeat(36)), [1, 'DuckDNS doesn’t accept this. Check that the name “home” is yours, and the token.']);
  assert.deepEqual(await report('short'), [1, 'The name or token for DuckDNS can’t be right.']);
  assert.deepEqual(await report(duck.token, 'home&token=x'), [1, 'The name or token for DuckDNS can’t be right.']);
  service = 'freemyip';
  duck.asked.length = 0;
  assert.deepEqual(await report(), [0, '']);
  assert.deepEqual(duck.asked, [{ token: duck.token, domain: 'home.freemyip.com', verbose: 'yes' }]);
  assert.deepEqual(await report(duck.token, duck.name, '--say'), [0, '203.0.113.8']);
  assert.deepEqual(await report('b'.repeat(24)), [1, 'freemyip.com doesn’t accept this. Check that the name “home” is yours, and the token.']);
  service = 'other';
  assert.deepEqual(await report(), [1, '--service has to be one of these: duckdns, freemyip.']);
  service = 'duckdns';
  duck.trouble = true;
  assert.deepEqual(await report(), [2, 'DuckDNS can’t be reached right now (answer 500).']);
});

describe('the setup file on a stand-in for Linux', { skip: NO_LINUX, concurrency: 6 }, () => {
  test('installs the server and updates it, and everything in it stays', async (t) => {
    const system = linux(t);
    const [port, one, two, three] = [await freePort(), setupFile(t, '0.28.0'), setupFile(t, '1.0.0-pre.2.1'), setupFile(t, '1.0.0')];
    const first = await system.run(one, [...install(port), '--address', 'chat.example.org']);
    assert.equal(first.code, 0, first.text);
    assert.match(first.text, /Your server is running/);
    assert.deepEqual(parseInviteLink(first.link).addresses, [`chat.example.org:${port}`, `127.0.0.1:${port}`]);
    assert.match(system.read('opt/caelislux/server.conf'), new RegExp(`^name = Trial & error$[^]*^address = chat.example.org$[^]*^port = ${port}$[^]*^storage = 20$[^]*^storage-each = 2$`, 'm'));
    assert.match(system.read('etc/systemd/system/caelislux.service'), /^User=caelislux$/m);
    assert.ok(system.calls().includes('systemctl enable caelislux'));
    assert.ok(!system.calls().some((call) => call.startsWith('apt-get'))); // nothing was missing

    const mira = person('Mira');
    await enter(t, mira, first.link, port);

    const again = await system.run(one, ['--yes']);
    assert.match(again.text, /0\.28\.0 is installed already/);
    const update = await system.run(two, ['--update', '--yes']);
    assert.equal(update.code, 0, update.text);
    assert.match(update.text, /runs with 1\.0\.0-pre\.2\.1 now/);
    assert.equal(update.link, null); // the server has its owner
    assert.equal(await system.version(), '1.0.0-pre.2.1');
    const before = await system.run(setupFile(t, '1.0.0-pre.2'), ['--yes', '--update']); // the small change comes after it
    assert.match(before.text, /A newer version is installed \(1\.0\.0-pre\.2\.1\)/);
    await enter(t, mira, first.link, port); // still a member
    assert.ok(system.has('opt/caelislux/program/0.28.0') && !system.has('opt/caelislux/data/before-update') && !system.has('opt/caelislux/runtime.old'));
    for (const name of ['1.0.0-pre.1', '1.0.0-pre.1.4']) mkdirSync(path.join(system.root, 'opt/caelislux/program', name)); // from updates before the last one
    assert.equal((await system.run(three, ['--yes'])).code, 0); // the finished version comes after its pre-releases
    assert.ok(!system.has('opt/caelislux/program/0.28.0') && !system.has('opt/caelislux/program/1.0.0-pre.1') && !system.has('opt/caelislux/program/1.0.0-pre.1.4') && system.has('opt/caelislux/program/1.0.0-pre.2.1'));
    const older = await system.run(two, ['--yes', '--update']);
    assert.equal(older.code, 1);
    assert.match(older.text, /A newer version is installed \(1\.0\.0\)/);
  });

  test('goes on after removing the program, and deletes the data only when told to', async (t) => {
    const system = linux(t);
    const [port, three] = [await freePort(), setupFile(t, '1.0.0')];
    const first = await system.run(three, install(port));
    const mira = person('Mira');
    await enter(t, mira, first.link, port);
    const removed = await system.run(three, ['--remove'], { input: 'y\n' });
    assert.equal(removed.code, 0, removed.text);
    assert.ok(system.has('opt/caelislux/data/server.db') && !system.has('opt/caelislux/program') && !system.has('etc/systemd/system/caelislux.service'));
    const back = await system.run(three, ['--yes']);
    assert.match(back.text, /There is data of an earlier server here \(“Trial & error”\)/);
    await enter(t, mira, first.link, port);

    const wrong = await system.run(three, ['--remove', '--delete-data'], { input: 'Trial\n' });
    assert.match(wrong.text, /That isn’t the name/);
    assert.ok(system.has('opt/caelislux/data/server.db'));
    const gone = await system.run(three, ['--remove', '--delete-data'], { input: 'Trial & error\n' });
    assert.equal(gone.code, 0, gone.text);
    assert.ok(!system.has('opt/caelislux'));
  });

  test('an update that doesn’t start is taken back, with the data as it was', async (t) => {
    const system = linux(t);
    const port = await freePort();
    const { link } = await system.run(setupFile(t, '1.0.0'), install(port));
    const mira = person('Mira');
    await enter(t, mira, link, port);
    // This version ruins the data before it gives up.
    const main = `import { writeFileSync } from 'node:fs';
      for (const file of ['server.db', 'mailboxes.db']) writeFileSync(process.argv[process.argv.indexOf('--data') + 1] + '/' + file, 'ruined');
      console.error('This version is broken.'); process.exit(1);`;
    const update = await system.run(setupFile(t, '2.0.0', { main }), ['--yes']);
    assert.equal(update.code, 1);
    assert.match(update.text, /This version is broken\.[^]*your server runs with 1\.0\.0 again\. Nothing is lost/);
    assert.equal(await system.version(), '1.0.0');
    assert.ok(!system.has('opt/caelislux/program/2.0.0') && !system.has('opt/caelislux/data/before-update'));
    assert.match(system.read('opt/caelislux/data/mailboxes.db'), /^SQLite format 3/);
    await enter(t, mira, link, port);
  });

  test('a new address, a new owner link and the menu', async (t) => {
    const system = linux(t);
    const [port, setup] = [await freePort(), setupFile(t, '1.0.0')];
    await system.run(setup, install(port));
    const address = await system.run(setup, [], { input: '2\nhttps://example.org\n203.0.113.7\nn\n' });
    assert.equal(address.code, 0, address.text);
    assert.match(address.text, /without "https:\/\/"[^]*now lead to 203\.0\.113\.7[^]*One step is left[^]*TCP, outside port \d+, inside port \d+, to caelislux \(192\.168\.1\.201\)[^]*open https:\/\/203\.0\.113\.7:\d+/);
    const conf = system.read('opt/caelislux/server.conf');
    assert.match(conf, /^address = 203\.0\.113\.7$/m);
    assert.ok(!conf.includes('#address'));
    assert.equal((await system.run(setup, ['--address', 'chat.example.org'])).code, 0);
    assert.deepEqual(system.read('opt/caelislux/server.conf').match(/^address = .*$/gm), ['address = chat.example.org']);
    const { link } = await system.run(setup, ['--new-owner-link'], { input: 'y\n' });
    assert.deepEqual(parseInviteLink(link).addresses, [`chat.example.org:${port}`, `127.0.0.1:${port}`]);
    assert.ok(!system.has('run/systemd/system/caelislux.service.d'));
    await enter(t, person('Mira'), link, port);
    assert.match((await system.run(setup, [], { input: '\n' })).text, /4\) Make a backup\n +5\) Restore a backup\n[^]*7\) Nothing/);
  });

  test('keeps a name at DuckDNS up to date', async (t) => {
    const duck = await fakeNames(t);
    const system = linux(t, { env: { FAKE_NAMES: duck.url } });
    const [port, setup] = [await freePort(), setupFile(t, '1.0.0')];
    // The token is asked for until it fits, and never shown. Ctrl+V and an empty line don't count as "no".
    const made = await system.run(setup, ['--port', String(port)], { input: `Home\ny\nhome.duckdns.org\n\x16\n\ntoo short\n${'b'.repeat(36)}\n\n\x1b[200~${duck.token}xy\x7f\b\x1b[201~\n` });
    assert.equal(made.code, 0, made.text);
    assert.match(made.text, /Ctrl\+V doesn’t paste[^]*Nothing has arrived[^]*36 characters[^]*This has 8[^]*\? \*{36}\n[^]*DuckDNS doesn’t accept this[^]*home\.duckdns\.org leads to 203\.0\.113\.7[^]*Your server is running[^]*One step is left/);
    assert.ok(!made.text.includes(duck.token) && !system.calls().join().includes(duck.token));
    assert.deepEqual(parseInviteLink(made.link).addresses, [`home.duckdns.org:${port}`, `127.0.0.1:${port}`]);
    assert.match(system.read('opt/caelislux/duckdns.conf'), new RegExp(`^name = home\ntoken = ${duck.token}$`, 'm'));
    assert.ok(system.calls().includes('systemctl enable --now caelislux-duckdns.timer'));
    duck.address = '203.0.113.8';
    assert.equal(await system.command('systemctl tick duckdns'), 'home.duckdns.org leads to 203.0.113.8 now.'); // what the timer runs

    // The same name without a new token stays, another address ends it.
    assert.equal((await system.run(setup, ['--address', 'home.duckdns.org'], { input: '\n' })).code, 0);
    assert.ok(system.has('opt/caelislux/duckdns.conf'));
    // Skipping says so.
    assert.match((await system.run(setup, ['--address', 'other.duckdns.org'], { input: 'skip\n' })).text, /Skipped\. This server doesn’t keep[^]*The old name home\.duckdns\.org is no longer kept up to date[^]*now lead to other/);
    assert.ok(!system.has('opt/caelislux/duckdns.conf'));
    assert.equal((await system.run(setup, ['--address', 'home.duckdns.org'], { input: `${duck.token}\n` })).code, 0);
    assert.ok(system.has('opt/caelislux/duckdns.conf'));
    const other = await system.run(setup, ['--address', '203.0.113.9'], { input: '' });
    assert.match(other.text, /no longer kept up to date[^]*now lead to 203\.0\.113\.9/);
    assert.ok(!system.has('opt/caelislux/duckdns.conf') && !system.has('etc/systemd/system/caelislux-duckdns.timer'));
    assert.ok(system.calls().includes('systemctl disable --now caelislux-duckdns.timer'));
  });

  test('the quick way: a name, one link, and the router opens by itself', async (t) => {
    const [names, router] = [await fakeNames(t, { token: 'k3yk3yk3yk3yk3yk3yk3yk3y' }), await fakeRouter(t)];
    const system = linux(t, { proxmox: true, env: { FAKE_NAMES: names.url, FAKE_ROUTER: `127.0.0.1:${router.target.port}` } });
    const [port, setup] = [await freePort(), setupFile(t, '1.0.0')];
    const link = `https://freemyip.com//update?token=${names.token}&domain=home.freemyip.com`; // two slashes, as their page shows it
    const made = await system.run(setup, ['--port', String(port)], { input: `Home\n\nhttps://freemyip.com//update?domain=home\n${link}\n\n` });
    assert.equal(made.code, 0, made.text);
    assert.match(made.text, /This link isn’t complete[^]*gets the name home\.freemyip\.com[^]*home\.freemyip\.com leads to 203\.0\.113\.7[^]*Your server is running[^]*Your router lets friends in[^]*open https:\/\/home\.freemyip\.com:\d+[^]*owner link[^]*in container 100/);
    assert.ok(!/One step is left|WARN/.test(made.text) && !system.calls().join().includes(names.token));
    assert.equal(router.mappings.get(String(port)).label, 'CaelisLux');
    const conf = path.join(system.state, 'ct/100/root/opt/caelislux');
    assert.match(readFileSync(path.join(conf, 'server.conf'), 'utf8'), /^address = home\.freemyip\.com$[^]*^open-port = yes$/m);
    assert.match(readFileSync(path.join(conf, 'freemyip.conf'), 'utf8'), /^name = home\ntoken = k3y/m);
    assert.ok(system.calls().includes('systemctl enable --now caelislux-freemyip.timer'));
    // Everything that wasn't asked for has a sensible value.
    assert.ok(system.calls().some((call) => call.startsWith('pct create 100') && call.includes('local-lvm:32') && call.includes('ip=dhcp')));

    // Whoever joins learns the name and the number, and later invites have them too.
    const mira = person('Mira');
    const session = await enter(t, mira, made.link, port);
    assert.deepEqual(session.welcome.server.addresses.slice(0, 2), [`home.freemyip.com:${port}`, `203.0.113.7:${port}`]);
    // Another provider's box: it doesn't open ports, or nobody gets in anyway.
    router.refuses = true;
    router.mappings.clear();
    assert.match((await system.run(setup, ['--yes', '--address', '203.0.113.7'])).text, /no longer kept up to date[^]*One step is left[^]*usually at http:\/\/192\.168\.1\.1/);
    router.address = '100.70.1.1';
    router.refuses = false;
    assert.match((await system.run(setup, ['--yes', '--open-port'])).text, /provider shares one address/);
  });

  test('on Proxmox, an older server gets its update first, then DuckDNS, and SSH goes off', async (t) => {
    const duck = await fakeNames(t);
    const system = linux(t, { proxmox: true, env: { FAKE_NAMES: duck.url } });
    const port = await freePort();
    const first = await system.run(setupFile(t, '1.0.0', { old: true }), ['--yes', '--port', String(port)]);
    assert.equal(first.code, 0, first.text);
    const mira = person('Mira');
    await enter(t, mira, first.link, port);
    const container = path.join(system.state, 'ct/100/root');
    mkdirSync(path.join(container, 'etc/ssh'));
    writeFileSync(path.join(container, 'etc/ssh/sshd_config'), '');
    writeFileSync(path.join(container, 'etc/shadow'), 'root:*:20000:0:99999:7:::\n');
    const token = path.join(system.folder, 'token');
    writeFileSync(token, `${duck.token}\n`);
    const [setup, options] = [setupFile(t, '1.1.0'), ['--yes', '--address', 'home.duckdns.org', '--duckdns-token-file', token.replaceAll('\\', '/')]];
    const done = await system.run(setup, options);
    assert.equal(done.code, 0, done.text);
    assert.match(done.text, /needs a newer version[^]*runs with 1\.1\.0 now[^]*home\.duckdns\.org leads to 203\.0\.113\.7[^]*now lead to home\.duckdns\.org/);
    assert.ok(!(done.text + system.calls().join()).includes(duck.token));
    assert.throws(() => readFileSync(path.join(container, 'root/caelislux-token')));
    const closed = () => system.calls().filter((call) => call === 'systemctl disable --now ssh.socket ssh.service').length;
    assert.equal(closed(), 1);
    await enter(t, mira, first.link, port);
    // With a password for root, someone wants to use SSH.
    writeFileSync(path.join(container, 'etc/shadow'), 'root:$y$j9T$abc$def:20000:0:99999:7:::\n');
    // In 0.5.1, the timer ran another program, which is gone after the update.
    const unit = path.join(container, 'etc/systemd/system/caelislux-duckdns.service');
    writeFileSync(unit, readFileSync(unit, 'utf8').replace('name.mjs --service duckdns', 'duckdns.mjs'));
    assert.equal((await system.run(setupFile(t, '1.2.0'), ['--yes', '--update'])).code, 0);
    assert.equal(closed(), 1);
    assert.match(readFileSync(unit, 'utf8'), /^ExecStart=\S+ \S+\/server\/name\.mjs --service duckdns --config \S+\/duckdns\.conf$/m);
    assert.ok(readFileSync(path.join(container, 'opt/caelislux/duckdns.conf')).length);
    assert.match((await system.run(setup, ['--yes', '--address', '203.0.113.7', '--duckdns-token-file', token.replaceAll('\\', '/')])).text, /only works together/);
  });

  test('asks its questions again until the answers fit, and changes nothing without a yes', async (t) => {
    const system = linux(t);
    const [port, setup] = [await freePort(), setupFile(t, '1.0.0')];
    const options = ['--port', String(port)];
    const no = await system.run(setup, options, { input: 'Home\nn\nc\nlots\n5\n\nn\n' });
    assert.equal(no.code, 1);
    assert.match(no.text, /Enter a whole number of gigabytes[^]*Stopped\. Nothing was changed/);
    assert.ok(!system.has('opt/caelislux'));
    assert.match((await system.run(setup, options, { input: 'Home\n' })).text, /Stopped\. Nothing was changed/); // the window was closed
    const yes = await system.run(setup, options, { input: '  Home  \nn\nc\n1\n\n\n' });
    assert.match(yes.text, /works in your home network/);
    assert.equal(yes.code, 0, yes.text);
    assert.match(system.read('opt/caelislux/server.conf'), /^name = Home$[^]*^#address = [^]*^storage = 1$[^]*^storage-each = 1$/m);
  });

  test('finds the name and its token in whatever is pasted', async (t) => {
    const system = linux(t);
    const setup = setupFile(t, '1.0.0');
    const [token, uuid] = ['k3yk3yk3yk3yk3yk3yk3yk3y', 'a1b2c3d4-0000-4000-8000-123456789abc'];
    const gives = async (pasted, pattern) => {
      const { text } = await system.run(setup, [], { input: `Home\n\n${pasted}\nn\n` });
      assert.match(text, pattern);
      assert.match(text, /This sets up CaelisLux[^]*Stopped\. Nothing was changed/);
    };
    await Promise.all([
      gives(`https://freemyip.com//update?token=${token}\nCosy.freemyip.com`, /Which name did you claim\?[^]*gets the name cosy\.freemyip\.com/),
      gives(`https://freemyip.com//update?token=${token}\ncosy place!\n\ncosy`, /as you’ve claimed it[^]*gets the name cosy\.freemyip\.com/),
      gives(`curl "https://freemyip.com/update?token=${token}&amp;domain=Cosy.freemyip.com"`, /address\?[^]*gets the name cosy\.freemyip\.com/),
      gives(`${token}\ncosy`, /gets the name cosy\.freemyip\.com/),
      gives(`token=${token}\ncosy`, /gets the name cosy\.freemyip\.com/),
      gives(`${uuid}\ncosy`, /gets the name cosy\.duckdns\.org/),
      gives(`https://www.duckdns.org/update?domains=cosy&token=${uuid}&ip=`, /gets the name cosy\.duckdns\.org/),
      gives(`cosy\ncosy.freemyip.com\n${token}`, /isn’t a whole address[^]*freemyip\.com token\? \*{24}\n/),
    ]);
  });

  test('stops before it changes anything when something isn’t right', async (t) => {
    const system = linux(t);
    const setup = setupFile(t, '1.0.0');
    const bytes = readFileSync(setup);
    const says = async (file, options, pattern, more) => {
      const { code, text } = await system.run(file, options, more);
      assert.equal(code, 1, text);
      assert.match(text, pattern);
    };
    const damaged = `${setup}.damaged`;
    writeFileSync(damaged, Buffer.concat([bytes.subarray(0, -1), Buffer.from([bytes.at(-1) ^ 1])]));
    const short = `${setup}.short`;
    writeFileSync(short, bytes.subarray(0, -100));
    await Promise.all([
      says(damaged, ['--yes'], /damaged or incomplete/),
      says(short, ['--yes'], /damaged or incomplete/),
      says(setup, ['--yes'], /This one is aarch64/, { env: { FAKE_MACHINE: 'aarch64' } }),
      says(setup, ['--yes', '--port', '80'], /from 1024 to 65535/),
      says(setup, ['--yes', '--address', 'a b'], /Enter an address/),
      says(setup, ['--yes', '--name'], /--name needs a value/),
      says(setup, ['--yes', '--fast'], /Unknown option: --fast/),
      says(setup, ['--yes', '--delete-data'], /only works together with --remove/),
      says(setup, ['--update'], /There is no CaelisLux server/),
    ]);
    writeFileSync(path.join(system.root, 'etc/os-release'), 'ID=fedora\n');
    await says(setup, ['--yes'], /made for Debian, Ubuntu and Proxmox/);
    assert.ok(!system.has('opt'));
  });

  test('a setup that doesn’t work out leaves nothing behind', async (t) => {
    const system = linux(t);
    const { code, text } = await system.run(setupFile(t, '1.0.0', { nodeWorks: false }), ['--yes']);
    assert.equal(code, 1);
    assert.match(text, /What was made is removed again/);
    assert.ok(!system.has('opt/caelislux') && !system.has('etc/systemd/system/caelislux.service'));
  });

  test('on Proxmox, it makes a container and sets the server up inside', async (t) => {
    const system = linux(t, { proxmox: true });
    const [port, setup] = [await freePort(), setupFile(t, '1.0.0')];
    // Name, only at home, change: space, port, number (101 is taken), container name, address (one is wrong, one is used), backup, go on.
    const made = await system.run(setup, ['--port', String(port)], { input: 'Home\nn\nc\n20\n\n101\n100\n\n192.168.2.5\n192.168.1.77\n192.168.1.201\n\n\n' });
    assert.equal(made.code, 0, made.text);
    assert.match(made.text, /Number 101 is already used[^]*start with 192\.168\.1\.[^]*192\.168\.1\.77 is already used[^]*Your server is running/);
    assert.match(made.text, /works in your home network[^]*in container 100/);
    const calls = system.calls();
    const create = calls.find((call) => call.startsWith('pct create'));
    assert.equal(create, 'pct create 100 local:vztmpl/debian-13-standard_13.6-1_amd64.tar.zst --hostname caelislux --ostype debian --unprivileged 1 --features nesting=1 ' +
      '--cores 2 --memory 1024 --swap 512 --rootfs local-lvm:32 --net0 name=eth0,bridge=vmbr0,ip=192.168.1.201/24,gw=192.168.1.1 --onboot 1 --timezone host --tags caelislux --description CaelisLux server');
    assert.ok(calls.includes('pvesh create /cluster/backup --vmid 100 --schedule sun 03:00 --storage local --mode snapshot --compress zstd --prune-backups keep-last=2 --enabled 1 --comment CaelisLux'));
    assert.ok(calls.some((call) => call.startsWith('apt-get') && call.includes('dist-upgrade')) && calls.some((call) => call.includes('unattended-upgrades')));
    assert.ok(!system.has('opt') && !system.has('etc/systemd')); // nothing on Proxmox itself
    const container = path.join(system.state, 'ct/100/root');
    assert.match(readFileSync(path.join(container, 'opt/caelislux/server.conf'), 'utf8'), /^name = Home$/m);
    assert.throws(() => readFileSync(path.join(container, 'root/caelislux-setup.sh')));
    await enter(t, person('Mira'), made.link, port);

    // The next time, it finds the container.
    const update = await system.run(setupFile(t, '1.1.0'), ['--yes', '--update']);
    assert.equal(update.code, 0, update.text);
    assert.match(update.text, /runs with 1\.1\.0 now/);
    assert.match((await system.run(setup, [], { input: '5\n' })).text, /in container 100/);
  });

  test('on Proxmox, it checks the space first and only deletes the container it has just made', async (t) => {
    const system = linux(t, { proxmox: true });
    const setup = setupFile(t, '1.0.0');
    const full = await system.run(setup, ['--yes', '--storage', '20'], { env: { FAKE_FREE: String(20 * 1024 ** 2) } });
    assert.match(full.text, /needs 32 GB, but “local-lvm” has only 20 GB free/);
    assert.ok(!system.calls().some((call) => call.startsWith('pct create')));
    // Without a wish, it takes what fits.
    assert.match((await system.run(setup, [], { input: 'Home\nn\nn\n', env: { FAKE_FREE: String(20 * 1024 ** 2) } })).text, /20 GB in local-lvm \(20 GB free\)[^]*up to 8 GB for files/);
    assert.match((await system.run(setup, ['--yes'], { env: { FAKE_FREE: String(9 * 1024 ** 2) } })).text, /needs 17 GB[^]*Nothing was changed/);
    const broken = await system.run(setup, ['--ip', 'automatic', '--hostname', 'chat', '--container', '105', '--no-backup'], { input: 'Home\nn\n\n\n', env: { FAKE_START_FAILS: 'yes', FAKE_PROXMOX: '8.4.1' } });
    assert.equal(broken.code, 1);
    assert.match(broken.text, /doesn’t start[^]*It is deleted[^]*could not be set up/);
    const calls = system.calls();
    assert.ok(calls.some((call) => call.includes('debian-12-standard_12.12-1') && call.includes('ip=dhcp') && call.includes('--hostname chat')));
    assert.deepEqual(calls.filter((call) => call.startsWith('pct destroy')), ['pct destroy 105 --purge']);
    assert.ok(!calls.some((call) => call.includes('/cluster/backup')));
  });
});
