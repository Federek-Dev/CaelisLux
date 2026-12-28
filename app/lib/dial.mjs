import { connectWebSocket } from '../../node/websocket.mjs';
import { parseAddress } from '../../shared/link.mjs';
import { RefusedError, SOCKET_PATH } from '../../shared/protocol.mjs';
import { SessionError, openSession } from '../../shared/session.mjs';

const UNREACHABLE = 'This server can’t be reached right now. It may be off, or your Internet connection may be down.';

// Of several problems, the most telling one is shown.
function weight(error) {
  if (error instanceof RefusedError) return error.verified ? 4 : 2;
  if (error.code === 'not-only-calls') return 4;
  return error.code === 'wrong-server' ? 3 : error.code === 'timeout' ? 1 : 0;
}

/**
 * Finds the server at one of its addresses and signs in. At home, a friend's outside address may not work, and away
 * from home the inside address doesn't, so each address gets a short head start and then the next one is tried too.
 * Returns { session, address }.
 */
export async function dial({ addresses, serverId, keys, mailbox = null, voice = null, screen = null, peek = null, app, join = null, expects = null, can = [], status, signal, connect = connectWebSocket, headStartMs = 300, timeoutMs = 8000 }) {
  const stop = new AbortController();
  const abort = () => stop.abort();
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  const stopped = new Promise((resolve) => { stop.signal.addEventListener('abort', resolve, { once: true }); });
  const problems = [];
  let found = null;
  let turn = Promise.resolve(); // one sign-in at a time
  let before = Promise.resolve();

  const attempts = addresses.map((address) => {
    const start = before;
    let giveWay;
    before = new Promise((resolve) => { giveWay = resolve; });
    return (async () => {
      await Promise.race([start, stopped]);
      const timer = setTimeout(giveWay, headStartMs);
      try {
        if (stop.signal.aborted) return;
        const { host, port } = parseAddress(address);
        const connection = await connect({ host, port, path: SOCKET_PATH, timeoutMs, signal: stop.signal });
        turn = turn.then(async () => {
          if (stop.signal.aborted) { connection.close(); return; }
          const cancel = () => connection.close();
          stop.signal.addEventListener('abort', cancel, { once: true });
          try {
            const session = await openSession({ connection, serverId, keys, mailbox, voice, screen, peek, app, join, expects, can, status });
            stop.signal.removeEventListener('abort', cancel);
            found = { session, address };
            abort();
          } catch (error) { problems.push(error); }
        });
        await turn;
      } catch {
        problems.push(new SessionError(UNREACHABLE, 'unreachable'));
      } finally {
        clearTimeout(timer);
        giveWay();
      }
    })();
  });
  await Promise.all(attempts);
  signal?.removeEventListener('abort', abort);
  if (signal?.aborted) {
    found?.session.close();
    throw new SessionError('Stopped.', 'stopped');
  }
  if (found) return found;
  throw problems.sort((a, b) => weight(b) - weight(a))[0] ?? new SessionError(UNREACHABLE, 'unreachable');
}
