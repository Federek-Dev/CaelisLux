import { fromBase64Url } from './crypto.mjs';
import { VOICE_LIMITS } from './voice.mjs';

/**
 * Private calls between two friends, through a server that both are on. SECURITY.md describes what protects them. The
 * server passes on what only the two devices can decrypt:
 *
 *   over the first connection   call.join { room } -> { ticket }
 *   then                        the same as in a voice channel (see voice.mjs and screen.mjs), but every piece is encrypted
 *
 * A room is there as long as someone is in it, and holds two people. Both apps make its name from the key of the call, so
 * nobody else knows it. Over the connection for sound, the server tells who is there, as the event `call` { you, people }.
 * Whoever hangs up asks 'end' there, and then the other one is out too, with the code `call-ended`.
 *
 * What the pieces look like. The server can't look into them:
 *
 *   sound     SEALED (1 byte), a number (4 bytes), encrypted: [ kind, length (2 bytes), contents, zeros ], and the seal (16 bytes)
 *   screens   what it is and the time as in screen.mjs, a number (4 bytes), encrypted: [ the contents ], and the seal
 *
 * Ringing goes through the private chat, as the message `call`:
 *
 *   { step: 'ask', id, key, places }   someone calls. `places` are the caller's servers: [{ mark, ms }]
 *   { step: 'rings', id }              it has arrived
 *   { step: 'yes', id, mark }          accepted, on this server
 *   { step: 'no', id, why }            NO says why
 *   { step: 'end', id }                the caller gave up, or someone hung up
 *
 * `can` in the hello of the private chat has 'call' if the app knows this.
 */

/** The kind of a piece of sound in a call, next to those in voice.mjs. */
export const SEALED = 2;
/** Bytes that the encryption adds: the number and the seal. */
export const SEAL = 4 + 16;
/** The contents of a piece of sound are filled up to a multiple of this, so that its size doesn't say anything. */
export const STEP = 128;
export const SOUND_HEAD = 3;
/** The largest piece of sound, in bytes. */
export const MOST_SEALED = 1 + SEAL + Math.ceil((SOUND_HEAD + VOICE_LIMITS.piece) / STEP) * STEP;

export const PEOPLE = 2;
export const STEPS = Object.freeze(['ask', 'rings', 'yes', 'no', 'end']);
/** Why an app says no: someone has declined, talks to someone else, or there is no server for it. */
export const NO = Object.freeze(['declined', 'busy', 'no-server']);
const MOST_PLACES = 200;

/** Whether this can be the name of a room. A channel has a number instead. */
export const isRoom = (value) => typeof value === 'string' && fromBase64Url(value, 16) !== null;
export const isSealedPiece = (data) => data[0] === SEALED && data.length >= 1 + SEAL + STEP && data.length <= MOST_SEALED && (data.length - 1 - SEAL) % STEP === 0;

const isMark = (value) => typeof value === 'string' && fromBase64Url(value, 16) !== null;
const isPlace = (value) => isMark(value?.mark) && Number.isSafeInteger(value.ms) && value.ms >= 0;
/** A `call` message from a friend, or null if this can't be one. What a later version may add is left out. */
export function readCall({ step, id, key, places, mark, why }) {
  if (!STEPS.includes(step) || !isMark(id)) return null;
  if (step === 'ask') return fromBase64Url(key, 32) && Array.isArray(places) && places.length <= MOST_PLACES && places.every(isPlace) ? { step, id, key, places: places.map(({ mark: one, ms }) => ({ mark: one, ms })) } : null;
  if (step === 'yes') return isMark(mark) ? { step, id, mark } : null;
  return step === 'no' ? { step, id, why: NO.includes(why) ? why : 'declined' } : { step, id };
}
