import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { FirewallError, allowScript, askingScript, createFirewall, encodeCommand, lookScript } from '../app/lib/firewall.mjs';
import { createHosting, readNews, rightsFor, startProgram } from '../app/lib/hosting.mjs';
import { createProfile } from '../app/lib/profile.mjs';
import { createServerBook } from '../app/lib/servers.mjs';
import { NameError, readNameLink } from '../node/names.mjs';
import { randomBytes, toBase64Url } from '../shared/crypto.mjs';
import { newSecrets } from '../shared/identity.mjs';
import { parseInviteLink } from '../shared/link.mjs';
import { fakeRouter } from './helpers/router.mjs';
import { HOSTING_PORTS, afterwards, person, temporaryFolder, until } from './helpers/world.mjs';

/** Stands in for Windows Firewall, so no test ever changes the real one. */
function fakeFirewall(state = 'missing') {
  const wall = { supported: true, state, asked: [], declines: false, async look() { return wall.state; },
    async allow(wish) { wall.asked.push(wish); if (wall.declines) throw new FirewallError('No.', 'declined'); wall.state = 'fine'; } };
  return wall;
}

/** Someone with an app that can host. Everything stays on this PC. `restart()` closes the app and opens it again. */
async function host(t, { router = null, wall = fakeFirewall(), ...more } = {}) {
  const folder = path.join(temporaryFolder(t), 'my server');
  const me = { folder, wall, news: [], children: [], through: [], account: { secrets: newSecrets(), servers: [], profile: { name: 'Mira', username: 'mira' } } };
  me.start = () => {
    const save = async () => { me.account = JSON.parse(JSON.stringify(me.account)); };
    const account = me.account;
    me.book = createServerBook({ data: account, save, onEvent() {}, app: '0.0.0', profile: createProfile(account.profile), retryFactor: 0.05 });
    me.hosting = createHosting({ account, save, book: me.book, folder, firewall: wall, trial: { router: router?.target ?? { address: '127.0.0.1', port: 9 }, ports: HOSTING_PORTS }, onChange: (news) => me.news.push(news),
      // Comes in from "outside": this PC's own address stands for the one of the home.
      through: async ({ host: name, port }) => { me.through.push(`${name}:${port}`); return net.connect(port, '127.0.0.1'); },
      start: (place) => { const child = startProgram(place); me.children.push(child); return child; }, times: { restart: [50, 50, 100], name: 50 }, ...more });
    me.saved = account;
  };
  me.close = async () => { me.book.close(); await me.hosting.close(); };
  me.restart = async (between = () => {}) => { await me.close(); between(); me.account = JSON.parse(JSON.stringify(me.saved)); me.start(); };
  me.is = (check, what) => until(() => check(me.hosting.snapshot()), what);
  me.online = () => until(() => me.book.snapshot()[0]?.state === 'online', 'the own server to be online');
  me.invite = async () => parseInviteLink((await me.book.get(me.hosting.snapshot().server).invite({ uses: null, days: null })).link).addresses;
  me.start();
  afterwards(t, () => me.close());
  return me;
}

test('someone hosts a server on their PC, and it is back after the app was closed', async (t) => {
  const me = await host(t);
  assert.deepEqual([me.hosting.snapshot().state, me.hosting.snapshot().left], ['none', false]);
  const { server } = await me.hosting.create({ name: 'Moon Club' });
  await me.online();
  const [entry] = me.book.snapshot();
  assert.deepEqual([entry.id, entry.name, entry.hosted, entry.members[0].role], [server, 'Moon Club', true, 'owner']);
  const { state, open, port, address } = me.hosting.snapshot();
  assert.deepEqual([state, open, address], ['running', false, null]);
  assert.ok(HOSTING_PORTS.includes(port));
  assert.ok((await me.invite()).every((one) => one === `127.0.0.1:${port}`));
  assert.deepEqual(me.wall.asked, []); // nobody was asked for anything yet
  await assert.rejects(me.hosting.create({ name: 'Another' }), /already/);
  await assert.rejects(me.book.forget(server), { code: 'hosted' });

  await me.restart();
  await me.online();
  assert.equal(me.hosting.snapshot().server, server);
  await me.hosting.stop();
  assert.equal(me.hosting.snapshot().state, 'stopped');
  await until(() => me.book.snapshot()[0].state === 'offline', 'the app to notice');
  await me.restart(); // it stays stopped
  assert.equal(me.hosting.snapshot().state, 'stopped');
  await me.hosting.start();
  await me.online();
  assert.ok(me.children.slice(0, -1).every((child) => child.exitCode === 0), 'every server ended by itself');
});

test('a server on this PC can be one that is only for calls', async (t) => {
  const me = await host(t);
  const { server, only } = await me.hosting.create({ name: 'Calls', onlyCalls: true });
  await me.online();
  const [entry] = me.book.snapshot();
  assert.deepEqual([only, entry.only, entry.hosted, entry.name, entry.channels, entry.calls, entry.members[0].role], [true, true, true, 'Calls', [], true, 'owner']);
  await me.restart();
  await me.online();
  assert.deepEqual([me.hosting.snapshot().server, me.book.snapshot()[0].only, me.book.snapshot()[0].channels], [server, true, []]);
});

test('friends get in once Windows and the router let them, on a port that is free there', async (t) => {
  const router = await fakeRouter(t);
  const me = await host(t, { router });
  const { server } = await me.hosting.create({ name: 'Moon Club' });
  const { port } = me.hosting.snapshot();
  router.mappings.set(String(port), { client: '192.168.1.60', label: 'another server' });
  me.wall.declines = true;
  await assert.rejects(me.hosting.open(), { code: 'declined' });
  assert.deepEqual([me.hosting.snapshot().open, me.hosting.snapshot().busy], [false, false]);

  me.wall.declines = false;
  await me.hosting.open();
  const now = await me.is(({ check }) => check === 'reached' && me.hosting.snapshot(), 'the check from outside');
  assert.ok(now.port !== port && HOSTING_PORTS.includes(now.port));
  assert.deepEqual([now.open, now.firewall, now.router, now.address], [true, 'fine', 'open', `203.0.113.7:${now.port}`]);
  assert.deepEqual([me.wall.asked, me.through], [[{ unblock: false }, { unblock: false }], [now.address]]);
  await me.online();
  assert.deepEqual((await me.invite()).slice(0, 1), [now.address]);
  // The next start keeps the port, whatever the router says, because invite links have it.
  await me.restart(() => router.mappings.set(String(now.port), { client: '192.168.1.60', label: 'another server' }));
  const later = await me.is(({ router: said }) => said === 'taken' && me.hosting.snapshot(), 'the answer of the router');
  assert.deepEqual([later.port, later.address, me.wall.asked.length], [now.port, null, 2]);
  await me.hosting.nextPort();
  assert.notEqual(me.hosting.snapshot().port, now.port);
  assert.equal(me.hosting.snapshot().server, server);
});

test('without its rule in the firewall, the server stays on this PC, and rules of others are only changed after a question', async (t) => {
  const me = await host(t, { wall: fakeFirewall('blocked'), trial: null }); // no trial: only the firewall keeps it here
  await me.hosting.create({ name: 'Moon Club' });
  await assert.rejects(me.hosting.open(), { code: 'blocked' });
  assert.deepEqual([me.hosting.snapshot().open, me.wall.asked], [false, []]);
  // Someone takes the rule away while the app is closed.
  me.saved.hosting.open = true;
  me.wall.state = 'missing';
  await me.restart();
  await me.online();
  assert.deepEqual([me.hosting.snapshot().state, me.hosting.snapshot().firewall], ['running', 'missing']);
  assert.ok((await me.invite()).every((one) => one.startsWith('127.0.0.1:')));
});

test('a name from a service leads to the server', async (t) => {
  const told = [];
  let refuse = false;
  const me = await host(t, { names: async (named) => { told.push(named); if (refuse) throw new NameError('It doesn’t accept this.', 'refused'); return { address: '203.0.113.7', changed: false }; } });
  await me.hosting.create({ name: 'Moon Club' });
  await me.hosting.open(); // no router answers
  assert.deepEqual([me.hosting.snapshot().router, me.hosting.snapshot().address, me.hosting.snapshot().check], ['none', null, null]);
  const link = 'https://freemyip.com//update?token=0123456789abcdef';
  await assert.rejects(me.hosting.name({ text: link }), { code: 'name-missing' });
  await assert.rejects(me.hosting.name({ text: 'https://freemyip.com/update?tok' }), /isn’t complete/);
  await assert.rejects(me.hosting.name({ text: '192.168.1.20' }), /Paste the link/);
  refuse = true;
  await assert.rejects(me.hosting.name({ text: link, label: 'moon' }), /accept/);
  assert.equal(me.hosting.snapshot().named, false);
  refuse = false;
  await me.hosting.name({ text: link, label: 'Moon.freemyip.com' });
  const { address, port } = await me.is(({ check }) => check === 'reached' && me.hosting.snapshot(), 'the check from outside');
  assert.equal(address, `moon.freemyip.com:${port}`);
  assert.deepEqual(told.at(-1), { service: 'freemyip', name: 'moon', token: '0123456789abcdef' });
  await me.online();
  assert.equal((await me.invite())[0], address);
  assert.doesNotMatch(JSON.stringify(me.news), /0123456789abcdef/); // the page never sees the token
  const before = told.length;
  await until(() => told.length > before + 1, 'the name to be kept up to date');
  refuse = true;
  await me.is(({ nameProblem }) => nameProblem, 'the refusal to be noticed');
  await me.hosting.name({ text: 'Chat.Example.org:50000' });
  assert.deepEqual([me.hosting.snapshot().address, me.hosting.snapshot().nameProblem], ['chat.example.org:50000', null]);
  await me.hosting.name({ text: null });
  assert.equal(me.hosting.snapshot().named, false);
});

test('a server that stops by itself comes back, and one that can’t start says why', async (t) => {
  const me = await host(t);
  await me.hosting.create({ name: 'Moon Club' });
  me.children.at(-1).kill();
  await until(() => me.children.length === 2 && me.hosting.snapshot().state === 'running', 'a new start');
  await me.online();
  await me.close();
  writeFileSync(path.join(me.folder, 'server-key.json'), 'broken');
  me.account = JSON.parse(JSON.stringify(me.saved));
  me.start();
  const { problem } = await me.is(({ state }) => state === 'failed' && me.hosting.snapshot(), 'the problem');
  assert.match(problem, /key file is damaged/);
});

test('a server that has started keeps running, and one that hangs is started again', async (t) => {
  const id = toBase64Url(randomBytes(32));
  for (const hangs of [false, true]) {
    const children = [];
    /** Stands in for the server program. */
    const start = () => {
      const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, connected: true, kills: 0,
        kill() { child.kills++; setImmediate(end); },
        send(message) { if (message.type === 'stop') setImmediate(end); else if (!hangs) setImmediate(() => child.emit('message', { type: 'running', id, port: 4711, name: 'Moon Club', link: null, fingerprint: 'x' })); } });
      const end = () => { if (child.exitCode !== null) return; child.exitCode = 0; child.emit('exit', 0, null); };
      children.push(child);
      return child;
    };
    const hosting = createHosting({ account: { servers: [], hosting: { on: true, port: 4711, open: false, id, address: null, named: null } }, save: async () => {}, book: { has: () => true, host() {} },
      folder: temporaryFolder(t), firewall: fakeFirewall(), start, onChange() {}, times: { start: 60, restart: [20] } });
    if (hangs) {
      await until(() => children.length >= 2, 'the second try');
      assert.equal(children[0].kills, 1);
    } else {
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.deepEqual([children.length, children[0].kills, hosting.snapshot().state], [1, 0, 'running']);
    }
    await hosting.close();
  }
});

test('deleting the server erases it, and one from before can be brought back', async (t) => {
  const me = await host(t);
  const { server } = await me.hosting.create({ name: 'Moon Club' });
  await me.online();
  // A new account doesn't know the server that is still there.
  await me.close();
  me.account = { secrets: newSecrets(), servers: [], profile: { name: 'Mira', username: 'mira' } };
  me.start();
  assert.equal(me.hosting.snapshot().left, true);
  assert.deepEqual(await me.hosting.create({ name: null }), { server, numbered: 'mira2' }); // the old account still has the other one
  await me.online();
  assert.equal(me.book.snapshot()[0].name, 'Moon Club');
  await me.book.delete(server, 'Moon Club');
  await me.is(({ state }) => state === 'none', 'the end of the server');
  assert.deepEqual([me.saved.hosting, me.saved.servers, me.hosting.snapshot().left], [null, [], false]);
  await until(() => !readdirSync(me.folder).length, 'an empty folder');
  await me.hosting.create({ name: 'Sun Club' });
  await me.online();
  assert.notEqual(me.book.snapshot()[0].id, server);
});

test('the host deletes the server with its name, whether it runs or not', async (t) => {
  const me = await host(t);
  const gone = async () => {
    assert.deepEqual([me.hosting.snapshot().state, me.hosting.snapshot().server, me.hosting.snapshot().left, me.saved.hosting, me.saved.servers], ['none', null, false, null, []]);
    assert.deepEqual(readdirSync(me.folder), []);
    await until(() => me.children.every((child) => child.exitCode !== null || child.signalCode !== null), 'its program to end');
  };
  await assert.rejects(me.hosting.delete({ name: 'Moon Club' }), /no server on this PC/);

  // While it runs.
  await me.hosting.create({ name: 'Mira’s server' });
  await me.online();
  const { link } = await me.book.get(me.hosting.snapshot().server).invite({ uses: null, days: null });
  const session = await person('Tom').signIn(t, { link });
  for (const name of ['', 'Tom’s server', 'mira’s server']) await assert.rejects(me.hosting.delete({ name }), { code: 'server-name-differs' });
  assert.equal(me.hosting.snapshot().state, 'running');
  await me.hosting.delete({ name: "Mira's server" }); // as a keyboard types it
  await gone();
  assert.equal((await session.ended).code, 'deleted'); // members hear of it

  // Stopped, and also after the app was closed in the meantime.
  await me.hosting.create({ name: 'Moon Club' });
  await me.online();
  await me.hosting.stop();
  await me.restart();
  await me.hosting.delete({ name: 'Moon Club' });
  await gone();

  // It can't start, because its files are broken.
  await me.hosting.create({ name: 'Moon Club' });
  await me.online();
  await me.restart(() => writeFileSync(path.join(me.folder, 'server-key.json'), 'broken'));
  await me.is(({ state }) => state === 'failed', 'the server to fail');
  await me.hosting.delete({ name: 'Moon Club' });
  await gone();

  // The app ended in the middle of it.
  await me.hosting.create({ name: 'Moon Club' });
  await me.online();
  await me.restart(() => writeFileSync(path.join(me.folder, 'deleted'), ''));
  await me.is(({ state }) => state === 'none', 'the deletion to go on');
  await until(() => !readdirSync(me.folder).length && !me.saved.servers.length, 'the rest to be erased');
  await gone();
});

test('friends join over the port of this PC', async (t) => {
  const me = await host(t);
  const { server } = await me.hosting.create({ name: 'Moon Club' });
  await me.online();
  const { link } = await me.book.get(server).invite({ uses: null, days: null });
  const session = await person('Tom').signIn(t, { link });
  assert.equal(session.welcome.server.name, 'Moon Club');
});

test('the server program can only use its own folder', (t) => {
  const folder = temporaryFolder(t);
  const [own, other] = ['own', 'other'].map((name) => path.join(folder, name));
  for (const place of [own, other]) writeFileSync(`${place}.txt`, 'x');
  const probe = `const fs = require('node:fs'); const tries = { own: () => fs.writeFileSync(${JSON.stringify(path.join(own, 'a'))}, 'x'), read: () => fs.readFileSync(${JSON.stringify(`${other}.txt`)}), write: () => fs.writeFileSync(${JSON.stringify(`${other}.txt`)}, 'y'),
    list: () => fs.readdirSync(${JSON.stringify(folder)}), program: () => fs.writeFileSync(${JSON.stringify(path.resolve('server', 'x'))}, 'x'), run: () => require('node:child_process').spawnSync(process.execPath, ['--version']), worker: () => new (require('node:worker_threads').Worker)('1', { eval: true }) };
    console.log(Object.entries(tries).map(([name, run]) => { try { const { error } = run() ?? {}; if (error) throw error; return name; } catch (error) { return error.code; } }).join());`;
  spawnSync(process.execPath, ['-e', `require('node:fs').mkdirSync(${JSON.stringify(own)})`]);
  const { stdout } = spawnSync(process.execPath, [...rightsFor(own), '-e', probe], { encoding: 'utf8' });
  assert.equal(stdout.trim(), ['own', ...Array(6).fill('ERR_ACCESS_DENIED')].join());
  assert.equal(existsSync(path.join(own, 'a')), true);
  // What it loads has to be in the folders it may read.
  const seen = new Set();
  const follow = (url) => {
    if (seen.has(url.href)) return;
    seen.add(url.href);
    for (const [, target] of readFileSync(url, 'utf8').matchAll(/^(?:import|export)[^;]*?from '(\.[^']+)'/gms)) follow(new URL(target, url));
  };
  follow(new URL('../server/hosted.mjs', import.meta.url));
  const root = new URL('../', import.meta.url).href;
  for (const href of seen) assert.match(href.slice(root.length), /^(server|node|shared)\//);
});

test('what the server program says is checked', () => {
  const id = 'A'.repeat(43);
  const running = { type: 'running', id, port: 47480, name: 'Moon', link: null, fingerprint: 'x' };
  assert.deepEqual(readNews(running), running);
  for (const wrong of [null, 'running', { type: 'other' }, { ...running, id: '../x' }, { ...running, port: 0 }, { ...running, port: '1' }, { ...running, name: '' }, { ...running, link: 'https://example.org' }, { ...running, fingerprint: 'x'.repeat(65) }, { type: 'router', state: 'odd' }]) assert.equal(readNews(wrong), null);
  assert.deepEqual(readNews({ type: 'router', state: 'open', address: '<b>' }), { type: 'router', state: 'open', address: null });
  assert.equal(readNews({ type: 'failed', message: 'x'.repeat(501) }).message, 'The server couldn’t start.');
});

test('links from the name services are read as people copy them', () => {
  assert.deepEqual(readNameLink('https://freemyip.com/update?token=abcdef0123456789&amp;domain=moon.freemyip.com '), { service: 'freemyip', name: 'moon', token: 'abcdef0123456789' });
  assert.deepEqual(readNameLink('curl https://www.duckdns.org/update?domains=moon,sun&token=01234567-89ab-cdef-0123-456789abcdef&ip='), { service: 'duckdns', name: 'moon', token: '01234567-89ab-cdef-0123-456789abcdef' });
  for (const wrong of ['', 'moon.freemyip.com', 'https://freemyip.com/update?domain=moon', 'https://freemyip.com/update?token=a%20b', 'https://example.org/update?token=abcdef0123456789']) assert.equal(readNameLink(wrong), null);
});

test('the firewall: one rule for one program, and Windows is asked every time', async () => {
  const program = 'C:\\Users\\O’Brien\\it\'s\\node.exe';
  const answers = [{ code: 0, stdout: 'own=1 blocking=0' }, { code: 0, stdout: 'own=1 blocking=2' }, { code: 0, stdout: 'own=0 blocking=0' }, { code: 1, stdout: '' }, { code: 0, stdout: 'odd' }];
  const scripts = [];
  let answer;
  const wall = createFirewall({ platform: 'win32', program, run: async (script) => { scripts.push(script); return answer ?? answers.shift(); } });
  assert.deepEqual([await wall.look(), await wall.look(), await wall.look(), await wall.look(), await wall.look()], ['fine', 'blocked', 'missing', null, null]);
  for (const script of [lookScript(program), allowScript(program, { unblock: true })]) assert.ok(script.includes('\'C:\\Users\\O’’Brien\\it\'\'s\\node.exe\''));
  assert.doesNotMatch(lookScript(program), /(?:New|Remove|Set|Enable|Disable)-NetFirewallRule|RunAs/); // looking changes nothing
  assert.doesNotMatch(allowScript(program), /Disable-/);
  assert.match(allowScript(program), /-Direction Inbound -Action Allow -Protocol TCP -LocalPort '47480-47489' -Program 'C:/);
  for (const [result, code] of [[{ code: 1223 }, 'declined'], [{ code: -1, timedOut: true }, 'timeout'], [{ code: 2 }, 'failed']]) {
    answer = result;
    await assert.rejects(wall.allow(), { code });
  }
  answer = { code: 0 };
  await wall.allow({ unblock: true });
  assert.equal(scripts.at(-1), askingScript(allowScript(program, { unblock: true })));
  assert.ok(scripts.at(-1).includes(encodeCommand(allowScript(program, { unblock: true }))) && scripts.at(-1).includes('-Verb RunAs'));
  assert.equal(createFirewall({ platform: 'linux' }).supported, false);
});
