import { connectWebSocket } from '../../node/websocket.mjs';
import { isOutside, parseInviteLink } from '../../shared/link.mjs';
import { ONLY_CALLS, RefusedError } from '../../shared/protocol.mjs';
import { dial } from './dial.mjs';

/**
 * How many members a server has and how many are online, for the card of an invite in a chat. The server is asked through Tor
 * and doesn't learn who asks, because looking at a message must not tell anyone where you are. See "Links in messages" in SECURITY.md.
 *
 * One after the other, and never more than a few: whoever writes a message decides which address this leads to.
 */

const FRESH_MS = 5 * 60_000; // until the same invite is asked about again
const MOST_WAITING = 8;
const MOST_KEPT = 200;
const [AT_ONCE, ONE_MORE_MS] = [10, 30_000]; // so many without a break, and then one in that time
const GONE = ['invite-unknown', 'invite-expired', 'invite-used'];
const count = (value) => (Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000 ? value : null);

/**
 * `knows(id)`: whether you're on a server already. `through` opens a connection through Tor, and `torRuns()` tells whether Tor is
 * on. `hidden()`: you look offline. `onNews` gets { server, code, members, online }, or `gone: true` when the invite doesn't work any more.
 */
export function createPeeks({ knows, through, torRuns, hidden, app, onNews, outside = isOutside, fresh = FRESH_MS, now = Date.now }) {
  const known = new Map(); // 'server code' -> { at, news }. Without news, there was no answer
  const waiting = []; // [{ key, invite }]
  const spent = []; // when the last ones were asked
  let running = null;

  const may = ({ about, serverId }) => about?.only !== ONLY_CALLS && !knows(serverId) && !hidden() && torRuns();

  async function peek({ serverId, addresses, code }, signal) {
    const { session } = await dial({ addresses, serverId, peek: { code }, app, signal, headStartMs: 8000, timeoutMs: 25_000,
      connect: async ({ host, port, path, timeoutMs, signal: stop }) => connectWebSocket({ host, port, path, timeoutMs, signal: stop, socket: await through({ host, port, signal: stop }) }) });
    const { members, online } = session.welcome;
    session.close();
    return count(members) !== null && count(online) !== null && online <= members ? { members, online } : null;
  }

  async function run() {
    while (!running && waiting.length) {
      const { key, invite } = waiting.shift();
      if (!may(invite)) continue;
      while (spent.length && spent[0] <= now() - AT_ONCE * ONE_MORE_MS) spent.shift();
      if (spent.length >= AT_ONCE) continue; // the card stays without numbers, and the next look tries again
      spent.push(now());
      const stop = running = Object.assign(new AbortController(), { key });
      const over = setTimeout(() => stop.abort(), 60_000);
      let news = null;
      try { news = await peek(invite, stop.signal); } catch (error) {
        if (error instanceof RefusedError && error.verified && GONE.includes(error.code)) news = { gone: true };
      }
      clearTimeout(over);
      running = null;
      if (hidden()) continue;
      known.delete(key);
      known.set(key, { at: now(), news });
      if (known.size > MOST_KEPT) known.delete(known.keys().next().value);
      if (news) onNews({ server: invite.serverId, code: invite.code, ...news });
    }
  }

  return {
    /** The card of this link is on the screen. */
    look(link) {
      const found = parseInviteLink(link);
      const invite = { ...found, addresses: found.addresses.filter(outside).slice(0, 2) };
      if (!invite.addresses.length || !may(invite)) return;
      const key = `${invite.serverId} ${invite.code}`;
      const before = known.get(key);
      if (before && before.at > now() - fresh) return void (before.news && onNews({ server: invite.serverId, code: invite.code, ...before.news }));
      if (running?.key === key || waiting.some((one) => one.key === key)) return;
      waiting.push({ key, invite });
      if (waiting.length > MOST_WAITING) waiting.shift();
      void run();
    },
    /** You look offline from now on, or CaelisLux closes. */
    stop() {
      waiting.length = 0;
      running?.abort();
    },
  };
}
