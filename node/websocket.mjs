import { createHash, randomBytes, randomFillSync } from 'node:crypto';
import tls from 'node:tls';

/**
 * WebSocket (RFC 6455) for both ends. Node has a client but no server, and its client can't tell which certificate
 * the server showed, which the app needs to check. No compression.
 *
 * Both ends give the same connection: send(data), close(), onmessage(data), onclose(), fingerprint, address, and `waiting`:
 * how many bytes this computer couldn't send yet. allow(bytes) lets the other side send longer messages from now on.
 * `data` is a text or, for pieces of files, a Uint8Array.
 */

const MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const TEXT = 0x1, BINARY = 0x2, CONTINUED = 0x0, CLOSE = 0x8, PING = 0x9, PONG = 0xa;
export const MAX_MESSAGE = 68 * 1024; // one message from the app to a server. Before 0.7.0 it was 64 KB, so only mailboxes may use more
const MAX_ANSWER = 4 * 1024 * 1024; // one message from a server to the app (a full page of history)
const MAX_WAITING = 8 * 1024 * 1024; // unsent data for someone who doesn't read
const PING_EVERY = 25_000;
const SILENT_LIMIT = 65_000;

const acceptKey = (key) => createHash('sha1').update(key + MAGIC).digest('base64');
export const certificateFingerprint = (der) => createHash('sha256').update(der).digest('base64url');

function frame(opcode, payload, masked) {
  const long = payload.length > 0xffff ? 8 : payload.length > 125 ? 2 : 0;
  const header = Buffer.alloc(2 + long + (masked ? 4 : 0));
  header[0] = 0x80 | opcode;
  header[1] = (masked ? 0x80 : 0) | (long === 8 ? 127 : long === 2 ? 126 : payload.length);
  if (long === 2) header.writeUInt16BE(payload.length, 2);
  if (long === 8) header.writeBigUInt64BE(BigInt(payload.length), 2);
  if (!masked) return Buffer.concat([header, payload]);
  const mask = header.subarray(2 + long);
  randomFillSync(mask);
  const body = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i++) body[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, body]);
}

class Connection {
  onmessage = null;
  onclose = null;
  #socket;
  #client;
  #maxMessage;
  #chunks = [];
  #waiting = 0;
  #needed = 2;
  #parts = null; // the pieces of a message that comes in several frames
  #partsLength = 0;
  #partsKind = TEXT;
  #closing = false;
  #closed = false;
  #heardAt = Date.now();
  #pulse;

  constructor(socket, { client, head, fingerprint = null, maxMessage }) {
    this.#socket = socket;
    this.#client = client;
    this.#maxMessage = maxMessage;
    this.fingerprint = fingerprint;
    this.address = socket.remoteAddress ?? '';
    socket.setNoDelay(true);
    socket.setTimeout(0);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => this.#finish());
    socket.on('end', () => socket.end());
    this.#pulse = setInterval(() => {
      if (Date.now() - this.#heardAt > SILENT_LIMIT) socket.destroy();
      else this.#write(PING, Buffer.alloc(0));
    }, PING_EVERY);
    this.#pulse.unref();
    // The caller sets onmessage first; data that came with the handshake follows right after.
    queueMicrotask(() => {
      if (head?.length) this.#receive(head);
      socket.on('data', (chunk) => this.#receive(chunk));
      socket.resume();
    });
  }

  get closed() { return this.#closing || this.#closed; }
  get waiting() { return this.#socket.writableLength; }
  allow(bytes) { this.#maxMessage = bytes; }

  send(data) {
    if (this.closed) return;
    if (typeof data === 'string') this.#write(TEXT, Buffer.from(data, 'utf8'));
    else this.#write(BINARY, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  }

  /** Says goodbye and closes. The other side gets two seconds to answer. */
  close(code = 1000) {
    if (this.closed) return;
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code);
    this.#write(CLOSE, payload);
    this.#closing = true;
    this.#socket.end();
    setTimeout(() => this.#socket.destroy(), 2000).unref();
  }

  #write(opcode, payload) {
    if (this.closed || this.#socket.destroyed) return;
    this.#socket.write(frame(opcode, payload, this.#client));
    if (this.#socket.writableLength > MAX_WAITING) this.#socket.destroy();
  }

  #finish() {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#pulse);
    this.#chunks = [];
    this.#parts = null;
    this.onclose?.();
  }

  #receive(chunk) {
    if (this.closed) return;
    this.#heardAt = Date.now();
    this.#chunks.push(chunk);
    this.#waiting += chunk.length;
    // Joins the pieces only once a whole frame can be there, so tiny pieces stay cheap.
    while (!this.closed && this.#waiting >= this.#needed) {
      const data = this.#chunks.length === 1 ? this.#chunks[0] : Buffer.concat(this.#chunks);
      const used = this.#readFrame(data);
      this.#chunks = used < data.length ? [data.subarray(used)] : [];
      this.#waiting = data.length - used;
    }
  }

  /** Reads one frame from the start of `data`. Returns the bytes used; 0 (with a new #needed) when more must come. */
  #readFrame(data) {
    const final = (data[0] & 0x80) !== 0;
    const opcode = data[0] & 0x0f;
    const masked = (data[1] & 0x80) !== 0;
    let length = data[1] & 0x7f;
    // No extensions, and only the client masks its frames.
    if (data[0] & 0x70 || masked === this.#client) return this.#fail(1002);
    const control = opcode >= 8;
    if (control ? !final || length > 125 || ![CLOSE, PING, PONG].includes(opcode) : ![TEXT, BINARY, CONTINUED].includes(opcode)) return this.#fail(1002);
    if (!control && (opcode === CONTINUED) !== (this.#parts !== null)) return this.#fail(1002);
    let start = 2;
    if (length === 126 || length === 127) {
      const size = length === 126 ? 2 : 8;
      if (data.length < 2 + size) { this.#needed = 2 + size; return 0; }
      length = size === 2 ? data.readUInt16BE(2) : Number(data.readBigUInt64BE(2));
      start += size;
    }
    if (length + (control ? 0 : this.#partsLength) > this.#maxMessage) return this.#fail(1009);
    const mask = masked ? start : -1;
    if (masked) start += 4;
    if (data.length < start + length) { this.#needed = start + length; return 0; }
    this.#needed = 2;
    const payload = Buffer.from(data.subarray(start, start + length));
    if (mask >= 0) for (let i = 0; i < payload.length; i++) payload[i] ^= data[mask + (i & 3)];
    this.#handle(opcode, final, payload);
    return start + length;
  }

  #handle(opcode, final, payload) {
    if (opcode === PING) return this.#write(PONG, payload);
    if (opcode === PONG) return undefined;
    if (opcode === CLOSE) return this.close();
    if (!final || this.#parts) {
      if (!this.#parts) { this.#parts = []; this.#partsKind = opcode; }
      if (payload.length) this.#parts.push(payload);
      this.#partsLength += payload.length;
      if (!final) return undefined;
      payload = Buffer.concat(this.#parts);
      this.#parts = null;
      this.#partsLength = 0;
      opcode = this.#partsKind;
    }
    if (opcode === BINARY) { this.onmessage?.(payload); return undefined; }
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload); } catch { return this.#fail(1007); }
    this.onmessage?.(text);
    return undefined;
  }

  #fail(code) {
    this.close(code);
    this.#waiting = 0;
    return 0;
  }
}

/** Turns an HTTP upgrade request into a connection. Returns null (and answers with an error) for a bad request. */
export function acceptWebSocket(request, socket, head, { path, maxMessage = MAX_MESSAGE }) {
  const key = request.headers['sec-websocket-key'];
  const valid = request.method === 'GET' && request.url === path && request.headers.upgrade?.toLowerCase() === 'websocket' &&
    request.headers['sec-websocket-version'] === '13' && typeof key === 'string' && /^[A-Za-z0-9+/]{22}==$/.test(key);
  if (!valid) {
    socket.on('error', () => socket.destroy());
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return null;
  }
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`);
  return new Connection(socket, { client: false, head, maxMessage });
}

/**
 * Connects to a server over TLS 1.3. The certificate isn't checked here: servers make their own, and
 * shared/session.mjs compares its fingerprint with what the server signs, before anything about you is sent.
 * `socket` is for a connection that is open already, such as one through Tor.
 */
export function connectWebSocket({ host, port, path, timeoutMs = 10_000, signal, socket: carrier = null }) {
  return new Promise((resolve, reject) => {
    const bracketed = host.includes(':') ? `[${host}]` : host;
    const isName = /[a-z]/i.test(host) && !host.includes(':');
    const socket = tls.connect({ ...carrier ? { socket: carrier } : { host, port }, minVersion: 'TLSv1.3', rejectUnauthorized: false, ALPNProtocols: ['http/1.1'], ...(isName && { servername: host }) });
    socket.once('close', () => carrier?.destroy());
    const key = randomBytes(16).toString('base64');
    let received = Buffer.alloc(0);

    const timer = setTimeout(() => fail(new Error('No answer in time.')), timeoutMs);
    const stop = () => fail(new Error('Stopped.'));
    function settle() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      socket.off('data', onData);
      socket.off('error', fail);
      socket.off('close', onClose);
    }
    function fail(error) {
      settle();
      socket.on('error', () => {});
      socket.destroy();
      reject(error);
    }
    function onClose() { fail(new Error('The connection was closed.')); }
    function onData(chunk) {
      received = Buffer.concat([received, chunk]);
      const end = received.indexOf('\r\n\r\n');
      if (end < 0) return received.length > 8192 ? fail(new Error('Not a CaelisLux server.')) : undefined;
      const [status, ...lines] = received.subarray(0, end).toString('latin1').split('\r\n');
      const headers = new Map(lines.map((line) => [line.slice(0, line.indexOf(':')).trim().toLowerCase(), line.slice(line.indexOf(':') + 1).trim()]));
      if (!/^HTTP\/1\.1 101(?: |$)/.test(status) || headers.get('upgrade')?.toLowerCase() !== 'websocket' || headers.get('sec-websocket-accept') !== acceptKey(key)) {
        return fail(new Error('Not a CaelisLux server.'));
      }
      const certificate = socket.getPeerX509Certificate();
      if (!certificate) return fail(new Error('The server showed no certificate.'));
      settle();
      socket.pause();
      return resolve(new Connection(socket, { client: true, head: received.subarray(end + 4), maxMessage: MAX_ANSWER, fingerprint: certificateFingerprint(certificate.raw) }));
    }

    if (signal?.aborted) return stop();
    signal?.addEventListener('abort', stop, { once: true });
    socket.on('error', fail);
    socket.on('close', onClose);
    socket.on('data', onData);
    socket.once('secureConnect', () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: ${bracketed}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
  });
}
