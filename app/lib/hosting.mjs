import { fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import net from 'node:net';
import dgram from 'node:dgram';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { copyDatabase, serverEntries, sizeOf, sizeOfAll } from '../../node/backup.mjs';
import { NameError, hostOf, isLabel, isNamed, readNameLink, updateName } from '../../node/names.mjs';
import { connectWebSocket } from '../../node/websocket.mjs';
import { COPY, DELETED, eraseData } from '../../server/lib/erase.mjs';
import { fromBase64Url } from '../../shared/crypto.mjs';
import { isOutside, parseAddress, parseInviteLink } from '../../shared/link.mjs';
import { ONLY_CALLS, SOCKET_PATH } from '../../shared/protocol.mjs';
import { cleanServerName, isServerName } from '../../shared/text.mjs';
import { FirewallError, HOST_PORTS, createFirewall } from './firewall.mjs';

/**
 * "Host a server": one server that runs on this PC as long as the app does. It is the same program as on Linux, started
 * as a process of its own with very few rights (see server/hosted.mjs and SECURITY.md). You are a member of it like of
 * any other server, only that your app always finds it on this PC.
 *
 * At first, it only listens to this PC. `open()` lets friends in: a rule in Windows Firewall, the router, and a check
 * through Tor whether someone from the Internet really reaches it.
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const USUAL_PORTS = Array.from({ length: HOST_PORTS.last - HOST_PORTS.first + 1 }, (_, index) => HOST_PORTS.first + index);
const TIMES = { restart: [1000, 5000, 30_000, 60_000], steady: 60_000, start: 30_000, stop: 4000, router: 20_000, name: 5 * 60_000, check: 120_000, copy: 5 * 60_000 };

/** `code`: 'port' (another program has it), 'data' (its files), 'stopped', 'name-missing' or 'hosting'. */
export class HostError extends Error {
  constructor(message, code = 'hosting') { super(message); this.code = code; }
}

/** Node's options for the server program: it may read its own files and `folder`, write into `folder`, and start nothing. */
export const rightsFor = (folder) => ['--permission', ...[...['server', 'node', 'shared', 'package.json'].map((name) => path.join(ROOT, name)), folder].map((place) => `--allow-fs-read=${place}`), `--allow-fs-write=${folder}`];

export function startProgram(folder) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:SystemRoot|windir|TEMP|TMP|TMPDIR)$/i.test(key)));
  return fork(path.join(ROOT, 'server', 'hosted.mjs'), [folder], { env, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: rightsFor(folder) });
}

/** The server talks to strangers, so what it says is checked like anything from outside. Returns null for anything else. */
export function readNews(message) {
  const { type, id, port, name, link, fingerprint, state, address, code } = message ?? {};
  const text = (value, most) => typeof value === 'string' && value.length <= most;
  if (type === 'running') {
    if (!fromBase64Url(id, 32) || !Number.isInteger(port) || port < 1 || port > 65535 || !cleanServerName(name) || !text(fingerprint, 64)) return null;
    try { if (link !== null && parseInviteLink(link).serverId !== id) return null; } catch { return null; }
    return { type, id, port, name: cleanServerName(name), link, fingerprint };
  }
  if (type === 'router' && ['open', 'shared', 'taken', 'refused', 'none'].includes(state)) return { type, state, address: net.isIPv4(address ?? '') ? address : null };
  if (type === 'failed') return { type, code: code === 'port' ? 'port' : 'data', message: text(message.message, 500) ? message.message : 'The server couldn’t start.' };
  if (type === 'copied') return { type, ok: message.ok === true };
  return type === 'deleted' ? { type } : null;
}

/** This PC's address in the home network, for the settings of the router. Nothing is sent: the system only tells which way it would go. */
function homeAddress() {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const done = (address) => { socket.close(); resolve(address); };
    socket.once('error', () => done(null));
    socket.connect(9, '192.0.2.1', () => done(socket.address().address)); // an address that is only for examples
  });
}

/** Checks what came out of the account file. */
function readHosting(value) {
  if (!value || typeof value !== 'object' || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) return null;
  const address = typeof value.address === 'string' && parseAddress(value.address) ? value.address : null;
  return { ...value, on: value.on !== false, open: value.open === true, id: fromBase64Url(value.id, 32) ? value.id : null, address, named: isNamed(value.named) ? value.named : null };
}

/**
 * `account.hosting` keeps { on, port, open, id, address, named } once there is a server. `book` is from servers.mjs.
 * `through({ host, port, signal })` opens a connection through Tor, or is null. `onChange(snapshot)` hears all news.
 * `trial` keeps the server on this PC even when friends are let in, for the tests: { router } is the stand-in
 * to ask, and { ports } are others than the usual ones, which a real server on this PC may use.
 */
export function createHosting({ account, save, book, folder, onChange, through = null, firewall = createFirewall(), start = startProgram, trial = null, times: given = {}, names = updateName }) {
  const times = { ...TIMES, ...given };
  const PORTS = trial?.ports ?? USUAL_PORTS;
  account.hosting = readHosting(account.hosting);
  let current = null; // the running program: { child, news, router }
  let state = account.hosting ? 'stopped' : 'none'; // also 'starting', 'running' and 'failed'
  let problem = null;
  let clash = false; // another program uses its port
  let wall = null; // what firewall.look() said
  let router = null; // { state, address }
  let nameProblem = null;
  let check = null; // 'checking', 'reached', 'missed' or 'unknown'
  let checking = null;
  let home = null;
  let busy = false;
  let failures = 0;
  let restart = null;
  let naming = null;
  let closed = false;
  let queue = Promise.resolve(); // starting, stopping and changing happen one after the other

  const wish = () => account.hosting;
  const member = () => Boolean(wish()?.id && book.has(wish().id));
  /** The address that friends use from outside, as far as it's known. */
  function outside() {
    const { named, address, port } = wish() ?? {};
    const own = named ? hostOf(named) : address;
    if (own) return parseAddress(/^\[.*\]$|^[^:]+$/.test(own) ? `${own}:${port}` : own)?.text ?? null;
    return router?.address && isOutside(router.address) && router.state !== 'taken' ? `${router.address}:${port}` : null;
  }
  const snapshot = () => ({ state, problem, clash, busy, server: member() ? wish().id : null, left: !wish() && existsSync(path.join(folder, 'server-key.json')) && !existsSync(path.join(folder, DELETED)),
    open: wish()?.open === true, port: wish()?.port ?? null, firewall: firewall.supported ? wall : 'fine', router: router?.state ?? null, home,
    address: wish()?.open ? outside() : null, named: Boolean(wish()?.named || wish()?.address), nameProblem, check });
  const tell = () => { if (!closed) onChange(snapshot()); };
  const set = (next, why = null, code = null) => { state = next; problem = why; clash = code === 'port'; tell(); };

  function exclusive(work) {
    const next = queue.then(() => { if (closed) throw new HostError('CaelisLux is closing.'); return work(); });
    queue = next.catch(() => {});
    return next;
  }
  /** The same for what people wait for. Meanwhile, the page doesn't offer anything else. */
  const visibly = (work) => exclusive(async () => {
    busy = true;
    tell();
    try { return await work(); } finally { busy = false; tell(); }
  });

  // ---- The program ----

  function launch({ port, open, name = null, onlyCalls = null }) {
    if (closed) return Promise.reject(new HostError('CaelisLux is closing.'));
    const run = { child: start(folder), news: null, open, router: Promise.withResolvers(), since: Date.now() };
    current = run;
    router = null;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { reject(new HostError('The server didn’t start in time.', 'stopped')); run.child.kill(); }, times.start);
      run.child.on('error', () => reject(new HostError('The server couldn’t be started on this PC.', 'stopped')));
      run.child.on('message', (message) => {
        const news = readNews(message);
        if (!news || current !== run) return;
        if (news.type === 'running') { clearTimeout(timer); run.news = news; resolve(news); }
        else if (news.type === 'failed') reject(new HostError(news.code === 'port' ? `Another program on this PC uses port ${port}, so your server can’t start.` : news.message, news.code));
        else if (news.type === 'copied') run.copied?.(news.ok);
        else if (news.type === 'router') { router = news; run.router.resolve(news); tell(); }
        else void gone();
      });
      run.child.once('exit', () => {
        clearTimeout(timer);
        run.router.resolve(null);
        run.copied?.(false);
        reject(new HostError('The server stopped while it was starting.', 'stopped'));
        if (current !== run) return;
        current = null;
        if (run.news && wish()?.on && !closed) {
          if (Date.now() - run.since > times.steady) failures = 0;
          fail('Your server stopped by itself.');
        }
      });
      const { named, address } = wish();
      run.child.send({ port, name, onlyCalls, local: !open || trial !== null, addresses: open ? [named ? hostOf(named) : address].filter(Boolean) : [], openPort: open, router: trial?.router,
        newOwnerLink: !member() }, () => {});
    }).finally(() => { if (run.news === null && current === run) current = null; });
  }

  /** What the router said about the present program, or null when it wasn't asked or doesn't answer. */
  const routerAnswer = () => (!current?.open ? null : Promise.race([current.router.promise, new Promise((resolve) => { setTimeout(resolve, times.router, null).unref(); })]));

  async function halt() {
    clearTimeout(restart);
    checking?.abort();
    checking = check = null;
    const run = current;
    current = null;
    if (!run || run.child.exitCode !== null || run.child.signalCode !== null) return;
    const gone = new Promise((resolve) => { run.child.once('exit', resolve); });
    if (run.child.connected) run.child.send({ type: 'stop' }, () => {});
    const timer = setTimeout(() => run.child.kill(), times.stop);
    await gone;
    clearTimeout(timer);
  }

  /** It doesn't run, although it should. After the first moments, that's worth telling. */
  function fail({ message, code = null }) {
    const wait = times.restart[Math.min(failures, times.restart.length - 1)];
    set(failures++ < 2 ? 'starting' : 'failed', message, code);
    clearTimeout(restart);
    restart = setTimeout(() => { void exclusive(() => (wish()?.on && !current ? up() : null)).catch(() => {}); }, wait);
    restart.unref?.();
  }

  /** The owner deleted it. The program has erased its files. */
  async function gone() {
    await halt();
    clearInterval(naming);
    account.hosting = null;
    [router, check, nameProblem] = [null, null, null];
    set('none');
    await save().catch(() => {});
  }

  /** Erases what is in the folder. The note in it makes sure that this goes on after an interruption. */
  async function erase(id) {
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, DELETED), '');
    await gone();
    await book.erased(id).catch(() => {}); // the page has a warning when nothing can be saved
    await eraseData(folder).catch(() => {}); // the next start goes on
    tell();
  }

  /** Starts the server as it should run now. Before anyone has the address, any free port will do. */
  async function up({ name = null, onlyCalls = null, ports = wish().open ? [wish().port] : [wish().port, ...PORTS.filter((port) => port !== wish().port)] } = {}) {
    clearTimeout(restart);
    if (state !== 'failed') set('starting'); // a warning stays until it really works again
    try {
      await mkdir(folder, { recursive: true });
      // Without its rule in the firewall, Windows would ask people about "Node.js" as soon as it listens. So it doesn't.
      if (wish().open && firewall.supported && !trial) wall = await firewall.look() ?? wall ?? 'fine';
      const open = wish().open && (!firewall.supported || Boolean(trial) || wall === 'fine');
      for (const [index, port] of ports.entries()) {
        try { await launch({ port, open, name, onlyCalls }); } catch (error) {
          if (error.code === 'port' && index < ports.length - 1) continue;
          throw error;
        }
        wish().port = current.news.port;
        break;
      }
      const { id, port } = current.news;
      wish().id = id;
      if (member()) book.host(id, `127.0.0.1:${port}`);
      if (open) home = await homeAddress();
      set('running');
      if (open) keepName();
      await save().catch(() => {}); // the page has a warning for that
    } catch (error) {
      if (!closed && wish()?.on) {
        failures = Math.max(failures, error.code === 'stopped' ? 0 : 2); // what is wrong with its files or its port won't go by itself
        fail(error);
      }
      throw error;
    }
  }

  // ---- The name ----

  /** Tells the service the present address now and every few minutes. It being away for a while does no harm. */
  function keepName() {
    clearInterval(naming);
    const { named } = wish();
    if (!named) return;
    const work = async () => {
      let news = null;
      try { await names(named); } catch (error) { if (error.code !== 'refused') return; news = error.message; }
      if (closed || wish()?.named !== named || news === nameProblem) return;
      nameProblem = news;
      tell();
    };
    void work();
    naming = setInterval(work, times.name);
    naming.unref?.();
  }

  // ---- Can friends get in? ----

  /** Comes back from the Internet, through Tor, and looks whether this server answers. */
  async function look() {
    checking?.abort();
    const address = wish()?.open && state === 'running' ? outside() : null;
    if (!address) { check = null; return tell(); }
    const stop = checking = new AbortController();
    const timer = setTimeout(() => stop.abort(), times.check);
    const { host, port } = parseAddress(address);
    const { fingerprint } = current.news;
    check = 'checking';
    tell();
    let found = through ? 'missed' : 'unknown';
    // The first way through Tor may be a bad one.
    for (let attempt = 0; attempt < 3 && found === 'missed' && !stop.signal.aborted; attempt++) {
      try {
        const connection = await connectWebSocket({ host, port, path: SOCKET_PATH, timeoutMs: 20_000, signal: stop.signal, socket: await through({ host, port, signal: stop.signal }) });
        if (connection.fingerprint === fingerprint) found = 'reached';
        connection.close();
      } catch (error) { if (error.code === 'no-tor') found = 'unknown'; }
    }
    clearTimeout(timer);
    if (checking !== stop) return;
    checking = null;
    check = found;
    tell();
  }

  if (existsSync(path.join(folder, DELETED))) void exclusive(() => erase(wish()?.id)).catch(() => {});
  else if (wish()?.on) void exclusive(() => up()).then(look).catch(() => {});

  return {
    snapshot,
    /** Makes a server and makes you its owner. `onlyCalls` says which kind, see ONLY_CALLS in protocol.mjs. Returns the same as `book.join()`. */
    create: ({ name, onlyCalls = false }) => visibly(async () => {
      if (member()) throw new HostError('A server runs on this PC already.');
      const title = name === null ? null : cleanServerName(name);
      if (name !== null && !title) throw new HostError('Server names have 1 to 40 characters.');
      // One from before is as it is. One that was made a moment ago, but not joined, may be of the other kind.
      const fits = name === null || (current?.news?.link && parseInviteLink(current.news.link).about?.only === ONLY_CALLS) === onlyCalls;
      if (!current?.news?.link || !fits) {
        await halt();
        // Another server at home probably has the usual port already, and the router can pass it on only once.
        const taken = new Set(account.servers.flatMap(({ addresses }) => addresses.filter((address) => !isOutside(address)).map((address) => parseAddress(address)?.port)));
        const fresh = !wish();
        account.hosting ??= { on: true, port: PORTS.find((port) => !taken.has(port)) ?? PORTS[0], open: false, id: null, address: null, named: null };
        wish().on = true;
        try { await up({ name: title, onlyCalls: name === null ? null : onlyCalls }); } catch (error) {
          if (fresh) { await halt(); account.hosting = null; set('none'); }
          throw error;
        }
      }
      const { id, port, link } = current.news;
      const joined = await book.join(link);
      book.host(id, `127.0.0.1:${port}`);
      await save();
      return joined;
    }),
    /** Lets friends in. Windows asks for permission the first time. `unblock` also switches off rules that block the server. */
    async open({ unblock = false } = {}) {
      await visibly(async () => {
        if (!member()) throw new HostError('There is no server on this PC.');
        if (firewall.supported) {
          wall = await firewall.look() ?? 'missing';
          if (wall === 'blocked' && !unblock) throw new FirewallError('Windows Firewall has a rule that blocks your server. It was probably made when someone clicked “Cancel” in a question from Windows.', 'blocked');
          if (wall !== 'fine') await firewall.allow({ unblock });
          wall = 'fine';
        }
        // Before the first invite, another port is no problem. The router may pass this one on to another device already.
        let ports = [wish().port, ...wish().open ? [] : PORTS.filter((port) => port !== wish().port)];
        Object.assign(wish(), { open: true, on: true });
        do {
          await halt();
          await up({ ports });
          if (!current?.open) throw new FirewallError('Windows Firewall didn’t keep the rule, so only you can reach your server. If someone else looks after this PC, ask them.');
          ports = ports.slice(ports.indexOf(wish().port) + 1);
        } while ((await routerAnswer())?.state === 'taken' && ports.length);
      });
      void look().catch(() => {});
      return {};
    },
    /** Another port, when the usual one can't be used. The rule in the firewall covers all of them. */
    async nextPort() {
      await visibly(async () => {
        if (!wish()) throw new HostError('There is no server on this PC.');
        const at = PORTS.indexOf(wish().port);
        wish().port = PORTS[(at + 1) % PORTS.length];
        await halt();
        await up();
        await routerAnswer();
      });
      void look().catch(() => {});
      return {};
    },
    /** The name for your home's address: a link from freemyip.com or DuckDNS, any other address, or none (null). `label` is the name if the link doesn't say it. */
    async name({ text, label = '' }) {
      await visibly(async () => {
        if (!wish()) throw new HostError('There is no server on this PC.');
        const found = text === null ? null : readNameLink(text);
        const typed = label.trim().toLowerCase().replace(/\.(?:duckdns\.org|freemyip\.com)$/, '');
        if (found && !found.name && !typed) throw new HostError('The name isn’t in this link. Which one did you claim?', 'name-missing');
        if (found) found.name ??= isLabel(typed) ? typed : null;
        if (found && !found.name) throw new HostError('Enter the name as you’ve claimed it.', 'name-missing');
        const address = found || text === null ? null : parseAddress(text.trim()) && isOutside(text.trim()) ? text.trim().toLowerCase() : null;
        if (/update\?/.test(text ?? '') && !found) throw new HostError('This link isn’t complete. Copy the whole link from the page.');
        if (!found && !address && text !== null) throw new HostError('Paste the link from the page, or an address such as my-server.example.org.');
        if (found) await names(found);
        Object.assign(wish(), { named: found, address });
        nameProblem = null;
        clearInterval(naming);
        await save();
        if (!wish().open || state !== 'running') return;
        await halt();
        await up();
      });
      void look().catch(() => {});
      return {};
    },
    check() { void look().catch(() => {}); return {}; },
    start: () => visibly(async () => {
      if (!wish()) throw new HostError('There is no server on this PC.');
      wish().on = true;
      failures = 0;
      set('starting');
      if (!current) await up();
      else set('running');
      void look().catch(() => {});
      return {};
    }),
    stop: () => visibly(async () => {
      if (!wish()) return {};
      wish().on = false;
      clearInterval(naming);
      await halt();
      set('stopped');
      await save();
      return {};
    }),
    /** Deletes the server with everything on it, also when it doesn't run. `name` has to be its name. */
    delete: ({ name }) => visibly(async () => {
      if (!member()) throw new HostError('There is no server on this PC.');
      const { id } = wish();
      const link = book.get(id);
      if (!isServerName(name, link.entry.name)) throw new HostError('That isn’t the name of this server.', 'server-name-differs');
      const run = current;
      if (run?.news && link.state === 'online') {
        // Then everyone who is online hears of it, and the server erases its files itself.
        const ended = new Promise((resolve) => { run.child.once('exit', resolve); });
        try {
          await book.delete(id, link.entry.name);
          await Promise.race([ended, new Promise((resolve) => { setTimeout(resolve, times.stop).unref(); })]);
        } catch (error) { if (error.code === 'server-name-differs') throw error; }
      }
      await erase(id);
      return {};
    }),
    /** About how many bytes a backup of the server needs, or null when there is none. The newest messages are in a second file. */
    size: () => (member() ? sizeOfAll(serverEntries(folder, path.join(folder, 'server.db'))) + sizeOf(path.join(folder, 'server.db-wal')) : null),
    /** What a backup of the server has, with a copy of its database at `target`. The server goes on meanwhile. */
    copyTo: (target) => exclusive(async () => {
      if (!member()) throw new HostError('There is no server on this PC.');
      const run = current;
      if (run?.news) {
        const ok = await new Promise((resolve) => {
          run.copied = resolve;
          setTimeout(resolve, times.copy, false).unref();
          run.child.send({ type: 'copy' }, (error) => { if (error) resolve(false); });
        });
        if (!ok) throw new HostError('Your server couldn’t be copied. Is the drive full?');
        await rename(path.join(folder, COPY), target);
      } else {
        const database = new DatabaseSync(path.join(folder, 'server.db'));
        try { copyDatabase(database, target); } finally { database.close(); }
      }
      return serverEntries(folder, target);
    }),
    async close() {
      closed = true;
      clearInterval(naming);
      await halt();
      // Something may still wait for a person, such as the question from Windows. It ends with the app.
      await Promise.race([queue, new Promise((resolve) => { setTimeout(resolve, 1000).unref(); })]);
      await halt();
    },
  };
}
