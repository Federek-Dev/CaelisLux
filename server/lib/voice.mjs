import { randomBytes, toBase64Url } from '../../shared/crypto.mjs';
import { RefusedError } from '../../shared/protocol.mjs';
import { PEOPLE, isSealedPiece } from '../../shared/calls.mjs';
import { SOUND, VOICE_LIMITS, isPiece, packVoice } from '../../shared/voice.mjs';
import { Allowance } from './limits.mjs';
import { createScreens } from './screens.mjs';

const refuse = (code) => { throw new RefusedError(code); };
/** Private calls are in a room with a name. The channels have numbers. */
const isCall = (channel) => typeof channel === 'string';
const IN_CALL = Object.freeze({ speak: true, share: true });

/**
 * Who is in which voice channel, and passing on what they say. All of it is only in the memory, and sound isn't kept at all.
 * What the connections send is in shared/voice.mjs.
 *
 * People can also show a screen there, see screens.mjs. `upload` is for that.
 *
 * The same goes for private calls between two members, see shared/calls.mjs: for them, `channel` is the name of their room. Nobody
 * else hears that it's there, and what's decided about channels doesn't count in it. `calls()` tells whether the host allows them.
 *
 * `store` tells who can be where. `tellIn(channel, event)` tells those who can see a channel, and `turnAway(client, code)` ends a connection.
 * A `client` is a connection as the hub knows it: `main` is the one where someone has signed in, and `line` the one for sound.
 */
export function createVoice({ store, tellIn, turnAway, upload, calls = () => true, limits = VOICE_LIMITS, screenLimits, now = Date.now }) {
  const seats = new Map(); // member -> { member, channel, main, line, muted, deaf, silenced, heard, rate, bytes }. Nobody can be in two channels
  const tickets = new Map(); // ticket -> { main, channel, until }

  const inside = (channel) => [...seats.values()].filter((seat) => seat.channel === channel);
  /** What others may know. `silenced`: a moderator has muted them, or they aren't allowed to talk there. `sharing`: they show a screen, and `watching`: whose they watch. */
  const peopleIn = (channel) => inside(channel).map(({ member, muted, deaf, silenced }) => ({ member, muted, deaf, silenced, ...screens.of(member) }));
  function tell(channel) {
    const people = peopleIn(channel);
    if (!isCall(channel)) return tellIn(channel, { kind: 'voice', people });
    for (const { member, line } of inside(channel)) line.connection.send(JSON.stringify({ t: 'event', kind: 'call', you: member, people }));
  }
  const placeOf = (member, channel) => (!isCall(channel) ? store.access(member).get(channel) : calls() ? IN_CALL : undefined);
  const isSilenced = (member, channel) => !isCall(channel) && (!placeOf(member, channel)?.speak || store.member(member).silenced);
  /** Whoever was muted for everyone can't show anything either. */
  const mayShare = (member, channel) => Boolean(placeOf(member, channel)?.share) && (isCall(channel) || !store.member(member).silenced);
  const isVoice = (channel) => store.channels().some(({ id, kind }) => id === channel && kind === 'voice');
  const hasRoom = (channel, member) => inside(channel).filter((seat) => seat.member !== member).length < (isCall(channel) ? PEOPLE : limits.people);

  const screens = createScreens({ mayShare, tell, turnAway, upload, now, ...screenLimits && { limits: screenLimits } });

  /** Takes someone out. `code` tells their app why, unless it has closed the connection itself. With 'closing', it may try again. */
  function stand(seat, code = null) {
    if (seats.get(seat.member) !== seat) return;
    seats.delete(seat.member);
    if (code) turnAway(seat.line, code);
    screens.gone(seat, 'closing');
    tell(seat.channel);
  }

  const watch = setInterval(() => {
    for (const seat of [...seats.values()]) if (now() - seat.heard > limits.silentMs) stand(seat, 'closing');
    for (const [ticket, { until }] of tickets) if (until < now()) tickets.delete(ticket);
  }, 5000);
  watch.unref();

  return {
    peopleIn, screens,
    /** Lets a member into a voice channel they can see, or into a call. They come with the ticket, over another connection. */
    ticket(main, channel) {
      if (!isCall(channel) && !isVoice(channel)) refuse('not-understood');
      if (!hasRoom(channel, main.member)) refuse('voice-full');
      for (const [ticket, one] of tickets) if (one.main === main) tickets.delete(ticket);
      const ticket = toBase64Url(randomBytes(16));
      tickets.set(ticket, { main, channel, until: now() + limits.ticketMs });
      return ticket;
    },
    /** Someone comes with a ticket. Whatever has changed since they got it counts. */
    sit(line, { ticket, muted, deaf }) {
      const found = typeof ticket === 'string' ? tickets.get(ticket) : null;
      tickets.delete(ticket);
      if (!found || found.until < now() || found.main.phase !== 'open') refuse('ticket-unknown');
      const { main, channel } = found;
      const { member } = main;
      if (!placeOf(member, channel)) refuse(isCall(channel) ? 'calls-off' : 'channel-unknown');
      if (!hasRoom(channel, member)) refuse('voice-full');
      const before = seats.get(member);
      const seat = { member, channel, main, line, muted: muted === true, deaf: deaf === true, silenced: isSilenced(member, channel), heard: now(),
        rate: new Allowance(limits.burst, limits.perSecond, now), bytes: new Allowance(limits.bytesBurst, limits.bytesPerSecond, now) };
      seats.delete(member); // so that they stand at the end of the list
      seats.set(member, seat);
      if (before) {
        turnAway(before.line, 'voice-elsewhere');
        screens.gone(before, 'closing');
        if (before.channel !== channel) tell(before.channel);
      }
      if (!isCall(channel)) tell(channel);
      return seat;
    },
    /** Their app knows by now that it worked. In a call, both hear over this connection who is there. */
    seated(seat) { if (isCall(seat.channel)) tell(seat.channel); },
    /** A piece of sound goes to everyone else in the channel. What isn't allowed is left out without a word, because the news of it may still be on its way. */
    hear(seat, data) {
      if (seats.get(seat.member) !== seat) return;
      if (!(isCall(seat.channel) ? isSealedPiece(data) : isPiece(data))) refuse('not-understood');
      if (!seat.rate.take() || !seat.bytes.take(data.length)) return;
      if (data[0] === SOUND && (seat.muted || seat.silenced || !placeOf(seat.member, seat.channel)?.speak)) return;
      const packed = packVoice(seat.member, data);
      for (const other of seats.values()) {
        if (other.channel === seat.channel && other !== seat && !other.deaf && !(other.line.connection.waiting > limits.behind)) other.line.connection.send(packed);
      }
    },
    /** What the app asks over the connection for sound. */
    asks: {
      ...screens.asks,
      ping(seat) { seat.heard = now(); return {}; },
      state(seat, { muted, deaf }) {
        if (typeof muted !== 'boolean' || typeof deaf !== 'boolean') refuse('not-understood');
        if (seats.get(seat.member) !== seat || (seat.muted === muted && seat.deaf === deaf)) return {};
        Object.assign(seat, { muted, deaf });
        tell(seat.channel);
        return {};
      },
      /** Someone hangs up, and doesn't only lose the connection. */
      end(seat) {
        if (!isCall(seat.channel)) refuse('not-understood');
        if (seats.get(seat.member) !== seat) return {};
        for (const other of inside(seat.channel)) if (other !== seat) stand(other, 'call-ended');
        return {};
      },
    },
    /** A connection has ended, of either kind. */
    ended(client) {
      for (const [ticket, { main }] of tickets) if (main === client) tickets.delete(ticket);
      screens.ended(client);
      for (const seat of [...seats.values()]) if (seat.line === client) stand(seat);
      else if (seat.main === client) stand(seat, 'closing');
    },
    /** Takes someone out who isn't a member any more. */
    remove(member, code) { const seat = seats.get(member); if (seat) stand(seat, code); },
    /** The same in voice channels only, for those who look after the server. A private call is none of their business. */
    disconnect(member) { const seat = seats.get(member); if (seat && !isCall(seat.channel)) stand(seat, 'voice-removed'); },
    stopScreen(member) { if (!isCall(seats.get(member)?.channel)) screens.stop(member); },
    /** Who can be where may have changed, or who was muted for everyone. */
    review() {
      const changed = new Set();
      for (const seat of [...seats.values()]) {
        if (!placeOf(seat.member, seat.channel)) { stand(seat, isCall(seat.channel) ? 'calls-off' : 'channel-unknown'); continue; }
        const silenced = isSilenced(seat.member, seat.channel);
        if (silenced !== seat.silenced) changed.add(seat.channel);
        seat.silenced = silenced;
      }
      for (const channel of changed) tell(channel);
      screens.review();
    },
    /** The server ends. Nobody is told any more, because the store closes too. */
    close() {
      clearInterval(watch);
      screens.close();
      seats.clear();
      tickets.clear();
    },
  };
}
