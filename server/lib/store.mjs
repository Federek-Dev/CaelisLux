import { createHash, randomBytes, randomInt } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { copyDatabase } from '../../node/backup.mjs';
import { ADMIN, NOTHING, POWERS, USUAL, accessTo, forEveryone, helpsRun, levelsOf, mergeRules, readRules, withoutRole } from '../../shared/access.mjs';
import { ONLY_CALLS, RefusedError } from '../../shared/protocol.mjs';
import { LIMITS, nameKey, numberedUsername, shorten, usernameKey } from '../../shared/text.mjs';

/** A problem with the data folder that the host has to solve. The message is shown as it is. */
/** `code` is 'port' when only the port is the problem. */
export class StoreError extends Error {
  constructor(message, code = null) { super(message); this.code = code; }
}

/**
 * Makes the rules of 0.20.0 from two columns of 0.19.0. Each of those held "all" or a list of roles, as JSON. Whoever could
 * write there could also send files.
 */
const rulesFrom = (see, write) => {
  const words = [['see', see], ['write', write], ['files', write]];
  const everyone = words.map(([word, column]) => `SELECT '${word}' AS word WHERE ${column} = '"all"'`).join(' UNION ALL ');
  const roles = words.map(([word, column]) => `SELECT value AS role, '${word}' AS word FROM json_each(CASE ${column} WHEN '"all"' THEN '[]' ELSE ${column} END)`).join(' UNION ALL ');
  return `json_object('everyone', json((SELECT json_group_array(word) FROM (${everyone}))),
    'roles', json((SELECT json_group_array(json_object('role', role, 'yes', json(words), 'no', json('[]'))) FROM (SELECT role, json_group_array(word) AS words FROM (${roles}) GROUP BY role))))`;
};

/**
 * Makes the rules of 0.21.0 from those of 0.20.0, where a list said what everyone can do. `all`: what isn't in it becomes a
 * no, and the rest a yes. Otherwise, what is as usual stays open.
 */
const openRules = (all) => {
  const words = (test) => `json((SELECT json_group_array(value) FROM json_each('["see","write","files","moderate"]') WHERE ${test}))`;
  const listed = "value IN (SELECT value FROM json_each(rules, '$.everyone'))";
  return `json_object('everyone', json_object('yes', ${words(all ? listed : `${listed} AND value = 'moderate'`)}, 'no', ${words(all ? `NOT ${listed}` : `NOT ${listed} AND value <> 'moderate'`)}), 'roles', json_extract(rules, '$.roles'))`;
};

// Each entry brings the database one version further. Never change an entry that is already released: add a new one.
export const MIGRATIONS = [`
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  CREATE TABLE members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    name_key TEXT UNIQUE,                 -- NULL once the person has left, so the name is free again
    role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
    joined_at INTEGER NOT NULL,
    left_at INTEGER
  ) STRICT;
  CREATE TABLE devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    member_id INTEGER NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    device TEXT NOT NULL UNIQUE,
    added_at INTEGER NOT NULL,
    revoked_at INTEGER
  ) STRICT;
  CREATE TABLE channels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE,
    topic TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, -- always grows, so it also gives the order
    channel_id INTEGER NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
    member_id INTEGER NOT NULL REFERENCES members (id),
    nonce TEXT NOT NULL,                  -- chosen by the app: sending the same message again doesn't double it
    text TEXT NOT NULL,
    sent_at INTEGER NOT NULL,
    UNIQUE (member_id, nonce)
  ) STRICT;
  CREATE INDEX messages_by_channel ON messages (channel_id, id);
  CREATE TABLE invites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code_hash TEXT NOT NULL UNIQUE,       -- the code itself is never stored
    role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
    created_by INTEGER REFERENCES members (id),
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    max_uses INTEGER,
    uses INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE reads (
    member_id INTEGER NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    channel_id INTEGER NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
    message_id INTEGER NOT NULL,
    PRIMARY KEY (member_id, channel_id)
  ) STRICT, WITHOUT ROWID;
`, `
  CREATE TABLE blobs (                    -- the files themselves are in the folder "files", see files.mjs
    hash TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('picture', 'video', 'file')),
    mime TEXT NOT NULL,
    width INTEGER,
    height INTEGER,
    added_at INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE attachments (
    message_id INTEGER NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    hash TEXT NOT NULL REFERENCES blobs (hash),
    name TEXT NOT NULL,
    PRIMARY KEY (message_id, position)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX attachments_by_hash ON attachments (hash);
  ALTER TABLE messages ADD COLUMN reply_to INTEGER; -- stays when that message is deleted, so the quote can say so
  ALTER TABLE members ADD COLUMN removed TEXT CHECK (removed IN ('kicked', 'banned')); -- NULL: here, or left by themselves
  ALTER TABLE members ADD COLUMN bio TEXT NOT NULL DEFAULT '';
  ALTER TABLE members ADD COLUMN color TEXT;
  ALTER TABLE members ADD COLUMN design TEXT;
  ALTER TABLE members ADD COLUMN avatar TEXT REFERENCES blobs (hash);
  ALTER TABLE members ADD COLUMN banner TEXT REFERENCES blobs (hash);
  CREATE INDEX members_by_avatar ON members (avatar);
  CREATE INDEX members_by_banner ON members (banner);
`, `
  UPDATE members SET name_key = NULL;     -- no longer used: names may repeat since then
  ALTER TABLE members ADD COLUMN username TEXT; -- stays forever, also when the person leaves. NULL: not chosen yet
  ALTER TABLE members ADD COLUMN username_key TEXT; -- see usernameKey()
  CREATE UNIQUE INDEX members_by_username ON members (username_key);
`, `
  ALTER TABLE members ADD COLUMN number INTEGER; -- the ID that people see, see memberNumber(). Given when the store opens
  CREATE UNIQUE INDEX members_by_number ON members (number);
  ALTER TABLE members ADD COLUMN invite INTEGER; -- the invite they came with last, also when it's gone. NULL: before 0.13.0
  ALTER TABLE members ADD COLUMN invited_by INTEGER REFERENCES members (id); -- NULL: unknown, or the host's own link
  CREATE TABLE names (                    -- what people were called before, so that a new name hides nobody
    member_id INTEGER NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    until INTEGER NOT NULL,
    PRIMARY KEY (member_id, name)
  ) STRICT, WITHOUT ROWID;
`, `
  CREATE TABLE usernames (                -- earlier ones. They stay reserved, so nobody can pose as someone who changed theirs
    key TEXT PRIMARY KEY,                 -- see usernameKey()
    member_id INTEGER NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    username TEXT NOT NULL,
    until INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX usernames_by_member ON usernames (member_id);
`, `
  ALTER TABLE messages ADD COLUMN edited_at INTEGER; -- NULL: never
  CREATE TABLE waiting (                  -- people who want to join, while everyone new needs a yes
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account TEXT NOT NULL UNIQUE,
    device TEXT NOT NULL,
    name TEXT NOT NULL,
    username TEXT,
    invite INTEGER NOT NULL,              -- as in members
    invited_by INTEGER REFERENCES members (id),
    asked_at INTEGER NOT NULL,
    declined_at INTEGER                   -- NULL: not answered yet. A no stays for a while, so their app hears of it
  ) STRICT;
`, `
  CREATE TABLE roles (
    id INTEGER PRIMARY KEY AUTOINCREMENT, -- never given twice, so a new role can't open what an old one did
    name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE,
    color TEXT,
    apart INTEGER NOT NULL DEFAULT 0,     -- 1: its people are a group of their own in the list of members
    position INTEGER NOT NULL             -- the smallest first. Of someone's roles, the first one counts for colour and group
  ) STRICT;
  CREATE TABLE member_roles (
    member_id INTEGER NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    role_id INTEGER NOT NULL REFERENCES roles (id) ON DELETE CASCADE,
    PRIMARY KEY (member_id, role_id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX member_roles_by_role ON member_roles (role_id);
  CREATE TABLE categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    position INTEGER NOT NULL,
    see TEXT NOT NULL,                    -- who can see its channels, and who can write there. JSON, see access.mjs
    write TEXT NOT NULL
  ) STRICT;
  ALTER TABLE channels ADD COLUMN category INTEGER REFERENCES categories (id);
  ALTER TABLE channels ADD COLUMN position INTEGER NOT NULL DEFAULT 0; -- within the category. The same: the older one first
  ALTER TABLE channels ADD COLUMN see TEXT;   -- NULL: like its category
  ALTER TABLE channels ADD COLUMN write TEXT;
`, `
  ALTER TABLE roles ADD COLUMN manages INTEGER NOT NULL DEFAULT 0; -- 1: its people can manage channels
  ALTER TABLE categories ADD COLUMN rules TEXT NOT NULL DEFAULT '{"everyone":[],"roles":[]}'; -- what everyone and each role can do. JSON, see access.mjs
  ALTER TABLE channels ADD COLUMN rules TEXT;                      -- NULL: like its category
  UPDATE categories SET rules = ${rulesFrom('see', 'write')};
  UPDATE channels SET rules = (SELECT ${rulesFrom('place.see', 'place.write')} FROM (SELECT
    coalesce(channels.see, (SELECT see FROM categories WHERE id = channels.category), '"all"') AS see,
    coalesce(channels.write, (SELECT write FROM categories WHERE id = channels.category), '"all"') AS write) AS place)
    WHERE see IS NOT NULL OR write IS NOT NULL;
  ALTER TABLE categories DROP COLUMN see;
  ALTER TABLE categories DROP COLUMN write;
  ALTER TABLE channels DROP COLUMN see;
  ALTER TABLE channels DROP COLUMN write;
`, `
  -- A channel in a category had either no rules or all of them. So those with some don't ask their category for anything.
  UPDATE channels SET rules = CASE WHEN rules IS NULL THEN '{"everyone":{"yes":[],"no":[]},"roles":[]}' WHEN category IS NULL THEN ${openRules(false)} ELSE ${openRules(true)} END;
  UPDATE categories SET rules = ${openRules(false)};
`, `
  ALTER TABLE roles ADD COLUMN can TEXT NOT NULL DEFAULT '[]'; -- what it allows on the whole server: a list of permissions, JSON. For everyone, that's in meta
`, `
  ALTER TABLE roles ADD COLUMN powers TEXT NOT NULL DEFAULT '[]'; -- what its people can do with others: a list of powers, JSON, see access.mjs. For everyone, that's in meta
`, `
  ALTER TABLE channels ADD COLUMN kind TEXT NOT NULL DEFAULT 'text';   -- 'voice': people can also talk there. It never changes
  ALTER TABLE members ADD COLUMN silenced INTEGER NOT NULL DEFAULT 0;  -- 1: muted for everyone in voice channels. It stays when they leave
  UPDATE meta SET value = json_insert(value, '$.yes[#]', 'speak') WHERE key = 'everyone'; -- as on servers where nothing was set
`, `
  UPDATE meta SET value = json_insert(value, '$.yes[#]', 'share') WHERE key = 'everyone'; -- the same for showing a screen
`];

const hashCode = (code) => createHash('sha256').update(`CaelisLux invite v1 ${code}`).digest('base64url');
const refuse = (code) => { throw new RefusedError(code); };
const MAX_NAMES = 20; // earlier names kept for each person
const MAX_USERNAMES = 5; // earlier usernames reserved for each person. More would let someone block them for the others
const USERNAME_PAUSE = 24 * 3600_000; // between two changes
const KEEP_DECLINED = 30 * 24 * 3600_000;
const SEARCH_ROWS = 20_000; // messages that one search looks through before it takes a break
const SEARCH_MS = 40; // or this long, because nothing else happens on the server meanwhile
export const MAX_UNREAD = 100; // counted up to here, shown as "99+"

/** What a new server starts with, as [category, channel, kind]. It's only a start: its owner can rename and delete all of it. */
const STARTER = [['Text Channels', 'general', 'text'], ['Voice Channels', 'Lounge', 'voice']];

/** Everything a server remembers. `file` may be ':memory:' for tests. `now` can be replaced in tests, and with `bare`, a new server only has "general". */
export function openStore(file, { now = Date.now, maxMembers = 500, bare = false } = {}) {
  let db;
  try {
    db = new DatabaseSync(file);
    // One program per data folder: a second one would not know about the first one's messages.
    db.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;');
    const { user_version: version } = db.prepare('PRAGMA user_version').get();
    if (version > MIGRATIONS.length) throw new StoreError('This server data was made by a newer version of CaelisLux. Update the server program.');
    for (let next = version; next < MIGRATIONS.length; next++) {
      db.exec(`BEGIN IMMEDIATE; ${MIGRATIONS[next]} PRAGMA user_version = ${next + 1}; COMMIT;`);
    }
    db.exec('BEGIN IMMEDIATE; COMMIT;'); // takes the lock now, not at the first message
  } catch (error) {
    try { db?.close(); } catch {}
    if (error instanceof StoreError) throw error;
    if (/locked|busy/i.test(error.message)) throw new StoreError('Another CaelisLux server is already running with this data folder.');
    throw new StoreError(`The server data can’t be opened (${error.message}).`);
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
      db.exec('ROLLBACK');
      throw error;
    }
  }

  /** `role` is what someone is here, from the owner or through one of their roles. **Ask for it this way,** and not in the table. */
  const MEMBER = `SELECT id, number, account, name, username, CASE WHEN role = 'member' AND EXISTS (SELECT 1 FROM member_roles JOIN roles ON roles.id = role_id, json_each(roles.powers) WHERE member_id = members.id AND json_each.value = '${ADMIN}')
    THEN 'admin' ELSE role END AS role, joined_at AS joined, left_at AS leftAt, removed, silenced, bio, color, design, avatar, banner, (SELECT json_group_array(role_id) FROM member_roles WHERE member_id = members.id) AS roles FROM members`;
  const readMember = (row) => (row ? { ...row, silenced: row.silenced === 1 && row.role !== 'owner', roles: JSON.parse(row.roles) } : null);
  const MESSAGE = 'SELECT id, member_id AS "from", sent_at AS at, text, edited_at AS edited, reply_to AS reply FROM messages';
  const WAITING = 'SELECT id, account, device, name, username, invite, invited_by AS "by", asked_at AS at, declined_at AS declined FROM waiting';
  const PROFILE = ['bio', 'color', 'design', 'avatar', 'banner'];

  /**
   * Gives a member a username and returns it. Someone else's is taken, also after they left, and so are their last ones
   * from before. With `fit`, it gets a number then. Going back to an earlier one of your own is always possible.
   */
  function takeUsername(memberId, wanted, { fit = false } = {}) {
    const isTaken = (key) => Boolean(sql('SELECT 1 FROM members WHERE username_key = ? AND id <> ?').get(key, memberId) ?? sql('SELECT 1 FROM usernames WHERE key = ? AND member_id <> ?').get(key, memberId));
    let username = wanted;
    for (let number = 2; isTaken(usernameKey(username)); number++) {
      if (!fit || number > 9999) refuse('username-taken');
      username = numberedUsername(wanted, number);
    }
    const { username: before } = store.member(memberId);
    if (username === before) return before;
    const [key, keyBefore] = [usernameKey(username), before === null ? null : usernameKey(before)];
    if (before !== null && key !== keyBefore) {
      const { last } = sql('SELECT max(until) AS last FROM usernames WHERE member_id = ?').get(memberId);
      const { changes: wasMine } = sql('DELETE FROM usernames WHERE key = ?').run(key);
      if (!wasMine && last !== null && now() - last < USERNAME_PAUSE) refuse('username-wait');
      sql('INSERT INTO usernames VALUES (?, ?, ?, ?)').run(keyBefore, memberId, before, now());
      sql('DELETE FROM usernames WHERE member_id = ? AND key NOT IN (SELECT key FROM usernames WHERE member_id = ? ORDER BY until DESC, key LIMIT ?)').run(memberId, memberId, MAX_USERNAMES);
    }
    sql('UPDATE members SET username = ?, username_key = ? WHERE id = ?').run(username, key, memberId);
    return username;
  }
  /** Gives everyone an ID who has none. It's random, so it says nothing about who came first or how many there are. */
  function giveNumbers() {
    for (const { id } of sql('SELECT id FROM members WHERE number IS NULL').all()) {
      let number;
      do number = randomInt(100_000, 1_000_000); while (sql('SELECT 1 FROM members WHERE number = ?').get(number));
      sql('UPDATE members SET number = ? WHERE id = ?').run(number, id);
    }
  }
  /** Changes a name and keeps the one before. */
  function changeName(memberId, name) {
    const { name: before } = store.member(memberId);
    if (before === name) return;
    sql('UPDATE members SET name = ? WHERE id = ?').run(name, memberId);
    sql('INSERT INTO names VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET until = excluded.until').run(memberId, before, now());
    sql('DELETE FROM names WHERE member_id = ? AND name = ?').run(memberId, name);
    sql('DELETE FROM names WHERE member_id = ? AND name NOT IN (SELECT name FROM names WHERE member_id = ? ORDER BY until DESC, name LIMIT ?)').run(memberId, memberId, MAX_NAMES);
  }
  const addBlob = ({ hash, size, kind, mime, width, height }) =>
    sql('INSERT INTO blobs VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING').run(hash, size, kind, mime, width, height, now());

  /** Puts a message together as members get it: with its files and what it replies to. */
  function complete({ reply, edited, ...message }) {
    if (edited !== null) message.edited = edited;
    const files = sql(`SELECT hash AS id, name, kind, mime, size, width, height FROM attachments JOIN blobs USING (hash) WHERE message_id = ? ORDER BY position`).all(message.id);
    if (files.length) message.files = files;
    if (reply !== null) {
      const quoted = sql(`${MESSAGE} WHERE id = ?`).get(reply);
      message.reply = { id: reply };
      if (quoted) {
        Object.assign(message.reply, { from: quoted.from, text: shorten(quoted.text, 160) });
        const file = sql('SELECT kind, name FROM attachments JOIN blobs USING (hash) WHERE message_id = ? ORDER BY position LIMIT 1').get(reply);
        if (file) message.reply.file = file;
      }
    }
    return message;
  }

  /** Those of the authors who have left, for names beside old messages. */
  function formerOf(messages) {
    const people = messages.flatMap((message) => (message.reply?.from ? [message.from, message.reply.from] : [message.from]));
    return [...new Set(people)].map(store.member).filter((member) => member.leftAt !== null).map(({ id, name, username, number }) => ({ id, name, username, number }));
  }

  // ---- Who can see what ----
  // Asked for every message and every member, so it's kept until something changes: everything that changes a role, a
  // channel, or what someone is on this server has to go through arrange() or restructure().
  let plan = null; // { channels, categories, everywhere }, the first two in their order
  const access = new Map(); // member -> the channels they can see -> what they can do there, see accessTo()
  function forgetAccess() {
    plan = null;
    access.clear();
  }
  const pack = (rules) => JSON.stringify(rules);
  const unpack = ({ rules, ...rest }) => ({ ...rest, rules: readRules(JSON.parse(rules)) });
  const arrangement = () => (plan ??= {
    channels: sql(`SELECT channels.id, channels.name, kind, topic, category, channels.rules FROM channels LEFT JOIN categories ON categories.id = category
      ORDER BY categories.position IS NOT NULL, categories.position, category, channels.position, channels.id`).all().map(unpack),
    categories: sql('SELECT id, name, rules FROM categories ORDER BY position, id').all().map(unpack),
    everywhere: readRules({ everyone: JSON.parse(store.getMeta('everyone') ?? 'null') ?? forEveryone(USUAL), roles: sql('SELECT id AS role, can FROM roles').all().map(({ role, can }) => ({ role, yes: JSON.parse(can), no: [] })) }),
  });
  /**
   * Does work that may change who can see what. What was written in a channel before someone could see it doesn't count as
   * unread for them. `who`: the only members for whom it can make a difference.
   */
  function arranged(work, who = store.members().map(({ id }) => id)) {
    const before = who.map((id) => [id, new Set(store.access(id).keys())]);
    const result = work();
    forgetAccess();
    for (const [id, seen] of before) for (const channel of store.access(id).keys()) if (!seen.has(channel)) {
      sql(`INSERT INTO reads SELECT ?, channel_id, max(id) FROM messages WHERE channel_id = ? GROUP BY channel_id
        ON CONFLICT DO UPDATE SET message_id = max(message_id, excluded.message_id)`).run(id, channel);
    }
    return result;
  }
  /**
   * Like together(). Also when the work fails, nothing is kept from it. Whoever can't invite people any more loses their
   * open links with that, so that nobody keeps one to come back with.
   */
  const restructure = (work) => {
    const inviters = () => sql("SELECT DISTINCT created_by AS id FROM invites WHERE role = 'member' AND created_by IS NOT NULL").all().map(({ id }) => id).filter((id) => store.powers(id).includes('invite'));
    try {
      return together(() => {
        const before = inviters();
        const result = work();
        const after = inviters();
        for (const id of before) if (!after.includes(id)) endLinks(id);
        return result;
      });
    } finally { forgetAccess(); }
  };
  const endLinks = (memberId) => sql("DELETE FROM invites WHERE role = 'member' AND created_by = ?").run(memberId);
  const arrange = (work, who) => restructure(() => arranged(work, who));
  /** Gives the channels new places in the order they have now. Without that, a new place could be taken already. */
  const number = () => store.channels().forEach(({ id }, position) => sql('UPDATE channels SET position = ? WHERE id = ?').run(position + 1, id));
  const lastPlace = (table) => sql(`SELECT coalesce(max(position), 0) + 1 AS next FROM ${table}`).get().next;
  const role = (id) => sql('SELECT id FROM roles WHERE id = ?').get(id)?.id ?? refuse('role-unknown');
  const category = (id) => (id === null ? null : sql('SELECT id FROM categories WHERE id = ?').get(id)?.id ?? refuse('category-unknown'));
  const addCategory = (name, rules = NOTHING) => Number(sql('INSERT INTO categories (name, position, rules) VALUES (?, ?, ?)').run(name, lastPlace('categories'), pack(rules)).lastInsertRowid);
  const addChannel = (name, topic, kind = 'text', into = null, rules = NOTHING) => Number(sql('INSERT INTO channels (name, name_key, kind, topic, created_at, category, position, rules) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(name, nameKey(name), kind, topic, now(), category(into), lastPlace('channels'), pack(rules)).lastInsertRowid);
  /** The first channels, all at once or not at all. */
  const furnish = () => arrange(() => {
    if (bare) addChannel('general', '');
    else for (const [group, name, kind] of STARTER) addChannel(name, '', kind, addCategory(group));
  });
  const isSame = (list, known) => list.length === known.length && new Set(list).size === list.length && known.every(({ id }) => list.includes(id));

  const isFull = () => sql('SELECT count(*) AS count FROM members WHERE left_at IS NULL').get().count >= maxMembers;
  /** Makes someone a member, or brings them back. */
  function enrol({ account, device, name, username, fit, invite, by }) {
    if (isFull()) refuse('server-full');
    const known = store.memberByAccount(account);
    let id = known?.id;
    if (known) {
      changeName(id, name);
      sql("UPDATE members SET role = 'member', joined_at = ?, left_at = NULL, removed = NULL WHERE id = ?").run(now(), id);
    } else {
      id = Number(sql('INSERT INTO members (account, name, joined_at) VALUES (?, ?, ?)').run(account, name, now()).lastInsertRowid);
      giveNumbers();
    }
    sql('UPDATE members SET invite = ?, invited_by = ? WHERE id = ?').run(invite, by, id);
    if (username && !known?.username) takeUsername(id, username, { fit });
    sql('INSERT INTO devices (member_id, device, added_at) VALUES (?, ?, ?)').run(id, device, now());
    // What was written before someone joined doesn't count as unread for them.
    sql('INSERT INTO reads SELECT ?, channel_id, max(id) FROM messages GROUP BY channel_id').run(id);
    sql('DELETE FROM waiting WHERE account = ?').run(account);
    forgetAccess();
    return id;
  }
  /** Someone wants to join, but everyone new needs a yes. */
  function wait({ account, device, name, username, invite, by }) {
    sql('DELETE FROM waiting WHERE declined_at < ?').run(now() - KEEP_DECLINED);
    if (sql('SELECT count(*) AS count FROM waiting WHERE declined_at IS NULL').get().count >= LIMITS.waiting) refuse('waiting-limit');
    sql(`INSERT INTO waiting (account, device, name, username, invite, invited_by, asked_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET
      device = excluded.device, name = excluded.name, username = excluded.username, invite = excluded.invite, invited_by = excluded.invited_by, asked_at = excluded.asked_at, declined_at = NULL`)
      .run(account, device, name, username, invite, by, now());
  }
  const openRequest = (id) => sql(`${WAITING} WHERE id = ? AND declined_at IS NULL`).get(id) ?? refuse('waiting-unknown');

  const store = {
    /** A copy of everything in one file, for a backup. */
    copyTo(target) { copyDatabase(db, target); },
    close() { db.close(); },
    getMeta(key) { return sql('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null; },
    setMeta(key, value) { sql('INSERT INTO meta VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value').run(key, value); },
    /** Whether it's a server only for calls, see ONLY_CALLS in protocol.mjs. Then there are no channels. */
    get onlyCalls() { return store.getMeta('only') === ONLY_CALLS; },
    /**
     * Makes it one, or an ordinary one again. Everything that belongs to channels goes, and so do pictures, roles, and invite links,
     * because they say what the server was before. Only for a server where nobody else is.
     */
    setOnlyCalls(on) {
      restructure(() => {
        for (const table of ['channels', 'categories', 'roles']) sql(`DELETE FROM ${table}`).run();
        sql("DELETE FROM meta WHERE key IN ('everyone', 'everyone-powers', 'picture', 'calls')").run();
        sql("DELETE FROM invites WHERE role = 'member'").run();
        sql("UPDATE members SET silenced = 0, bio = '', color = NULL, design = NULL, avatar = NULL, banner = NULL").run();
        store.setMeta('only', on ? ONLY_CALLS : '');
        forgetAccess();
      });
      if (!on) furnish();
    },

    // ---- Members and devices ----
    hasOwner() { return Boolean(sql("SELECT 1 FROM members WHERE role = 'owner' AND left_at IS NULL").get()); },
    members() { return sql(`${MEMBER} WHERE left_at IS NULL ORDER BY id`).all().map(readMember); },
    member(id) { return readMember(sql(`${MEMBER} WHERE id = ?`).get(id)); },
    memberByAccount(account) { return readMember(sql(`${MEMBER} WHERE account = ?`).get(account)); },
    deviceState(memberId, device) {
      const row = sql('SELECT revoked_at AS revoked FROM devices WHERE member_id = ? AND device = ?').get(memberId, device);
      return !row ? 'unknown' : row.revoked === null ? 'approved' : 'revoked';
    },

    /**
     * Uses an invite: adds the person (or brings them back), or makes a member the owner with an owner link.
     * `username` is null for apps before 0.3.0, and `fit` is there since 0.14.0. Whoever comes back has their old one.
     * With `approval`, someone new has to wait for a yes, see admit(). Then the result is null. `canWait`: their app understands that.
     */
    join({ account, device, name, username = null, fit = false, code, approval = false, canWait = true }) {
      return restructure(() => {
        const invite = sql('SELECT * FROM invites WHERE code_hash = ?').get(hashCode(code));
        const known = store.memberByAccount(account);
        const active = Boolean(known) && known.leftAt === null;
        // Only the host's own link can bring back someone who is banned.
        if (known?.removed === 'banned' && invite?.role !== 'owner') refuse('banned');
        const problem = !invite ? 'invite-unknown' : invite.expires_at !== null && invite.expires_at <= now() ? 'invite-expired'
          : invite.max_uses !== null && invite.uses >= invite.max_uses ? 'invite-used' : null;
        // Members need no invite. Only a working owner link changes something for them.
        if (active && (problem || invite.role !== 'owner')) return known.id;
        // Whoever waits already goes on waiting, also when the link has stopped working. Without `approval`, a working one lets them in.
        const waits = !active && invite?.role !== 'owner' && (approval || problem) && store.request(account)?.declined === null;
        if (waits) return null;
        if (problem) refuse(problem);
        let id = known?.id;
        if (!active) {
          if (!name) refuse('name-not-allowed');
          const person = { account, device, name, username, fit, invite: invite.id, by: invite.created_by };
          if (approval && invite.role !== 'owner') {
            if (!canWait) refuse('app-too-old');
            wait(person);
            id = null;
          } else id = enrol(person);
        }
        if (invite.role === 'owner') arranged(() => {
          sql("UPDATE members SET role = 'admin' WHERE role = 'owner'").run();
          sql("UPDATE members SET role = 'owner' WHERE id = ?").run(id);
        });
        sql('UPDATE invites SET uses = uses + 1 WHERE id = ?').run(invite.id);
        return id;
      });
    },

    // ---- People who wait to be let in ----
    /** What someone who isn't a member has asked for, or null. `declined` is null until there is an answer. */
    request(account) { return sql(`${WAITING} WHERE account = ?`).get(account) ?? null; },
    /** Who waits, the first one first. `by` made their link, and `number` is there when they've been here before. */
    waiting() {
      return sql(`${WAITING} WHERE declined_at IS NULL ORDER BY id`).all().map(({ id, account, name, username, by, at }) => ({ id, name, username, by, at, number: store.memberByAccount(account)?.number ?? null }));
    },
    /** Lets someone in and returns their number as a member. */
    admit(id) {
      const { account, device, name, username, invite, by } = openRequest(id);
      return restructure(() => enrol({ account, device, name, username, fit: true, invite, by }));
    },
    /** With `ban`, they can't ask again. For that, they become someone who has left. */
    decline(id, { ban = false } = {}) {
      const { account, name, invite, by, at } = openRequest(id);
      together(() => {
        if (!ban) return sql('UPDATE waiting SET declined_at = ? WHERE id = ?').run(now(), id);
        sql('INSERT INTO members (account, name, joined_at, left_at, invite, invited_by) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING').run(account, name, at, now(), invite, by);
        giveNumbers();
        store.banLeft(store.memberByAccount(account).id);
        sql('DELETE FROM waiting WHERE id = ?').run(id);
      });
    },
    /** They don't want to join any more. Returns whether they were waiting. */
    withdraw(account) { return sql('DELETE FROM waiting WHERE account = ? RETURNING declined_at AS declined').get(account)?.declined === null; },

    /** An invite that works, for someone who doesn't join with it now. The owner link isn't meant for that. */
    workingInvite(code) {
      const invite = sql("SELECT * FROM invites WHERE code_hash = ? AND role = 'member'").get(hashCode(code)) ?? refuse('invite-unknown');
      if (invite.expires_at !== null && invite.expires_at <= now()) refuse('invite-expired');
      if (invite.max_uses !== null && invite.uses >= invite.max_uses) refuse('invite-used');
      return invite;
    },
    /** Uses an invite for a mailbox only: nobody joins. */
    useInvite(code) { sql('UPDATE invites SET uses = uses + 1 WHERE id = ?').run(store.workingInvite(code).id); },

    rename(memberId, name) { together(() => changeName(memberId, name)); },
    /**
     * What helps admins to recognise someone: earlier names and usernames, who invited them, and who else came with the same link.
     * `invited` is null when that isn't known, and its `by` is null for the host's own link.
     */
    past(memberId) {
      const { invite, invited_by: by, removed } = sql('SELECT invite, invited_by, removed FROM members WHERE id = ?').get(memberId);
      const names = sql('SELECT name, until FROM names WHERE member_id = ? ORDER BY until DESC, name').all(memberId);
      const usernames = sql('SELECT username, until FROM usernames WHERE member_id = ? ORDER BY until DESC, key').all(memberId);
      const others = invite === null ? [] : sql(`SELECT id, name, username, number, removed IS 'banned' AS banned FROM members WHERE invite = ? AND id <> ? ORDER BY banned DESC, id DESC LIMIT ${MAX_NAMES}`).all(invite, memberId);
      const { id, name, username, number } = (by !== null && store.member(by)) || {};
      return { names, usernames, banned: removed === 'banned', invited: invite === null ? null : { by: id ? { id, name, username, number } : null, others: others.map((other) => ({ ...other, banned: other.banned === 1 })) } };
    },
    /** Returns the one they have from now on. */
    chooseUsername: (memberId, username, options) => together(() => takeUsername(memberId, username, options)),

    /** Changes what is given: bio, color, design, avatar and banner. The two pictures come as inspected files. */
    changeProfile(memberId, change) {
      together(() => {
        for (const field of PROFILE) {
          if (change[field] === undefined) continue;
          const picture = field === 'avatar' || field === 'banner';
          if (picture && change[field]) addBlob(change[field]);
          sql(`UPDATE members SET ${field} = ? WHERE id = ?`).run(picture ? change[field]?.hash ?? null : change[field], memberId);
        }
      });
    },
    /** Whether someone is muted for everyone in voice channels. */
    silence(memberId, on) { sql('UPDATE members SET silenced = ? WHERE id = ?').run(on ? 1 : 0, memberId); },
    setRole(memberId, role) { arrange(() => sql('UPDATE members SET role = ? WHERE id = ?').run(role, memberId), [memberId]); },

    /** Leaving keeps the person's messages, under the names they had, but not their roles. `how` is null, 'kicked' or 'banned'. */
    leave(memberId, how = null) {
      if (store.member(memberId).role === 'owner') refuse('owner-stays');
      restructure(() => {
        sql(`UPDATE members SET left_at = ?, removed = ?, role = 'member',
          bio = '', color = NULL, design = NULL, avatar = NULL, banner = NULL WHERE id = ?`).run(now(), how, memberId);
        sql('DELETE FROM devices WHERE member_id = ?').run(memberId);
        sql('DELETE FROM reads WHERE member_id = ?').run(memberId);
        sql('DELETE FROM member_roles WHERE member_id = ?').run(memberId);
      });
    },

    /** Someone who isn't here any more, so that they can't come back either. */
    /** Not a transaction of its own, because decline() needs it inside of one. */
    banLeft(memberId) {
      endLinks(memberId); // before 0.23.0, they stayed open
      sql("UPDATE members SET removed = 'banned' WHERE id = ? AND left_at IS NOT NULL").run(memberId);
    },

    banned() { return sql(`SELECT id, name, username, number, left_at AS at FROM members WHERE removed = 'banned' ORDER BY left_at DESC`).all(); },
    unban(memberId) { sql("UPDATE members SET removed = NULL WHERE id = ? AND removed = 'banned'").run(memberId); },

    // ---- Roles ----
    /** The first one counts most. */
    roles() { return sql('SELECT id, name, color, apart, manages, powers FROM roles ORDER BY position, id').all().map((one) => ({ ...one, apart: one.apart === 1, manages: one.manages === 1, powers: JSON.parse(one.powers) })); },
    /** `can`: what it allows in all channels. `powers`: what its people can do with others. */
    createRole({ name, color, apart, manages = false, can = [], powers = [] }) {
      if (store.roles().length >= LIMITS.roles) refuse('role-limit');
      if (sql('SELECT 1 FROM roles WHERE name_key = ?').get(nameKey(name))) refuse('role-name-taken');
      return arrange(() => Number(sql('INSERT INTO roles (name, name_key, color, apart, manages, can, powers, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(name, nameKey(name), color, apart ? 1 : 0, manages ? 1 : 0, JSON.stringify(can), JSON.stringify(powers), lastPlace('roles')).lastInsertRowid), []);
    },
    /** Without `can`, that stays: an app from before 0.22.0 doesn't know it. */
    changeRole(id, { name, color, apart, manages = false, can, powers }) {
      role(id);
      if ((sql('SELECT id FROM roles WHERE name_key = ?').get(nameKey(name))?.id ?? id) !== id) refuse('role-name-taken');
      arrange(() => sql('UPDATE roles SET name = ?, name_key = ?, color = ?, apart = ?, manages = ?, can = coalesce(?, can), powers = coalesce(?, powers) WHERE id = ?')
        .run(name, nameKey(name), color, apart ? 1 : 0, manages ? 1 : 0, can ? JSON.stringify(can) : null, powers ? JSON.stringify(powers) : null, id));
    },
    /** What only this role opened is closed then. What it forbade its people counts for them again as for everyone. */
    deleteRole(id) {
      role(id);
      arrange(() => {
        for (const table of ['channels', 'categories']) for (const place of store[table]()) {
          if (place.rules.roles.some((one) => one.role === id)) sql(`UPDATE ${table} SET rules = ? WHERE id = ?`).run(pack(withoutRole(place.rules, id)), place.id);
        }
        sql('DELETE FROM roles WHERE id = ?').run(id);
      });
    },
    /** What everyone can do on the whole server: a list of permissions. */
    changeEveryone(can, powers = store.openPowers()) {
      arrange(() => {
        store.setMeta('everyone', JSON.stringify(forEveryone(can)));
        store.setMeta('everyone-powers', JSON.stringify(powers));
      });
    },
    /** `list` holds the IDs of all roles, the first one first. */
    orderRoles(list) {
      if (!isSame(list, store.roles())) refuse('order-outdated');
      together(() => list.forEach((id, position) => sql('UPDATE roles SET position = ? WHERE id = ?').run(position + 1, id)));
    },
    /** Gives someone a role, or takes it away. */
    giveRole(memberId, id, on) {
      role(id);
      arrange(() => (on ? sql('INSERT INTO member_roles VALUES (?, ?) ON CONFLICT DO NOTHING') : sql('DELETE FROM member_roles WHERE member_id = ? AND role_id = ?')).run(memberId, id), [memberId]);
    },

    // ---- Who can see what ----
    /** Whether someone can change all channels and what people can do there: the owner, admins, and whoever has a role for it. */
    manages(memberId) {
      const member = store.member(memberId);
      return member?.leftAt === null && (member.role !== 'member' || store.roles().some(({ id, manages }) => manages && member.roles.includes(id)));
    },
    /** The powers that everyone has. */
    openPowers() { return JSON.parse(store.getMeta('everyone-powers') ?? '[]'); },
    /** What someone can do with other people here: a list of powers, see access.mjs. */
    powers(memberId) {
      const member = store.member(memberId);
      if (member?.leftAt !== null) return [];
      if (member.role !== 'member') return [...POWERS];
      const own = store.roles().filter(({ id }) => member.roles.includes(id)).flatMap(({ powers }) => powers);
      return POWERS.filter((what) => own.includes(what) || store.openPowers().includes(what));
    },
    /** Whether someone is safe from those who can remove people because of a role. */
    isProtected(memberId) {
      const member = store.member(memberId);
      return member.role !== 'member' || helpsRun(store.roles().filter(({ id }) => member.roles.includes(id)));
    },
    /** The channels someone can see, each with what they can do there: a Map. It's empty for someone who has left. */
    access(memberId) {
      let found = access.get(memberId);
      if (!found) {
        const member = store.member(memberId);
        const categories = new Map(store.categories().map((one) => [one.id, one]));
        const manages = store.manages(memberId);
        found = new Map();
        for (const channel of member?.leftAt === null ? store.channels() : []) {
          const can = accessTo(levelsOf(channel, categories.get(channel.category), store.everywhere()), { manages, roles: member.roles });
          if (can.see) found.set(channel.id, can);
        }
        access.set(memberId, found);
      }
      return found;
    },
    /** Whether someone can see a place where this file is: a channel, or a profile or the server's picture, which are for everyone. */
    canLoad(memberId, hash) {
      if (store.picture() === hash || sql('SELECT 1 FROM members WHERE avatar = ? UNION ALL SELECT 1 FROM members WHERE banner = ? LIMIT 1').get(hash, hash)) return true;
      const seen = store.access(memberId);
      for (const { channel } of sql('SELECT DISTINCT channel_id AS channel FROM attachments JOIN messages ON id = message_id WHERE hash = ?').iterate(hash)) if (seen.has(channel)) return true;
      return false;
    },

    // ---- Files ----
    blob(hash) { return sql('SELECT hash, size, kind, mime FROM blobs WHERE hash = ?').get(hash) ?? null; },
    /** How many bytes all files need, and how many belong to one person's messages. */
    storage() { return sql('SELECT coalesce(sum(size), 0) AS size FROM blobs').get().size; },
    storageOf(memberId) { return sql('SELECT coalesce(sum(size), 0) AS size FROM messages JOIN attachments ON message_id = id JOIN blobs USING (hash) WHERE member_id = ?').get(memberId).size; },
    /** The server's own picture, or null. An older server may have deleted the file meanwhile. */
    picture() { return sql("SELECT hash FROM blobs JOIN meta ON value = hash WHERE key = 'picture'").get()?.hash ?? null; },
    /** `file` is an inspected file, or null for none. */
    changePicture(file) {
      together(() => {
        if (file) addBlob(file);
        sql("DELETE FROM meta WHERE key = 'picture'").run();
        if (file) store.setMeta('picture', file.hash);
      });
    },
    /** Forgets files that nothing uses any more, and returns them, so they can be deleted. */
    dropUnused() {
      return sql(`DELETE FROM blobs WHERE NOT EXISTS (SELECT 1 FROM attachments WHERE attachments.hash = blobs.hash)
        AND NOT EXISTS (SELECT 1 FROM members WHERE avatar = blobs.hash) AND NOT EXISTS (SELECT 1 FROM members WHERE banner = blobs.hash)
        AND NOT EXISTS (SELECT 1 FROM meta WHERE key = 'picture' AND value = blobs.hash) RETURNING hash`).all().map(({ hash }) => hash);
    },

    // ---- Channels ----
    /** All of them, in their order: first those without a category. `rules` say who can do what there, see access.mjs. */
    channels() { return arrangement().channels; },
    categories() { return arrangement().categories; },
    /** The rules for the whole server, the last level of all. */
    everywhere() { return arrangement().everywhere; },
    channel(id) { return arrangement().channels.find((one) => one.id === id) ?? refuse('channel-unknown'); },
    /** `rules` have to be tidy and for roles that exist, see readRules(). */
    createChannel(name, topic, { kind = 'text', category: into = null, rules = NOTHING } = {}) {
      if (store.channels().length >= LIMITS.channels) refuse('channel-limit');
      if (sql('SELECT 1 FROM channels WHERE name_key = ?').get(nameKey(name))) refuse('channel-name-taken');
      return arrange(() => addChannel(name, topic, kind, into, rules));
    },
    /** Only what is given changes. In another category, it becomes the last one. */
    changeChannel(id, { name, topic, category: into, rules }) {
      const before = store.channel(id);
      const holder = sql('SELECT id FROM channels WHERE name_key = ?').get(nameKey(name));
      if (holder && holder.id !== id) refuse('channel-name-taken');
      arrange(() => {
        sql('UPDATE channels SET name = ?, name_key = ?, topic = ? WHERE id = ?').run(name, nameKey(name), topic, id);
        if (into !== undefined && into !== before.category) sql('UPDATE channels SET category = ?, position = ? WHERE id = ?').run(category(into), lastPlace('channels'), id);
        if (rules !== undefined) sql('UPDATE channels SET rules = ? WHERE id = ?').run(pack(rules), id);
      });
    },
    deleteChannel(id) {
      store.channel(id);
      if (store.channels().length <= 1) refuse('channel-last');
      arrange(() => sql('DELETE FROM channels WHERE id = ?').run(id));
    },
    createCategory({ name, rules = NOTHING }) {
      if (store.categories().length >= LIMITS.categories) refuse('category-limit');
      return arrange(() => addCategory(name, rules));
    },
    /** Without `rules`, only the name changes. */
    changeCategory(id, { name, rules }) {
      category(id);
      arrange(() => sql('UPDATE categories SET name = ?, rules = coalesce(?, rules) WHERE id = ?').run(name, rules ? pack(rules) : null, id));
    },
    /** Its channels stay, and so does who can do what there, see mergeRules(). */
    deleteCategory(id) {
      category(id);
      const { rules } = store.categories().find((one) => one.id === id);
      arrange(() => {
        number();
        for (const channel of store.channels()) if (channel.category === id) sql('UPDATE channels SET rules = ? WHERE id = ?').run(pack(mergeRules(channel.rules, rules)), channel.id);
        sql('UPDATE channels SET category = NULL WHERE category = ?').run(id);
        sql('DELETE FROM categories WHERE id = ?').run(id);
      });
    },
    /** The whole order at once: [{ category, channels }] with IDs. The first group has no category (null). Nothing may be missing. */
    orderChannels(groups) {
      const [first, ...rest] = groups;
      if (first?.category !== null || !isSame(rest.map((group) => group.category), store.categories()) || !isSame(groups.flatMap(({ channels }) => channels), store.channels())) refuse('order-outdated');
      arrange(() => {
        rest.forEach((group, position) => sql('UPDATE categories SET position = ? WHERE id = ?').run(position + 1, group.category));
        let position = 0;
        for (const group of groups) for (const id of group.channels) sql('UPDATE channels SET category = ?, position = ? WHERE id = ?').run(group.category, ++position, id);
      });
    },

    // ---- Messages ----
    /** The message someone has already sent with this nonce, or null. */
    messageByNonce(memberId, nonce) {
      const message = sql(`${MESSAGE} WHERE member_id = ? AND nonce = ?`).get(memberId, nonce);
      return message ? complete(message) : null;
    },
    /** Where a message is, who wrote it, and how many files it has, or null. */
    messagePlace(id) { return sql('SELECT channel_id AS channel, member_id AS "from", (SELECT count(*) FROM attachments WHERE message_id = id) AS files FROM messages WHERE id = ?').get(id) ?? null; },
    /** Returns { message, added }. The same nonce again returns the message that is already there. */
    addMessage(memberId, channelId, nonce, text, { files = [], reply = null } = {}) {
      const earlier = store.messageByNonce(memberId, nonce);
      if (earlier) return { message: earlier, added: false };
      store.channel(channelId);
      const id = together(() => {
        const { lastInsertRowid } = sql('INSERT INTO messages (channel_id, member_id, nonce, text, sent_at, reply_to) VALUES (?, ?, ?, ?, ?, ?)').run(channelId, memberId, nonce, text, now(), reply);
        files.forEach((file, position) => {
          addBlob(file);
          sql('INSERT INTO attachments VALUES (?, ?, ?, ?)').run(lastInsertRowid, position, file.hash, file.name);
        });
        return Number(lastInsertRowid);
      });
      store.markRead(memberId, channelId, id);
      return { message: complete(sql(`${MESSAGE} WHERE id = ?`).get(id)), added: true };
    },
    deleteMessage(id) { sql('DELETE FROM messages WHERE id = ?').run(id); },
    /** Returns the message with its new text. The old one isn't kept. */
    editMessage(id, text) {
      if (sql('SELECT text FROM messages WHERE id = ?').get(id).text !== text) sql('UPDATE messages SET text = ?, edited_at = ? WHERE id = ?').run(text, now(), id);
      return complete(sql(`${MESSAGE} WHERE id = ?`).get(id));
    },
    /** Deletes everything someone wrote. Returns the channels where something is gone. */
    /** `only`: the channels where that may happen, or null for all of them. Gives those where something was deleted. */
    deleteMessagesOf(memberId, only = null) {
      return together(() => {
        const channels = sql('SELECT DISTINCT channel_id AS id FROM messages WHERE member_id = ?').all(memberId).map(({ id }) => id).filter((id) => !only || only.includes(id));
        for (const id of channels) sql('DELETE FROM messages WHERE member_id = ? AND channel_id = ?').run(memberId, id);
        return channels;
      });
    },
    /** A page of messages, oldest first, with the names of authors who have left. */
    history(channelId, before, limit) {
      store.channel(channelId);
      const messages = sql(`${MESSAGE} WHERE channel_id = ? AND id < ? ORDER BY id DESC LIMIT ?`).all(channelId, before ?? Number.MAX_SAFE_INTEGER, limit + 1);
      const more = messages.length > limit;
      if (more) messages.pop();
      const full = messages.reverse().map(complete);
      return { messages: full, more, former: formerOf(full) };
    },
    /**
     * A page from further back: around one message, or after one. `more` says that there are earlier ones, and `later` that
     * there are newer ones.
     */
    pageFrom(channelId, { around = null, after = null }, limit) {
      store.channel(channelId);
      const from = around ?? after;
      const earlier = around === null ? [] : sql(`${MESSAGE} WHERE channel_id = ? AND id <= ? ORDER BY id DESC LIMIT ?`).all(channelId, from, Math.ceil(limit / 2)).reverse();
      const newer = sql(`${MESSAGE} WHERE channel_id = ? AND id > ? ORDER BY id LIMIT ?`).all(channelId, from, limit - earlier.length + 1);
      const later = newer.length > limit - earlier.length;
      if (later) newer.pop();
      const full = [...earlier, ...newer].map(complete);
      const more = Boolean(sql('SELECT 1 FROM messages WHERE channel_id = ? AND id < ? LIMIT 1').get(channelId, full[0]?.id ?? from + 1));
      return { messages: full, more, later, former: formerOf(full) };
    },
    /**
     * Goes back through the messages, in one channel or in all of them, and gives those whose text or files `fits`: the
     * newest first, each with its `channel`. `next` is where to go on, or null when that was all. A search can end
     * before it has found `limit`, so that the server doesn't stand still. With `only`, just the channels in it count.
     */
    search(fits, { channel = null, before = null, limit, only = null }) {
      if (channel !== null) store.channel(channel);
      const began = performance.now();
      const start = before ?? Number.MAX_SAFE_INTEGER;
      const WORDS = 'SELECT id, channel_id AS channel, text, (SELECT group_concat(name, char(10)) FROM attachments WHERE message_id = messages.id) AS names FROM messages';
      const rows = channel === null ? sql(`${WORDS} WHERE id < ? ORDER BY id DESC`).iterate(start) : sql(`${WORDS} WHERE channel_id = ? AND id < ? ORDER BY id DESC`).iterate(channel, start);
      const found = [];
      let seen = 0;
      let next = null;
      for (const { id, channel: place, text, names } of rows) {
        if ((!only || only.has(place)) && fits(names ? `${text}\n${names}` : text)) found.push({ id, place });
        if (found.length < limit && ++seen < SEARCH_ROWS && (seen % 200 || performance.now() - began < SEARCH_MS)) continue;
        next = id;
        break;
      }
      const messages = found.map(({ id, place }) => ({ ...complete(sql(`${MESSAGE} WHERE id = ?`).get(id)), channel: place }));
      return { messages, next, former: formerOf(messages) };
    },
    /** Moves the "read up to here" mark forward, never back. Returns where it is now. */
    markRead(memberId, channelId, messageId) {
      const last = sql('SELECT max(id) AS id FROM messages WHERE channel_id = ?').get(channelId).id ?? 0;
      return sql(`INSERT INTO reads VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET message_id = max(message_id, excluded.message_id)
        RETURNING message_id AS id`).get(memberId, channelId, Math.min(messageId, last)).id;
    },
    /** How much someone hasn't read in a channel, and where they stopped. */
    unreadIn(memberId, channelId) {
      const read = sql('SELECT message_id AS id FROM reads WHERE member_id = ? AND channel_id = ?').get(memberId, channelId)?.id ?? 0;
      const { count } = sql(`SELECT count(*) AS count FROM (SELECT 1 FROM messages WHERE channel_id = ? AND id > ? AND member_id <> ? LIMIT ${MAX_UNREAD})`).get(channelId, read, memberId);
      return { read, unread: count };
    },

    // ---- Invites ----
    /** `limited`: for someone who may only do that because of a role. */
    createInvite({ memberId = null, role = 'member', uses = null, lifetimeMs = null, limited = false }) {
      if (role === 'owner') sql("DELETE FROM invites WHERE role = 'owner'").run(); // only the newest owner link works
      sql('DELETE FROM invites WHERE expires_at <= ? OR uses >= max_uses').run(now());
      const { count, own } = sql('SELECT count(*) AS count, count(*) FILTER (WHERE created_by = ?) AS own FROM invites').get(memberId);
      if (limited && own >= LIMITS.invitesEach) refuse('invites-yours');
      if (limited && count >= LIMITS.invites - LIMITS.invitesKept) refuse('invites-full');
      if (role !== 'owner' && count >= LIMITS.invites) refuse('invite-limit');
      const code = randomBytes(16).toString('base64url');
      const expires = lifetimeMs === null ? null : now() + lifetimeMs;
      const { lastInsertRowid } = sql('INSERT INTO invites (code_hash, role, created_by, created_at, expires_at, max_uses) VALUES (?, ?, ?, ?, ?, ?)')
        .run(hashCode(code), role, memberId, now(), expires, uses);
      return { id: Number(lastInsertRowid), code, expires, max: uses };
    },
    /** `by`: only the links of this member. */
    invites(by = null) {
      const open = sql(`SELECT id, created_by AS "by", created_at AS created, expires_at AS expires, max_uses AS max, uses FROM invites
        WHERE role = 'member' AND (expires_at IS NULL OR expires_at > ?) AND (max_uses IS NULL OR uses < max_uses) ORDER BY id DESC`).all(now());
      return by === null ? open : open.filter((invite) => invite.by === by);
    },
    revokeInvite(id, by = null) { sql("DELETE FROM invites WHERE id = ? AND role = 'member' AND created_by IS coalesce(?, created_by)").run(id, by); },
    /** Ends the link that someone came with last. */
    revokeInviteOf(memberId) { sql("DELETE FROM invites WHERE role = 'member' AND id = (SELECT invite FROM members WHERE id = ?)").run(memberId); },
  };

  giveNumbers(); // to those who came before 0.13.0
  if (!store.channels().length && !store.onlyCalls) furnish();
  return store;
}
