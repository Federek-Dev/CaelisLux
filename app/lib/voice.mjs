import { RefusedError } from '../../shared/protocol.mjs';
import { SessionError } from '../../shared/session.mjs';
import { PAUSE, packVoice, unpackVoice } from '../../shared/voice.mjs';
import { dial as dialServer } from './dial.mjs';
import { createScreens } from './screens.mjs';
import { readPeople } from './servers.mjs';

/** The server knows you and says that this talk is over. Trying again wouldn't change that. */
const FINAL = ['voice-elsewhere', 'voice-removed', 'voice-full', 'channel-unknown', 'calls-off', 'call-ended', 'removed', 'banned', 'not-a-member', 'deleted'];
/** In ms. `retry` leaves the server's limit for tickets enough room for a click. */
const TIMES = Object.freeze({ ping: 3000, pong: 8000, first: 300, retry: 2000, giveUp: 60_000 });
const LOST = 'The connection to the voice channel was lost.';
const CALL_LOST = 'The call has ended, because the connection was lost.';
const HISTORY = 2 * 60_000; // ms of answers to pings that the page can show
const AROUND = 70; // bytes that the way itself adds to a small piece: WebSocket, TLS, TCP and IP
/** The server is in the same network as this computer, or on it. */
const isNear = (address) => /^(?:(?:127|10|169\.254|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.|localhost:|\[(?:::1\]|f[cd]|fe80))/i.test(address);

/**
 * The voice channel that you're in, and the connection for sound to its server. See shared/voice.mjs.
 *
 * `book` has your servers. `onChange(talk, reason)` hears about everything that the page shows: `talk` is null once it's
 * over, and `reason` says why, unless you've left yourself. `onSound(data)` gets the pieces from the others, as they come.
 * `onNeed` and `onPiece` are for screens, see screens.mjs. Those end with the talk.
 *
 * In a private call, it's the same with a room that only the two of you know, and everything is encrypted before it leaves this
 * computer, see call-keys.mjs. For the page, `server` is "friends" then and `channel` the friend's number, like in their chat, and
 * the talk also has `people`, those who are in the call, and `through`, the server that passes it on. `onChange` gets the server's
 * code as well when that has ended it.
 *
 * It starts only with join() or call(). After a loss, it comes back by itself, but only for a minute: nobody should be heard again
 * hours later, when they don't expect it.
 */
export function createVoice({ book, onChange, onSound, onNeed = () => {}, onPiece = () => {}, app, dial = dialServer, times = TIMES, screenTimes }) {
  let talk = null; // { server, channel, muted, deaf, state, delay, session, stop, seen, lostAt, timer, since, pings, losses, sent, got }

  const snapshot = () => talk && { server: talk.server, channel: talk.channel, ...talk.call && { through: talk.call.server, people: talk.call.people }, muted: talk.muted, deaf: talk.deaf, state: talk.state, delay: talk.delay, ...screens.snapshot() };
  /** The server that the sound goes through. */
  const placeOf = ({ call, server }) => call?.server ?? server;
  const changed = (reason = null) => { if (talk) onChange(snapshot(), reason); };
  const count = (what, bytes) => { if (talk) talk[what] += bytes + AROUND; };
  /** An answer to a ping, or null: the connection was lost. */
  function note(mine, ms) {
    const now = Date.now();
    mine.pings = [...mine.pings.filter(({ at }) => now - at < HISTORY), { at: now, ms }];
  }
  const screens = createScreens({ onNeed, onPiece, onTraffic: count, onChange: changed, isBlocked: (member) => talk && !talk.call && book.isBlocked(talk.server, member), ...screenTimes && { times: screenTimes },
    seal: (data) => (talk?.call ? talk.call.keys.sealScreen(data) : data), unseal: (data) => (talk?.call ? talk.call.keys.openScreen(data) : data),
    async open(op, data, signal) {
      if (!talk?.session) throw new SessionError('You aren’t in a voice channel right now.', 'closed');
      const link = book.get(placeOf(talk));
      const { ticket } = await talk.session.ask(op, talk.call && data.member ? { member: talk.call.other } : data);
      return (await dial({ addresses: [link.address], serverId: link.id, screen: { ticket }, app, signal })).session;
    } });

  function end(reason = null, code = null) {
    if (!talk) return;
    const { session, stop, timer, call } = talk;
    talk = null;
    clearTimeout(timer);
    clearTimeout(call?.timer);
    screens.end();
    stop?.abort();
    if (call) session?.ask('end').catch(() => {}); // or the other one would wait for you to come back
    session?.close();
    onChange(null, reason, code);
  }

  /** The server says who is in the call. Whoever stays alone there for too long isn't in one. */
  function meet(mine, { you, people }) {
    const { call } = mine;
    const list = readPeople(people);
    const numberOf = (member) => (member === you ? call.you : mine.channel);
    call.other = list.find(({ member }) => member !== you)?.member ?? null;
    call.people = list.slice(0, 2).map(({ member, watching, ...one }) => ({ ...one, member: numberOf(member), watching: watching && numberOf(watching) }));
    if (call.other !== null) {
      clearTimeout(call.timer);
      call.timer = null;
    } else waitForThem(mine);
    changed();
  }
  function waitForThem(mine) {
    const { call } = mine;
    call.timer ??= setTimeout(() => { if (talk === mine) end(CALL_LOST); }, times.giveUp);
    call.timer.unref?.();
  }

  async function connect(mine) {
    const { call } = mine;
    const link = book.get(placeOf(mine));
    const { ticket } = await (call ? link.ask('call.join', { room: call.keys.room }) : link.ask('voice.join', { channel: mine.channel }));
    if (talk !== mine) return;
    mine.stop = new AbortController();
    const state = { muted: mine.muted, deaf: mine.deaf };
    // The same address as the other connection: that one works.
    const { session } = await dial({ addresses: [link.address], serverId: link.id, voice: { ticket, ...state }, app, signal: mine.stop.signal });
    mine.stop = null;
    if (talk !== mine) return session.close();
    Object.assign(mine, { session, state: 'on', lostAt: null, since: mine.since ?? Date.now() });
    if (call) {
      waitForThem(mine);
      session.onevent = (event) => { if (talk === mine && mine.session === session && event.kind === 'call') meet(mine, event); };
    }
    session.onsound = (data) => {
      if (talk === mine) count('got', data.length);
      if (call) {
        const piece = talk === mine && call.keys.openSound(data.subarray(4)); // the number in front is the server's
        if (piece && !mine.deaf) onSound(packVoice(mine.channel, piece));
        return;
      }
      const piece = unpackVoice(data);
      // You don't hear the people you've blocked.
      if (piece && talk === mine && !mine.deaf && !book.isBlocked(mine.server, piece.member)) onSound(data);
    };
    session.onclose = (error) => { if (mine.session === session) lose(mine, error); };
    if (session.closed) return session.onclose(new Error(LOST));
    if (mine.muted !== state.muted || mine.deaf !== state.deaf) tellState(mine);
    changed();
    screens.resume();
    void measure(mine, session);
  }

  /** Asks every few seconds how long the way is. A connection that doesn't answer is worth nothing any more. */
  async function measure(mine, session) {
    while (talk === mine && mine.session === session) {
      const start = performance.now();
      try { await session.ask('ping', {}, { timeout: times.pong }); } catch { return session.close(); }
      if (talk !== mine || mine.session !== session) return undefined;
      mine.seen = Date.now();
      const delay = Math.round(performance.now() - start);
      note(mine, delay);
      if (delay !== mine.delay) { mine.delay = delay; changed(); }
      await new Promise((resolve) => setTimeout(resolve, times.ping).unref());
    }
    return undefined;
  }

  const isFinal = (error) => error instanceof RefusedError && FINAL.includes(error.code);
  function lose(mine, error) {
    if (talk !== mine) return;
    mine.session = null;
    mine.losses++;
    note(mine, null);
    screens.pause();
    if (isFinal(error)) return end(error.message, error.code);
    if (mine.call) Object.assign(mine.call, { people: [], other: null });
    Object.assign(mine, { state: 'connecting', delay: null, lostAt: mine.seen }); // hours ago, if the computer was asleep
    changed();
    again(mine, times.first);
  }
  function again(mine, wait) {
    clearTimeout(mine.timer);
    mine.timer = setTimeout(async () => {
      if (talk !== mine) return;
      if (Date.now() - mine.lostAt > times.giveUp || !book.has(placeOf(mine))) return end(mine.call ? CALL_LOST : LOST);
      // Without the other connection there's no ticket. That one comes back by itself.
      try { if (book.get(placeOf(mine)).state === 'online') await connect(mine); } catch (error) { if (isFinal(error)) return talk === mine && end(error.message, error.code); }
      if (talk === mine && !mine.session) again(mine, times.retry);
    }, wait);
    mine.timer.unref?.();
  }
  /** The server tells the others. If that fails, the connection is about to end, and the next one says it anyway. */
  const tellState = ({ session, muted, deaf }) => { session?.ask('state', { muted, deaf }).catch(() => {}); };

  async function begin(where, { muted = false, deaf = false } = {}) {
    end();
    const mine = talk = { ...where, muted, deaf, state: 'connecting', delay: null, session: null, stop: null, seen: Date.now(), lostAt: null, timer: null, since: null, pings: [], losses: 0, sent: 0, got: 0 };
    changed();
    try { await connect(mine); } catch (error) {
      if (talk !== mine) return false;
      end(mine.call ? error.message : null, error.code);
      throw error;
    }
    return talk === mine;
  }

  return {
    snapshot,
    /**
     * More about the connection, for someone who looks at it. Times are in ms and say how long ago something was, and `sent`
     * and `got` are bytes since the beginning, with your screen and the one you watch. The address isn't there: whoever shares
     * their screen shouldn't show it to everyone.
     */
    details() {
      if (!talk) return null;
      const now = Date.now();
      const { since, pings, losses, sent, got } = talk;
      return { on: since && now - since, pings: pings.map(({ at, ms }) => ({ ago: now - at, ms })), losses, sent, got, near: book.has(placeOf(talk)) && isNear(book.get(placeOf(talk)).address ?? '') };
    },
    /** Goes into a voice channel, and out of the one before. False: you've left or gone somewhere else in the meantime. */
    join: (server, channel, state) => begin({ server, channel }, state),
    /** The same for a private call. `server` passes it on, `keys` are from call-keys.mjs, and `friend` and `you` the numbers that the page knows you by. */
    call: ({ server, friend, you, keys }, state) => begin({ server: 'friends', channel: friend, call: { server, keys, you, other: null, people: [], timer: null } }, state),
    /** The server that everything goes through now, or null. */
    get through() { return talk && placeOf(talk); },
    /** Whether you talk (`muted`) and hear the others (`deaf`). */
    set({ muted, deaf }) {
      if (!talk || (talk.muted === muted && talk.deaf === deaf)) return;
      Object.assign(talk, { muted, deaf });
      tellState(talk);
      changed();
    },
    /** A piece of what you say, or a pause. That one goes out even when you've just muted yourself, or the others would take it for a gap. */
    send(data) {
      if (!talk?.session || (talk.muted && data[0] !== PAUSE)) return;
      const piece = talk.call ? talk.call.keys.sealSound(data) : data;
      if (talk.session.sendSound(piece)) count('sent', piece.length);
    },
    leave: () => end(),
    /** Showing your screen, and watching someone else's. False: it has ended again in the meantime. */
    share: () => screens.share(),
    unshare: () => screens.unshare(),
    async watch(member) {
      if (talk && !talk.call && book.isBlocked(talk.server, member)) throw new SessionError('You’ve blocked this person.', 'blocked');
      return screens.watch(member);
    },
    unwatch: () => screens.unwatch(),
    screenReady: (what) => screens.ready(what),
    sendPiece: (data) => screens.send(data),
    late: (ms) => screens.late(ms),
    needKey: () => screens.needKey(),
  };
}
