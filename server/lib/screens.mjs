import { randomBytes, toBase64Url } from '../../shared/crypto.mjs';
import { SEAL } from '../../shared/calls.mjs';
import { RefusedError } from '../../shared/protocol.mjs';
import { EXTRA, KEY, SCREEN_LIMITS, TONE, createClock, isScreenPiece, timeOf } from '../../shared/screen.mjs';
import { Allowance, Allowances } from './limits.mjs';

const refuse = (code) => { throw new RefusedError(code); };
const KEY_PAUSE = 1000; // ms between two pictures that stand on their own. They are large
const SLOW_PAUSE = 4000; // the same for someone who can't keep up, because everyone else pays for it too
const REPORT = 500;
const OLD = 5000; // so long counts what an app says about being late

/**
 * Passing on the screens that are shown in voice channels. Nothing is kept. What the connections send is in shared/screen.mjs.
 *
 * Whoever can't receive fast enough gets fewer pictures, or none until the next one that stands on its own, and nobody else
 * waits for them. If half of those who watch are late, whoever shares hears it and sends less.
 *
 * `mayShare(member, channel)` tells who may. `tell(channel)` is called when something has changed that the others see, and
 * `turnAway(client, code)` ends a connection. `upload()` is how many bytes per second all screens may need together, or null.
 * A `seat` is someone's place in a voice channel or a call, from voice.mjs. When it ends, that has to call gone().
 */
export function createScreens({ mayShare, tell, turnAway, upload = () => null, limits = SCREEN_LIMITS, now = Date.now }) {
  const shares = new Map(); // member -> { seat, line, viewers, rate, bytes, keyAt, keyDue, got, clock, late }
  const watching = new Map(); // member -> { seat, line, share, fresh, since, late, lateAt }. Everyone watches at most one screen
  const tickets = new Map(); // ticket -> { seat, of, until }. `of` is whose screen, or null to share
  const asks = new Allowances(10, 0.5, now);

  const inChannel = (channel) => [...shares.values()].filter(({ seat }) => seat.channel === channel);
  /** How many bytes per second a screen may need: what the host allows is shared by everyone who watches one. */
  const most = () => (upload() === null ? limits.bytesPerSecond : Math.min(limits.bytesPerSecond, Math.floor(upload() / Math.max(1, watching.size))));
  const send = (client, event) => client.connection.send(JSON.stringify({ ...event, t: 'event' }));

  function makeTicket(seat, of) {
    for (const [ticket, one] of tickets) if (one.until < now() || (one.seat === seat && (one.of === null) === (of === null))) tickets.delete(ticket);
    const ticket = toBase64Url(randomBytes(16));
    tickets.set(ticket, { seat, of, until: now() + limits.ticketMs });
    return ticket;
  }

  /** How far most of the viewers are behind because of their own lines, in ms: at least half of them are that late, or later. */
  function lateness({ viewers }) {
    const known = [...viewers].filter(({ lateAt }) => now() - lateAt < OLD).map(({ late }) => late).sort((a, b) => b - a);
    return known.length ? known[Math.ceil(known.length / 2) - 1] : null;
  }
  const report = (share) => send(share.line, { kind: 'watched', count: share.viewers.size, late: lateness(share), most: most() });
  /** With one viewer more or less, there is less or more for every screen. */
  const reportAll = () => { for (const share of shares.values()) report(share); };

  /** Asks for a picture that stands on its own, but not all the time. What comes too early is asked for later. */
  function wantKey(share, pause = KEY_PAUSE) {
    const at = share.keyAt + pause;
    if (now() < at) share.keyDue = Math.min(share.keyDue, at);
    else {
      Object.assign(share, { keyAt: now(), keyDue: Infinity });
      send(share.line, { kind: 'key' });
    }
  }

  function stopWatching(viewer, code = null) {
    const { seat, share, line } = viewer;
    if (watching.get(seat.member) !== viewer) return;
    watching.delete(seat.member);
    share.viewers.delete(viewer);
    if (code) turnAway(line, code);
    if (shares.get(share.seat.member) === share) report(share);
    tell(seat.channel);
  }
  /** `code` tells their app why, unless it has closed the connection itself. */
  function stopSharing(share, code = null) {
    const { seat, line, viewers } = share;
    if (shares.get(seat.member) !== share) return;
    shares.delete(seat.member);
    if (code) turnAway(line, code);
    for (const viewer of [...viewers]) stopWatching(viewer, 'screen-ended');
    tell(seat.channel);
    reportAll();
  }

  /** What an app asks over its connection, if it shares and if it watches. */
  const SHARER_ASKS = { line: (share) => ({ arrived: share.got }) };
  const VIEWER_ASKS = {
    late(viewer, { ms }) {
      if (!Number.isSafeInteger(ms) || ms < 0) refuse('not-understood');
      // What came late to this server is nobody's fault here: whoever shares knows it already.
      const late = Math.max(0, Math.min(ms, 60_000) - Math.round(viewer.share.late));
      Object.assign(viewer, { late, lateAt: now() });
      // Everything that is on its way comes too late. Without more of it, the line gets free again.
      if (late > limits.lateMs && viewer.fresh) Object.assign(viewer, { fresh: false, since: now() });
      return {};
    },
    /** Their picture is broken, for example after a mistake of the graphics card. */
    key(viewer) {
      viewer.fresh = false;
      wantKey(viewer.share);
      return {};
    },
  };
  const ask = (asked, who, message) => (Object.hasOwn(asked, message.op) ? asked[message.op](who, message) : refuse('not-understood'));

  const timer = setInterval(() => {
    for (const share of shares.values()) {
      if (share.viewers.size) report(share);
      if (share.keyDue <= now()) wantKey(share, 0);
    }
  }, REPORT);
  timer.unref();

  return {
    /** What others may know about someone in a voice channel. */
    of: (member) => ({ ...shares.has(member) && { sharing: true }, ...watching.has(member) && { watching: watching.get(member).share.seat.member } }),
    /** What the app asks over the connection for sound. */
    asks: {
      'screen.share'(seat) {
        if (!mayShare(seat.member, seat.channel)) refuse('screen-not-allowed');
        if (!asks.take(seat.member)) refuse('too-fast');
        return { ticket: makeTicket(seat, null) };
      },
      'screen.watch'(seat, { member }) {
        if (shares.get(member)?.seat.channel !== seat.channel || member === seat.member) refuse('screen-ended');
        if (!asks.take(seat.member)) refuse('too-fast');
        return { ticket: makeTicket(seat, member) };
      },
    },
    /** Someone comes with a ticket. Whatever has changed since they got it counts. */
    open(line, { ticket }) {
      const found = typeof ticket === 'string' ? tickets.get(ticket) : null;
      tickets.delete(ticket);
      if (!found || found.until < now()) refuse('ticket-unknown');
      const { seat, of } = found;
      if (of === null) {
        if (!mayShare(seat.member, seat.channel)) refuse('screen-not-allowed');
        const before = shares.get(seat.member);
        if (!before && (inChannel(seat.channel).length >= limits.shares || shares.size >= limits.all)) refuse('screen-limit');
        if (before) stopSharing(before, 'closing');
        const share = { seat, line, viewers: new Set(), keyAt: -Infinity, keyDue: Infinity, got: 0, clock: createClock(), late: 0,
          rate: new Allowance(limits.burst, limits.perSecond, now), bytes: new Allowance(limits.bytesBurst, limits.bytesPerSecond, now) };
        shares.set(seat.member, share);
        tell(seat.channel);
        return { report: () => report(share), hear: (data) => pass(share, data), ask: (message) => ask(SHARER_ASKS, share, message) };
      }
      const share = shares.get(of);
      if (share?.seat.channel !== seat.channel) refuse('screen-ended');
      const before = watching.get(seat.member);
      if (!before && upload() !== null && upload() / (watching.size + 1) < limits.least) refuse('screen-full');
      if (before) stopWatching(before, 'closing');
      const viewer = { seat, line, share, fresh: false, since: 0, late: 0, lateAt: -Infinity };
      share.viewers.add(viewer);
      watching.set(seat.member, viewer);
      tell(seat.channel);
      return { report() { reportAll(); wantKey(share); }, ask: (message) => ask(VIEWER_ASKS, viewer, message) };
    },
    /** A connection has ended. */
    ended(client) {
      for (const share of [...shares.values()]) if (share.line === client) stopSharing(share);
      for (const viewer of [...watching.values()]) if (viewer.line === client) stopWatching(viewer);
    },
    /** Someone's place in a voice channel is gone. With 'closing', their app may come back. */
    gone(seat, code) {
      for (const [ticket, one] of tickets) if (one.seat === seat) tickets.delete(ticket);
      const [share, viewer] = [shares.get(seat.member), watching.get(seat.member)];
      if (viewer?.seat === seat) stopWatching(viewer, code);
      if (share?.seat === seat) stopSharing(share, code);
    },
    /** Someone who looks after the server ends it. */
    stop(member) { const share = shares.get(member); if (share) stopSharing(share, 'screen-stopped'); },
    /** Who may share has changed, or how much. */
    review() {
      for (const share of [...shares.values()]) if (!mayShare(share.seat.member, share.seat.channel)) stopSharing(share, 'screen-not-allowed');
      reportAll();
    },
    close() {
      clearInterval(timer);
      for (const map of [shares, watching, tickets]) map.clear();
    },
  };

  /** A piece goes to everyone who watches. */
  function pass(share, data) {
    const { seat, viewers } = share;
    if (shares.get(seat.member) !== share) return;
    if (!isScreenPiece(data, typeof seat.channel === 'string' ? SEAL : 0)) refuse('not-understood');
    const kind = data[0];
    share.got += data.length;
    share.late += (share.clock.feed(timeOf(data), now()) - share.late) * 0.03; // of about the last second
    if (!share.rate.take() || !share.bytes.take(data.length)) {
      // What builds on a picture that was left out is worth nothing.
      if (kind !== TONE && kind !== EXTRA) for (const viewer of viewers) viewer.fresh = false;
      if (kind !== TONE && viewers.size) wantKey(share, SLOW_PAUSE);
      return;
    }
    for (const viewer of viewers) {
      const { connection } = viewer.line;
      const waiting = connection.waiting ?? 0;
      if (waiting > limits.stuck) {
        if (viewer.fresh) Object.assign(viewer, { fresh: false, since: now() });
        continue;
      }
      if (kind === KEY) viewer.fresh = viewer.fresh || now() - viewer.since > KEY_PAUSE;
      else if (kind !== TONE && !viewer.fresh) {
        if (waiting < limits.slow && now() - viewer.since > KEY_PAUSE) wantKey(share, SLOW_PAUSE);
        continue;
      }
      if (kind === KEY && !viewer.fresh) continue;
      if (kind === EXTRA && waiting > limits.slow) continue;
      connection.send(data);
    }
  }
}
