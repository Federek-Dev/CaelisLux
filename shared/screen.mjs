/**
 * Showing a screen in a voice channel. SECURITY.md describes what protects it. The picture takes connections of its own, one
 * for whoever shares and one for everyone who watches, so that it can't hold up the voices:
 *
 *   over the one for sound   screen.share -> { ticket }  or  screen.watch { member } -> { ticket }
 *   app -> server            { t: 'screen', ticket }, instead of signing in, after the server's hello
 *   server -> app            { t: 'welcome' }  or  { t: 'refused', code }
 *   whoever shares           sends pieces as binary messages. The events `watched` { count, late, most } and `key` say what is needed:
 *                            nothing while the count is 0. `late` is how far the others are behind, in ms, or null, and `most` how
 *                            many bytes per second are welcome. After `key`, the next picture has to stand on its own. It asks
 *                            'line' -> { arrived } several times a second: how many bytes. The answer comes behind everything
 *                            that was sent before, so it tells how much waits on the way
 *   whoever watches          gets the pieces as they were sent, and asks 'late' { ms } about twice a second, and 'key'
 *
 * Who shares and who watches whom is a part of the event `voice`. The end of the connection ends it, and so does leaving
 * the channel.
 *
 * A piece: what it is (1 byte), the time in ms by the clock of whoever shares (4 bytes), and the contents. For a picture,
 * they begin with the number of its format in CODECS. KEY stands on its own. NEXT needs the ones before. EXTRA needs them
 * too, but no other one needs it, so it can be left out. TONE is 20 ms of sound, two channels, as an Opus packet, or
 * empty for a pause. An app ignores kinds that it doesn't know.
 */

/** In `can`: this server passes on screens. */
export const SCREENS = 'screens';

export const [KEY, NEXT, EXTRA, TONE] = [1, 2, 3, 4];

/** What the browser engine calls the formats of the pictures. Only their numbers are sent, so new ones go to the end. */
export const CODECS = Object.freeze(['avc1.64002A', 'vp8']);

export const HEAD = 5;
export const SCREEN_LIMITS = Object.freeze({
  shares: 4, // in one channel
  all: 12, // on one server
  picture: 1024 * 1024, // bytes
  tone: 1000,
  burst: 300, // pieces at once
  perSecond: 150, // 60 pictures and 50 pieces of sound, and some more after a jam
  bytesBurst: 5 * 1024 * 1024,
  bytesPerSecond: 1_250_000, // 10 Mbit/s
  least: 40_000, // bytes per second for everyone who watches. With less, nobody could see anything
  slow: 192 * 1024, // bytes that wait for someone with a slow line. From here on, the pictures that can be left out are
  stuck: 768 * 1024, // and from here on all, until the line is free again
  lateMs: 2000, // the same, by what their app says
  ticketMs: 20_000,
});
/** Mbit/s that a host can allow for all screens together. */
export const UPLOADS = Object.freeze([5, 10, 20, 50, 100]);

/** Whether this can be a piece, as an app sends it. In a private call, the encryption adds `more` bytes. */
export function isScreenPiece(data, more = 0) {
  const size = data.length - more;
  if (size < HEAD) return false;
  return data[0] === TONE ? size <= HEAD + SCREEN_LIMITS.tone : [KEY, NEXT, EXTRA].includes(data[0]) && size > HEAD + 1 && size <= HEAD + 1 + SCREEN_LIMITS.picture;
}
/** `codec` is a number in CODECS, and only for pictures. */
export function packScreen(kind, time, bytes, codec = null) {
  const head = codec === null ? HEAD : HEAD + 1;
  const data = new Uint8Array(head + bytes.byteLength);
  data[0] = kind;
  new DataView(data.buffer).setUint32(1, time);
  if (codec !== null) data[HEAD] = codec;
  data.set(bytes, head);
  return data;
}
/** The time of something that is a piece. */
export const timeOf = (data) => new DataView(data.buffer, data.byteOffset, HEAD).getUint32(1);
/** { kind, time, bytes, codec }, or null for something that can't be a piece. `codec` is null for sound, and undefined when nobody knows it here. */
export function unpackScreen(data) {
  if (!isScreenPiece(data)) return null;
  const time = timeOf(data);
  if (data[0] === TONE) return { kind: TONE, time, codec: null, bytes: data.subarray(HEAD) };
  return { kind: data[0], time, codec: CODECS[data[HEAD]], bytes: data.subarray(HEAD + 1) };
}

const SPAN = 20_000; // ms
/**
 * How late pieces are, compared to the fastest ones of the last while. The clocks of two computers never agree, but the
 * difference between them stays almost the same.
 */
export function createClock() {
  let [fastest, next] = [Infinity, Infinity];
  let since = null;
  return {
    /** `time` is from the piece and `now` from here, both in ms. Gives how many ms it's late. */
    feed(time, now) {
      since ??= now;
      const way = now - time;
      if (now - since > SPAN) {
        [fastest, next, since] = [next, Infinity, now];
        if (fastest === Infinity) fastest = way;
      }
      next = Math.min(next, way);
      fastest = Math.min(fastest, way);
      return way - fastest;
    },
    /** When a piece would arrive if it was one of the fastest. */
    due: (time) => time + fastest,
  };
}
