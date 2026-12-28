import { createCipheriv, createDecipheriv, createHmac, hkdfSync } from 'node:crypto';
import { MAILBOX_LIMITS } from '../../../shared/mailbox.mjs';
import { PRIVATE_LIMITS } from '../../../shared/private.mjs';

/**
 * What waits in a mailbox. A letter holds a list of the same messages that two connected devices send each other, and
 * the ratchet encrypts it. Pieces of files are too many for that: each file has its own key, which its letter tells.
 * Everything is filled up to one of a few sizes, so that the server doesn't learn how much someone wrote.
 */

const { piece: PIECE } = PRIVATE_LIMITS;
const SIZES = [1, 2, 4, 8, 16, 32, 64].map((size) => size * 1024);
const fill = (bytes) => { const size = SIZES.find((one) => one >= bytes.length); return size ? Buffer.concat([bytes, Buffer.alloc(size - bytes.length)]) : null; };

/** The contents of a letter, or null when it doesn't fit into one. */
export function packLetter(messages) {
  const text = Buffer.from(JSON.stringify(messages));
  const head = Buffer.alloc(4);
  head.writeUInt32BE(text.length);
  return fill(Buffer.concat([head, text]));
}
/** The messages inside. Empty for anything that isn't a proper list. */
export function unpackLetter(bytes) {
  const length = bytes.length > 4 ? bytes.readUInt32BE(0) : 0;
  if (!length || length > bytes.length - 4) return [];
  try {
    const list = JSON.parse(bytes.toString('utf8', 4, 4 + length));
    return Array.isArray(list) ? list.filter((message) => message && typeof message === 'object' && !Array.isArray(message) && typeof message.t === 'string') : [];
  } catch { return []; }
}

/** Files up to this size can wait in a mailbox. */
export const fitsMailbox = (size) => size <= MAILBOX_LIMITS.file;
export const partCount = (size) => Math.ceil(size / PIECE);

/** The pieces of one file. `secret` is its key of 32 bytes, which never encrypts anything but this file. */
export function fileParts(secret, size) {
  const derive = (purpose) => Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(32), `CaelisLux letters v1 file ${purpose}`, 32));
  const [key, names] = [derive('contents'), derive('names')];
  const place = (index) => { const nonce = Buffer.alloc(12); nonce.writeUInt32BE(index, 8); return nonce; };
  return {
    count: partCount(size),
    /** The number under which a piece lies in the mailbox. */
    name: (index) => createHmac('sha256', names).update(String(index)).digest().subarray(0, 16),
    seal(index, bytes) {
      const cipher = createCipheriv('aes-256-gcm', key, place(index));
      return Buffer.concat([cipher.update(fill(bytes)), cipher.final(), cipher.getAuthTag()]);
    },
    /** The piece, or null when it was changed. */
    open(index, sealed) {
      const length = Math.min(PIECE, size - index * PIECE);
      if (sealed.length < length + 16) return null;
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, place(index), { authTagLength: 16 });
        decipher.setAuthTag(sealed.subarray(-16));
        return Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]).subarray(0, length);
      } catch { return null; }
    },
  };
}
