import { readCall } from '../../../shared/calls.mjs';
import { NEWEST_PRIVATE, OLDEST_PRIVATE, PRIVATE_LIMITS, isUid, readEdit, readFriendProfile, readGet, readPrivateMessage } from '../../../shared/private.mjs';
import { chooseProtocol } from '../../../shared/protocol.mjs';
import { isStatus } from '../../../shared/status.mjs';
import { STATE } from './store.mjs';
import { WireError } from './wire.mjs';

const { piece: PIECE } = PRIVATE_LIMITS;
const MAX_ASKED = 4; // files a friend may ask for at the same time. The app itself asks for one after the other
const broken = () => new WireError('Something unexpected came.', 'broken');

/**
 * The hello comes first in every version, so both sides can always say who needs an update. It also has your status, so
 * that nobody who looks offline is shown as online for a moment. `can` tells what this version understands.
 * Returns { status, ends, again, edits, calls }: the friend's status, or null before 0.12.0, whether their app can be told that you've
 * removed them, since 0.15.0, whether both can ask to be friends again afterwards, since 0.16.0, whether it takes
 * changed messages, since 0.18.0, and whether you can call each other, since 0.27.0.
 */
export async function greet(wire, { app, side, status, timeoutMs = 30_000 }) {
  wire.send({ t: 'hello', protocol: [OLDEST_PRIVATE, NEWEST_PRIVATE], app, side, status, can: ['end', 'again', 'edit', 'call'] });
  const { message } = await wire.next({ timeoutMs });
  if (message?.t !== 'hello') throw broken();
  const protocol = chooseProtocol(message.protocol, OLDEST_PRIVATE, NEWEST_PRIVATE);
  if (!protocol) {
    const newer = Array.isArray(message.protocol) && message.protocol[0] > NEWEST_PRIVATE;
    throw new WireError(newer ? 'Your friend has a newer CaelisLux. Update yours.' : 'Your friend needs to update CaelisLux.', newer ? 'app-too-old' : 'app-too-new');
  }
  if (message.side === side) throw broken(); // the same side twice: that would be yourself
  const can = Array.isArray(message.can) ? message.can : [];
  return { status: message.status === undefined ? null : knownStatus(message.status), ends: can.includes('end'), again: can.includes('again'), edits: can.includes('edit'), calls: can.includes('call') };
}
/** What says that the other side knows. When both removed each other, both say "end", and that's enough. */
const isEnd = (message) => message?.t === 'end' || message?.t === 'ended';

const APART = ['none', 'end', 'ended', 'ask', 'asked', 'no'];

/**
 * A connection between two people who aren't friends any more, but have kept the keys. `news()` is what their app has to
 * hear: 'end', 'ask' to be friends again, 'no', or null. `hear(message, said)` saves what theirs says and gives
 * { reply, done, friends }. Resolves with 'friends' when both want it again, 'old' when their app doesn't know any of
 * this, 'done', or 'lost'.
 */
export async function talkApart(wire, { app, side, news, hear, timeoutMs = 30_000, graceMs = 1000 }) {
  const timer = setTimeout(() => wire.close(), 3 * timeoutMs);
  let left = 20; // so a changed app can't make this one save all the time
  try {
    const { ends, again } = await greet(wire, { app, side, status: 'hidden', timeoutMs });
    let said = news();
    if (said === 'ask' && !again) return 'friends'; // it still has you as a friend, or it wouldn't have the keys
    if (!ends) return 'old';
    const end = () => { said = 'end'; wire.send({ t: 'end', again: true }); };
    if (said === 'end') end();
    else wire.send({ t: said ?? 'none' });
    for (;;) {
      const { message } = await wire.next({ timeoutMs });
      if (!APART.includes(message?.t)) {
        if (!said) end(); // it takes you for a friend
        continue;
      }
      if (--left < 0) return 'lost';
      if (message.t === 'none') {
        if (!said) return 'done'; // neither has anything to say
        continue;
      }
      const { reply = null, done = false, friends = false } = await hear(message, said);
      if (reply) wire.send(reply);
      if (friends) return 'friends';
      if (done) return 'done';
    }
  } catch (error) {
    if (!(error instanceof WireError)) console.error(error);
    return 'lost';
  } finally {
    clearTimeout(timer);
    setTimeout(() => wire.close(), graceMs);
  }
}

/**
 * Tells the app of someone whose keys go that you're no longer friends, and nothing else. Resolves with 'told', 'old'
 * when their app doesn't understand it, or 'lost'. `graceMs`: closing at once could swallow what was just sent.
 */
export async function sayEnd(wire, { app, side, timeoutMs = 30_000, graceMs = 1000 }) {
  const timer = setTimeout(() => wire.close(), 2 * timeoutMs); // whatever else they send meanwhile
  try {
    const { ends } = await greet(wire, { app, side, status: 'hidden', timeoutMs });
    if (!ends) return 'old';
    wire.send({ t: 'end' });
    for (;;) if (isEnd((await wire.next({ timeoutMs })).message)) return 'told';
  } catch { return 'lost'; } finally {
    clearTimeout(timer);
    setTimeout(() => wire.close(), graceMs);
  }
}
/** A later version may have more of them. */
const knownStatus = (value) => (isStatus(value) ? value : 'online');

/** Lets `most` through at once and then `each` per second. Whoever is faster is simply read more slowly. */
export function createBrake(most, each) {
  let left = most;
  let at = Date.now();
  return async () => {
    left = Math.min(most, left + (Date.now() - at) / 1000 * each);
    at = Date.now();
    if (--left < 0) await new Promise((resolve) => setTimeout(resolve, -left / each * 1000));
  };
}

/**
 * What a friend says about messages, directly or in a letter from the mailbox. `answer(message)` replies, and `want(file)`
 * is for each file that a message still lacks. Throws a WireError for anything that can't come from CaelisLux.
 */
export function createHearing({ store, friend, on, answer, want, dropLost }) {
  function changeTheirs(edit) {
    const id = store.editTheirs(friend, edit);
    if (id) on.changed(id);
  }
  return {
    message(value) {
      const message = readPrivateMessage(value);
      if (!message) {
        if (!isUid(value.uid)) throw broken();
        return answer({ t: 'refused', uid: value.uid });
      }
      const { message: saved, added } = store.add(friend, message, { mine: false });
      // One that was deleted here counts as received, or the friend would send it forever.
      if (added) on.message(saved);
      else if (saved && message.edited) changeTheirs({ uid: message.uid, at: message.edited, text: message.text }); // it was changed before the friend knew that it had arrived
      answer({ t: 'got', uid: message.uid, whole: !saved || saved.from !== 'friend' || store.isWhole(friend, message.uid) });
      if (saved) for (const { id, size } of store.lacking(friend, message.uid)) want({ uid: message.uid, file: id, size });
    },
    got({ uid, whole }) {
      if (!isUid(uid)) throw broken();
      const id = store.settle(friend, uid, whole === true ? STATE.done : STATE.arrived);
      if (id) on.changed(id);
    },
    refused({ uid }) {
      if (!isUid(uid)) throw broken();
      const id = store.settle(friend, uid, STATE.refused);
      if (id) on.changed(id);
    },
    delete({ uid }) {
      if (!isUid(uid)) throw broken();
      const id = store.removeTheirs(friend, uid);
      if (id) { dropLost(); on.removed(id); }
      answer({ t: 'gone', uid });
    },
    gone({ uid }) { if (isUid(uid)) store.confirmDeletion(friend, uid); },
    edit(value) {
      if (!isUid(value.uid)) throw broken();
      const edit = readEdit(value);
      if (!edit) return;
      changeTheirs(edit);
      answer({ t: 'edited', uid: edit.uid, at: edit.at }); // also for a message that isn't here, or not any more
    },
    edited({ uid, at }) {
      const id = isUid(uid) ? store.confirmEdit(friend, uid, at) : null;
      if (id) on.changed(id);
    },
  };
}

/**
 * A private chat over one connection. Resolves run() when it ends, with the reason.
 *
 * `store` keeps the messages, `friend` is the friend's number there. `status()` gives yours, `mine()` your profile with the sizes of its
 * pictures and `picture(hash)` their bytes. `on` hears: ready(), status(), profile(profile), message(message), changed(id),
 * removed(id), end(again) when the friend has removed you, ask() when they want to be friends again and don't know that you still are, typing(), progress({ message, file, done, total }), removedFiles(list), call(message) for what
 * readCall() gives, and mailboxes(message) for what mailboxes.mjs understands.
 */
export function createChat({ wire, store, friend, app, side, status, mine, picture, on, pingMs = 40_000, silenceMs = 130_000, stallMs = 90_000 }) {
  let ready = false;
  let sent = 0; // messages up to this ID were sent over this connection
  let sending = false;
  let again = false;
  let number = 0; // of the last file that was asked for
  let active = null; // the file that is coming: { number, uid, file, size, at, timer }
  const wanted = []; // files still to ask for: { uid, file, size }, without `uid` for the profile
  const asked = []; // files the friend wants: { number, uid, file, offset }
  let serving = null;
  let friendProfile = null;
  let friendStatus = null;
  let friendEnds = false;
  let friendEdits = false;
  let friendCalls = false;
  const told = new Map(); // changed messages that were sent over this connection -> from when
  let over = false; // the friend has removed you, so nothing more counts
  let parting = null; // you've removed the friend: resolves the promise of part()

  // ---- Sending ----

  /** Sends what the friend doesn't have yet. Everything is asked for in order, so a new message never overtakes another. */
  async function flush() {
    if (!ready) return;
    if (sending) { again = true; return; }
    sending = true;
    try {
      do {
        again = false;
        for (const uid of store.deletions(friend)) wire.send({ t: 'delete', uid });
        for (let next = store.nextWaiting(friend, sent); next && !wire.closed && !parting && !over; next = store.nextWaiting(friend, sent)) {
          const { id, ...message } = next;
          wire.send({ t: 'message', ...message });
          sent = id;
          // Many waiting messages go out little by little, so a slow connection doesn't fill the memory.
          await new Promise((resolve) => setImmediate(resolve));
        }
        if (friendEdits && !parting && !over) for (const { uid, at, text } of store.edits(friend)) {
          if (told.get(uid) === at) continue;
          wire.send({ t: 'edit', uid, at, text });
          told.set(uid, at);
        }
      } while (again && !wire.closed);
    } finally { sending = false; }
  }

  /** Sends the pieces of a file that the friend has asked for. */
  async function serve() {
    if (serving) return;
    while (asked.length && !wire.closed) {
      serving = asked.shift();
      let source = null;
      try {
        source = open(serving);
        if (!source || serving.offset >= source.size) { wire.send({ t: 'lost', number: serving.number }); continue; }
        for (let at = serving.offset; at < source.size && !serving.stopped && !wire.closed; at += PIECE) {
          await wire.sendPiece(serving.number, source.read(at));
          if (source.message) on.progress({ message: source.message, file: serving.file, done: Math.min(at + PIECE, source.size), total: source.size });
        }
      } catch (error) {
        // The file on the drive is damaged or was just deleted.
        console.error(error);
        if (!wire.closed) wire.send({ t: 'lost', number: serving.number });
      } finally { source?.close?.(); serving = null; }
    }
  }
  /** Only files that you've sent in this chat, and the pictures of your profile. */
  function open({ uid, file }) {
    if (uid) return store.reader(friend, uid, file);
    const bytes = picture(file);
    return bytes && { size: bytes.length, read: (at) => bytes.subarray(at, at + PIECE) };
  }

  // ---- Receiving files ----

  function want(entry) {
    if (active?.file === entry.file || wanted.some(({ file }) => file === entry.file)) return;
    wanted.push(entry);
    void askNext();
  }
  function askNext() {
    while (!active && wanted.length && !wire.closed) {
      const next = wanted.shift();
      if (store.has(friend, next.file)) { settled(next); continue; }
      const start = store.receive(friend, next.file, next.size);
      if (!start) { on.noRoom(next); continue; } // it stays "coming" and is tried again at the next connection
      if (start.removed.length) on.removedFiles(start.removed);
      active = { ...next, number: ++number, at: start.received };
      watch();
      wire.send({ t: 'get', number, uid: next.uid, file: next.file, offset: start.received });
    }
  }
  function watch() {
    clearTimeout(active.timer);
    active.timer = setTimeout(() => wire.close(new WireError('The connection got stuck.', 'timeout')), stallMs);
  }
  function finishActive() {
    clearTimeout(active.timer);
    active = null;
  }
  /** A file is here, or can't be had any more. Tells the friend when a message is complete. */
  function settled({ file }) {
    if ([friendProfile?.avatar, friendProfile?.banner].some((part) => part?.id === file)) on.profile(friendProfile);
    for (const id of store.messagesWith(friend, file)) {
      on.changed(id);
      const message = store.message(friend, id);
      if (store.isWhole(friend, message.uid)) wire.send({ t: 'got', uid: message.uid, whole: true });
    }
  }
  function onPiece(given, bytes) {
    if (!active || given !== active.number) {
      if (given > number) throw broken();
      return; // was on its way when we said stop
    }
    // For a moment there can be two connections, and both bring the same file. Whoever is first with a piece counts.
    const step = store.receivePiece(friend, active.file, bytes, active.at) ?? (store.has(friend, active.file) ? { received: active.size, done: 'right' } : null);
    if (!step) throw broken();
    active.at += bytes.length;
    watch();
    if (active.uid) for (const id of store.messagesWith(friend, active.file)) on.progress({ message: id, file: active.file, done: step.received, total: active.size });
    if (!step.done) return;
    const file = active;
    if (file.at < file.size) wire.send({ t: 'stop', number: file.number }); // it was here before this connection brought all of it
    finishActive();
    if (step.done === 'wrong') store.giveUp(friend, file.file);
    settled(file);
    askNext();
  }

  // ---- What the friend says ----

  const hear = {
    ...createHearing({ store, friend, on, answer: (message) => wire.send(message), want, dropLost: () => dropLost() }),
    mailbox(message) { on.mailboxes(message); },
    letters(message) { on.mailboxes(message); },
    'letters-ok'(message) { on.mailboxes(message); },
    profile(value) {
      friendProfile = readFriendProfile(value);
      on.profile(friendProfile);
      for (const part of ['avatar', 'banner']) if (friendProfile[part]) want({ uid: null, file: friendProfile[part].id, size: friendProfile[part].size });
    },
    get(value) {
      const wish = readGet(value);
      if (!wish || asked.length >= MAX_ASKED) throw broken();
      asked.push(wish);
      void serve();
    },
    lost({ number: given }) {
      if (!active || given !== active.number) return;
      const file = active;
      finishActive();
      store.giveUp(friend, file.file);
      settled(file);
      askNext();
    },
    stop({ number: given }) {
      if (serving?.number === given) serving.stopped = true;
      const index = asked.findIndex((wish) => wish.number === given);
      if (index >= 0) asked.splice(index, 1);
    },
    end({ again }) {
      over = true;
      quiet();
      on.end(again === true);
    },
    ask() { on.ask(); },
    call(value) { on.call(readCall(value) ?? (() => { throw broken(); })()); },
    typing() { on.typing(); },
    status({ status: value }) {
      friendStatus = knownStatus(value);
      on.status();
    },
    ping() { wire.send({ t: 'pong' }); },
    pong() {},
  };

  /** Files of messages that were deleted needn't come any more. */
  function dropLost() {
    const useless = ({ uid, file }) => uid && !store.messagesWith(friend, file).length;
    for (let i = wanted.length - 1; i >= 0; i--) if (useless(wanted[i])) wanted.splice(i, 1);
    if (!active || !useless(active)) return;
    wire.send({ t: 'stop', number: active.number });
    store.stopReceiving(friend, active.file);
    finishActive();
    askNext();
  }

  /** Stops everything that has to do with files. */
  function quiet() {
    asked.length = wanted.length = 0;
    if (serving) serving.stopped = true;
    if (active) finishActive();
  }

  const sendProfile = () => { if (ready) wire.send({ t: 'profile', ...mine() }); };
  const sendStatus = () => { if (ready) wire.send({ t: 'status', status: status() }); };

  return {
    /** Runs until the connection ends. Never rejects: the reason is what it gives back. */
    async run() {
      const brake = createBrake(500, 20);
      let timer = null;
      try {
        const told = status();
        ({ status: friendStatus, ends: friendEnds, edits: friendEdits, calls: friendCalls } = await greet(wire, { app, side, status: told }));
        ready = true;
        if (status() !== told) sendStatus();
        timer = setInterval(() => {
          if (Date.now() - wire.heardAt > silenceMs) wire.close(new WireError('The connection went silent.', 'timeout'));
          else if (Date.now() - wire.saidAt > pingMs - 1000) wire.send({ t: 'ping' });
        }, pingMs);
        timer.unref();
        sendProfile();
        on.ready();
        void flush();
        for (;;) {
          const { message, piece, number: given } = await wire.next();
          if (parting && isEnd(message)) parting(message);
          if (parting || over) continue;
          if (piece) onPiece(given, piece);
          else {
            await brake();
            if (Object.hasOwn(hear, message.t)) hear[message.t](message);
          }
        }
      } catch (error) {
        if (!(error instanceof WireError) && error.code !== 'drive-full') console.error(error);
        wire.close(error);
        return error;
      } finally {
        ready = false;
        parting?.(null);
        clearInterval(timer);
        if (active) clearTimeout(active.timer);
      }
    },
    flush: () => { flush().catch((error) => { console.error(error); wire.close(); }); },
    sendProfile,
    sendStatus,
    dropLost,
    say(message) { if (ready) wire.send(message); },
    /**
     * You've removed this friend: their app is told, and from now on this connection only waits for the answer. Resolves
     * with its answer, or null when there was none. Without a promise, it can't be told over this connection. `again`:
     * both keep the keys and can ask to be friends again.
     */
    part({ again, timeoutMs, graceMs }) {
      if (!ready || wire.closed || !friendEnds || over) return null;
      const told = new Promise((resolve) => { parting = resolve; });
      quiet();
      wire.send({ t: 'end', ...again && { again } });
      const timer = setTimeout(() => wire.close(), timeoutMs);
      void told.then(() => { clearTimeout(timer); setTimeout(() => wire.close(), graceMs); });
      return told;
    },
    typing() { if (ready) wire.send({ t: 'typing' }); },
    close: () => wire.close(),
    get ready() { return ready && !wire.closed; },
    /** Whether their app takes changed messages. */
    get edits() { return friendEdits; },
    /** Whether you can call each other. */
    get calls() { return friendCalls; },
    /** Whether a message went out over this connection. */
    hasSent: (id) => id <= sent,
    /** The friend's status, or null when their app is too old for it. It can't show yours either, then. */
    get status() { return friendStatus; },
  };
}
