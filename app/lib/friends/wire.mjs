import { constants } from 'node:crypto';
import tls from 'node:tls';
import { PRIVATE_LIMITS } from '../../../shared/private.mjs';
import { parseMessage } from '../../../shared/protocol.mjs';

/** An encrypted connection between two friends' devices, and what travels in it. */

export class WireError extends Error {
  /** `code`: 'closed', 'timeout', 'broken' (something that isn't allowed came), 'app-too-old' or 'app-too-new'. */
  constructor(message, code) { super(message); this.code = code; }
}

/**
 * TLS 1.3 with a key that only the two of you have (see connectionKeys), so there are no certificates. Every connection
 * makes a new key exchange, with X25519 and ML-KEM-768 together.
 */
const TLS = Object.freeze({
  minVersion: 'TLSv1.3',
  maxVersion: 'TLSv1.3',
  ciphers: 'TLS_AES_128_GCM_SHA256:TLS_CHACHA20_POLY1305_SHA256', // keys agreed beforehand need SHA-256
  ecdhCurve: 'X25519MLKEM768',
  secureOptions: constants.SSL_OP_NO_TICKET,
  ALPNProtocols: ['caelislux/1'],
});

/**
 * Listens on 127.0.0.1 for what Tor passes on. `find(identity)` returns { psk, ... } or null, and
 * `onWire(wire, found)` gets the connection when the other side has proved that it has the key.
 */
export async function listenForFriends({ find, onWire, handshakeMs = 30_000, most = 30 }) {
  const found = new WeakMap();
  const server = tls.createServer({ ...TLS, handshakeTimeout: handshakeMs,
    pskCallback(socket, identity) {
      const entry = find(identity);
      if (entry) found.set(socket, entry);
      return entry?.psk ?? null;
    } }, (socket) => {
    const entry = found.get(socket);
    knocking.delete(socket.remotePort); // from here on, it belongs to the chat
    if (entry) onWire(createWire(socket), entry);
    else socket.destroy();
  });
  const knocking = new Map(); // port at the other end -> socket
  server.on('connection', (socket) => {
    // Tor lets only friends in, but other programs on this PC could still knock.
    if (knocking.size >= most) return socket.destroy();
    const { remotePort } = socket;
    knocking.set(remotePort, socket);
    socket.on('error', () => {});
    socket.on('close', () => { if (knocking.get(remotePort) === socket) knocking.delete(remotePort); });
  });
  server.on('tlsClientError', (_error, socket) => socket.destroy());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { port: server.address().port, close() { server.close(); for (const socket of knocking.values()) socket.destroy(); } };
}

/** The other end: turns a connection through Tor into an encrypted one. */
export function secure(socket, { psk, identity }, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const secured = tls.connect({ ...TLS, socket, pskCallback: () => ({ psk, identity }), checkServerIdentity: () => undefined });
    const fail = (error) => { clearTimeout(timer); secured.destroy(); reject(error); };
    const timer = setTimeout(() => fail(new WireError('No answer.', 'timeout')), timeoutMs);
    const broken = () => fail(new WireError('The connection was refused or lost.', 'closed'));
    secured.once('error', broken);
    secured.once('close', broken);
    secured.once('secureConnect', () => {
      clearTimeout(timer);
      secured.off('error', broken);
      secured.off('close', broken);
      resolve(createWire(secured));
    });
  });
}

const HEAD = 5; // the length in 4 bytes, then the kind
const [JSON_KIND, PIECE_KIND] = [1, 2];
const MOST = { [JSON_KIND]: PRIVATE_LIMITS.json, [PIECE_KIND]: PRIVATE_LIMITS.piece + 4 };

/**
 * Messages and pieces of files, each with its length in front. next() gives one after the other. Nothing more is read
 * from the network while nobody asks, so the other side can't fill the memory.
 */
function createWire(socket) {
  let chunks = [];
  let size = 0;
  let waiting = null; // { resolve, reject } of next()
  let ended = null;

  function take(length) {
    const all = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
    size -= length;
    chunks = size ? [all.subarray(length)] : [];
    return all.subarray(0, length);
  }
  function read() {
    if (size < HEAD) return null;
    if (chunks[0].length < HEAD) chunks = [Buffer.concat(chunks, size)];
    const length = chunks[0].readUInt32BE(0);
    const kind = chunks[0][4];
    if (!(length <= MOST[kind])) throw new WireError('Something unexpected came.', 'broken');
    if (size < HEAD + length) return null;
    const bytes = take(HEAD + length).subarray(HEAD);
    if (kind === PIECE_KIND) {
      if (length < 5) throw new WireError('Something unexpected came.', 'broken');
      return { piece: bytes.subarray(4), number: bytes.readUInt32BE(0) };
    }
    const message = parseMessage(bytes.toString('utf8'));
    if (!message) throw new WireError('Something unexpected came.', 'broken');
    return { message };
  }
  function turn() {
    if (!waiting) return void socket.pause();
    const { resolve, reject } = waiting;
    try {
      const frame = read();
      if (!frame && !ended) return void socket.resume();
      waiting = null;
      if (frame) resolve(frame);
      else reject(ended);
    } catch (error) {
      waiting = null;
      wire.close(error);
      reject(error);
    }
  }
  function end(error) {
    if (ended) return;
    ended = error;
    socket.destroy();
    turn();
    wire.onclose?.(error);
  }

  const wire = {
    onclose: null,
    get closed() { return ended !== null; },
    heardAt: Date.now(),
    saidAt: Date.now(),
    /** The next { message } or { number, piece }. Rejects when the connection ends, or after `timeoutMs`. */
    next({ timeoutMs = 0 } = {}) {
      return new Promise((resolve, reject) => {
        const timer = timeoutMs ? setTimeout(() => wire.close(new WireError('No answer.', 'timeout')), timeoutMs) : null;
        const settle = (done) => (value) => { clearTimeout(timer); done(value); };
        waiting = { resolve: settle(resolve), reject: settle(reject) };
        turn();
      });
    },
    send(message) { write(JSON_KIND, Buffer.from(JSON.stringify(message))); },
    /** Resolves when there is room for the next piece. Messages find a place between two of them. */
    async sendPiece(number, bytes) {
      const head = Buffer.alloc(4);
      head.writeUInt32BE(number);
      if (write(PIECE_KIND, head, bytes) || ended) return;
      await new Promise((resolve) => {
        const go = () => { socket.off('drain', go); socket.off('close', go); resolve(); };
        socket.on('drain', go);
        socket.on('close', go);
      });
    },
    /** Something that both ends know about this one connection and nobody else does. */
    fingerprint: () => socket.exportKeyingMaterial(32, 'EXPORTER-CaelisLux-friends').toString('base64url'),
    close(error = new WireError('The connection was closed.', 'closed')) { end(error); },
  };
  function write(kind, ...parts) {
    if (ended) return false;
    const head = Buffer.alloc(HEAD);
    head.writeUInt32BE(parts.reduce((sum, { length }) => sum + length, 0));
    head[4] = kind;
    wire.saidAt = Date.now();
    return socket.write(Buffer.concat([head, ...parts]));
  }

  socket.pause();
  socket.on('data', (bytes) => {
    wire.heardAt = Date.now();
    chunks.push(bytes);
    size += bytes.length;
    turn();
  });
  socket.on('error', () => {});
  socket.on('end', () => end(new WireError('The connection was closed.', 'closed')));
  socket.on('close', () => end(new WireError('The connection was lost.', 'closed')));
  return wire;
}
