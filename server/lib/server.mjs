import { X509Certificate } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { makeCertificate } from '../../node/certificate.mjs';
import { acceptWebSocket, certificateFingerprint } from '../../node/websocket.mjs';
import { fromBase64Url, randomBytes, signingKey, toBase64Url } from '../../shared/crypto.mjs';
import { serverIdOf } from '../../shared/identity.mjs';
import { MAX_ADDRESSES, makeInviteLink, parseAddress } from '../../shared/link.mjs';
import { ONLY_CALLS, SOCKET_PATH } from '../../shared/protocol.mjs';
import { COPY, DELETED, eraseData } from './erase.mjs';
import { openFiles } from './files.mjs';
import { DEFAULT_STORAGE, createHub } from './hub.mjs';
import { Counter, addressKey } from './limits.mjs';
import { openMailboxes } from './mailboxes.mjs';
import { isInside, keepPortOpen } from './router.mjs';
import { StoreError, openStore } from './store.mjs';

/** The server has a version of its own, because many updates are only for the app. The setup file for Linux has just this one. */
const { version, serverVersion = version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
export const VERSION = serverVersion;

/** The server's long-term key and its TLS certificate, made at the first start. Without this file, no invite works any more. */
async function loadIdentity(folder) {
  const file = path.join(folder, 'server-key.json');
  let data;
  if (existsSync(file)) {
    try { data = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new StoreError(`The server's key file is damaged: ${file}. Put back a copy of it. Without it, members can’t reach this server any more.`); }
  } else {
    // A database without its key means the key got lost. A new key would silently turn every member away.
    if (existsSync(path.join(folder, 'server.db'))) throw new StoreError(`The server's key file is missing: ${file}. Put back a copy of it. Without it, members can’t reach this server any more.`);
    data = { format: 1, secret: toBase64Url(randomBytes(32)), tls: makeCertificate() };
    writeFileSync(`${file}.new`, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${file}.new`, file);
  }
  const secret = data?.format === 1 && fromBase64Url(data.secret, 32);
  if (!secret) throw new StoreError(`The server's key file can’t be used: ${file}.`);
  const key = await signingKey(secret);
  return { id: await serverIdOf(key.publicText), key, tls: data.tls, fingerprint: certificateFingerprint(new X509Certificate(data.tls.cert).raw) };
}

/** This computer's own addresses in the home network, for invite links. */
export function localAddresses(interfaces = os.networkInterfaces()) {
  const found = Object.values(interfaces).flat().filter((entry) => entry && !entry.internal && entry.family === 'IPv4' && !entry.address.startsWith('169.254.'));
  return found.map((entry) => entry.address);
}

/**
 * Adds the present number behind each name, such as chat.example.org, right after it. An invite link with both also
 * works when the name can't be looked up for a while.
 */
export async function withNumbers(addresses, find = lookup) {
  const all = await Promise.all(addresses.map(async (text) => {
    const { host, port } = parseAddress(text);
    if (/^[\d.]+$|:/.test(host)) return [text]; // a number already
    try {
      const { address } = await find(host, { family: 4 });
      return address.startsWith('127.') ? [text] : [text, `${address}:${port}`];
    } catch { return [text]; }
  }));
  return [...new Set(all.flat())].slice(0, MAX_ADDRESSES);
}

/**
 * Starts a server. Returns { port, id, link (the owner link, while there is no owner), fingerprint (of its certificate), close(), deleted }.
 * `deleted` is a promise that is fulfilled when the owner has deleted the server and everything is erased.
 * `onlyCalls` says for a new server whether it's only for calls. Later, that's up to its owner in the app.
 * With `local`, only programs on this computer can reach it. `storage` limits the files: { total, each, spare }, and
 * `mailboxes` in it all mailboxes together. `bare` is for tests, see openStore().
 */
export async function startServer({ folder, port, name = null, onlyCalls = null, addresses = [], local = false, openPort = false, router = undefined, onRouter = () => {}, newOwnerLink = false, storage = {}, bare = false, log = () => {} }) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(folder, 0o700);
  if (existsSync(path.join(folder, DELETED))) await eraseData(folder);
  rmSync(path.join(folder, COPY), { force: true }); // left over from a backup that was interrupted
  const identity = await loadIdentity(folder);
  const store = openStore(path.join(folder, 'server.db'), { bare });
  let files = null;
  let mailboxes = null;
  try {
    files = openFiles(path.join(folder, 'files'), { spare: storage.spare });
    // Channels are more important: without this file, the server only offers no mailboxes. This happens when an update went back.
    try { mailboxes = openMailboxes(path.join(folder, 'mailboxes.db'), { total: storage.mailboxes, spare: storage.spare }); } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      log(`${error.message} Until then, this server offers no mailboxes.`);
    }
    // Hosts usually start it with the same options every time. That must not undo a new name from the app, so the option
    // counts only when it is another one than last time.
    if (name && name !== store.getMeta('start-name')) for (const key of ['name', 'start-name']) store.setMeta(key, name);
    if (!store.getMeta('name')) store.setMeta('name', 'My server');
    if (onlyCalls !== null && onlyCalls !== store.onlyCalls && !store.members().length) store.setOnlyCalls(onlyCalls);
    const web = https.createServer({ ...identity.tls, minVersion: 'TLSv1.3', handshakeTimeout: 10_000, requestTimeout: 10_000, headersTimeout: 10_000, maxHeaderSize: 8192 }, (request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
      response.end('This is a CaelisLux server. To join it, open your invite link in the CaelisLux app.\n');
    });
    const sockets = new Counter(64);
    web.on('connection', (socket) => {
      const address = addressKey(socket.remoteAddress);
      if (!sockets.add(address)) return socket.destroy();
      return socket.once('close', () => sockets.remove(address));
    });
    web.on('tlsClientError', (error, socket) => socket.destroy());
    await new Promise((resolve, reject) => {
      web.once('error', (error) => reject(error.code === 'EADDRINUSE' ? new StoreError(`Port ${port} is already in use on this computer. Close the other program, or choose another port with --port.`, 'port')
        : error.code === 'EACCES' ? new StoreError(`This computer doesn’t allow using port ${port}. Choose another port with --port.`, 'port') : error));
      web.listen(port, local ? '127.0.0.1' : undefined, resolve);
    });
    const actualPort = web.address().port;
    // Addresses from the host come first: they work from anywhere. Those of the home network follow.
    const complete = (list) => list.map((address) => parseAddress(/^\[.*\]$|^[^:]+$/.test(address) ? `${address}:${actualPort}` : address)?.text).filter(Boolean);
    const usableWith = (found) => [...new Set(complete([...addresses, ...found, ...local ? ['127.0.0.1'] : localAddresses()]))].slice(0, MAX_ADDRESSES);
    const usable = usableWith([]);
    if (!usable.length) usable.push(`127.0.0.1:${actualPort}`);
    const deletion = Promise.withResolvers();
    function onDelete() {
      writeFileSync(path.join(folder, DELETED), '');
      // The owner gets the answer first.
      setImmediate(async () => {
        try {
          await close('deleted');
          await eraseData(folder);
          deletion.resolve();
        } catch (error) { deletion.reject(new StoreError(`The server was deleted, but not everything could be erased yet (${error.message}). The next start tries again.`)); }
      });
    }
    deletion.promise.catch(() => {}); // for callers that don't look at it
    let known = usable;
    let outside = []; // where the router lets members in, or would after its host has changed its settings
    const lookUp = async () => {
      const list = outside.length ? usableWith(outside) : usable;
      known = local ? list : await withNumbers(list);
    };
    void lookUp();
    let opened = null;
    if (openPort && local && !router) onRouter({ state: 'none', address: null });
    else if (openPort) opened = keepPortOpen({ port: actualPort, target: router, wait: router && 300, onResult(result) {
      outside = ['open', 'refused'].includes(result.state) && result.address && !isInside(result.address) ? [result.address] : [];
      void lookUp();
      onRouter(result);
    } });
    const lookUps = setInterval(lookUp, 5 * 60_000).unref(); // a home's number can change at any time
    const hub = createHub({ store, files, mailboxes, identity, addresses: () => known, app: VERSION, onDelete, storage: { ...DEFAULT_STORAGE, ...storage }, log });
    web.on('upgrade', (request, socket, head) => {
      const connection = acceptWebSocket(request, socket, head, { path: SOCKET_PATH });
      if (connection) hub.welcome(connection);
    });
    const needsOwner = newOwnerLink || !store.hasOwner();
    const link = needsOwner ? makeInviteLink({ serverId: identity.id, addresses: usable, code: store.createInvite({ role: 'owner', uses: 1 }).code,
      about: { name: store.getMeta('name'), only: store.onlyCalls ? ONLY_CALLS : null } }) : null;
    let closed = null;
    function close(code) {
      closed ??= (async () => {
        clearInterval(lookUps);
        hub.close(code);
        await Promise.all([opened?.close(), new Promise((resolve) => {
          web.close(resolve);
          setTimeout(() => web.closeAllConnections(), 500).unref();
          setTimeout(resolve, 3000).unref();
        })]);
        files.close();
        mailboxes?.close();
        store.close();
      })();
      return closed;
    }
    return {
      port: actualPort,
      id: identity.id,
      fingerprint: identity.fingerprint,
      name: store.getMeta('name'),
      addresses: usable,
      link,
      deleted: deletion.promise,
      /** Puts a copy of the database into its folder, for a backup. */
      copy: () => store.copyTo(path.join(folder, COPY)),
      close: () => close(),
    };
  } catch (error) {
    files?.close();
    mailboxes?.close();
    store.close();
    throw error;
  }
}
