/**
 * The language between the app and a server: JSON messages over a WebSocket.
 *
 *   app -> server  { t: 'hello', protocol: [oldest, newest], app, nonce }
 *   server -> app  { t: 'hello', protocol, app, key, nonce, tls, proof, only? }  the server proves who it is
 *   app -> server  { t: 'sign-in', account, device, approval, proof, join?, can? }  the app proves who it is
 *   server -> app  { t: 'welcome', ... }  or  { t: 'refused', code }
 *   then           { t: 'ask', id, op, ... } -> { t: 'answer', id, ok, ... }  and  { t: 'event', kind, ... }
 *
 * Pieces of files travel as binary messages, see packPart below.
 *
 * Slightly different versions must work together. Each side says which protocol numbers it knows, and the newest one
 * that both know is used. The first two fields of the hello must stay as they are in every later version.
 * New fields and new events may be added at any time: both sides ignore what they don't know. Where the other side has to
 * know something new, it says so: `can` in the sign-in and in the welcome lists it, see FRIENDS.
 *
 * After the server's hello, an app can also open a mailbox instead of signing in, see mailbox.mjs, or a connection for
 * voice, see voice.mjs. Private calls use that one too, see calls.mjs.
 *
 * Or it only looks at an invite, with { t: 'peek', code } (since 0.28.0). Then the welcome is { members, online }, two numbers for the
 * card in a chat, and the connection ends. The server doesn't learn who asks.
 */

export const OLDEST_PROTOCOL = 1;
export const NEWEST_PROTOCOL = 1;
export const SOCKET_PATH = '/caelislux';

/** In `can`: passing on requests between members who want to be friends, or receiving them. */
export const FRIENDS = 'friends';
/** Servers with this tell the others which status someone has chosen, see status.mjs. */
export const STATUS = 'status';
/**
 * Servers with this let people change their username, and add a number to one that is taken when the app asks for it with
 * `fit`. Before 0.14.0, a username stayed forever.
 */
export const USERNAMES = 'usernames';
/** Servers with this let people change what they've written. Everyone hears of it as `edited`, with the whole message. */
export const EDITS = 'edits';
/** Servers with this can be searched, and show the messages around one that is far back. */
export const SEARCH = 'search';
/**
 * Servers with this can let people in one by one. Until then, they refuse them with `awaiting-approval`. An app with this
 * keeps asking, and the others only hear that they're too old.
 */
export const APPROVAL = 'approval';
/**
 * Servers with this have roles, and categories for their channels, see access.mjs. Everyone only gets the channels they can
 * see. An app with this knows the refusal `read-only`, and the others hear `not-allowed`.
 */
export const ROLES = 'roles';
/**
 * Servers with this have rules for more than seeing and writing, a rule for each role, and roles that can manage channels.
 * They don't offer `roles` any more, because an app that only knows that would change the rules in a way they don't
 * understand. An app with this knows the refusal `files-not-allowed`, and the others hear `not-allowed`.
 */
export const PERMITS = 'permissions';
/**
 * Servers with this have rules that can leave something open, for the category or for what is usual (since 0.21.0). They
 * don't offer `permissions` any more: an app from 0.20.0 doesn't understand these rules, so it shouldn't change them.
 */
export const LEVELS = 'levels';
/** The server knows roles that make their people admins (since 0.24.0), see ADMIN in access.mjs. */
export const LEADERS = 'leaders';
/**
 * A server that is only for calls (since 0.28.0) says `only: 'calls'` in its hello, so that an app knows it before it says who it
 * is. It has no channels, and its members don't learn about each other. Apps that know that have it in `can` too, and the
 * others are refused, because they would show an empty server.
 */
export const ONLY_CALLS = 'calls';
export const KNOWS_ONLY_CALLS = 'only-calls';
/** Servers with this give every member a number, see memberNumber(). Admins can also ask for someone's past there. */
export const NUMBERS = 'numbers';

/**
 * The ID that people see: six digits, for example 482917. Each server picks its own at random and never changes it, so it
 * stays when someone takes another name, and two servers can't tell by it that they know the same person.
 */
export const memberNumber = (value) => (Number.isInteger(value) && value >= 100_000 && value <= 999_999 ? value : null);

/** The newest protocol both sides know, or null. */
export function chooseProtocol(range, oldest = OLDEST_PROTOCOL, newest = NEWEST_PROTOCOL) {
  if (!Array.isArray(range) || range.length !== 2 || !range.every((n) => Number.isSafeInteger(n) && n > 0) || range[0] > range[1]) return null;
  const chosen = Math.min(range[1], newest);
  return chosen >= Math.max(range[0], oldest) ? chosen : null;
}

// What each signature is for. A signature made for one purpose is worthless for any other.
export const SIGN = Object.freeze({
  server: 'CaelisLux server v1',
  device: 'CaelisLux device v1',
  signIn: 'CaelisLux sign-in v1',
});

export const serverProofParts = ({ protocol, key, clientNonce, serverNonce, tls }) => [String(protocol), key, clientNonce, serverNonce, tls];
export const deviceApprovalParts = ({ serverId, account, device }) => [serverId, account, device];
export const signInParts = ({ serverId, clientNonce, serverNonce, tls, account, device }) => [serverId, clientNonce, serverNonce, tls, account, device];

/**
 * Why a server says no. Only the code travels, and the app shows its own words for it, so a server can't put
 * text of its own into the app's messages.
 */
export const REASONS = Object.freeze({
  'app-too-old': 'This server needs a newer CaelisLux. Update the app and try again.',
  'app-too-new': 'This server runs an older CaelisLux. Ask the host to update it.',
  'not-a-member': 'You are not a member of this server. You need an invite link.',
  'device-not-approved': 'This device isn’t approved for your account on this server.',
  removed: 'You were kicked from this server. To come back, you need a new invite.',
  banned: 'You are banned from this server.',
  deleted: 'The owner deleted it, with all its messages and files.',
  'awaiting-approval': 'The owner or an admin has to let you in first.',
  declined: 'The owner or an admin declined your request to join.',
  'waiting-limit': 'Too many people are waiting to be let in there. Try again later.',
  'waiting-unknown': 'This request isn’t open any more. Maybe another admin was faster.',
  'invite-unknown': 'This invite doesn’t work any more. Ask for a new one.',
  'invite-expired': 'This invite has expired. Ask for a new one.',
  'invite-used': 'This invite has been used up. Ask for a new one.',
  'name-not-allowed': 'Names have 2 to 32 characters, without @ and invisible ones.',
  'name-taken': 'Someone on this server already has this name. Choose another one.', // only from servers before 0.3.0
  'username-not-allowed': 'Usernames have 2 to 20 characters: a to z, 0 to 9, and single dots or underscores in between.',
  'username-taken': 'Someone on this server already has this username, or one that looks almost the same. Choose another one.',
  'username-fixed': 'This server is too old to change your username. Its host has to update it to 0.14.0 or later first.',
  'username-wait': 'You can change your username only once a day on a server. Try again tomorrow, or take back one you had before.',
  'server-full': 'This server is full.',
  'too-fast': 'That was a bit too fast. Wait a moment and try again.',
  'not-allowed': 'You aren’t allowed to do that on this server.',
  'server-name': 'Server names have 1 to 40 characters.',
  'server-name-differs': 'That isn’t the name of this server.',
  'channel-unknown': 'This channel doesn’t exist any more.',
  'channel-name': 'Channel names have 1 to 32 characters.',
  'channel-name-taken': 'There is already a channel with this name.',
  'channel-last': 'A server needs at least one channel.',
  'channel-limit': 'This server has the most channels it can have.',
  'read-only': 'You can’t write in this channel.',
  'files-not-allowed': 'You can’t send pictures or files in this channel.',
  'order-outdated': 'Someone else has just changed the channels or roles. Try again.',
  'role-unknown': 'This role doesn’t exist any more.',
  'role-name': 'Names of roles have 1 to 32 characters.',
  'role-name-taken': 'There is already a role with this name.',
  'role-limit': 'This server has the most roles it can have.',
  'category-unknown': 'This category doesn’t exist any more.',
  'category-name': 'Names of categories have 1 to 32 characters.',
  'category-limit': 'This server has the most categories it can have.',
  'invite-limit': 'There are too many open invites. Remove one first.',
  'invites-yours': 'You already have five open invites here. Remove one first.',
  'invites-full': 'This server has too many open invites at the moment. An admin can remove some.',
  'topic-not-allowed': 'A topic has up to 200 characters.',
  'message-not-allowed': 'Messages have up to 4,000 characters.',
  'message-unknown': 'This message doesn’t exist any more.',
  'not-yours': 'You can only change your own messages.',
  'file-unknown': 'This file doesn’t exist any more.',
  'file-too-big': 'Files can have up to 50 MB.',
  'too-many-files': 'A message can have up to 10 files.',
  'upload-unknown': 'The file didn’t arrive completely. Try again.',
  'storage-full': 'This server has no room left for files. Tell the host.',
  'storage-yours': 'You’ve used up your space for files on this server. Delete some of your messages with files to make room.',
  'picture-not-allowed': 'This picture can’t be used. It has to be a PNG, JPEG or GIF and not too big.',
  'bio-not-allowed': 'The text about you can have up to 300 characters.',
  'member-unknown': 'This person isn’t on the server any more.',
  'member-offline': 'They’re offline. You can ask once you’re both online.',
  'friends-not-possible': 'They can’t get requests yet. Their CaelisLux needs an update first.',
  'request-declined': 'They declined an earlier request, and this server makes you wait a day after that. It no longer does with version 0.16.1.', // only older servers
  'request-unknown': 'This request isn’t open any more.',
  'mailbox-off': 'This server doesn’t offer mailboxes.',
  'mailbox-unknown': 'This mailbox doesn’t exist any more.',
  'mailbox-full': 'The mailbox is full.',
  'mailbox-limit': 'This server has no room for another mailbox.',
  'letter-unknown': 'This isn’t in the mailbox any more.',
  'ticket-unknown': 'The server didn’t accept this in time. Try again.',
  'voice-full': 'This voice channel is full.',
  'voice-elsewhere': 'You’re in a voice channel on another device now.',
  'voice-removed': 'You were disconnected from the voice channel.',
  'calls-off': 'The host of this server has switched private calls off.',
  'only-calls': 'This server is only for calls.',
  'others-there': 'That only works while nobody else is on the server, and nobody is waiting to be let in.',
  'call-ended': 'Your friend has hung up.',
  'screen-not-allowed': 'You can’t share your screen in this channel.',
  'screen-limit': 'Too many people are sharing their screen here at the moment.',
  'screen-full': 'So many people are watching screens on this server that there’s no room for more.',
  'screen-ended': 'They’ve stopped sharing their screen.',
  'screen-stopped': 'Someone who looks after this server has stopped your screen.',
  'owner-stays': 'The owner can’t leave the server.',
  'not-understood': 'The server didn’t understand this. One of you may need an update.',
  'server-problem': 'The server had a problem. Try again in a moment.',
  closing: 'The server is shutting down.',
});

export class RefusedError extends Error {
  constructor(code) {
    const known = typeof code === 'string' && Object.hasOwn(REASONS, code) ? code : 'server-problem'; // it can come from outside
    super(REASONS[known]);
    this.code = known;
  }
}

/**
 * A piece of a file: two numbers of 4 bytes, then the contents. The first is the ask's ID, in both directions. The
 * second is the upload's number when the app sends, and the size of the whole file when the server answers.
 */
export function packPart(id, number, bytes) {
  const data = new Uint8Array(8 + bytes.length);
  const view = new DataView(data.buffer);
  view.setUint32(0, id);
  view.setUint32(4, number);
  data.set(bytes, 8);
  return data;
}
export function unpackPart(data) {
  if (data.length < 8) return null;
  const view = new DataView(data.buffer, data.byteOffset, 8);
  return { id: view.getUint32(0), number: view.getUint32(4), bytes: data.subarray(8) };
}

/** Parses one message. Returns an object with a text `t`, or null for anything else. */
export function parseMessage(text) {
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  return value && typeof value === 'object' && !Array.isArray(value) && typeof value.t === 'string' ? value : null;
}
