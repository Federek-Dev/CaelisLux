import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_PORT, parseAddress } from '../shared/link.mjs';
import { cleanServerName } from '../shared/text.mjs';
import { VERSION, startServer } from './lib/server.mjs';
import { SERVER_SETTINGS, readSettings } from './lib/settings.mjs';
import { StoreError } from './lib/store.mjs';

const HELP = `CaelisLux server ${VERSION}

  node server/main.mjs [options]

  --name "My server"     The name members see. The owner and admins can change it in the app, and that stays until
                         you start the server with another name here.
  --address <address>    Where members reach this server from outside, such as chat.example.org or 203.0.113.7:${DEFAULT_PORT}.
                         Can be given more than once. Addresses in your home network are found automatically.
  --open-port            Asks the router to let members in from the Internet (UPnP), as long as the server runs.
  --port <number>        The port to listen on. Usually ${DEFAULT_PORT}.
  --data <folder>        Where accounts, messages and the server's keys are kept. Usually the folder server-data.
  --storage <GB>         The most space that all pictures and files may need. Usually 20.
  --storage-each <GB>    The same for the files of one person. Usually 2.
  --mailboxes <GB>       The same for all mailboxes, once you've switched them on in the app. Usually 2.
  --config <file>        Takes name, address, port, open-port (yes or no), storage, storage-each and mailboxes from a file
                         with lines such as "port = 47480". Options given here count more than the file. The setup for Linux uses this.
  --local                Only this computer can connect. For trying things out.
  --new-owner-link       Makes a new owner link, in case the owner lost their account. The old owner becomes an admin.
  --version, --help
`;

function fail(message) {
  console.error(message);
  process.exit(1);
}

let options;
try {
  options = parseArgs({ options: {
    name: { type: 'string' }, address: { type: 'string', multiple: true }, port: { type: 'string' },
    'open-port': { type: 'boolean' }, router: { type: 'string' }, // the second one is for the tests
    config: { type: 'string' }, data: { type: 'string' }, local: { type: 'boolean' }, 'new-owner-link': { type: 'boolean' }, storage: { type: 'string' }, 'storage-each': { type: 'string' }, mailboxes: { type: 'string' }, version: { type: 'boolean' }, help: { type: 'boolean' },
  } }).values;
} catch (error) { fail(`${error.message}\n\n${HELP}`); }

if (options.help) { console.log(HELP); process.exit(0); }
if (options.version) { console.log(VERSION); process.exit(0); }
if (options.config !== undefined) {
  try { options = { ...readSettings(options.config, ...SERVER_SETTINGS), ...options }; } catch (error) { fail(error.message); }
}
options = { address: [], port: String(DEFAULT_PORT), ...options };
const port = Number(options.port);
if (!/^\d{1,5}$/.test(options.port) || port > 65535) fail('--port needs a number from 1 to 65535.');
const name = options.name === undefined ? null : cleanServerName(options.name);
if (options.name !== undefined && !name) fail('--name needs 1 to 40 characters.');
const storage = {};
for (const [option, key] of [['storage', 'total'], ['storage-each', 'each'], ['mailboxes', 'mailboxes']]) {
  if (options[option] === undefined) continue;
  if (!/^\d{1,6}(\.\d{1,3})?$/.test(options[option])) fail(`--${option} needs a number of gigabytes, such as 20 or 0.5.`);
  storage[key] = Number(options[option]) * 1024 ** 3;
}
if (!['yes', 'no', true, undefined].includes(options['open-port'])) fail('open-port has to be yes or no.');
for (const address of options.address) if (!parseAddress(address)) fail(`This address can't be used: ${address}`);

// The setup for Linux looks for "Router:" and the word after it.
const ROUTER = {
  open: ({ address }) => `The router lets members in from the Internet${address ? `, at ${address}` : ''}.`,
  shared: () => 'It has opened the port, but the Internet provider shares one address between several homes. So nobody can reach this server from outside. Ask the provider for an address of your own (a public IPv4 address).',
  taken: () => `It passes port ${options.port} on to another device already. Change that in its settings, or use another port.`,
  refused: () => 'It doesn’t let programs open ports. Pass the port on in its settings.',
  none: () => 'No router answered that lets programs open ports. Pass the port on in its settings.',
};
const router = /^127\.0\.0\.1:\d+$/.test(options.router ?? '') ? { address: '127.0.0.1', port: Number(options.router.slice(10)) } : undefined;

let server;
try {
  server = await startServer({
    folder: path.resolve(options.data ?? fileURLToPath(new URL('../server-data', import.meta.url))),
    port, name, addresses: options.address, local: options.local, newOwnerLink: options['new-owner-link'], storage,
    openPort: ['yes', true].includes(options['open-port']), router, onRouter: (result) => console.log(`Router: ${result.state}. ${ROUTER[result.state](result)}`),
    log: (line) => console.log(`${new Date().toISOString().slice(0, 19).replace('T', ' ')}  ${line}`),
  });
} catch (error) {
  fail(error instanceof StoreError ? error.message : error.stack);
}

console.log(`CaelisLux server ${VERSION}: "${server.name}"`);
console.log(options.local ? `Only this computer can connect (port ${server.port}).` : `Members connect to: ${server.addresses.join(', ')}`);
if (server.link) {
  console.log(`\nThis is the owner link. Open it in your CaelisLux app to become the owner. It works once, so don't share it:\n\n${server.link}\n`);
}
console.log('The server is running. Press Ctrl+C to stop it.');

server.deleted.then(() => {
  console.log('The owner deleted this server in the app, with all its messages and files. The next start makes a new, empty one.');
  process.exit(0);
}, (error) => fail(error.message));

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, async () => {
    console.log('Stopping…');
    await server.close();
    process.exit(0);
  });
}
