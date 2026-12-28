import { createHash } from 'node:crypto';

/**
 * A small, slow, independent Ed25519 / onion-address implementation for the tests (BigInt math from
 * RFC 8032). The fake Tor uses it to turn the "ED25519-V3" key blob Caelis sends into an address,
 * exactly as real Tor does, so the tests check Caelis' key handling against separate code.
 */
const P = 2n ** 255n - 19n;
const D = (-121665n * inverse(121666n)) % P;
const BASE = (() => {
  const y = (4n * inverse(5n)) % P;
  return { x: recoverX(y, 0n), y };
})();

function mod(value) { const result = value % P; return result < 0n ? result + P : result; }
function power(base, exponent) {
  let result = 1n;
  let value = mod(base);
  let rest = exponent;
  while (rest > 0n) {
    if (rest & 1n) result = (result * value) % P;
    value = (value * value) % P;
    rest >>= 1n;
  }
  return result;
}
function inverse(value) { return power(value, P - 2n); }
function recoverX(y, sign) {
  const x2 = mod((y * y - 1n) * inverse(D * y * y + 1n));
  let x = power(x2, (P + 3n) / 8n);
  if (mod(x * x - x2) !== 0n) x = mod(x * power(2n, (P - 1n) / 4n));
  if ((x & 1n) !== sign) x = P - x;
  return x;
}
function add(a, b) {
  const x1y2 = a.x * b.y; const y1x2 = a.y * b.x; const product = D * a.x * b.x * a.y * b.y;
  return { x: mod((x1y2 + y1x2) * inverse(1n + product)), y: mod((a.y * b.y + a.x * b.x) * inverse(1n - product)) };
}
function multiply(scalar, point) {
  let result = { x: 0n, y: 1n };
  let current = point;
  let rest = scalar;
  while (rest > 0n) {
    if (rest & 1n) result = add(result, current);
    current = add(current, current);
    rest >>= 1n;
  }
  return result;
}

/** Public key for Tor's expanded secret key (its first 32 bytes are the clamped scalar). */
export function publicFromExpandedKey(expanded) {
  let scalar = 0n;
  for (let index = 31; index >= 0; index--) scalar = (scalar << 8n) | BigInt(expanded[index]);
  const point = multiply(scalar, BASE);
  const bytes = Buffer.alloc(32);
  let y = point.y;
  for (let index = 0; index < 32; index++) { bytes[index] = Number(y & 255n); y >>= 8n; }
  if (point.x & 1n) bytes[31] |= 0x80;
  return bytes;
}

function base32(bytes) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = '';
  for (const byte of bytes) bits += byte.toString(2).padStart(8, '0');
  while (bits.length % 5) bits += '0';
  return bits.match(/.{5}/g).map((chunk) => alphabet[parseInt(chunk, 2)]).join('');
}

export function onionAddress(publicKey) {
  const checksum = createHash('sha3-256').update(Buffer.concat([Buffer.from('.onion checksum'), publicKey, Buffer.from([3])])).digest().subarray(0, 2);
  return `${base32(Buffer.concat([publicKey, checksum, Buffer.from([3])]))}.onion`;
}

export { base32 as base32Encode };
