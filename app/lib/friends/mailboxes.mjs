import { randomBytes } from 'node:crypto';
import { connectWebSocket } from '../../../node/websocket.mjs';
import { fromBase64Url } from '../../../shared/crypto.mjs';
import { isOutside, parseInviteLink } from '../../../shared/link.mjs';
import { MAILBOX_LIMITS, accessId, packLeft } from '../../../shared/mailbox.mjs';
import { PRIVATE_LIMITS, isUid, readMailbox } from '../../../shared/private.mjs';
import { RefusedError } from '../../../shared/protocol.mjs';
import { SessionError } from '../../../shared/session.mjs';
import { dial as dialServer } from '../dial.mjs';
import { createLasting } from '../lasting.mjs';
import { freshAddresses } from '../servers.mjs';
import { createBrake, createHearing } from './chat.mjs';
import { isGateKey, mailboxAccess, newGateKey } from './keys.mjs';
import { fileParts, fitsMailbox, packLetter, partCount, unpackLetter } from './letters.mjs';
import { startRatchet } from './ratchet.mjs';
import { ChatStoreError } from './store.mjs';
import { socksConnect } from './tor.mjs';
import { WireError } from './wire.mjs';

/** Something about your mailbox that you can do something about. The message is shown as it is. */
export class MailboxError extends Error {
  constructor(message, code = 'mailbox') { super(message); this.code = code; }
}

const { piece: PIECE } = PRIVATE_LIMITS;
const DAY = 24 * 60 * 60 * 1000;
const AT_ONCE = 8; // pieces and letters on their way at the same time. Through Tor, one after the other would take long
const MOST_IN_LETTER = 100; // of each kind
const MOST_UNSAID = 1000; // replies to one friend that wait until you write or appear
const MOST_HEARD = 400; // messages that count in one letter
const LETTER_TEXT = 60 * 1024; // bytes of messages that go into one letter
const GONE = ['mailbox-unknown', 'mailbox-off', 'deleted']; // whatever was in there isn't any more
const pick = (list, index) => list[Math.min(index, list.length - 1)];
const about = (ms) => ms * (0.8 + Math.random() * 0.4);
const encode = (bytes) => Buffer.from(bytes).toString('base64url');
const isItem = (value) => fromBase64Url(value, 16) !== null;

/**
 * Messages for friends who are offline, see "The mailbox" in SECURITY.md. This is only a second way: whatever a friend's
 * device hasn't confirmed is still sent directly at the next connection, and what comes twice counts once.
 *
 * There are three parts: what two connected devices tell each other for it, leaving things in friends' mailboxes, and
 * emptying your own one. `data()` is `account.private`; it keeps your mailbox as `mailbox`: { server, name, addresses,
 * secret, accesses }, and those you've given up as `leaving`. A friend's one is `mailbox` in their entry.
 *
 * While you look offline (`hidden()`), this is the only way. Your app then doesn't confirm by itself that something has
 * arrived, because that would show that you're there: it does so together with your next message, or once you appear.
 *
 * `socks()` tells where Tor listens, or null. `places` are your servers: find(id) gives { name, addresses, offers } or
 * null, and ticket(id) lets you make a mailbox there. `on` hears the same as for a chat, with the friend in front.
 */
export function createMailboxes({ hidden = () => false, data, store, links, own, socks, torReady, places = null, app, times, save, saveSoon, changed, on, outside = isOutside, dial = dialServer }) {
  const inbox = { session: null, ready: false, stop: null, timer: null, failures: 0, triedAt: 0, problem: null, busy: false, again: false, syncing: null, after: 0, letters: [], parts: new Map(),
    trouble: null, attempt: null, offered: false };
  const away = createLasting(times.trouble, () => {
    if (closed || inbox.session || !data()?.mailbox || !socks()) return away.stop(); // the next failure starts anew
    inbox.trouble = 'server';
    changed();
  });
  const talks = new WeakMap(); // chat -> what this device offered for new keys
  let choosing = null;
  let leavingTimer = null;
  let closed = false;

  const live = (link) => link.current?.ready === true;
  const isCurrent = (link) => !closed && links.get(link.id) === link;
  const boxOf = (link) => link.entry.mailbox ?? null;
  const first = (link) => own().address < link.device.address;

  /** Opens a mailbox on a server, always through Tor. */
  async function open({ server, addresses }, mailbox, signal) {
    const where = socks();
    if (!where) throw new SessionError('Tor isn’t ready yet.', 'tor');
    const usable = addresses.filter(outside);
    if (!usable.length) throw new MailboxError('This server can only be reached from inside your home network, so your friends couldn’t leave anything there.', 'not-outside');
    const { session, address } = await dial({ addresses: usable, serverId: server, mailbox, app, signal, headStartMs: times.mailboxStart, timeoutMs: times.mailboxReach,
      connect: async ({ host, port, path, timeoutMs, signal: stop }) => connectWebSocket({ host, port, path, timeoutMs, signal: stop, socket: await socksConnect({ socks: where, host, port, server: true, timeout: timeoutMs, signal: stop }) }) });
    return { session, addresses: freshAddresses(address, session.welcome.addresses, addresses).filter(outside) };
  }
  /** Makes a new mailbox. Someone waits for this, so when Tor gets stuck, it's tried again at once. */
  async function make(box, pass, signal) {
    for (let attempt = 1; ; attempt++) {
      try { return await open(box, { as: 'new', key: box.secret, pass }, signal); } catch (error) {
        if (signal.aborted || error instanceof MailboxError) throw error;
        if (error instanceof RefusedError) {
          if (attempt === 1) throw error;
          // Maybe the last attempt made it and only the answer got lost. Then the ticket is used up, but the key fits.
          return await open(box, { as: 'owner', key: box.secret }, signal).catch(() => { throw error; });
        }
        if (attempt === 3 || error.code === 'wrong-server') throw error;
      }
    }
  }

  // ---- While both are connected: where the mailbox is, and fresh keys ----

  /** The access that a friend has to your mailbox: { key, id }. */
  async function accessOf(link, box = data()?.mailbox) {
    if (link.access?.secret !== box.secret) {
      const key = mailboxAccess(box.secret, link.device.friendship);
      link.access = { secret: box.secret, key, id: await accessId(key) };
    }
    return link.access;
  }
  /** Only once the server lets this friend in. Until then, there is none for them. */
  async function tellWhere(link) {
    const box = data()?.mailbox;
    const access = box && await accessOf(link, box);
    if (box !== data()?.mailbox) return;
    const known = Boolean(access && box.accesses.includes(access.id));
    link.current?.say(known ? { t: 'mailbox', server: box.server, addresses: box.addresses, key: access.key } : { t: 'mailbox', server: null });
    if (link.current) link.told = known ? box.secret : null;
  }
  const tellAll = () => { for (const link of links.values()) if (live(link)) void tellWhere(link).catch(console.error); };

  function connected(link, chat) {
    const now = store().agreement(link.id);
    const mine = { have: now && Date.now() - now.at < times.fresh ? now.id : null, secret: randomBytes(32), key: newGateKey(), used: false };
    talks.set(chat, mine);
    chat.say({ t: 'letters', have: mine.have, secret: encode(mine.secret), key: encode(mine.key.publicKey) });
    void tellWhere(link).catch(console.error);
    post(link).replies.clear(); // now they hear it directly
    keep(link);
  }
  /** What a connected friend says about mailboxes. Anything that isn't right only means that there is none. */
  function hear(link, chat, message) {
    if (message.t === 'mailbox') return told(link, readMailbox(message));
    if (message.t === 'letters-ok') { if (isUid(message.id)) store().agreed(link.id, message.id); return; }
    const mine = talks.get(chat);
    if (!mine || mine.used) return;
    mine.used = true;
    if (mine.have && message.have === mine.have) return;
    const [secret, key] = [message.secret, message.key].map((value) => fromBase64Url(value, 32) && Buffer.from(value, 'base64url'));
    if (!secret || !key || !isGateKey(key)) return;
    const leads = first(link);
    const pair = (ours, theirs) => (leads ? [ours, theirs] : [theirs, ours]);
    const state = startRatchet({ friendship: Buffer.from(link.device.friendship, 'base64url'), first: leads, secrets: pair(mine.secret, secret), addresses: pair(own().address, link.device.address), key: leads ? key : mine.key });
    store().agreeOn(link.id, state);
    chat.say({ t: 'letters-ok', id: state.id });
  }
  function told(link, value) {
    const box = boxOf(link);
    if (value === undefined || (!value && !box) || (value && box?.key === value.key && box.server === value.server && box.addresses.join() === value.addresses.join())) return;
    if (box && (box.key !== value?.key || box.server !== value.server)) {
      letGo(link);
      post(link).session?.close();
    }
    link.entry.mailbox = value && { ...value, ...box?.key === value.key && { mark: box.mark } };
    post(link).failures = 0;
    saveSoon();
    changed();
  }

  // ---- Leaving things for a friend ----

  /** Everything about a friend's mailbox that only counts until CaelisLux ends. */
  const keyOf = ({ t, uid }) => `${t} ${uid}`;
  const saved = ({ entry: { unsaid } }) => (Array.isArray(unsaid) ? unsaid : []).filter((reply) => ['got', 'gone', 'refused', 'edited'].includes(reply?.t) && isUid(reply.uid)).map((reply) => [keyOf(reply), reply]);
  const post = (link) => link.post ??= { replies: new Map(saved(link)), back: [], session: null, stop: null, timer: null, due: 0, idle: null, busy: false, failures: 0 };

  /** Nothing of yours is in the friend's mailbox any more, so it waits here again. */
  function letGo(link) {
    post(link).back = [];
    for (const id of store().letGoOfHeld(link.id)) on.changed(link, id);
    changed();
  }
  const oldest = () => Date.now() - times.renew;
  function hasPost(link) {
    const { replies, back } = post(link);
    return back.length > 0 || (store().agreement(link.id) !== null && ((replies.size > 0 && !hidden()) || store().toLeave(link.id, 1, oldest()).length > 0 || store().unfinished(link.id) !== null || store().deletionsToLeave(link.id).length > 0 || store().edits(link.id, { toLeave: true }).length > 0));
  }

  /** There may be something to leave. Waits a moment, because the friend may be here soon, or you're still writing. */
  function wake(link, delay = hidden() ? times.leaveSoon : times.leave) {
    if (!isCurrent(link) || live(link) || !boxOf(link)) return;
    const mine = post(link);
    const due = Date.now() + delay;
    if (mine.timer && mine.due <= due) return;
    clearTimeout(mine.timer);
    mine.due = due;
    mine.timer = setTimeout(() => { mine.timer = null; void leave(link); }, delay);
    mine.timer.unref?.();
  }
  async function leave(link) {
    const mine = post(link);
    if (mine.busy || !isCurrent(link) || live(link) || !boxOf(link) || !socks() || !hasPost(link)) return;
    mine.busy = true;
    clearTimeout(mine.idle);
    try {
      const session = await visitFriend(link);
      while (isCurrent(link) && !live(link) && mine.session === session && await leaveNext(link, session));
      mine.failures = 0;
      if (isCurrent(link) && mine.session !== session) wake(link, about(times.post[0])); // the connection broke off
    } catch (error) {
      if (!isCurrent(link)) return;
      if (error instanceof RefusedError && GONE.includes(error.code)) letGo(link);
      else if (!(error instanceof RefusedError || error instanceof SessionError || error instanceof MailboxError || error instanceof ChatStoreError)) console.error(error);
      // A full mailbox, or one that is gone, won't be different in a minute.
      const wait = error instanceof RefusedError && error.code !== 'too-fast' ? times.post.at(-1) : pick(times.post, mine.failures);
      mine.failures++;
      mine.session?.close();
      wake(link, about(wait));
    } finally {
      mine.busy = false;
      clearTimeout(mine.idle);
      mine.idle = setTimeout(() => { if (!mine.busy) mine.session?.close(); }, times.idle);
      mine.idle.unref?.();
      // Written in the last moment, after the last look.
      if (isCurrent(link) && !mine.failures && hasPost(link)) wake(link);
    }
  }
  async function visitFriend(link) {
    const mine = post(link);
    if (mine.session) return mine.session;
    const box = boxOf(link);
    mine.stop = new AbortController();
    const { session, addresses } = await open(box, { as: 'friend', key: box.key }, mine.stop.signal);
    if (!isCurrent(link) || boxOf(link) !== box) { session.close(); throw new SessionError('Stopped.', 'stopped'); }
    session.onclose = () => { if (mine.session === session) mine.session = null; };
    if (session.closed) throw new SessionError('The connection to the server was lost.', 'closed');
    mine.session = session;
    const mark = typeof session.welcome.mark === 'string' ? session.welcome.mark.slice(0, 40) : null;
    if (box.mark !== undefined && box.mark !== mark) letGo(link); // the server has lost it in between, and the friend made it again
    if (box.mark !== mark || box.addresses.join() !== addresses.join()) {
      Object.assign(box, { mark, addresses });
      saveSoon();
    }
    return session;
  }

  /** One step. Returns whether there was something to do. */
  async function leaveNext(link, session) {
    const mine = post(link);
    const place = boxOf(link).key;
    if (mine.back.length) {
      const items = mine.back.slice(0, 500);
      await session.ask('back', { items }, { timeout: times.mailbox });
      mine.back = mine.back.filter((item) => !items.includes(item));
      return true;
    }
    if (!store().agreement(link.id)) return false;
    return await leaveLetter(link, session, place) || leaveFiles(link, session, place);
  }

  async function leaveLetter(link, session, place) {
    const mine = post(link);
    const next = store().toLeave(link.id, MOST_IN_LETTER, oldest());
    // What was left there long ago and is left again isn't news, so it doesn't give you away.
    const isNews = next.some(({ id }) => !store().heldItems(link.id, id, place).length);
    const replies = hidden() && !isNews ? [] : [...mine.replies].slice(0, MOST_IN_LETTER);
    const deletions = store().deletionsToLeave(link.id).slice(0, MOST_IN_LETTER);
    const list = [...replies.map(([, reply]) => reply), ...deletions.map((uid) => ({ t: 'delete', uid }))];
    let size = JSON.stringify(list).length;
    const edits = [];
    for (const edit of store().edits(link.id, { toLeave: true })) {
      const entry = { t: 'edit', ...edit };
      size += Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (list.length && size > LETTER_TEXT) break;
      list.push(entry);
      edits.push(edit.uid);
    }
    const messages = [];
    for (const { id, ...message } of next) {
      const files = message.files.map((file) => (fitsMailbox(file.size) ? { ...file, key: encode(store().partsOf(link.id, message.uid, file, place).secret) } : file));
      const entry = { t: 'message', ...message, files };
      size += Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (list.length && size > LETTER_TEXT) break;
      list.push(entry);
      messages.push({ id, files });
    }
    if (!list.length) return false;
    // What was left there long ago is about to be deleted. It's left again, so the old one can go.
    const stale = messages.flatMap(({ id }) => store().heldItems(link.id, id, place));
    for (let at = 0; at < stale.length; at += 500) await session.ask('back', { items: stale.slice(at, at + 500) }, { timeout: times.mailbox });
    const letter = store().sealLetter(link.id, packLetter(list));
    const item = randomBytes(16);
    await session.sendPart(0, packLeft(false, item, letter), { timeout: times.mailbox });
    for (const [key, reply] of replies) if (mine.replies.get(key) === reply) mine.replies.delete(key);
    keep(link);
    const at = Date.now(); // the same for all, see takeBack() in the store
    store().leftDeletions(link.id, deletions, at);
    store().leftEdits(link.id, edits, at);
    for (const uid of edits) on.changed(link, store().idOf(link.id, uid));
    for (const { id, files } of messages) {
      store().hold(id, item, { whole: files.some((file) => file.key) ? 0 : files.length ? 2 : 1, at });
      on.changed(link, id);
    }
    if (messages.length || edits.length) changed();
    return true;
  }

  /** The next pieces of a file whose letter is there already. */
  async function leaveFiles(link, session, place) {
    const next = store().unfinished(link.id);
    if (!next) return false;
    const files = next.files.filter(({ size }) => fitsMailbox(size));
    const end = files.reduce((sum, { size }) => sum + partCount(size), 0);
    let start = 0;
    let lost = false;
    for (const file of files) {
      const count = partCount(file.size);
      if (next.parts < start + count) {
        const reader = store().reader(link.id, next.uid, file.id);
        if (!reader) { lost = true; break; } // it's gone from this drive
        try {
          const parts = store().partsOf(link.id, next.uid, file, place);
          const from = next.parts - start;
          const until = Math.min(count, from + AT_ONCE);
          await allOf(Array.from({ length: until - from }, (_, index) => session.sendPart(0, packLeft(true, parts.name(from + index), parts.seal(from + index, reader.read((from + index) * PIECE))), { timeout: times.mailbox })));
          on.progress(link, { message: next.id, file: file.id, done: Math.min(until * PIECE, file.size), total: file.size });
          if (start + until < end) { store().partsLeft(next.id, start + until); return true; }
        } finally { reader.close(); }
        break;
      }
      start += count;
    }
    store().partsLeft(next.id, end, files.length === next.files.length && !lost ? 1 : 2);
    on.changed(link, next.id);
    changed();
    return true;
  }
  /** Waits for all of them, also when one fails, so none is still running afterwards. */
  async function allOf(work) {
    const results = await Promise.allSettled(work);
    const failed = results.find(({ status }) => status === 'rejected');
    if (failed) throw failed.reason;
    return results.map(({ value }) => value);
  }

  /** An answer to something from your mailbox: directly if the friend is here, otherwise with the next letter. */
  function answer(link, reply) {
    if (live(link)) return link.current.say(reply);
    if (!boxOf(link)) return;
    const { replies } = post(link);
    replies.set(keyOf(reply), reply);
    // What is missing in the end, the friend sends again, and then it's answered.
    if (replies.size > MOST_UNSAID) replies.delete(replies.keys().next().value);
    keep(link);
    wake(link);
  }
  /** While you look offline, the replies can wait for days. So they're saved with the friend, for the next start. */
  function keep({ entry, post: { replies } }) {
    if (replies.size ? !hidden() : !entry.unsaid) return;
    if (replies.size) entry.unsaid = [...replies.values()];
    else delete entry.unsaid;
    saveSoon();
  }

  // ---- Your own mailbox ----

  /**
   * What is worth a warning: 'off' (the server offers no mailboxes any more), 'gone' (it's not there any more), 'inside'
   * (no address on the Internet), 'full' (what came can't be saved here) or 'server' (it can't be reached). The last one
   * only counts when it lasts, and when Tor works here. Null: nothing.
   */
  function worry(kind) {
    if (kind === 'server') return inbox.trouble ? undefined : away.start();
    away.stop();
    inbox.trouble = kind;
  }
  /** Goes there now. Resolves when this attempt is over, also when it was already on its way. */
  function visit() {
    const before = inbox.stop;
    const work = attempt();
    if (inbox.stop !== before) inbox.attempt = work;
    return inbox.attempt;
  }
  async function attempt() {
    const box = data()?.mailbox;
    if (closed || !box || inbox.session || inbox.stop || choosing || !socks()) return;
    clearTimeout(inbox.timer);
    inbox.triedAt = Date.now();
    const stop = inbox.stop = new AbortController();
    try {
      const found = await open(box, { as: 'owner', key: box.secret }, stop.signal).catch(async (error) => {
        // The server doesn't have it any more, but it's one of yours: with the same key, friends just go on using it.
        if (!(error instanceof RefusedError) || error.code !== 'mailbox-unknown' || !places?.find(box.server)?.offers) throw error;
        return open(box, { as: 'new', key: box.secret, pass: { ticket: await places.ticket(box.server) } }, stop.signal);
      });
      if (inbox.stop === stop) inbox.stop = null;
      if (closed || data().mailbox !== box) return found.session.close();
      adopt(box, found);
    } catch (error) {
      if (inbox.stop === stop) inbox.stop = null;
      if (closed || data()?.mailbox !== box) return;
      tryLater(error);
    }
  }
  function tryLater(error) {
    const refused = error instanceof RefusedError && error.verified;
    inbox.problem = refused || error instanceof MailboxError ? error.message : 'The server can’t be reached right now.';
    worry(error instanceof MailboxError ? 'inside' : !refused || !GONE.includes(error.code) ? 'server' : error.code === 'mailbox-off' ? 'off' : 'gone');
    clearTimeout(inbox.timer);
    if (socks()) {
      inbox.timer = setTimeout(() => void visit(), about(refused ? times.visit.at(-1) : pick(times.visit, inbox.failures++)));
      inbox.timer.unref?.();
    } // without Tor, start() goes on
    changed();
  }
  function adopt(box, { session, addresses }) {
    Object.assign(inbox, { session, ready: false, problem: null, failures: 0, after: 0, letters: [], parts: new Map() });
    worry(null);
    clearTimeout(inbox.timer);
    if (box.addresses.join() !== addresses.join()) {
      box.addresses = addresses;
      saveSoon();
      tellAll();
    }
    session.onclose = (error) => {
      if (inbox.session !== session) return;
      inbox.session = null;
      if (!closed && data()?.mailbox === box) tryLater(error);
    };
    if (session.closed) return session.onclose(new SessionError('The connection to the server was lost.', 'closed'));
    session.onevent = ({ kind }) => { if (kind === 'letters') void collect(); };
    changed();
    void sync();
    void collect();
  }

  /** Tells the server which friends may leave something, and then tells those who are here. */
  function sync() {
    const work = (inbox.syncing ?? Promise.resolve()).then(async () => {
      const [box, { session }] = [data()?.mailbox, inbox];
      if (!box || !session) return;
      const accesses = (await Promise.all([...links.values()].map((link) => accessOf(link, box)))).map(({ id }) => id);
      await session.ask('friends', { accesses }, { timeout: times.mailbox });
      if (data()?.mailbox !== box) return;
      const news = accesses.slice().sort().join() !== box.accesses.slice().sort().join();
      box.accesses = accesses;
      if (news) await save();
      if (inbox.session === session) inbox.ready = true; // from now on, friends can use it
      tellAll();
      changed();
    }).catch((error) => {
      if (!(error instanceof SessionError || error instanceof RefusedError)) console.error(error);
      inbox.session?.close(); // at the next connection, it starts again
    });
    inbox.syncing = work;
    return work;
  }

  /** Gets everything that is there. News during that start another round. */
  async function collect() {
    if (inbox.busy) { inbox.again = true; return; }
    inbox.busy = true;
    try {
      do {
        inbox.again = false;
        const { session } = inbox;
        if (!session || closed) break;
        await list(session);
        await openLetters(session);
        await fetchFiles(session);
        if (inbox.trouble === 'full') {
          worry(null);
          inbox.problem = null;
          changed();
        }
      } while (inbox.again);
    } catch (error) {
      if (!(error instanceof SessionError || error instanceof RefusedError || error instanceof ChatStoreError)) console.error(error);
      // A full drive, for example. Everything stays in the mailbox until it can be saved.
      if (inbox.session && !closed) {
        if (error instanceof ChatStoreError) {
          inbox.problem = error.message;
          worry('full');
        }
        const timer = setTimeout(() => void collect(), about(times.post[1]));
        timer.unref?.();
        changed();
      }
    } finally { inbox.busy = false; }
  }
  async function list(session) {
    for (let more = true; more && inbox.letters.length + inbox.parts.size <= MAILBOX_LIMITS.items;) {
      const answered = await session.ask('list', { after: inbox.after }, { timeout: times.mailbox });
      const items = Array.isArray(answered.items) ? answered.items : [];
      for (const { number, id, access, part } of items) {
        if (!Number.isSafeInteger(number) || number <= inbox.after || !isItem(id)) throw new SessionError('The server sent something unexpected.', 'closed');
        inbox.after = number;
        if (part) inbox.parts.set(id, access);
        else inbox.letters.push({ id, access });
      }
      more = answered.more === true && items.length > 0;
    }
  }
  /** The contents of some items, in the same order. Null for one that isn't there any more: a friend can take things back. */
  const read = (session, items) => allOf(items.map((item) => session.ask('read', { item }, { timeout: times.mailbox }).then(({ bytes }) => {
    if (!bytes) throw new SessionError('The server sent something unexpected.', 'closed');
    return Buffer.from(bytes);
  }, (error) => {
    if (error instanceof RefusedError && error.code === 'letter-unknown') return null;
    throw error;
  })));
  const drop = async (session, items) => { for (let at = 0; at < items.length; at += 500) await session.ask('drop', { items: items.slice(at, at + 500) }, { timeout: times.mailbox }); };
  const linkWith = (access) => [...links.values()].find((link) => link.access?.id === access) ?? null;

  const brake = createBrake(500, 20); // letters, like messages over a direct connection
  async function openLetters(session) {
    await inbox.syncing; // the accesses of all friends are known then
    while (inbox.letters.length) {
      const some = inbox.letters.slice(0, AT_ONCE);
      const contents = await read(session, some.map(({ id }) => id));
      for (const [index, { access }] of some.entries()) {
        await brake();
        const link = linkWith(access);
        // One that can't be opened is of no use to anyone. Its sender still has the message and sends it again.
        if (link && contents[index]) openLetter(link, contents[index]);
      }
      await drop(session, some.map(({ id }) => id)); // only now, when everything is saved
      inbox.letters.splice(0, some.length);
    }
  }
  function openLetter(link, bytes) {
    let news = [];
    const opened = store().openLetter(link.id, bytes, (contents) => {
      news = [];
      let current = null;
      // The page and the friend only hear of it once it's saved.
      const soon = (name) => (...values) => { news.push(() => on[name](link, ...values)); };
      const say = createHearing({ store: store(), friend: link.id, on: { message: soon('message'), changed: soon('changed'), removed: soon('removed') }, answer: (reply) => { news.push(() => answer(link, reply)); }, dropLost: () => { news.push(() => link.current?.dropLost()); },
        want({ file, size }) {
          const key = Array.isArray(current.files) ? current.files.find((entry) => entry?.id === file)?.key : null;
          if (fromBase64Url(key, 32) && fitsMailbox(size)) store().expectParcel(link.id, { id: file, size }, key);
        } });
      for (const message of unpackLetter(contents).slice(0, MOST_HEARD)) {
        if (!Object.hasOwn(say, message.t)) continue;
        current = message;
        try { say[message.t](message); } catch (error) { if (!(error instanceof WireError)) throw error; }
      }
    });
    if (!opened) return;
    for (const tell of news) tell();
    changed();
  }

  /** Puts the files together whose pieces have arrived. Pieces that belong to nothing go. */
  async function fetchFiles(session) {
    const claimed = new Set();
    for (const parcel of store().parcels()) {
      const link = links.get(parcel.friend);
      const useless = !link || parcel.at < Date.now() - (MAILBOX_LIMITS.days + 5) * DAY || !store().messagesWith(link.id, parcel.hash).length;
      if (useless || store().has(link.id, parcel.hash)) { store().dropParcel(parcel.friend, parcel.hash); continue; }
      const parts = fileParts(Buffer.from(parcel.secret, 'base64url'), parcel.size);
      const names = Array.from({ length: parts.count }, (_, index) => encode(parts.name(index)));
      if (await fetchFile(session, link, parcel, parts, names)) store().dropParcel(link.id, parcel.hash);
      else for (const name of names) claimed.add(name);
    }
    const rest = [...inbox.parts.keys()].filter((id) => !claimed.has(id));
    await drop(session, rest);
    for (const id of rest) inbox.parts.delete(id);
  }
  /** Returns whether the pieces aren't needed any more. While the friend is here, the file comes directly. */
  async function fetchFile(session, link, { hash, size }, parts, names) {
    const access = await accessOf(link);
    for (;;) {
      if (live(link)) return false;
      const start = store().receive(link.id, hash, size);
      if (!start) return false; // no room now
      if (start.removed.length) on.removedFiles(start.removed);
      const from = start.received / PIECE;
      let until = from;
      while (until < from + AT_ONCE && inbox.parts.get(names[until]) === access.id) until++;
      if (until === from) return false; // the next piece isn't there yet
      const pieces = await read(session, names.slice(from, until));
      for (const [index, sealed] of pieces.entries()) {
        if (!isCurrent(link)) return true;
        // Meanwhile, the friend may have come online and sent some of it.
        if (live(link) || store().receive(link.id, hash, size)?.received !== (from + index) * PIECE) return false;
        const piece = sealed && parts.open(from + index, sealed);
        if (!piece) { store().stopReceiving(link.id, hash); return true; } // someone changed it: it comes directly later
        const step = store().receivePiece(link.id, hash, piece);
        for (const id of store().messagesWith(link.id, hash)) on.progress(link, { message: id, file: hash, done: step.received, total: size });
        if (!step.done) continue;
        if (step.done === 'wrong') store().giveUp(link.id, hash);
        for (const id of store().messagesWith(link.id, hash)) {
          on.changed(link, id);
          const { uid } = store().message(link.id, id);
          if (store().isWhole(link.id, uid)) answer(link, { t: 'got', uid, whole: true });
        }
        return true;
      }
    }
  }

  // ---- Choosing one ----

  /** Gives up mailboxes that you don't use any more. The server deletes them with everything in them. */
  async function leaveOld() {
    clearTimeout(leavingTimer);
    for (const old of [...data()?.leaving ?? []]) {
      if (closed || !socks()) return;
      try {
        const { session } = await open(old, { as: 'owner', key: old.secret });
        await session.ask('end', {}, { timeout: times.mailbox }).finally(() => session.close());
      } catch (error) {
        // After 90 days without a visit, the server has deleted it by itself.
        if (!(error instanceof RefusedError && GONE.includes(error.code)) && Date.now() - old.at < MAILBOX_LIMITS.unusedDays * DAY) continue;
      }
      if (closed) return;
      data().leaving = data().leaving.filter((other) => other !== old);
      saveSoon();
    }
    if (!data()?.leaving?.length) return;
    leavingTimer = setTimeout(() => void leaveOld(), about(times.post.at(-1)));
    leavingTimer.unref?.();
  }

  /** `wish`: { server } for one of your servers, { link } for another one with an invite link, or null for no mailbox. */
  async function choose(wish) {
    if (choosing) throw new MailboxError('CaelisLux is already doing this. Wait a moment.');
    const before = data()?.mailbox ?? null;
    if (!wish && !before) return;
    const stop = choosing = new AbortController();
    changed();
    let next = null;
    let found = null;
    try {
      if (wish) {
        const invite = wish.link === undefined ? null : parseInviteLink(wish.link);
        const server = invite?.serverId ?? wish.server;
        const known = places?.find(server) ?? null;
        if (!invite && !known) throw new MailboxError('This server is no longer in your list.');
        if (before?.server === server && inbox.session) return;
        const addresses = [...new Set([...invite?.addresses ?? [], ...known?.addresses ?? []])];
        if (!addresses.some(outside)) await open({ server, addresses: [] }, null); // says why
        const timer = setTimeout(() => stop.abort(), times.choose);
        try {
          await torReady(stop.signal);
          next = { server, name: known?.name ?? 'Server', addresses, secret: encode(randomBytes(32)), accesses: [] };
          found = await make(next, known?.offers ? { ticket: await places.ticket(server) } : { invite: invite?.code ?? '' }, stop.signal);
        } catch (error) {
          if (stop.signal.aborted) throw new MailboxError('The server didn’t answer in time. Try again later.');
          if (error.verified && error.code === 'not-understood') throw new RefusedError('mailbox-off'); // a server before 0.7.0
          throw error;
        } finally { clearTimeout(timer); }
        next.addresses = found.addresses;
        if (typeof found.session.welcome.name === 'string') next.name = found.session.welcome.name.slice(0, 100);
      }
      const { leaving } = data();
      Object.assign(data(), { mailbox: next, leaving: [...leaving ?? [], ...before ? [{ server: before.server, addresses: before.addresses, secret: before.secret, at: Date.now() }] : []].slice(-10) });
      try { await save(); } catch (error) {
        Object.assign(data(), { mailbox: before, leaving });
        if (found) void found.session.ask('end').catch(() => {}).finally(() => found.session.close());
        throw error;
      }
      if (closed) return void found?.session.close();
      const old = inbox.session;
      inbox.session = null;
      inbox.stop?.abort();
      inbox.stop = null;
      old?.close();
      clearTimeout(inbox.timer);
      inbox.problem = null;
      worry(null);
      if (next) adopt(next, found);
      else tellAll();
      void leaveOld();
    } finally {
      choosing = null;
      changed();
      if (!closed && data()?.mailbox && !inbox.session) void visit();
    }
  }

  return {
    connected,
    hear,
    wake,
    /** You look offline from now on, or not any more. */
    wakeAll() { for (const link of links.values()) wake(link); },
    choose,
    sync,
    /** Tor is ready, now or again. */
    start() {
      void visit();
      void leaveOld();
      this.wakeAll();
    },
    needsTor: () => Boolean(data()?.mailbox || data()?.leaving?.length || choosing),
    /** A direct connection to a friend has ended. What it was sending can come over the mailbox now. */
    parted(link) {
      wake(link);
      void collect();
    },
    /** You delete one of your messages: what of it is in the friend's mailbox goes too. Call it before the message is gone. */
    takeBack(link, message) { if (boxOf(link)) post(link).back.push(...store().takeBack(link.id, message, boxOf(link).key)); },
    /** This friend is no longer in the list, or is about to be added anew. */
    drop(link) {
      const mine = post(link);
      clearTimeout(mine.timer);
      clearTimeout(mine.idle);
      mine.stop?.abort();
      mine.session?.close();
    },
    has: (link) => Boolean(boxOf(link) && store()?.agreement(link.id)),
    /** There are keys for letters, and this friend knows your mailbox, if you have one. So they don't need a direct connection. */
    canReachMe(link) {
      const box = data()?.mailbox;
      return Boolean(store()?.agreement(link.id) && (!box || link.told === box.secret));
    },
    snapshot() {
      const box = data()?.mailbox;
      return { choosing: choosing !== null, mailbox: box ? { server: box.server, name: places?.find(box.server)?.name ?? box.name, state: inbox.session && inbox.ready ? 'ready' : inbox.problem ? 'waiting' : 'connecting', problem: inbox.problem, trouble: inbox.trouble } : null };
    },
    async tryNow() {
      if (inbox.session) await collect();
      else await visit();
      return inbox.session !== null && inbox.trouble === null;
    },
    /** One of your servers: whether it's there and offers mailboxes. When yours comes back, nobody has to wait for the next attempt. */
    serverChanged(server, offers) {
      if (server !== data()?.mailbox?.server) return;
      const news = offers && !inbox.offered;
      inbox.offered = offers;
      if (!news) return;
      inbox.failures = 0;
      void visit();
    },
    /** Someone is looking at the window again, or the Internet is back. */
    retry() {
      if (!inbox.session && Date.now() - inbox.triedAt > times.eager) void visit();
      for (const link of links.values()) if (post(link).failures) { clearTimeout(post(link).timer); post(link).timer = null; wake(link); }
    },
    close() {
      closed = true;
      choosing?.abort();
      inbox.stop?.abort();
      clearTimeout(inbox.timer);
      away.stop();
      clearTimeout(leavingTimer);
      inbox.session?.close();
      for (const link of links.values()) this.drop(link);
    },
  };
}
