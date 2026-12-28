import { randomBytes } from 'node:crypto';
import { statfsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MAILBOX_LIMITS } from '../../shared/mailbox.mjs';
import { RefusedError } from '../../shared/protocol.mjs';
import { StoreError } from './store.mjs';

const DAY = 24 * 60 * 60 * 1000;
const GB = 1024 ** 3;
const MOST = 1000; // mailboxes on one server
const refuse = (code) => { throw new RefusedError(code); };

// Each entry brings the database one version further. Never change an entry that is already released: add a new one.
const MIGRATIONS = [`
  CREATE TABLE mailboxes (
    id TEXT PRIMARY KEY,
    used INTEGER NOT NULL, -- the day of the last visit
    mark TEXT NOT NULL     -- different for each one that was ever made, so friends notice when it has been lost and made again
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE accesses (
    id TEXT PRIMARY KEY,
    mailbox TEXT NOT NULL REFERENCES mailboxes (id) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX accesses_by_mailbox ON accesses (mailbox);
  CREATE TABLE items (
    number INTEGER PRIMARY KEY AUTOINCREMENT, -- the order in which they came
    mailbox TEXT NOT NULL REFERENCES mailboxes (id) ON DELETE CASCADE,
    access TEXT NOT NULL REFERENCES accesses (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    part INTEGER NOT NULL,
    day INTEGER NOT NULL,                     -- only the day, because nothing here needs the exact time
    size INTEGER NOT NULL,
    body BLOB NOT NULL,
    UNIQUE (mailbox, id)
  ) STRICT;
  CREATE INDEX items_by_place ON items (mailbox, access, size);
  CREATE INDEX items_by_access ON items (access);
  CREATE INDEX items_by_day ON items (day);
`];

/**
 * The mailboxes of people whose friends leave encrypted messages here. They are in a file of their own: nothing in it
 * says which member a mailbox belongs to, and the hub doesn't know either. `total` is the space for all of them.
 * `now` and `space` can be replaced in tests.
 */
export function openMailboxes(file, { total = 2 * GB, spare = GB, now = Date.now, space = () => { const { bavail, bsize } = statfsSync(path.dirname(file)); return bavail * bsize; } } = {}) {
  let db;
  try {
    db = new DatabaseSync(file);
    db.exec('PRAGMA auto_vacuum = INCREMENTAL; PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;');
    const { user_version: version } = db.prepare('PRAGMA user_version').get();
    if (version > MIGRATIONS.length) throw new StoreError('The mailboxes on this server were made by a newer version of CaelisLux. Update the server program.');
    for (let next = version; next < MIGRATIONS.length; next++) db.exec(`BEGIN IMMEDIATE; ${MIGRATIONS[next]} PRAGMA user_version = ${next + 1}; COMMIT;`);
    db.exec('BEGIN IMMEDIATE; COMMIT;'); // takes the lock now
  } catch (error) {
    try { db?.close(); } catch {}
    throw error instanceof StoreError ? error : new StoreError(`The file mailboxes.db can’t be opened (${error.message}). To start with empty mailboxes, stop the server and delete it.`);
  }
  const statements = new Map();
  const sql = (text) => {
    if (!statements.has(text)) statements.set(text, db.prepare(text));
    return statements.get(text);
  };
  function together(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  const today = () => Math.floor(now() / DAY);
  const sum = (where, ...values) => sql(`SELECT count(*) AS count, coalesce(sum(size), 0) AS size FROM items ${where}`).get(...values);
  let all = null; // bytes in all mailboxes, counted again after something was deleted

  const mailboxes = {
    has: (id) => sql('SELECT 1 FROM mailboxes WHERE id = ?').get(id) !== undefined,
    markOf: (id) => sql('SELECT mark FROM mailboxes WHERE id = ?').get(id).mark,
    /** Whether there is room for one more. */
    room: () => sql('SELECT count(*) AS count FROM mailboxes').get().count < MOST,
    make(id) { sql('INSERT INTO mailboxes VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(id, today(), randomBytes(12).toString('base64url')); },
    /** The owner is here. */
    visit(id) { sql('UPDATE mailboxes SET used = ? WHERE id = ?').run(today(), id); },
    /** The mailbox that an access belongs to, or null. */
    behind: (access) => sql('SELECT mailbox FROM accesses WHERE id = ?').get(access)?.mailbox ?? null,
    /** Exactly these may leave something from now on. What the others left goes. */
    allow(id, accesses) {
      together(() => {
        for (const { id: known } of sql('SELECT id FROM accesses WHERE mailbox = ?').all(id)) if (!accesses.includes(known)) sql('DELETE FROM accesses WHERE id = ?').run(known);
        for (const access of accesses) {
          const other = mailboxes.behind(access);
          if (other === null) sql('INSERT INTO accesses VALUES (?, ?)').run(access, id);
          else if (other !== id) refuse('not-understood');
        }
      });
      all = null;
    },
    /** Returns whether it's new. The same one again changes nothing, so an app can repeat it after a lost connection. */
    put(id, access, { item, part, bytes }) {
      const known = sql('SELECT access FROM items WHERE mailbox = ? AND id = ?').get(id, item);
      if (known) return known.access === access ? false : refuse('not-understood');
      const { length: size } = bytes;
      for (const [{ count, size: used }, most, mostItems] of [[sum('WHERE mailbox = ?', id), MAILBOX_LIMITS.space, MAILBOX_LIMITS.items], [sum('WHERE mailbox = ? AND access = ?', id, access), MAILBOX_LIMITS.each, MAILBOX_LIMITS.itemsEach]]) {
        if (used + size > most || count >= mostItems) refuse('mailbox-full');
      }
      all ??= sum('').size;
      if (all + size > total || space() - size < spare) refuse('mailbox-full');
      sql('INSERT INTO items (mailbox, access, id, part, day, size, body) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, access, item, part ? 1 : 0, today(), size, bytes);
      all += size;
      return true;
    },
    list(id, after) {
      const items = sql('SELECT number, id, access, part, size FROM items WHERE mailbox = ? AND number > ? ORDER BY number LIMIT ?').all(id, after, MAILBOX_LIMITS.list + 1);
      const more = items.length > MAILBOX_LIMITS.list;
      if (more) items.pop();
      return { items: items.map((item) => ({ ...item, part: item.part === 1 })), more };
    },
    read: (id, item) => sql('SELECT body FROM items WHERE mailbox = ? AND id = ?').get(id, item)?.body ?? null,
    /** Deletes things: the owner has them now, or (with `access`) the friend who left them takes them back. */
    drop(id, items, access = null) {
      together(() => { for (const item of items) sql('DELETE FROM items WHERE mailbox = ? AND id = ? AND access = coalesce(?, access)').run(id, item, access); });
      all = null;
    },
    used: (id) => sum('WHERE mailbox = ?', id).size,
    end(id) { sql('DELETE FROM mailboxes WHERE id = ?').run(id); all = null; },
    /** The server doesn't offer them any more. */
    clear() { sql('DELETE FROM mailboxes').run(); all = null; mailboxes.shrink(); },
    /** Deletes what nobody picked up in time, and mailboxes that nobody visits. */
    tidy() {
      sql('DELETE FROM items WHERE day < ?').run(today() - MAILBOX_LIMITS.days);
      sql('DELETE FROM mailboxes WHERE used < ?').run(today() - MAILBOX_LIMITS.unusedDays);
      all = null;
      mailboxes.shrink();
    },
    /** Gives space on the drive back. */
    shrink() { db.exec('PRAGMA incremental_vacuum'); },
    close() { db.close(); },
  };
  mailboxes.tidy();
  return mailboxes;
}
