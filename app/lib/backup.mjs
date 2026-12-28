import { randomInt } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statfsSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { BACKUP_TYPE, BackupError, LEAST_PASSWORD, checkServer, createBackupReader, createUnpacker, damaged, onDrive, readAbout, readKept, serverPlace, sizeOfAll, writeBackup } from '../../node/backup.mjs';
import { chatFolder, checkChats, isChatFile } from './friends/store.mjs';
import { WORDS } from './friends/wordlist.mjs';
import { isLookFile } from './look.mjs';
import { writeSafely } from './vault.mjs';

/**
 * Backups of this app: your account, your private chats, your look and, if you want, the server on this PC. The file
 * itself is made and read by node/backup.mjs. SECURITY.md explains what is in it and what isn't.
 *
 * Restoring has two parts. First, the whole backup is unpacked next to the real data and checked. Then everything
 * changes places, with short steps that can be interrupted: ready.json says that there is something to put in place, and
 * finish() goes on with it, also at the next start.
 */

const MB = 1024 ** 2;
const SPARE = 200 * MB; // stays free on the drive
const MOST_ACCOUNT = 64 * MB; // with two profile pictures as text

const free = (folder) => { const { bavail, bsize } = statfsSync(folder); return bavail * bsize; };
const inWords = (bytes) => (bytes >= 1024 * MB ? `${(bytes / 1024 / MB).toFixed(1)} GB` : `${Math.max(1, Math.ceil(bytes / MB))} MB`);
/** 2026-12-23, as it is here and not in Greenwich. */
const day = (date) => [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');

/** Five words that nobody can guess, for people who don't want to think of a password. */
export const suggestPassword = () => Array.from({ length: 5 }, () => WORDS[randomInt(WORDS.length)]).join('-');

/** Virus scanners and other programs may hold a file for a moment. */
async function move(from, to) {
  await mkdir(path.dirname(to), { recursive: true });
  for (let tries = 1; ; tries++) {
    try { return await rename(from, to); } catch (error) {
      if (tries >= 15 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 30 * tries));
    }
  }
}

/**
 * `folder` holds the data of the app. `places`: { look, chats, server }, the folders of each part, or null for what this
 * copy doesn't have. `vault` is the one of the account file. `check(account)` gives an account as it can be used, or throws.
 */
export function createBackups({ folder, places, vault, version, check, space = free }) {
  const name = path.parse(vault.file).name; // two copies on one PC share the folder, but not the account
  const staging = path.join(folder, `restore-${name}`);
  const working = path.join(folder, `backup-${name}`);
  const ready = path.join(staging, 'ready.json');
  const inside = (...parts) => path.join(staging, ...parts);
  let making = false;
  let coming = null; // the backup that is being read: { reader, unpacked, left, summary, account }

  /** Where a file of a backup goes before it counts. */
  function place(file) {
    const [part, ...rest] = file.split('/');
    if (part === 'look' && rest.length === 1 && isLookFile(rest[0])) return file;
    if (file === 'chats/chats.db' || (part === 'chats' && rest.length === 2 && rest[0] === 'files' && isChatFile(rest[1]))) return file;
    return serverPlace(file);
  }

  async function cancel() {
    coming?.unpacked.stop();
    coming = null;
    await rm(staging, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  const expect = () => coming ?? (() => { throw new BackupError('Choose the backup again.'); })();
  /** After any mistake, nothing of the backup stays. */
  async function orCancel(work) {
    try { return await work(); } catch (error) {
      await cancel().catch(() => {});
      throw onDrive(error);
    }
  }

  return {
    /**
     * Makes a backup in `downloads` and resolves to its path. `chats(target)` and `server(target)` give copies, see
     * friends.mjs and hosting.mjs; `server` is null when it should stay out.
     */
    async make({ account, chats, server, password, downloads, now = new Date(), onProgress, signal }) {
      if (Array.from(password).length < LEAST_PASSWORD) throw new BackupError(`Choose a password with at least ${LEAST_PASSWORD} characters.`);
      if (making) throw new BackupError('A backup is being made already.');
      making = true;
      try {
        await rm(working, { recursive: true, force: true });
        await mkdir(working, { recursive: true, mode: 0o700 });
        await mkdir(downloads, { recursive: true });
        // The account and the chats belong together, so nothing may happen between these two lines.
        const copy = structuredClone(account);
        const saved = chats?.(path.join(working, 'chats.db')) ?? null;
        const hosted = await server?.(path.join(working, 'server.db')) ?? [];
        if (!hosted.length) delete copy.hosting;
        copy.backedUp = now.getTime();
        const looks = places.look && existsSync(places.look) ? readdirSync(places.look).filter(isLookFile) : [];
        const entries = [
          { name: 'about.json', bytes: Buffer.from(JSON.stringify({ app: version, made: now.getTime(), kind: 'app' })) },
          { name: 'account.json', bytes: Buffer.from(JSON.stringify(copy)) },
          ...looks.map((file) => ({ name: `look/${file}`, file: path.join(places.look, file), optional: true })),
          ...saved ? [{ name: 'chats/chats.db', file: path.join(working, 'chats.db') }, ...saved.files.map((file) => ({ name: `chats/files/${file}`, file: path.join(saved.folder, file), optional: true }))] : [],
          ...hosted,
        ];
        const total = sizeOfAll(entries);
        if (space(downloads) < total + SPARE) throw new BackupError(`There isn’t enough space on the drive of your downloads folder. The backup needs ${inWords(total)}.`, 'full');
        const title = `CaelisLux backup ${day(now)}`;
        let file;
        for (let copies = 0; !file || existsSync(file) || existsSync(`${file}.part`); copies++) file = path.join(downloads, `${title}${copies ? ` (${copies})` : ''}${BACKUP_TYPE}`);
        await writeBackup({ file, password, entries, signal, onProgress: (done) => onProgress?.(Math.min(done, total * 2), total * 2) });
        return file;
      } catch (error) { throw onDrive(error); } finally {
        making = false;
        await rm(working, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
      }
    },

    /** Starts to read a backup of `size` bytes, which then comes with piece(). */
    async begin({ password, size }) {
      await cancel();
      if (making) throw new BackupError('A backup is being made. Wait until it’s finished.');
      await mkdir(staging, { recursive: true, mode: 0o700 });
      if (space(staging) < size + SPARE) {
        await cancel();
        throw new BackupError(`There isn’t enough space on your drive. This backup needs ${inWords(size)}.`, 'full');
      }
      const unpacked = createUnpacker({ folder: staging, place, memory: { 'about.json': 1024, 'account.json': MOST_ACCOUNT } });
      coming = { unpacked, reader: createBackupReader({ password, onFile: unpacked.onFile }), left: size, summary: null };
    },
    piece: (bytes) => orCancel(async () => {
      const { reader } = expect();
      if ((coming.left -= bytes.length) < 0) throw new BackupError('The file changed while it was read. Try again.');
      await reader.push(bytes);
    }),
    /** Everything has come. Checks it and tells what is in it. Nothing has been replaced yet. */
    check: () => orCancel(async () => {
      const { reader, unpacked, left } = expect();
      if (left) throw new BackupError('The file changed while it was read. Try again.');
      await reader.end();
      const about = readAbout(unpacked, version);
      if (about.kind !== 'app') throw new BackupError('This is the backup of a server, without an account. To restore it, use the server’s setup file.');
      let account;
      try { account = check(readKept(unpacked, 'account.json')); } catch { throw damaged(); }
      const chats = unpacked.placed.has('chats/chats.db');
      if (chats) {
        if (typeof account.private?.key !== 'string') throw damaged();
        checkChats(inside('chats', 'chats.db'));
        await mkdir(inside('chats', 'files'), { recursive: true });
      }
      const server = [...unpacked.placed].some((file) => file.startsWith('server/'));
      if (server) checkServer(inside('server'));
      else delete account.hosting;
      // From here on, only your Windows user can open the account again.
      await vault.beside(inside('account.vault')).save(account);
      coming.chats = chats ? chatFolder(account.private.key) : null;
      coming.summary = { made: about.made, name: typeof account.profile?.name === 'string' ? account.profile.name : '', servers: account.servers.length, friends: Array.isArray(account.private?.friends) ? account.private.friends.filter((friend) => !friend?.ended).length : 0, server };
      return coming.summary;
    }),
    cancel,
    /** From now on, the backup counts, whatever happens. finish() puts it in place once nothing uses the old data any more. */
    accept: () => orCancel(async () => {
      if (!expect().summary) throw new BackupError('Choose the backup again.');
      const now = new Date();
      await writeSafely(ready, JSON.stringify({ aside: `before-restore-${day(now)}-${now.getTime().toString(36)}`, chats: coming.chats }));
      coming = null;
    }),

    /** Puts an accepted backup in place, and what was there before into a folder of its own. Tells whether there was one. */
    async finish() {
      await rm(working, { recursive: true, force: true }).catch(() => {});
      let plan;
      try { plan = JSON.parse(readFileSync(ready, 'utf8')); } catch (error) {
        if (error.code && error.code !== 'ENOENT') throw onDrive(error); // it's there, so it waits for the next try
        await rm(staging, { recursive: true, force: true }).catch(() => {}); // something that was never finished
        return false;
      }
      const aside = path.join(folder, path.basename(plan.aside));
      const steps = [
        [inside('look'), places.look, 'look'],
        ...plan.chats ? [[inside('chats'), places.chats && path.join(places.chats, path.basename(plan.chats)), 'chats']] : [],
        [inside('server'), places.server, 'server'],
        [inside('account.vault'), vault.file, 'account.vault'],
      ];
      // Whatever was interrupted here: what is still in the staging folder isn't in place yet.
      for (const [from, to, old] of steps) {
        if (!to || !existsSync(from)) continue;
        if (existsSync(to)) await move(to, path.join(aside, old));
        await move(from, to);
      }
      await rm(staging, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      return true;
    },
  };
}
