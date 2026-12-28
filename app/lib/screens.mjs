import { RefusedError } from '../../shared/protocol.mjs';
import { KEY, SCREEN_LIMITS, TONE, createClock } from '../../shared/screen.mjs';
import { SessionError } from '../../shared/session.mjs';

/** The server knows you and says that it's over. */
const FINAL = ['screen-ended', 'screen-stopped', 'screen-not-allowed', 'screen-limit', 'screen-full', 'channel-unknown', 'not-understood'];
/** In ms. */
const TIMES = Object.freeze({ retry: 1500, tries: 8, look: 125 });
/** Bytes that this computer couldn't send yet. From MOST on, pictures are left out until only FEW wait. */
const [FEW, MOST] = [64 * 1024, 1024 * 1024];
const MISSING = 30; // answers that aren't here yet
const EARLY = 300; // pieces that wait for the page
const [SPAN, SHORTEST] = [3000, 200]; // ms in which it's counted how much gets through, and how many of them the line has to be busy

/**
 * The screen you show in your voice channel, and the one you watch there, with a connection to the server for each of them.
 * See shared/screen.mjs.
 *
 * `open(op, data, signal)` asks for a ticket and gives the session that it was good for, as long as you're in a voice
 * channel. `onChange(reason)` hears when something is different: `reason` says why it's over, if that's worth a word.
 * `onNeed(news)` gets what whoever makes the pictures has to know: { key }, or { count, late, most, lag, room }: `lag` is
 * how many ms something waits in your own line, and `room` how many bytes per second get through it then, or null. `onPiece(data)` gets the pieces of the screen you watch, and tells whether they could go on to the page. Until the page is ready, they wait.
 * `onTraffic('sent' or 'got', bytes)` counts what goes over your line. In a private call, `seal(data)` encrypts a piece and `unseal(data)`
 * opens it, or gives null for one that isn't from this call.
 */
export function createScreens({ open, onChange, onNeed, onPiece, isBlocked, onTraffic = () => {}, seal = (data) => data, unseal = (data) => data, times = TIMES }) {
  const parts = { share: null, watch: null }; // { what, member, state, session, stop, timer, look, tries, need, line, broken, early }

  function end(what, reason = null) {
    const mine = parts[what];
    if (!mine) return;
    parts[what] = null;
    clearTimeout(mine.timer);
    clearInterval(mine.look);
    mine.stop?.abort();
    mine.session?.close();
    onChange(reason);
  }

  async function connect(mine) {
    const { what, member } = mine;
    const stop = mine.stop = new AbortController();
    const session = await open(what === 'share' ? 'screen.share' : 'screen.watch', what === 'share' ? {} : { member }, stop.signal);
    if (parts[what] !== mine || mine.stop !== stop) return session.close();
    Object.assign(mine, { session, stop: null, state: 'on', tries: 0, broken: false, line: { clock: createClock(), way: 0, asked: [], busy: [] } });
    session.onclose = (error) => { if (mine.session === session) lose(mine, error); };
    if (session.closed) return session.onclose(new SessionError('The connection was lost.', 'closed'));
    if (what === 'watch') session.onsound = (data) => {
      onTraffic('got', data.length);
      if (parts.watch !== mine) return;
      if (isBlocked(member)) return end('watch');
      const piece = unseal(data);
      if (piece && !onPiece(piece)) keep(mine, piece);
    };
    else {
      session.onevent = (event) => { if (parts.share === mine) hear(mine, event); };
      clearInterval(mine.look);
      mine.look = setInterval(() => look(mine), times.look);
      mine.look.unref?.();
    }
    return onChange(null);
  }

  /** Everything since the last picture that stands on its own. */
  function keep(mine, data) {
    if (data[0] === KEY) mine.early = [];
    if (data[0] === KEY || (mine.early.length && mine.early.length < EARLY)) mine.early.push(data);
  }
  const isAmount = (value) => Number.isSafeInteger(value) && value >= 0;
  /** What the server says about those who watch. */
  function hear(mine, { kind, count, late, most }) {
    if (kind === 'key') return onNeed({ key: true });
    if (kind !== 'watched' || !isAmount(count)) return undefined;
    const before = mine.need.count;
    mine.need = { count, late: isAmount(late) ? late : null, most: isAmount(most) ? Math.min(most, SCREEN_LIMITS.bytesPerSecond) : SCREEN_LIMITS.bytesPerSecond };
    tellNeed(mine);
    if (before !== count) onChange(null);
    return undefined;
  }
  const tellNeed = (mine) => onNeed({ ...mine.need, ...measure(mine) });
  /** What the answers of the server tell about your line. One that is still missing counts as well. */
  function measure({ line: { way, asked, busy } }) {
    const lag = Math.round(Math.max(0, way, ...asked.length ? [performance.now() - asked[0].at - asked[0].usual] : []));
    const [ms, bytes] = ['ms', 'bytes'].map((what) => busy.reduce((sum, one) => sum + one[what], 0));
    return { lag, room: ms >= SHORTEST && bytes > 0 ? Math.round(bytes / ms * 1000) : null };
  }
  /** Your own line may be the slow one, and voices have to get through it too. So it's looked at several times a second. */
  async function askLine({ session, line }) {
    const one = { at: performance.now(), usual: line.usual ?? 0 };
    line.asked.push(one);
    try {
      const { arrived } = await session.ask('line');
      const now = performance.now();
      line.way = line.clock.feed(one.at, now);
      line.usual = now - one.at - line.way;
      if (!isAmount(arrived)) return;
      // What the line can take only shows while something waits in it all the time, from one answer to the next.
      if (line.last && now - line.way <= line.last.at) line.busy.push({ at: now, ms: now - line.last.at, bytes: arrived - line.last.arrived });
      line.last = { at: now, arrived };
      while (now - line.busy[0]?.at > SPAN) line.busy.shift();
    } catch { /* The connection has ended, or this server doesn't tell. */ } finally { line.asked.splice(line.asked.indexOf(one), 1); }
  }
  function look(mine) {
    if (!mine.session) return;
    const { waiting } = mine.session;
    if (mine.need.count) {
      tellNeed(mine);
      if (mine.line.asked.length < MISSING) void askLine(mine);
    }
    if (mine.broken && waiting <= FEW) {
      mine.broken = false;
      onNeed({ key: true });
    }
  }

  const isFinal = (error) => error instanceof RefusedError && FINAL.includes(error.code);
  function lose(mine, error) {
    if (parts[mine.what] !== mine) return;
    Object.assign(mine, { session: null, state: 'connecting' });
    if (isFinal(error)) return end(mine.what, error.code === 'screen-ended' ? null : error.message);
    onChange(null);
    again(mine);
  }
  function again(mine) {
    clearTimeout(mine.timer);
    mine.timer = setTimeout(async () => {
      if (parts[mine.what] !== mine || mine.session) return;
      if (++mine.tries > times.tries) return end(mine.what, mine.what === 'share' ? 'The others can’t see your screen any more, because the connection was lost.' : null);
      try { await connect(mine); } catch (error) { if (parts[mine.what] === mine && isFinal(error)) return end(mine.what, error.code === 'screen-ended' ? null : error.message); }
      if (parts[mine.what] === mine && !mine.session) again(mine);
    }, times.retry);
    mine.timer.unref?.();
  }

  /** False: you've stopped or chosen another one in the meantime. */
  async function start(what, member = null) {
    end(what);
    const mine = parts[what] = { what, member, state: 'connecting', session: null, stop: null, timer: null, look: null, tries: 0, need: { count: 0, late: null, most: SCREEN_LIMITS.bytesPerSecond }, line: { way: 0, asked: [], busy: [] }, broken: false, early: [] };
    onChange(null);
    try { await connect(mine); } catch (error) {
      if (parts[what] !== mine) return false;
      end(what);
      throw error;
    }
    return parts[what] === mine;
  }

  return {
    snapshot: () => ({ share: parts.share && { state: parts.share.state, count: parts.share.need.count }, watch: parts.watch && { member: parts.watch.member, state: parts.watch.state } }),
    share: () => start('share'),
    watch: (member) => start('watch', member),
    unshare: () => end('share'),
    unwatch: () => end('watch'),
    /** The way to the voice channel was lost, and these with it. They come back once it does. */
    pause() { for (const mine of Object.values(parts)) if (mine) { clearTimeout(mine.timer); mine.tries = 0; } },
    resume() { for (const mine of Object.values(parts)) if (mine && !mine.session) again(mine); },
    end() { end('share'); end('watch'); },
    /** The page is on the line now, for one of the two. */
    ready(what) {
      const mine = parts[what];
      if (!mine) return;
      if (what === 'share') return tellNeed(mine);
      for (const data of mine.early.splice(0)) onPiece(data);
    },
    /** A piece of your screen. What your line can't take is left out, and then a picture that stands on its own has to come first. */
    send(data) {
      const { share } = parts;
      if (!share?.session) return;
      if (data[0] !== TONE) {
        if (share.session.waiting > MOST) share.broken = true;
        else if (share.broken && data[0] === KEY && share.session.waiting <= FEW) share.broken = false;
        if (share.broken) return;
      }
      const piece = seal(data);
      onTraffic('sent', piece.length);
      share.session.sendPiece(piece);
    },
    /** What whoever shows you the pictures has to say about them. */
    late(ms) { parts.watch?.session?.ask('late', { ms }).catch(() => {}); },
    needKey() { parts.watch?.session?.ask('key').catch(() => {}); },
  };
}
