import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statfsSync, writeSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkDatabase, copyDatabase } from '../../../node/backup.mjs';
import { inspectPicture, inspectVideo } from '../../../node/media.mjs';
import { honestName } from '../../../shared/files.mjs';
import { PRIVATE_LIMITS } from '../../../shared/private.mjs';
import { shorten } from '../../../shared/text.mjs';
import { fileParts, fitsMailbox } from './letters.mjs';
import * as ratchet from './ratchet.mjs';

/**
 * Private chats on this device. Every message is encrypted on its own before it goes into the database, and every file
 * has its own key and a random name. What stays visible in the database: how many messages and files there are, how
 * big they are, and numbers for the friends, who are named only in the account file.
 */

/** Something that people can do something about. The message is shown as it is. */
export class ChatStoreError extends Error {
  constructor(message, code = 'private-store') { super(message); this.code = code; }
}

// Each entry brings the database one version further. Never change an entry that is already released: add a new one.
const MIGRATIONS = [`
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, -- the order on this device
    friend INTEGER NOT NULL,
    mark BLOB NOT NULL,                   -- stands for the message's number, which only the encrypted body has
    mine INTEGER NOT NULL,
    state INTEGER NOT NULL,               -- see STATE
    body BLOB NOT NULL,
    UNIQUE (friend, mark)
  ) STRICT;
  CREATE INDEX messages_by_friend ON messages (friend, id);
  CREATE INDEX messages_waiting ON messages (friend, id) WHERE mine = 1 AND state < 2;
  CREATE TABLE files (
    tag BLOB PRIMARY KEY,                 -- stands for the friend and the file's hash
    friend INTEGER NOT NULL,
    name TEXT NOT NULL,                   -- of the file on the drive, random
    size INTEGER NOT NULL,
    body BLOB NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX files_by_friend ON files (friend);
  CREATE TABLE attachments (
    message INTEGER NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    tag BLOB NOT NULL,
    gone INTEGER NOT NULL DEFAULT 0,      -- 1: it was here, but had to make room, or the friend no longer has it
    PRIMARY KEY (message, position)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX attachments_by_tag ON attachments (tag);
  CREATE TABLE deleted (                  -- so a message that is sent again doesn't come back
    friend INTEGER NOT NULL,
    mark BLOB NOT NULL,
    body BLOB,                            -- its number, while the friend's device still has to hear about it
    PRIMARY KEY (friend, mark)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE chats (friend INTEGER PRIMARY KEY, read INTEGER NOT NULL) STRICT;
`, `
  CREATE TABLE agreements (               -- keys for letters, see ratchet.mjs. Older ones stay a while, for letters on their way
    friend INTEGER NOT NULL,
    id BLOB NOT NULL,
    at INTEGER NOT NULL,
    ready INTEGER NOT NULL DEFAULT 0,     -- 1: the friend's device has it too, so it can be used for writing
    body BLOB NOT NULL,
    PRIMARY KEY (friend, id)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE held (                     -- your messages that are in the friend's mailbox
    message INTEGER PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
    item BLOB NOT NULL,                   -- the letter's number there
    at INTEGER NOT NULL,
    parts INTEGER NOT NULL DEFAULT 0,     -- pieces of its files that are there
    whole INTEGER NOT NULL DEFAULT 0      -- 1: everything is there, 2: everything but files that are too big
  ) STRICT;
  CREATE TABLE parcels (                  -- files that are coming through your own mailbox
    tag BLOB PRIMARY KEY,
    friend INTEGER NOT NULL,
    at INTEGER NOT NULL,
    body BLOB NOT NULL
  ) STRICT, WITHOUT ROWID;
  ALTER TABLE deleted ADD COLUMN left_at INTEGER; -- when the friend's mailbox got the news
`, `
  CREATE TABLE edits (                    -- your messages whose new text the friend's device hasn't confirmed yet
    message INTEGER PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
    left_at INTEGER                       -- when the friend's mailbox got it
  ) STRICT;
`];

/** How far a message is. Received ones are `done` from the start. */
export const STATE = Object.freeze({ waiting: 0, arrived: 1, done: 2, refused: 3, unsent: 4, cut: 5 }); // arrived: the text is there, but not all files. After the end of a friendship, waiting becomes unsent, and arrived becomes cut
const NAMES = ['waiting', 'arrived', 'done', 'refused', 'unsent', 'cut'];

const MB = 1024 ** 2;
const { piece: PIECE } = PRIVATE_LIMITS;
const SEALED = PIECE + 16; // a piece on the drive, with the seal of AES-GCM
const MAX_UNREAD = 100;
const DAY = 24 * 60 * 60 * 1000;
const KEEP_AGREEMENTS = 40 * DAY; // longer than a letter can wait
const MOST_AGREEMENTS = 50; // with one friend

/** Every account has its own folder, so a new account never touches the chats of the last one. `key` is the one in the account file. */
export const chatFolder = (key) => createHash('sha256').update(`CaelisLux chats ${key}`).digest('hex').slice(0, 16);
/** For a file from a backup, before it's used. */
export const checkChats = (file) => checkDatabase(file, MIGRATIONS.length);
/** The names of the files next to the database. */
export const isChatFile = (name) => /^[0-9a-f]{32}$/.test(name);

const place = (index) => { const nonce = Buffer.alloc(12); nonce.writeUInt32BE(index, 8); return nonce; };
const lock = (key, nonce, bytes, about) => {
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  if (about) cipher.setAAD(about);
  return Buffer.concat([cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
};
const unlock = (key, nonce, sealed, about) => {
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  if (about) decipher.setAAD(about);
  decipher.setAuthTag(sealed.subarray(-16));
  return Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
};

/**
 * `key`: 32 bytes from the account file. `limit()`: how many bytes files may need in all. `spare` stays free on the
 * drive, so that messages can still be saved when files no longer fit. `space()` can be replaced in tests.
 */
export function openChatStore({ folder, key, limit, spare = 500 * MB, space = () => { const { bavail, bsize } = statfsSync(folder); return bavail * bsize; } }) {
  const keys = Object.fromEntries(['messages', 'marks', 'files', 'letters'].map((name) => [name, Buffer.from(hkdfSync('sha256', key, Buffer.alloc(32), `CaelisLux private chats v1 ${name}`, 32))]));
  const drive = path.join(folder, 'files');
  let db;
  try {
    mkdirSync(drive, { recursive: true, mode: 0o700 });
    db = new DatabaseSync(path.join(folder, 'chats.db'));
    // synchronous = FULL: a message is only confirmed to the friend when it would survive a power cut.
    db.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;');
    const { user_version: version } = db.prepare('PRAGMA user_version').get();
    if (version > MIGRATIONS.length) throw new ChatStoreError('Your private chats were saved by a newer CaelisLux. Update this one to open them.');
    for (let next = version; next < MIGRATIONS.length; next++) db.exec(`BEGIN IMMEDIATE; ${MIGRATIONS[next]} PRAGMA user_version = ${next + 1}; COMMIT;`);
    db.exec('BEGIN IMMEDIATE; COMMIT;'); // takes the lock now, not at the first message
  } catch (error) {
    try { db?.close(); } catch {}
    if (error instanceof ChatStoreError) throw error;
    throw new ChatStoreError(/locked|busy/i.test(error.message) ? 'Your private chats are open in another CaelisLux.' : `Your private chats can’t be opened (${error.message}).`);
  }

  const statements = new Map();
  const sql = (text) => {
    if (!statements.has(text)) statements.set(text, db.prepare(text));
    return statements.get(text);
  };
  /** Several changes that count together or not at all. A full drive becomes a message people understand. */
  function together(work) {
    if (db.isTransaction) return work(); // part of something bigger
    try {
      db.exec('BEGIN IMMEDIATE');
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      if (/full|disk I\/O/i.test(error.message) || ['ENOSPC', 'EDQUOT'].includes(error.code)) throw new ChatStoreError('Your drive is full, so this couldn’t be saved.', 'drive-full');
      throw error;
    }
  }

  // ---- Encryption ----

  /** The same message or file always gets the same mark, but nobody without the key can tell which one it is. */
  const markOf = (friend, kind, value) => createHmac('sha256', keys.marks).update(`${kind} ${friend} ${value}`).digest().subarray(0, 16);
  const about = (kind, friend, mark) => Buffer.concat([Buffer.from(`${kind} ${friend} `), mark]);
  const seal = (kind, friend, mark, value) => {
    const nonce = randomBytes(12);
    return Buffer.concat([nonce, lock(keys[kind === 'file' ? 'files' : 'messages'], nonce, Buffer.from(JSON.stringify(value)), about(kind, friend, mark))]);
  };
  const open = (kind, friend, mark, sealed) => {
    const bytes = Buffer.from(sealed);
    return JSON.parse(unlock(keys[kind === 'file' ? 'files' : 'messages'], bytes.subarray(0, 12), bytes.subarray(12), about(kind, friend, Buffer.from(mark))).toString('utf8'));
  };

  // ---- Files ----

  const onDrive = (name) => path.join(drive, name);
  const there = new Set(readdirSync(drive));
  /** What was being received when CaelisLux ended, or lost its row in the database, is of no use to anyone. */
  const known = new Set(sql('SELECT name FROM files').all().map(({ name }) => name));
  for (const name of there) if (!known.has(name)) rmSync(onDrive(name), { force: true });

  const incoming = new Map(); // mark in hex -> a file that is being received. It survives a lost connection
  let reserved = 0; // bytes those will still need

  const fileRow = (tag) => sql('SELECT friend, name, size, body FROM files WHERE tag = ?').get(tag) ?? null;
  const used = () => sql('SELECT coalesce(sum(size), 0) AS size FROM files').get().size;

  /** Takes a file away and tells in all its messages that it was here. Returns those messages. */
  function drop(tag, name) {
    const messages = sql('UPDATE attachments SET gone = 1 WHERE tag = ? RETURNING message').all(tag).map(({ message }) => message);
    sql('DELETE FROM files WHERE tag = ?').run(tag);
    rmSync(onDrive(name), { force: true });
    return messages;
  }
  // Someone else took them away, such as a virus scanner, or they were deleted while a backup was made.
  for (const { tag, name } of sql('SELECT tag, name FROM files').all()) if (!there.has(name)) drop(tag, name);

  /**
   * Makes room for `size` more bytes: the oldest files go first, out of the chat that needs the most room. Files that
   * still wait to be sent stay, and so do profile pictures. Returns whether there is enough room now.
   */
  function makeRoom(size, removed) {
    if (size && space() - reserved - size < spare) return false; // without a new file, deleting old ones is always right
    while (used() + reserved + size > limit()) {
      const next = sql(`SELECT files.tag, files.name, files.friend FROM files JOIN attachments USING (tag) JOIN messages ON messages.id = message
        JOIN (SELECT friend, sum(size) AS total FROM files GROUP BY friend) AS chat ON chat.friend = files.friend
        GROUP BY files.tag HAVING min(mine = 0 OR state >= ${STATE.done}) = 1 ORDER BY chat.total DESC, min(message) LIMIT 1`).get();
      if (!next) return false;
      for (const message of drop(next.tag, next.name)) removed.push({ friend: next.friend, message });
    }
    return true;
  }

  /** What a file is, found out from its contents. */
  function inspect(bytes) {
    const picture = inspectPicture(bytes);
    if (picture) return { kind: 'picture', mime: picture.mime, width: picture.width, height: picture.height };
    const video = inspectVideo(bytes.subarray(0, 4096));
    return { kind: video ? 'video' : 'file', mime: video?.mime ?? null, width: null, height: null };
  }

  function startWriting(size) {
    const name = randomBytes(16).toString('hex');
    return { name, size, received: 0, key: randomBytes(32), sum: createHash('sha256'), handle: openSync(onDrive(name), 'wx+', 0o600) };
  }
  function write(file, bytes) {
    const sealed = lock(file.key, place(file.received / PIECE), bytes);
    for (let done = 0; done < sealed.length;) done += writeSync(file.handle, sealed, done);
    file.sum.update(bytes);
    file.received += bytes.length;
  }
  function abandon(file) {
    try { closeSync(file.handle); } catch {}
    rmSync(onDrive(file.name), { force: true });
  }
  /** Everything is written: from now on, the file counts. */
  function finish(friend, tag, file, hash) {
    fsyncSync(file.handle);
    closeSync(file.handle);
    const bytes = readWhole(file);
    const { kind, mime, width, height } = inspect(bytes);
    sql('INSERT INTO files VALUES (?, ?, ?, ?, ?)').run(tag, friend, file.name, file.size, seal('file', friend, tag, { hash, key: file.key.toString('base64url'), kind, mime, width, height }));
    return bytes;
  }
  function readWhole({ name, size, key: fileKey }) {
    const sealed = readFileSync(onDrive(name));
    const bytes = Buffer.alloc(size);
    for (let index = 0; index * PIECE < size; index++) bytes.set(unlock(fileKey, place(index), sealed.subarray(index * SEALED, Math.min((index + 1) * SEALED, sealed.length))), index * PIECE);
    return bytes;
  }
  /** A file with its key, or null when it isn't here. */
  function find(friend, hash) {
    const tag = markOf(friend, 'file', hash);
    const row = fileRow(tag);
    if (!row) return null;
    const { key: fileKey, ...what } = open('file', friend, tag, row.body);
    return { tag, name: row.name, size: row.size, key: Buffer.from(fileKey, 'base64url'), ...what };
  }
  /** Files that no message and no profile uses any more. `kept` are the hashes of the friend's profile pictures. */
  function clean(friend, tags, kept = []) {
    const keep = kept.map((hash) => markOf(friend, 'file', hash));
    for (const tag of tags) {
      if (keep.some((other) => timingSafeEqual(other, tag)) || sql('SELECT 1 FROM attachments WHERE tag = ?').get(tag)) continue;
      const row = fileRow(tag);
      if (row) drop(tag, row.name);
    }
  }

  // ---- Messages ----

  const MESSAGE = 'SELECT id, friend, mark, mine, state, body FROM messages';

  function filesOf(row, list) {
    const places = sql('SELECT tag, gone FROM attachments WHERE message = ? ORDER BY position').all(row.id);
    return list.map((file, index) => {
      const { tag, gone } = places[index];
      const here = fileRow(tag);
      if (!here) return { ...file, kind: 'file', width: null, height: null, missing: gone ? 'gone' : 'coming' };
      const { kind, mime, width, height } = open('file', row.friend, tag, here.body);
      return { ...file, name: honestName(file.name, mime), kind, width, height };
    });
  }

  /** A message as the page gets it. `ids`: who you and the friend are there. */
  function complete(row, withReply = true) {
    const { uid, at, text, reply, files, edited, call } = open('message', row.friend, row.mark, row.body);
    const message = { id: row.id, uid, from: row.mine ? 'me' : 'friend', at, text, state: NAMES[row.state], ...call && { call } };
    if (edited) message.edited = Math.min(edited, Date.now()); // the friend's clock may be wrong
    const untold = row.mine ? sql('SELECT left_at AS left FROM edits WHERE message = ?').get(row.id) : null;
    if (untold) message.change = untold.left === null ? 'waiting' : 'held';
    const held = row.mine && row.state < STATE.done ? sql('SELECT whole FROM held WHERE message = ?').get(row.id) : null;
    if (held) message.state = ['held-part', 'held', 'held-big'][held.whole];
    if (files.length) message.files = filesOf(row, files);
    if (reply && withReply) {
      const quoted = sql(`${MESSAGE} WHERE friend = ? AND mark = ?`).get(row.friend, markOf(row.friend, 'message', reply));
      message.reply = { id: quoted?.id ?? 0 };
      if (quoted) {
        const original = complete(quoted, false);
        Object.assign(message.reply, { from: original.from, text: shorten(original.text, 160) }, original.files && { file: { kind: original.files[0].kind, name: original.files[0].name } });
      }
    }
    return message;
  }
  /** Puts a new text into a message and keeps when that was. It's how both devices know which text is the newest. */
  function rewrite(row, text, edited) {
    const body = open('message', row.friend, row.mark, row.body);
    sql('UPDATE messages SET body = ? WHERE id = ?').run(seal('message', row.friend, Buffer.from(row.mark), { ...body, text, edited }), row.id);
  }
  const byId = (friend, id) => sql(`${MESSAGE} WHERE friend = ? AND id = ?`).get(friend, id) ?? null;
  const byUid = (friend, uid) => sql(`${MESSAGE} WHERE friend = ? AND mark = ?`).get(friend, markOf(friend, 'message', uid)) ?? null;
  /** The key for a file in the mailbox `place`. The same file, message and mailbox give the same one, so an interrupted transfer can go on. */
  const partsOf = (friend, uid, { id, size }, place) => { const secret = createHmac('sha256', keys.letters).update(JSON.stringify([friend, uid, id, size, place])).digest(); return { secret, ...fileParts(secret, size) }; };
  const missing = (id) => sql('SELECT count(*) AS count FROM attachments WHERE message = ? AND gone = 0 AND tag NOT IN (SELECT tag FROM files)').get(id).count;

  const store = {
    // ---- Messages ----

    /**
     * Saves a message: { uid, at, text, reply, files: [{ id, size, name }], edited }. Your own files have to be saved before.
     * Returns { message, added }, and { message: null } for one that was deleted here.
     */
    add(friend, { uid, at, text, reply, files, edited }, { mine }) {
      const mark = markOf(friend, 'message', uid);
      if (sql('SELECT 1 FROM deleted WHERE friend = ? AND mark = ?').get(friend, mark)) return { message: null, added: false };
      const earlier = byUid(friend, uid);
      if (earlier) return { message: complete(earlier), added: false };
      const id = together(() => {
        const { lastInsertRowid } = sql('INSERT INTO messages (friend, mark, mine, state, body) VALUES (?, ?, ?, ?, ?)')
          .run(friend, mark, mine ? 1 : 0, mine ? STATE.waiting : STATE.done, seal('message', friend, mark, { uid, at, text, reply, files, edited }));
        files.forEach((file, position) => sql('INSERT INTO attachments (message, position, tag) VALUES (?, ?, ?)').run(lastInsertRowid, position, markOf(friend, 'file', file.id)));
        return lastInsertRowid;
      });
      return { message: complete(byId(friend, id)), added: true };
    },
    /**
     * Notes a call among the messages: { at, ms, declined }. `ms` is how long you talked, or null if you didn't, and `mine` that
     * you were the one who called. Only this device keeps it. The friend's makes a note of its own.
     */
    note(friend, { at, ms, declined = false }, { mine }) {
      const uid = randomBytes(16).toString('base64url');
      const mark = markOf(friend, 'message', uid);
      const { lastInsertRowid } = together(() => sql('INSERT INTO messages (friend, mark, mine, state, body) VALUES (?, ?, ?, ?, ?)')
        .run(friend, mark, mine ? 1 : 0, STATE.done, seal('message', friend, mark, { uid, at, text: '', reply: null, files: [], call: { ms, declined } })));
      return complete(byId(friend, lastInsertRowid));
    },
    message(friend, id) { const row = byId(friend, id); return row && complete(row); },
    /** Changes one of your own messages. `told`: the friend may have it already, so their app has to hear of it. */
    edit(friend, id, text, { told }) {
      const row = byId(friend, id);
      const { text: before, edited = 0 } = open('message', friend, row.mark, row.body);
      if (text !== before) together(() => {
        rewrite(row, text, Math.max(Date.now(), edited + 1));
        if (told) sql('INSERT INTO edits (message) VALUES (?) ON CONFLICT DO UPDATE SET left_at = NULL').run(id);
      });
      return store.message(friend, id);
    },
    /** The friend changed one of their messages. Returns its ID here, or null when there is nothing new. */
    editTheirs(friend, { uid, at, text }) {
      const row = byUid(friend, uid);
      if (!row || row.mine) return null;
      const { files, edited = 0 } = open('message', friend, row.mark, row.body);
      if (edited >= at || (!text && !files.length)) return null;
      rewrite(row, text, at);
      return row.id;
    },
    /** Changed messages that the friend's device hasn't confirmed: [{ uid, at, text }]. With `toLeave`, those that their mailbox should get. */
    edits(friend, { toLeave = false } = {}) {
      return sql(`SELECT messages.id, mark, body FROM edits JOIN messages ON messages.id = edits.message WHERE friend = ?
        ${toLeave ? `AND left_at IS NULL AND (state >= ${STATE.arrived} OR messages.id IN (SELECT message FROM held))` : ''} ORDER BY messages.id LIMIT 500`).all(friend)
        .map(({ mark, body }) => { const { uid, edited, text } = open('message', friend, mark, body); return { uid, at: edited, text }; });
    },
    idOf: (friend, uid) => byUid(friend, uid)?.id ?? null,
    leftEdits(friend, uids, at) { together(() => { for (const uid of uids) sql('UPDATE edits SET left_at = ? WHERE message = ?').run(at, byUid(friend, uid)?.id ?? 0); }); },
    /** Their device has the text from that time. Returns the message's ID if that was the newest one. */
    confirmEdit(friend, uid, at) {
      const row = byUid(friend, uid);
      if (!row?.mine || open('message', friend, row.mark, row.body).edited !== at) return null;
      return sql('DELETE FROM edits WHERE message = ?').run(row.id).changes ? row.id : null;
    },
    /** A page of messages, oldest first. */
    page(friend, before, most) {
      const rows = sql(`${MESSAGE} WHERE friend = ? AND id < ? ORDER BY id DESC LIMIT ?`).all(friend, before ?? Number.MAX_SAFE_INTEGER, most + 1);
      const more = rows.length > most;
      if (more) rows.pop();
      return { messages: rows.reverse().map((row) => complete(row)), more };
    },
    /** A page from further back: `around` one message, or `after` one. `more`: there are earlier ones, `later`: newer ones. */
    pageFrom(friend, { around = null, after = null }, most) {
      const from = around ?? after;
      const earlier = around === null ? [] : sql(`${MESSAGE} WHERE friend = ? AND id <= ? ORDER BY id DESC LIMIT ?`).all(friend, from, Math.ceil(most / 2)).reverse();
      const newer = sql(`${MESSAGE} WHERE friend = ? AND id > ? ORDER BY id LIMIT ?`).all(friend, from, most - earlier.length + 1);
      const later = newer.length > most - earlier.length;
      if (later) newer.pop();
      const rows = [...earlier, ...newer];
      const more = Boolean(sql('SELECT 1 FROM messages WHERE friend = ? AND id < ? LIMIT 1').get(friend, rows[0]?.id ?? from + 1));
      return { messages: rows.map((row) => complete(row)), more, later };
    },
    /**
     * Goes back through one chat, or all of them (null), and gives the messages whose text or files `fits`, the newest first. Every message has to be
     * decrypted for that, so it stops after `ms`. `next` is where to go on, or null when that was all.
     */
    search(friend, fits, { before = null, most, ms = 40 }) {
      const began = performance.now();
      const found = [];
      let next = null;
      let seen = 0;
      const rows = friend === null ? sql(`${MESSAGE} WHERE id < ? ORDER BY id DESC`).iterate(before ?? Number.MAX_SAFE_INTEGER)
        : sql(`${MESSAGE} WHERE friend = ? AND id < ? ORDER BY id DESC`).iterate(friend, before ?? Number.MAX_SAFE_INTEGER);
      for (const row of rows) {
        const { text, files } = open('message', row.friend, row.mark, row.body);
        if (fits([text, ...files.map(({ name }) => name)].join('\n'))) found.push(row);
        if (found.length < most && (++seen % 50 || performance.now() - began < ms)) continue;
        next = row.id;
        break;
      }
      return { messages: found.map((row) => ({ friend: row.friend, message: complete(row) })), next };
    },
    /** Your oldest message after `after` that the friend doesn't have completely, as it is sent. */
    nextWaiting(friend, after) {
      const row = sql(`${MESSAGE} WHERE friend = ? AND id > ? AND mine = 1 AND state < 2 ORDER BY id LIMIT 1`).get(friend, after);
      return row ? { id: row.id, ...open('message', friend, row.mark, row.body) } : null;
    },
    waiting(friend) { return sql('SELECT count(*) AS count FROM messages WHERE friend = ? AND mine = 1 AND state < 2').get(friend).count; },
    /** The friend's device says how far one of your messages is. Returns its ID when that is news. */
    settle(friend, uid, state) {
      const row = byUid(friend, uid);
      if (!row?.mine || row.state >= state) return null;
      sql('UPDATE messages SET state = ? WHERE id = ?').run(state, row.id);
      if (state >= STATE.done) sql('DELETE FROM held WHERE message = ?').run(row.id);
      return row.id;
    },
    /** Whether a received message has all its files, as far as they can still be had. */
    isWhole(friend, uid) { const row = byUid(friend, uid); return !row || missing(row.id) === 0; },
    /** What a received message still lacks: [{ id, size }]. */
    lacking(friend, uid) {
      const row = byUid(friend, uid);
      if (!row || row.mine || !missing(row.id)) return [];
      return complete(row).files.filter((file) => file.missing === 'coming').map(({ id, size }) => ({ id, size }));
    },
    /**
     * Deletes a message here. One of your own that the friend may already have is remembered until their device has
     * heard about it. Returns whether that is so, or null when there is no such message.
     */
    remove(friend, id) {
      const row = byId(friend, id);
      if (!row) return null;
      return together(() => {
        const { uid, call } = open('message', friend, row.mark, row.body);
        const known = Boolean(row.mine) && !call; // the friend's device never had the note of a call
        const tags = sql('SELECT tag FROM attachments WHERE message = ?').all(id).map(({ tag }) => Buffer.from(tag));
        sql('INSERT INTO deleted (friend, mark, body) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(friend, row.mark, known ? seal('deleted', friend, Buffer.from(row.mark), { uid }) : null);
        sql('DELETE FROM messages WHERE id = ?').run(id);
        clean(friend, tags);
        return known;
      });
    },
    /** The friend deleted one of their messages. Returns its ID here, or null. */
    removeTheirs(friend, uid) {
      const row = byUid(friend, uid);
      // It may still be in the mailbox. Then it mustn't show up later.
      if (!row) sql('INSERT INTO deleted (friend, mark) VALUES (?, ?) ON CONFLICT DO NOTHING').run(friend, markOf(friend, 'message', uid));
      if (!row || row.mine) return null;
      store.remove(friend, row.id);
      return row.id;
    },
    /** Numbers of deleted messages that the friend's device hasn't confirmed yet. */
    deletions(friend) { return sql('SELECT mark, body FROM deleted WHERE friend = ? AND body IS NOT NULL').all(friend).map(({ mark, body }) => open('deleted', friend, mark, body).uid); },
    confirmDeletion(friend, uid) { sql('DELETE FROM deleted WHERE friend = ? AND mark = ? AND body IS NOT NULL').run(friend, markOf(friend, 'message', uid)); },
    /** Deletes the whole chat on this device. `kept`: hashes of files that stay, for the friend's profile. */
    clear(friend, kept = []) {
      for (const [mark, file] of incoming) if (file.friend === friend) { incoming.delete(mark); reserved -= file.size; abandon(file); }
      return together(() => {
        // What the friend might send again must not come back.
        for (const { mark } of sql('SELECT mark FROM messages WHERE friend = ? AND mine = 0').all(friend)) sql('INSERT INTO deleted (friend, mark) VALUES (?, ?) ON CONFLICT DO NOTHING').run(friend, mark);
        sql('DELETE FROM messages WHERE friend = ?').run(friend);
        clean(friend, sql('SELECT tag FROM files WHERE friend = ?').all(friend).map(({ tag }) => Buffer.from(tag)), kept);
      });
    },
    /**
     * The friend has removed you. The chat stays, but nothing is on its way any more, in either direction. Returns the IDs of
     * the messages that look different now.
     */
    end(friend) {
      for (const [mark, file] of incoming) if (file.friend === friend) { incoming.delete(mark); reserved -= file.size; abandon(file); }
      return together(() => {
        for (const table of ['agreements', 'parcels']) sql(`DELETE FROM ${table} WHERE friend = ?`).run(friend);
        sql('DELETE FROM held WHERE message IN (SELECT id FROM messages WHERE friend = ?)').run(friend);
        const mine = sql(`UPDATE messages SET state = CASE state WHEN ${STATE.arrived} THEN ${STATE.cut} ELSE ${STATE.unsent} END WHERE friend = ? AND mine = 1 AND state < ${STATE.done} RETURNING id`).all(friend).map(({ id }) => id);
        const theirs = sql(`UPDATE attachments SET gone = 1 WHERE gone = 0 AND message IN (SELECT id FROM messages WHERE friend = ? AND mine = 0)
          AND tag NOT IN (SELECT tag FROM files) RETURNING message`).all(friend).map(({ message }) => message);
        return [...new Set([...mine, ...theirs])];
      });
    },
    /** Everything about a friend goes. */
    forget(friend) {
      store.clear(friend);
      for (const table of ['deleted', 'chats', 'agreements', 'parcels']) sql(`DELETE FROM ${table} WHERE friend = ?`).run(friend);
    },
    markRead(friend, id) {
      sql('INSERT INTO chats VALUES (?, ?) ON CONFLICT DO UPDATE SET read = max(read, excluded.read)').run(friend, id);
    },
    /** { read, unread }: the last message you've read, and how many came after it, up to 100. */
    chat(friend) {
      const read = sql('SELECT read FROM chats WHERE friend = ?').get(friend)?.read ?? 0;
      return { read, last: sql('SELECT max(id) AS last FROM messages WHERE friend = ?').get(friend).last ?? 0, unread: sql(`SELECT count(*) AS count FROM (SELECT 1 FROM messages WHERE friend = ? AND id > ? AND mine = 0 LIMIT ${MAX_UNREAD})`).get(friend, read).count };
    },

    /** The newest message for an overview: { from, at, text, file, files, call }. `file` is the first of `files`. Null when there is none. */
    newest(friend) {
      const row = sql(`${MESSAGE} WHERE friend = ? ORDER BY id DESC LIMIT 1`).get(friend);
      if (!row) return null;
      try {
        const { from, at, text, files = [], call } = complete(row, false);
        return { ...call && { call }, from, at, text: shorten(text, 120), files: files.length, file: files.length ? { kind: files[0].kind, name: files[0].name } : null };
      } catch { return null; } // a damaged one mustn't keep everything else from showing
    },

    // ---- Letters, for and from mailboxes ----

    /** The agreement that letters to this friend use now: { id, at }, or null. */
    agreement(friend) {
      const row = sql('SELECT id, at FROM agreements WHERE friend = ? AND ready = 1 ORDER BY at DESC LIMIT 1').get(friend);
      return row ? { id: Buffer.from(row.id).toString('base64url'), at: row.at } : null;
    },
    /** Saves a new agreement. It's used for writing after `agreed`, when the friend's device has it too. */
    agreeOn(friend, state, now = Date.now()) {
      const id = Buffer.from(state.id, 'base64url');
      together(() => {
        sql('INSERT INTO agreements (friend, id, at, body) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING').run(friend, id, now, seal('agreement', friend, id, state));
        const old = sql('SELECT id, at, ready FROM agreements WHERE friend = ? ORDER BY at DESC').all(friend);
        const used = old.find(({ ready }) => ready);
        old.forEach((entry, index) => { if (entry !== used && (index >= MOST_AGREEMENTS || entry.at < now - KEEP_AGREEMENTS)) sql('DELETE FROM agreements WHERE friend = ? AND id = ?').run(friend, entry.id); });
      });
    },
    agreed(friend, id) { sql('UPDATE agreements SET ready = 1 WHERE friend = ? AND id = ?').run(friend, Buffer.from(id, 'base64url')); },
    /** After adding a friend again, nothing from before counts. */
    forgetAgreements(friend) { sql('DELETE FROM agreements WHERE friend = ?').run(friend); },
    /** Encrypts a letter, or gives null without an agreement. Its key is gone from here before anyone gets the letter. */
    sealLetter(friend, contents) {
      const now = store.agreement(friend);
      if (!now) return null;
      const id = Buffer.from(now.id, 'base64url');
      const { body } = sql('SELECT body FROM agreements WHERE friend = ? AND id = ?').get(friend, id);
      const { state, letter } = ratchet.seal(open('agreement', friend, id, body), contents);
      sql('UPDATE agreements SET body = ? WHERE friend = ? AND id = ?').run(seal('agreement', friend, id, state), friend, id);
      return letter;
    },
    /**
     * Opens a letter and gives its contents to `use`. What `use` saves and the deleted key count together or not at all.
     * Returns whether it could be opened.
     */
    openLetter(friend, letter, use) {
      for (const { id, body } of sql('SELECT id, body FROM agreements WHERE friend = ? ORDER BY at DESC').all(friend)) {
        const opened = ratchet.open(open('agreement', friend, id, body), letter);
        if (!opened) continue;
        together(() => {
          // Whoever writes with an agreement has it.
          sql('UPDATE agreements SET ready = 1, body = ? WHERE friend = ? AND id = ?').run(seal('agreement', friend, Buffer.from(id), opened.state), friend, id);
          use(opened.contents);
        });
        return true;
      }
      return false;
    },

    /** Your oldest messages that the friend doesn't have and that aren't in their mailbox either: [{ id, ...message }]. `since`: those left before count as lost. */
    toLeave(friend, most, since) {
      return sql(`SELECT messages.id, friend, mark, body FROM messages LEFT JOIN held ON message = messages.id
        WHERE friend = ? AND mine = 1 AND state < ${STATE.done} AND (item IS NULL OR held.at < ?) ORDER BY messages.id LIMIT ?`).all(friend, since, most)
        .map((row) => ({ id: row.id, ...open('message', friend, row.mark, row.body) }));
    },
    /** A letter with this message is in the friend's mailbox now. */
    hold(id, item, { whole, at = Date.now() }) { sql('INSERT INTO held (message, item, at, whole) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET item = excluded.item, at = excluded.at, whole = excluded.whole, parts = 0').run(id, item, at, whole); },
    /** The oldest message with files that still have to follow their letter: { id, uid, files, parts }, or null. */
    unfinished(friend) {
      const row = sql(`SELECT messages.id, mark, body, parts FROM held JOIN messages ON messages.id = message WHERE friend = ? AND state < ${STATE.done} AND whole = 0 ORDER BY messages.id LIMIT 1`).get(friend);
      if (!row) return null;
      const { uid, files } = open('message', friend, row.mark, row.body);
      return { id: row.id, uid, files, parts: row.parts };
    },
    partsLeft(id, parts, whole = 0) { sql('UPDATE held SET parts = ?, whole = ? WHERE message = ?').run(parts, whole, id); },
    partsOf,
    /** What of a message is in the friend's mailbox, as numbers there. For taking it back. */
    heldItems(friend, id, place) {
      const held = sql('SELECT item, parts FROM held WHERE message = ?').get(id);
      const row = held && byId(friend, id);
      if (!row) return [];
      const { uid, files } = open('message', friend, row.mark, row.body);
      const parts = files.filter(({ size }) => fitsMailbox(size)).flatMap((file) => { const { count, name } = partsOf(friend, uid, file, place); return Array.from({ length: count }, (_, index) => name(index)); });
      return [Buffer.from(held.item), ...parts.slice(0, held.parts + 20)].map((item) => item.toString('base64url')); // some may be on their way
    },
    /**
     * The same, before a message is deleted here. Its letter goes with everything in it, so other messages from it are left again,
     * and so is the news about changed and deleted ones.
     */
    takeBack(friend, id, place) {
      const held = sql('SELECT item, at FROM held WHERE message = ?').get(id);
      if (!held) return [];
      together(() => {
        sql('UPDATE held SET at = 0 WHERE item = ?').run(held.item);
        sql('UPDATE deleted SET left_at = NULL WHERE friend = ? AND left_at = ?').run(friend, held.at);
        sql('UPDATE edits SET left_at = NULL WHERE left_at = ? AND message IN (SELECT id FROM messages WHERE friend = ?)').run(held.at, friend);
      });
      return store.heldItems(friend, id, place);
    },
    /** The friend has another mailbox, or none: nothing is held any more. Returns the messages for which that is news. */
    letGoOfHeld(friend) {
      sql('UPDATE deleted SET left_at = NULL WHERE friend = ?').run(friend);
      sql('UPDATE edits SET left_at = NULL WHERE message IN (SELECT id FROM messages WHERE friend = ?)').run(friend);
      return sql('DELETE FROM held WHERE message IN (SELECT id FROM messages WHERE friend = ?) RETURNING message').all(friend).map(({ message }) => message);
    },
    /** How many of your messages are in the friend's mailbox. */
    heldCount(friend) { return sql(`SELECT count(*) AS count FROM held JOIN messages ON messages.id = message WHERE friend = ? AND state < ${STATE.done}`).get(friend).count; },
    /** Numbers of deleted messages that the friend's mailbox hasn't heard about yet. */
    deletionsToLeave(friend) { return sql('SELECT mark, body FROM deleted WHERE friend = ? AND body IS NOT NULL AND left_at IS NULL LIMIT 200').all(friend).map(({ mark, body }) => open('deleted', friend, mark, body).uid); },
    leftDeletions(friend, uids, at) { together(() => { for (const uid of uids) sql('UPDATE deleted SET left_at = ? WHERE friend = ? AND mark = ?').run(at, friend, markOf(friend, 'message', uid)); }); },

    /** A letter said that this file is in your mailbox too, and how to open it. */
    expectParcel(friend, { id, size }, secret) {
      const tag = markOf(friend, 'file', id);
      sql('INSERT INTO parcels VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET at = excluded.at, body = excluded.body').run(tag, friend, Date.now(), seal('parcel', friend, tag, { hash: id, size, secret }));
    },
    parcels() { return sql('SELECT tag, friend, at, body FROM parcels ORDER BY at').all().map(({ tag, friend, at, body }) => ({ friend, at, ...open('parcel', friend, tag, body) })); },
    dropParcel(friend, hash) { sql('DELETE FROM parcels WHERE tag = ?').run(markOf(friend, 'file', hash)); },

    // ---- Files ----

    /** Saves a file of your own. Returns { id, size, removed }, with the messages whose files had to make room. */
    keep(friend, bytes) {
      const hash = createHash('sha256').update(bytes).digest('hex');
      const tag = markOf(friend, 'file', hash);
      if (fileRow(tag)) return { id: hash, size: bytes.length, removed: [] };
      const removed = [];
      if (!makeRoom(bytes.length, removed)) {
        throw new ChatStoreError(space() - bytes.length < spare ? 'Your drive is too full for this file.' : 'This file doesn’t fit into the space for private chats. You can change that in the settings under Private chats.', 'private-full');
      }
      const file = startWriting(bytes.length);
      try {
        for (let at = 0; at < bytes.length; at += PIECE) write(file, bytes.subarray(at, at + PIECE));
        together(() => finish(friend, tag, file, hash));
      } catch (error) {
        abandon(file);
        if (['ENOSPC', 'EDQUOT'].includes(error.code)) throw new ChatStoreError('Your drive is full, so this couldn’t be saved.', 'drive-full');
        throw error;
      }
      return { id: hash, size: bytes.length, removed };
    },
    has: (friend, hash) => fileRow(markOf(friend, 'file', hash)) !== null,
    /** Starts or continues to receive a file. Returns { received, removed }, or null when there is no room for it. */
    receive(friend, hash, size) {
      const mark = markOf(friend, 'file', hash).toString('hex');
      const running = incoming.get(mark);
      if (running?.size === size) return { received: running.received, removed: [] };
      const removed = [];
      if (running) store.stopReceiving(friend, hash);
      if (!makeRoom(size, removed)) return null;
      incoming.set(mark, { ...startWriting(size), friend });
      reserved += size;
      return { received: 0, removed };
    },
    /**
     * The next piece. Returns { received, done }; `done` is 'right' or, when it isn't the promised file, 'wrong'. `at`: where
     * in the file it belongs. A piece that is here already, over another connection, is skipped.
     */
    receivePiece(friend, hash, bytes, at = null) {
      const tag = markOf(friend, 'file', hash);
      const mark = tag.toString('hex');
      const file = incoming.get(mark);
      const start = at ?? file?.received;
      if (!file || start > file.received || bytes.length !== Math.min(PIECE, file.size - start)) return null;
      if (start < file.received) return { received: file.received, done: null };
      write(file, bytes);
      if (file.received < file.size) return { received: file.received, done: null };
      incoming.delete(mark);
      reserved -= file.size;
      if (file.sum.digest('hex') !== hash) {
        abandon(file);
        return { received: file.received, done: 'wrong' };
      }
      try { together(() => finish(friend, tag, file, hash)); } catch (error) { abandon(file); throw error; }
      return { received: file.received, done: 'right' };
    },
    stopReceiving(friend, hash) {
      const mark = markOf(friend, 'file', hash).toString('hex');
      const file = incoming.get(mark);
      if (!file) return;
      incoming.delete(mark);
      reserved -= file.size;
      abandon(file);
    },
    /** The friend no longer has this file, or sent another one instead. Returns the messages that show it. */
    giveUp(friend, hash) {
      store.stopReceiving(friend, hash);
      return sql('UPDATE attachments SET gone = 1 WHERE tag = ? AND tag NOT IN (SELECT tag FROM files) RETURNING message').all(markOf(friend, 'file', hash)).map(({ message }) => message);
    },
    /** Received messages that show this file. */
    messagesWith(friend, hash) { return sql('SELECT DISTINCT message FROM attachments JOIN messages ON id = message WHERE tag = ? AND mine = 0').all(markOf(friend, 'file', hash)).map(({ message }) => message); },
    /** For the friend's device: reads the pieces of a file that is in one of your messages to this friend, or null. */
    reader(friend, uid, hash) {
      const row = byUid(friend, uid);
      const tag = markOf(friend, 'file', hash);
      if (!row?.mine || !sql('SELECT 1 FROM attachments WHERE message = ? AND tag = ?').get(row.id, tag)) return null;
      const file = find(friend, hash);
      if (!file) return null;
      const handle = openSync(onDrive(file.name), 'r');
      return {
        size: file.size,
        message: row.id,
        read(offset) {
          const sealed = Buffer.alloc(Math.min(PIECE, file.size - offset) + 16);
          readSync(handle, sealed, 0, sealed.length, offset / PIECE * SEALED);
          return unlock(file.key, place(offset / PIECE), sealed);
        },
        close: () => closeSync(handle),
      };
    },
    /** A whole file, or null when it isn't here. */
    bytes(friend, hash) { const file = find(friend, hash); return file && readWhole(file); },
    /** Deletes files that belonged to a profile, unless a message shows them too. */
    letGo(friend, hashes, kept = []) { together(() => clean(friend, hashes.map((hash) => markOf(friend, 'file', hash)), kept)); },
    /** Deletes files that were saved for a message that was never sent. For the start of the app. */
    sweep(friend, kept) { together(() => clean(friend, sql('SELECT tag FROM files WHERE friend = ?').all(friend).map(({ tag }) => Buffer.from(tag)), kept)); },
    /** Brings the files under the limit, after it was lowered. Returns the messages whose files went. */
    tidy() { const removed = []; makeRoom(0, removed); return removed; },
    /** { used, free, spare }: bytes that files need here, that are free on the drive, and below which no more files fit. */
    usage() { let free = null; try { free = space(); } catch {} return { used: used(), free, spare }; },
    /**
     * A copy of the database for a backup. The keys for letters stay out of it: each may be used only once, and an old
     * state would use some again. Returns the names of the files that belong to it.
     */
    copyTo(target) {
      copyDatabase(db, target);
      const copy = new DatabaseSync(target);
      try {
        copy.exec('PRAGMA secure_delete = ON; DELETE FROM agreements;');
        return copy.prepare('SELECT name FROM files').all().map(({ name }) => name);
      } finally { copy.close(); }
    },
    close() {
      for (const file of incoming.values()) abandon(file);
      incoming.clear();
      db.close();
    },
  };
  return store;
}
