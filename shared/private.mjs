import { fromBase64Url } from './crypto.mjs';
import { FILE_LIMITS, PICTURE_LIMITS, cleanFileName, isFileId } from './files.mjs';
import { MAX_ADDRESSES, parseAddress } from './link.mjs';
import { DESIGNS, cleanBio, cleanColor, cleanMessage, cleanName } from './text.mjs';

/**
 * What two friends' devices say to each other in a private chat. Each side says which protocol numbers it knows, as
 * with servers, and the newest one that both know is used. Both ignore fields and messages they don't know.
 *
 *   hello    { protocol: [oldest, newest], app, side,     always first. These fields must stay as they are
 *              status }                                    see status.mjs, since 0.12.0
 *   status   { status }                                   a new one
 *   profile  { name, bio, color, design, avatar, banner } the pictures as { id, size }, or null
 *   message  { uid, at, text, reply, files, edited }      sent again at every connection until `got` says `whole`. `edited` is a time
 *   edit     { uid, at, text }  ->  edited { uid, at }    a new text for a message of the one who asks, since 0.18.0. The newest `at` counts
 *   got      { uid, whole }                               saved. `whole`: with all its files
 *   refused  { uid }                                      this app can't take that message
 *   delete   { uid }  ->  gone { uid }                    only for messages of the one who asks
 *   get      { number, uid, file, offset }                asks for a file of a message, or without `uid` of the profile
 *            -> pieces with that number, or lost { number }
 *   stop     { number }                                   the file isn't wanted any more
 *   call     { step, id, … }                              ringing, answering and hanging up, see calls.mjs. Since 0.27.0
 *   typing, ping, pong
 *   mailbox  { server, addresses, key }                   where to leave messages while this device is offline. server: null for nowhere
 *   letters  { have, secret, key }  ->  letters-ok { id } agrees on keys for those messages, see ratchet.mjs. `have` is the
 *                                                         agreement this device uses, or null when it wants a new one
 *
 * In a mailbox, a letter holds a list of `message` (each file with its `key` there, if it's in the mailbox too), `got`,
 * `refused`, `delete`, `gone`, `edit` and `edited`.
 *
 * Everything here comes from another person's device and could be anything. These functions return what is allowed,
 * in the form the app expects, or null.
 */

export const OLDEST_PRIVATE = 1;
export const NEWEST_PRIVATE = 1;

export const PRIVATE_LIMITS = Object.freeze({
  friends: 100,
  piece: 64 * 1024, // bytes of a file that travel together
  json: 64 * 1024, // bytes of anything else
});

/** The number of a message, chosen by the device that wrote it. */
export const isUid = (value) => fromBase64Url(value, 16) !== null;
const isCount = (value, most) => Number.isSafeInteger(value) && value >= 1 && value <= most;

/** A message without its files' contents. `now` keeps a wrong clock from putting it into the future. */
export function readPrivateMessage({ uid, at, text, reply = null, files = [], edited }, now = Date.now()) {
  if (!isUid(uid) || !isCount(at, Number.MAX_SAFE_INTEGER) || !Array.isArray(files) || files.length > FILE_LIMITS.perMessage) return null;
  const words = text === '' && files.length ? '' : cleanMessage(text);
  if (words === null || (reply !== null && !isUid(reply))) return null;
  const list = files.map((file) => (isFileId(file?.id) && isCount(file.size, FILE_LIMITS.size) && typeof file.name === 'string' ? { id: file.id, size: file.size, name: cleanFileName(file.name) } : null));
  return list.includes(null) ? null : { uid, at: Math.min(at, now), text: words, reply, files: list, ...isCount(edited, Number.MAX_SAFE_INTEGER) && { edited } };
}

/** A new text for a message. An empty one is only allowed for a message with files, and that's for the store to know. */
export function readEdit({ uid, at, text }) {
  const words = text === '' ? '' : cleanMessage(text);
  return isUid(uid) && isCount(at, Number.MAX_SAFE_INTEGER) && words !== null ? { uid, at, text: words } : null;
}

const readPicture = (value, part) => (isFileId(value?.id) && isCount(value.size, PICTURE_LIMITS[part].animatedBytes) ? { id: value.id, size: value.size } : null);

/** A friend's profile. What isn't allowed is left out, and the rest still counts. */
export function readFriendProfile({ name, bio, color, design, avatar, banner }) {
  return { name: cleanName(name) ?? 'Friend', bio: cleanBio(bio) ?? '', color: cleanColor(color), design: DESIGNS.includes(design) ? design : null,
    avatar: readPicture(avatar, 'avatar'), banner: readPicture(banner, 'banner') };
}

/** Where a friend's messages can be left: { server, addresses, key }, or null for nowhere. Undefined for anything that isn't right. */
export function readMailbox({ server, addresses, key }) {
  if (server === null) return null;
  if (!fromBase64Url(server, 32) || !fromBase64Url(key, 32) || !Array.isArray(addresses) || !addresses.length || addresses.length > MAX_ADDRESSES) return undefined;
  const clean = addresses.map((address) => parseAddress(address)?.text);
  return clean.includes(undefined) ? undefined : { server, addresses: clean, key };
}

export function readGet({ number, uid = null, file, offset }) {
  const whole = isCount(number, 2 ** 32 - 1) && isFileId(file) && (uid === null || isUid(uid));
  return whole && Number.isSafeInteger(offset) && offset >= 0 && offset < FILE_LIMITS.size && offset % PRIVATE_LIMITS.piece === 0 ? { number, uid, file, offset } : null;
}
