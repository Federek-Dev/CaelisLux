import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, sign, verify } from 'node:crypto';
import { WORDS } from './wordlist.mjs';

/**
 * Keys for private chats, all made with Node's own crypto. SECURITY.md explains what each one is for. Addresses,
 * words and codes come from an earlier app, with labels of their own, so nothing made here means anything there.
 */

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');
const SPKI_X25519 = Buffer.from('302a300506032b656e032100', 'hex');
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const WORD_INDEX = new Map(WORDS.map((word, index) => [word, index]));
const PREFIX_INDEX = new Map(WORDS.map((word, index) => [word.slice(0, 4), index]));

/** Something is wrong with a code that someone typed. The message is shown as it is. */
export class CodeError extends Error {
  constructor(message) { super(message); this.code = 'code'; }
}

const exact = (bytes, length) => bytes instanceof Uint8Array && bytes.length === length;
const need = (bytes, length) => { if (!exact(bytes, length)) throw new TypeError(`Expected ${length} bytes.`); return bytes; };
const hkdf = (key, purpose, length = 32) => Buffer.from(hkdfSync('sha256', key, Buffer.alloc(32), Buffer.from(purpose), length));

export function base32Encode(bytes) {
  let [bits, value, output] = [0, 0, ''];
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      output += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return bits ? output + BASE32[(value << (5 - bits)) & 31] : output;
}

/** Strict: every byte string has exactly one spelling. Null for anything else. */
export function base32Decode(text) {
  const bytes = [];
  let [bits, value] = [0, 0];
  for (const char of text) {
    const index = BASE32.indexOf(char);
    if (index < 0) return null;
    value = ((value << 5) | index) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return bits >= 5 || (value & ((1 << bits) - 1)) !== 0 ? null : Buffer.from(bytes);
}

// ---- Tor addresses: Ed25519 keys ----

function addressOf(publicKey) {
  const version = Buffer.from([3]);
  const checksum = createHash('sha3-256').update(Buffer.concat([Buffer.from('.onion checksum'), publicKey, version])).digest().subarray(0, 2);
  return `${base32Encode(Buffer.concat([publicKey, checksum, version]))}.onion`;
}

/** The public key inside a Tor address, or null if the address is wrong. */
export function keyOfAddress(address) {
  const match = /^([a-z2-7]{56})\.onion$/.exec(typeof address === 'string' ? address : '');
  const bytes = match && base32Decode(match[1]);
  if (!bytes || bytes.length !== 35) return null;
  const publicKey = Buffer.from(bytes.subarray(0, 32));
  return addressOf(publicKey) === address ? publicKey : null;
}

const signingKey = (seed) => createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, need(seed, 32)]), format: 'der', type: 'pkcs8' });

/** The Tor address that belongs to 32 secret bytes, and the key in the form Tor wants (SHA-512 of the seed, clamped). */
export function onionFromSeed(seed) {
  const publicKey = Buffer.from(createPublicKey(signingKey(seed)).export({ format: 'jwk' }).x, 'base64url');
  const expanded = createHash('sha512').update(seed).digest();
  expanded[0] &= 248;
  expanded[31] = (expanded[31] & 63) | 64;
  return { address: addressOf(publicKey), torKey: expanded.toString('base64') };
}

/** Signs with the key of a Tor address, which proves that the address is one's own. */
const labelled = (label, parts) => Buffer.from(JSON.stringify([label, ...parts]));
export const signAsAddress = (seed, label, parts) => sign(null, labelled(label, parts), signingKey(seed)).toString('base64url');
export function signedByAddress(address, signature, label, parts) {
  const publicKey = keyOfAddress(address);
  if (!publicKey || typeof signature !== 'string' || !/^[\w-]{86}$/.test(signature)) return false;
  try {
    return verify(null, labelled(label, parts), createPublicKey({ key: Buffer.concat([SPKI_ED25519, publicKey]), format: 'der', type: 'spki' }), Buffer.from(signature, 'base64url'));
  } catch { return false; }
}

// ---- Gate keys: with them, Tor lets only friends in ----

export function newGateKey() {
  const { privateKey } = generateKeyPairSync('x25519');
  const { d, x } = privateKey.export({ format: 'jwk' });
  return { privateKey: Buffer.from(d, 'base64url'), publicKey: Buffer.from(x, 'base64url') };
}

/** What two X25519 keys have in common. Throws for the few public keys that would give a secret everybody knows. */
export function agree(privateKey, publicKey) {
  const shared = diffieHellman({ privateKey: createPrivateKey({ key: Buffer.concat([PKCS8_X25519, need(privateKey, 32)]), format: 'der', type: 'pkcs8' }),
    publicKey: createPublicKey({ key: Buffer.concat([SPKI_X25519, need(publicKey, 32)]), format: 'der', type: 'spki' }) });
  if (shared.every((byte) => byte === 0)) throw new TypeError('This key can’t be used.');
  return shared;
}

/** A gate key as Tor wants to have it. */
export const gateName = (publicKey) => base32Encode(publicKey);

/** Whether a friend's public key can be used. A few special ones would give a secret that everybody knows. */
export function isGateKey(publicKey) {
  try { return Boolean(agree(randomBytes(32), publicKey)); } catch { return false; }
}

// ---- Requests from servers ----

/** Both halves give the same key, and only for this server and these two people. It locks one single code, so the nonce can be fixed. */
function requestKey(privateKey, publicKey, about, asker, answerer) {
  return hkdf(agree(privateKey, publicKey), `CaelisLux friend request v1 ${JSON.stringify([...about, asker.toString('base64url'), answerer.toString('base64url')])}`);
}
const NO_NONCE = Buffer.alloc(12);

/** Locks a one-time code for the person who asked, so the server that passes it on can't read it. `theirs` is their public key. */
export function sealCode(secret, theirs, about) {
  const mine = newGateKey();
  const cipher = createCipheriv('aes-256-gcm', requestKey(mine.privateKey, theirs, about, theirs, mine.publicKey), NO_NONCE);
  return Buffer.concat([mine.publicKey, cipher.update(need(secret, 16)), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}

/** The code inside, or null if it isn't meant for this request. `mine` is the key pair that was made for asking. */
export function openCode(box, mine, about) {
  const bytes = typeof box === 'string' && /^[\w-]{86}$/.test(box) ? Buffer.from(box, 'base64url') : null;
  if (bytes?.length !== 64) return null;
  try {
    const theirs = bytes.subarray(0, 32);
    const decipher = createDecipheriv('aes-256-gcm', requestKey(mine.privateKey, theirs, about, mine.publicKey, theirs), NO_NONCE, { authTagLength: 16 });
    decipher.setAuthTag(bytes.subarray(48));
    return Buffer.concat([decipher.update(bytes.subarray(32, 48)), decipher.final()]);
  } catch { return null; }
}

// ---- Friendship ----

/** The friendship key, from what both sides contributed: { address, secret } of the one who made the code and of the guest. */
export function friendshipKey(maker, guest) {
  return hkdf(Buffer.concat([need(maker.secret, 32), need(guest.secret, 32)]), `CaelisLux friendship v1 ${maker.address} ${guest.address}`);
}

/**
 * The key and name of a connection in one direction. With one key for both, someone could connect your own app to
 * itself and make it look like your friend.
 */
export function connectionKeys(friendship, from, to) {
  const direction = `${from} ${to}`;
  return { psk: hkdf(need(friendship, 32), `CaelisLux connection key v1 ${direction}`), identity: hkdf(friendship, `CaelisLux connection name v1 ${direction}`, 18).toString('base64url') };
}

/** The key that lets one friend leave things in your mailbox. Neither the server nor other friends can work it out. */
export const mailboxAccess = (secret, friendship) => hkdf(Buffer.concat([need(Buffer.from(secret, 'base64url'), 32), need(Buffer.from(friendship, 'base64url'), 32)]), 'CaelisLux mailbox access v1').toString('base64url');

/** Six words that both people can compare. They are the same on both sides only if nobody sat in between. */
export function safetyWords(friendship, one, other) {
  return bitsToWords(hkdf(need(friendship, 32), `CaelisLux safety words v1 ${[one, other].sort().join(' ')}`), 6);
}

function bitsToWords(bytes, count) {
  return Array.from({ length: count }, (_, index) => {
    let value = 0;
    for (let bit = index * 11; bit < index * 11 + 11; bit++) value = (value << 1) | ((bytes[bit >> 3] >> (7 - (bit & 7))) & 1);
    return WORDS[value];
  });
}

// ---- One-time codes ----

export const newCode = () => randomBytes(16);
const checksum = (secret) => createHash('sha256').update(secret).digest()[0];
const withChecksum = (secret) => Buffer.concat([need(secret, 16), Buffer.from([checksum(secret)])]);

/** A code as 12 words (the usual BIP-39 way), and as 28 letters and digits in groups of four. */
export const codeWords = (secret) => bitsToWords(withChecksum(secret), 12);
export const codeText = (secret) => base32Encode(withChecksum(secret)).toUpperCase().match(/.{1,4}/g).join('-');

const TYPO = { 0: 'o', 1: 'i', 8: 'b' };

/** Reads a code in either form. Throws a CodeError that says what is wrong with it. */
export function parseCode(input) {
  if (typeof input !== 'string' || !input.trim()) throw new CodeError('Paste the code your friend gave you.');
  if (input.length > 400) throw new CodeError('This is too long for a code. It has 28 letters and numbers, or 12 words.');
  const words = input.toLowerCase().replace(/\b\d+[.)]/g, ' ').split(/[\s,;]+/).filter(Boolean);
  if (words.every((word) => /^[a-z]+$/.test(word)) && (words.length >= 9 || words.some((word) => word.length !== 4)) && words.length > 1) {
    if (words.length !== 12) throw new CodeError(`A code has 12 words, but this has ${words.length}.`);
    const bytes = Buffer.alloc(17);
    words.forEach((word, position) => {
      const index = WORD_INDEX.get(word) ?? (word.length >= 4 ? PREFIX_INDEX.get(word.slice(0, 4)) : undefined);
      if (index === undefined) throw new CodeError(`Word ${position + 1} (“${word}”) isn’t one of the words used in codes. Check its spelling.`);
      for (let bit = 0; bit < 11; bit++) if ((index >> (10 - bit)) & 1) bytes[(position * 11 + bit) >> 3] |= 1 << (7 - ((position * 11 + bit) & 7));
    });
    const secret = Buffer.from(bytes.subarray(0, 16));
    if ((bytes[16] & 0xf0) !== (checksum(secret) & 0xf0)) throw new CodeError('These words don’t make a valid code. Check them, and their order.');
    return secret;
  }
  const text = input.toLowerCase().replace(/[\s-]/g, '').replace(/[018]/g, (char) => TYPO[char]);
  if (text.startsWith('caelislux:')) throw new CodeError('This is an invite link for a server. A friend’s code has 28 letters and numbers, or 12 words.');
  if (!/^[a-z2-7]+$/.test(text)) throw new CodeError('Codes only have the letters A to Z and the digits 2 to 7.');
  if (text.length !== 28) throw new CodeError(`A code has 28 letters and numbers, but this has ${text.length}.`);
  const bytes = base32Decode(text);
  const secret = bytes && Buffer.from(bytes.subarray(0, 16));
  if (!secret || bytes[16] !== checksum(secret)) throw new CodeError('This code isn’t right. Check it for typos.');
  return secret;
}

/** What both sides make from a code: the temporary Tor address where they meet, and the key for that connection. */
export function meetingPoint(secret) {
  const onion = onionFromSeed(hkdf(need(secret, 16), 'CaelisLux code address v1'));
  return { ...onion, psk: hkdf(secret, 'CaelisLux code key v1'), identity: hkdf(secret, 'CaelisLux code name v1', 18).toString('base64url') };
}
