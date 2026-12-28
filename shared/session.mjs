import { randomBytes, toBase64Url, fromBase64Url, verify } from './crypto.mjs';
import { serverIdOf } from './identity.mjs';
import { NEWEST_PROTOCOL, OLDEST_PROTOCOL, ONLY_CALLS, RefusedError, SIGN, packPart, parseMessage, serverProofParts, signInParts, unpackPart } from './protocol.mjs';
import { cleanVersion } from './version.mjs';
import { VOICE_LIMITS } from './voice.mjs';

/** The connection failed or wasn't what the invite link promised. `code`: 'closed', 'timeout', 'wrong-server' or 'not-only-calls'. */
export class SessionError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

// All that a server may refuse with before it has proved who it is. Anything else at this point could come from a stranger.
const EARLY_REASONS = ['app-too-old', 'app-too-new', 'not-understood', 'too-fast', 'server-problem', 'closing'];
const NOT_ONLY_CALLS = 'The invite says that this server is only for calls, but the server says something else. So CaelisLux stopped before telling it who you are. Ask for a new invite.';
const WRONG_SERVER = 'Something else answered at this address, not the server from your invite. Nothing was sent to it.';

/**
 * Signs in to a server over an open connection and returns the session.
 *
 * `connection` is anything with send(data), close(), onmessage, onclose and `fingerprint` (the hash of the TLS
 * certificate the server showed). On a PC it is node/websocket.mjs. A phone's browser engine doesn't tell the
 * fingerprint, so there the system must have checked the certificate itself: `systemTrusted: true`.
 *
 * The server proves first who it is. Its proof covers the certificate, so nobody can sit in between and pass
 * messages on. Only then does the app say who you are, and send the invite code.
 *
 * `join` is { code, name, username, fit } to use an invite, or { withdraw: true } for someone who has asked to be let in and
 * doesn't want that any more. The server refuses in both of these cases until someone has said yes.
 *
 * `expects` is ONLY_CALLS when the invite says that this server is only for calls. If the server doesn't say so too, it learns nothing
 * about you. What it said is in `only` afterwards, also in the error when it refuses.
 *
 * With `mailbox` ({ as, key, pass }, see mailbox.mjs), it opens a mailbox instead of signing in, and `keys` isn't needed.
 * With `voice` ({ ticket, muted, deaf }, see voice.mjs), it opens a connection for sound in the same way. Then pieces of sound
 * go out with sendSound() and come in as onsound(data). With `screen` ({ ticket }, see screen.mjs), the same goes for the pictures
 * of a screen, and they go out with sendPiece().
 *
 * With `peek` ({ code }), it only looks at an invite: the welcome has two numbers, and that's all.
 *
 * An error that came after this proof has `verified: true`: it is really this server's answer.
 */
export function openSession({ connection, serverId, keys = null, mailbox = null, voice = null, screen = null, peek = null, app, join = null, expects = null, can = [], status = 'online', timeoutMs = 20_000 }) {
  return new Promise((resolve, reject) => {
    const clientNonce = toBase64Url(randomBytes(32));
    let phase = 'hello';
    let nextId = 1;
    const waiting = new Map();
    // News can arrive together with the welcome, before the caller had a chance to listen. It is kept until then.
    let listener = null;
    let early = [];

    const session = {
      welcome: null,
      protocol: null,
      version: null, // which CaelisLux the server says it is, such as '0.24.1'
      only: null, // ONLY_CALLS for a server that is only for calls
      closed: false,
      onclose: null, // look at `closed` too when setting it
      onsound: null,
      /** Sends a piece of sound. When this computer can't send fast enough, it's left out: old sound is worth nothing. Tells whether it went out. */
      sendSound(data) {
        if (session.closed || connection.waiting > VOICE_LIMITS.behind) return false;
        connection.send(data);
        return true;
      },
      /** Sends a piece of a screen. Whoever does looks at `waiting` first: how many bytes this computer couldn't send yet. */
      sendPiece(data) { if (!session.closed) connection.send(data); },
      get waiting() { return connection.waiting ?? 0; },
      get onevent() { return listener; },
      set onevent(value) {
        listener = value;
        const events = early;
        early = [];
        for (const event of events) hear(event);
      },
      /** Asks the server to do something. Rejects with RefusedError (it said no) or SessionError (connection lost). */
      ask(op, data = {}, options) { return session.request((id) => JSON.stringify({ ...data, t: 'ask', id, op }), options); },
      /** Sends one piece of a file for an upload that the server has a number for. */
      sendPart(upload, bytes, options) { return session.request((id) => packPart(id, upload, bytes), options); },
      request(pack, { timeout = 20_000 } = {}) {
        if (session.closed) return Promise.reject(new SessionError('Not connected to the server right now.', 'closed'));
        const id = nextId++;
        return new Promise((done, fail) => {
          const timer = setTimeout(() => {
            waiting.delete(id);
            fail(new SessionError('The server didn’t answer in time.', 'timeout'));
          }, timeout);
          timer.unref?.();
          waiting.set(id, { done, fail, timer });
          connection.send(pack(id));
        });
      },
      close() { connection.close(); },
    };

    const timer = setTimeout(() => stop(new SessionError('The server didn’t answer in time.', 'timeout')), timeoutMs);
    timer.unref?.();

    function stop(error) {
      if (session.closed) return;
      session.closed = true;
      clearTimeout(timer);
      for (const entry of waiting.values()) {
        clearTimeout(entry.timer);
        entry.fail(new SessionError('The connection to the server was lost.', 'closed'));
      }
      waiting.clear();
      connection.close();
      if (phase === 'sign-in' || phase === 'open') Object.assign(error, { verified: true, only: session.only });
      if (phase === 'open') session.onclose?.(error);
      else reject(error);
    }

    connection.onclose = () => stop(new SessionError('The connection to the server was lost.', 'closed'));

    async function onHello(message) {
      const { protocol, key, nonce, tls, proof } = message;
      if (!Number.isSafeInteger(protocol) || protocol < OLDEST_PROTOCOL || protocol > NEWEST_PROTOCOL) {
        throw new RefusedError(protocol > NEWEST_PROTOCOL ? 'app-too-old' : 'app-too-new');
      }
      const known = connection.fingerprint;
      const sameCertificate = known ? tls === known : connection.systemTrusted === true;
      if (!fromBase64Url(nonce, 32) || typeof tls !== 'string' || !sameCertificate || await serverIdOf(key) !== serverId ||
          !await verify(key, proof, SIGN.server, serverProofParts({ protocol, key, clientNonce, serverNonce: nonce, tls }))) {
        throw new SessionError(WRONG_SERVER, 'wrong-server');
      }
      session.protocol = protocol;
      session.version = cleanVersion(message.app);
      session.only = message.only === ONLY_CALLS ? ONLY_CALLS : null;
      if (expects !== null && session.only !== expects) throw new SessionError(NOT_ONLY_CALLS, 'not-only-calls');
      const other = mailbox ? { ...mailbox, t: 'mailbox' } : voice ? { ...voice, t: 'voice' } : screen ? { ...screen, t: 'screen' } : peek && { ...peek, t: 'peek' };
      if (other) {
        if (session.closed) return;
        phase = 'sign-in';
        return connection.send(JSON.stringify(other));
      }
      const account = keys.account.publicText;
      const device = keys.device.publicText;
      const answer = { t: 'sign-in', account, device, can, status, approval: keys.approval,
        proof: await keys.device.sign(SIGN.signIn, signInParts({ serverId, clientNonce, serverNonce: nonce, tls, account, device })) };
      if (join?.withdraw) answer.join = { withdraw: true };
      else if (join) answer.join = { code: join.code, name: join.name, username: join.username ?? null, ...join.fit && { fit: true } };
      if (session.closed) return;
      phase = 'sign-in';
      connection.send(JSON.stringify(answer));
    }

    /** News from outside. If it can't be used, that ends the connection and not the app. */
    function hear(event) {
      if (session.closed) return;
      try { listener(event); } catch { stop(new SessionError('The server sent something unexpected.', 'closed')); }
    }

    /** The answer to an ask, if it's still waited for. */
    function settle(id) {
      const entry = waiting.get(id);
      if (!entry) return null;
      waiting.delete(id);
      clearTimeout(entry.timer);
      return entry;
    }

    // Whatever a server sends, the worst it can do is to lose its connection. Nothing above would catch an error here.
    connection.onmessage = (data) => {
      if (session.closed) return;
      try { receive(data); } catch { stop(new SessionError('The server sent something unexpected.', 'closed')); }
    };

    function receive(data) {
      if (typeof data !== 'string') {
        if ((voice || screen) && phase === 'open') return session.onsound?.(data);
        const part = phase === 'open' && unpackPart(data);
        if (!part) return stop(new SessionError('The server sent something unexpected.', 'closed'));
        settle(part.id)?.done({ size: part.number, bytes: part.bytes });
        return;
      }
      const message = parseMessage(data);
      if (!message) return stop(new SessionError('The server sent something unreadable.', 'closed'));
      if (message.t === 'refused') {
        const early = phase === 'hello' || phase === 'checking';
        const refusal = early && !EARLY_REASONS.includes(message.code) ? new SessionError(WRONG_SERVER, 'wrong-server') : new RefusedError(message.code);
        if (!early) refusal.place = message.name; // the server's name, for someone who waits to be let in
        return stop(refusal);
      }
      if (phase === 'hello' && message.t === 'hello') {
        phase = 'checking';
        onHello(message).catch(stop);
        return;
      }
      if (phase === 'sign-in' && message.t === 'welcome') {
        phase = 'open';
        clearTimeout(timer);
        session.welcome = message;
        resolve(session);
        return;
      }
      if (phase !== 'open') return stop(new SessionError('The server sent something unexpected.', 'closed'));
      if (message.t === 'answer') {
        const entry = settle(message.id);
        if (!entry) return;
        // Contents only come as binary pieces. In a text, "bytes" could be anything, such as a length that fills the whole memory.
        delete message.bytes;
        if (message.ok === true) entry.done(message);
        else entry.fail(new RefusedError(message.code));
      } else if (message.t === 'event') {
        if (listener) hear(message);
        else early.push(message);
      }
    }

    if (connection.closed) return stop(new SessionError('The connection to the server was lost.', 'closed'));
    connection.send(JSON.stringify({ t: 'hello', protocol: [OLDEST_PROTOCOL, NEWEST_PROTOCOL], app, nonce: clientNonce }));
  });
}
