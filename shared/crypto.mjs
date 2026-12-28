/**
 * Keys, signatures and random codes, made only with the Web Crypto API. Everything in shared/ runs unchanged in Node
 * and in a phone's browser engine, so nothing here may import a Node module (test/shared.test.mjs checks that).
 */

const { subtle } = globalThis.crypto;
const encoder = new TextEncoder();

export const utf8 = (text) => encoder.encode(text);

export function randomBytes(length) {
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

export function toBase64Url(bytes) {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** Strict: only the one spelling that toBase64Url makes is accepted. Returns null for anything else. */
export function fromBase64Url(text, length = null) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  let bytes;
  try { bytes = Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0)); } catch { return null; }
  if ((length !== null && bytes.length !== length) || toBase64Url(bytes) !== text) return null;
  return bytes;
}

export async function sha256(bytes) {
  return new Uint8Array(await subtle.digest('SHA-256', bytes));
}

/** A separate 32-byte secret for each purpose, all from one stored secret. */
export async function deriveSecret(secret, purpose) {
  const key = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: utf8(purpose) }, key, 256));
}

/**
 * What gets signed: a label that names the purpose, then the parts, as one JSON list. The quoting of JSON keeps
 * the parts apart, so no two different lists of parts ever give the same bytes.
 */
export function signedBytes(label, parts) {
  if (!parts.every((part) => typeof part === 'string')) throw new TypeError('Only text can be signed.');
  return utf8(JSON.stringify([label, ...parts]));
}

// An Ed25519 secret key file (PKCS #8) is this fixed beginning and then the 32-byte seed.
const PKCS8 = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);

/** An Ed25519 signing key from its 32-byte seed: { publicKey, publicText, sign(label, parts) }. */
export async function signingKey(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new TypeError('A signing key needs 32 bytes.');
  const file = new Uint8Array(48);
  file.set(PKCS8);
  file.set(seed, 16);
  const key = await subtle.importKey('pkcs8', file, 'Ed25519', true, ['sign']);
  file.fill(0);
  const publicText = (await subtle.exportKey('jwk', key)).x;
  return {
    publicKey: fromBase64Url(publicText, 32),
    publicText,
    async sign(label, parts) { return toBase64Url(new Uint8Array(await subtle.sign('Ed25519', key, signedBytes(label, parts)))); },
  };
}

/** True only for a valid signature by the key `publicText`. Never throws for bad input. */
export async function verify(publicText, signature, label, parts) {
  const publicKey = fromBase64Url(publicText, 32);
  const signatureBytes = fromBase64Url(signature, 64);
  if (!publicKey || !signatureBytes) return false;
  try {
    const key = await subtle.importKey('raw', publicKey, 'Ed25519', false, ['verify']);
    return await subtle.verify('Ed25519', key, signatureBytes, signedBytes(label, parts));
  } catch { return false; }
}
