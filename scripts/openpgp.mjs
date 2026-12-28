import { createHash, createPublicKey, constants, verify } from 'node:crypto';

/**
 * A small OpenPGP reader that checks one kind of signature: a detached v4 RSA signature over a file,
 * made by a signing subkey of a key we already trust (a pinned key file shipped with CaelisLux). It is
 * used to check the Tor download before CaelisLux bundles it, the way the Tor Project asks people to:
 * https://support.torproject.org/tbb/how-to-verify-signature/
 *
 * Deliberately narrow: v4 keys and signatures, RSA only, SHA-256/384/512 only, binary signatures only.
 * The trusted key file is taken as it is (it is part of CaelisLux), but what it says is honoured: a
 * subkey must be marked for signing, must not be revoked, and must not have expired when the
 * signature was made.
 */

export class SignatureError extends Error {}

const HASHES = { 8: 'sha256', 9: 'sha384', 10: 'sha512' };
const RSA = new Set([1, 3]); // RSA (Encrypt or Sign), RSA Sign-Only

/** Decodes ASCII armor (checking its CRC-24 when present). */
export function dearmor(text) {
  const lines = String(text).replace(/\r/g, '').split('\n');
  const begin = lines.findIndex((line) => /^-----BEGIN PGP [A-Z ]+-----$/.test(line));
  const end = lines.findIndex((line, index) => index > begin && /^-----END PGP [A-Z ]+-----$/.test(line));
  if (begin < 0 || end < 0) throw new SignatureError('Not an OpenPGP armored file.');
  let index = begin + 1;
  while (index < end && lines[index].trim() !== '' && /^[A-Za-z-]+: /.test(lines[index])) index++; // armor headers
  if (lines[index]?.trim() === '') index++;
  const body = [];
  let checksum = null;
  for (; index < end; index++) {
    const line = lines[index].trim();
    if (!line) continue;
    if (line.startsWith('=') && line.length === 5) { checksum = line.slice(1); break; }
    if (!/^[A-Za-z0-9+/=]+$/.test(line)) throw new SignatureError('The armored data is damaged.');
    body.push(line);
  }
  const data = Buffer.from(body.join(''), 'base64');
  if (checksum !== null && crc24(data).toString('base64') !== checksum) throw new SignatureError('The armored data is damaged (checksum).');
  return data;
}

function crc24(data) {
  let crc = 0xb704ce;
  for (const byte of data) {
    crc ^= byte << 16;
    for (let bit = 0; bit < 8; bit++) {
      crc <<= 1;
      if (crc & 0x1000000) crc ^= 0x1864cfb;
    }
  }
  crc &= 0xffffff;
  return Buffer.from([crc >> 16, (crc >> 8) & 0xff, crc & 0xff]);
}

/** Splits binary OpenPGP data into packets: [{ tag, body }]. */
export function packets(data) {
  const result = [];
  let offset = 0;
  while (offset < data.length) {
    const first = data[offset++];
    if (!(first & 0x80)) throw new SignatureError('Invalid OpenPGP packet.');
    let tag;
    let length;
    if (first & 0x40) {
      tag = first & 0x3f;
      const octet = data[offset++];
      if (octet < 192) length = octet;
      else if (octet < 224) length = ((octet - 192) << 8) + data[offset++] + 192;
      else if (octet === 255) { length = data.readUInt32BE(offset); offset += 4; }
      else throw new SignatureError('Partial-length OpenPGP packets are not supported here.');
    } else {
      tag = (first >> 2) & 0x0f;
      const type = first & 0x03;
      if (type === 0) length = data[offset++];
      else if (type === 1) { length = data.readUInt16BE(offset); offset += 2; }
      else if (type === 2) { length = data.readUInt32BE(offset); offset += 4; }
      else throw new SignatureError('Indeterminate-length OpenPGP packets are not supported here.');
    }
    if (length === undefined || offset + length > data.length) throw new SignatureError('Truncated OpenPGP packet.');
    result.push({ tag, body: data.subarray(offset, offset + length) });
    offset += length;
  }
  return result;
}

function readMpi(body, offset) {
  if (offset + 2 > body.length) throw new SignatureError('Truncated number.');
  const bits = body.readUInt16BE(offset);
  const bytes = Math.ceil(bits / 8);
  const end = offset + 2 + bytes;
  if (end > body.length) throw new SignatureError('Truncated number.');
  return { value: body.subarray(offset + 2, end), end };
}

function parsePublicKey(body) {
  if (body[0] !== 4) return null; // only v4 keys
  const created = body.readUInt32BE(1);
  const algorithm = body[5];
  let key = null;
  if (RSA.has(algorithm)) {
    const n = readMpi(body, 6);
    const e = readMpi(body, n.end);
    key = createPublicKey({ key: { kty: 'RSA', n: n.value.toString('base64url'), e: e.value.toString('base64url') }, format: 'jwk' });
  }
  const header = Buffer.alloc(3);
  header[0] = 0x99;
  header.writeUInt16BE(body.length, 1);
  const fingerprint = createHash('sha1').update(header).update(body).digest('hex').toUpperCase();
  return { fingerprint, keyId: fingerprint.slice(-16), created, algorithm, key, body };
}

function subpackets(area) {
  const result = [];
  let offset = 0;
  while (offset < area.length) {
    const first = area[offset++];
    let length;
    if (first < 192) length = first;
    else if (first < 255) length = ((first - 192) << 8) + area[offset++] + 192;
    else { length = area.readUInt32BE(offset); offset += 4; }
    if (length < 1 || offset + length > area.length) throw new SignatureError('Invalid signature subpacket.');
    result.push({ type: area[offset] & 0x7f, critical: Boolean(area[offset] & 0x80), data: area.subarray(offset + 1, offset + length) });
    offset += length;
  }
  return result;
}

/** Parses a v4 signature packet. */
export function parseSignature(body) {
  if (body[0] !== 4) throw new SignatureError('Only version 4 OpenPGP signatures are supported.');
  const type = body[1];
  const algorithm = body[2];
  const hashAlgorithm = body[3];
  const hashedLength = body.readUInt16BE(4);
  const hashedEnd = 6 + hashedLength;
  const unhashedLength = body.readUInt16BE(hashedEnd);
  const unhashedEnd = hashedEnd + 2 + unhashedLength;
  if (unhashedEnd + 2 > body.length) throw new SignatureError('Truncated signature.');
  const hashed = subpackets(body.subarray(6, hashedEnd));
  const unhashed = subpackets(body.subarray(hashedEnd + 2, unhashedEnd));
  const find = (list, kind) => list.find((item) => item.type === kind)?.data;
  const created = find(hashed, 2)?.readUInt32BE(0) ?? null;
  const expires = find(hashed, 3)?.readUInt32BE(0) ?? null;
  const keyExpires = find(hashed, 9)?.readUInt32BE(0) ?? null;
  const flags = find(hashed, 27)?.[0] ?? null;
  const issuerFingerprint = find(hashed, 33) ?? find(unhashed, 33);
  const issuerId = find(hashed, 16) ?? find(unhashed, 16);
  return {
    type, algorithm, hashAlgorithm, created, expires, keyExpires, flags,
    issuer: issuerFingerprint && issuerFingerprint[0] === 4 ? issuerFingerprint.subarray(1).toString('hex').toUpperCase() : null,
    issuerId: issuerId ? issuerId.toString('hex').toUpperCase() : null,
    unknownCritical: hashed.some((item) => item.critical && ![2, 3, 9, 16, 27, 33].includes(item.type)),
    trailer: body.subarray(0, hashedEnd),
    left16: body.subarray(unhashedEnd, unhashedEnd + 2),
    value: readMpi(body, unhashedEnd + 2).value,
  };
}

/**
 * Reads a trusted public key file. Returns the keys that may sign files:
 * [{ fingerprint, keyId, created, expires (seconds or null), revoked, canSign, key }].
 */
export function readTrustedKey(armored) {
  const list = packets(dearmor(armored));
  let primary = null;
  let current = null;
  const keys = [];
  for (const { tag, body } of list) {
    if (tag === 6 || tag === 14) {
      if (tag === 6 && primary) throw new SignatureError('The key file holds more than one key.');
      const parsed = parsePublicKey(body);
      current = parsed && { ...parsed, primary: tag === 6, expires: null, revoked: false, canSign: false, bound: 0 };
      if (tag === 6) primary = current;
      if (current) keys.push(current);
    } else if (tag === 2 && current) {
      const signature = parseSignature(body);
      // Self-certifications (0x10-0x13) describe the primary key; 0x18 binds a subkey; 0x20/0x28 revoke.
      const describes = current.primary ? [0x10, 0x11, 0x12, 0x13] : [0x18];
      if (describes.includes(signature.type) && (signature.created ?? 0) >= current.bound) {
        current.bound = signature.created ?? 0;
        current.expires = signature.keyExpires;
        current.canSign = signature.flags === null ? current.primary : Boolean(signature.flags & 0x02);
      }
      if (signature.type === (current.primary ? 0x20 : 0x28)) current.revoked = true;
    }
  }
  if (!primary) throw new SignatureError('The key file holds no usable key.');
  return { primary, keys: keys.map(({ body, bound, ...key }) => key) };
}

/**
 * Checks a detached signature (armored) over `data` with a trusted key (from readTrustedKey).
 * Returns { fingerprint, created } of the signing key and the signature's time; throws SignatureError.
 */
export function verifyDetached(data, armoredSignature, trusted, { now = Date.now() } = {}) {
  const signaturePackets = packets(dearmor(armoredSignature)).filter((packet) => packet.tag === 2);
  if (signaturePackets.length !== 1) throw new SignatureError('Expected exactly one signature.');
  const signature = parseSignature(signaturePackets[0].body);
  if (signature.type !== 0x00) throw new SignatureError('Expected a signature over a binary file.');
  const hash = HASHES[signature.hashAlgorithm];
  if (!hash) throw new SignatureError('The signature uses a hash CaelisLux does not accept.');
  if (!RSA.has(signature.algorithm)) throw new SignatureError('Only RSA signatures are supported.');
  if (signature.unknownCritical) throw new SignatureError('The signature has a critical part CaelisLux does not understand.');
  if (signature.created === null) throw new SignatureError('The signature has no creation time.');
  if (signature.created * 1000 > now + 24 * 3600 * 1000) throw new SignatureError('The signature is dated in the future.');
  if (signature.expires && now > (signature.created + signature.expires) * 1000) throw new SignatureError('The signature has expired.');

  const signer = trusted.keys.find((key) => (signature.issuer ? key.fingerprint === signature.issuer : key.keyId === signature.issuerId));
  if (!signer) throw new SignatureError('The signature was not made by the Tor Browser developers’ key.');
  if (!signer.key || !signer.canSign) throw new SignatureError('The signing key may not sign files.');
  if (signer.revoked || trusted.primary.revoked) throw new SignatureError('The signing key has been revoked.');
  if (signature.created < signer.created) throw new SignatureError('The signature is older than its key.');
  if (signer.expires && signature.created > signer.created + signer.expires) throw new SignatureError('The signing key had expired when the signature was made.');
  const primary = trusted.primary;
  if (primary.expires && signature.created > primary.created + primary.expires) throw new SignatureError('The signing key had expired when the signature was made.');

  const length = Buffer.alloc(4);
  length.writeUInt32BE(signature.trailer.length, 0);
  const signed = Buffer.concat([data, signature.trailer, Buffer.from([0x04, 0xff]), length]);
  const digest = createHash(hash).update(signed).digest();
  if (!digest.subarray(0, 2).equals(signature.left16)) throw new SignatureError('The signature does not match the file.');
  const modulus = Buffer.from(signer.key.export({ format: 'jwk' }).n, 'base64url').length;
  const value = Buffer.concat([Buffer.alloc(Math.max(0, modulus - signature.value.length)), signature.value]);
  if (!verify(hash, signed, { key: signer.key, padding: constants.RSA_PKCS1_PADDING }, value)) {
    throw new SignatureError('The signature does not match the file.');
  }
  return { fingerprint: signer.fingerprint, created: signature.created };
}
