import { fromBase64Url } from '../../../shared/crypto.mjs';
import { RefusedError } from '../../../shared/protocol.mjs';
import { isGateKey, newGateKey, openCode, sealCode } from './keys.mjs';

/**
 * Adding a friend from a server: one asks, and the other accepts or declines. The server passes three small messages on,
 * and a one-time code that it can't read. After that, both apps meet through Tor as with any code. SECURITY.md
 * describes what the host could do, and why people should compare the safety words.
 *
 * The server forgets a request when one of the two goes offline, but the apps don't: `account.asks` has who you've asked,
 * who has asked you, and whom you've declined while they were away. Your app asks again by itself once both are there,
 * always with new keys.
 *
 * States of a request that came `in`: asked, preparing (the code), ready (it was sent). Of one that went `out`: waiting
 * (until both are online; `agreed` if they had asked first), asking, joining. Both: failed, and declined for `out`.
 *
 * Whoever gives up tells the other one, so nobody waits for something that can't come any more. When both had agreed
 * already and it failed, asking again needs no second yes.
 */

const MOST = 30; // requests from one server that are shown at the same time
const MOST_KEPT = 300; // of all kinds, in the account file
const OVER = ['failed', 'declined'];
const LATER = ['member-offline', 'too-fast', 'closed', 'timeout']; // reasons to ask once more, by itself
const TIMES = {
  keep: 30 * 24 * 60 * 60_000,
  settle: 1500, // after the server says that a request is over, it says whether they went offline
  stale: 3 * 60_000, // both are online, and their app doesn't ask again: they've taken it back
  pause: 90_000, // when the server wants you to go slower
};

const isKept = (ask) => fromBase64Url(ask?.server, 32) && Number.isSafeInteger(ask.member) && ask.member > 0 && ['in', 'out', 'no'].includes(ask.way) && Number.isFinite(ask.at);

/** `server(id)` gives a server from the list (servers.mjs), `friends` is from friends.mjs. `allowed(server)`: whether you want requests from there. `blocked(server, member)`: those get no answer. */
export function createRequests({ account = {}, save = async () => {}, server: find, friends, allowed, blocked = () => false, onEvent, onRequest = () => {}, times: given = {} }) {
  const times = { ...TIMES, ...given };
  const open = new Map(); // 'server member' -> request
  const refused = new Map(); // 'server member' -> { server, member, at, timer }: who gets a no as soon as they're there
  let closed = false;

  const nameOf = ({ server, member }) => `${server} ${member}`;
  const isOld = ({ at }) => !(Math.abs(Date.now() - at) <= times.keep);
  const linkOf = (server) => { try { return find(server); } catch { return null; } };
  const isThere = ({ server, member }) => { const link = linkOf(server); return link?.state === 'online' && link.members.get(member)?.online === true; };

  for (const { server, member, way, at, agreed } of (Array.isArray(account.asks) ? account.asks : []).filter((ask) => isKept(ask) && !isOld(ask)).slice(-MOST_KEPT)) {
    const entry = { server, member, way, at, agreed: agreed === true, state: way === 'in' ? 'asked' : 'waiting', problem: null, key: null, stop: new AbortController() };
    if (way === 'no') refused.set(nameOf(entry), { server, member, at }); else open.set(nameOf(entry), entry);
  }

  const snapshot = () => [...open.values()].map(({ server, member, way, state, problem, agreed }) => ({ server, member, way, state, problem, ...state === 'waiting' && { agreed: agreed === true } }));
  function changed() {
    if (closed) return;
    onEvent('requests', snapshot());
    const kept = [...open.values()].filter(({ state }) => ['waiting', 'asking', 'asked'].includes(state)).map(({ server, member, way, at, agreed }) => ({ server, member, way, at, ...agreed && { agreed } }));
    const asks = [...kept, ...[...refused.values()].map(({ server, member, at }) => ({ server, member, at, way: 'no' }))].slice(-MOST_KEPT);
    if (JSON.stringify(asks) === JSON.stringify(account.asks ?? [])) return;
    account.asks = asks;
    Promise.resolve(save()).catch(() => {}); // the page gets a warning, and the next change tries again
  }
  const isCurrent = (entry) => !closed && open.get(nameOf(entry)) === entry;
  function end(entry) {
    entry.stop.abort();
    clearTimeout(entry.timer);
  }
  function set(entry, state, problem = null) {
    if (!isCurrent(entry)) return;
    Object.assign(entry, { state, problem });
    changed();
  }
  function drop(entry) {
    if (!isCurrent(entry)) return;
    open.delete(nameOf(entry));
    end(entry);
    changed();
  }
  /** Whether they were still waiting for your no. */
  function unrefuse(one) {
    clearTimeout(refused.get(nameOf(one))?.timer);
    return refused.delete(nameOf(one));
  }
  function add(entry) {
    const before = open.get(nameOf(entry));
    if (before) end(before);
    unrefuse(entry);
    open.set(nameOf(entry), Object.assign(entry, { at: entry.at ?? Date.now(), problem: null, stop: new AbortController() }));
    changed();
    return entry;
  }
  function after(entry, ms, work) {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => { entry.timer = null; if (isCurrent(entry)) work(); }, ms);
    entry.timer.unref?.();
  }

  const tellOver = async ({ server, member }) => { try { await find(server).ask('friend.stop', { member }); } catch { /* They notice it themselves after a while. */ } };

  /** What ends in a friend or in a problem, on both sides. */
  function follow(entry, work) {
    work.then((friend) => {
      drop(entry);
      if (!closed) onEvent('befriended', { friend, name: friends.nameOf(friend), quiet: true });
    }, (error) => {
      if (!isCurrent(entry) || OVER.includes(entry.state)) return; // one of you has ended it
      void tellOver(entry);
      if (error.code === 'cancelled') drop(entry); else set(entry, 'failed', error.message);
    });
  }

  /** What the code is locked for: this server, who asked, and who answers. */
  const about = ({ server, member, way }) => { const { you } = find(server); return way === 'in' ? [server, member, you] : [server, you, member]; };

  async function answer({ server, member }, box) { await find(server).ask('friend.answer', { member, box }); }

  function accept(entry) {
    entry.agreed = true;
    set(entry, 'preparing');
    follow(entry, friends.offer({ place: { server: entry.server, member: entry.member }, signal: entry.stop.signal, async onReady(secret) {
      await answer(entry, sealCode(secret, entry.key, about(entry)));
      set(entry, 'ready');
    } }));
  }

  /** You want it, and it goes on as soon as both are there. */
  const wait = ({ server, member, at, agreed }) => add({ server, member, way: 'out', state: 'waiting', at, agreed });

  /** Asks someone who is online. Gives the reason if that didn't work, and nobody has to hear of it if it only takes longer. */
  async function send(entry) {
    clearTimeout(entry.timer);
    entry.timer = null;
    entry.stopped = false;
    entry.mine = newGateKey();
    set(entry, 'asking');
    try {
      await friends.prepare();
      if (!isCurrent(entry) || entry.state !== 'asking') return null;
      friends.startTor();
      await find(entry.server).ask('friend.ask', { member: entry.member, key: entry.mine.publicKey.toString('base64url') });
      return null;
    } catch (error) {
      if (!isCurrent(entry) || entry.state !== 'asking') return null; // they've asked meanwhile, or you've taken it back
      if (!LATER.includes(error.code)) return error;
      set(entry, 'waiting');
      after(entry, error.code === 'too-fast' ? times.pause : times.settle, () => look(entry));
      return null;
    }
  }

  /** Your no is only for the request that you've seen. If their app doesn't ask for it, they've taken it back, and the next request is a new one. */
  function lookRefused(one) {
    if (!isThere(one)) {
      clearTimeout(one.timer);
      one.timer = null;
    } else if (!one.timer) {
      one.timer = setTimeout(() => { if (!closed && unrefuse(one)) changed(); }, times.stale);
      one.timer.unref?.();
    }
  }

  /** What to do now that something about the server or its member has changed. */
  function look(entry) {
    const { state } = entry;
    if (isOld(entry) && ['waiting', 'asked'].includes(state)) return drop(entry);
    const link = linkOf(entry.server);
    if (link?.state === 'online' && !link.members.has(entry.member) && !OVER.includes(state)) {
      if (['asked', 'asking', 'waiting', 'preparing'].includes(state)) drop(entry); // they've left the server
      return;
    }
    const there = isThere(entry);
    if (state === 'waiting') {
      if (there && !entry.timer) void send(entry).then((error) => { if (error) set(entry, 'failed', error.message); });
    } else if (link?.state !== 'online' || (entry.stopped && !there)) {
      // The server has forgotten the request, but you haven't.
      entry.stopped = false;
      if (state === 'asking' || state === 'preparing') wait(entry);
      else if (state === 'asked') {
        clearTimeout(entry.timer);
        Object.assign(entry, { key: null, timer: null });
      }
    } else if (state === 'asked' && !entry.key && !there) {
      clearTimeout(entry.timer);
      entry.timer = null;
    } else if (state === 'asked' && !entry.key && !entry.timer) after(entry, times.stale, () => { if (!entry.key) drop(entry); });
  }

  return {
    snapshot,
    /** Asks a member of a server. If they have asked you already, that's a yes. `waiting`: they aren't online, so it goes out later. */
    async ask(server, member) {
      const known = open.get(nameOf({ server, member }));
      if (known?.state === 'asked') return this.accept(server, member);
      if (known && !OVER.includes(known.state)) return {};
      find(server);
      await friends.prepare();
      if (open.size >= MOST_KEPT) throw new RefusedError('too-fast');
      const entry = add({ server, member, way: 'out', state: 'waiting', agreed: known?.agreed === true });
      if (!isThere(entry)) return { waiting: true };
      const error = await send(entry);
      if (error) { drop(entry); throw error; }
      return entry.state === 'waiting' ? { waiting: true } : {};
    },
    /** Says yes. If they aren't online, their app hears it later. */
    async accept(server, member) {
      const entry = open.get(nameOf({ server, member }));
      if (entry?.state !== 'asked') return {};
      await friends.prepare();
      if (!isCurrent(entry) || entry.state !== 'asked') return {};
      if (entry.key) accept(entry);
      else look(wait({ ...entry, at: Date.now(), agreed: true }));
      return {};
    },
    /** Declines a request, takes back your own, or puts one away that is over. */
    async end(server, member) {
      const entry = open.get(nameOf({ server, member }));
      if (!entry) return {};
      const { state } = entry;
      if (state === 'asked' && !entry.key) {
        const no = { server, member, at: Date.now() };
        refused.set(nameOf(entry), no);
        lookRefused(no);
      }
      drop(entry);
      if (state === 'asked' && entry.key) await answer(entry, null).catch(() => {}); // they may have taken it back in the same moment
      else if (!OVER.includes(state) && state !== 'waiting' && state !== 'asked') await tellOver(entry);
      return {};
    },
    /** You've blocked someone. Your own request ends, and theirs gets no answer. */
    forget(server, member) {
      const entry = open.get(nameOf({ server, member }));
      unrefuse({ server, member });
      if (!entry) return changed();
      drop(entry);
      if (!OVER.includes(entry.state) && entry.state !== 'waiting' && entry.state !== 'asked') void tellOver(entry);
    },
    /** News from a server, which could be anything. */
    receive({ server, member, step, key, box }) {
      const entry = open.get(nameOf({ server, member }));
      if (step === 'ask') {
        const theirs = fromBase64Url(key, 32);
        if (!theirs || !isGateKey(theirs) || blocked(server, member)) return;
        const no = unrefuse({ server, member });
        if (no) changed();
        if (no || !allowed(server) || !friends.usable()) return void answer({ server, member }, null).catch(() => {});
        // Both want it. If both have asked at the same time, the one with the smaller number makes the code, and the other one waits for it.
        const both = entry?.way === 'out' && ['asking', 'waiting'].includes(entry.state);
        if (both && entry.state === 'asking' && find(server).you > member) return;
        if (entry && !both && !OVER.includes(entry.state) && entry.state !== 'asked') return;
        if (!entry && [...open.values()].filter((one) => one.server === server && one.way === 'in').length >= MOST) return;
        const agreed = entry?.agreed && entry.state === 'failed';
        const next = add({ server, member, way: 'in', state: 'asked', key: Buffer.from(theirs) });
        if (both || agreed) accept(next);
        else if (entry?.state !== 'asked') onRequest(next);
      } else if (step === 'stop') {
        if (!entry || OVER.includes(entry.state) || entry.state === 'waiting') return;
        if (['ready', 'joining'].includes(entry.state)) {
          set(entry, 'failed', 'You didn’t find each other.');
          return entry.stop.abort();
        }
        // They've taken it back or given up, unless they turn out to be offline.
        entry.stopped = true;
        if (entry.state === 'asked') entry.key = null;
        // If this PC was too busy meanwhile, the news may be here already, but unread. It's read before setImmediate goes on.
        after(entry, times.settle, () => setImmediate(() => {
          if (!isCurrent(entry) || !entry.stopped) return;
          look(entry);
          if (!isCurrent(entry) || !entry.stopped) return;
          if (entry.state === 'asked') return drop(entry);
          set(entry, 'failed', entry.state === 'asking' ? 'They stopped before it was done.' : 'You didn’t find each other.');
          entry.stop.abort();
        }));
      } else if (entry?.state === 'asking' && step === 'no') set(entry, 'declined');
      else if (entry?.state === 'asking' && step === 'code') {
        const secret = openCode(box, entry.mine, about(entry));
        if (!secret) return set(entry, 'failed', 'The answer couldn’t be read. Ask again.');
        entry.agreed = true;
        set(entry, 'joining');
        follow(entry, friends.accept(secret, { place: { server, member }, signal: entry.stop.signal }));
      }
    },
    /** A server has changed, or is gone from the list (`state` is missing). What still needs it goes on when it's back. */
    watch({ id, server = id, state }) {
      for (const one of [...refused.values()].filter((other) => other.server === server)) if (state === undefined) unrefuse(one); else lookRefused(one);
      for (const entry of [...open.values()]) {
        if (entry.server !== server) continue;
        if (state !== undefined) look(entry);
        else if (['waiting', 'asked', 'asking', 'preparing'].includes(entry.state)) drop(entry);
      }
    },
    close() {
      closed = true;
      for (const entry of open.values()) {
        if (['preparing', 'ready', 'joining'].includes(entry.state)) void tellOver(entry);
        end(entry);
      }
      for (const one of refused.values()) clearTimeout(one.timer);
      open.clear();
    },
  };
}
