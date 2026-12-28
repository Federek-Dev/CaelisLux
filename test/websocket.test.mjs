import assert from 'node:assert/strict';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import test from 'node:test';
import { makeCertificate } from '../node/certificate.mjs';
import { MAX_MESSAGE, acceptWebSocket, certificateFingerprint, connectWebSocket } from '../node/websocket.mjs';

const PATH = '/caelislux';

/** An echo server. `raw` gives plain HTTP, so a test can write the bytes itself. */
async function echoServer(t, { raw = false } = {}) {
  const pair = raw ? null : makeCertificate();
  const server = raw ? http.createServer() : https.createServer({ ...pair, minVersion: 'TLSv1.3' });
  const connections = [];
  server.on('upgrade', (request, socket, head) => {
    const connection = acceptWebSocket(request, socket, head, { path: PATH });
    if (!connection) return;
    connections.push(connection);
    connection.closedOnce = new Promise((resolve) => { connection.onclose = resolve; });
    connection.onmessage = (text) => connection.send(text);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { for (const connection of connections) connection.close(); server.closeAllConnections(); server.close(); });
  return { server, connections, pair, port: server.address().port };
}

/** A plain socket after a correct handshake, with everything received later in `bytes`. */
async function rawClient(t, port) {
  const socket = net.connect(port, '127.0.0.1');
  t.after(() => socket.destroy());
  const client = { socket, bytes: Buffer.alloc(0), ended: once(socket, 'close') };
  socket.on('error', () => {});
  socket.write(`GET ${PATH} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  const [head] = await once(socket, 'data');
  // The example from RFC 6455, section 1.3.
  assert.match(head.toString(), /Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/);
  socket.on('data', (chunk) => { client.bytes = Buffer.concat([client.bytes, chunk]); });
  return client;
}

function masked(first, payload, { length = payload.length } = {}) {
  const mask = Buffer.from([1, 2, 3, 4]);
  const header = length > 125 ? Buffer.from([first, 0x80 | 126, length >> 8, length & 255]) : Buffer.from([first, 0x80 | length]);
  return Buffer.concat([header, mask, Buffer.from(payload.map((byte, i) => byte ^ mask[i & 3]))]);
}

const until = async (check) => { while (!check()) await new Promise((resolve) => setTimeout(resolve, 5)); };

test('the certificate is valid and holds nothing about the host', () => {
  const { key, cert } = makeCertificate();
  const parsed = new X509Certificate(cert);
  assert.equal(parsed.subject, 'CN=CaelisLux');
  assert.equal(parsed.ca, false);
  assert.ok(parsed.verify(parsed.publicKey));
  assert.ok(parsed.checkPrivateKey(createPrivateKey(key)));
  assert.equal(parsed.subjectAltName, undefined);
  assert.notEqual(makeCertificate().cert, cert);
});

test('our client and our server talk over TLS 1.3, and the client sees the certificate', async (t) => {
  const { port, pair } = await echoServer(t);
  const connection = await connectWebSocket({ host: '127.0.0.1', port, path: PATH });
  assert.equal(connection.fingerprint, certificateFingerprint(new X509Certificate(pair.cert).raw));
  const received = [];
  connection.onmessage = (text) => received.push(text);
  const texts = ['', 'hi', 'ä🌙'.repeat(30), 'x'.repeat(126), 'y'.repeat(MAX_MESSAGE)];
  for (const text of texts) connection.send(text);
  await until(() => received.length === texts.length);
  assert.deepEqual(received, texts);
  const closed = new Promise((resolve) => { connection.onclose = resolve; });
  connection.close();
  await closed;
  connection.send('after closing'); // does nothing
});

test('the standard client of Node understands our server', async (t) => {
  const { port } = await echoServer(t, { raw: true });
  const client = new WebSocket(`ws://127.0.0.1:${port}${PATH}`);
  await once(client, 'open');
  client.send('hello 🌙');
  assert.equal((await once(client, 'message'))[0].data, 'hello 🌙');
  client.close(1000);
  const [event] = await once(client, 'close');
  assert.equal(event.wasClean, true);
});

test('messages in pieces, pings in between, byte by byte', async (t) => {
  const { port, connections } = await echoServer(t, { raw: true });
  const client = await rawClient(t, port);
  const data = Buffer.concat([masked(0x01, Buffer.from('Hel')), masked(0x89, Buffer.from('p')), masked(0x00, Buffer.alloc(0)), masked(0x80, Buffer.from('lo')), masked(0x81, Buffer.from('ok'))]);
  client.socket.setNoDelay(true);
  for (const byte of data) { client.socket.write(Buffer.from([byte])); await new Promise(setImmediate); }
  const expected = Buffer.from([0x8a, 1, 112, 0x81, 5, ...Buffer.from('Hello'), 0x81, 2, ...Buffer.from('ok')]);
  await until(() => client.bytes.length >= expected.length);
  assert.deepEqual(client.bytes, expected);
  // Binary messages come back as binary messages, also in pieces.
  client.bytes = Buffer.alloc(0);
  client.socket.write(Buffer.concat([masked(0x02, Buffer.from([0, 255])), masked(0x80, Buffer.from([7])), masked(0x82, Buffer.alloc(0))]));
  await until(() => client.bytes.length >= 7);
  assert.deepEqual(client.bytes, Buffer.from([0x82, 3, 0, 255, 7, 0x82, 0]));
  client.socket.write(masked(0x88, Buffer.from([3, 232])));
  await connections[0].closedOnce;
});

test('wrong frames end the connection with the right code', async (t) => {
  const { port } = await echoServer(t, { raw: true });
  const cases = {
    'not masked': [Buffer.from([0x81, 2, 104, 105]), 1002],
    'reserved bit': [masked(0xc1, Buffer.from('hi')), 1002],
    'unknown kind': [masked(0x83, Buffer.from('hi')), 1002],
    'ping in pieces': [masked(0x09, Buffer.from('hi')), 1002],
    'long ping': [masked(0x89, Buffer.alloc(126)), 1002],
    'continued without a start': [masked(0x80, Buffer.from('hi')), 1002],
    'new message inside another': [Buffer.concat([masked(0x01, Buffer.from('a')), masked(0x81, Buffer.from('b'))]), 1002],
    'too long': [Buffer.from([0x81, 0xff, 0, 0, 0, 0, 0, 1, 0x10, 1, 1, 2, 3, 4]), 1009],
    'too long in pieces': [Buffer.concat([masked(0x01, Buffer.alloc(60000, 97)), masked(0x80, Buffer.alloc(60000, 97))]), 1009],
    'not UTF-8': [masked(0x81, Buffer.from([0xff, 0xfe])), 1007],
  };
  await Promise.all(Object.entries(cases).map(async ([name, [bytes, code]]) => {
    const client = await rawClient(t, port);
    client.socket.write(bytes);
    await client.ended;
    assert.deepEqual([...client.bytes.subarray(-4)], [0x88, 2, code >> 8, code & 255], name);
  }));
});

test('the server refuses other requests, and the client refuses other servers', async (t) => {
  const { port } = await echoServer(t, { raw: true });
  for (const change of [[PATH, '/other'], ['Version: 13', 'Version: 8'], ['dGhl', '']]) {
    const socket = net.connect(port, '127.0.0.1');
    t.after(() => socket.destroy());
    socket.write(`GET ${PATH} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`.replace(...change));
    assert.match((await once(socket, 'data'))[0].toString(), /^HTTP\/1\.1 400 /);
  }
  await assert.rejects(connectWebSocket({ host: '127.0.0.1', port, path: PATH })); // no TLS
  const website = https.createServer({ ...makeCertificate() }, (request, response) => response.end('hello'));
  website.on('upgrade', (request, socket) => socket.end('HTTP/1.1 200 OK\r\n\r\n'));
  website.listen(0, '127.0.0.1');
  await once(website, 'listening');
  t.after(() => website.close());
  await assert.rejects(connectWebSocket({ host: '127.0.0.1', port: website.address().port, path: PATH }), /Not a CaelisLux server/);
  // Something that accepts and then stays silent.
  const silent = net.createServer(() => {}).listen(0, '127.0.0.1');
  await once(silent, 'listening');
  t.after(() => silent.close());
  await assert.rejects(connectWebSocket({ host: '127.0.0.1', port: silent.address().port, path: PATH, timeoutMs: 100 }), /in time/);
  await assert.rejects(connectWebSocket({ host: '127.0.0.1', port: silent.address().port, path: PATH, signal: AbortSignal.abort() }), /Stopped/);
});
