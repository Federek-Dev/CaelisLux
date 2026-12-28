import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { SEAL, SEALED, SOUND_HEAD, STEP, isSealedPiece } from '../../shared/calls.mjs';
import { HEAD, isScreenPiece } from '../../shared/screen.mjs';
import { isPiece } from '../../shared/voice.mjs';

/**
 * The encryption of private calls, see "Calls with a friend" in SECURITY.md. What the pieces look like is in
 * shared/calls.mjs. Everything here is only in the memory, and is gone after the call.
 */

const [NUMBER, TAG] = [4, 16];
const LAST = 2 ** 32 - 1; // the number of the last piece. That would take years

export const newCallId = () => randomBytes(16).toString('base64url');
export const newCallKey = () => randomBytes(32).toString('base64url');

const derive = (key, id, what, length = 32) => Buffer.from(hkdfSync('sha256', Buffer.from(key, 'base64url'), Buffer.from(id, 'base64url'), `CaelisLux call v1 ${what}`, length));

/** What stands for a server in one call. Nobody can tell which one it is without knowing it already. */
export function markOf(key, id, server) {
  return createHmac('sha256', derive(key, id, 'servers')).update(server).digest().subarray(0, 16).toString('base64url');
}

const nonceOf = (number) => { const nonce = Buffer.alloc(12); nonce.writeUInt32BE(number, 8); return nonce; };

/** One direction. `seal(head, contents)` puts `head` in front, which stays readable but can't be changed. */
function createSealer(key) {
  let last = 0; // goes on after a lost connection, so no number ever comes twice
  return (head, contents) => {
    if (last === LAST) throw new Error('This call has used up its key.');
    const cipher = createCipheriv('aes-256-gcm', key, nonceOf(++last));
    cipher.setAAD(head);
    const number = Buffer.alloc(NUMBER);
    number.writeUInt32BE(last);
    return Buffer.concat([head, number, cipher.update(contents), cipher.final(), cipher.getAuthTag()]);
  };
}
/** The other end of it. Gives null for what was changed, repeated, or isn't from this call. */
function createOpener(key) {
  let last = 0;
  return (data, head) => {
    const bytes = Buffer.from(data.buffer, data.byteOffset, data.length);
    const number = bytes.readUInt32BE(head);
    if (number <= last) return null;
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, nonceOf(number), { authTagLength: TAG });
      decipher.setAAD(bytes.subarray(0, head));
      decipher.setAuthTag(bytes.subarray(-TAG));
      const contents = Buffer.concat([decipher.update(bytes.subarray(head + NUMBER, -TAG)), decipher.final()]);
      last = number;
      return contents;
    } catch { return null; }
  };
}

const SOUND_START = Buffer.of(SEALED);

/**
 * Everything that both sides make from the key of a call: { room, sealSound, openSound, sealScreen, openScreen }. `caller` is
 * true for the one who has called, so each direction has a key of its own.
 */
export function createCallKeys(key, id, caller) {
  const [mine, theirs] = caller ? ['caller', 'callee'] : ['callee', 'caller'];
  const [sealSound, sealScreen] = ['sound', 'screen'].map((what) => createSealer(derive(key, id, `${what} ${mine}`)));
  const [openSound, openScreen] = ['sound', 'screen'].map((what) => createOpener(derive(key, id, `${what} ${theirs}`)));
  return {
    room: derive(key, id, 'room', 16).toString('base64url'),
    /** A piece as in voice.mjs, filled up so that its size doesn't say anything. */
    sealSound(piece) {
      const contents = Buffer.alloc(Math.ceil((SOUND_HEAD + piece.length - 1) / STEP) * STEP);
      contents[0] = piece[0];
      contents.writeUInt16BE(piece.length - 1, 1);
      contents.set(piece.subarray(1), SOUND_HEAD);
      return sealSound(SOUND_START, contents);
    },
    openSound(data) {
      const contents = isSealedPiece(data) ? openSound(data, 1) : null;
      if (!contents) return null;
      const length = contents.readUInt16BE(1);
      if (length > contents.length - SOUND_HEAD) return null;
      const piece = contents.subarray(SOUND_HEAD - 1, SOUND_HEAD + length);
      piece[0] = contents[0]; // over the length, which isn't needed any more
      return isPiece(piece) ? piece : null;
    },
    /** A piece as in screen.mjs. The server needs to see what it is and its time. */
    sealScreen: (piece) => sealScreen(Buffer.from(piece.subarray(0, HEAD)), piece.subarray(HEAD)),
    openScreen(data) {
      const contents = isScreenPiece(data, SEAL) ? openScreen(data, HEAD) : null;
      const piece = contents && Buffer.concat([data.subarray(0, HEAD), contents]);
      return piece && isScreenPiece(piece) ? piece : null;
    },
  };
}
