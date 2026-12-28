import { ADMIN, OPEN_POWERS, PERMISSIONS, POWERS, givesAll, isPrivate, levelsOf, readRules } from '../../shared/access.mjs';
import { fromBase64Url, randomBytes, toBase64Url, verify } from '../../shared/crypto.mjs';
import { FILE_LIMITS, PICTURE_LIMITS, honestName, isFileId } from '../../shared/files.mjs';
import { isOutside } from '../../shared/link.mjs';
import { MAILBOXES, MAILBOX_LIMITS, accessId, mailboxId, unpackLeft } from '../../shared/mailbox.mjs';
import { APPROVAL, EDITS, FRIENDS, KNOWS_ONLY_CALLS, LEADERS, LEVELS, NUMBERS, OLDEST_PROTOCOL, ONLY_CALLS, PERMITS, ROLES, RefusedError, SEARCH, SIGN, STATUS, USERNAMES, chooseProtocol, deviceApprovalParts, packPart, parseMessage, serverProofParts, signInParts, unpackPart } from '../../shared/protocol.mjs';
import { isRoom } from '../../shared/calls.mjs';
import { SCREENS, SCREEN_LIMITS, UPLOADS } from '../../shared/screen.mjs';
import { createFinder } from '../../shared/search.mjs';
import { isStatus } from '../../shared/status.mjs';
import { CHANNEL_KINDS, VOICE } from '../../shared/voice.mjs';
import { DESIGNS, LIMITS, cleanBio, cleanCategoryName, cleanChannelName, cleanColor, cleanMessage, cleanName, cleanRoleName, cleanServerName, cleanTopic, cleanUsername } from '../../shared/text.mjs';
import { Allowance, Allowances, Counter, addressKey } from './limits.mjs';
import { createVoice } from './voice.mjs';

const SIGN_IN_TIMEOUT = 15_000;
const MAX_CONNECTIONS_PER_MEMBER = 8;
const MAX_INVITE_DAYS = 365;
const DAY = 24 * 60 * 60 * 1000;
const TICKET_TIME = 10 * 60 * 1000;
const MB = 1024 ** 2;
/** How many bytes all files on a server may need, and how many one person's files may. */
export const DEFAULT_STORAGE = Object.freeze({ total: 20 * 1024 * MB, each: 2 * 1024 * MB });

/**
 * What is there on a server that is only for calls, and nothing else: no channels, no messages, no files, no roles, and no way from
 * one member to another. **Whatever is new has to be added here first,** if it belongs there.
 */
const FOR_CALLS = new Set(['call.join', 'ping', 'me.rename', 'me.username', 'me.status', 'me.leave', 'member.kick', 'member.ban', 'member.past', 'ban.list', 'ban.lift',
  'invite.create', 'invite.list', 'invite.revoke', 'server.approval', 'waiting.list', 'waiting.admit', 'waiting.decline', 'server.change', 'server.upload', 'server.mailboxes', 'mailbox.ticket', 'server.only', 'server.delete']);

const refuse = (code) => { throw new RefusedError(code); };
const isId = (value) => Number.isSafeInteger(value) && value > 0;

/**
 * The heart of a server: greets connections, signs people in, answers what they ask and tells everyone what's new.
 *
 * `identity` is { id, key, fingerprint }: the server's ID, its long-term signing key and its TLS certificate's hash.
 * `addresses()` gives those that members can use now, for new invites and for everyone who signs in. Everything a connection sends is untrusted, also after sign-in.
 * `mailboxes` is from mailboxes.mjs. They are only used once the owner has switched them on.
 * `onDelete` is called when the owner deletes the server. It must note that down at once, and do the work afterwards.
 */
export function createHub({ store, files, mailboxes, identity, addresses, app, onDelete, storage = DEFAULT_STORAGE, log = () => {}, signInTimeout = SIGN_IN_TIMEOUT }) {
  const connections = new Set();
  const online = new Map(); // member ID -> their open connections
  const newcomers = new Counter(20); // not signed in yet, per address
  const attempts = new Allowances(40, 1); // new connections, per address
  const messageRate = new Allowances(10, 1.5); // messages, per member
  const inviteRate = new Allowances(10, 0.1);
  const removalRate = new Allowances(10, 1 / 60); // people removed or banned, per member with a role for it
  const statuses = new Map(); // member -> the status they've chosen. Only while they are online, and only in the memory
  const statusRate = new Allowances(10, 1);
  const typingRate = new Allowances(6, 0.5);
  const uploadRate = new Allowances(500 * MB, 2 * MB); // bytes, per member
  const friendRate = new Allowances(5, 1 / 60); // requests to other members
  const requests = new Map(); // 'from to' -> { from, to, answered }: who wants to be whose friend. `answered`: they got a code and are looking for each other
  const ticketRate = new Allowances(5, 5 / (24 * 60 * 60)); // new mailboxes, per member
  const searchRate = new Allowances(30, 3); // steps of a search, per member. Each takes up to 40 ms
  const voiceRate = new Allowances(10, 0.5); // coming into a voice channel, and muting others, per member
  const letterRate = new Allowances(100 * MB, 2 * MB); // bytes that friends leave, per access
  const tickets = new Map(); // ticket -> until when. Nothing here says who got one
  const visitors = new Map(); // mailbox or access -> its open connections
  let closing = false;

  const statusOf = (id) => statuses.get(id) ?? 'online';
  /** Whether the others may know that someone is here. Whoever is hidden looks offline, and nothing may say more than that. */
  const isSeen = (id) => online.has(id) && statusOf(id) !== 'hidden';
  const presence = (id) => (isSeen(id) ? { online: true, status: statusOf(id) } : { online: false });
  /**
   * On a server that is only for calls, members don't learn about each other: they only know themselves and whoever runs the
   * server, but not when those are there. Nothing about a member may go out without asking here.
   */
  const knows = (viewer, id) => !store.onlyCalls || viewer === id || runsServer(viewer) || runsServer(id);
  const seesComing = (viewer, id) => !store.onlyCalls || viewer === id || runsServer(viewer);
  /** A member as `viewer` may know them. */
  const describe = ({ id, number, name, username, role, roles, joined, silenced, bio, color, design, avatar, banner }, viewer) => ({ id, number, name, username, role, roles, joined, ...seesComing(viewer, id) ? presence(id) : { online: false }, ...silenced && { silenced }, bio, color, design, avatar, banner });
  const offersMailboxes = () => Boolean(mailboxes) && store.getMeta('mailboxes') === 'on';
  const offers = () => [...store.onlyCalls ? [] : [FRIENDS, EDITS, SEARCH, LEVELS, LEADERS, VOICE], STATUS, NUMBERS, USERNAMES, APPROVAL, SCREENS, KNOWS_ONLY_CALLS, ...offersMailboxes() ? [MAILBOXES] : []];
  /** Whether everyone new has to wait until someone lets them in. */
  const asksFirst = () => store.getMeta('approval') === 'on';
  /** How many Mbit/s all screens in voice channels and private calls may need together, or null. */
  const upload = () => Number(store.getMeta('upload')) || null;
  /** Whether members can call each other through this server, see shared/calls.mjs. */
  const allowsCalls = () => store.onlyCalls || store.getMeta('calls') !== 'off';
  const kind = () => (store.onlyCalls ? { only: ONLY_CALLS } : {});
  const about = () => ({ ...kind(), name: store.getMeta('name'), picture: store.picture(), approval: asksFirst(), upload: upload(), calls: allowsCalls() });
  const post = (client, message) => client.connection.send(JSON.stringify(message));

  /** `except` is the connection that already knows. `only` and `notTo` are members. */
  function tell(event, { except = null, only = null, notTo = null } = {}) {
    const text = JSON.stringify({ ...event, t: 'event' });
    for (const client of only ? online.get(only) ?? [] : connections) {
      if (client.phase === 'open' && client !== except && client.member !== notTo) client.connection.send(text);
    }
  }
  /** News from a channel. **Everything that has to do with one goes out this way,** so that only those hear it who can see the channel. */
  function tellIn(channel, event, { except = null, notTo = null } = {}) {
    const text = JSON.stringify({ ...event, channel, t: 'event' });
    for (const client of connections) {
      if (client.phase === 'open' && client !== except && client.member !== notTo && store.access(client.member).has(channel)) client.connection.send(text);
    }
  }
  /** News about a member, for those who may hear it. `make(viewer)` gives it. */
  function tellAbout(id, make, { except = null, may = knows } = {}) {
    if (!store.onlyCalls) return tell(make(null), { except });
    for (const client of connections) if (client.phase === 'open' && client !== except && may(client.member, id)) post(client, { ...make(client.member), t: 'event' });
    return undefined;
  }
  const voice = createVoice({ store, tellIn, turnAway, upload: () => upload() && upload() * 125_000, calls: allowsCalls });
  /** Tells the others whether a member is there, and with which status. */
  const tellPresence = (client) => tellAbout(client.member, () => ({ kind: 'presence', id: client.member, ...presence(client.member) }), { except: client, may: seesComing });
  /**
   * The channels and categories as one member may know them. The rules behind them, and those for the whole server, are only
   * for those who can change channels.
   * The others learn that a channel isn't for everyone, and not that there are categories where they can't see anything.
   * Everyone learns what they can do with other people, and what everyone can.
   */
  function channelsFor(member) {
    const [seen, manages, categories, everywhere] = [store.access(member), store.manages(member), store.categories(), store.everywhere()];
    const channels = store.channels().filter(({ id }) => seen.has(id)).map(({ id, name, kind, topic, category, rules }) => {
      const { write, files: attach, moderate, speak, share } = seen.get(id);
      return { id, name, kind, topic, category, limited: isPrivate(levelsOf({ rules }, categories.find((one) => one.id === category), everywhere)), writes: write, attaches: attach, moderates: moderate, ...kind === 'voice' && { speaks: speak, shares: share }, ...manages && { rules } };
    });
    return { channels, categories: categories.filter(({ id }) => manages || channels.some(({ category }) => category === id)).map(({ id, name, rules }) => ({ id, name, ...manages && { rules } })), ...manages && { everywhere }, powers: { yours: store.powers(member), everyone: store.openPowers() } };
  }
  /** A channel with what doesn't belong to its settings: what someone hasn't read there, and who is talking. The app hears of changes on their own. */
  const withNews = (member, channel) => ({ ...channel, ...store.unreadIn(member, channel.id), ...channel.kind === 'voice' && { people: voice.peopleIn(channel.id) } });
  /** Tells everyone about new channels, names, or rules, but only those for whom something is different. Otherwise, a sign that something has happened where they can't look. */
  function tellChannels() {
    for (const client of connections) {
      if (client.phase !== 'open') continue;
      const { channels, ...others } = channelsFor(client.member);
      const known = client.channels;
      const text = JSON.stringify([channels, others]);
      if (text === known.text) continue;
      client.channels = { text, ids: new Set(channels.map(({ id }) => id)) };
      post(client, { t: 'event', kind: 'channels', channels: channels.map((channel) => (known.ids.has(channel.id) ? channel : withNews(client.member, channel))), ...others });
    }
    voice.review();
  }
  const tellRoles = () => tell({ kind: 'roles', roles: store.roles() });
  function tellMember(id, { except = null } = {}) {
    const member = store.member(id);
    tellAbout(id, (viewer) => ({ kind: 'member', member: describe(member, viewer) }), { except });
  }
  /** Changes something about roles and tells everyone, also who has become an admin with it, or isn't one any more. */
  function changeRoles(work) {
    const before = new Map(store.members().map(({ id, role }) => [id, role]));
    work();
    const changed = store.members().filter(({ id, role }) => before.get(id) !== role);
    tellRoles();
    for (const { id } of changed) tellMember(id);
    tellChannels();
    if (changed.some(({ role }) => role === 'admin')) tellWaiting();
  }
  /** Tells the owner and admins how many people wait to be let in. `asked` is the name of one who has just come. */
  function tellWaiting(asked = null) {
    const { length } = store.waiting();
    for (const member of online.keys()) if (runsServer(member)) tell({ kind: 'waiting', count: length, asked }, { only: member });
  }
  const tellServer = () => tell({ kind: 'server', ...about(), can: offers() });

  function turnAway(client, code) {
    // Whoever waits to be let in should know where.
    post(client, { t: 'refused', code, ...code === 'awaiting-approval' && { name: store.getMeta('name') } });
    client.connection.close();
  }

  // ---- Signing in ----

  async function onHello(client, message) {
    const protocol = chooseProtocol(message.protocol);
    if (protocol === null) {
      const newest = Array.isArray(message.protocol) ? message.protocol[1] : 0;
      refuse(newest < OLDEST_PROTOCOL ? 'app-too-old' : 'app-too-new');
    }
    if (!fromBase64Url(message.nonce, 32)) refuse('not-understood');
    client.clientNonce = message.nonce;
    client.serverNonce = toBase64Url(randomBytes(32));
    const key = identity.key.publicText;
    const tls = identity.fingerprint;
    const proof = await identity.key.sign(SIGN.server, serverProofParts({ protocol, key, clientNonce: client.clientNonce, serverNonce: client.serverNonce, tls }));
    client.phase = 'greeted';
    post(client, { t: 'hello', protocol, app, key, nonce: client.serverNonce, tls, proof, ...kind() });
  }

  async function onSignIn(client, { account, device, approval, proof, join, can, status }) {
    const facts = { serverId: identity.id, clientNonce: client.clientNonce, serverNonce: client.serverNonce, tls: identity.fingerprint, account, device };
    if (![account, device, approval, proof].every((value) => typeof value === 'string') ||
        !await verify(account, approval, SIGN.device, deviceApprovalParts(facts)) ||
        !await verify(device, proof, SIGN.signIn, signInParts(facts))) refuse('not-understood');
    if (client.connection.closed || closing) return;
    // Others would show an empty server, and in the list. The invite still works after an update.
    if (store.onlyCalls && !(Array.isArray(can) && can.includes(KNOWS_ONLY_CALLS))) refuse('app-too-old');

    let member = store.memberByAccount(account);
    const isNew = !member || member.leftAt !== null;
    const before = member?.role;
    if (join?.withdraw === true) {
      if (isNew ? store.withdraw(account) : false) tellWaiting();
      // Someone has said yes just before, and their app didn't know yet.
      if (!isNew && member.role !== 'owner' && store.deviceState(member.id, device) === 'approved') signOut(member.id, null, 'not-a-member');
      refuse('not-a-member');
    }
    if (join !== undefined) {
      if (typeof join?.code !== 'string' || join.code.length > 64) refuse('invite-unknown');
      if (!isNew && store.deviceState(member.id, device) !== 'approved') refuse('device-not-approved');
      const username = typeof join.username === 'string' ? cleanUsername(join.username) ?? refuse('username-not-allowed') : null;
      const wasWaiting = store.request(account)?.declined === null;
      const name = cleanName(join.name);
      const id = store.join({ account, device, name, username, fit: join.fit === true, code: join.code, approval: asksFirst(), canWait: Array.isArray(can) && can.includes(APPROVAL) });
      if (id === null) {
        if (!wasWaiting) {
          log('Someone asked to join.');
          tellWaiting(name);
        }
        refuse('awaiting-approval');
      }
      if (wasWaiting) tellWaiting();
      member = store.member(id);
    } else if (isNew) refuse(member?.removed !== 'banned' && store.request(account) ? store.request(account).declined === null ? 'awaiting-approval' : 'declined' : { kicked: 'removed', banned: 'banned' }[member?.removed] ?? 'not-a-member');
    // Linking a second device needs an approval from the first one. That comes with the mobile app.
    if (store.deviceState(member.id, device) !== 'approved') refuse('device-not-approved');

    client.member = member.id;
    client.befriends = Array.isArray(can) && can.includes(FRIENDS);
    client.knowsRoles = Array.isArray(can) && can.includes(ROLES);
    client.knowsPermits = Array.isArray(can) && can.includes(PERMITS);
    client.phase = 'open';
    clearTimeout(client.timer);
    newcomers.remove(client.address);
    const own = online.get(member.id) ?? new Set();
    const wasOnline = own.size > 0;
    const statusBefore = statusOf(member.id);
    if (isStatus(status)) statuses.set(member.id, status);
    own.add(client);
    online.set(member.id, own);
    if (own.size > MAX_CONNECTIONS_PER_MEMBER) own.values().next().value.connection.close();

    const { channels, ...others } = channelsFor(member.id);
    client.channels = { text: JSON.stringify([channels, others]), ids: new Set(channels.map(({ id }) => id)) };
    post(client, {
      t: 'welcome',
      server: { ...about(), addresses: addresses() },
      can: offers(),
      you: member.id,
      status: statusOf(member.id),
      members: store.members().filter(({ id }) => knows(member.id, id)).map((one) => describe(one, member.id)),
      channels: channels.map((channel) => withNews(member.id, channel)),
      ...others,
      roles: store.roles(),
      ...runsServer(member.id) && { waiting: store.waiting().length },
    });
    if (isNew) log(`Member ${member.id} joined.`);
    const newOwner = member.role === 'owner' && before !== 'owner';
    if (isNew || newOwner) for (const other of store.members()) {
      // With a new owner, the old one has just become an admin.
      if (other.id === member.id || (newOwner && other.role === 'admin')) tellMember(other.id, { except: client });
    } else if (wasOnline ? statusOf(member.id) !== statusBefore : isSeen(member.id)) tellPresence(client);
    if (newOwner) tellChannels(); // someone who becomes the owner sees all of them, also over another connection
  }

  /** Someone sees an invite in a chat, and their app asks how many people are here. They don't say who they are, and nothing else is told. */
  function onPeek(client, { code }) {
    if (store.onlyCalls) refuse('only-calls'); // there, members don't learn about each other either
    store.workingInvite(typeof code === 'string' && code.length <= 64 ? code : '');
    const members = store.members();
    post(client, { t: 'welcome', members: members.length, online: members.filter(({ id }) => isSeen(id)).length });
    client.phase = 'left';
    client.connection.close();
  }

  // ---- Voice ----

  /** Opens the connection for sound instead of signing in. The ticket says who comes. */
  function onVoice(client, message) {
    client.seat = voice.sit(client, message);
    client.phase = 'voice';
    clearTimeout(client.timer);
    newcomers.remove(client.address);
    post(client, { t: 'welcome' });
    voice.seated(client.seat);
  }
  function onVoiceAsk(client, message) {
    if (message.t !== 'ask' || !isId(message.id)) refuse('not-understood');
    answer(client, message.id, () => {
      if (!client.rate.take()) refuse('too-fast');
      if (!Object.hasOwn(voice.asks, message.op)) refuse('not-understood');
      return voice.asks[message.op](client.seat, message);
    });
  }

  /** Opens a connection for a screen, for whoever shows it or for someone who watches. */
  function onScreen(client, message) {
    client.screen = voice.screens.open(client, message);
    client.phase = 'screen';
    clearTimeout(client.timer);
    newcomers.remove(client.address);
    if (client.screen.hear) client.connection.allow?.(SCREEN_LIMITS.picture + 100); // only they send pictures
    post(client, { t: 'welcome' });
    client.screen.report();
  }
  function onScreenAsk(client, message) {
    if (message.t !== 'ask' || !isId(message.id)) refuse('not-understood');
    answer(client, message.id, () => {
      if (!client.rate.take()) refuse('too-fast');
      return client.screen.ask(message);
    });
  }

  // ---- Mailboxes ----

  /** Opens a mailbox instead of signing in, for its owner or for a friend who wants to leave something. */
  async function onMailbox(client, { as, key, pass }) {
    if (!offersMailboxes()) refuse('mailbox-off');
    if (!fromBase64Url(key, 32) || !['new', 'owner', 'friend'].includes(as)) refuse('not-understood');
    const access = as === 'friend' ? await accessId(key) : null;
    const id = access ? mailboxes.behind(access) : await mailboxId(key);
    if (client.connection.closed || closing) return;
    if (!offersMailboxes()) refuse('mailbox-off');
    if (id === null || (as === 'owner' && !mailboxes.has(id))) refuse('mailbox-unknown');
    if (as === 'new' && !mailboxes.has(id)) {
      if (!mailboxes.room()) refuse('mailbox-limit');
      if (pass?.ticket !== undefined) {
        const until = tickets.get(pass.ticket);
        tickets.delete(pass.ticket);
        if (!(until > Date.now())) refuse('ticket-unknown');
      } else store.useInvite(typeof pass?.invite === 'string' && pass.invite.length <= 64 ? pass.invite : refuse('ticket-unknown'));
      mailboxes.make(id);
    }
    if (!access) mailboxes.visit(id);
    Object.assign(client, { mailbox: { id, access }, phase: 'mailbox' });
    clearTimeout(client.timer);
    newcomers.remove(client.address);
    const place = access ?? id;
    const others = visitors.get(place) ?? new Set();
    others.add(client);
    visitors.set(place, others);
    if (others.size > MAX_CONNECTIONS_PER_MEMBER) others.values().next().value.connection.close();
    post(client, { t: 'welcome', name: store.getMeta('name'), addresses: addresses().filter(isOutside), mark: mailboxes.markOf(id), ...!access && { used: mailboxes.used(id) } });
  }

  const isItem = (value) => fromBase64Url(value, 16) !== null;
  const itemList = (value, most) => (Array.isArray(value) && value.length <= most && value.every(isItem) ? value : refuse('not-understood'));
  const byOwner = {
    friends({ id }, { accesses }) { mailboxes.allow(id, [...new Set(itemList(accesses, MAILBOX_LIMITS.friends))]); return {}; },
    list({ id }, { after = 0 }) { return Number.isSafeInteger(after) && after >= 0 ? mailboxes.list(id, after) : refuse('not-understood'); },
    read({ id }, { item }) {
      const bytes = (isItem(item) && mailboxes.read(id, item)) || refuse('letter-unknown');
      return { part: bytes, size: bytes.length };
    },
    drop({ id }, { items }) { mailboxes.drop(id, itemList(items, 1000)); return {}; },
    /** The owner doesn't want it any more. */
    end({ id }) { mailboxes.end(id); return {}; },
  };
  const byFriend = {
    back({ id, access }, { items }) { mailboxes.drop(id, itemList(items, 1000), access); return {}; },
  };

  function onMailboxAsk(client, message) {
    if (message.t !== 'ask' || !isId(message.id)) refuse('not-understood');
    const list = client.mailbox.access ? byFriend : byOwner;
    answer(client, message.id, () => {
      if (!(message.op === 'read' ? client.reads : client.rate).take()) refuse('too-fast');
      if (!Object.hasOwn(list, message.op)) refuse('not-understood');
      return list[message.op](client.mailbox, message);
    });
  }
  /** A friend leaves something. Its owner hears about it at once if they're here. */
  function onLetter(client, data) {
    const part = unpackPart(data) ?? refuse('not-understood');
    answer(client, part.id, () => {
      const { id, access } = client.mailbox;
      const left = (access && unpackLeft(part.bytes)) || refuse('not-understood');
      if (!letterRate.take(access, left.bytes.length)) refuse('too-fast');
      if (mailboxes.behind(access) !== id) refuse('mailbox-unknown'); // the access has just ended
      if (mailboxes.put(id, access, left)) for (const owner of visitors.get(id) ?? []) post(owner, { t: 'event', kind: 'letters' });
      return {};
    });
  }
  function closeMailboxes(code) {
    for (const clients of visitors.values()) for (const client of clients) turnAway(client, code);
  }
  const tidying = mailboxes && setInterval(() => { mailboxes.tidy(); for (const [ticket, until] of tickets) if (until < Date.now()) tickets.delete(ticket); }, 60 * 60 * 1000).unref();

  // ---- What members can ask for ----

  /** Deletes files that nothing uses any more from the drive. */
  const tidyFiles = () => files.remove(store.dropUnused());

  /** Looks at a finished upload that should become a picture with these limits. Whoever uses it calls files.keep(). */
  function inspectPicture(client, upload, limits) {
    const found = files.inspect(client, upload, limits);
    if (found.kind === 'picture') return found;
    files.cancel(client, upload);
    return refuse('picture-not-allowed');
  }

  /** After messages were deleted, unread ones may be among them. */
  function refreshUnread(channels) {
    for (const member of online.keys()) for (const channel of channels) if (store.access(member).has(channel)) tell({ kind: 'read', channel, ...store.unreadIn(member, channel) }, { only: member });
  }

  /** Ends someone's membership and signs their devices out. The connection that asked still gets its answer first. */
  function signOut(id, how, code, asking = null) {
    store.leave(id, how);
    voice.remove(id, code);
    tidyFiles();
    const own = [...online.get(id) ?? []];
    for (const client of own) client.phase = 'left'; // nothing more is accepted from them
    const { name, username, number } = store.member(id);
    tellAbout(id, () => ({ kind: 'left', id, name, username, number }));
    for (const client of own) if (client !== asking) turnAway(client, code);
    if (asking) setImmediate(() => asking.connection.close());
  }

  /**
   * The member that someone wants to remove, or change in another way. Admins can't touch each other, and nobody the owner.
   * Whoever is here because of a role can't touch anyone who helps to run the server, see isProtected() in the store. With
   * `left`, it may also be someone who isn't here any more.
   */
  function manageable(client, id, { left = false } = {}) {
    const target = isId(id) ? store.member(id) : refuse('not-understood');
    if (!target || (target.leftAt !== null && !left)) refuse('member-unknown');
    const asking = store.member(client.member).role;
    if (target.id === client.member || target.role === 'owner' || (target.role === 'admin' && asking !== 'owner') || (asking === 'member' && store.isProtected(target.id))) refuse('not-allowed');
    return target;
  }

  /** Refuses channels that someone can't see, with the same words as those that don't exist. `write` and `attach`: they want to write there, or send files. */
  function enter(client, channel, { write = false, attach = false } = {}) {
    const seen = isId(channel) ? store.access(client.member) : refuse('not-understood');
    if (!seen.has(channel)) refuse('channel-unknown');
    const can = seen.get(channel);
    if (write && !can.write) refuse(client.knowsRoles ? 'read-only' : 'not-allowed');
    if (attach && !can.files) refuse(client.knowsPermits ? 'files-not-allowed' : 'not-allowed');
  }
  /** Where a message is, or null when someone can't see it. */
  function visiblePlace(client, message) {
    const place = store.messagePlace(message);
    return place && store.access(client.member).has(place.channel) ? place : null;
  }
  /** Reads who can do what in a place. Everything in it has to be known here. */
  function rulesFrom(value) {
    const rules = readRules(value) ?? refuse('not-understood');
    if (![rules.everyone, ...rules.roles].flatMap(({ yes, no }) => [...yes, ...no]).every((word) => PERMISSIONS.includes(word))) refuse('not-understood');
    const known = new Set(store.roles().map(({ id }) => id));
    if (!rules.roles.every(({ role }) => known.has(role))) refuse('role-unknown');
    return rules;
  }
  const maybe = (value, read) => (value === undefined ? undefined : read(value));
  /** 0.19.0 said with `see` and `write` who can do that. Without a word, the place would be more open than someone wanted. */
  const checkAge = ({ see, write }) => { if (see !== undefined || write !== undefined) refuse('not-understood'); };
  function readPlace({ category, rules, ...rest }) {
    checkAge(rest);
    return { category: maybe(category, (id) => (id === null || isId(id) ? id : refuse('not-understood'))), rules: maybe(rules, rulesFrom) };
  }
  function readCategory({ name, rules, ...rest }) {
    checkAge(rest);
    return { name: cleanCategoryName(name) ?? refuse('category-name'), rules: maybe(rules, rulesFrom) };
  }
  /** What is allowed on the whole server: a list of permissions. */
  /** A list with some of these words, each only once. */
  function readList(list, words) {
    if (!Array.isArray(list) || list.length > words.length || new Set(list).size !== list.length || !list.every((what) => words.includes(what))) refuse('not-understood');
    return words.filter((what) => list.includes(what));
  }
  const readRole = ({ name, color = null, apart = false, manages = false, can, powers }) => ({ name: cleanRoleName(name) ?? refuse('role-name'), color: color === null ? null : cleanColor(color) ?? refuse('not-understood'), apart: apart === true, manages: manages === true,
    can: maybe(can, (list) => readList(list, PERMISSIONS)), powers: maybe(powers, (list) => readList(list, [...POWERS, ADMIN])) });

  const operations = {
    /** `files` is a list of finished uploads: [{ upload, name }]. With files, the text may be empty. */
    'message.send'(client, { channel, nonce, text, files: list = [], reply = null }) {
      if (!isId(channel) || !fromBase64Url(nonce, 16) || (reply !== null && !isId(reply)) || !Array.isArray(list) || new Set(list.map((entry) => entry?.upload)).size !== list.length) refuse('not-understood');
      if (list.length > FILE_LIMITS.perMessage) refuse('too-many-files');
      enter(client, channel, { write: true, attach: list.length > 0 });
      const clean = list.length && text === '' ? '' : cleanMessage(text) ?? refuse('message-not-allowed');
      if (!messageRate.take(client.member)) refuse('too-fast');
      const earlier = store.messageByNonce(client.member, nonce);
      if (earlier) {
        for (const entry of list) files.cancel(client, entry?.upload);
        return { message: earlier };
      }
      if (reply !== null && store.messagePlace(reply)?.channel !== channel) refuse('message-unknown');
      // First every check, then the first change.
      const attached = list.map((entry) => {
        const found = files.inspect(client, entry?.upload);
        return { ...found, name: honestName(entry.name, found.mime) };
      });
      for (const { upload } of list) files.keep(client, upload);
      const { message } = store.addMessage(client.member, channel, nonce, clean, { files: attached, reply });
      tellIn(channel, { kind: 'message', message }, { except: client });
      return { message };
    },
    /** Only the text changes, and only whoever wrote it can do that. With files, it may be empty. */
    'message.edit'(client, { message: id, text }) {
      if (!isId(id)) refuse('not-understood');
      const place = visiblePlace(client, id) ?? refuse('message-unknown');
      if (place.from !== client.member) refuse('not-yours');
      enter(client, place.channel, { write: true });
      const clean = place.files && text === '' ? '' : cleanMessage(text) ?? refuse('message-not-allowed');
      if (!messageRate.take(client.member)) refuse('too-fast');
      const message = store.editMessage(id, clean);
      tellIn(place.channel, { kind: 'edited', message }, { except: client });
      return { message };
    },
    /** People can delete their own messages, and everyone's where they may do that. */
    'message.delete'(client, { message }) {
      if (!isId(message)) refuse('not-understood');
      const place = visiblePlace(client, message);
      if (!place) return {};
      if (place.from !== client.member && !store.access(client.member).get(place.channel).moderate) refuse('not-allowed');
      store.deleteMessage(message);
      tidyFiles();
      tellIn(place.channel, { kind: 'deleted', message }, { except: client });
      refreshUnread([place.channel]);
      return {};
    },
    typing(client, { channel }) {
      enter(client, channel, { write: true });
      if (isSeen(client.member) && typingRate.take(client.member)) tellIn(channel, { kind: 'typing', member: client.member }, { notTo: client.member });
      return {};
    },

    // Files: begin an upload, send its pieces (see onPart), then use its number in a message or your profile.
    'file.begin'(client, { size }) {
      if (!isId(size)) refuse('not-understood');
      if (size > FILE_LIMITS.size) refuse('file-too-big');
      if (store.storageOf(client.member) + files.pending(client) + size > storage.each) refuse('storage-yours');
      if (store.storage() + files.pending() + size > storage.total) refuse('storage-full');
      if (!uploadRate.take(client.member, size)) refuse('too-fast');
      return { upload: files.begin(client, size) };
    },
    'file.cancel'(client, { upload }) {
      files.cancel(client, upload);
      return {};
    },
    /** Answers with the bytes themselves, to those who can see a place where the file is. */
    'file.read'(client, { file, offset, length }) {
      if (!isFileId(file) || !Number.isSafeInteger(offset) || offset < 0 || !isId(length) || length > FILE_LIMITS.readPart) refuse('not-understood');
      const { size } = (store.canLoad(client.member, file) && store.blob(file)) || refuse('file-unknown');
      return { part: files.read(file, offset, length), size };
    },
    /** The newest messages, or those `before` one, `around` one, or `after` one. */
    history(client, { channel, before = null, around = null, after = null, limit = 50 }) {
      const from = [before, around, after].filter((id) => id !== null);
      if (!isId(channel) || from.length > 1 || !from.every(isId) || !isId(limit) || limit > LIMITS.history) refuse('not-understood');
      enter(client, channel);
      return around === null && after === null ? store.history(channel, before, limit) : store.pageFrom(channel, { around, after }, limit);
    },
    /** Looks for words, in one channel or in all of them. The answer may say where to go on, see search() in the store. */
    search(client, { words, channel = null, before = null, limit = 25 }) {
      const fits = createFinder(words);
      if (!fits || (channel !== null && !isId(channel)) || (before !== null && !isId(before)) || !isId(limit) || limit > LIMITS.history) refuse('not-understood');
      if (channel !== null) enter(client, channel);
      if (!searchRate.take(client.member)) refuse('too-fast');
      return store.search(fits, { channel, before, limit, only: store.access(client.member) });
    },
    read(client, { channel, message }) {
      if (!isId(message)) refuse('not-understood');
      enter(client, channel);
      store.markRead(client.member, channel, message);
      const state = store.unreadIn(client.member, channel);
      tell({ kind: 'read', channel, ...state }, { except: client, only: client.member });
      return state;
    },
    'me.rename'(client, { name }) {
      const clean = cleanName(name) ?? refuse('name-not-allowed');
      if (!inviteRate.take(`name ${client.member}`)) refuse('too-fast');
      store.rename(client.member, clean);
      tellMember(client.member, { except: client });
      return { name: clean };
    },
    /** New members bring their username along when they join. With `fit`, one that is taken gets a number. */
    'me.username'(client, { username, fit = false }) {
      const clean = cleanUsername(username) ?? refuse('username-not-allowed');
      if (!inviteRate.take(`name ${client.member}`)) refuse('too-fast');
      const { username: before } = store.member(client.member);
      const chosen = store.chooseUsername(client.member, clean, { fit: fit === true });
      if (chosen !== before) tellMember(client.member, { except: client });
      return { username: chosen };
    },
    /** Only what is given changes. For avatar and banner: the number of an upload, or null for none. */
    'me.profile'(client, wish) {
      const change = {};
      if (wish.bio !== undefined) change.bio = cleanBio(wish.bio) ?? refuse('bio-not-allowed');
      if (wish.color !== undefined) change.color = wish.color === null ? null : cleanColor(wish.color) ?? refuse('not-understood');
      if (wish.design !== undefined) change.design = wish.design === null || DESIGNS.includes(wish.design) ? wish.design : refuse('not-understood');
      if (wish.avatar && wish.avatar === wish.banner) refuse('not-understood');
      if (!inviteRate.take(`profile ${client.member}`)) refuse('too-fast');
      const pictures = ['avatar', 'banner'].filter((part) => wish[part] !== undefined);
      for (const part of pictures) change[part] = wish[part] === null ? null : inspectPicture(client, wish[part], PICTURE_LIMITS[part]);
      for (const part of pictures) if (change[part]) files.keep(client, wish[part]);
      store.changeProfile(client.member, change);
      tidyFiles();
      tellMember(client.member, { except: client });
      return { member: describe(store.member(client.member), client.member) };
    },
    /** The status that the others see, see status.mjs. */
    'me.status'(client, { status }) {
      if (!isStatus(status)) refuse('not-understood');
      if (status === statusOf(client.member)) return {};
      if (!statusRate.take(client.member)) refuse('too-fast');
      statuses.set(client.member, status);
      tellPresence(client);
      return {};
    },
    'me.leave'(client) {
      signOut(client.member, null, 'not-a-member', client);
      log(`Member ${client.member} left.`);
      return {};
    },

    // ---- Friends ----
    // The server only passes these on, between two members who are online. Their private chat then runs without it.
    /** `key` is a temporary public key: the answer is locked with it, so the host can't read it. */
    'friend.ask'(client, { member, key }) {
      if (!isId(member) || member === client.member || !fromBase64Url(key, 32)) refuse('not-understood');
      const target = store.member(member);
      if (!target || target.leftAt !== null) refuse('member-unknown');
      if (!isSeen(member)) refuse('member-offline');
      if (![...online.get(member)].some(({ befriends }) => befriends)) refuse('friends-not-possible');
      const name = `${client.member} ${member}`;
      if (!friendRate.take(client.member)) refuse('too-fast');
      requests.set(name, { from: client.member, to: member });
      tell({ kind: 'friend', step: 'ask', member: client.member, key }, { only: member });
      return {};
    },
    /** `box` is the locked code, or null for no. */
    'friend.answer'(client, { member, box }) {
      if (!isId(member) || (box !== null && !fromBase64Url(box, 64))) refuse('not-understood');
      const name = `${member} ${client.member}`;
      const request = requests.get(name);
      if (!request || request.answered) refuse('request-unknown');
      if (box !== null) request.answered = true;
      else requests.delete(name);
      tell({ kind: 'friend', member: client.member, ...box === null ? { step: 'no' } : { step: 'code', box } }, { only: member });
      return {};
    },
    /** Whoever takes a request back, or couldn't find the other one, says so. */
    'friend.stop'(client, { member }) {
      if (!isId(member)) refuse('not-understood');
      const [mine, theirs] = [`${client.member} ${member}`, `${member} ${client.member}`].map((name) => requests.delete(name));
      if (mine || theirs) tell({ kind: 'friend', step: 'stop', member: client.member }, { only: member });
      return {};
    },

    // ---- Voice ----
    /** Everything after this happens over another connection, see shared/voice.mjs. */
    'voice.join'(client, { channel }) {
      enter(client, channel);
      if (!voiceRate.take(client.member)) refuse('too-fast');
      return { ticket: voice.ticket(client, channel) };
    },
    /** For a private call. The server doesn't know with whom, until both are there. */
    'call.join'(client, { room }) {
      if (!isRoom(room)) refuse('not-understood');
      if (!allowsCalls()) refuse('calls-off');
      if (!voiceRate.take(client.member)) refuse('too-fast');
      return { ticket: voice.ticket(client, room) };
    },
    /** How long the way is. An app asks before a call, because two friends may have several servers in common. */
    ping() { return {}; },
    /** Mutes someone in all voice channels, until someone allows them to talk again. */
    'voice.mute'(client, { member, on }) {
      needsPower(client, 'mute');
      if (typeof on !== 'boolean') refuse('not-understood');
      const { id } = manageable(client, member);
      if (!voiceRate.take(`mute ${client.member}`)) refuse('too-fast');
      store.silence(id, on);
      voice.review();
      tellMember(id);
      log(`Member ${id} was ${on ? 'muted' : 'allowed to talk again'} by member ${client.member}.`);
      return {};
    },
    /** They can come back. Whoever shouldn't has to lose the right to see the channel, or to talk there. */
    'voice.disconnect'(client, { member }) {
      needsPower(client, 'mute');
      const { id } = manageable(client, member);
      if (!voiceRate.take(`mute ${client.member}`)) refuse('too-fast');
      voice.disconnect(id);
      return {};
    },
    /** They can share again. Whoever shouldn't has to be muted, or to lose the right to share. */
    'screen.stop'(client, { member }) {
      needsPower(client, 'mute');
      const { id } = manageable(client, member);
      if (!voiceRate.take(`mute ${client.member}`)) refuse('too-fast');
      voice.stopScreen(id);
      return {};
    },

    // ---- Keeping order ----
    // With a role, someone can do these as well, but not to everyone, see manageable().
    /** Someone who was kicked can come back with an invite. */
    'member.kick'(client, { member }) {
      needsPower(client, 'kick');
      const { id } = manageable(client, member);
      mayRemove(client);
      signOut(id, 'kicked', 'removed');
      log(`Member ${id} was kicked by member ${client.member}.`);
      return {};
    },
    /**
     * With `messages`, everything they wrote is deleted too, in the channels where the one who bans can delete messages. With
     * `link`, the invite link they came with ends. Leaving quickly doesn't save anyone from it.
     */
    'member.ban'(client, { member, messages = false, link = false }) {
      needsPower(client, 'ban');
      const { id, leftAt } = manageable(client, member, { left: true });
      mayRemove(client);
      if (leftAt === null) signOut(id, 'banned', 'banned');
      else store.banLeft(id);
      if (link === true) store.revokeInviteOf(id);
      if (messages === true) {
        const all = runsServer(client.member);
        const channels = store.deleteMessagesOf(id, all ? null : [...store.access(client.member)].filter(([, { moderate }]) => moderate).map(([channel]) => channel));
        tidyFiles();
        // Apps from before 0.23.0 don't look at the channel. They hide the others too, until they load them again.
        if (all) tellAbout(id, () => ({ kind: 'purged', member: id }));
        else for (const channel of channels) tellIn(channel, { kind: 'purged', member: id });
        refreshUnread(channels);
      }
      log(`Member ${id} was banned by member ${client.member}.`);
      return {};
    },
    /** What helps to recognise someone who takes another name, see past() in the store. Also for those who left. */
    'member.past'(client, { member }) {
      needsAdmin(client);
      if (!isId(member) || !store.member(member)) refuse('member-unknown');
      return store.past(member);
    },
    /** Whether members can call each other through this server. Calls that are going on end with it. */
    'server.calls'(client, { on }) {
      needsAdmin(client);
      if (typeof on !== 'boolean') refuse('not-understood');
      store.setMeta('calls', on ? 'on' : 'off');
      tellServer();
      voice.review();
      log(`Member ${client.member} switched private calls ${on ? 'on' : 'off'}.`);
      return {};
    },
    /** How many Mbit/s all screens in voice channels and private calls may need together. Null: no limit. */
    'server.upload'(client, { limit }) {
      needsAdmin(client);
      if (limit !== null && !UPLOADS.includes(limit)) refuse('not-understood');
      store.setMeta('upload', limit === null ? '' : String(limit));
      tellServer();
      voice.screens.review();
      log(`Member ${client.member} set the upload for screens to ${limit === null ? 'no limit' : `${limit} Mbit/s`}.`);
      return {};
    },
    // With approval, an invite link is only a request. Whoever sent one hears the answer the next time their app asks.
    /** Whether everyone new has to wait for a yes. Those who are waiting stay there when it's switched off. */
    'server.approval'(client, { on }) {
      needsAdmin(client);
      if (typeof on !== 'boolean') refuse('not-understood');
      store.setMeta('approval', on ? 'on' : 'off');
      tellServer();
      log(`Member ${client.member} switched approval of new members ${on ? 'on' : 'off'}.`);
      return {};
    },
    'waiting.list'(client) {
      needsAdmin(client);
      return { waiting: store.waiting() };
    },
    'waiting.admit'(client, { request }) {
      needsAdmin(client);
      if (!isId(request)) refuse('not-understood');
      const id = store.admit(request);
      tellMember(id);
      tellWaiting();
      log(`Member ${id} was let in by member ${client.member}.`);
      return { member: id };
    },
    /** With `ban`, they can't ask again until the ban is lifted. */
    'waiting.decline'(client, { request, ban = false }) {
      needsAdmin(client);
      if (!isId(request)) refuse('not-understood');
      store.decline(request, { ban: ban === true });
      tellWaiting();
      return {};
    },
    'ban.list'(client) {
      needsPower(client, 'ban');
      return { banned: store.banned() };
    },
    'ban.lift'(client, { member }) {
      needsPower(client, 'ban');
      if (!isId(member)) refuse('not-understood');
      store.unban(member);
      return {};
    },
    /** The owner makes members admins, or admins members. */
    'member.role'(client, { member, role }) {
      needsOwner(client);
      if (!['admin', 'member'].includes(role)) refuse('not-understood');
      const { id } = manageable(client, member);
      store.setRole(id, role);
      tellMember(id);
      tellChannels();
      if (role === 'admin') tellWaiting();
      return {};
    },

    // ---- Roles ----
    // They say who can do what, and group people in the list. Only the owner and admins make, change and give them.
    /**
     * `color` can be null. `apart`: its people are a group of their own in the list. `manages`: they can manage channels.
     * `can`: what they can do in all channels. `powers`: what they can do with other people, or ADMIN, and only the owner
     * decides about that: whether a role has it, and who has such a role.
     */
    'role.create'(client, wish) {
      needsAdmin(client);
      const found = readRole(wish);
      if (givesAll(found)) needsOwner(client);
      const role = store.createRole(found);
      tellRoles();
      tellChannels();
      return { role };
    },
    'role.change'(client, { role, ...wish }) {
      needsAdmin(client);
      if (!isId(role)) refuse('not-understood');
      const found = readRole(wish);
      if (found.powers && givesAll(found) !== makesAdmins(role)) needsOwner(client);
      changeRoles(() => store.changeRole(role, found));
      return {};
    },
    'role.delete'(client, { role }) {
      needsAdmin(client);
      if (!isId(role)) refuse('not-understood');
      if (makesAdmins(role)) needsOwner(client);
      changeRoles(() => store.deleteRole(role));
      return {};
    },
    /** What everyone can do on the whole server. */
    'role.everyone'(client, { can, powers }) {
      needsAdmin(client);
      store.changeEveryone(readList(can, PERMISSIONS), powers === undefined ? undefined : readList(powers, OPEN_POWERS));
      tellChannels();
      return {};
    },
    /** All roles, the most important one first. */
    'role.order'(client, { roles }) {
      needsAdmin(client);
      if (!Array.isArray(roles)) refuse('not-understood');
      store.orderRoles(roles);
      tellRoles();
      return {};
    },
    /** Gives someone a role (`on`) or takes it away. Admins can do that for themselves and for members, the owner for everyone. */
    'member.give'(client, { member, role, on }) {
      needsAdmin(client);
      if (!isId(role) || typeof on !== 'boolean') refuse('not-understood');
      if (makesAdmins(role)) needsOwner(client);
      const id = member === client.member ? member : manageable(client, member).id;
      const before = store.member(id).role;
      store.giveRole(id, role, on);
      tellMember(id);
      tellChannels();
      if (before === 'member' && store.member(id).role === 'admin') tellWaiting();
      return {};
    },

    // ---- The server, channels and invites ----
    /** Only what is given changes. `picture`: the number of an upload, or null for none. */
    'server.change'(client, { name, picture }) {
      needsAdmin(client);
      const clean = name === undefined && picture !== undefined ? null : cleanServerName(name) ?? refuse('server-name');
      if (!inviteRate.take(`name ${client.member}`)) refuse('too-fast');
      if (picture !== undefined && store.onlyCalls) refuse('only-calls');
      if (picture !== undefined) {
        const found = picture === null ? null : inspectPicture(client, picture, PICTURE_LIMITS.server);
        if (found) files.keep(client, picture);
        store.changePicture(found);
        tidyFiles();
        log(`Member ${client.member} ${found ? 'changed' : 'removed'} the server's picture.`);
      }
      if (clean) {
        store.setMeta('name', clean);
        log(`Member ${client.member} renamed the server to "${clean}".`);
      }
      tellServer();
      return {};
    },
    /** The owner decides whether people can have a mailbox here. Switching it off deletes them, with everything in them. */
    'server.mailboxes'(client, { on }) {
      needsOwner(client);
      if (typeof on !== 'boolean' || !mailboxes) refuse('not-understood');
      store.setMeta('mailboxes', on ? 'on' : 'off');
      if (!on) {
        closeMailboxes('mailbox-off');
        mailboxes.clear();
        tickets.clear();
      }
      tellServer();
      log(`Mailboxes were switched ${on ? 'on' : 'off'}.`);
      return {};
    },
    /**
     * Makes this a server that is only for calls, or an ordinary one again. The members have joined because of what it was, so
     * it only works while the owner is alone.
     */
    'server.only'(client, { on }) {
      needsOwner(client);
      if (typeof on !== 'boolean') refuse('not-understood');
      if (on === store.onlyCalls) return {};
      if (store.members().length > 1 || store.waiting().length) refuse('others-there');
      store.setOnlyCalls(on);
      tidyFiles();
      tellServer();
      tellRoles();
      tellMember(client.member);
      tellChannels();
      log(on ? 'This server is only for calls now.' : 'This server has channels again.');
      return {};
    },
    /** Lets a member make a mailbox. They do that over another connection, and nothing notes that the two belong together. */
    'mailbox.ticket'(client) {
      if (!offersMailboxes()) refuse('mailbox-off');
      if (!ticketRate.take(client.member)) refuse('too-fast');
      const ticket = toBase64Url(randomBytes(16));
      tickets.set(ticket, Date.now() + TICKET_TIME);
      return { ticket };
    },
    /** `category` can be null. Without `rules`, everything in them is open, see access.mjs. `kind`: 'text' or 'voice'. */
    'channel.create'(client, { name, topic = '', kind = 'text', ...place }) {
      needsManager(client);
      if (!CHANNEL_KINDS.includes(kind)) refuse('not-understood');
      const id = store.createChannel(cleanChannelName(name) ?? refuse('channel-name'), cleanTopic(topic) ?? refuse('topic-not-allowed'), { kind, ...readPlace(place) });
      tellChannels();
      return { channel: id };
    },
    /** `category` and `rules` stay as they are when they aren't given. */
    'channel.change'(client, { channel, name, topic = '', ...place }) {
      needsManager(client);
      if (!isId(channel)) refuse('not-understood');
      store.changeChannel(channel, { name: cleanChannelName(name) ?? refuse('channel-name'), topic: cleanTopic(topic) ?? refuse('topic-not-allowed'), ...readPlace(place) });
      tellChannels();
      return {};
    },
    /** All channels and categories in their new order: [{ category, channels }], first those without a category (null). */
    'channel.order'(client, { order }) {
      needsManager(client);
      if (!Array.isArray(order) || !order.every((group) => Array.isArray(group?.channels))) refuse('not-understood');
      store.orderChannels(order.map(({ category, channels }) => ({ category, channels })));
      tellChannels();
      return {};
    },
    'category.create'(client, wish) {
      needsManager(client);
      const category = store.createCategory(readCategory(wish));
      tellChannels();
      return { category };
    },
    'category.change'(client, { category, ...wish }) {
      needsManager(client);
      if (!isId(category)) refuse('not-understood');
      store.changeCategory(category, readCategory(wish));
      tellChannels();
      return {};
    },
    /** Its channels stay. */
    'category.delete'(client, { category }) {
      needsManager(client);
      if (!isId(category)) refuse('not-understood');
      store.deleteCategory(category);
      tellChannels();
      return {};
    },
    /** Only the owner, and only with the server's name, so that it can't happen by mistake. */
    'server.delete'(client, { name }) {
      needsOwner(client);
      if (name !== store.getMeta('name')) refuse('server-name-differs');
      onDelete();
      closing = true;
      for (const other of connections) if (other.phase === 'open') other.phase = 'left'; // nothing more is accepted
      return {};
    },
    'channel.delete'(client, { channel }) {
      needsManager(client);
      if (!isId(channel)) refuse('not-understood');
      store.deleteChannel(channel);
      tidyFiles();
      tellChannels();
      return {};
    },
    /** `uses` and `days`: null means without a limit. */
    'invite.create'(client, { uses = null, days = 7 }) {
      needsPower(client, 'invite');
      if ((uses !== null && (!isId(uses) || uses > 1000)) || (days !== null && (!isId(days) || days > MAX_INVITE_DAYS))) refuse('not-understood');
      if (!inviteRate.take(client.member)) refuse('too-fast');
      return { invite: store.createInvite({ memberId: client.member, uses, lifetimeMs: days === null ? null : days * DAY, limited: !runsServer(client.member) }), addresses: addresses() };
    },
    /** Only the owner and admins see and remove the links of others. */
    'invite.list'(client) {
      needsPower(client, 'invite');
      return { invites: store.invites(runsServer(client.member) ? null : client.member) };
    },
    'invite.revoke'(client, { invite }) {
      needsPower(client, 'invite');
      if (!isId(invite)) refuse('not-understood');
      store.revokeInvite(invite, runsServer(client.member) ? null : client.member);
      return {};
    },
  };

  // Asked every time, because a role can change while someone is connected.
  function runsServer(member) { return ['owner', 'admin'].includes(store.member(member).role); }
  function needsAdmin(client) { if (!runsServer(client.member)) refuse('not-allowed'); }
  function needsOwner(client) { if (store.member(client.member).role !== 'owner') refuse('not-allowed'); }
  const makesAdmins = (role) => store.roles().some((one) => one.id === role && givesAll(one));
  /** For channels and categories: also people with a role for it. */
  function needsManager(client) { if (!store.manages(client.member)) refuse('not-allowed'); }
  /** For inviting, removing and banning people: also people with a role for it. */
  function needsPower(client, what) { if (!store.powers(client.member).includes(what)) refuse('not-allowed'); }
  /** Someone with a role can't empty the whole server at once. */
  function mayRemove(client) { if (!runsServer(client.member) && !removalRate.take(client.member)) refuse('too-fast'); }

  function answer(client, id, work) {
    let result;
    try { result = work(); } catch (error) {
      if (!(error instanceof RefusedError)) log(`A request failed: ${error.stack}`);
      result = { ok: false, code: error instanceof RefusedError ? error.code : 'server-problem' };
    }
    if (result.part) client.connection.send(packPart(id, result.size, result.part));
    else post(client, { ok: true, ...result, t: 'answer', id });
  }

  function onAsk(client, message) {
    if (message.t !== 'ask' || !isId(message.id)) refuse('not-understood');
    answer(client, message.id, () => {
      if (!Object.hasOwn(operations, message.op)) refuse('not-understood');
      if (store.onlyCalls && !FOR_CALLS.has(message.op)) refuse('only-calls');
      // Loading a big file takes hundreds of asks. They have their own allowance, so the chat stays usable meanwhile.
      if (!(message.op === 'file.read' ? client.reads : client.rate).take()) refuse('too-fast');
      return operations[message.op](client, message);
    });
  }

  /** A piece of an upload. How much one can send is limited when the upload begins. */
  function onPart(client, data) {
    const part = unpackPart(data) ?? refuse('not-understood');
    answer(client, part.id, () => { files.write(client, part.number, part.bytes); return {}; });
  }

  // ---- Connections ----

  async function onMessage(client, data) {
    if (client.phase === 'left') return;
    try {
      if (typeof data !== 'string') return client.phase === 'open' ? onPart(client, data) : client.phase === 'voice' ? voice.hear(client.seat, data) : client.phase === 'screen' && client.screen.hear ? client.screen.hear(data) : client.phase === 'mailbox' ? onLetter(client, data) : refuse('not-understood');
      const message = parseMessage(data) ?? refuse('not-understood');
      if (client.phase === 'open') return onAsk(client, message);
      if (client.phase === 'mailbox') return onMailboxAsk(client, message);
      if (client.phase === 'voice') return onVoiceAsk(client, message);
      if (client.phase === 'screen') return onScreenAsk(client, message);
      const step = client.phase === 'new' && message.t === 'hello' ? onHello : client.phase === 'greeted' && message.t === 'sign-in' ? onSignIn : client.phase === 'greeted' && message.t === 'mailbox' ? onMailbox : client.phase === 'greeted' && message.t === 'voice' ? onVoice : client.phase === 'greeted' && message.t === 'peek' ? onPeek : client.phase === 'greeted' && message.t === 'screen' ? onScreen : refuse('not-understood');
      client.phase = 'busy'; // anything sent before we answer is refused
      await step(client, message);
    } catch (error) {
      if (!(error instanceof RefusedError)) log(`A sign-in failed: ${error.stack}`);
      turnAway(client, error instanceof RefusedError ? error.code : 'server-problem');
    }
  }

  function onClose(client) {
    connections.delete(client);
    clearTimeout(client.timer);
    files.forget(client);
    voice.ended(client);
    if (client.seat || client.screen) return undefined;
    if (client.mailbox) {
      const place = client.mailbox.access ?? client.mailbox.id;
      const others = visitors.get(place);
      others?.delete(client);
      if (others?.size === 0) visitors.delete(place);
      return;
    }
    if (!client.member) return newcomers.remove(client.address);
    const own = online.get(client.member);
    own?.delete(client);
    if (own?.size === 0) {
      const seen = isSeen(client.member);
      online.delete(client.member);
      statuses.delete(client.member);
      for (const [name, { from, to, answered }] of requests) {
        if (from !== client.member && to !== client.member) continue;
        requests.delete(name);
        if (answered) continue; // from here on, they don't need the server
        tell({ kind: 'friend', step: 'stop', member: client.member }, { only: from === client.member ? to : from });
      }
      if (!closing && seen) tellAbout(client.member, () => ({ kind: 'presence', id: client.member, online: false }), { may: seesComing });
    }
  }

  return {
    /** Takes a new connection (see node/websocket.mjs). */
    welcome(connection) {
      const client = { connection, phase: 'new', member: null, mailbox: null, seat: null, address: addressKey(connection.address), rate: new Allowance(60, 15), reads: new Allowance(400, 60) };
      if (closing || !attempts.take(client.address) || !newcomers.add(client.address)) {
        post(client, { t: 'refused', code: closing ? 'closing' : 'too-fast' });
        connection.close();
        return;
      }
      connections.add(client);
      client.timer = setTimeout(() => connection.close(), signInTimeout);
      connection.onmessage = (data) => { onMessage(client, data); };
      connection.onclose = () => onClose(client);
    },
    /** `code` is for members. Someone who hasn't signed in yet only hears that the server is closing. */
    close(code = 'closing') {
      closing = true;
      clearInterval(tidying);
      voice.close();
      for (const client of connections) turnAway(client, client.member || client.mailbox ? code : 'closing');
    },
  };
}
