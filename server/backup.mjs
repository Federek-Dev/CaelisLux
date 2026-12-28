import { randomUUID } from 'node:crypto';
import { existsSync, fstatSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, statfsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { BACKUP_TYPE, BackupError, LEAST_PASSWORD, checkServer, copyDatabase, createBackupReader, createUnpacker, damaged, onDrive, readAbout, readKept, serverEntries, serverPlace, sizeOfAll, writeBackup } from '../node/backup.mjs';
import { SERVICES } from '../node/names.mjs';
import { cleanServerName } from '../shared/text.mjs';
import { DELETED, MAKING, RESTORING } from './lib/erase.mjs';
import { SERVER_SETTINGS, readSettings } from './lib/settings.mjs';
import { MIGRATIONS } from './lib/store.mjs';
import { VERSION } from './lib/server.mjs';

/**
 * Makes and restores backups of a server. The setup for Linux (tools/linux/setup.sh) runs this step by step, because
 * only it can stop and start the server. SECURITY.md explains the backups.
 *
 *   node server/backup.mjs copy --data <folder>      The server has to be stopped. Copies its database
 *   node server/backup.mjs make --data <folder> --config <server.conf> [--service <name>]
 *                                                    Makes the backup of that copy. The server can run again. The name
 *                                                    and token of --service come as text on standard input
 *   node server/backup.mjs look --to <folder>        Reads a whole backup and writes what the setup needs to know into
 *                                                    that folder: about, server.conf and maybe name.conf
 *   node server/backup.mjs open --data <folder>      Unpacks a backup next to the data and checks it
 *   node server/backup.mjs finish --data <folder>    The server has to be stopped. Puts it in place and says where the
 *                                                    data from before went
 *   node server/backup.mjs undo --data <folder>      Takes that back
 *   node server/backup.mjs clean --data <folder>     Removes everything that isn't needed any more
 *
 * "look" and "open" take the backup on standard input, so the user of this program doesn't have to be able to open the
 * file. The password is in CAELISLUX_PASSWORD: other users can see the options of a program, but not that.
 * It ends with 1 when something went wrong, and with 3 when the password is wrong.
 */

const SPARE = 200 * 1024 ** 2; // stays free on the drive
const MOST_SETTINGS = 128 * 1024;
const PARTS = ['server.db', 'server.db-wal', 'server.db-shm', 'mailboxes.db', 'mailboxes.db-wal', 'mailboxes.db-shm', 'files', 'server-key.json', DELETED];

const [step, ...rest] = process.argv.slice(2);
const { values: options } = parseArgs({ args: rest, options: { data: { type: 'string' }, config: { type: 'string' }, service: { type: 'string' }, to: { type: 'string' } } });
const data = (...parts) => path.join(path.resolve(options.data), ...parts);
const password = () => process.env.CAELISLUX_PASSWORD ?? '';
const gigabytes = (bytes) => `${Math.max(0.1, bytes / 1024 ** 3).toFixed(1)} GB`;
const remove = (folder) => rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

/** There has to be room for `bytes` more, and a bit to spare. */
function needRoom(bytes) {
  const { bavail, bsize } = statfsSync(data());
  if (bavail * bsize < bytes + SPARE) throw new BackupError(`There isn’t enough space here. This needs ${gigabytes(bytes + SPARE)}, but only ${gigabytes(bavail * bsize)} are free.`, 'full');
}

/** The lines `name = …` and `token = …`, or null. */
function readName(lines) {
  const [name, token] = ['name', 'token'].map((key) => new RegExp(`^${key} = (\\S{1,200})$`, 'm').exec(lines)?.[1]);
  return name && token ? { name, token } : null;
}

/** Reads a backup from standard input to its end. */
async function readAll(reader) {
  for await (const bytes of process.stdin) await reader.push(bytes);
  await reader.end();
}

const STEPS = {
  copy() {
    remove(data(MAKING));
    mkdirSync(data(MAKING), { mode: 0o700 });
    const database = new DatabaseSync(data('server.db'));
    try { copyDatabase(database, data(MAKING, 'server.db')); } finally { database.close(); }
  },

  async make() {
    if (Array.from(password()).length < LEAST_PASSWORD) throw new BackupError(`Choose a password with at least ${LEAST_PASSWORD} characters.`);
    const copy = data(MAKING, 'server.db');
    const database = new DatabaseSync(copy, { readOnly: true });
    let title;
    try { title = database.prepare("SELECT value FROM meta WHERE key = 'name'").get()?.value; } finally { database.close(); }
    const named = options.service ? readName(await text(process.stdin)) : null;
    const entries = [
      { name: 'about.json', bytes: Buffer.from(JSON.stringify({ app: VERSION, made: Date.now(), kind: 'server' })) },
      { name: 'settings.json', bytes: Buffer.from(JSON.stringify({ title, config: readFileSync(options.config, 'utf8'), name: named && { service: options.service, ...named } })) },
      ...serverEntries(data(), copy),
    ];
    needRoom(sizeOfAll(entries));
    await writeBackup({ file: data(MAKING, `server${BACKUP_TYPE}`), password: password(), entries });
  },

  async look() {
    let size = 0;
    const missing = new Set(['server/server-key.json', 'server/server.db']);
    const kept = new Map();
    const known = { 'about.json': 1024, 'settings.json': MOST_SETTINGS };
    const about = () => {
      const found = readAbout({ kept }, VERSION);
      if (found.kind !== 'server') throw new BackupError('This is a backup from the app, with an account in it. Restore it there: Settings, then “Account”.');
      return found;
    };
    await readAll(createBackupReader({ password: password(), onFile(name, bytes) {
      if (!kept.size !== (name === 'about.json')) throw damaged(); // it always comes first
      if (kept.size) about();
      size += bytes;
      if (!Object.hasOwn(known, name)) {
        if (!serverPlace(name)) throw damaged();
        missing.delete(name);
        return { write() {}, end() {} };
      }
      if (kept.has(name) || bytes > known[name]) throw damaged();
      const parts = [];
      return { write(part) { parts.push(Buffer.from(part)); }, end() { kept.set(name, Buffer.concat(parts)); } };
    } }));
    const { made } = about();
    if (missing.size) throw damaged();
    const { title, config, name } = readKept({ kept }, 'settings.json') ?? {};
    if (typeof config !== 'string' || /[^\P{Cc}\t\r\n]/u.test(config)) throw damaged();
    const [file, lines] = [path.join(options.to, 'server.conf'), [`title = ${cleanServerName(title) ?? 'My server'}`, `made = ${new Date(made).toISOString().slice(0, 10)}`, `size = ${Math.ceil(size / 1024 ** 3)}`]];
    writeFileSync(file, config, { mode: 0o600 });
    readSettings(file, ...SERVER_SETTINGS); // throws if anything else is in it
    const named = name && Object.hasOwn(SERVICES, name.service) ? readName(`name = ${name.name}\ntoken = ${name.token}`) : null;
    if (named) lines.push(`service = ${name.service}`, `name = ${named.name}`, `token = ${named.token}`);
    writeFileSync(path.join(options.to, 'about'), `${lines.join('\n')}\n`, { mode: 0o600 });
  },

  async open() {
    remove(data(RESTORING));
    const file = fstatSync(0);
    if (file.isFile()) needRoom(file.size);
    mkdirSync(data(RESTORING), { mode: 0o700 });
    const unpacked = createUnpacker({ folder: data(RESTORING), place: serverPlace, memory: { 'about.json': 1024, 'settings.json': MOST_SETTINGS } });
    try {
      await readAll(createBackupReader({ password: password(), onFile: unpacked.onFile }));
      if (readAbout(unpacked, VERSION).kind !== 'server') throw damaged();
      checkServer(data(RESTORING, 'server'), MIGRATIONS.length);
    } catch (error) {
      unpacked.stop();
      remove(data(RESTORING));
      throw error;
    }
  },

  /** An interruption here loses nothing: what was there is in a folder of its own, and the backup can be restored again. */
  finish() {
    const there = PARTS.filter((name) => existsSync(data(name)));
    let old = null;
    if (there.length) {
      const day = new Date().toISOString().slice(0, 10);
      for (let number = 1; !old || existsSync(data(old)); number++) old = `before-restore-${day}${number > 1 ? `-${number}` : ''}`;
      mkdirSync(data(old), { mode: 0o700 });
    }
    writeFileSync(data(RESTORING, 'placed.json'), JSON.stringify({ old, there }));
    for (const name of there) renameSync(data(name), data(old, name));
    for (const name of ['server-key.json', 'files', 'server.db']) if (existsSync(data(RESTORING, 'server', name))) renameSync(data(RESTORING, 'server', name), data(name));
    if (old) console.log(old);
  },

  undo() {
    if (!existsSync(data(RESTORING, 'placed.json'))) return;
    const { old, there } = JSON.parse(readFileSync(data(RESTORING, 'placed.json'), 'utf8'));
    const away = data(RESTORING, randomUUID());
    mkdirSync(away);
    for (const name of PARTS) {
      const moved = old && existsSync(data(old, name));
      if (there.includes(name) && !moved) continue; // finish() didn't get that far, so this is still the one from before
      if (existsSync(data(name))) renameSync(data(name), path.join(away, name));
      if (moved) renameSync(data(old, name), data(name));
    }
    if (old) rmdirSync(data(old));
  },

  clean() { for (const folder of [MAKING, RESTORING]) remove(data(folder)); },
};

try {
  if (!Object.hasOwn(STEPS, step)) throw new Error(`Unknown step: ${step}`);
  await STEPS[step]();
} catch (caught) {
  const error = onDrive(caught);
  console.error(error.message);
  process.exit(error.code === 'password' ? 3 : 1);
}
