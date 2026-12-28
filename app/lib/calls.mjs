import { ME } from './friends/friends.mjs';
import { createCallKeys, markOf, newCallId, newCallKey } from './call-keys.mjs';

/** Something people can do something about. The message is shown as it is. */
export class CallError extends Error {
  constructor(message, code = 'call') { super(message); this.code = code; }
}

/** In ms. */
const TIMES = Object.freeze({ ring: 45_000, forget: 75_000, enter: 20_000, ping: 1500, calm: 10 * 60_000 });
const RINGS = 5; // of one friend, in `calm`. More calls are only shown

/**
 * Private calls: ringing, answering, and hanging up. SECURITY.md describes what protects them, and shared/calls.mjs what the
 * two apps say to each other. That goes through the private chat (`friends`). The sound goes through a server that both are
 * on (`book` has yours), and `voice` takes care of it once both have agreed, see voice.mjs.
 *
 * A call is { friend, caller, state, quiet }. The states: `calling` (theirs hasn't said anything yet), `ringing`, `agreed` (now the
 * page has to come, because it knows the microphone: see enter()), `joining` and `on` (both are there). `onChange(call, end)`
 * hears about every change. At the end, `call` is null and `end` is { friend, by, reason, code }: `by` is 'you' or 'friend' if
 * one of you ended it, and `reason` is for people, if there is something to say. `isQuiet()`: you don't want to be disturbed.
 */
export function createCalls({ book, friends, voice, onChange, isQuiet = () => false, times: given = {} }) {
  const times = { ...TIMES, ...given };
  const rung = new Map(); // friend -> when they've called lately
  let call = null; // { friend, id, key, caller, state, quiet, places, server, at, since, timer }

  const snapshot = () => call && { friend: call.friend, caller: call.caller, state: call.state, quiet: call.quiet, since: call.since };
  const changed = () => onChange(snapshot(), null);
  const nameOf = (friend) => friends.nameOf(friend);
  const noServer = () => new CallError('You aren’t connected to a server that calls can go through.', 'no-server');
  const isOpen = ({ state }) => state === 'calling' || state === 'ringing';
  const say = ({ friend, id }, step, more) => friends.tellCall(friend, { step, id, ...more });

  function begin(friend, id, key, caller, state) {
    call = { friend, id, key, caller, state, quiet: false, places: new Map(), server: null, at: Date.now(), since: null, timer: null };
    return call;
  }
  function wait(mine, ms, work) {
    clearTimeout(mine.timer);
    mine.timer = setTimeout(() => { if (call === mine) work(); }, ms);
    mine.timer.unref?.();
  }

  /**
   * The end of a call, whoever wanted it. `tell` is the last word for the other app, or null. `note`: it's put into the chat. Someone
   * who said no themselves hasn't missed anything (`declined`).
   */
  function finish(mine, { by = null, reason = null, code = null, tell = 'end', note = true, declined = false } = {}) {
    if (call !== mine) return;
    call = null;
    clearTimeout(mine.timer);
    if (tell) say(mine, tell, tell === 'no' ? { why: 'declined' } : {});
    if (mine.state === 'joining' || mine.state === 'on') voice.leave();
    if (note) noteCall(mine, declined);
    onChange(null, { friend: mine.friend, by, reason, code });
  }
  const noteCall = ({ friend, caller, at, since }, declined = false) =>
    friends.noteCall(friend, { at, ms: since && Date.now() - since, declined }, { mine: caller, missed: !caller && !since && !declined });

  // ---- The servers that both are on ----

  /** Your servers that calls can go through at the moment. */
  const usable = () => book.snapshot().filter(({ state, calls }) => state === 'online' && calls === true).map(({ id }) => id);
  /** How long the way to a server is, in ms. One that doesn't answer soon isn't good for a call. */
  async function measure(server) {
    const start = performance.now();
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, times.ping, null); });
    try {
      return await Promise.race([late, book.get(server).ask('ping').then(() => Math.round(performance.now() - start))]);
    } catch { return null; } finally { clearTimeout(timer); }
  }
  async function measureAll(servers) {
    return (await Promise.all(servers.map(async (server) => ({ server, ms: await measure(server) })))).filter(({ ms }) => ms !== null);
  }

  // ---- What the friend's app says ----

  async function asked(friend, { id, key, places }) {
    if (call && call.friend !== friend) {
      friends.tellCall(friend, { step: 'no', id, why: 'busy' });
      return friends.noteCall(friend, { at: Date.now(), ms: null }, { mine: false, missed: true });
    }
    let wanted = false;
    if (call?.caller && isOpen(call)) {
      // Both have called at the same moment. The smaller number counts, and nobody has to accept, because both wanted it.
      if (id >= call.id) return undefined;
      wanted = true;
      finish(call, { tell: null, note: false });
    } else if (call) finish(call, { tell: null }); // their app has started again, and doesn't know about the last one
    const mine = begin(friend, id, key, false, 'calling');
    const theirs = new Map(places.map(({ mark, ms }) => [mark, ms]));
    const shared = (await measureAll(usable().filter((server) => theirs.has(markOf(key, id, server))))).map(({ server, ms }) => ({ server, mark: markOf(key, id, server), ms }));
    if (call !== mine) return undefined;
    if (!shared.length) {
      say(mine, 'no', { why: 'no-server' });
      return finish(mine, { tell: null, note: false });
    }
    // The best one for both comes first.
    for (const { server, mark } of shared.sort((a, b) => a.ms + theirs.get(a.mark) - b.ms - theirs.get(b.mark))) mine.places.set(mark, server);
    mine.state = 'ringing';
    if (wanted) return accept();
    const lately = [...(rung.get(friend) ?? []).filter((at) => Date.now() - at < times.calm), Date.now()];
    rung.set(friend, lately);
    mine.quiet = isQuiet() || lately.length > RINGS;
    say(mine, 'rings');
    wait(mine, times.forget, () => finish(mine, { tell: null })); // their "end" got lost
    return changed();
  }

  const NOES = {
    declined: (name) => `${name} can’t talk right now.`,
    busy: (name) => `${name} is in another call.`,
    'no-server': () => null, // the page explains it
  };
  function hear(friend, message) {
    const { step, id } = message;
    if (step === 'ask') return void asked(friend, message).catch((error) => { console.error(error); if (call?.id === id) finish(call); });
    const mine = call;
    if (mine?.friend !== friend || mine.id !== id) return undefined;
    if (step === 'end') return finish(mine, { by: 'friend', tell: null });
    if (!mine.caller || !isOpen(mine)) return undefined;
    if (step === 'rings') {
      mine.state = 'ringing';
      return changed();
    }
    if (step === 'no') return finish(mine, { by: 'friend', tell: null, note: message.why !== 'no-server', reason: NOES[message.why](nameOf(friend)), code: message.why });
    const server = mine.places.get(message.mark);
    return server ? agree(mine, server) : finish(mine, { reason: 'The call didn’t work. Try again.' });
  }
  /** From here on, the page has a moment to come. */
  function agree(mine, server) {
    Object.assign(mine, { state: 'agreed', server });
    wait(mine, times.enter, () => finish(mine, { reason: 'The call didn’t work. Try again.' }));
    changed();
  }
  function accept() {
    const mine = call;
    if (mine?.state !== 'ringing' || mine.caller) return;
    const usual = usable();
    const [mark, server] = [...mine.places].find(([, one]) => usual.includes(one)) ?? [];
    if (!server || !say(mine, 'yes', { mark })) return void finish(mine, { reason: `The connection to ${nameOf(mine.friend)} was lost.` });
    agree(mine, server);
  }

  /** You hang up, give up, or decline. */
  function hangUp() {
    if (!call) return;
    const declined = !call.caller && isOpen(call);
    finish(call, { by: 'you', tell: declined ? 'no' : 'end', declined });
  }

  return {
    snapshot,
    /**
     * Calls a friend, and leaves what you're in for it: a voice channel, or a call with someone else. Rejects if calling isn't
     * possible, and then you stay where you are.
     */
    async start(friend) {
      if (call?.friend === friend) return;
      const why = friends.whyNoCall(friend) ?? (usable().length ? null : noServer());
      if (why) throw why;
      hangUp();
      voice.leave();
      const mine = begin(friend, newCallId(), newCallKey(), true, 'calling');
      changed();
      const servers = await measureAll(usable());
      if (call !== mine) return;
      const lost = friends.whyNoCall(friend) ?? (servers.length ? null : noServer());
      if (!lost) {
        for (const { server } of servers) mine.places.set(markOf(mine.key, mine.id, server), server);
        say(mine, 'ask', { key: mine.key, places: servers.map(({ server, ms }) => ({ mark: markOf(mine.key, mine.id, server), ms })) });
        return wait(mine, times.ring, () => finish(mine, { reason: `${nameOf(friend)} didn’t answer.` }));
      }
      finish(mine, { tell: null, note: false });
      throw lost;
    },
    accept,
    /** The page is ready for the sound. False: it's over in the meantime. */
    async enter(state) {
      const mine = call;
      if (mine?.state !== 'agreed') return false;
      voice.leave(); // a voice channel. From here on, the end of what you're in is the end of the call
      mine.state = 'joining';
      clearTimeout(mine.timer);
      changed();
      try {
        return await voice.call({ server: mine.server, friend: mine.friend, you: ME, keys: createCallKeys(mine.key, mine.id, mine.caller) }, state) && call === mine;
      } catch (error) {
        finish(mine, { reason: error.message });
        return false;
      }
    },
    end: hangUp,
    /** CaelisLux or its page has ended, and not the person. */
    drop() { if (call) finish(call); },

    hear,
    /** The connection to a friend has ended. `over`: you're no longer friends. A call that has begun doesn't need it. */
    parted(friend, over) {
      if (call?.friend !== friend) return;
      if (over) finish(call, { tell: null });
      else if (isOpen(call)) finish(call, { tell: null, reason: call.caller ? `The connection to ${nameOf(friend)} was lost.` : null });
    },
    /** News from voice.mjs: `talk` is what you're in now, or null. True: it was about the call. */
    talkChanged(talk, reason, code) {
      const mine = call;
      if (!mine || !['joining', 'on'].includes(mine.state)) return false;
      if (talk?.through) {
        if (!mine.since && talk.people.length > 1) {
          Object.assign(mine, { since: Date.now(), state: 'on' });
          changed();
        }
      } else if (code === 'call-ended') finish(mine, { by: 'friend', tell: null });
      else finish(mine, { reason }); // you went into a voice channel instead, or the connection is lost
      return true;
    },
  };
}
