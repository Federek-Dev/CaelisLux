import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { describe, test } from 'node:test';
import { writeBackup } from '../node/backup.mjs';
import { parseInviteLink } from '../shared/link.mjs';
import { NO_LINUX, fakeNames, freePort, linux, setupFile } from './helpers/linux.mjs';
import { afterwards, person, temporaryFolder, until } from './helpers/world.mjs';

/** Backups of a server on Linux: tools/linux/setup.sh and server/backup.mjs, on the stand-in system. */

const WORDS = 'some secret words';
const nonce = () => randomBytes(16).toString('base64url');
const backups = (folder) => readdirSync(folder).filter((name) => name.endsWith('.caelisbackup'));
const passwordFile = (t, text = WORDS) => { const file = path.join(temporaryFolder(t), 'password'); writeFileSync(file, `${text}\n`); return file.replaceAll('\\', '/'); };
const lines = (...answers) => ({ input: answers.map((answer) => `${answer}\n`).join('') });

/** A member of a server on the stand-in system, whose app knows the server's key and not only its address. */
function member(t, name, link) {
  const { serverId, code } = parseInviteLink(link);
  const someone = person(name);
  let joined = false;
  return {
    async enter(port) {
      const session = await someone.signIn(t, { server: { id: serverId, port }, ...joined ? {} : { join: { code, name, username: null } } });
      joined = true;
      return session;
    },
    async write(port, text) {
      const session = await this.enter(port);
      await session.ask('message.send', { channel: session.welcome.channels[0].id, nonce: nonce(), text });
    },
    async read(port) {
      const session = await this.enter(port);
      return (await session.ask('history', { channel: session.welcome.channels[0].id })).messages.map(({ text }) => text);
    },
  };
}

describe('backups of a server on a stand-in for Linux', { skip: NO_LINUX, concurrency: 6 }, () => {
  test('one file brings the server back, on the same system and on a new one', async (t) => {
    const names = await fakeNames(t, { token: 'k3yk3yk3yk3yk3yk3yk3yk3y' });
    const system = linux(t, { env: { FAKE_NAMES: names.url } });
    const [port, setup, token] = [await freePort(), setupFile(t, '1.0.0'), passwordFile(t, names.token)];
    const made = await system.run(setup, ['--yes', '--name', 'Moon Club', '--port', String(port), '--storage', '7', '--address', 'home.freemyip.com', '--token-file', token]);
    assert.equal(made.code, 0, made.text);
    const mira = member(t, 'Mira', made.link);
    await mira.write(port, 'Before the backup');

    // Only Enter takes the password that it suggests.
    const saved = await system.run(setup, [], lines(4, ''));
    assert.equal(saved.code, 0, saved.text);
    const password = /Nobody can reset it: (\S+)/.exec(saved.text)[1];
    assert.match(password, /^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/);
    const folder = path.dirname(setup);
    const [name] = backups(folder);
    assert.match(name, /^CaelisLux-server-\d{4}-\d\d-\d\d\.caelisbackup$/);
    assert.match(saved.text, /server is offline for a moment[^]*Your backup is ready[^]*lost together with it/);
    assert.ok(!system.has('opt/caelislux/data/making-backup'));
    const file = path.join(folder, name);
    for (const secret of ['Moon Club', 'Before the backup', names.token]) assert.ok(!readFileSync(file).includes(secret));
    for (const secret of [password, names.token]) assert.ok(!system.calls().join().includes(secret));
    await mira.write(port, 'After the backup');

    // The same system: a wrong password, then the right one.
    const back = await system.run(setup, [], lines(5, 'not this one', ` ${password}`, ''));
    assert.equal(back.code, 0, back.text);
    assert.match(back.text, /doesn’t open the backup[^]*“Moon Club”, as it was on \d{4}-[^]*Go on\?[^]*Your server is back[^]*before-restore-/);
    assert.ok(!/settings are different/.test(back.text));
    assert.deepEqual(await mira.read(port), ['Before the backup']);
    const [old] = readdirSync(path.join(system.root, 'opt/caelislux/data')).filter((entry) => entry.startsWith('before-restore-'));
    assert.ok(system.has(`opt/caelislux/data/${old}/server.db`) && system.has(`opt/caelislux/data/${old}/server-key.json`));
    assert.ok(!system.has('opt/caelislux/data/restoring-backup') && existsSync(file));
    await system.command('systemctl stop caelislux');

    // A new system with a newer setup file: it finds the backup next to it and asks for nothing that is in there.
    const [fresh, newer] = [linux(t, { env: { FAKE_NAMES: names.url } }), setupFile(t, '1.1.0')];
    copyFileSync(file, path.join(path.dirname(newer), name));
    const moved = await fresh.run(newer, [], lines('', password, ''));
    assert.equal(moved.code, 0, moved.text);
    assert.match(moved.text, /There is a backup here[^]*switch it off now[^]*up to 7 GB[^]*home\.freemyip\.com leads to[^]*Your server is running[^]*Members come back by themselves/);
    assert.equal(moved.link, null); // it has its owner
    assert.match(fresh.read('opt/caelislux/server.conf'), new RegExp(`^address = home\\.freemyip\\.com$[^]*^port = ${port}$[^]*^storage = 7$`, 'm'));
    assert.match(fresh.read('opt/caelislux/freemyip.conf'), /^name = home\ntoken = k3y/m);
    assert.deepEqual(await mira.read(port), ['Before the backup']);
  });

  test('on Proxmox, a backup leaves the container and makes a new one', async (t) => {
    const system = linux(t, { proxmox: true });
    const [port, setup, secret] = [await freePort(), setupFile(t, '1.0.0'), passwordFile(t)];
    const made = await system.run(setup, ['--yes', '--name', 'Moon Club', '--port', String(port)]);
    assert.equal(made.code, 0, made.text);
    const mira = member(t, 'Mira', made.link);
    await mira.write(port, 'Before the backup');
    const inside = (id, file = '') => path.join(system.state, `ct/${id}/root`, file);

    // As "Set up a server.cmd" does it: 10 says that there is something to fetch, and only the newest one is there.
    const handover = path.join(path.dirname(setup), 'caelislux-backup');
    mkdirSync(handover);
    writeFileSync(path.join(handover, 'CaelisLux-server-2020-01-01.caelisbackup'), 'old');
    const saved = await system.run(setup, ['--from-windows'], lines(2, 'too short', WORDS));
    assert.equal(saved.code, 10, saved.text);
    assert.match(saved.text, /at least 10[^]*Your backup is ready/);
    assert.equal(backups(handover).length, 1);
    assert.deepEqual(readdirSync(inside(100, 'root')), []);
    assert.ok(!system.calls().join().includes(WORDS));
    await mira.write(port, 'After the backup');

    // Back into the same container, with the file that Windows has just copied there.
    const upload = path.join(path.dirname(setup), 'my backup.caelisbackup');
    copyFileSync(path.join(handover, backups(handover)[0]), upload);
    const back = await system.run(setup, ['--from-windows', '--restore', upload.replaceAll('\\', '/')], lines(WORDS, ''));
    assert.equal(back.code, 0, back.text);
    assert.match(back.text, /Your server is back/);
    assert.ok(!existsSync(upload) && !readdirSync(inside(100, 'root')).length);
    assert.deepEqual(await mira.read(port), ['Before the backup']);

    // Another container, with room for the backup too.
    await system.command('STATE="$STATE/ct/100/state" systemctl stop caelislux');
    const other = await system.run(setup, ['--install', '--yes', '--container', '105', '--restore', path.join(handover, backups(handover)[0]).replaceAll('\\', '/'), '--password-file', secret]);
    assert.equal(other.code, 0, other.text);
    assert.match(other.text, /Copying the backup into container 105/);
    assert.ok(system.calls().some((call) => /^pct create \d+ .*local-lvm:33 /.test(call)));
    assert.deepEqual(await mira.read(port), ['Before the backup']);
    assert.ok(!(other.text + system.calls().join()).includes(WORDS));
  });

  test('a backup that doesn’t start is taken back, and so is one that can’t be made', async (t) => {
    const system = linux(t);
    const [port, taken, setup, secret] = [await freePort(), await freePort(), setupFile(t, '1.0.0'), passwordFile(t)];
    const made = await system.run(setup, ['--yes', '--port', String(taken)]);
    const mira = member(t, 'Mira', made.link);
    await mira.write(taken, 'First');
    const file = path.join(system.folder, 'one.caelisbackup').replaceAll('\\', '/');
    assert.equal((await system.run(setup, ['--yes', '--backup', '--to', file, '--password-file', secret])).code, 0);
    // Now it uses another port, and something else has the old one.
    const conf = path.join(system.root, 'opt/caelislux/server.conf');
    writeFileSync(conf, readFileSync(conf, 'utf8').replace(`port = ${taken}`, `port = ${port}`));
    await system.command('systemctl restart caelislux');
    await until(() => mira.enter(port).catch(() => null), 'the server on its new port');
    const other = net.createServer((socket) => { socket.on('error', () => {}); socket.destroy(); });
    await new Promise((resolve) => other.listen(taken, '127.0.0.1', resolve));
    afterwards(t, () => new Promise((resolve) => other.close(resolve)));
    await mira.write(port, 'Second');
    const failed = await system.run(setup, ['--yes', '--restore', file, '--password-file', secret]);
    assert.equal(failed.code, 1);
    assert.match(failed.text, /settings are different too[^]*didn’t start, so everything is as it was/);
    assert.deepEqual(await mira.read(port), ['First', 'Second']);
    assert.deepEqual(readdirSync(path.join(system.root, 'opt/caelislux/data')).filter((entry) => /restor|making/.test(entry)), []);

    // Without its settings it works. The port stays.
    const kept = await system.run(setup, ['--restore', file, '--password-file', secret], lines('', 'n'));
    assert.equal(kept.code, 0, kept.text);
    assert.deepEqual(await mira.read(port), ['First']);

    // A backup never replaces another one.
    const before = statSync(file).mtimeMs;
    assert.match((await system.run(setup, ['--yes', '--backup', '--to', file, '--password-file', secret])).text, /already\. Nothing was changed/);
    assert.equal(statSync(file).mtimeMs, before);
    // One that goes wrong in the middle: the server runs again, and there is no half backup.
    for (const step of ['copy', 'make']) {
      const none = await system.run(setup, ['--yes', '--backup', '--password-file', secret], { env: { FAKE_FAILS: step } });
      assert.equal(none.code, 1);
      assert.match(none.text, /There is no backup\. Your server goes on as before/);
      assert.deepEqual(await mira.read(port), ['First']);
    }
    assert.ok(!backups(path.dirname(setup)).length && !system.has('opt/caelislux/data/making-backup/server.caelisbackup'));
    // Without --yes and a password, nobody is asked, so nothing happens.
    assert.match((await system.run(setup, ['--yes', '--backup'])).text, /needs a password[^]*Nothing was changed/);
  });

  test('refuses what isn’t a backup of a server, before it changes anything', async (t) => {
    const system = linux(t);
    const [setup, secret, folder] = [setupFile(t, '1.0.0'), passwordFile(t), temporaryFolder(t)];
    const about = (kind, app = '1.0.0') => ({ name: 'about.json', bytes: Buffer.from(JSON.stringify({ app, made: Date.now(), kind })) });
    const settings = (config) => ({ name: 'settings.json', bytes: Buffer.from(JSON.stringify({ title: 'Trick', config, name: null })) });
    const whole = [['server-key.json', '{}'], ['server.db', 'ruined']].map(([name, text]) => ({ name: `server/${name}`, bytes: Buffer.from(text) }));
    const attempt = async (entries, options = []) => {
      const file = path.join(folder, `${nonce()}.caelisbackup`);
      if (entries) await writeBackup({ file, password: WORDS, entries }); else writeFileSync(file, 'something else');
      const { code, text } = await system.run(setup, ['--yes', '--restore', file.replaceAll('\\', '/'), '--password-file', secret, ...options]);
      assert.equal(code, 1, text);
      assert.ok(!system.has('opt/caelislux') && /Nothing was changed/.test(text), text);
      return text;
    };
    const [wrong, app, newer, none, escape, config, empty] = await Promise.all([
      attempt([about('server')], ['--password-file', passwordFile(t, 'another password')]),
      attempt([about('app'), { name: 'account.json', bytes: Buffer.from('{}') }]),
      attempt([about('server', '1.1.0')]),
      attempt(null),
      attempt([about('server'), settings('port = 47480'), { name: 'server/files/../../../../etc/passwd', bytes: Buffer.from('x') }]),
      attempt([about('server'), settings('port = 47480\ncommand = rm'), ...whole]),
      attempt([about('server'), settings('name = Trick'), whole[0]]),
    ]);
    // A ruined database only shows when it's unpacked. Then everything goes away again.
    const file = path.join(folder, 'ruined.caelisbackup');
    await writeBackup({ file, password: WORDS, entries: [about('server'), settings('name = Trick'), ...whole] });
    const ruined = await system.run(setup, ['--yes', '--restore', file.replaceAll('\\', '/'), '--password-file', secret, '--port', String(await freePort())]);
    assert.match(ruined.text, /damaged[^]*could not be set up\. What was made is removed again/);
    assert.ok(!system.has('opt/caelislux'));
    assert.match(wrong, /doesn’t open the backup[^]*Nothing was changed/);
    assert.match(app, /backup from the app[^]*Nothing was changed/);
    assert.match(newer, /made by a newer CaelisLux/);
    assert.match(none, /isn’t a backup/);
    assert.match(escape, /damaged/);
    assert.match(config, /command = rm/);
    assert.match(empty, /damaged/);
    for (const [options, answer] of [[['--backup'], /no CaelisLux server on this system/], [['--restore', 'nothing.caelisbackup'], /can’t be read/], [['--to', 'x'], /only works together with --backup/], [['--password-file', passwordFile(t, 'short')], /at least 10/]]) {
      assert.match((await system.run(setup, ['--yes', ...options])).text, answer);
    }
  });
});
