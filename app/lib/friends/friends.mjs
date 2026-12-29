import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { inspectPicture } from '../../../node/media.mjs';
import { fromBase64Url } from '../../../shared/crypto.mjs';
import { FILE_LIMITS, PICTURE_LIMITS } from '../../../shared/files.mjs';
import { PRIVATE_LIMITS, isUid, readMailbox } from '../../../shared/private.mjs';
import { RefusedError } from '../../../shared/protocol.mjs';
import { createFinder } from '../../../shared/search.mjs';
import { readStatus } from '../../../shared/status.mjs';
import { SessionError } from '../../../shared/session.mjs';
import { cleanMessage } from '../../../shared/text.mjs';
import { createQueue } from '../files.mjs';
import { createLasting } from '../lasting.mjs';
import { createChat, sayEnd, talkApart } from './chat.mjs';
import { CodeError, codeText, codeWords, connectionKeys, gateName, keyOfAddress, meetingPoint, newCode, onionFromSeed, parseCode, safetyWords } from './keys.mjs';
import { MailboxError, createMailboxes } from './mailboxes.mjs';
import { confirmKept, exchangeCards } from './pairing.mjs';
import { ChatStoreError, chatFolder, openChatStore } from './store.mjs';
import { NO_KEY, NOT_FOUND, TorError, addClientAuth, createOnionService, socksConnect } from './tor.mjs';
import { WireError, listenForFriends, secure } from './wire.mjs';

/** Something people can do something about. The message is shown as it is. */
export class FriendError extends Error {
  constructor(message, code = 'friend') { super(message); this.code = code; }
}

export const ME = 1; // your number in private chats. Friends start at 2
const [CHAT_PORT, CODE_PORT] = [47481, 47482]; // on Tor addresses, not on this PC
const GB = 1024 ** 3;
const MB = 1024 ** 2;
const SPACE_CHOICES = Object.freeze([GB / 2, 2 * GB, 5 * GB, 20 * GB]);
const PAGE = 50;
const MAX_WAITING = 5000; // messages for one friend who is offline
const PICTURES = ['avatar', 'banner'];
const MOST_CONNECTIONS = 4; // with one friend. Usually it's one, for a moment two
const MOST_PARTINGS = 50;
const MINUTE = 60_000;

/** How long everything takes, in milliseconds. Tests use shorter times. */
const TIMES = {
  code: 60 * MINUTE, // a one-time code works this long
  offer: 5 * MINUTE, // one that went to someone who asked over a server. Their app uses it at once
  retry: [15_000, MINUTE, 3 * MINUTE, 8 * MINUTE, 16 * MINUTE], // between attempts to reach a friend
  // Tor doesn't look up an address again for 15 minutes after it didn't find it, so trying earlier is useless.
  notFound: 16 * MINUTE,
  tor: [5_000, 30_000, 2 * MINUTE, 10 * MINUTE], // until Tor is started again, or the address published again
  dial: 100_000,
  meet: 40_000, // one attempt to reach the device that made a code. Those that work take 3 to 12 seconds
  spread: 1000, // so not all friends are tried in the same moment
  settled: MINUTE, // a connection that lasted this long was a good one
  save: 1000, // changes of friends' profiles are saved together, however often they come
  eager: MINUTE, // coming back to the window tries again, but not more often than this
  leave: 4000, // a message for a friend who isn't here goes into their mailbox after this
  leaveSoon: 1000, // and after this while you look offline, because then it's the only way
  idle: MINUTE, // the connection to a friend's mailbox stays open this long
  goodbye: 700, // Tor needs a moment to pass on that a connection was closed. Otherwise friends see you online for two more minutes
  part: 20_000, // for the answer of someone who hears that you've removed them
  parting: 90 * 24 * 60 * MINUTE, // so long your app tries to tell them, or to ask them again
  knock: 2 * MINUTE, // after the end, each app looks once more whether the other one has changed their mind
  poll: [MINUTE, 2 * MINUTE, 5 * MINUTE, 15 * MINUTE, 60 * MINUTE], // between looks for the answer to a request
  acquaint: 30_000, // a new friend's connection stays this long while you look offline: for the keys and the mailboxes
  acquaintMost: 3 * MINUTE, // or up to this long, if those aren't there yet
  notify: 60 * MINUTE, // the same person doesn't make a sound more often than this
  post: [5_000, MINUTE, 5 * MINUTE, 15 * MINUTE, 60 * MINUTE], // between attempts to reach a friend's mailbox
  visit: [5_000, 30_000, 2 * MINUTE, 10 * MINUTE], // and the own one
  mailbox: MINUTE, // for one answer of a server with a mailbox, through Tor
  mailboxReach: 30_000, // for the way there. Real Tor gets stuck now and then, and another try finds another way
  mailboxStart: 8000, // until the next address of the same server is tried
  choose: 3 * MINUTE,
  trouble: 2 * MINUTE, // the own mailbox is away for this long before there's a warning. A server's update takes seconds
  torTrouble: 3 * MINUTE, // friends can't reach this device for this long before there's a warning. The first start of Tor takes a while
  patience: 90_000, // for "Try again": a new Tor needs a moment, and then the address has to get around
  drive: MINUTE, // between looks at how much is free on the drive
  fresh: 24 * 60 * MINUTE, // connected friends agree on new keys for letters when theirs are older
  renew: 25 * 24 * 60 * MINUTE, // a message that nobody has picked up is left again, before the server deletes it
};
const encode = (bytes) => Buffer.from(bytes).toString('base64url');
const pick = (list, index) => list[Math.min(index, list.length - 1)];
const about = (ms) => ms * (0.8 + Math.random() * 0.4); // so two friends don't always try at the same moment

const hasKeys = (entry) => Boolean(keyOfAddress(entry?.devices?.[0]?.address)) && ['gate', 'theirGate', 'friendship'].every((key) => fromBase64Url(entry.devices[0][key], 32));
const isNumber = (id) => Number.isSafeInteger(id) && id > ME;
const usable = (friend) => isNumber(friend?.id) && !friend.ended && hasKeys(friend);
/** Someone who was a friend. Their address stays, so the chat goes on if you become friends again. */
const isPast = (friend) => isNumber(friend?.id) && Number.isFinite(friend.ended) && friend.ended > 0 && Boolean(keyOfAddress(friend.devices?.[0]?.address));

/**
 * Your friends and the private chats with them. To the page, this looks like a server whose channels are the friends.
 *
 * `account` is the whole account file; everything about friends is in `account.private`, once there is something.
 * `folder` is where chats are stored. `tor` comes from builtin-tor.mjs, or is null when this copy has none. `places` are
 * your servers, which may offer mailboxes: see mailboxes.mjs.
 *
 * Whoever comes online first makes the own address reachable and only then tries all friends. So of two friends, the
 * later one always finds the other. Two devices can have more than one connection for a moment: the one with the
 * smaller address then closes the older ones.
 *
 * Whoever looks offline really is, for friends: this device can't be reached then and calls nobody, so no app can find out
 * more. Everything goes through the mailboxes, see hide() and "Looking offline" in SECURITY.md.
 *
 * When a friendship ends, the friend becomes a past one on both sides: the chat stays, and the keys too, so both can ask
 * to be friends again. When the chat is deleted or the person is blocked, only the keys stay, in
 * `account.private.parting`, until the other app knows that they no longer count. SECURITY.md describes it.
 *
 * The entry of a past friend has `ended` (when), `by: 'me'` if you did it, and what is going on: `tell` is what their app
 * has to hear ('end' or 'no'), `asking` your request, `asked` theirs, `declined` that they said no,
 * `lost` that your request can't arrive any more, and `since` how old the last news is. `blocked(address)` says who can't
 * become a friend, and `onAsk(id)` hears that someone wants to be friends again.
 *
 * `calls` gets what friends say about calls, see calls.mjs: hear(id, message), and parted(id, over) when the connection to one of
 * them has ended, or with `over` the friendship.
 */
export function createFriends({ account, save, onEvent, app, profile, folder, tor, places = null, mailboxes: mailboxOptions = {}, times: given = {}, publishing = {}, store: storeOptions = {}, blocked = () => false, onAsk = () => {}, calls = null }) {
  const times = { ...TIMES, ...given };
  const links = new Map(); // number -> link
  const past = new Map(); // number -> link to someone who was a friend, and whose chat is still here
  const partings = new Set(); // links to people whose chat is gone, and whose app doesn't know that the keys no longer count
  const farewells = new Set(); // chats that only wait until the last word has arrived
  const uploads = new Map(); // number -> { friend, id, size }
  const dialQueue = createQueue(4);
  let store = null;
  let problem = null; // why the chats can't be opened
  let own = null; // { address, torKey }
  let listener = null;
  let service = null; // this device's Tor address, while it can be reached
  let reachable = false;
  let publishWish = 0;
  let publishStop = null;
  let publishWork = Promise.resolve();
  let publishFailures = 0;
  let torFailures = 0;
  let torTimer = null;
  let publishTimer = null;
  let meeting = null; // the one-time code that the page shows
  const meetings = new Set(); // all that are open, also those for requests from servers
  let joining = null; // the friend's code that you've entered
  const joins = new Set(); // all that are being used
  let lastUpload = 0;
  let closed = false;
  let newsTimer = null;
  let saveTimer = null;
  let low = false; // whether the drive is almost full
  let told = null; // how much was free on it when the page last heard of it

  /** Whether you look offline. */
  const hidden = () => account.status === 'hidden';
  let gone = hidden(); // whether everything here is already set up for that

  const unreachable = createLasting(times.torTrouble, () => changed());
  function watchTor() {
    // With no friends, there is nobody who has to reach this device. Mailboxes only need Tor itself.
    if (!problem && torWanted() && (tor?.status().state !== 'ready' || (links.size && !reachable && !hidden()))) unreachable.start();
    else unreachable.stop();
  }
  const isLow = (free) => free !== null && free < (low ? 1.2 * GB : GB); // so it doesn't change back and forth
  // Other programs fill the drive too, and then nothing here changes by itself.
  const driveTimer = setInterval(() => {
    const free = store?.usage().free ?? null;
    if (isLow(free) !== low || (low && Math.abs(free - told) > 50 * MB)) changed();
    for (const link of partings) if (isOver(link.entry.at)) forgetKeys(link);
    for (const link of past.values()) if (giveUp(link.entry)) { void saveNow(); void publish(); changed(); }
  }, times.drive);
  driveTimer.unref?.();

  // ---- What the page gets ----

  const channelOf = (link) => {
    const newest = store.newest(link.id);
    return { id: link.id, name: link.entry.profile.name, topic: '', ...link.entry.ended && { ended: link.entry.ended }, ...store.chat(link.id), newest: newest && { ...newest, from: number(link.id, newest.from) } };
  };
  /** `status` is 'unknown' while you look offline: then you can't see them either. */
  const memberOf = ({ id, entry, current }) => ({ id, ...entry.profile, avatar: entry.profile.avatar ?? null, banner: entry.profile.banner ?? null, role: 'member', joined: entry.added, ...entry.ended && describePast(id, entry),
    ...current && current.status !== 'hidden' ? { online: true, status: readStatus(current.status) } : { online: false, status: hidden() && !entry.ended ? 'unknown' : null } });

  /** `again`: you can ask them without a new code. `mine`: it was you who ended it. `heard`: your request has arrived. */
  const describePast = (id, entry) => ({ ended: entry.ended, mine: entry.by === 'me', again: hasKeys(entry), asked: Boolean(entry.asked), asking: Boolean(entry.asking), heard: past.get(id)?.heard === true, declined: Boolean(entry.declined), lost: entry.lost === true, blocked: blocked(entry.devices[0].address)?.id ?? null, places: Array.isArray(entry.places) ? entry.places : [] });

  /** What the page shows of you in a call. */
  const ownFace = () => { const { color, design, avatar, banner } = profile.snapshot(); return { color, design, avatar, banner }; };

  function snapshot() {
    const list = [...links.values()];
    const all = [...list, ...past.values()]; // the past ones are only members and channels, and no friends
    const usage = store?.usage() ?? { used: 0, free: null, spare: 0 };
    low = isLow(usage.free);
    told = usage.free;
    const status = tor?.status() ?? { state: 'failed', progress: 0, problem: 'This copy of CaelisLux comes without Tor, and private chats need it.' };
    const volumesOf = (which) => Object.fromEntries(list.filter(({ entry }) => entry[which] !== undefined).map(({ id, entry }) => [id, entry[which]]));
    return { id: 'friends', name: 'Friends', state: 'online', you: ME, problem, former: [],
      members: [{ ...ownFace(), id: ME, name: profile.name || 'You', role: 'member', online: true }, ...all.map(memberOf)],
      channels: store ? all.map(channelOf) : [],
      volumes: volumesOf('volume'), screenVolumes: volumesOf('screenVolume'),
      friends: list.map(({ id, entry, device, trouble, current }) => ({ id, calls: current ? current.calls : null, statuses: !current || current.status !== null, edits: entry.edits !== false, checked: entry.checked === true, wordsAway: entry.wordsAway === true, trouble, waiting: store.waiting(id), held: store.heldCount(id), places: Array.isArray(entry.places) ? entry.places : [], mailbox: mailboxes.has(links.get(id)),
        words: safetyWords(fromBase64Url(device.friendship, 32), own.address, device.address) })), // not from the entry: it may just be losing its keys
      // Whoever looks offline doesn't want to be reached, so then Tor is all it takes.
      tor: { state: status.state, progress: status.progress, problem: status.problem, reachable: hidden() ? status.state === 'ready' : reachable, trouble: unreachable.on },
      space: { ...usage, limit: account.private?.limit ?? 2 * GB, choices: SPACE_CHOICES, low },
      code: meeting && { state: meeting.state, problem: meeting.problem ?? null, expires: meeting.expires ?? null, ...meeting.state === 'ready' && { text: codeText(meeting.secret), words: codeWords(meeting.secret) } },
      joining: joining?.state ?? null,
      ...mailboxes.snapshot() };
  }
  /** Several changes at once reach the page as one. */
  function changed() {
    if (closed) return;
    watchTor();
    newsTimer ??= setTimeout(() => { newsTimer = null; if (!closed) onEvent('friends', snapshot()); }, 20);
  }
  const tell = (kind, channel, more) => onEvent(kind, { server: 'friends', channel, ...more });
  function saveNow() {
    clearTimeout(saveTimer);
    saveTimer = null;
    return Promise.resolve(save()).catch(() => {}); // the next change tries again
  }
  const saveSoon = () => { saveTimer ??= setTimeout(saveNow, times.save); };

  /** The store says "me" and "friend"; the page wants numbers. */
  const number = (friend, who) => (who === 'me' ? ME : friend);
  const shown = (friend, { reply, ...message }) => ({ ...message, from: number(friend, message.from), ...reply && { reply: reply.from ? { ...reply, from: number(friend, reply.from) } : reply } });
  const pageOf = (friend, { messages, ...page }) => ({ ...page, messages: messages.map((message) => shown(friend, message)) });
  const tellChanged = (friend, id) => { const message = store.message(friend, id); if (message) tell('changed', friend, { message: shown(friend, message) }); };
  function tellRemovedFiles(list) {
    if (!list.length) return;
    for (const { friend, message } of list.slice(0, 100)) tellChanged(friend, message);
    onEvent('notice', { text: `Your space for private chats is used up, so CaelisLux removed ${list.length === 1 ? 'the oldest file' : `the ${list.length} oldest files`}. You can give it more space in the settings.` });
    changed();
  }

  // ---- Friends ----

  function makeLink(entry) {
    const [device] = entry.devices;
    const friendship = fromBase64Url(device.friendship, 32);
    return { id: entry.id, entry, device, chats: new Map(), current: null, dialing: null, timer: null, failures: 0, polls: 0, triedAt: 0, missing: false, trouble: null,
      incoming: connectionKeys(friendship, device.address, own.address), outgoing: connectionKeys(friendship, own.address, device.address) };
  }
  function addLink(entry) {
    const link = makeLink(entry);
    links.set(link.id, link);
    return link;
  }
  /** `last`: a chat that still has to say or hear the last word. */
  function dropLink(link, last = null) {
    mailboxes.drop(link);
    links.delete(link.id);
    calls?.parted(link.id, true);
    clearTimeout(link.timer);
    link.dialing?.abort();
    for (const chat of link.chats.keys()) if (chat !== last) chat.close();
    if (!last) return;
    farewells.add(last);
    setTimeout(() => { farewells.delete(last); last.close(); }, times.part + times.goodbye).unref?.();
  }
  function addPast(entry) {
    const link = hasKeys(entry) ? makeLink(entry) : { id: entry.id, entry, chats: new Map(), current: null };
    past.set(entry.id, link);
    return link;
  }
  function dropPast(link) {
    past.delete(link.id);
    clearTimeout(link.timer);
    link.dialing?.abort();
    for (const chat of link.chats.keys()) if (!farewells.has(chat)) chat.close();
  }
  function dropUploads(friend) { for (const [key, file] of uploads) if (file.friend === friend) uploads.delete(key); }
  /** Someone whose chat is here. For what only friends can do, there is find(). */
  const findChat = (id) => links.get(id) ?? past.get(id) ?? (() => { throw new FriendError('This friend is no longer in your list.', 'channel-unknown'); })();
  const find = (id) => { if (past.has(id)) throw new FriendError('You’re no longer friends.', 'ended'); return findChat(id); };

  const leads = (link) => own.address < link.device.address;

  /** A connection to a friend is there. Which side made it doesn't matter any more. */
  function attach(link, wire) {
    if (link.chats.size >= MOST_CONNECTIONS) return wire.close();
    const at = Date.now();
    const chat = createChat({ wire, store, friend: link.id, app, side: leads(link) ? 'first' : 'second', status: myStatus, mine: myProfile, picture: myPicture, on: {
      ready() {
        link.current = chat;
        if (link.entry.edits !== chat.edits) { link.entry.edits = chat.edits; saveSoon(); }
        link.trouble = null;
        clearTimeout(link.timer);
        if (leads(link)) for (const other of link.chats.keys()) if (other !== chat) other.close();
        mailboxes.connected(link, chat);
        changed();
      },
      message(message) { tell('message', link.id, { message: shown(link.id, message) }); changed(); },
      changed(id) { tellChanged(link.id, id); changed(); },
      removed(id) { tell('deleted', link.id, { message: id }); changed(); },
      typing() { if (account.typing !== false) tell('typing', link.id, { member: link.id }); },
      status: changed,
      progress: createTransferNews(link.id),
      removedFiles: tellRemovedFiles,
      noRoom({ uid }) { if (uid) onEvent('notice', { text: `There isn’t enough space for a file from ${link.entry.profile.name}. It comes later, once there is room.` }); },
      profile(value) {
        link.unproven = false; // only a friend's app sends one
        takeProfile(link, value);
      },
      mailboxes(message) { if (links.get(link.id) === link) mailboxes.hear(link, chat, message); },
      call(message) { if (links.get(link.id) === link && !hidden()) calls?.hear(link.id, message); },
      end(again) { endedBy(link, chat, again).catch((error) => { console.error(error); chat.close(); }); },
      ask() { if (links.get(link.id) === link) chat.say({ t: 'ask' }); }, // you never stopped being their friend
    } });
    link.chats.set(chat, at);
    void chat.run().then((reason) => {
      link.chats.delete(chat);
      if (link.current !== chat) { if (!link.current) lost(link, reason, at); return; }
      link.current = [...link.chats.keys()].findLast((other) => other.ready) ?? null;
      if (link.current) link.current.flush();
      else {
        calls?.parted(link.id, false);
        lost(link, reason, at);
      }
      changed();
    });
  }
  function lost(link, reason, at) {
    if (closed || links.get(link.id) !== link) return;
    if (['app-too-old', 'app-too-new'].includes(reason.code)) {
      link.trouble = reason.message;
      link.failures = times.retry.length;
      changed();
    } else if (Date.now() - at > times.settled) link.failures = 0;
    link.missing = false;
    later(link);
    mailboxes.parted(link);
  }

  // ---- The end of a friendship, and perhaps a new start ----

  const isOver = (at) => !(Math.abs(Date.now() - at) <= times.parting);
  /** Whether you have to reach someone who was a friend. */
  const hasNews = ({ entry }) => hasKeys(entry) && Boolean(entry.tell || entry.asking);
  /**
   * When to try next. Tor doesn't look for an address again for 15 minutes after it wasn't there, so sometimes only one of
   * the two can reach the other. So the one without news also knocks once, and whoever has asked fetches the answer.
   */
  function goOn(link) {
    if (link.chats.size) return;
    if (hasNews(link)) later(link, link.heard && !link.entry.tell ? about(pick(times.poll, link.polls++)) : undefined);
    else if (link.knock && hasKeys(link.entry)) later(link, about(times.knock));
  }

  /** The keys for someone who was a friend no longer count. Their address stays, for the case that you find each other again. */
  function dropKeys(entry) {
    if (entry.asking) entry.lost = true;
    for (const name of ['tell', 'asking', 'asked']) delete entry[name];
    entry.devices = [{ address: entry.devices[0].address }];
  }
  /** After a long time, nobody tries any more. Returns whether something has changed. */
  function giveUp(entry) {
    if (!hasKeys(entry) || !(entry.tell || entry.asking) || !isOver(entry.since)) return false;
    dropKeys(entry);
    return true;
  }
  /** Changes an entry and saves it, or leaves it as it was. */
  async function change(entry, work) {
    const before = { ...entry };
    work(entry);
    try { await save(); } catch (error) {
      for (const name of Object.keys(entry)) delete entry[name];
      Object.assign(entry, before);
      throw error;
    }
  }

  /** The friendship is over, and that is saved. `last`: a chat that still has to say or hear the last word. */
  function becomePast(link, last = null) {
    const { id, entry } = link;
    dropLink(link, last);
    const now = addPast(entry);
    now.knock = true;
    dropUploads(id);
    for (const message of store.end(id)) tellChanged(id, message);
    store.sweep(id, pictureIds(link));
    if (!hasKeys(entry)) void publish(); // without their key
    void mailboxes.sync();
    changed();
    return now;
  }

  /** A friend has removed you. They keep trying until they hear that it's saved here. `again`: both keep the keys. */
  async function endedBy(link, chat, again) {
    const { id, entry } = link;
    // If you're just adding each other again, that decides. If it fails, they tell it again.
    if (closed || links.get(id) !== link || !account.private.friends.includes(entry)) return chat.close();
    // With two connections at the same time, their request can still arrive on one after they've heard your no on the other.
    // If you've asked them by then, only this app takes you for friends again. So your request goes out once more.
    const repeat = again && link.unproven === true;
    try {
      await change(entry, () => {
        entry.ended = Date.now();
        delete entry.mailbox;
        delete entry.unsaid;
        if (repeat) entry.asking = entry.since = Date.now();
        if (!again) dropKeys(entry);
      });
    } catch { return chat.close(); }
    if (closed || links.get(id) !== link || !account.private.friends.includes(entry)) return chat.close();
    chat.say({ t: 'ended', again: true });
    const now = becomePast(link, chat);
    now.repeated = repeat; // only once for each click
    goOn(now);
  }

  /** Someone who was a friend is connected. */
  async function talk(link, wire) {
    const { entry } = link;
    if (link.chats.size >= MOST_CONNECTIONS || !entry.ended) return wire.close(); // or you're just becoming friends again
    clearTimeout(link.timer);
    link.chats.set(wire, Date.now());
    const outcome = await talkApart(wire, { app, side: leads(link) ? 'first' : 'second', timeoutMs: times.part, graceMs: times.goodbye,
      news: () => entry.tell ?? (entry.asking ? 'ask' : null), hear: (message, said) => hearPast(link, message, said) });
    link.chats.delete(wire);
    if (closed || past.get(link.id) !== link) return;
    if (outcome === 'friends') return friendsAgain(link);
    link.missing = outcome === 'old'; // they have to update first, so there is no hurry
    goOn(link);
  }
  async function hearPast(link, { t, again }, said) {
    const { entry } = link;
    if (closed || past.get(link.id) !== link || !entry.ended) return { done: true };
    const update = async (work) => {
      await change(entry, work);
      if (!hasKeys(entry)) void publish();
      changed();
    };
    if (t === 'asked') {
      if (!entry.asking) return { reply: { t: 'end', again: true } }; // taken back while it was on its way
      link.heard = true;
      changed();
      return { done: true };
    }
    if (t === 'ask') {
      if (said === 'no') return {}; // it's still the request that you've declined with that. Yours goes out with the next connection
      if (entry.asking) return { friends: true, reply: said === 'ask' ? null : { t: 'ask' } };
      if (entry.tell === 'no') return { reply: { t: 'no' } }; // the answer to the request that you've declined while they were away
      if (!entry.asked) {
        await update(() => { entry.asked = Date.now(); delete entry.tell; });
        if (!(Date.now() - link.notified < times.notify)) {
          link.notified = Date.now();
          onAsk(link.id);
        }
      }
      return { reply: { t: 'asked' } };
    }
    await update(() => {
      if (t === 'ended') delete entry.tell;
      else delete entry.asked; // 'end' also takes a request back
      if (t === 'no' && entry.asking) {
        delete entry.asking;
        entry.declined = true;
      }
      if (t !== 'no' && again !== true) dropKeys(entry);
    });
    return t === 'ended' ? { done: true } : { reply: { t: 'ended', again: true }, done: t === 'no' };
  }
  /** Something for someone who was a friend. It goes out at once, or when they're there. */
  async function sendPast(link, work) {
    await change(link.entry, (entry) => {
      for (const name of ['tell', 'asking', 'asked', 'declined', 'lost']) delete entry[name];
      work(entry);
      entry.since = Date.now();
    });
    link.heard = link.repeated = false;
    link.polls = 0;
    link.missing = false;
    link.failures = 0;
    changed();
    if (past.get(link.id) === link && !link.chats.size) later(link, 0);
  }
  const findPast = (id) => past.get(id) ?? (() => { throw new FriendError('This chat is no longer there.', 'channel-unknown'); })();

  const notPast = (entry) => { for (const name of ['ended', 'by', 'tell', 'asking', 'asked', 'declined', 'lost', 'since']) delete entry[name]; };
  /** Both want it. The chat goes on with the same keys, so the safety words stay the same too. */
  async function friendsAgain(link) {
    const { id, entry } = link;
    try { await change(entry, notPast); } catch { return later(link); }
    if (closed || past.get(id) !== link) return;
    dropPast(link);
    const next = addLink(entry);
    next.unproven = !link.repeated;
    later(next, Math.random() * times.spread);
    void mailboxes.sync();
    onEvent('befriended', { friend: id, name: entry.profile.name, quiet: true, again: true });
    changed();
  }

  /** Tells a friend who is connected that it's over and that the keys no longer count. A promise of their answer, or null if there is none. */
  const finish = ({ id, current }) => (links.has(id) && current?.part({ timeoutMs: times.part, graceMs: times.goodbye })) || null;
  /** The keys for someone no longer count. `last`: the chat that tells it right now, if that's possible. */
  function sayGoodbyeTo(entry, last = null) {
    const link = makeLink(entry);
    partings.add(link);
    for (const oldest of [...partings].slice(0, -MOST_PARTINGS)) forgetKeys(oldest);
    void Promise.resolve(last).then((answer) => {
      if (closed || !partings.has(link)) return;
      if (answer) forgetKeys(link);
      else if (!link.chats.size) later(link);
    });
  }
  /** Someone whose keys no longer count is connected. The only thing their app hears is that. */
  async function sayGoodbye(link, wire) {
    if (link.chats.size >= MOST_CONNECTIONS) return wire.close();
    clearTimeout(link.timer);
    link.chats.set(wire, Date.now());
    const outcome = await sayEnd(wire, { app, side: leads(link) ? 'first' : 'second', timeoutMs: times.part, graceMs: times.goodbye });
    link.chats.delete(wire);
    if (closed || !partings.has(link)) return;
    if (outcome === 'told') return forgetKeys(link);
    link.missing = outcome === 'old'; // they have to update first, so there is no hurry
    if (!link.chats.size) later(link);
  }
  /** Their app knows, or never will. */
  function forgetKeys(link) {
    if (!partings.delete(link)) return;
    clearTimeout(link.timer);
    link.dialing?.abort();
    for (const chat of link.chats.keys()) chat.close();
    account.private.parting = account.private.parting.filter((entry) => entry !== link.entry);
    void saveNow();
    void publish(); // without their key
  }
  /** Moves the keys of a friend, or of someone who was one, to those that no longer count. `work` changes the list of friends. */
  async function endKeys({ entry }, work) {
    const data = account.private;
    const before = data.friends;
    const own = { ...entry };
    const parting = hasKeys(entry) ? { at: Date.now(), devices: [entry.devices[0]] } : null;
    const others = data.parting ?? [];
    data.parting = parting ? [...others, parting] : others;
    work(data);
    try { await save(); } catch (error) {
      data.friends = before;
      data.parting = data.parting.filter((other) => other !== parting);
      for (const name of Object.keys(entry)) delete entry[name];
      Object.assign(entry, own);
      saveSoon();
      throw error;
    }
    return parting;
  }

  /** News about a file on its way, but not more often than the eye can follow. */
  function createTransferNews(channel) {
    let last = 0;
    return ({ message, file, done, total }) => {
      if (done < total && Date.now() - last < 150) return;
      last = Date.now();
      tell('transfer', channel, { message, file, done, total });
    };
  }

  // ---- Mailboxes ----

  const mailboxes = createMailboxes({ hidden, data: () => account.private, store: () => store, links, own: () => own, socks: () => tor?.where()?.socks ?? null, torReady, places, app, times, save, saveSoon, changed, ...mailboxOptions, on: {
    message(link, message) { tell('message', link.id, { message: shown(link.id, message) }); },
    changed(link, id) { tellChanged(link.id, id); },
    removed(link, id) { tell('deleted', link.id, { message: id }); },
    progress(link, news) { (link.progress ??= createTransferNews(link.id))(news); },
    removedFiles: tellRemovedFiles,
  } });

  // ---- Profiles ----

  const myStatus = () => account.status ?? 'online';

  function myProfile() {
    const { name, bio, color, design, avatar, banner } = profile.snapshot();
    const picture = (id) => id && { id, size: profile.bytes(id).length };
    return { name, bio, color, design, avatar: picture(avatar), banner: picture(banner) };
  }
  const myPicture = (id) => (PICTURES.some((part) => profile[part] === id) ? profile.bytes(id) : null);

  /** Called when a friend's profile comes, and again when one of its pictures is there. Until then, the old one stays. */
  function takeProfile(link, value) {
    const before = link.entry.profile;
    const next = { name: value.name, bio: value.bio, color: value.color, design: value.design };
    for (const part of PICTURES) {
      const id = value[part]?.id ?? null;
      if (id && id !== before[part] && !store.has(link.id, id)) next[part] = before[part] ?? null;
      else next[part] = id === null || id === before[part] || inspectPicture(store.bytes(link.id, id), PICTURE_LIMITS[part]) ? id : null;
    }
    if (JSON.stringify(next) === JSON.stringify(before)) return;
    link.entry.profile = next;
    const old = PICTURES.map((part) => before[part]).filter((id) => id && !PICTURES.some((part) => next[part] === id));
    if (old.length) store.letGo(link.id, old, pictureIds(link));
    saveSoon();
    changed();
  }
  const pictureIds = (link) => PICTURES.map((part) => link.entry.profile[part]).filter(Boolean);

  // ---- Tor ----

  const torWanted = () => !closed && (links.size > 0 || mailboxes.needsTor() || meetings.size > 0 || joins.size > 0);
  const torNeeded = () => torWanted() || (!closed && everyone().length > 0);

  function onTor({ state }) {
    changed();
    if (state === 'ready') {
      torFailures = 0;
      publishFailures = 0;
      void publish();
      mailboxes.start();
    } else if (state === 'failed') {
      reachable = false;
      clearTimeout(torTimer);
      torTimer = setTimeout(() => { if (torNeeded()) void tor.start(); }, about(pick(times.tor, torFailures++)));
      torTimer.unref?.();
    }
  }
  function startTor() {
    if (!tor || closed) return;
    clearTimeout(torTimer);
    if (['stopped', 'failed'].includes(tor.status().state)) void tor.start();
  }
  /** Resolves with where Tor listens. */
  function torReady(signal) {
    if (!tor) return Promise.reject(new FriendError('This copy of CaelisLux comes without Tor, and private chats need it.', 'tor'));
    startTor();
    return new Promise((resolve, reject) => {
      const finish = (done, value) => { stop(); signal.removeEventListener('abort', aborted); done(value); };
      const aborted = () => finish(reject, new FriendError('Cancelled.', 'cancelled'));
      const look = ({ state, problem: reason }) => {
        if (state === 'ready') finish(resolve, tor.where());
        else if (state === 'failed') finish(reject, new FriendError(reason, 'tor'));
      };
      const stop = tor.onChange(look);
      signal.addEventListener('abort', aborted);
      if (signal.aborted) aborted();
      else look(tor.status());
    });
  }

  /** All who may reach this device: friends, those who were and can ask again, and those who still have to hear that they can't. */
  const everyone = () => [...links.values(), ...[...past.values()].filter(({ entry }) => hasKeys(entry)), ...partings];
  const isPastLink = (link) => past.get(link.id) === link && hasKeys(link.entry);
  const isHere = (link) => !closed && (links.get(link.id) === link || isPastLink(link) || partings.has(link));

  /** Makes this device reachable for exactly those people, or for nobody while you look offline. Open connections aren't touched. */
  function publish() {
    const wish = ++publishWish;
    publishStop?.abort();
    clearTimeout(publishTimer);
    publishTimer = null;
    publishWork = publishWork.then(async () => {
      if (wish !== publishWish || closed) return;
      reachable = false;
      const old = service;
      service = null;
      await old?.close();
      const where = tor?.where();
      if (wish !== publishWish || closed || !where || !everyone().length || hidden()) return changed();
      changed();
      const stop = publishStop = new AbortController();
      try {
        listener ??= await listenForFriends({ find: (identity) => { const link = everyone().find(({ incoming }) => incoming.identity === identity); return link ? { psk: link.incoming.psk, link } : null; },
          onWire: (wire, { link }) => welcome(link, wire) });
        const mine = await createOnionService({ ...where, virtualPort: CHAT_PORT, localPort: listener.port, key: own.torKey, clientAuth: gates(), signal: stop.signal, ...publishing });
        if (wish !== publishWish || closed) return void await mine.close();
        service = mine;
        void mine.closed.then(() => { if (service === mine) { service = null; publishLater(); } });
        reachable = true;
        publishFailures = 0;
        changed();
        for (const link of past.values()) link.knock = true;
        for (const link of everyone()) if (!link.current) later(link, Math.random() * times.spread);
      } catch (error) {
        if (wish !== publishWish || closed || error.code === 'aborted') return;
        publishLater();
      }
    }).catch((error) => { console.error(error); });
    return publishWork;
  }
  function publishLater() {
    reachable = false;
    changed();
    if (closed || !tor?.where()) return; // onTor() does it
    publishTimer = setTimeout(() => void publish(), about(pick(times.tor, publishFailures++)));
    publishTimer.unref?.();
  }
  const gates = () => everyone().map(({ device }) => gateName(Buffer.from(device.theirGate, 'base64url')));

  /** You look offline from now on. For friends, it's the same as closing the app. */
  function hide() {
    gone = true;
    for (const link of everyone()) {
      clearTimeout(link.timer);
      link.dialing?.abort();
      for (const chat of link.chats.keys()) chat.close();
    }
    void publish(); // takes the address down
    mailboxes.wakeAll();
  }
  /** You're there again. Once the address is, publish() calls everyone. */
  function appear() {
    gone = false;
    void publish();
    mailboxes.wakeAll(); // what arrived meanwhile can be confirmed now
  }
  /**
   * A new friend while you look offline: both apps need this one connection for the keys and the mailboxes, and then it ends.
   * If it ended too early, their messages would wait until you no longer look offline. `waited`: they may have been told just
   * now, and closing would cut that off, so it stays once more.
   */
  function acquaint(link, end = Date.now() + times.acquaintMost, waited = false) {
    setTimeout(() => {
      if (closed || !hidden() || !link.chats.size) return;
      const ready = mailboxes.canReachMe(link);
      if (Date.now() < end && (!ready || waited)) return acquaint(link, end, !ready);
      for (const chat of link.chats.keys()) chat.close();
    }, times.acquaint).unref?.();
  }

  function welcome(link, wire) {
    if (!isHere(link) || hidden()) wire.close();
    else if (partings.has(link)) void sayGoodbye(link, wire);
    else if (isPastLink(link)) talk(link, wire).catch(console.error);
    else attach(link, wire);
  }

  /** Tries a friend again after a while. */
  function later(link, delay = about(link.missing ? times.notFound : pick(times.retry, link.failures++))) {
    clearTimeout(link.timer);
    link.timer = setTimeout(() => void dialQueue(() => dial(link)), delay);
    link.timer.unref?.();
  }
  async function dial(link) {
    // The own address comes first: see above. Once it's there, publish() tries everyone.
    if (!isHere(link) || link.current || link.dialing || !reachable || hidden()) return;
    if (links.get(link.id) !== link) {
      // Whoever was a friend may have asked while this device was offline. Their Tor doesn't look again for a while, so this one does, once.
      if (link.chats.size || !(partings.has(link) || hasNews(link) || link.knock)) return;
      link.knock = false;
    }
    const stop = link.dialing = new AbortController();
    link.triedAt = Date.now();
    try {
      const { control, socks, readCookie } = tor.where();
      await addClientAuth({ control, readCookie, address: link.device.address, privateKey: Buffer.from(link.device.gate, 'base64url') });
      const wire = await secure(await socksConnect({ socks, host: link.device.address, port: CHAT_PORT, signal: stop.signal, timeout: times.dial }), link.outgoing);
      welcome(link, wire);
    } catch (error) {
      if (!isHere(link) || link.current || hidden()) return;
      // Their device doesn't let you in any more, so they aren't waiting for you either.
      if (NO_KEY.includes(error.code)) {
        if (partings.has(link)) return forgetKeys(link);
        if (isPastLink(link)) {
          await change(link.entry, dropKeys).catch(() => {});
          changed();
          return hasKeys(link.entry) ? later(link) : void publish();
        }
      }
      link.missing = error.code === NOT_FOUND || NO_KEY.includes(error.code);
      later(link);
    } finally { link.dialing = null; }
  }

  // ---- Making friends ----

  async function prepare() {
    if (links.size >= PRIVATE_LIMITS.friends) throw new FriendError(`You can have up to ${PRIVATE_LIMITS.friends} friends.`);
    await prepareKeys();
  }
  async function prepareKeys() {
    if (problem) throw new FriendError(problem);
    if (!profile.name) throw new RefusedError('name-not-allowed');
    if (account.private) return;
    account.private = { key: encode(randomBytes(32)), seed: encode(randomBytes(32)), next: ME + 1, limit: 2 * GB, friends: [] };
    try { open(); await save(); } catch (error) {
      if (!store) delete account.private;
      throw error;
    }
  }

  const explain = (error) => {
    if (error instanceof FriendError || error instanceof RefusedError || error instanceof CodeError || error instanceof ChatStoreError) return error;
    if (error.code === NOT_FOUND) return new FriendError('This code wasn’t found. It may have been used already, or it’s too old. Ask your friend for a new one.', 'code-unknown');
    if (['app-too-old', 'app-too-new'].includes(error.code)) return new FriendError(error.message, error.code);
    if (error.code === 'aborted') return new FriendError('Cancelled.', 'cancelled');
    if (error instanceof WireError || error instanceof TorError) return new FriendError('The connection broke off. Ask your friend for a new code and try again.', 'lost');
    return error; // the account file couldn't be saved, or something unexpected
  };

  /**
   * Both are connected with the key from the code. Afterwards, the same connection is the chat. `place` is { server, member }
   * for someone you know from there.
   */
  async function befriend(wire, side, onCard, place = null) {
    const cards = await exchangeCards(wire, { side, app, name: profile.name, seed: Buffer.from(account.private.seed, 'base64url'), onCard });
    const device = { address: cards.address, gate: encode(cards.gate), theirGate: encode(cards.theirGate), friendship: encode(cards.friendship) };
    const no = blocked(cards.address);
    if (no) throw new FriendError(`You’ve blocked ${no.name || cards.name}. To be friends again, unblock them first. You find them in the settings under “Private chats”.`, 'blocked');
    // Adding someone again keeps the chat with them. Their card is signed, so it's really the same device.
    const known = [...links.values(), ...past.values()].find(({ entry: { devices: [{ address }] } }) => address === cards.address);
    const entry = known ? { ...known.entry, checked: false, devices: [device] }
      : { id: account.private.next++, added: Date.now(), checked: false, profile: { name: cards.name, bio: '', color: null, design: null, avatar: null, banner: null }, devices: [device] };
    delete entry.mailbox; // they tell it again, with the new keys
    delete entry.unsaid;
    delete entry.wordsAway; // new keys, so new words
    notPast(entry);
    if (place) entry.places = [...(known?.entry.places ?? []).filter(({ server }) => server !== place.server), place];
    const before = account.private.friends;
    account.private.friends = [...before.filter(({ id }) => id !== entry.id), entry];
    try {
      await save();
      await confirmKept(wire);
    } catch (error) {
      account.private.friends = account.private.friends.filter((other) => other !== entry).concat(known ? [known.entry] : []);
      saveSoon();
      throw error;
    }
    for (const link of partings) if (link.device.address === cards.address) forgetKeys(link);
    if (known) {
      if (past.has(known.id)) dropPast(known); else dropLink(known);
      store.forgetAgreements(known.id);
      for (const id of store.letGoOfHeld(known.id)) tellChanged(known.id, id);
    }
    const link = addLink(entry);
    attach(link, wire);
    if (hidden()) acquaint(link);
    void publish(); // with the new friend's key
    void mailboxes.sync();
    changed();
    return link;
  }

  function endMeeting(current, next = null) {
    current.stop.abort();
    clearTimeout(current.timer);
    current.server?.close();
    void current.service?.close();
    current.secret.fill(0);
    meetings.delete(current);
    current.onEnd?.(next);
    if (meeting === current) meeting = next && { ...next, secret: Buffer.alloc(16), stop: new AbortController() };
    changed();
  }

  async function openMeeting(current) {
    try {
      const where = await torReady(current.stop.signal);
      const point = meetingPoint(current.secret);
      current.server = await listenForFriends({ find: (identity) => (identity === point.identity && !current.used ? point : null), onWire: (wire) => void meet(current, wire) });
      if (current.stop.signal.aborted) return current.server.close();
      current.service = await createOnionService({ ...where, virtualPort: CODE_PORT, localPort: current.server.port, key: point.torKey, signal: current.stop.signal, ...publishing });
      if (current.stop.signal.aborted) return void current.service.close();
      void current.service.closed.then(() => { if (meetings.has(current) && !current.used) endMeeting(current, { state: 'failed', problem: 'Tor ended. Make a new code.' }); });
      const time = current.place ? times.offer : times.code;
      Object.assign(current, { state: 'ready', expires: Date.now() + time });
      current.timer = setTimeout(() => { if (!current.used) endMeeting(current, { state: 'failed', problem: current.place ? 'You didn’t find each other in time.' : 'The code has expired. Make a new one.' }); }, time);
      current.timer.unref?.();
      changed();
      await current.onReady?.();
    } catch (error) {
      if (!meetings.has(current) || current.stop.signal.aborted) return;
      const known = [FriendError, TorError, RefusedError, SessionError].some((kind) => error instanceof kind);
      if (!known) console.error(error);
      endMeeting(current, { state: 'failed', problem: known ? error.message : 'The code couldn’t be made. Try again.' });
    }
  }
  /** Someone knows the code. It counts as used once the cards are shown, whatever happens then. */
  async function meet(current, wire) {
    if (current.busy || !meetings.has(current)) return wire.close();
    current.busy = true;
    const close = () => wire.close();
    current.stop.signal.addEventListener('abort', close);
    try {
      const link = await befriend(wire, 'maker', () => { current.used = true; current.state = 'meeting'; changed(); }, current.place);
      current.stop.signal.removeEventListener('abort', close); // from here on, the connection is the chat
      current.onFriend?.(link.id);
      endMeeting(current);
      if (!current.place) onEvent('befriended', { friend: link.id, name: link.entry.profile.name });
    } catch (error) {
      wire.close();
      current.stop.signal.removeEventListener('abort', close);
      current.busy = false;
      if (!meetings.has(current)) return; // it was stopped
      if (current.used) endMeeting(current, { state: 'failed', problem: ['app-too-old', 'app-too-new', 'blocked'].includes(error.code) ? error.message : current.place ? 'The connection broke off.' : 'Someone used the code, but the connection broke off. Make a new one and try again.' });
      else if (['app-too-old', 'app-too-new'].includes(error.code)) endMeeting(current, { state: 'failed', problem: error.message });
    }
  }

  /** Uses a code: `current` is { state, stop }, and the state says how far it is. Gives the new friend's number. */
  async function join(secret, current, place = null) {
    const { stop } = current;
    joins.add(current);
    changed();
    try {
      const { socks } = await torReady(stop.signal);
      const point = meetingPoint(secret);
      for (let tries = 1; ; tries++) {
        let wire = null;
        let used = false; // once the cards are shown, the code can't be used again
        const close = () => wire?.close();
        stop.signal.addEventListener('abort', close);
        try {
          current.state = 'connecting';
          changed();
          // Tor sometimes gets stuck on its way. A new attempt takes another one, so it helps more than waiting.
          wire = await secure(await socksConnect({ socks, host: point.address, port: CODE_PORT, signal: stop.signal, timeout: times.meet }), point);
          if (stop.signal.aborted) throw new FriendError('Cancelled.', 'cancelled');
          current.state = 'meeting';
          changed();
          return (await befriend(wire, 'guest', () => { used = true; }, place)).id;
        } catch (error) {
          wire?.close();
          const lost = error instanceof TorError || (error instanceof WireError && ['closed', 'timeout'].includes(error.code));
          if (!lost || used || tries >= 5 || stop.signal.aborted || error.code === NOT_FOUND) throw error;
          await new Promise((resolve) => setTimeout(resolve, times.retry[0] / 5));
        } finally {
          stop.signal.removeEventListener('abort', close); // from here on, the connection is the chat
        }
      }
    } catch (error) {
      if (stop.signal.aborted) throw new FriendError('Cancelled.', 'cancelled');
      if (place && (error instanceof WireError || error instanceof TorError) && !error.code?.startsWith?.('app-too')) throw new FriendError('You didn’t find each other.', 'lost');
      throw explain(error);
    } finally {
      joins.delete(current);
      secret.fill(0);
      changed();
    }
  }
  /** An AbortController that also ends when `signal` does. */
  function stopWith(signal) {
    const stop = new AbortController();
    if (signal.aborted) stop.abort();
    signal.addEventListener('abort', () => stop.abort(), { once: true });
    return stop;
  }

  // ---- Start and end ----

  function open() {
    const data = account.private;
    own = onionFromSeed(Buffer.from(data.seed, 'base64url'));
    data.limit = Number.isSafeInteger(data.limit) && data.limit > 0 ? data.limit : 2 * GB;
    store = openChatStore({ folder: path.join(folder, chatFolder(data.key)), key: Buffer.from(data.key, 'base64url'), limit: () => data.limit, ...storeOptions });
    if (!readMailbox({ ...data.mailbox, server: data.mailbox?.server, key: data.mailbox?.secret }) || !Array.isArray(data.mailbox.accesses)) data.mailbox = null;
    data.leaving = (Array.isArray(data.leaving) ? data.leaving : []).filter((old) => readMailbox({ ...old, key: old?.secret }));
    for (const entry of data.friends.filter(usable)) {
      if (!readMailbox({ ...entry.mailbox })) delete entry.mailbox;
      addLink(entry);
    }
    for (const entry of data.friends.filter(isPast)) {
      delete entry.refused; // 0.16.0 declined further requests for a day
      giveUp(entry);
      addPast(entry);
    }
    const added = new Set(everyone().map(({ device }) => device.address)); // Tor keeps one key for each address
    data.parting = (Array.isArray(data.parting) ? data.parting : []).filter((entry) => hasKeys(entry) && !isOver(entry.at) && !added.has(entry.devices[0].address));
    for (const entry of data.parting) partings.add(makeLink(entry));
    data.next = Math.max(ME + 1, Number.isSafeInteger(data.next) ? data.next : 0, ...data.friends.map(({ id }) => (Number.isSafeInteger(id) ? id + 1 : 0)));
    for (const link of [...links.values(), ...past.values()]) store.sweep(link.id, pictureIds(link));
  }

  const stopListening = tor?.onChange(onTor);
  if (account.private) {
    try {
      if (!fromBase64Url(account.private.key, 32) || !fromBase64Url(account.private.seed, 32) || !Array.isArray(account.private.friends)) throw new ChatStoreError('The part of your account file with your friends is damaged.');
      open();
      if (torNeeded()) startTor();
      watchTor();
    } catch (error) {
      problem = error instanceof ChatStoreError ? error.message : 'Your private chats can’t be opened.';
      if (!(error instanceof ChatStoreError)) console.error(error);
      for (const list of [links, past, partings]) list.clear();
      store = null;
    }
  }

  return {
    snapshot,

    // ---- The same as for a server ----

    async open(channel) { findChat(channel); return this.older(channel, null); },
    async older(channel, before) {
      findChat(channel);
      return pageOf(channel, store.page(channel, before, PAGE));
    },
    /** Saves the message, and sends it at once or when the friend is there. `nonce` becomes its number everywhere. */
    async send(channel, nonce, words, { files = [], reply = null } = {}) {
      const link = find(channel);
      const text = words === '' && files.length ? '' : cleanMessage(words);
      if (text === null || !isUid(nonce)) throw new RefusedError('message-not-allowed');
      if (files.length > FILE_LIMITS.perMessage) throw new RefusedError('too-many-files');
      if (store.waiting(channel) >= MAX_WAITING) throw new FriendError('Too many messages are waiting for this friend already.');
      const list = files.map(({ upload, name }) => {
        const file = uploads.get(upload);
        if (file?.friend !== channel) throw new RefusedError('upload-unknown');
        return { id: file.id, size: file.size, name };
      });
      const quoted = reply === null ? null : store.message(channel, reply);
      if (quoted?.call) throw new RefusedError('not-understood'); // the friend's device doesn't know it
      const { message, added } = store.add(channel, { uid: nonce, at: Date.now(), text, reply: quoted?.uid ?? null, files: list }, { mine: true });
      if (!message) throw new RefusedError('message-unknown');
      for (const { upload } of files) uploads.delete(upload);
      const result = shown(channel, message);
      store.markRead(channel, message.id);
      if (added) tell('message', channel, { message: result, nonce });
      link.current?.flush();
      mailboxes.wake(link);
      changed();
      return { message: result };
    },
    /** Changes the text of one of your messages. The friend's device hears of it like of one that you've deleted. */
    async edit(channel, id, words) {
      const link = find(channel);
      const before = store.message(channel, id);
      if (!before) throw new RefusedError('message-unknown');
      if (before.from !== 'me' || before.call || ['refused', 'unsent', 'cut'].includes(before.state)) throw new RefusedError('not-yours');
      const text = words === '' && before.files ? '' : cleanMessage(words);
      if (text === null) throw new RefusedError('message-not-allowed');
      // One that has never left this device simply goes out with its new text.
      const told = before.state !== 'waiting' || [...link.chats.keys()].some((chat) => chat.hasSent(id));
      const message = shown(channel, store.edit(channel, id, text, { told }));
      tell('changed', channel, { message });
      link.current?.flush();
      mailboxes.wake(link);
      changed();
      return { message };
    },
    async around(channel, message) { findChat(channel); return pageOf(channel, store.pageFrom(channel, { around: message }, PAGE)); },
    async newer(channel, after) { findChat(channel); return pageOf(channel, store.pageFrom(channel, { after }, PAGE)); },
    /** The same as for a server: { found: [{ channel, message }], next }. `channel` is one chat, or null for all of them. */
    async search(words, { channel = null, before = null } = {}) {
      if (channel !== null) findChat(channel);
      const fits = createFinder(words);
      if (!fits) throw new RefusedError('not-understood');
      const found = [];
      let next = before;
      for (let step = 0; step < 25; step++) {
        const part = store.search(channel, fits, { before: next, most: 25 - found.length });
        for (const { friend, message } of part.messages) if (links.has(friend) || past.has(friend)) found.push({ channel: friend, message: shown(friend, message) });
        next = part.next;
        if (next === null || found.length >= 25) break;
        await new Promise((resolve) => setImmediate(resolve)); // everything else goes on meanwhile
        if (closed) break;
      }
      return { found, next };
    },
    async read(channel, message) { findChat(channel); store.markRead(channel, message); changed(); return {}; },
    /** Deletes a message here. One of your own also goes on the friend's device, once it hears about it. */
    async remove(channel, message) {
      const link = findChat(channel);
      const isFriend = links.has(channel);
      if (isFriend) mailboxes.takeBack(link, message);
      if (store.remove(channel, message) === null) throw new RefusedError('message-unknown');
      if (isFriend) {
        mailboxes.wake(link);
        for (const chat of link.chats.keys()) chat.dropLost();
        link.current?.flush();
      }
      tell('deleted', channel, { message });
      changed();
      return {};
    },
    async upload(bytes, { onProgress = () => {}, channel } = {}) {
      find(channel);
      if (!bytes.length) throw new RefusedError('file-unknown');
      const { id, size, removed } = store.keep(channel, bytes);
      tellRemovedFiles(removed);
      onProgress(size, size);
      uploads.set(++lastUpload, { friend: channel, id, size });
      return lastUpload;
    },
    /** The bytes of a file in one of the chats, or of a friend's or your own profile picture. */
    async download(file) {
      const mine = profile.bytes(file);
      if (mine) return mine;
      for (const id of [...links.keys(), ...past.keys()]) {
        const bytes = store.bytes(id, file);
        if (bytes) return bytes;
      }
      throw new RefusedError('file-unknown');
    },
    async ask(op, data) {
      if (op === 'typing') find(data.channel).current?.typing();
      else if (op === 'file.cancel') {
        const file = uploads.get(data.upload);
        uploads.delete(data.upload);
        if (file && links.has(file.friend)) store.letGo(file.friend, [file.id], pictureIds(links.get(file.friend)));
      } else throw new RefusedError('not-understood');
      return {};
    },

    // ---- Only for friends ----

    /** Starts to make a one-time code. The news say when it's ready. */
    async makeCode() {
      await prepare();
      if (meeting && meeting.state !== 'failed') return {};
      const current = meeting = { state: 'preparing', secret: newCode(), stop: new AbortController(), busy: false, used: false };
      meetings.add(current);
      changed();
      void openMeeting(current);
      return {};
    },
    async cancelCode() { if (meeting) endMeeting(meeting); return {}; },
    /** Uses a friend's code. Resolves with their number when both have saved each other. */
    async useCode(code) {
      const secret = parseCode(code);
      if (meeting && meeting.secret.equals(secret)) throw new CodeError('This is your own code. Give it to your friend, who enters it in their CaelisLux.');
      if (joining) throw new FriendError('CaelisLux is already adding a friend. Wait a moment.');
      await prepare();
      joining = { state: 'starting', stop: new AbortController() };
      try { return { friend: await join(secret, joining) }; } finally { joining = null; changed(); }
    },

    // ---- For requests.mjs: the same without the page, for someone from a server ----

    prepare,
    /** Tor needs a while to start, so it does that while you wait for an answer. */
    startTor,
    refresh: changed,
    usable: () => Boolean(tor) && !problem,
    nameOf: (id) => links.get(id)?.entry.profile.name ?? 'Your friend',
    /** Makes a code for the member at `place` and gives it to `onReady`. Resolves with the friend's number once they used it. */
    async offer({ place, signal, onReady }) {
      await prepare();
      return new Promise((resolve, reject) => {
        const current = { state: 'preparing', secret: newCode(), stop: stopWith(signal), busy: false, used: false, place, onFriend: resolve,
          onReady: () => onReady(current.secret), onEnd: (next) => reject(next ? new FriendError(next.problem) : new FriendError('Cancelled.', 'cancelled')) };
        meetings.add(current);
        current.stop.signal.addEventListener('abort', () => { if (meetings.has(current)) endMeeting(current); });
        void openMeeting(current);
      });
    },
    /** Uses the code that came back for your request. */
    async accept(secret, { place, signal }) {
      await prepare();
      return join(secret, { state: 'starting', stop: stopWith(signal) }, place);
    },

    // ---- For calls.mjs ----

    /** Why you can't call someone right now, as an error, or null. */
    whyNoCall(id) {
      const { entry: { profile: { name } }, current } = find(id);
      if (hidden()) return new FriendError('You look offline. To call someone, choose another status first.', 'hidden');
      if (!current?.ready) return new FriendError(`${name} is offline. You can call once you’re both online.`, 'offline');
      return current.calls ? null : new FriendError(`${name}’s CaelisLux is too old for calls. They need to update it first.`, 'app-too-old');
    },
    /** Tells a friend's app something about a call. False: they aren't there. */
    tellCall(id, message) {
      const { current } = links.get(id) ?? {};
      if (!current?.ready || !current.calls) return false;
      current.say({ ...message, t: 'call' });
      return true;
    },
    /** Puts a call into the chat, see note() in store.mjs. `missed`: you should see that it's new. */
    noteCall(id, call, { mine, missed }) {
      if (!links.has(id) && !past.has(id)) return;
      const { unread } = store.chat(id);
      const message = store.note(id, call, { mine });
      if (!missed && !unread) store.markRead(id, message.id);
      tell('message', id, { message: shown(id, message) });
      changed();
    },
    /** How loud you hear a friend in calls, or the sound of their screen, in percent. */
    setVolume(id, volume, { isScreen = false } = {}) {
      const { entry } = find(id);
      const which = isScreen ? 'screenVolume' : 'volume';
      if (volume === 100) delete entry[which];
      else entry[which] = volume;
      saveSoon();
      changed();
    },

    async cancelJoining() { joining?.stop.abort(); return {}; },
    /** The card with the safety words doesn't come again. That isn't the same as having compared them. */
    async putWordsAway(id) {
      find(id).entry.wordsAway = true;
      await save();
      changed();
      return {};
    },
    async setChecked(id, checked) {
      find(id).entry.checked = checked;
      await save();
      changed();
      return {};
    },
    /** You're no longer friends. The chat stays to read, and both of you can ask to be friends again. Their app hears of it now, or when both of you are online. */
    async removeFriend(id) {
      const link = find(id);
      const { entry } = link;
      await change(entry, () => {
        Object.assign(entry, { ended: Date.now(), by: 'me', tell: 'end', since: Date.now() });
        delete entry.mailbox;
        delete entry.unsaid;
      });
      if (closed || links.get(id) !== link) return {};
      const last = link.current;
      const answer = last?.part({ again: true, timeoutMs: times.part, graceMs: times.goodbye }) ?? null;
      const now = becomePast(link, answer && last);
      if (!answer) { later(now, times.spread); return {}; }
      now.chats.set(last, Date.now()); // so there's no second connection meanwhile
      void answer.then(async (message) => {
        now.chats.delete(last);
        if (closed || past.get(id) !== now) return;
        // Whatever you've done since then counts more.
        if (message && entry.tell === 'end') await change(entry, () => { delete entry.tell; if (message.again !== true) dropKeys(entry); }).catch(() => {});
        if (!hasKeys(entry)) void publish();
        goOn(now);
        changed();
      });
      return {};
    },
    /** Asks someone who was a friend to be one again, or accepts when they have asked. */
    async askAgain(id) {
      const link = findPast(id);
      if (!hasKeys(link.entry)) throw new FriendError('For this, you need a new code.', 'code-needed');
      if (links.size >= PRIVATE_LIMITS.friends) throw new FriendError(`You can have up to ${PRIVATE_LIMITS.friends} friends.`);
      if (link.entry.asking) return {};
      await sendPast(link, (entry) => { entry.asking = Date.now(); });
      return {};
    },
    /** Takes your request back, or declines theirs. */
    async endAsking(id) {
      const link = findPast(id);
      const { asking, asked } = link.entry;
      if (asked) await sendPast(link, (entry) => { entry.tell = 'no'; });
      else if (asking) await sendPast(link, (entry) => { entry.tell = 'end'; });
      return {};
    },
    /** Deletes the chat, and with it the keys. A friendship ends with it. */
    async forgetFriend(id) {
      const link = findChat(id);
      const parting = await endKeys(link, (data) => { data.friends = data.friends.filter((friend) => friend !== link.entry); });
      if (closed || (links.get(id) ?? past.get(id)) !== link) return {};
      dropUploads(id);
      const answer = finish(link);
      if (past.has(id)) dropPast(link);
      else {
        dropLink(link, answer && link.current);
        void mailboxes.sync();
      }
      if (parting) sayGoodbyeTo(parting, answer);
      store.forget(id);
      changed();
      return {};
    },
    /** Ends everything with someone, except for the chat on this device. */
    async blockFriend(id) {
      const link = findChat(id);
      const wasFriend = links.has(id);
      const parting = await endKeys(link, () => {
        Object.assign(link.entry, { ended: link.entry.ended ?? Date.now(), by: 'me' });
        delete link.entry.mailbox;
        dropKeys(link.entry);
        delete link.entry.lost;
      });
      if (closed || (links.get(id) ?? past.get(id)) !== link) return {};
      const answer = finish(link);
      if (!wasFriend) dropPast(link);
      if (parting) sayGoodbyeTo(parting, answer);
      if (wasFriend) becomePast(link, answer && link.current);
      else addPast(link.entry);
      changed();
      return {};
    },
    /** What is needed to block someone: { name, address, places }. */
    whoIs(id) {
      const { profile: { name }, places: known, devices: [{ address }] } = findChat(id).entry;
      return { name, address, places: known ?? [] };
    },
    /** The number of the chat with someone from a server, or null. */
    chatWith: (server, member) => [...links.values(), ...past.values()].find(({ entry }) => entry.places?.some?.((one) => one.server === server && one.member === member))?.id ?? null,
    /** Deletes the chat on this device only. */
    async clearChat(id) {
      const link = findChat(id);
      store.clear(id, pictureIds(link));
      for (const chat of link.chats.keys()) chat.dropLost();
      tell('history', id, { messages: [], more: false });
      changed();
      return {};
    },
    /** Where friends can leave messages while you're offline: { server } for one of your servers, { link } for another one, or null. */
    async chooseMailbox(wish) {
      await prepareKeys();
      await mailboxes.choose(wish);
      return {};
    },
    async setLimit(limit) {
      if (!SPACE_CHOICES.includes(limit) || !account.private) throw new RefusedError('not-understood');
      account.private.limit = limit;
      await save();
      tellRemovedFiles(store.tidy());
      changed();
      return {};
    },
    /** Opens a connection to a server on the Internet through Tor, which starts for this if it has to. */
    async through({ host, port, signal }) {
      const { socks } = await torReady(signal).catch((error) => { throw new FriendError(error.message, 'no-tor'); });
      return socksConnect({ socks, host, port, server: true, timeout: 20_000, signal });
    },
    /** Whether Tor is on, or starting. */
    torRuns: () => Boolean(tor) && !['stopped', 'failed'].includes(tor.status().state),
    /** "Try again" for Tor. Tells whether friends can reach you now. */
    async retryTor() {
      const fine = () => tor?.status().state === 'ready' && (reachable || !links.size || hidden());
      if (tor?.status().state === 'ready') void publish();
      else if (tor) {
        await tor.stop(); // a new process, and not the one that got stuck
        startTor();
      }
      for (const end = Date.now() + times.patience; tor && !closed && !fine() && tor.status().state !== 'failed' && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 100));
      return { ready: fine() };
    },
    /** "Try again" for your mailbox. Tells whether it can be used now. */
    async retryMailbox() { return { ready: await mailboxes.tryNow() }; },
    /** News of one of your servers. */
    serverChanged({ id, state, mailboxes: offers }) { mailboxes.serverChanged(id, state === 'online' && offers); },
    /** Someone is looking at the window again, or the Internet is back: a good moment to try. */
    retryAll() {
      if (!torNeeded()) return;
      if (tor?.status().state === 'failed') startTor();
      else if (publishTimer) void publish();
      mailboxes.retry();
      for (const link of everyone()) if (!link.current && !link.missing && Date.now() - link.triedAt > times.eager) later(link, 0);
    },
    /** Sends your changed profile to all friends who are online. The others get it at the next connection. */
    spreadProfile() { for (const { current } of links.values()) current?.sendProfile(); changed(); },
    /** Your status has changed. Friends who are online hear it, and the others when they connect. If you look offline, nobody hears anything. */
    spreadStatus() {
      if (hidden()) { if (!gone) hide(); }
      else if (gone) appear();
      else for (const { chats } of links.values()) for (const chat of chats.keys()) chat.sendStatus();
      changed();
    },
    /** Puts a copy of the chats at `target`, for a backup: { folder, files }, or null when there are none. */
    copyTo(target) {
      if (problem) throw new ChatStoreError(problem);
      return store && { folder: path.join(folder, chatFolder(account.private.key), 'files'), files: store.copyTo(target) };
    },
    async close() {
      if (closed) return;
      mailboxes.close();
      if (meeting) endMeeting(meeting);
      for (const current of [...meetings]) endMeeting(current);
      for (const { stop } of joins) stop.abort();
      closed = true;
      stopListening?.();
      publishStop?.abort();
      for (const timer of [torTimer, publishTimer, newsTimer]) clearTimeout(timer);
      clearInterval(driveTimer);
      unreachable.stop();
      const goodbye = (farewells.size || everyone().some(({ chats }) => chats.size)) && new Promise((resolve) => setTimeout(resolve, times.goodbye));
      for (const link of [...links.values()]) dropLink(link);
      for (const { timer, dialing, chats } of [...past.values(), ...partings]) {
        clearTimeout(timer);
        dialing?.abort();
        for (const wire of chats.keys()) wire.close();
      }
      for (const chat of farewells) chat.close();
      listener?.close();
      if (saveTimer) await saveNow();
      await Promise.all([goodbye, Promise.race([service?.close(), new Promise((resolve) => setTimeout(resolve, 1000).unref())])]);
      await tor?.stop();
      store?.close();
    },
  };
}
