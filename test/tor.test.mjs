import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTor, findTor } from '../app/lib/friends/builtin-tor.mjs';
import { NOT_FOUND, authenticate, openControl, socksConnect } from '../app/lib/friends/tor.mjs';
import { afterwards, temporaryFolder, until } from './helpers/world.mjs';

const FAKE = fileURLToPath(new URL('./helpers/fake-tor-process.mjs', import.meta.url));

/** The Tor that comes with CaelisLux, with a stand-in for tor.exe. */
function builtin(t, { mode = 'ok', ...options } = {}) {
  const dataDir = path.join(temporaryFolder(t), 'tor');
  process.env.FAKE_TOR_MODE = mode; // read by the new process when it starts
  const tor = createTor({ executable: 'tor.exe', dataDir, command: process.execPath, prefixArgs: [FAKE], ...options });
  const changes = [];
  tor.onChange((status) => changes.push(status));
  afterwards(t, () => tor.stop());
  return { tor, dataDir, changes, becomes: (state) => until(() => tor.status().state === state, `Tor to be ${state}`) };
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('Tor starts in the background, says how far it is, and ends with the app', async (t) => {
  const { tor, dataDir, changes, becomes } = builtin(t);
  assert.deepEqual(tor.status(), { state: 'stopped', progress: 0, problem: null });
  assert.equal(tor.where(), null);
  await tor.start();
  await becomes('ready');
  assert.deepEqual(tor.status(), { state: 'ready', progress: 100, problem: null });
  assert.ok(changes.some(({ state, progress }) => state === 'starting' && progress === 50));
  assert.match(readFileSync(path.join(dataDir, 'torrc'), 'utf8'), /stays empty/); // never one of the user's
  const { control, socks, readCookie } = tor.where();
  const line = await openControl(control);
  await authenticate(line, { readCookie });
  line.close();
  await assert.rejects(socksConnect({ socks, host: `${'a'.repeat(56)}.onion`, port: 1, timeout: 3000 }));
  const { pid } = tor;
  await tor.stop();
  assert.deepEqual([tor.status().state, tor.where()], ['stopped', null]);
  await until(() => !alive(pid), 'the end of the process');
});

test('Tor ends by itself when the app is gone', async (t) => {
  const owner = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
  afterwards(t, () => owner.kill());
  const { tor, becomes } = builtin(t, { ownerPid: owner.pid });
  await tor.start();
  await becomes('ready');
  const { pid } = tor;
  owner.kill();
  await until(() => !alive(pid), 'the end of Tor');
  await becomes('failed');
});

test('a Tor that can’t start, takes long, or crashes is explained, and can be started again', async (t) => {
  const failing = builtin(t, { mode: 'fail' });
  await failing.tor.start();
  await failing.becomes('failed');
  assert.match(failing.tor.status().problem, /Failed to bind one of the listener ports/);

  const shared = builtin(t, { mode: 'in-use' });
  await shared.tor.start();
  await shared.becomes('failed');
  assert.match(shared.tor.status().problem, /Another CaelisLux on this PC/);

  const slow = builtin(t, { mode: 'stall', slowAfterMs: 1 });
  await slow.tor.start();
  await until(() => slow.tor.status().progress === 45, '45 %');
  assert.equal(slow.tor.status().state, 'starting');
  assert.match(slow.tor.status().problem, /longer than usual/);

  // It is started again by itself when nothing moves any more, and only then.
  const stuck = builtin(t, { mode: 'stall-once', stuckAfterMs: 4000 }); // on a busy PC, even the start of the stand-in takes a while
  await stuck.tor.start();
  await stuck.becomes('ready');
  assert.match(readFileSync(path.join(stuck.dataDir, 'started-before'), 'utf8'), /^\+{2,3}$/);
  assert.equal(stuck.tor.status().problem, null);

  const crashing = builtin(t, { mode: 'crash' });
  await crashing.tor.start();
  await crashing.becomes('ready');
  await crashing.becomes('failed');
  assert.match(crashing.tor.status().problem, /Something went badly wrong/);
  process.env.FAKE_TOR_MODE = 'ok';
  await crashing.tor.start();
  await crashing.becomes('ready');
});

test('tor.exe is found next to the installed app or in the folder of the source', (t) => {
  const folder = temporaryFolder(t);
  const root = path.join(folder, 'app.asar.unpacked');
  const put = (...parts) => { mkdirSync(path.join(...parts.slice(0, -1)), { recursive: true }); writeFileSync(path.join(...parts), ''); return path.join(...parts); };
  assert.equal(findTor({ root, platform: 'win32' }), null);
  const source = put(root, 'runtime', 'tor', 'tor.exe');
  assert.equal(findTor({ root, platform: 'win32' }), source);
  const installed = put(folder, 'tor', 'tor.exe');
  assert.equal(findTor({ root, platform: 'win32' }), installed);
});

test('an address Tor can’t find has its own code', () => assert.equal(NOT_FOUND, 'socks-240'));

test('Tor may go away in the middle of a conversation: the attempt fails, and the app goes on', async (t) => {
  // node:test counts an error that nobody listens for as a failure of this test. In the app, it would end the program.
  for (const answers of [0, 1]) {
    const tor = net.createServer((socket) => {
      let left = answers;
      socket.on('error', () => {});
      socket.on('data', () => { if (left-- > 0) socket.write(Buffer.from([5, 0])); else socket.resetAndDestroy(); });
    });
    await new Promise((resolve) => tor.listen(0, '127.0.0.1', resolve));
    t.after(() => tor.close());
    await assert.rejects(socksConnect({ socks: { host: '127.0.0.1', port: tor.address().port }, host: `${'a'.repeat(56)}.onion`, port: 80, timeout: 5000 }), { code: 'closed' });
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
});
