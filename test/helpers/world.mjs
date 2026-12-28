import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { connectWebSocket } from '../../node/websocket.mjs';
import { startServer } from '../../server/lib/server.mjs';
import { keysForServer, newSecrets } from '../../shared/identity.mjs';
import { parseInviteLink } from '../../shared/link.mjs';
import { SOCKET_PATH } from '../../shared/protocol.mjs';
import { openSession } from '../../shared/session.mjs';

/** Checks until it's true. The limit is only for what never happens: on a busy computer, some tests need several seconds. */
export async function until(check, what = 'the expected state', ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() > end) throw new Error(`Waited too long for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const cleanups = new WeakMap();

/** Cleans up after a test in reverse order: what was opened last closes first, and folders go when nothing uses them. */
export function afterwards(t, work) {
  if (!cleanups.has(t)) {
    const list = [];
    cleanups.set(t, list);
    t.after(async () => { while (list.length) await list.pop()(); });
  }
  cleanups.get(t).push(work);
}

/** A folder in the system's temp folder that is removed after the test. */
export function temporaryFolder(t) {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'caelislux-test-'));
  afterwards(t, () => rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return folder;
}

/** Ports for servers that a test hosts: its own for each test file, because the files run at the same time, and never those of a real server on this PC. */
export const HOSTING_PORTS = Array.from({ length: 10 }, (_, index) => 20_000 + (Math.floor(process.pid / 4) % 1000) * 10 + index);

/** A real server on this computer, on a free port, with data in a temporary folder. It has just one channel. With `bare: false`, it has what a new one really starts with. */
export async function testServer(t, options = {}) {
  const folder = options.folder ?? temporaryFolder(t);
  const server = await startServer({ port: 0, local: true, name: 'Test server', bare: true, ...options, folder });
  afterwards(t, () => server.close());
  return Object.assign(server, { folder });
}

/** Someone with their own keys who can sign in to a server. Without a username, they are like someone with an app before 0.3.0. */
export function person(name, secrets = newSecrets(), username = null) {
  return {
    name,
    secrets,
    /** `link` to join, or `server` ({ id, port }) for someone who is already a member. */
    async signIn(t, { link = null, server = null, fit = false, ...options }) {
      const invite = link ? parseInviteLink(link) : null;
      const [host, port] = invite ? invite.addresses[0].split(':') : ['127.0.0.1', server.port];
      const serverId = invite?.serverId ?? server.id;
      const connection = await connectWebSocket({ host, port: Number(port), path: SOCKET_PATH });
      afterwards(t, () => connection.close());
      const session = await openSession({ connection, serverId, keys: await keysForServer(secrets, serverId), app: '0.0.0', join: invite && { code: invite.code, name, username, fit }, ...options });
      session.events = [];
      session.onevent = (event) => session.events.push(event);
      session.ended = new Promise((resolve) => { session.onclose = resolve; });
      session.next = (kind) => until(() => {
        const index = session.events.findIndex((event) => event.kind === kind);
        return index >= 0 && session.events.splice(index, 1)[0];
      }, `the event "${kind}"`);
      return session;
    },
  };
}
