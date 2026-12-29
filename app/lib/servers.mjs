import { inspectPicture } from '../../node/media.mjs';
import { NOTHING, areWords, readRules, withSetting } from '../../shared/access.mjs';
import { FILE_LIMITS, PICTURE_LIMITS, cleanFileName, isFileId } from '../../shared/files.mjs';
import { keysForServer } from '../../shared/identity.mjs';
import { MAX_ADDRESSES, isOutside, makeInviteLink, parseAddress, parseInviteLink } from '../../shared/link.mjs';
import { MAILBOXES } from '../../shared/mailbox.mjs';
import { APPROVAL, EDITS, FRIENDS, KNOWS_ONLY_CALLS, LEADERS, LEVELS, NUMBERS, ONLY_CALLS, PERMITS, REASONS, ROLES, RefusedError, SEARCH, STATUS, USERNAMES, memberNumber } from '../../shared/protocol.mjs';
import { SessionError } from '../../shared/session.mjs';
import { readStatus } from '../../shared/status.mjs';
import { DESIGNS, LIMITS, cleanBio, cleanColor, cleanName, cleanServerName, cleanUsername, comesFrom, shorten } from '../../shared/text.mjs';
import { SCREENS, UPLOADS } from '../../shared/screen.mjs';
import { VOICE } from '../../shared/voice.mjs';
import { dial as dialServer } from './dial.mjs';
import { createQueue } from './files.mjs';
import { createLasting } from './lasting.mjs';
import { hashOf } from './profile.mjs';

const RETRY_MS = [1000, 2000, 4000, 8000, 15_000, 30_000, 60_000];
const OFF_RETRY_MS = 15_000; // the longest pause for a server that is off: trying costs next to nothing
const SLOW_RETRY_MS = 5 * 60_000; // an update on one side is needed first
const WAITING_MS = [5000, 10_000, 20_000, 30_000, 60_000]; // asking whether someone has let you in
const AWAY_MS = 5 * 60_000; // a server that is away for this long is worth a warning. An update or a restart takes seconds
const KEPT_MESSAGES = 200; // per channel, in memory
const PAGE = 50;
const KEPT_PICTURE = PICTURE_LIMITS.server.bytes; // a bigger picture of a server, a GIF, isn't kept in the account file
// The server knows who you are and doesn't let you in. Trying again won't change that.
const FINAL = ['not-a-member', 'device-not-approved', 'removed', 'banned', 'deleted', 'declined'];
const NOT_CONNECTED = 'You’re not connected to this server right now.';
const UNEXPECTED = 'The server sent something unexpected.';

const PARTS_UP = 8; // pieces on their way at the same time
const PARTS_DOWN = 3;
const PART_TIMEOUT = 60_000;
const FOUND = 25; // results of a search on one page
const SEARCH_STEPS = 10; // that the app asks a server for, before the page hears what was found so far

/** How long to wait after the first (0), second (1), … failure in a row. */
export function retryDelay(error, failures) {
  if (error instanceof RefusedError && error.code.startsWith('app-too')) return SLOW_RETRY_MS;
  const delay = RETRY_MS[Math.min(failures, RETRY_MS.length - 1)];
  return error.code === 'unreachable' ? Math.min(delay, OFF_RETRY_MS) : delay;
}

const count = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A time, or the beginning of time for something that isn't one. */
const moment = (value) => (count(value) && !Number.isNaN(new Date(value).getTime()) ? value : 0);

// A server could send anything. These keep what the page expects, in the form it expects. They throw for what can't be
// used at all, and that ends the connection.
const number = (value) => count(value) ?? (() => { throw new SessionError(UNEXPECTED, 'closed'); })();
// `username` is null for someone without one, and undefined when the server is too old to know about usernames.
const short = (value, most = 100) => String(value).slice(0, most);
const readUsername = (value) => (value === undefined ? undefined : cleanUsername(value));
const readPresence = ({ online, status }) => ({ online: online === true, status: online === true ? readStatus(status) : null });
/** IDs of roles, for someone or in a rule. Which of them exist is only known when they're shown. */
const readIds = (list) => (Array.isArray(list) ? [...new Set(list.slice(0, LIMITS.roles).filter(count))] : []);
const readRole = ({ id, name, color, apart, manages, powers }) => ({ id: number(id), name: short(name), color: cleanColor(color), apart: apart === true, manages: manages === true, powers: areWords(powers) ? powers : [] });
/** What you can do with other people because of a role, and what everyone can. Null for servers before 0.23.0: only admins could do that. */
const readUpload = (value) => (UPLOADS.includes(value) ? value : null);
/** Whether members can call each other through a server, see shared/calls.mjs. Null for servers before 0.27.0, which can't do that. */
const readCalls = (value) => (typeof value === 'boolean' ? value : null);
const readPowers = (value) => (areWords(value?.yours) && areWords(value.everyone) ? { yours: value.yours, everyone: value.everyone } : null);
/** Who can do what in a place. Only those who can change it hear it, from servers since 0.20.0. What makes no sense is shown as closed. */
const readPlace = (rules) => (rules === undefined ? {} : { rules: readRules(rules) ?? withSetting(NOTHING, null, 'see', 'no') });
/** What counts on the whole server, from servers since 0.22.0, and again only for those who can change channels. */
const readEverywhere = (rules) => readPlace(rules).rules ?? null;
const readCategory = ({ id, name, rules }) => ({ id: number(id), name: short(name), ...readPlace(rules) });
/** Everything in the list of an answer. If it's not a list, or something in it can't be used, the answer can't be used either. */
const readAll = (list, read) => {
  try { return list.map((one) => read(one)); } catch { throw new SessionError(UNEXPECTED, 'closed'); }
};
/** At most as many as a server can have. */
const most = (list, limit, read) => (Array.isArray(list) ? list : []).slice(0, limit).map((one) => read(one));
function readMember({ id, number: digits, name, username, role, roles, joined, online, status, silenced, bio, color, design, avatar, banner }) {
  return { ...readFormer({ id, number: digits, name, username }), role: ['owner', 'admin'].includes(role) ? role : 'member', roles: readIds(roles), joined: moment(joined), ...readPresence({ online, status }), silenced: silenced === true, bio: cleanBio(bio) ?? '', color: cleanColor(color),
    design: DESIGNS.includes(design) ? design : null, avatar: isFileId(avatar) ? avatar : null, banner: isFileId(banner) ? banner : null };
}
/**
 * `limited`: not everyone can see it. `writes`, `attaches` and `moderates`: you can write there, send files, and delete what
 * others wrote. Servers say the first two since 0.19.0 and the rest since 0.20.0. Before, everyone can write everywhere.
 * `people`: who is in a voice channel now, and `speaks`: you can talk there (both since 0.25.0). Without news of them, those from before stay.
 * `shares`: you can show your screen there (since 0.26.0).
 */
export const readPeople = (list) => (Array.isArray(list) ? list : []).slice(0, 100).map(({ member, muted, deaf, silenced, sharing, watching }) => ({ member: number(member), muted: muted === true, deaf: deaf === true, silenced: silenced === true, sharing: sharing === true, watching: count(watching) }));
function readChannel({ id, name, kind, topic, category, limited, writes, attaches, moderates, speaks, shares, people, rules, read, unread }, before = null) {
  return { id: number(id), name: short(name), voice: kind === 'voice', ...kind === 'voice' && { speaks: speaks !== false, shares: shares === true, people: people ? readPeople(people) : before?.people ?? [] }, topic: short(topic ?? '', 1000), category: count(category), limited: limited === true, writes: writes !== false, attaches: writes !== false && attaches !== false, moderates: moderates === true, ...readPlace(rules), read: count(read) ?? before?.read ?? 0, unread: count(unread) ?? before?.unread ?? 0 };
}
/** The least that is known of someone. `number` is their ID on this server, or null when the server is too old for it. */
const readFormer = ({ id, name, username, number: digits }) => ({ id: number(id), name: short(name), username: readUsername(username), number: memberNumber(digits) });
const few = (list, read) => (Array.isArray(list) ? list : []).slice(0, 50).map(read);
const readPast = ({ names, usernames, banned, invited }) => ({
  names: few(names, ({ name, until }) => ({ name: short(name), until: moment(until) })), usernames: few(usernames, ({ username, until }) => ({ username: readUsername(username) ?? '', until: moment(until) })), banned: banned === true,
  invited: invited ? { by: invited.by ? readFormer(invited.by) : null, others: few(invited.others, (other) => ({ ...readFormer(other), banned: other.banned === true })) } : null });
function readMessage({ id, from, at, text, edited, files, reply }) {
  const message = { id: number(id), from: number(from), at: moment(at), text: String(text) };
  if (moment(edited)) message.edited = moment(edited);
  if (Array.isArray(files)) {
    message.files = files.filter((file) => isFileId(file?.id)).slice(0, FILE_LIMITS.perMessage).map((file) => ({
      id: file.id, name: cleanFileName(file.name), kind: ['picture', 'video'].includes(file.kind) ? file.kind : 'file',
      size: count(file.size) ?? 0, width: count(file.width), height: count(file.height) }));
  }
  if (count(reply?.id)) {
    message.reply = { id: reply.id };
    if (count(reply.from)) Object.assign(message.reply, { from: reply.from, text: String(reply.text ?? '') });
    if (reply.file) message.reply.file = { kind: String(reply.file.kind), name: cleanFileName(reply.file.name) };
  }
  return message;
}

/** What a server says when you sign in. All of it is read before anything here changes. */
function readWelcome({ server, you, members, channels, categories, everywhere, powers, roles, can, status, waiting }) {
  try {
    return { server: server ?? {}, you: number(you), members: new Map(members.map((member) => [member.id, readMember(member)])), channels: channels.map((channel) => readChannel(channel)), categories: most(categories, LIMITS.categories, readCategory), everywhere: readEverywhere(everywhere), powers: readPowers(powers), roles: most(roles, LIMITS.roles, readRole), can: Array.isArray(can) ? can : [], status, waiting };
  } catch { throw new SessionError(UNEXPECTED, 'closed'); }
}

/**
 * What is left when a server is only for calls. **The app decides that itself, whatever the server says:** no channels, messages,
 * roles, or pictures, and nothing about its members but their names. So nobody can turn such a server into something else afterwards.
 */
const plainMember = (member) => ({ ...member, roles: [], silenced: false, bio: '', color: null, design: null, avatar: null, banner: null });
const CALL_WORDS = [STATUS, NUMBERS, USERNAMES, APPROVAL, SCREENS, MAILBOXES, KNOWS_ONLY_CALLS];
const CALL_NEWS = ['member', 'presence', 'left', 'waiting', 'server'];
const onlyForCalls = (welcome) => ({ ...welcome, server: { ...welcome.server, picture: undefined }, members: new Map([...welcome.members].map(([id, member]) => [id, plainMember(member)])),
  channels: [], categories: [], everywhere: null, roles: [], can: welcome.can.filter((word) => CALL_WORDS.includes(word)) });

const isLoopback = (address) => /^(127\.|localhost:|\[::1\])/.test(address);

/**
 * Which addresses to keep after signing in: first the one that works, then those the server names, then names (not
 * numbers) from before. A home's number can change, so old ones go as soon as the server tells its present ones.
 */
export function freshAddresses(working, told, before) {
  const named = (Array.isArray(told) ? told.slice(0, MAX_ADDRESSES) : []).map((address) => parseAddress(address)?.text)
    .filter((address) => address && (!isLoopback(address) || isLoopback(working)));
  const kept = named.length ? before.filter((address) => /[a-z]/.test(address) && !address.startsWith('[')) : before;
  return [...new Set([working, ...named, ...kept])].slice(0, MAX_ADDRESSES);
}

/** One server: keeps its connection open and remembers what the page shows. */
class ServerLink {
  state = 'connecting'; // 'connecting', 'online', 'offline', 'refused', or 'waiting' until someone lets you in
  reason = null;
  retryAt = null;
  trouble = null; // what deserves a warning: 'away' or 'wrong-server' (both for minutes), 'app-too-old' or 'app-too-new'
  version = null; // which CaelisLux it says it is, since the last time you were connected
  you = null;
  befriends = false; // whether this server passes on requests between members
  mailboxes = false; // whether its owner lets people have a mailbox there
  usernames = false; // whether usernames can change here, and get a number when they are taken
  numbers = false; // whether everyone has an ID here
  arranges = false; // whether roles and categories can be changed here. It may have some without that, from before 0.21.0
  roles = []; // the first one counts most
  categories = [];
  everywhere = null; // the rules for the whole server, if you can change channels there and it has some
  powers = null; // what you can do with other people here, see readPowers()
  edits = false; // whether messages can be changed here
  searches = false; // whether it can be searched
  approves = false; // whether it can let people in one by one, and
  approval = false; // whether it does
  waiting = 0; // how many wait for that. Only the owner and admins hear it
  declined = false; // whether you wanted to join, and someone said no
  statuses = false; // whether this server tells the others your status
  voice = false; // whether it can have voice channels
  screens = false; // whether people can show their screen there
  converts = false; // whether its owner can make it a server only for calls, or an ordinary one again
  screenLimit = null; // how many Mbit/s all screens may need there together. Null: no limit
  #status = null; // the one it knows
  #statusWork = Promise.resolve();
  #statusTimer = null;
  picture = null; // the server's own picture: a file ID, null for none, or undefined when the server is too old for it
  members = new Map();
  former = new Map(); // people who left, for their old messages
  channels = [];
  #book;
  #session = null;
  #address = null;
  #histories = new Map(); // channel ID -> { messages, more }
  #failures = 0;
  #timer = null;
  #attempt = null;
  #trying = null; // the promise of the last connect()
  #onlineSince = 0;
  #away;
  #kind = 'away'; // which trouble it is, once it lasts
  #stopped = false;
  #queue = createQueue(3); // downloads at the same time
  #profileWork = Promise.resolve();
  #usernameTaken = false; // the one from your profile, on a server that doesn't add numbers
  #usernameTimer = null;

  constructor(book, entry) {
    this.#book = book;
    this.entry = entry;
    this.picture = this.#keptPicture() ? entry.picture.id : null;
    if (entry.waiting) Object.assign(this, { state: 'waiting', reason: REASONS['awaiting-approval'] });
    this.#away = createLasting(book.awayAfter, () => { this.trouble = this.#kind; this.#changed(); });
  }

  get id() { return this.entry.id; }
  /** Whether it's only for calls. That was settled when you joined, or by yourself as its owner, see setOnlyCalls(). */
  get only() { return this.entry.only === ONLY_CALLS; }
  /** Where it was reached the last time. */
  get address() { return this.#address; }

  snapshot() {
    const me = this.members.get(this.you);
    // Only asked for when the one from your profile can't be used here.
    const needsUsername = me?.username === null && (!this.#book.profile.username || this.#usernameTaken);
    const { muted = null, typing = true, requests = true, folded = [], volumes = {}, screenVolumes = {} } = this.entry;
    const runs = ['owner', 'admin'].includes(me?.role);
    // Whether you can create and change channels here now, and categories where `arranges` says so.
    const manages = this.state === 'online' && (runs || (this.arranges && this.roles.some((role) => role.manages && me?.roles.includes(role.id))));
    return { only: this.only, converts: this.converts, version: this.version, voice: this.voice, screens: this.screens, upload: this.screenLimit, calls: this.calls, volumes, screenVolumes, arranges: this.arranges, leaders: this.leaders, manages, roles: this.roles, categories: this.categories, everywhere: this.everywhere, powers: this.powers, folded, declined: this.declined, edits: this.edits, searches: this.searches, approves: this.approves, approval: this.approval, waiting: runs ? this.waiting : 0, needsUsername, muted, typing, requests, usernames: this.usernames, numbers: this.numbers, statuses: this.statuses, befriends: this.befriends, mailboxes: this.mailboxes, outside: this.entry.addresses.some(this.#book.outside), username: this.entry.username ?? null, trouble: this.trouble, id: this.id, name: this.entry.name, picture: this.picture ?? null, pictures: this.picture !== undefined, hosted: this.entry.hosted === true, deleted: this.entry.deleted === true, state: this.state, reason: this.reason, retryAt: this.retryAt, you: this.you,
      members: [...this.members.values()], former: [...this.former.values()], channels: this.channels };
  }

  #changed() { this.#book.changed(this); }

  #set(state, reason = null, retryAt = null) {
    Object.assign(this, { state, reason, retryAt });
    this.#changed();
  }

  // ---- The connection ----

  /** Resolves when it's clear whether it worked. Never rejects. */
  connect() {
    if (!this.#stopped && !this.#session && !this.#attempt) this.#trying = this.#connect();
    return this.#trying;
  }

  async #connect() {
    if (this.entry.deleted) return this.#set('refused', REASONS.deleted);
    clearTimeout(this.#timer);
    const attempt = this.#attempt = new AbortController();
    // While it keeps trying, the reason stays visible.
    this.#set(this.state === 'waiting' ? 'waiting' : 'connecting', this.reason);
    try {
      const found = await this.#book.dial({ entry: this.entry, signal: attempt.signal });
      if (this.#attempt !== attempt) return void found.session.close();
      this.#attempt = null;
      this.adopt(found);
    } catch (error) {
      if (this.#attempt !== attempt) return;
      this.#attempt = null;
      this.#failed(error);
    }
  }

  /** Tries now instead of waiting for the next time. Tells whether you're connected. */
  async retry() {
    if (!this.#attempt) this.#failures = 0;
    await this.connect();
    return this.state === 'online';
  }

  /** Something else than being away, or nothing (null). */
  #settle(trouble) {
    this.#away.stop();
    this.trouble = trouble;
  }

  #failed(error) {
    if (this.#stopped) return;
    const refused = error instanceof RefusedError;
    if (refused && error.verified && error.code === 'awaiting-approval') return this.#wait(error);
    if (refused && error.verified && error.code === 'deleted') {
      // It can't say so a second time, so the account file remembers it. What was on it is gone here as well.
      this.entry.deleted = true;
      this.#book.save();
      this.#histories.clear();
      this.former.clear();
      this.members.clear();
      this.channels = [];
      this.categories = [];
    }
    if (refused && error.verified && FINAL.includes(error.code)) {
      this.#settle(null);
      this.declined = error.code === 'declined';
      return this.#set('refused', error.message);
    }
    if (refused && error.code.startsWith('app-too')) this.#settle(error.code);
    else {
      this.#kind = error.code === 'wrong-server' ? 'wrong-server' : 'away';
      this.trouble = this.#away.on ? this.#kind : null;
      this.#away.start();
    }
    // Not all members come back in the same second after a restart.
    const wait = this.#book.retryFactor * retryDelay(error, this.#failures++) * (0.8 + Math.random() * 0.4);
    this.#timer = setTimeout(() => this.connect(), wait);
    this.#timer.unref?.();
    this.#set('offline', error.message, Date.now() + wait);
  }

  /** You've asked to join, and someone has to say yes first. The server doesn't call, so the app keeps asking. */
  #wait({ message, place }) {
    const name = cleanServerName(place) ?? this.entry.name;
    if (!this.entry.waiting || name !== this.entry.name) {
      Object.assign(this.entry, { name, waiting: true });
      this.#book.save();
    }
    this.#settle(null);
    this.declined = false;
    const wait = this.#book.retryFactor * WAITING_MS[Math.min(this.#failures++, WAITING_MS.length - 1)] * (0.8 + Math.random() * 0.4);
    this.#timer = setTimeout(() => this.connect(), wait);
    this.#timer.unref?.();
    this.#set('waiting', message, Date.now() + wait);
  }
  /** The first time: the answer to the invite was that you have to wait. */
  hold(error) {
    this.stopTrying();
    this.#failures = 0;
    this.#wait(error);
  }

  /** Takes over a signed-in session. */
  adopt({ session, address, welcome = readWelcome(session.welcome) }) {
    this.stopTrying();
    this.#session?.close();
    this.#session = session;
    this.#address = address;
    this.#onlineSince = Date.now();
    const { server, you, members, channels, categories, everywhere, powers, roles, can, status, waiting } = this.only ? onlyForCalls(welcome) : welcome;
    this.#status = status;
    Object.assign(this, { version: session.version ?? null, you, members, channels, categories, everywhere, powers, roles, arranges: can.includes(LEVELS), leaders: can.includes(LEADERS), voice: can.includes(VOICE), screens: can.includes(SCREENS), screenLimit: readUpload(server.upload), calls: readCalls(server.calls), usernames: can.includes(USERNAMES), numbers: can.includes(NUMBERS), statuses: can.includes(STATUS), befriends: can.includes(FRIENDS), mailboxes: can.includes(MAILBOXES),
      edits: can.includes(EDITS), searches: can.includes(SEARCH), approves: can.includes(APPROVAL), approval: server.approval === true, waiting: count(waiting) ?? 0, converts: can.includes(KNOWS_ONLY_CALLS) });
    this.#keepUsername(members.get(you)?.username);
    const letIn = this.entry.waiting === true;
    if (letIn) {
      delete this.entry.waiting;
      settleUsername(this.entry, members.get(you)?.username);
      this.#book.save();
    }
    delete this.entry.deleted; // the host has put back a copy
    const name = cleanServerName(server.name) ?? this.entry.name;
    const addresses = freshAddresses(address, server.addresses, this.entry.addresses);
    if (this.#takePicture(server.picture) || name !== this.entry.name || addresses.join() !== this.entry.addresses.join()) {
      Object.assign(this.entry, { name, addresses });
      this.#book.save();
    }
    session.onclose = (error) => {
      if (this.#session !== session) return;
      this.#session = null;
      if (Date.now() - this.#onlineSince > 30_000) this.#failures = 0;
      for (const member of this.members.values()) member.online = false;
      for (const channel of this.channels) if (channel.voice) channel.people = [];
      this.#failed(error);
    };
    if (session.closed) return session.onclose(new SessionError('The connection to the server was lost.', 'closed'));
    this.#settle(null);
    this.#set('online');
    session.onevent = (event) => { if (this.#session === session) this.#onEvent(event); };
    for (const id of [...this.#histories.keys()]) {
      if (channels.some((channel) => channel.id === id)) this.#catchUp(id);
      else this.#histories.delete(id);
    }
    // An error shows up when the profile is changed. Here, the next connection tries again.
    this.syncProfile().catch(() => {});
    this.recount();
    void this.syncStatus(); // it may have changed since the sign-in
    if (letIn) this.#book.emit('admitted', { server: this.id, name, numbered: this.numbered });
  }

  stopTrying() {
    clearTimeout(this.#timer);
    this.#attempt?.abort();
    this.#attempt = null;
  }

  stop() {
    this.#stopped = true;
    clearTimeout(this.#statusTimer);
    clearTimeout(this.#usernameTimer);
    this.#away.stop();
    this.stopTrying();
    const session = this.#session;
    this.#session = null;
    session?.close();
  }

  async ask(op, data) {
    if (!this.#session) throw new SessionError(NOT_CONNECTED, 'closed');
    return this.#session.ask(op, data);
  }

  // ---- What the server tells us ----

  #channel(id) { return this.channels.find((channel) => channel.id === id); }

  #onEvent(event) {
    // Whoever hosts a server only for calls hears of people who want to join. For everyone else, it's silent.
    if (this.only && (!CALL_NEWS.includes(event.kind) || (event.kind === 'waiting' && !this.entry.hosted && !this.entry.converted))) return;
    if (event.kind === 'message') {
      const channel = this.#channel(event.channel);
      if (!channel) return;
      const message = readMessage(event.message);
      if (this.#isBlocked(message.from)) { // it isn't news, and the server hears that when there's nothing else that is new
        if (!channel.unread) this.read(channel.id, message.id).catch(() => {});
      } else if (message.from !== this.you) channel.unread++;
      else Object.assign(channel, { unread: 0, read: message.id }); // written on another device of yours
      this.#keep(event.channel, [message]);
      this.#book.emit('message', { server: this.id, channel: event.channel, message });
      this.#changed();
    } else if (event.kind === 'typing') {
      if (!this.#isBlocked(event.member)) this.#book.emit('typing', { server: this.id, channel: event.channel, member: event.member });
    } else if (event.kind === 'edited') {
      if (this.#channel(event.channel)) this.#change(event.channel, readMessage(event.message));
    } else if (event.kind === 'waiting') {
      this.waiting = count(event.count) ?? 0;
      const name = cleanName(event.asked);
      if (name) this.#book.emit('knock', { server: this.id, name });
      this.#changed();
    } else if (event.kind === 'deleted') {
      this.#drop(event.channel, event.message);
    } else if (event.kind === 'purged') {
      // Without a channel, it's about all of them.
      const { member } = event;
      const channel = count(event.channel);
      for (const [id, kept] of this.#histories) if (!channel || id === channel) {
        kept.messages = kept.messages.filter(({ from }) => from !== member).map((message) => (message.reply?.from === member ? { ...message, reply: { id: message.reply.id } } : message));
      }
      this.#book.emit('purged', { server: this.id, member, channel });
      for (const channel of this.#histories.keys()) this.#refill(channel);
    } else if (event.kind === 'member') {
      this.former.delete(event.member.id);
      const member = readMember(event.member);
      this.members.set(event.member.id, this.only ? plainMember(member) : member);
      this.#changed();
    } else if (event.kind === 'presence') {
      const member = this.members.get(event.id);
      if (!member) return;
      Object.assign(member, readPresence(event));
      this.#changed();
    } else if (event.kind === 'left') {
      const left = readFormer(event);
      this.members.delete(left.id);
      this.former.set(left.id, left);
      this.#changed();
    } else if (event.kind === 'channels') {
      const [channels, categories] = [event.channels.map((channel) => readChannel(channel, this.#channel(channel.id))), most(event.categories, LIMITS.categories, readCategory)];
      Object.assign(this, { channels, categories, everywhere: readEverywhere(event.everywhere), powers: readPowers(event.powers) });
      for (const id of this.#histories.keys()) if (!this.#channel(id)) this.#histories.delete(id);
      this.#changed();
    } else if (event.kind === 'voice') {
      const channel = this.#channel(event.channel);
      if (!channel?.voice) return;
      channel.people = readPeople(event.people);
      this.#changed();
    } else if (event.kind === 'roles') {
      this.roles = most(event.roles, LIMITS.roles, readRole);
      this.#changed();
    } else if (event.kind === 'server') {
      if (Array.isArray(event.can)) this.mailboxes = event.can.includes(MAILBOXES);
      this.approval = event.approval === true;
      this.screenLimit = readUpload(event.upload);
      this.calls = readCalls(event.calls);
      const name = cleanServerName(event.name) ?? this.entry.name;
      if (this.#takePicture(this.only ? undefined : event.picture) || name !== this.entry.name) {
        this.entry.name = name;
        this.#book.save();
      }
      this.#changed();
    } else if (event.kind === 'read') {
      this.#onRead(event.channel, event);
      this.recount(event.channel);
    }
    else if (event.kind === 'friend' && event.member !== this.you && this.members.has(event.member)) {
      const { member, step, key, box } = event;
      this.#book.emit('friend', { server: this.id, member, step, key, box });
    }
  }

  #isBlocked(member) { return this.#book.blocked?.has(this.id, member) === true; }

  /**
   * The server doesn't know whom you've blocked, so it counts their messages as new. This takes them out again, and tells
   * the server that you've read them when nothing else is new. Far back, the server's number stays.
   */
  async #recount(id) {
    const before = this.#channel(id);
    if (!before?.unread) return;
    const { messages, more } = await this.#page(id, {}, 100);
    const channel = this.#channel(id);
    if (!channel?.unread || (more && messages[0]?.id > channel.read)) return;
    const news = messages.filter((message) => message.id > channel.read && message.from !== this.you);
    const count = news.filter(({ from }) => !this.#isBlocked(from)).length;
    if (count === news.length) return;
    if (!count) return void await this.read(id, news.at(-1).id);
    channel.unread = count;
    this.#changed();
  }
  /** Counts again what is new, in one channel or in all of them. */
  recount(only = null) {
    if (this.state !== 'online' || !this.#book.blocked?.any(this.id)) return;
    for (const { id } of this.channels) if (only === null || id === only) this.#recount(id).catch(() => {});
  }

  #onRead(id, { read, unread }) {
    const channel = this.#channel(id);
    if (!channel) return;
    Object.assign(channel, { read: count(read) ?? 0, unread: count(unread) ?? 0 });
    this.#changed();
  }

  // ---- Messages ----

  /** Adds messages to those kept for a channel, in order and without doubles. */
  #keep(id, messages, { more } = {}) {
    const kept = this.#histories.get(id);
    if (!kept) return;
    const all = new Map([...kept.messages, ...messages].map((message) => [message.id, message]));
    kept.messages = [...all.values()].sort((a, b) => a.id - b.id);
    if (more !== undefined) kept.more = more;
    if (kept.messages.length > KEPT_MESSAGES) {
      kept.messages = kept.messages.slice(-KEPT_MESSAGES);
      kept.more = true;
    }
  }

  /** Puts the new text of a message in its place, also where others quote it. The page does the same with what it shows. */
  #change(channel, message) {
    const kept = this.#histories.get(channel);
    if (kept) kept.messages = kept.messages.map((other) => (other.id === message.id ? message : other.reply?.id === message.id && other.reply.from ? { ...other, reply: { ...other.reply, text: shorten(message.text, 160) } } : other));
    this.#book.emit('changed', { server: this.id, channel, message });
  }

  /** Takes a deleted message out, also where others quote it. */
  #drop(channel, id) {
    const kept = this.#histories.get(channel);
    if (kept) kept.messages = kept.messages.filter((message) => message.id !== id).map((message) => (message.reply?.id === id ? { ...message, reply: { id } } : message));
    this.#book.emit('deleted', { server: this.id, channel, message: id });
    this.#refill(channel);
  }

  /** When all messages that were loaded are deleted, the channel isn't empty yet: the ones before them come next. */
  #refill(channel) {
    const kept = this.#histories.get(channel);
    if (kept?.more && !kept.messages.length) void this.#catchUp(channel);
  }

  /** `where` is { before }, { around } or { after } with the ID of a message. Without it, these are the newest ones. */
  async #page(channel, where, limit) {
    const answer = await this.ask('history', { channel, ...where, limit });
    this.#takeFormer(answer.former);
    return { messages: readAll(answer.messages, readMessage), more: answer.more === true, later: answer.later === true };
  }
  /** People who left, but whose messages are still here. */
  #takeFormer(list) {
    let news = false;
    for (const left of readAll(list ?? [], readFormer)) {
      if (this.members.has(left.id) || this.former.get(left.id)?.name === left.name) continue;
      this.former.set(left.id, left);
      news = true;
    }
    if (news) this.#changed();
  }

  /** The newest messages of a channel. Also works without a connection, once they were loaded. */
  async open(channel) {
    if (!this.#channel(channel)) throw new RefusedError('channel-unknown');
    if (!this.#histories.has(channel)) {
      const page = await this.#page(channel, {}, PAGE);
      // A second request may have been faster.
      if (!this.#histories.has(channel)) this.#histories.set(channel, { messages: [], more: page.more });
      this.#keep(channel, page.messages);
    }
    const { messages, more } = this.#histories.get(channel);
    return { messages, more };
  }

  older(channel, before) { return this.#page(channel, { before }, PAGE); }
  /** The messages around one that is far back, and those after it. */
  around(channel, message) { return this.#page(channel, { around: message }, PAGE); }
  newer(channel, after) { return this.#page(channel, { after }, PAGE); }

  /**
   * Looks for words, in one channel or in all of them (null). Gives { found: [{ channel, message }], next }, and `next` is
   * where to go on, or null at the end. On a long history, one page can take several questions, and may still be empty.
   */
  async search(words, { channel = null, before = null } = {}) {
    const found = [];
    let next = before;
    for (let step = 0; step < SEARCH_STEPS; step++) {
      let answer;
      try { answer = await this.ask('search', { words, channel, before: next, limit: FOUND - found.length }); } catch (error) {
        if (error.code !== 'too-fast') throw error;
        await pause(500);
        continue;
      }
      this.#takeFormer(answer.former);
      const news = readAll(answer.messages, (message) => ({ channel: number(message.channel), message: readMessage(message) }));
      found.push(...news.filter(({ channel: place, message }) => this.#channel(place) && !this.#isBlocked(message.from)));
      next = count(answer.next);
      if (next === null || found.length >= FOUND) break;
    }
    return { found, next };
  }

  /** Gets the newest messages again, also after a lost connection. */
  async #catchUp(channel) {
    try {
      const page = await this.#page(channel, {}, 100);
      const kept = this.#histories.get(channel);
      if (!kept) return;
      // With a gap in between, the old ones would look as if nothing was missing. They can be loaded again.
      const [first, last] = [page.messages[0]?.id ?? 0, page.messages.at(-1)?.id ?? 0];
      const gap = page.more && first > (kept.messages.at(-1)?.id ?? 0);
      // What the server doesn't have any more was deleted in the meantime.
      kept.messages = gap ? [] : kept.messages.filter((message) => (page.more && message.id < first) || message.id > last);
      this.#keep(channel, page.messages, gap || !page.more ? { more: page.more } : {});
      this.#book.emit('history', { server: this.id, channel, messages: kept.messages, more: kept.more });
    } catch { /* The connection was lost again. The next one catches up. */ }
  }

  async send(channel, nonce, text, { files = [], reply = null } = {}) {
    const answer = await this.ask('message.send', { channel, nonce, text, ...files.length && { files }, ...reply && { reply } });
    const message = readMessage(answer.message);
    const known = this.#channel(channel);
    if (known) Object.assign(known, { read: Math.max(known.read, message.id), unread: 0 });
    this.#keep(channel, [message]);
    this.#book.emit('message', { server: this.id, channel, message, nonce });
    this.#changed();
    return { message };
  }

  async read(channel, message) {
    const known = this.#channel(channel);
    if (!known || (message <= known.read && !known.unread)) return {};
    this.#onRead(channel, await this.ask('read', { channel, message }));
    return {};
  }

  /** Marks everything here as read. The server itself stops at the newest message of each channel. */
  async readAll() {
    for (const { id } of this.channels.filter(({ unread }) => unread > 0)) await this.read(id, Number.MAX_SAFE_INTEGER);
    return {};
  }

  /** Changes the text of one of your messages. */
  async edit(channel, id, text) {
    const message = readMessage((await this.ask('message.edit', { message: id, text })).message);
    this.#change(channel, message);
    return { message };
  }

  async remove(channel, message) {
    await this.ask('message.delete', { message });
    this.#drop(channel, message);
    return {};
  }

  // ---- Files ----

  /** Sends a file and returns its number, which works until the connection ends. */
  async upload(bytes, { onProgress = () => {}, signal } = {}) {
    if (!bytes.length) throw new RefusedError('file-unknown');
    const session = this.#session;
    const { upload } = await this.ask('file.begin', { size: bytes.length });
    let next = 0;
    let sent = 0;
    const work = async () => {
      while (next < bytes.length) {
        signal?.throwIfAborted();
        // Taking a piece and sending it happens in one go, so the pieces leave in the right order.
        const part = bytes.subarray(next, next += FILE_LIMITS.sendPart);
        await session.sendPart(upload, part, { timeout: PART_TIMEOUT });
        onProgress(sent += part.length, bytes.length);
      }
    };
    try { await Promise.all(Array.from({ length: PARTS_UP }, work)); } catch (error) {
      next = Infinity;
      session?.ask('file.cancel', { upload }).catch(() => {});
      throw error;
    }
    return upload;
  }

  /** Fetches a file and checks that it is the right one. */
  download(file, { onProgress = () => {} } = {}) {
    if (file === this.entry.picture?.id) return Promise.resolve(this.#keptPicture());
    return this.#queue(async () => {
      const read = async (offset) => {
        for (;;) {
          try {
            if (!this.#session) throw new SessionError(NOT_CONNECTED, 'closed');
            return await this.#session.ask('file.read', { file, offset, length: FILE_LIMITS.readPart }, { timeout: PART_TIMEOUT });
          } catch (error) {
            if (error.code !== 'too-fast') throw error;
            await pause(500);
          }
        }
      };
      const { size, bytes: start } = await read(0);
      if (!count(size) || size > FILE_LIMITS.size) throw new RefusedError('file-unknown');
      const all = Buffer.alloc(size);
      let done = 0;
      const put = (bytes, offset) => {
        if (bytes?.length !== Math.min(FILE_LIMITS.readPart, size - offset)) throw new RefusedError('file-unknown');
        all.set(bytes, offset);
        onProgress(done += bytes.length, size);
      };
      put(start, 0);
      let next = FILE_LIMITS.readPart;
      await Promise.all(Array.from({ length: PARTS_DOWN }, async () => {
        while (next < size) {
          const offset = next;
          next += FILE_LIMITS.readPart;
          try { put((await read(offset)).bytes, offset); } catch (error) {
            next = Infinity;
            throw error;
          }
        }
      }));
      if (hashOf(all) !== file) throw new RefusedError('file-unknown');
      return all;
    });
  }

  // ---- The server's own picture ----

  /** What is kept of it in the account file, or null. */
  #keptPicture() {
    const { id, data } = this.entry.picture ?? {};
    if (typeof data !== 'string') return null;
    const bytes = Buffer.from(data, 'base64');
    return hashOf(bytes) === id ? bytes : null;
  }

  /** The server says which one it has. Tells whether the account file has to be saved. */
  #takePicture(value) {
    this.picture = value === undefined ? undefined : isFileId(value) ? value : null;
    if (!this.entry.picture || this.entry.picture.id === this.picture) return false;
    delete this.entry.picture;
    return true;
  }

  /** The page has loaded it. A small one stays on this device, so the server has its face without a connection too. */
  keepPicture(id, bytes) {
    if (id !== this.picture || this.entry.picture || bytes.length > KEPT_PICTURE || !inspectPicture(bytes, PICTURE_LIMITS.server)) return;
    this.entry.picture = { id, data: bytes.toString('base64') };
    this.#book.save();
  }

  /** For the owner and admins. null takes it away. */
  async changePicture(bytes) {
    const upload = bytes && await this.upload(bytes);
    try { await this.ask('server.change', { picture: upload }); } catch (error) {
      if (upload) this.ask('file.cancel', { upload }).catch(() => {});
      throw error;
    }
    return {};
  }

  /** For admins: who wants to join, with the name of whoever made their link. */
  async applicants() {
    const { waiting } = await this.ask('waiting.list');
    return (Array.isArray(waiting) ? waiting : []).slice(0, 200).map(({ id, name, username, by, at, number: digits }) => ({ ...readFormer({ id, name, username, number: digits }), by: count(by), at: moment(at) }));
  }

  /** For admins: what someone was called before, and who invited them. */
  async past(member) { return readPast(await this.ask('member.past', { member })); }

  // ---- Your status and your profile ----

  /** Tells the server your status, unless it knows it already. One after the other, so the newest one wins. */
  syncStatus() {
    clearTimeout(this.#statusTimer);
    this.#statusWork = this.#statusWork.then(async () => {
      const { status } = this.#book;
      const session = this.#session;
      if (!session || !this.statuses || status === this.#status) return;
      await this.ask('me.status', { status });
      if (session !== this.#session) return;
      this.#status = status;
      const me = this.members.get(this.you);
      if (me) Object.assign(me, readPresence({ online: status !== 'hidden', status }));
      this.#changed();
    }).catch((error) => {
      // Without a connection, the next sign-in says it.
      if (error.code !== 'too-fast' || this.#stopped) return;
      this.#statusTimer = setTimeout(() => this.syncStatus(), 1500);
      this.#statusTimer.unref?.();
    });
    return this.#statusWork;
  }

  /** Brings the copy of your profile on this server up to date. One after the other, so the newest one wins. */
  syncProfile() {
    const work = this.#profileWork.then(async () => {
      const { profile } = this.#book;
      const me = this.members.get(this.you);
      if (!this.#session || !me) return;
      // One part that isn't accepted must not keep the others from arriving.
      const problems = [];
      await this.#syncName(me, profile).catch((error) => problems.push(error));
      await this.#syncUsername(me, profile).catch((error) => problems.push(error));
      if (this.only) { // it gets nothing but your names
        if (problems.length) throw problems[0];
        return;
      }
      const send = async (wish) => {
        const { member } = await this.ask('me.profile', wish);
        this.members.set(this.you, readMember(member));
        this.#changed();
      };
      const words = ['bio', 'color', 'design'].filter((field) => me[field] !== profile[field]);
      if (words.length) await send(Object.fromEntries(words.map((field) => [field, profile[field]]))).catch((error) => problems.push(error));
      // One by one: a server with an older version refuses GIFs that are too big for it.
      for (const field of ['avatar', 'banner']) {
        if (me[field] === profile[field]) continue;
        const bytes = profile[field] && profile.bytes(profile[field]);
        await (async () => send({ [field]: bytes && await this.upload(bytes) }))().catch((error) => problems.push(error));
      }
      if (problems.length) throw problems[0];
    });
    this.#profileWork = work.catch(() => {});
    return work;
  }

  /** Your name here follows your profile, unless you chose another one for this server (`entry.ownName`). */
  async #syncName(me, profile) {
    if (this.entry.ownName === undefined) this.#book.settleName(this.entry, me.name);
    if (me.name === profile.name) this.entry.ownName = false;
    if (!this.entry.ownName && profile.name && me.name !== profile.name) await this.#rename(profile.name);
  }

  /**
   * Your username here follows your profile as well. `entry.usernameFor` is the one from your profile that you got yours
   * for, which may have a number then. It's null when you chose another one for this server, and undefined in account files
   * from before 0.14.0.
   */
  async #syncUsername(me, { username: usual }) {
    if (me.username === undefined || !usual) return;
    if (me.username === usual) return this.#usernameIsFor(usual);
    if (me.username !== null) {
      if (this.entry.usernameFor === undefined) this.#usernameIsFor(null);
      if ([null, usual].includes(this.entry.usernameFor)) return;
      if (!this.usernames) throw new RefusedError('username-fixed');
    }
    try { await this.#takeUsername(usual, true); } catch (error) {
      if (error.code === 'username-wait') { // not twice a day, so it comes later by itself
        clearTimeout(this.#usernameTimer);
        this.#usernameTimer = setTimeout(() => { this.syncProfile().catch(() => {}); }, 3600_000);
        this.#usernameTimer.unref?.();
      }
      throw error;
    }
    this.#usernameIsFor(usual);
  }

  #usernameIsFor(value) {
    if (this.entry.usernameFor === value) return;
    this.entry.usernameFor = value;
    this.#book.save();
  }

  /** Another username only for this server. null: it follows your profile again. */
  chooseUsername(wanted) {
    const work = this.#profileWork.then(async () => {
      const usual = this.#book.profile.username;
      await this.#takeUsername(wanted ?? usual, wanted === null);
      this.#usernameIsFor(wanted === null || wanted === usual ? usual : null);
    });
    this.#profileWork = work.catch(() => {});
    return work;
  }

  /** The one you have here because yours was taken, or null. */
  get numbered() {
    const [mine, usual] = [this.members.get(this.you)?.username, this.#book.profile.username];
    return mine && mine !== usual && this.entry.usernameFor === usual ? mine : null;
  }

  async #takeUsername(wanted, fit) {
    try {
      const { username } = await this.ask('me.username', { username: wanted, ...fit && { fit } });
      const me = this.members.get(this.you);
      if (me) me.username = readUsername(username);
      this.#usernameTaken = false;
      this.#keepUsername(username);
    } catch (error) {
      this.#usernameTaken = error.code === 'username-taken';
      throw error;
    } finally { this.#changed(); }
  }

  /** Remembers it, so it's also known without a connection. */
  #keepUsername(value) {
    const username = readUsername(value);
    if (!username || this.entry.username === username) return;
    this.entry.username = username;
    this.#book.save();
  }

  async #rename(wanted) {
    const { name } = await this.ask('me.rename', { name: wanted });
    const me = this.members.get(this.you);
    if (me) me.name = short(name ?? wanted);
    this.#changed();
    return name;
  }

  /** Changes your name on this server only. null: it follows your profile again. */
  rename(wanted) {
    const work = this.#profileWork.then(async () => {
      const usual = this.#book.profile.name;
      this.entry.ownName = await this.#rename(wanted ?? usual) !== usual;
      this.#book.save();
      return {};
    });
    this.#profileWork = work.catch(() => {});
    return work;
  }

  // ---- Only for this server ----

  /** No sound and no count in the taskbar: until a time, for good (true), or not any more (null). */
  mute(until) {
    this.entry.muted = until;
    this.#keepChoice();
  }

  /** Whether others here may see that you're typing. */
  get showsTyping() { return this.entry.typing !== false; }
  /** Whether members may ask to be your friend. */
  get takesRequests() { return this.entry.requests !== false; }

  /** Whether you see only the name of a category and what is new in it. */
  fold(category, on) {
    const known = new Set(this.categories.map(({ id }) => id));
    this.entry.folded = [...new Set([...this.entry.folded ?? [], category])].filter((id) => known.has(id) && (id !== category || on));
    this.#keepChoice();
  }

  /** How loud you hear someone in voice channels, in percent. 100 is as loud as they are. `isScreen`: it's for the sound of their screen. */
  setVolume(member, volume, { isScreen = false } = {}) {
    const which = isScreen ? 'screenVolumes' : 'volumes';
    const { [member]: before, ...others } = this.entry[which] ?? {};
    // Those of people who are gone go first.
    const kept = Object.entries(others).filter(([id]) => this.members.has(Number(id)));
    this.entry[which] = Object.fromEntries(volume === 100 ? kept : [...kept, [member, volume]]);
    this.#keepChoice();
  }

  /** Changes what is given. */
  changePrivacy(wish) {
    for (const [name, value] of Object.entries(wish)) if (value !== undefined) this.entry[name] = value;
    this.#keepChoice();
  }

  #keepChoice() {
    this.#book.save();
    this.#changed();
  }

  // ---- Everything else ----

  /**
   * For its owner, while nobody else is there: makes it a server only for calls (`on`), or an ordinary one with channels. Nothing
   * else changes what a server is for this app.
   */
  async setOnlyCalls(on) {
    await this.ask('server.only', { on });
    if (on) Object.assign(this.entry, { only: ONLY_CALLS, converted: true });
    else delete this.entry.only;
    this.#histories.clear();
    this.former.clear();
    this.#book.save();
    // What it can do is different now, and it only says that when someone signs in.
    try { this.adopt(await this.#book.dial({ entry: this.entry })); } catch { this.#session?.close(); }
    return {};
  }

  async invite({ uses, days }) {
    const { invite, addresses } = await this.ask('invite.create', { uses, days });
    // The address that works for you probably works for others too, unless it only means "this computer".
    const all = [...addresses, ...isLoopback(this.#address) ? [] : [this.#address]].map((address) => parseAddress(address)?.text).filter(Boolean);
    const usable = [...new Set(all)].slice(0, MAX_ADDRESSES);
    const about = { name: this.entry.name, only: this.entry.only, expires: count(invite.expires) };
    return { link: makeInviteLink({ serverId: this.id, addresses: usable, code: invite.code, about }), id: invite.id, expires: invite.expires, max: invite.max, onlyHere: usable.every(isLoopback) };
  }
}

/**
 * Notes for which username from your profile you got yours there, see #syncUsername. Whoever comes back has the one from
 * before. If that doesn't fit any more, it's brought up to date like the rest.
 */
function settleUsername(entry, given) {
  if (entry.usernameFor && given && !comesFrom(given, entry.usernameFor)) entry.usernameFor = given;
}

/**
 * All your servers. `data` is what the account file holds: { secrets, servers }. `save()` stores it.
 * `onEvent(kind, value)` tells the page: 'server', 'removed', 'profile', 'message', 'history', 'changed', 'deleted', 'purged', 'typing',
 * 'admitted' (someone has let you in) and 'knock' (someone wants to join a server that you help to run).
 * `profile` is yours, see profile.mjs. `can` tells the servers what this app understands, see shared/protocol.mjs. A request
 * from a member who wants to be your friend comes as 'friend'.
 */
export function createServerBook({ data, save, onEvent, app, profile, can = [], dial = dialServer, retryFactor = 1, awayAfter = AWAY_MS, outside = isOutside, blocked = null }) {
  const links = new Map();
  const pending = new Set();
  let timer = null;

  const book = {
    retryFactor,
    awayAfter,
    outside, // whether an address can be reached over the Internet. Mailboxes need one
    profile,
    blocked, // whom you've blocked, see blocks.mjs
    get status() { return data.status ?? 'online'; },
    emit: onEvent,
    save: () => { Promise.resolve(save()).catch(() => {}); },
    /** In older account files, a name belongs to a server. If there is only one, that name moves to your profile. */
    settleName(entry, name) {
      entry.ownName = data.servers.length > 1 && name !== profile.name;
      if (!entry.ownName && name !== profile.name) {
        profile.change({ name });
        onEvent('profile', profile.snapshot());
      }
      book.save();
    },
    /** Several changes at once reach the page as one. */
    changed(link) {
      if (links.get(link.id) !== link) return;
      pending.add(link);
      timer ??= setTimeout(() => {
        timer = null;
        for (const changed of pending) if (links.get(changed.id) === changed) onEvent('server', changed.snapshot());
        pending.clear();
      }, 20);
    },
    async dial({ entry, signal, join = null, expects = null }) {
      const found = await dial({ addresses: entry.addresses, serverId: entry.id, keys: await keysForServer(data.secrets, entry.id), app, signal, join, expects, can: [APPROVAL, ROLES, PERMITS, KNOWS_ONLY_CALLS, ...can], status: book.status });
      try { return { ...found, welcome: readWelcome(found.session.welcome) }; } catch (error) {
        found.session.close();
        throw error;
      }
    },
  };

  function add(entry) {
    const link = new ServerLink(book, entry);
    links.set(entry.id, link);
    return link;
  }

  async function forget(link) {
    link.stop();
    links.delete(link.id);
    data.servers = data.servers.filter((entry) => entry !== link.entry);
    onEvent('removed', { server: link.id });
    await save();
  }

  for (const entry of data.servers) {
    // Account files from before 0.14.0. Settled now, so a new username in your profile also reaches servers that are offline.
    if (entry.usernameFor === undefined && entry.username && profile.username) entry.usernameFor = entry.username === profile.username ? profile.username : null;
    void add(entry).connect();
  }

  return {
    snapshot: () => [...links.values()].map((link) => link.snapshot()),
    get(id) {
      const link = links.get(id);
      if (!link) throw new SessionError('This server is no longer in your list.', 'unknown');
      return link;
    },
    has: (id) => links.has(id),
    isBlocked: (id, member) => blocked?.has(id, member) === true,
    /** This server runs on this PC now, at `address`. That comes first, and older ones on this PC go. */
    host(id, address) {
      const { entry } = this.get(id);
      entry.hosted = true;
      entry.addresses = [address, ...entry.addresses.filter((other) => !isLoopback(other))].slice(0, MAX_ADDRESSES);
      const link = links.get(id);
      if (link.state === 'online') book.changed(link);
      else void link.retry();
    },
    /** Tries all servers that are offline, without waiting for the next time. */
    retryAll() { for (const link of links.values()) if (['offline', 'waiting'].includes(link.state)) void link.retry(); },
    /**
     * Joins with an invite link. A link to a server you're already in brings its addresses up to date.
     * If someone there has the username from your profile, you get it with a number. `otherUsername` is for servers before
     * 0.14.0, which don't do that. Returns { server, numbered, waiting }, see `numbered` above. `waiting`: someone has to
     * let you in first. The server is in the list already then. `only`: it's only for calls. That's settled here for good, and
     * a link that says so has to be true.
     */
    async join(text, otherUsername = null, signal) {
      const invite = parseInviteLink(text);
      const { name } = profile;
      if (!name) throw new RefusedError('name-not-allowed');
      const username = cleanUsername(otherUsername ?? profile.username);
      if (!username) throw new RefusedError('username-not-allowed');
      const known = links.get(invite.serverId);
      const entry = known?.entry ?? { id: invite.serverId, name: 'Server', addresses: invite.addresses, joined: Date.now() };
      const addresses = [...new Set([...invite.addresses, ...entry.addresses])].slice(0, MAX_ADDRESSES);
      const expects = invite.about?.only ?? null;
      let found = null;
      let wait = null;
      try { found = await book.dial({ entry: { ...entry, addresses }, join: { code: invite.code, name, username, fit: otherUsername === null }, expects, signal }); } catch (error) {
        if (error.code !== 'awaiting-approval' || !error.verified) throw error;
        wait = error;
      }
      entry.addresses = addresses;
      if ((found?.session ?? wait).only === ONLY_CALLS && (!known || expects)) entry.only = ONLY_CALLS;
      if (!known && links.has(entry.id)) { found?.session.close(); return { server: entry.id, numbered: null, ...links.get(entry.id).only && { only: true } }; } // joined twice at once
      if (!known) {
        data.servers.push(entry);
        Object.assign(entry, { ownName: false, usernameFor: username === profile.username ? username : null });
        if (found) settleUsername(entry, found.welcome.members.get(found.welcome.you)?.username);
      }
      const link = known ?? add(entry);
      if (wait) link.hold(wait);
      else link.adopt(found);
      // If saving fails, you're still a member: the page says so, and the same link works again.
      await save();
      return { server: entry.id, numbered: links.get(entry.id)?.numbered ?? null, ...entry.only === ONLY_CALLS && { only: true }, ...wait && { waiting: true } };
    },
    /** Your username on one server. null: the one from your profile again. */
    async chooseUsername(id, wanted) {
      const link = this.get(id);
      const username = cleanUsername(wanted ?? profile.username);
      if (!username) throw new RefusedError('username-not-allowed');
      await link.chooseUsername(wanted === null ? null : username);
      if (profile.username) return {};
      profile.change({ username }); // your first one, so it's yours everywhere
      await save();
      onEvent('profile', profile.snapshot());
      await this.spreadProfile();
      return {};
    },
    async leave(id) {
      const link = this.get(id);
      await link.ask('me.leave');
      await forget(link);
      return {};
    },
    /** Deletes a server for everyone. Only its owner can, and `name` has to be its name. */
    async delete(id, name) {
      const link = this.get(id);
      await link.ask('server.delete', { name });
      await forget(link);
      return {};
    },
    /** Sends your changed profile to all servers. Returns the names of those that didn't take it, with the reason. */
    /** Where you have another username than in your profile, because that one was taken: [{ server, username }]. */
    numbered: () => [...links.values()].filter((link) => link.numbered).map((link) => ({ server: link.entry.name, username: link.numbered })),
    syncStatus: () => Promise.all([...links.values()].map((link) => link.syncStatus())),
    async spreadProfile() {
      const online = [...links.values()].filter((link) => link.state === 'online');
      const results = await Promise.allSettled(online.map((link) => link.syncProfile()));
      return results.flatMap(({ status, reason }, index) => (status === 'rejected' ? [{ id: online[index].id, server: online[index].entry.name, reason: reason.message, code: reason.code }] : []));
    },
    /** Takes a server off your list without telling it, for one that is gone or doesn't let you in. */
    async forget(id) {
      const { entry } = this.get(id);
      if (entry.hosted && !entry.deleted) throw new SessionError('This server runs on your PC. Stop it or delete it instead.', 'hosted');
      // Nobody should let someone in who doesn't want to any more. If the server can't be reached now, it finds that out later.
      if (entry.waiting) void book.dial({ entry, join: { withdraw: true } }).then(({ session }) => session.close(), () => {});
      await forget(this.get(id));
      return {};
    },
    /** You've blocked someone there, so what is new changes. */
    recount: (id) => links.get(id)?.recount(),
    /** The server on this PC was erased, so it goes from the list too. */
    erased: (id) => (links.has(id) ? forget(links.get(id)) : save()),
    close() {
      clearTimeout(timer);
      for (const link of links.values()) link.stop();
      links.clear();
    },
  };
}
