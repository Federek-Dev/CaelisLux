import net from 'node:net';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { parseAddress } from '../../../shared/link.mjs';

/**
 * Talks to Tor, taken over from an earlier app: makes this device reachable under a Tor address, and connects to those of
 * friends. Nothing here ever falls back to a direct connection.
 *
 * - The address forwards to a listener on 127.0.0.1 only. No port forwarding is needed.
 * - Every connection uses fresh random SOCKS credentials, which Tor uses to keep it on its own path.
 */

const ONION = /^[a-z2-7]{56}\.onion$/;
const SERVER_KEY = 'Tor safe cookie authentication server-to-controller hash';
const CLIENT_KEY = 'Tor safe cookie authentication controller-to-server hash';

export class TorError extends Error {
  constructor(message, { code = 'tor' } = {}) { super(message); this.code = code; }
}

function isOnion(address) {
  return typeof address === 'string' && ONION.test(address);
}

function openSocket(host, port, timeout, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new TorError('Cancelled.', { code: 'aborted' })); return; }
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => finish(new TorError('Tor did not answer.', { code: 'timeout' })), timeout);
    const onAbort = () => finish(new TorError('Cancelled.', { code: 'aborted' }));
    signal?.addEventListener('abort', onAbort, { once: true });
    function finish(error) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.removeAllListeners('connect');
      socket.removeAllListeners('error');
      if (error) { socket.destroy(); return reject(error); }
      // An error that nobody listens for would end the whole program. 'close' follows and says the same.
      socket.on('error', () => {});
      resolve(socket);
    }
    socket.once('connect', () => finish(null));
    socket.once('error', (error) => finish(error.code === 'ECONNREFUSED'
      ? new TorError('Tor is not running.', { code: 'not-running' })
      : new TorError(`Could not reach Tor (${error.code || 'error'}).`, { code: 'unreachable' })));
  });
}

/** Unescapes a control-protocol QuotedString body (for example a Windows cookie file path). */
function unquote(text) {
  return text.replace(/\\(.)/g, (_match, char) => ({ n: '\n', r: '\r', t: '\t' }[char] ?? char));
}

/**
 * A small Tor control-port client: one command at a time, replies as arrays of lines.
 * Asynchronous events (status 650, after SETEVENTS) go to the listeners added with onEvent.
 */
export async function openControl({ host = '127.0.0.1', port, timeout = 5000, signal } = {}) {
  const socket = await openSocket(host, port, timeout, signal);
  socket.setEncoding('latin1');
  let buffer = '';
  let lines = [];
  let isEvent = false;
  let dataBlock = false;
  let waiting = null;
  let closed = false;
  const eventListeners = new Set();
  const closedPromise = new Promise((resolve) => socket.once('close', () => {
    closed = true;
    waiting?.reject(new TorError('Tor closed the control connection.', { code: 'closed' }));
    waiting = null;
    resolve();
  }));
  socket.on('error', () => {});
  socket.on('data', (chunk) => {
    buffer += chunk;
    if (buffer.length > 1024 * 1024) { socket.destroy(); return; }
    let index;
    while ((index = buffer.indexOf('\r\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      if (dataBlock) {
        if (line === '.') dataBlock = false;
        else lines.push(line.startsWith('..') ? line.slice(1) : line);
        continue;
      }
      // Tor never puts an event inside a reply, so the first line of a message tells which it is.
      if (lines.length === 0) isEvent = line.startsWith('650');
      lines.push(line);
      if (/^\d{3}\+/.test(line)) { dataBlock = true; continue; }
      if (/^\d{3} /.test(line)) {
        const reply = lines;
        lines = [];
        if (isEvent) {
          for (const listener of eventListeners) listener(reply);
          continue;
        }
        const current = waiting;
        waiting = null;
        current?.resolve(reply);
      }
    }
  });
  async function send(command, { timeoutMs = timeout } = {}) {
    if (closed) throw new TorError('Tor closed the control connection.', { code: 'closed' });
    if (/[\r\n]/.test(command)) throw new TorError('Invalid Tor command.');
    if (waiting) throw new TorError('Tor is busy.');
    const reply = new Promise((resolve, reject) => { waiting = { resolve, reject }; });
    socket.write(`${command}\r\n`);
    let timer;
    try {
      return await Promise.race([reply, new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new TorError('Tor did not answer in time.', { code: 'timeout' })), timeoutMs);
      })]);
    } finally { clearTimeout(timer); waiting = null; }
  }
  return {
    socket,
    send,
    /** Calls listener(lines) for every asynchronous event. Returns a function that stops it. */
    onEvent(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    closed: closedPromise,
    get isClosed() { return closed; },
    close() { socket.end(); socket.destroy(); },
  };
}

function ok(reply, what) {
  const last = reply.at(-1) || '';
  if (!last.startsWith('250')) throw new TorError(`${what}: ${last.replace(/^\d{3}[ -]/, '') || 'no answer'}`);
  return reply;
}

/**
 * Reads the cookie file that Tor names. Tor's cookies are always exactly 32 bytes, so anything else is
 * refused before it is read: whatever answers on the control port cannot make CaelisLux read a large or
 * unrelated file.
 */
async function readCookieFile(file) {
  const info = await stat(file);
  if (!info.isFile() || info.size !== 32) throw new TorError('Tor’s authentication cookie is not valid.');
  return readFile(file);
}

export async function authenticate(control, { readCookie = readCookieFile } = {}) {
  const info = ok(await control.send('PROTOCOLINFO 1'), 'Tor refused PROTOCOLINFO');
  const auth = info.find((line) => line.startsWith('250-AUTH '));
  const methods = (/METHODS=([A-Z,]+)/.exec(auth || '')?.[1] || '').split(',');
  const cookieFile = /COOKIEFILE="((?:[^"\\]|\\.)*)"/.exec(auth || '')?.[1];
  if (methods.includes('NULL')) {
    ok(await control.send('AUTHENTICATE'), 'Tor refused the connection');
    return 'NULL';
  }
  if ((methods.includes('SAFECOOKIE') || methods.includes('COOKIE')) && cookieFile) {
    let cookie;
    try { cookie = await readCookie(unquote(cookieFile)); } catch {
      throw new TorError('CaelisLux couldn’t read Tor’s cookie file.');
    }
    try {
      if (cookie.length !== 32) throw new TorError('Tor’s authentication cookie is not valid.');
      if (methods.includes('SAFECOOKIE')) {
        const clientNonce = randomBytes(32);
        const challenge = ok(await control.send(`AUTHCHALLENGE SAFECOOKIE ${clientNonce.toString('hex')}`), 'Tor refused the challenge');
        const match = /SERVERHASH=([0-9A-Fa-f]{64}) SERVERNONCE=([0-9A-Fa-f]{64})/.exec(challenge.at(-1));
        if (!match) throw new TorError('Tor sent an unexpected challenge.');
        const serverNonce = Buffer.from(match[2], 'hex');
        const message = Buffer.concat([cookie, clientNonce, serverNonce]);
        const expected = createHmac('sha256', SERVER_KEY).update(message).digest();
        if (!timingSafeEqual(expected, Buffer.from(match[1], 'hex'))) throw new TorError('Tor’s answer did not match its cookie.');
        const proof = createHmac('sha256', CLIENT_KEY).update(message).digest('hex');
        ok(await control.send(`AUTHENTICATE ${proof}`), 'Tor refused the connection');
        return 'SAFECOOKIE';
      }
      ok(await control.send(`AUTHENTICATE ${cookie.toString('hex')}`), 'Tor refused the connection');
      return 'COOKIE';
    } finally { cookie.fill(0); }
  }
  throw new TorError('Tor doesn’t let CaelisLux in.');
}

export function parseSocksListener(reply) {
  const line = reply.find((item) => item.startsWith('250-net/listeners/socks=') || item.startsWith('250 net/listeners/socks='));
  for (const [, value] of (line || '').matchAll(/"([^"]+)"/g)) {
    const match = /^(127\.\d+\.\d+\.\d+|\[::1\]):(\d+)$/.exec(value);
    if (match) return { host: match[1].replace(/^\[|\]$/g, ''), port: Number(match[2]) };
  }
  return null;
}

/**
 * Follows Tor's HS_DESC events for one new onion service and resolves once its address can be found.
 *
 * A new service uploads two descriptors (for the current and the next time period), each to about
 * eight directory servers, once its introduction points are ready (usually 10-60 seconds). Waiting
 * matters: a client that looks up the address before then asks every responsible directory, gets
 * "not found" from all of them, and Tor then refuses to ask them again for 15 minutes.
 *
 * Resolves when both descriptors have finished uploading with at least one success each, or
 * `settleMs` after the first successful upload. Rejects after `timeoutMs`.
 */
function waitForPublication({ control, serviceId, events = [], timeoutMs = 150000, settleMs = 20000, signal }) {
  return new Promise((resolve, reject) => {
    const keys = new Map(); // blinded key -> { started, finished, uploaded }
    const pendingByDir = new Map(); // directory -> blinded keys whose upload is still running, in order
    let settleTimer = null;
    let done = false;
    const timer = setTimeout(() => finish(new TorError(
      'Tor couldn’t make you reachable in time. Is this PC online?',
      { code: 'publish-timeout' })), timeoutMs);
    const onAbort = () => finish(new TorError('Cancelled.', { code: 'aborted' }));
    signal?.addEventListener('abort', onAbort, { once: true });
    control.closed.then(() => finish(new TorError('Tor ended.', { code: 'closed' })));
    const stop = control.onEvent((message) => handle(message[0]));

    function finish(error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(settleTimer);
      signal?.removeEventListener('abort', onAbort);
      stop();
      if (error) reject(error); else resolve();
    }
    function handle(line) {
      // 650 HS_DESC UPLOAD <address> UNKNOWN <directory> <blinded key> HSDIR_INDEX=...
      // 650 HS_DESC UPLOADED <address> UNKNOWN <directory>
      // 650 HS_DESC FAILED <address> UNKNOWN <directory> REASON=...
      const match = /^650 HS_DESC (UPLOAD|UPLOADED|FAILED) ([a-z2-7]{56}) \S+ (\S+)(?: (\S+))?/.exec(line || '');
      if (done || !match || match[2] !== serviceId) return;
      const [, action, , directory, blindedKey] = match;
      if (action === 'UPLOAD') {
        if (!blindedKey || blindedKey.startsWith('HSDIR_INDEX=')) return;
        const key = keys.get(blindedKey) || { started: 0, finished: 0, uploaded: 0 };
        key.started++;
        keys.set(blindedKey, key);
        pendingByDir.set(directory, [...(pendingByDir.get(directory) || []), blindedKey]);
        return;
      }
      const queue = pendingByDir.get(directory) || [];
      const blinded = queue.shift();
      const key = keys.get(blinded);
      if (!key) return;
      key.finished++;
      if (action === 'UPLOADED') {
        key.uploaded++;
        settleTimer ??= setTimeout(() => finish(null), settleMs);
      }
      const all = [...keys.values()];
      if (all.length >= 2 && all.every((item) => item.finished >= item.started && item.uploaded > 0)) finish(null);
    }
    for (const line of events) handle(line);
  });
}

/**
 * Creates an onion service: <id>.onion:virtualPort -> 127.0.0.1:localPort, and (unless
 * `waitForPublish` is false) waits until Tor has published it, so a peer can find it straight away.
 * The service exists only while the returned control connection stays open.
 *
 * The address belongs to `key` (Tor's "ED25519-V3" form, from keys.mjs). `clientAuth` (base32 X25519 public
 * keys) restricts the service to those clients: Tor publishes it encrypted to their keys only.
 */
export async function createOnionService({ control: endpoint, virtualPort, localPort, readCookie, timeout = 30000,
  waitForPublish = true, publishTimeoutMs = 150000, settleMs = 20000, unreportedWaitMs = 60000, signal, key, clientAuth = [] }) {
  if (!Number.isInteger(virtualPort) || virtualPort < 1 || virtualPort > 65535 || !Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
    throw new TorError('Invalid onion service port.');
  }
  if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(key)) throw new TorError('Invalid onion service key.');
  if (!Array.isArray(clientAuth) || clientAuth.some((entry) => !/^[a-z2-7]{52}$/.test(entry))) throw new TorError('Invalid client authorization key.');
  const control = await openControl({ host: endpoint.host, port: endpoint.port, timeout: 5000, signal });
  try {
    await authenticate(control, { readCookie });
    // Upload events can arrive right after ADD_ONION, so they are collected from the start.
    const early = [];
    const stopEarly = control.onEvent((message) => early.push(message[0]));
    const watching = waitForPublish && (await control.send('SETEVENTS HS_DESC')).at(-1)?.startsWith('250');
    // V3Auth with ClientAuthV3: only the listed clients can find and reach the service.
        const command = [`ADD_ONION ED25519-V3:${key}`, ...(clientAuth.length ? ['Flags=V3Auth'] : []),
      `Port=${virtualPort},127.0.0.1:${localPort}`, ...clientAuth.map((entry) => `ClientAuthV3=${entry}`)].join(' ');
    const reply = ok(await control.send(command, { timeoutMs: timeout }), 'Tor could not create an onion address');
    const id = reply.map((line) => /^250-ServiceID=([a-z2-7]{56})$/.exec(line)?.[1]).find(Boolean);
    if (!id) throw new TorError('Tor did not return an onion address.');
    stopEarly();
    if (watching) {
      await waitForPublication({ control, serviceId: id, events: early, timeoutMs: publishTimeoutMs, settleMs, signal });
    } else if (waitForPublish) {
      // This Tor does not report uploads; give it the usual time instead.
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, unreportedWaitMs);
        signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new TorError('Cancelled.', { code: 'aborted' })); }, { once: true });
      });
    }
    if (signal?.aborted) throw new TorError('Cancelled.', { code: 'aborted' });
    return {
      address: `${id}.onion`,
      port: virtualPort,
      closed: control.closed,
      async close() {
        try { if (!control.isClosed) await control.send(`DEL_ONION ${id}`, { timeoutMs: 2000 }); } catch { /* Closing the connection removes it anyway. */ }
        control.close();
      },
    };
  } catch (error) {
    control.close();
    throw error;
  }
}

/**
 * Gives Tor the client-authorization key for one onion address, so Tor can open that friend's
 * encrypted address. The key lives only in Tor's memory (never written by Tor), so this is repeated
 * before every connection.
 */
export async function addClientAuth({ control: endpoint, readCookie, address, privateKey, timeout = 5000 }) {
  if (!isOnion(address) || !Buffer.isBuffer(privateKey) || privateKey.length !== 32) throw new TorError('Invalid client authorization.');
  const control = await openControl({ host: endpoint.host, port: endpoint.port, timeout });
  try {
    await authenticate(control, { readCookie });
    const reply = await control.send(`ONION_CLIENT_AUTH_ADD ${address.slice(0, 56)} x25519:${privateKey.toString('base64')}`);
    // 251: a key for this address was already there and has been replaced.
    if (!/^25[01] /.test(reply.at(-1) || '')) throw new TorError(`Tor did not accept the friend’s key: ${(reply.at(-1) || '').replace(/^\d{3}[ -]/, '')}`);
  } finally { control.close(); }
}

// Tor's answers that matter here. After NOT_FOUND, Tor doesn't look the same address up again for 15 minutes.
export const NOT_FOUND = 'socks-240';
export const NO_KEY = ['socks-244', 'socks-245']; // the address doesn't let us in

/** One SOCKS5 CONNECT to a Tor address. Only for servers, it may also go to an address on the Internet: Tor looks up names itself. */
function connectRequest(host, port, server) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !(isOnion(host) || (server && parseAddress(net.isIPv6(host) ? `[${host}]` : host)))) throw new TorError('Only Tor addresses can be reached.');
  const name = net.isIPv6(host) ? Buffer.concat([Buffer.from([4]), ipv6Bytes(host)]) : Buffer.concat([Buffer.from([3, host.length]), Buffer.from(host, 'ascii')]);
  return Buffer.concat([Buffer.from([5, 1, 0]), name, Buffer.from([port >> 8, port & 255])]);
}
function ipv6Bytes(host) {
  const [head, tail] = new URL(`http://[${host}]/`).hostname.slice(1, -1).split('::').map((part) => (part ? part.split(':') : []));
  const groups = tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
  return Buffer.from(groups.map((group) => group.padStart(4, '0')).join(''), 'hex');
}

/** Connects through Tor and returns the raw socket. `server`: also to a server on the Internet, not only to Tor addresses. */
export function socksConnect({ socks, host, port, server = false, timeout = 60000, signal, credentials = randomBytes(12).toString('hex') }) {
  let request;
  try { request = connectRequest(host, port, server); } catch (error) { return Promise.reject(error); }
  return openSocket(socks.host, socks.port, Math.min(timeout, 5000), signal).then((socket) => new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let stage = 'method';
    const timer = setTimeout(() => finish(new TorError('The connection through Tor timed out.', { code: 'timeout' })), timeout);
    const onAbort = () => finish(new TorError('Cancelled.', { code: 'aborted' }));
    signal?.addEventListener('abort', onAbort, { once: true });
    function finish(error, rest) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.removeListener('data', onData);
      socket.removeListener('close', onClose);
      buffer.fill(0);
      if (error) { socket.destroy(); reject(error); return; }
      if (rest?.length) socket.unshift(rest);
      resolve(socket);
    }
    function onClose() { finish(new TorError('Tor closed the connection.', { code: 'closed' })); }
    function onData(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 'method') {
        if (buffer.length < 2) return;
        if (buffer[0] !== 5 || (buffer[1] !== 2 && buffer[1] !== 0)) { finish(new TorError('Tor didn’t accept the connection.')); return; }
        const method = buffer[1];
        buffer = buffer.subarray(2);
        if (method === 2) {
          const user = Buffer.from(credentials);
          socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([user.length]), user]));
          stage = 'auth';
        } else { sendConnect(); stage = 'reply'; }
      }
      if (stage === 'auth') {
        if (buffer.length < 2) return;
        if (buffer[1] !== 0) { finish(new TorError('Tor didn’t accept the connection.')); return; }
        buffer = buffer.subarray(2);
        sendConnect();
        stage = 'reply';
      }
      if (stage === 'reply') {
        if (buffer.length < 5) return;
        if (buffer[0] !== 5) { finish(new TorError('Tor sent an unexpected reply.')); return; }
        if (buffer[1] !== 0) {
          finish(new TorError('Tor couldn’t reach this address.', { code: `socks-${buffer[1]}` }));
          return;
        }
        const type = buffer[3];
        const length = type === 1 ? 4 : type === 4 ? 16 : type === 3 ? 1 + buffer[4] : -1;
        if (length < 0) { finish(new TorError('Tor sent an unexpected reply.')); return; }
        if (buffer.length < 4 + length + 2) return;
        finish(null, buffer.subarray(4 + length + 2));
      }
    }
    function sendConnect() { socket.write(request); }
    socket.on('data', onData);
    socket.once('close', onClose);
    // Offer username/password (used by Tor only to separate circuits), or no authentication.
    socket.write(Buffer.from([5, 2, 2, 0]));
  }));
}
