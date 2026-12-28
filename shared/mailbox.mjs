import { sha256, toBase64Url, utf8 } from './crypto.mjs';

/**
 * Mailboxes on a holding server: encrypted messages of friends wait there while someone is offline. SECURITY.md
 * describes what they protect. Instead of signing in, the app opens one after the server's hello:
 *
 *   app -> server  { t: 'mailbox', as, key, pass? }
 *   server -> app  { t: 'welcome', name, addresses, mark, used }  or  { t: 'refused', code }
 *
 * `as` is 'new' (make it if it isn't there yet), 'owner' or 'friend'. `key` is a secret of 32 bytes: the owner's, or the
 * one that a friend got for this mailbox. The server stores only the hashes below. `pass` allows a new mailbox:
 * `mark` changes when the server has lost a mailbox and its owner made it again.
 * { ticket } from a member's connection ('mailbox.ticket'), or { invite } with the code of an invite link.
 *
 * The owner asks: friends { accesses }, list { after }, read { item }, drop { items }, end. The event 'letters' says that
 * something came. A friend leaves things as binary messages (see packLeft) and takes them back with back { items }.
 */

/** In `can`: this server offers mailboxes. */
export const MAILBOXES = 'mailboxes';

const KB = 1024;
const MB = KB * KB;
export const MAILBOX_LIMITS = Object.freeze({
  space: 50 * MB, // for one mailbox
  each: 25 * MB, // of which one friend may use this much
  items: 4000,
  itemsEach: 2000,
  item: 64 * KB + 128, // the largest piece, with its encryption
  file: 10 * MB, // larger files wait until both are online
  days: 30,
  unusedDays: 90,
  friends: 150,
  list: 200,
});

const nameOf = async (purpose, key) => toBase64Url((await sha256(utf8(JSON.stringify([`CaelisLux ${purpose} v1`, key])))).slice(0, 16));
/** What the server knows a mailbox by, and a friend's access to it. Nobody can find the keys from these. */
export const mailboxId = (key) => nameOf('mailbox', key);
export const accessId = (key) => nameOf('mailbox access', key);

/** What a friend leaves: whether it's a letter (0) or a piece of a file (1), its number of 16 bytes, and the contents. */
export function packLeft(part, item, bytes) {
  const data = new Uint8Array(17 + bytes.length);
  data[0] = part ? 1 : 0;
  data.set(item, 1);
  data.set(bytes, 17);
  return data;
}
export function unpackLeft(data) {
  if (data.length < 18 || data.length > 17 + MAILBOX_LIMITS.item || data[0] > 1) return null;
  return { part: data[0] === 1, item: toBase64Url(data.subarray(1, 17)), bytes: data.subarray(17) };
}
