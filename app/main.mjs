import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createTor, findTor } from './lib/friends/builtin-tor.mjs';
import { holdFile } from './lib/lock.mjs';
import { createVault, defaultDataFolder } from './lib/vault.mjs';
import { createApp } from './server.mjs';

// Starts the app for the browser: node app/main.mjs [--open] [--port 8797] [--data <folder>]
// Each port is its own person, with its own account file, so two copies on one PC can chat with each other.

const MAIN_PORT = 8797;

function fail(message) {
  console.error(message);
  process.exit(1);
}

let options;
try {
  options = parseArgs({ options: { port: { type: 'string', default: String(MAIN_PORT) }, data: { type: 'string' }, open: { type: 'boolean' } } }).values;
} catch (error) { fail(error.message); }
const port = Number(options.port);
if (!/^\d{1,5}$/.test(options.port) || port > 65535) fail('--port needs a number from 1 to 65535.');

const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const folder = options.data ? path.resolve(options.data) : defaultDataFolder();
const alone = port === MAIN_PORT || options.data;
const file = path.join(folder, alone ? 'account.vault' : `account-${port}.vault`);
const executable = findTor();

if (!await holdFile(file)) fail(`CaelisLux is already open with this account, in its own window or in your browser${port === MAIN_PORT ? ` (http://127.0.0.1:${port})` : ''}. Close it there first.`);

let app;
try {
  app = await createApp({ port, version, data: folder, vault: createVault({ file }), look: path.join(folder, alone ? 'look' : `look-${port}`),
    hosting: { folder: path.join(folder, alone ? 'server' : `server-${port}`) },
    friends: { folder: path.join(folder, 'private'), tor: executable && createTor({ executable, dataDir: path.join(folder, alone ? 'tor' : `tor-${port}`) }) } });
} catch (error) {
  fail(error.code === 'EADDRINUSE' ? `Another program is using port ${port}. Close it and try again.` : `CaelisLux couldn't start: ${error.message}`);
}
console.log(`CaelisLux ${version} is running: ${app.origin}`);
console.log('Keep this window open while you use it. Press Ctrl+C to close CaelisLux.');

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    await app.close();
    process.exit(0);
  });
}

if (options.open) {
  // Only our own address ever goes to the system's opener.
  const windows = process.platform === 'win32';
  const command = windows ? process.env.ComSpec || 'cmd.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  execFile(command, windows ? ['/d', '/s', '/c', `start "" "${app.origin}"`] : [app.origin], { windowsHide: true, windowsVerbatimArguments: windows, timeout: 10_000 }, (error) => {
    if (error) console.log(`Your browser didn't open by itself. Open ${app.origin} in it.`);
  });
}
