import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readdirSync, rmSync, statSync, writeSync } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cleanVersion, compareVersions } from '../shared/version.mjs';

/**
 * Backup files, for the app and for servers. SECURITY.md explains the encryption. A file is:
 *
 *   "CaelisLux backup", 1 (the format), 16 random bytes for the key
 *   pieces of 1 MB, each encrypted with AES-256-GCM. The last one may be shorter
 *
 * Inside is one file after the other: the length of a head (4 bytes), the head as JSON ({ name, size }) and the contents.
 * A length of 0 ends it. The first file is always about.json: { app, made, kind }, where `kind` is 'app' or 'server'.
 */

const MAGIC = Buffer.from('CaelisLux backup');
const FORMAT = 1;
const HEAD = MAGIC.length + 1 + 16;
const PIECE = 1024 ** 2;
const SEALED = PIECE + 16;
const END = Buffer.alloc(4);
export const BACKUP_TYPE = '.caelisbackup';
export const LEAST_PASSWORD = 10;

/** `code`: 'password', 'damaged', 'newer', 'full', 'cancelled' or 'backup'. The message is shown as it is. */
export class BackupError extends Error {
  constructor(message, code = 'backup') { super(message); this.code = code; }
}
export const newer = () => new BackupError('This backup was made by a newer CaelisLux. Update this one first.', 'newer');
export const damaged = () => new BackupError('This backup is damaged and can’t be used. If you have another copy of it, try that one.', 'damaged');

const keyFrom = (password, salt) => new Promise((resolve, reject) => {
  scrypt(password.normalize('NFC'), salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 2 ** 28 }, (error, key) => (error ? reject(error) : resolve(key)));
});
/** The number of a piece and whether it's the last one. Every backup has a key of its own, so no nonce comes twice. */
function nonceOf(number, last) {
  const nonce = Buffer.alloc(12);
  nonce.writeUIntBE(number, 5, 6);
  nonce[11] = last ? 1 : 0;
  return nonce;
}
function seal(key, start, number, last, bytes) {
  const cipher = createCipheriv('aes-256-gcm', key, nonceOf(number, last));
  cipher.setAAD(start);
  return Buffer.concat([cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
}
function unseal(key, start, number, last, sealed) {
  const decipher = createDecipheriv('aes-256-gcm', key, nonceOf(number, last), { authTagLength: 16 });
  decipher.setAAD(start);
  decipher.setAuthTag(sealed.subarray(-16));
  return Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
}

// ---- Writing ----

/** All contents in a row. Entries are { name, bytes } or { name, file }. With `optional`, a file may be gone by now. */
async function* contentsOf(entries) {
  const head = (name, size) => {
    const text = Buffer.from(JSON.stringify({ name, size }));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(text.length);
    return Buffer.concat([length, text]);
  };
  const buffer = Buffer.alloc(PIECE);
  for (const { name, bytes, file, optional = false } of entries) {
    if (bytes) {
      yield head(name, bytes.length);
      yield bytes;
      continue;
    }
    let handle;
    try { handle = await open(file, 'r'); } catch (error) {
      if (optional && error.code === 'ENOENT') continue;
      throw error;
    }
    try {
      const { size } = await handle.stat();
      yield head(name, size);
      for (let left = size; left > 0;) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(PIECE, left), null);
        if (!bytesRead) throw new BackupError('A file changed while the backup was made. Try again.');
        yield buffer.subarray(0, bytesRead);
        left -= bytesRead;
      }
    } finally { await handle.close(); }
  }
  yield END;
}

/**
 * Writes a backup to `file`, which must not exist yet, and reads it once more to be sure that it's fine. Until then it's
 * called .part, so nobody takes half a backup for a whole one. `onProgress(bytes)` hears how much is done: all contents
 * count twice.
 */
export async function writeBackup({ file, password, entries, onProgress = () => {}, signal = null }) {
  const stopped = () => { if (signal?.aborted) throw new BackupError('Cancelled.', 'cancelled'); };
  const partial = `${file}.part`;
  const start = Buffer.concat([MAGIC, Buffer.from([FORMAT]), randomBytes(16)]);
  const key = await keyFrom(password, start.subarray(-16));
  let done = 0;
  try {
    const handle = await open(partial, 'wx', 0o600);
    try {
      await handle.writeFile(start);
      const piece = Buffer.alloc(PIECE);
      let [number, filled] = [0, 0];
      const flush = async (last) => {
        stopped();
        await handle.writeFile(seal(key, start, number++, last, piece.subarray(0, filled)));
        filled = 0;
      };
      for await (const bytes of contentsOf(entries)) {
        for (let at = 0; at < bytes.length;) {
          if (filled === PIECE) await flush(false);
          const count = bytes.copy(piece, filled, at);
          filled += count;
          at += count;
        }
        onProgress(done += bytes.length);
      }
      await flush(true);
      await handle.sync();
    } finally { await handle.close(); }
    const reader = createBackupReader({ password, onFile: () => ({ write(bytes) { onProgress(done += bytes.length); }, end() {} }) });
    const again = await open(partial, 'r');
    try {
      const buffer = Buffer.alloc(PIECE);
      for (;;) {
        stopped();
        const { bytesRead } = await again.read(buffer, 0, PIECE, null);
        if (!bytesRead) break;
        await reader.push(buffer.subarray(0, bytesRead));
      }
      await reader.end();
    } finally { await again.close(); }
    await rename(partial, file);
  } catch (error) {
    await rm(partial, { force: true }).catch(() => {});
    throw onDrive(error);
  }
}

/** What the drive says, in words that help. */
export function onDrive(error) {
  if (error instanceof BackupError) return error;
  if (['ENOSPC', 'EDQUOT'].includes(error.code) || /disk is full/.test(error.message)) return new BackupError('The drive is full.', 'full');
  if (error.code) return new BackupError(`Something couldn’t be read or written (${error.code}). Is the drive write-protected, or did another program use the files?`);
  return error;
}

// ---- Reading ----

/**
 * Takes a backup in pieces of any size. onFile(name, size) is called for every file inside and returns { write(bytes),
 * end() }, or throws if it doesn't belong there. Nothing counts before end() has said that the whole backup is right.
 */
export function createBackupReader({ password, onFile }) {
  let raw = Buffer.alloc(0); // came, but isn't opened yet
  let start = null;
  let key = null;
  let number = 0;
  let plain = Buffer.alloc(0); // a head that isn't complete yet
  let current = null; // the file that is being read: { left, target }
  let finished = false;

  async function read(bytes) {
    plain = plain.length ? Buffer.concat([plain, bytes]) : bytes;
    for (;;) {
      if (current) {
        const part = plain.subarray(0, Math.min(current.left, plain.length));
        if (part.length) await current.target.write(part);
        current.left -= part.length;
        plain = plain.subarray(part.length);
        if (current.left) return;
        await current.target.end();
        current = null;
      }
      if (finished) { if (plain.length) throw damaged(); return; }
      if (plain.length < 4) break;
      const length = plain.readUInt32BE(0);
      if (length > 1024) throw damaged();
      if (length === 0) { finished = true; plain = plain.subarray(4); continue; }
      if (plain.length < 4 + length) break;
      let head;
      try { head = JSON.parse(plain.toString('utf8', 4, 4 + length)); } catch { throw damaged(); }
      if (typeof head?.name !== 'string' || !Number.isSafeInteger(head.size) || head.size < 0) throw damaged();
      plain = plain.subarray(4 + length);
      current = { left: head.size, target: await onFile(head.name, head.size) };
    }
    plain = Buffer.from(plain); // the rest of a piece, which mustn't keep all of it in memory
  }

  async function openPiece(sealed, last) {
    let bytes;
    try { bytes = unseal(key, start, number, last, sealed); } catch {
      throw number === 0 ? new BackupError('This password doesn’t open the backup. If you’re sure that it’s right, the file is damaged.', 'password') : damaged();
    }
    number++;
    await read(bytes);
  }

  return {
    async push(bytes) {
      raw = Buffer.concat([raw, bytes]);
      if (!start) {
        if (raw.length < HEAD) return;
        if (!raw.subarray(0, MAGIC.length).equals(MAGIC)) throw new BackupError('This isn’t a backup from CaelisLux.', 'damaged');
        if (raw[MAGIC.length] !== FORMAT) throw newer();
        start = Buffer.from(raw.subarray(0, HEAD));
        raw = raw.subarray(HEAD);
        key = await keyFrom(password, start.subarray(-16));
      }
      // The last piece can be a full one. So a piece waits until something comes after it.
      let at = 0;
      for (; raw.length - at > SEALED; at += SEALED) await openPiece(raw.subarray(at, at + SEALED), false);
      raw = Buffer.from(raw.subarray(at));
    },
    async end() {
      if (!start) throw new BackupError('This isn’t a backup from CaelisLux.', 'damaged');
      if (raw.length < 16) throw damaged();
      await openPiece(raw, true);
      if (!finished) throw damaged();
    },
  };
}

/**
 * Puts what comes out of a backup into `folder`. `memory` names the files that are only kept in memory, with the most
 * bytes they may have. For all others, `place(name)` tells the path inside of the folder, or null for files that nobody
 * asked for. A backup can come from anywhere, so nothing else ever becomes a path.
 */
export function createUnpacker({ folder, memory = {}, place }) {
  const kept = new Map(); // name -> bytes
  const placed = new Set();
  let handle = null;
  return {
    kept,
    placed,
    onFile(name, size) {
      if (kept.has(name) || placed.has(name)) throw damaged();
      if (Object.hasOwn(memory, name)) {
        if (size > memory[name]) throw damaged();
        const parts = [];
        kept.set(name, null);
        return { write(bytes) { parts.push(Buffer.from(bytes)); }, end() { kept.set(name, Buffer.concat(parts)); } };
      }
      const inside = place(name);
      if (!inside) throw damaged();
      const file = path.join(folder, inside);
      placed.add(name);
      try {
        mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        handle = openSync(file, 'wx', 0o600);
      } catch (error) { throw onDrive(error); }
      return {
        write(bytes) { try { for (let at = 0; at < bytes.length;) at += writeSync(handle, bytes, at); } catch (error) { throw onDrive(error); } },
        end() { closeSync(handle); handle = null; },
      };
    },
    /** Lets go of a file that was only read in part. */
    stop() { if (handle !== null) closeSync(handle); handle = null; },
  };
}

/** The JSON of a file that was kept in memory, or null. */
export function readKept(unpacked, name) {
  try { return JSON.parse(unpacked.kept.get(name).toString('utf8')); } catch { return null; }
}

/** What about.json says: { app, made, kind }. `version` is the one of this program, which can't know what newer ones store. */
export function readAbout(unpacked, version) {
  const { app, made, kind } = readKept(unpacked, 'about.json') ?? {};
  if (!cleanVersion(app) || !Number.isSafeInteger(made) || Number.isNaN(new Date(made).getTime()) || !['app', 'server'].includes(kind)) throw damaged();
  if (compareVersions(app, version) === 'newer') throw newer();
  return { app, made, kind };
}

// ---- Databases ----

/** A copy of a database in one file, also while it's in use here. */
export function copyDatabase(database, target) {
  rmSync(target, { force: true });
  database.prepare('VACUUM INTO ?').run(target);
}

/**
 * Looks whether a database from a backup is whole, and refuses one that would run commands of its own: triggers, views
 * and virtual tables, which have no place of their own in the file. `newest` is the latest version this program knows.
 */
export function checkDatabase(file, newest = Infinity) {
  let database;
  try {
    database = new DatabaseSync(file, { readOnly: true });
    database.exec('PRAGMA trusted_schema = OFF');
    if (database.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE type NOT IN ('table', 'index') OR coalesce(rootpage, 0) = 0").get().count) throw damaged();
    if (Object.values(database.prepare('PRAGMA quick_check(1)').get())[0] !== 'ok') throw damaged();
    if (database.prepare('PRAGMA user_version').get().user_version > newest) throw newer();
  } catch (error) { throw error instanceof BackupError ? error : damaged(); } finally { database?.close(); }
}

// ---- Servers ----

const FILE = /^server\/files\/([0-9a-f]{2})\/(\1[0-9a-f]{62})$/;

/**
 * What a backup of the server in `folder` has. `database` is a copy of its server.db. The mailboxes stay out: friends
 * notice that they're new and leave their letters again, while old ones would only look as if nothing was missing.
 */
export function serverEntries(folder, database) {
  const entries = [{ name: 'server/server-key.json', file: path.join(folder, 'server-key.json') }, { name: 'server/server.db', file: database }];
  const files = path.join(folder, 'files');
  for (const start of list(files)) for (const name of list(path.join(files, start))) if (FILE.test(`server/files/${start}/${name}`)) entries.push({ name: `server/files/${start}/${name}`, file: path.join(files, start, name), optional: true });
  return entries;
}
function list(folder) { try { return readdirSync(folder); } catch { return []; } }

/** Where a file of a server goes, or null when it isn't one. */
export const serverPlace = (name) => (['server/server-key.json', 'server/server.db'].includes(name) || FILE.test(name) ? name : null);

/** After unpacking: is everything there that a server needs? */
export function checkServer(folder, newest) {
  for (const name of ['server-key.json', 'server.db']) if (!sizeOf(path.join(folder, name))) throw damaged();
  checkDatabase(path.join(folder, 'server.db'), newest);
}

/** The size of a file, or 0 when there is none. */
export function sizeOf(file) { try { return statSync(file).size; } catch { return 0; } }
/** How many bytes all entries have together. */
export const sizeOfAll = (entries) => entries.reduce((sum, { bytes, file }) => sum + (bytes ? bytes.length : sizeOf(file)), 0);
