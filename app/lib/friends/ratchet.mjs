import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { agree, newGateKey } from './keys.mjs';

/**
 * The Double Ratchet, as published by Signal (https://signal.org/docs/specifications/doubleratchet/), for messages that
 * wait in a mailbox. Every letter has its own key, which is deleted after use, and every answer mixes a new X25519
 * exchange in. SECURITY.md explains what for.
 *
 * Both devices start from secrets that they exchanged while they were connected. As the specification suggests, the
 * second one also gets a first sending key from there, so both can write at once.
 *
 * The state is plain data. seal() and open() return the next state and never change the one they got: the caller saves it
 * together with what came out, or keeps the old one when that fails. A letter must not leave before its state is saved.
 *
 * A letter: 1 (the format), a nonce of 12 bytes, the encrypted head (the sender's present public key, how many letters came
 * before with the last one, and this letter's number), and the encrypted contents.
 */

const FORMAT = 1;
const HEAD = 40;
const START = 1 + 12 + HEAD + 16;
export const LETTER_OVERHEAD = START + 16;
const MOST_SKIPPED = 1000; // letters that may be missing before one that arrives
const MOST_KEPT = 2000; // keys for missing letters

const text = (bytes) => Buffer.from(bytes).toString('base64url');
const bytesOf = (value) => Buffer.from(value, 'base64url');
const hkdf = (key, salt, info, length) => Buffer.from(hkdfSync('sha256', key, salt, `CaelisLux letters v1 ${info}`, length));
const hmac = (key, byte) => createHmac('sha256', key).update(Buffer.from([byte])).digest();

function lock(key, nonce, bytes, about) {
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(about);
  return Buffer.concat([cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
}
function unlock(key, nonce, sealed, about) {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
    decipher.setAAD(about);
    decipher.setAuthTag(sealed.subarray(-16));
    return Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
  } catch { return null; }
}

/** The next root key and the start of a chain, from a new key exchange. */
function turnRoot(root, mine, theirs) {
  const next = hkdf(agree(bytesOf(mine.privateKey), bytesOf(theirs)), bytesOf(root), 'root', 64);
  return [text(next.subarray(0, 32)), text(next.subarray(32))];
}
/** The key for one letter, and the chain after it. */
const turnChain = (chain) => { const key = bytesOf(chain); return [text(hmac(key, 1)), text(hmac(key, 2))]; };
/** A letter's key is used once, so its nonce can come from it too. */
function contentKey(letterKey) {
  const both = hkdf(bytesOf(letterKey), Buffer.alloc(32), 'contents', 44);
  return [both.subarray(0, 32), both.subarray(32)];
}
const newPair = () => { const { privateKey, publicKey } = newGateKey(); return { privateKey: text(privateKey), publicKey: text(publicKey) }; };

/**
 * The first state of one side. `secrets` are the 32 bytes from the first and from the second device, `addresses` their Tor
 * addresses in the same order, `key` the second one's first key pair (there) or its public half (on the first device).
 * Throws when that key can't be used.
 */
export function startRatchet({ friendship, first, secrets, addresses, key }) {
  const secondKey = text(first ? key : key.publicKey);
  const start = hkdf(Buffer.concat([friendship, ...secrets]), Buffer.alloc(32), `start ${addresses.join(' ')} ${secondKey}`, 144);
  const [root, chain, headFirst, headSecond] = [16, 48, 80, 112].map((at) => text(start.subarray(at, at + 32)));
  const shared = { id: text(start.subarray(0, 16)), sent: 0, got: 0, before: 0, kept: [] };
  if (!first) return { ...shared, root, mine: { privateKey: text(key.privateKey), publicKey: secondKey }, theirs: null, sending: chain, receiving: null, headOut: headSecond, headIn: headFirst };
  const mine = newPair();
  const [next, sending] = turnRoot(root, mine, secondKey);
  return { ...shared, root: next, mine, theirs: secondKey, sending, receiving: chain, headOut: headFirst, headIn: headSecond };
}

/** Encrypts one letter: { state, letter }. */
export function seal(state, contents) {
  const [letterKey, sending] = turnChain(state.sending);
  const head = Buffer.alloc(HEAD);
  bytesOf(state.mine.publicKey).copy(head);
  head.writeUInt32BE(state.before, 32);
  head.writeUInt32BE(state.sent, 36);
  const nonce = randomBytes(12);
  const start = Buffer.concat([Buffer.from([FORMAT]), nonce, lock(bytesOf(state.headOut), nonce, head, Buffer.from([FORMAT]))]);
  return { state: { ...state, sending, sent: state.sent + 1 }, letter: Buffer.concat([start, lock(...contentKey(letterKey), contents, start)]) };
}

/** Keeps the keys of letters that haven't come yet, up to number `until`. Null when that would be too many. */
function skip(state, until) {
  if (state.receiving === null) return state;
  if (until - state.got > MOST_SKIPPED) return null;
  let { receiving, got } = state;
  const kept = [...state.kept];
  for (; got < until; got++) {
    const [letterKey, next] = turnChain(receiving);
    kept.push([state.theirs, got, letterKey]);
    receiving = next;
  }
  return { ...state, receiving, got, kept: kept.slice(-MOST_KEPT) };
}

/** Decrypts one letter: { state, contents }. Null when it isn't from this agreement, was opened before, or was changed. */
export function open(state, letter) {
  if (letter.length < LETTER_OVERHEAD || letter[0] !== FORMAT) return null;
  const start = letter.subarray(0, START);
  const head = unlock(bytesOf(state.headIn), letter.subarray(1, 13), letter.subarray(13, START), Buffer.from([FORMAT]));
  if (!head) return null;
  const theirs = text(head.subarray(0, 32));
  const [before, number] = [head.readUInt32BE(32), head.readUInt32BE(36)];
  const finish = (next, letterKey) => {
    const contents = unlock(...contentKey(letterKey), letter.subarray(START), start);
    return contents && { state: next, contents };
  };
  const known = state.kept.find(([key, of]) => key === theirs && of === number);
  if (known) return finish({ ...state, kept: state.kept.filter((entry) => entry !== known) }, known[2]);
  let next = state;
  if (theirs !== state.theirs) {
    // They have answered with a new key: the old chain ends, and both chains start again.
    next = skip(next, before);
    if (!next) return null;
    try {
      const [root, receiving] = turnRoot(next.root, next.mine, theirs);
      const mine = newPair();
      const [after, sending] = turnRoot(root, mine, theirs);
      next = { ...next, root: after, mine, theirs, receiving, sending, before: next.sent, sent: 0, got: 0 };
    } catch { return null; } // not a usable key
  }
  if (next.receiving === null || number < next.got) return null; // opened before
  next = skip(next, number);
  if (!next) return null;
  const [letterKey, receiving] = turnChain(next.receiving);
  return finish({ ...next, receiving, got: number + 1 }, letterKey);
}
