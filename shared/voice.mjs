/**
 * Voice channels. SECURITY.md describes what they protect. A voice channel is a usual channel, with a chat, where people
 * can also talk. The sound takes a second connection to the same address, so that a big file can't hold it up:
 *
 *   over the first one   voice.join { channel } -> { ticket }
 *   app -> server        { t: 'voice', ticket, muted, deaf }, instead of signing in, after the server's hello
 *   server -> app        { t: 'welcome' }  or  { t: 'refused', code }
 *   then                 pieces of sound as binary messages, and ask 'ping' and 'state' { muted, deaf }
 *
 * Whoever can see the channel hears who is there, as the event `voice` { channel, people } over the first connection. The
 * end of either connection ends the talk.
 *
 * A piece begins with one byte that says what it is. SOUND is 20 ms of speech, one channel, as an Opus packet. PAUSE is
 * empty: nothing more comes until someone speaks again. The server puts the number of the member in front (4 bytes).
 * An app ignores kinds that it doesn't know, so there can be more of them later. Private calls use the number 2, see calls.mjs.
 */

/** In `can`: this server has voice channels. */
export const VOICE = 'voice';

export const PAUSE = 0;
export const SOUND = 1;

export const VOICE_LIMITS = Object.freeze({
  people: 25, // in one channel
  piece: 1000, // bytes. Speech needs about 120
  burst: 100, // pieces at once, after the line was stuck for a moment
  perSecond: 55, // pieces. Speech has 50
  bytesBurst: 48 * 1024,
  bytesPerSecond: 16 * 1024,
  behind: 16 * 1024, // bytes that wait for someone with a slow line. More pieces are left out for them
  ticketMs: 20_000,
  silentMs: 15_000, // without a ping
});

/** What a channel is for. It's chosen when it is made. */
export const CHANNEL_KINDS = Object.freeze(['text', 'voice']);

/** Whether this can be a piece of sound, as an app sends it. */
export const isPiece = (data) => (data[0] === SOUND && data.length > 1 && data.length <= 1 + VOICE_LIMITS.piece) || (data[0] === PAUSE && data.length === 1);

/** A piece with who it is from. */
export function packVoice(member, piece) {
  const data = new Uint8Array(4 + piece.length);
  new DataView(data.buffer).setUint32(0, member);
  data.set(piece, 4);
  return data;
}
/** { member, kind, bytes }, or null for something that can't be one. */
export function unpackVoice(data) {
  if (data.length < 5 || data.length > 5 + VOICE_LIMITS.piece) return null;
  return { member: new DataView(data.buffer, data.byteOffset, 4).getUint32(0), kind: data[4], bytes: data.subarray(5) };
}
