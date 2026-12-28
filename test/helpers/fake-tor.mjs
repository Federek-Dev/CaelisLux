import net from 'node:net';
import { createHmac, createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { base32Encode, onionAddress, publicFromExpandedKey } from './ed25519.mjs';

/**
 * A stand-in for Tor used by the tests: a control port (PROTOCOLINFO, cookie / safe-cookie
 * authentication, GETINFO, SETEVENTS HS_DESC, ADD_ONION, DEL_ONION) and a SOCKS5 port that "routes"
 * .onion addresses to the local listeners registered with ADD_ONION and IP addresses directly.
 * No real Tor is involved.
 *
 * Like real Tor, a new onion address only works once it is published: `publishDelayMs` after
 * ADD_ONION, it reports uploads of two descriptors to eight directories each (HS_DESC events), then
 * the address works. A lookup before that gets "not found" (0xF0), and, as in real Tor, every later
 * lookup of that address keeps failing (real Tor refuses to ask again for 15 minutes).
 *
 * Addresses can also come from a key Caelis gives ("ED25519-V3:..."; the address is computed by the
 * separate code in ed25519.mjs) and be restricted to clients (Flags=V3Auth, ClientAuthV3=...). Such an
 * address only lets in a SOCKS client whose Tor got a matching key with ONION_CLIENT_AUTH_ADD
 * (otherwise 0xF4, or 0xF5 for a key that isn't on the list). Several fake Tors can share one
 * `network`, like two computers on the real Tor network, each with its own client keys.
 */
export function createFakeTorNetwork() { return { onions: new Map() }; }
export const COOKIE_PATH = 'C:\\Users\\Test User\\Tor Browser\\Data\\Tor\\control_auth_cookie';
const SERVER_KEY = 'Tor safe cookie authentication server-to-controller hash';
const CLIENT_KEY = 'Tor safe cookie authentication controller-to-server hash';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

export async function startFakeTor({ methods = 'COOKIE,SAFECOOKIE', failFirst = 0, control = true, cookiePath = COOKIE_PATH,
  publishDelayMs = 10, reportUploads = true, network = createFakeTorNetwork() } = {}) {
  const cookie = randomBytes(32);
  const onions = network.onions;
  const clientKeys = new Map(); // onion address -> base32 public key from ONION_CLIENT_AUTH_ADD
  const log = [];
  const credentials = [];
  const sockets = new Set();
  const controlConnections = new Set();
  const lockedOut = new Set();
  const watchers = new Set(); // control connections that asked for HS_DESC events
  const timers = new Set();
  const later = (ms, fn) => { const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms); timers.add(timer); };
  const emit = (line) => { for (const socket of watchers) if (!socket.destroyed) socket.write(`${line}\r\n`); };
  function publish(id) {
    const directories = Array.from({ length: 16 }, (_, index) => `$${String(index).padStart(40, '0')}~dir${index}`);
    const keys = [randomBytes(32).toString('base64').slice(0, 43), randomBytes(32).toString('base64').slice(0, 43)];
    directories.forEach((directory, index) => emit(`650 HS_DESC UPLOAD ${id} UNKNOWN ${directory} ${keys[index % 2]} HSDIR_INDEX=${'0'.repeat(64)}`));
    later(20, () => {
      directories.forEach((directory, index) => emit(index === 3
        ? `650 HS_DESC FAILED ${id} UNKNOWN ${directory} REASON=UPLOAD_REJECTED`
        : `650 HS_DESC UPLOADED ${id} UNKNOWN ${directory}`));
      const service = onions.get(`${id}.onion`);
      if (service) service.published = true;
    });
  }
  let failures = failFirst;
  let hanging = 0;

  const socksServer = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = Buffer.alloc(0);
    let stage = 'greeting';
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 'greeting') {
        if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return;
        const offered = [...buffer.subarray(2, 2 + buffer[1])];
        buffer = buffer.subarray(2 + buffer[1]);
        const method = offered.includes(2) ? 2 : 0;
        socket.write(Buffer.from([5, method]));
        stage = method === 2 ? 'auth' : 'request';
      }
      if (stage === 'auth') {
        if (buffer.length < 2) return;
        const userLength = buffer[1];
        if (buffer.length < 3 + userLength) return;
        const passLength = buffer[2 + userLength];
        if (buffer.length < 3 + userLength + passLength) return;
        credentials.push(buffer.toString('latin1', 2, 2 + userLength));
        buffer = buffer.subarray(3 + userLength + passLength);
        socket.write(Buffer.from([1, 0]));
        stage = 'request';
      }
      if (stage === 'request') {
        if (buffer.length < 5) return;
        const type = buffer[3];
        const length = type === 1 ? 4 : type === 4 ? 16 : type === 3 ? 1 + buffer[4] : 0;
        if (buffer.length < 4 + length + 2) return;
        const host = type === 1 ? [...buffer.subarray(4, 8)].join('.') : type === 3 ? buffer.toString('latin1', 5, 5 + buffer[4]) : null;
        const port = buffer.readUInt16BE(4 + length);
        const rest = buffer.subarray(4 + length + 2);
        stage = 'done';
        socket.removeListener('data', onData);
        log.push(['socks', host, port]);
        const reply = (code) => socket.write(Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]));
        if (hanging > 0) { hanging--; return; }
        if (failures > 0) { failures--; reply(4); socket.end(); return; }
        let target;
        if (host?.endsWith('.onion')) {
          const service = onions.get(host);
          if (!service || !service.published || lockedOut.has(host)) { lockedOut.add(host); reply(0xf0); socket.end(); return; }
          if (service.clientAuth.length) {
            const key = clientKeys.get(host);
            if (!key) { reply(0xf4); socket.end(); return; }
            if (!service.clientAuth.includes(key)) { reply(0xf5); socket.end(); return; }
          }
          if (service.virtualPort !== port) { reply(4); socket.end(); return; }
          target = { host: '127.0.0.1', port: service.localPort };
        } else if (host && net.isIPv4(host)) target = { host, port };
        else { reply(8); socket.end(); return; }
        const upstream = net.connect(target, () => {
          reply(0);
          if (rest.length) upstream.write(rest);
          socket.pipe(upstream);
          upstream.pipe(socket);
        });
        sockets.add(upstream);
        upstream.on('close', () => { sockets.delete(upstream); socket.destroy(); });
        upstream.on('error', () => { reply(5); socket.destroy(); });
        socket.on('close', () => upstream.destroy());
      }
    };
    socket.on('data', onData);
  });

  const controlServer = net.createServer((socket) => {
    controlConnections.add(socket);
    sockets.add(socket);
    socket.on('error', () => {});
    let buffer = '';
    let authenticated = false;
    let expectedClientHash = null;
    const mine = new Set();
    socket.on('close', () => {
      controlConnections.delete(socket);
      watchers.delete(socket);
      sockets.delete(socket);
      for (const address of mine) onions.delete(address); // ephemeral onions die with their connection
    });
    const send = (text) => socket.write(text.replace(/\n/g, '\r\n'));
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      let index;
      while ((index = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        log.push(['control', line.replace(/^AUTHENTICATE .*/, 'AUTHENTICATE ***')]);
        const [command, ...args] = line.split(' ');
        if (command === 'PROTOCOLINFO') {
          send(`250-PROTOCOLINFO 1\n250-AUTH METHODS=${methods} COOKIEFILE="${cookiePath.replace(/\\/g, '\\\\')}"\n250-VERSION Tor="0.4.8.13"\n250 OK\n`);
        } else if (command === 'AUTHCHALLENGE' && args[0] === 'SAFECOOKIE') {
          const clientNonce = Buffer.from(args[1], 'hex');
          const serverNonce = randomBytes(32);
          const message = Buffer.concat([cookie, clientNonce, serverNonce]);
          expectedClientHash = createHmac('sha256', CLIENT_KEY).update(message).digest('hex');
          send(`250 AUTHCHALLENGE SERVERHASH=${createHmac('sha256', SERVER_KEY).update(message).digest('hex').toUpperCase()} SERVERNONCE=${serverNonce.toString('hex').toUpperCase()}\n`);
        } else if (command === 'AUTHENTICATE') {
          const given = (args[0] || '').toLowerCase();
          const valid = methods.includes('NULL') || given === expectedClientHash || (methods.includes('COOKIE') && given === cookie.toString('hex'));
          if (valid) { authenticated = true; send('250 OK\n'); } else { send('515 Authentication failed: Wrong length on authentication cookie.\n'); socket.end(); }
        } else if (!authenticated) {
          send('514 Authentication required.\n');
          socket.end();
        } else if (command === 'GETINFO' && args[0] === 'net/listeners/socks') {
          send(`250-net/listeners/socks="127.0.0.1:${socksPort}"\n250 OK\n`);
        } else if (command === 'SETEVENTS') {
          if (!reportUploads) { send('552 Unrecognized event "HS_DESC"\n'); continue; }
          if (args.includes('HS_DESC')) watchers.add(socket); else watchers.delete(socket);
          send('250 OK\n');
        } else if (command === 'ADD_ONION') {
          const portArg = args.find((arg) => arg.startsWith('Port='));
          const match = /^Port=(\d+),127\.0\.0\.1:(\d+)$/.exec(portArg || '');
          const flags = (args.find((arg) => arg.startsWith('Flags=')) || 'Flags=').slice(6).split(',').filter(Boolean);
          const clientAuth = args.filter((arg) => arg.startsWith('ClientAuthV3=')).map((arg) => arg.slice(13));
          let id;
          if (args[0] === 'NEW:ED25519-V3') {
            if (!flags.includes('DiscardPK')) { send('512 Lux always gives a key\n'); continue; }
            id = Array.from(randomBytes(56), (byte) => 'abcdefghijklmnopqrstuvwxyz234567'[byte % 32]).join('');
          } else if (args[0].startsWith('ED25519-V3:')) {
            const key = Buffer.from(args[0].slice(11), 'base64');
            if (key.length !== 64) { send('512 Failed to decode ED25519-V3 key\n'); continue; }
            id = onionAddress(publicFromExpandedKey(key)).slice(0, 56);
          } else { send('512 Invalid argument\n'); continue; }
          if (!match) { send('512 Missing \'Port\' argument\n'); continue; }
          if (flags.includes('V3Auth') !== clientAuth.length > 0) { send(clientAuth.length ? '512 No auth type specified\n' : '512 No auth clients specified\n'); continue; }
          if (clientAuth.some((entry) => !/^[a-z2-7]{52}$/.test(entry))) { send('512 Cannot decode v3 client auth key\n'); continue; }
          if (onions.has(`${id}.onion`)) { send('550 Onion address collision\n'); continue; }
          onions.set(`${id}.onion`, { virtualPort: Number(match[1]), localPort: Number(match[2]), published: false, clientAuth });
          mine.add(`${id}.onion`);
          send(`250-ServiceID=${id}\n250 OK\n`);
          later(publishDelayMs, () => publish(id));
        } else if (command === 'ONION_CLIENT_AUTH_ADD') {
          const [address, keyArg] = args;
          const key = /^x25519:([A-Za-z0-9+/=]+)$/.exec(keyArg || '');
          const raw = key && Buffer.from(key[1], 'base64');
          if (!/^[a-z2-7]{56}$/.test(address || '') || !raw || raw.length !== 32) { send('512 Invalid key type/blob\n'); continue; }
          const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), raw]), format: 'der', type: 'pkcs8' });
          const publicKey = Buffer.from(createPublicKey(privateKey).export({ format: 'jwk' }).x, 'base64url');
          const existed = clientKeys.has(`${address}.onion`);
          clientKeys.set(`${address}.onion`, base32Encode(publicKey));
          send(existed ? '251 Client for onion existed and replaced\n' : '250 OK\n');
        } else if (command === 'DEL_ONION') {
          onions.delete(`${args[0]}.onion`);
          mine.delete(`${args[0]}.onion`);
          send('250 OK\n');
        } else send('510 Unrecognized command\n');
      }
    });
  });

  const socksPort = await listen(socksServer);
  const controlPort = control ? await listen(controlServer) : 1;
  return {
    candidates: [{ name: 'Test Tor', host: '127.0.0.1', control: controlPort, socks: socksPort }],
    readCookie: async (file) => {
      if (file !== COOKIE_PATH) throw new Error(`unexpected cookie path ${file}`);
      return Buffer.from(cookie);
    },
    socksPort,
    controlPort,
    cookie: Buffer.from(cookie),
    onions,
    clientKeys,
    lockedOut,
    sockets,
    log,
    credentials,
    /** The next connections get no answer at all, as when real Tor is stuck on its way. */
    hang(count) { hanging = count; },
    /** Simulates Tor Browser being closed: every control connection drops, so onions vanish. */
    dropControlConnections() { for (const socket of controlConnections) socket.destroy(); },
    /** Simulates Tor Browser's "New Identity": client keys and the lookup lockout are forgotten. */
    newIdentity() { clientKeys.clear(); lockedOut.clear(); },
    /** The 15 minutes in which Tor doesn't look an address up again are over. */
    forgetLookups() { lockedOut.clear(); },
    async close() {
      for (const timer of timers) clearTimeout(timer);
      for (const socket of sockets) socket.destroy();
      await Promise.all([new Promise((resolve) => socksServer.close(resolve)), control ? new Promise((resolve) => controlServer.close(resolve)) : null]);
    },
  };
}

/** A port on 127.0.0.1 with nothing listening (for "Tor is not running"). */
export async function closedPort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}
