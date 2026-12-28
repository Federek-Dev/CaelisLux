// A stand-in for tor.exe, run as its own process by the built-in Tor tests. It understands the
// command line Caelis gives tor.exe, writes the control port and cookie files like Tor does, prints
// Tor-like bootstrap lines, and exits when its owning process is gone or it is killed.
// FAKE_TOR_MODE: "ok" (default), "stall" (stays at 45%), "stall-once" (only the first time in this data folder), "fail" (exits at once with an error),
// "crash" (connects, then exits a moment later), "in-use" (another Tor holds the data folder),
// "bad-bridge" (what tor.exe says about a Bridge line it can't parse).
// FAKE_TOR_RECORD: a file to write { args, cwd } to, so tests can check the command line.
import { appendFileSync, existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { startFakeTor } from './fake-tor.mjs';

const args = process.argv.slice(2);
const option = (name) => { const index = args.indexOf(`--${name}`); return index >= 0 ? args[index + 1] : null; };
const mode = process.env.FAKE_TOR_MODE || 'ok';
const say = (text) => new Promise((resolve) => process.stdout.write(`Nov 01 12:00:00.000 ${text}\n`, resolve));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (process.env.FAKE_TOR_RECORD) await writeFile(process.env.FAKE_TOR_RECORD, JSON.stringify({ args, cwd: process.cwd() }));
await say('[notice] Tor 0.4.8.19 running on Windows with Libevent 2.1.12-stable.');
if (mode === 'bad-bridge') {
  await say('[warn] Bridge line did not parse. See logs for details.');
  await say('[err] Failed to parse/validate config: Bridge line did not parse. See logs for details.');
  process.exit(1);
}
if (mode === 'fail') {
  await say('[warn] Could not bind to 127.0.0.1:0: Permission denied');
  await say('[err] Failed to parse/validate config: Failed to bind one of the listener ports.');
  process.exit(1);
}
if (mode === 'in-use') {
  // What tor.exe says when another Tor already uses the same DataDirectory.
  await say('[warn] It looks like another Tor process is running with the same data directory.  Waiting 5 seconds to see if it goes away.');
  await say('[err] No, it\'s still there.  Exiting.');
  process.exit(1);
}
for (const required of ['DataDirectory', 'ControlPortWriteToFile', 'CookieAuthFile', '__OwningControllerProcess']) {
  if (!option(required)) { await say(`[err] missing --${required}`); process.exit(2); }
}
if (option('SocksPort') !== '127.0.0.1:auto' || option('ControlPort') !== '127.0.0.1:auto') { await say('[err] unexpected ports'); process.exit(2); }
const tor = await startFakeTor({ cookiePath: option('CookieAuthFile') });
await writeFile(option('CookieAuthFile'), tor.cookie);
await writeFile(option('ControlPortWriteToFile'), `PORT=127.0.0.1:${tor.controlPort}\n`);
const owner = Number(option('__OwningControllerProcess'));
setInterval(() => {
  try { process.kill(owner, 0); } catch { say('[notice] Owning controller process has vanished -- exiting now.'); process.exit(0); }
}, 100);
process.on('SIGTERM', () => process.exit(0));
const before = path.join(option('DataDirectory'), 'started-before');
const stalls = mode === 'stall' || (mode === 'stall-once' && !existsSync(before));
appendFileSync(before, '+');
const steps = stalls ? [[0, 'starting', 'Starting'], [10, 'conn_done', 'Connected to a relay'], [45, 'requesting_descriptors', 'Asking for relay descriptors']]
  : [[0, 'starting', 'Starting'], [5, 'conn', 'Connecting to a relay'], [50, 'loading_descriptors', 'Loading relay descriptors'],
    [90, 'ap_handshake_done', 'Handshake finished with a relay to build circuits'], [100, 'done', 'Done']];
for (const [percent, tag, text] of steps) {
  await wait(40);
  await say(`[notice] Bootstrapped ${percent}% (${tag}): ${text}`);
}
if (mode === 'crash') {
  await wait(300);
  await say('[err] Something went badly wrong (a test crash).');
  process.exit(3);
}
