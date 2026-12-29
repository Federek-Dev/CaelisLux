import { spawn } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { cleanVersion, isNewer } from '../../shared/version.mjs';
import { readNews } from './news.mjs';
import { UPDATE_KEYS } from './update-key.mjs';

/**
 * Updates of the desktop app, see "Updates" in SECURITY.md. Each release on GitHub has a small file with the newest
 * versions, signed with a key that isn't on GitHub. Nothing that differs from this list is ever started.
 *
 *   updates.json: { list, signature }. `list` is this as JSON: { app: { version, size, sha256 }, server: { version }, news }
 *
 * `news` is for messages to everyone, see news.mjs. Lists from before 1.0.1 don't have it.
 *
 * Unknown fields in the list are ignored, so later versions can add some.
 */

export const RELEASES = 'https://github.com/Federek-Dev/CaelisLux/releases';
export const LIST_NAME = 'updates.json';
/** Stands before the list when it's signed, so that nothing else the key ever signs can pass for a list. */
export const SIGNED_AS = 'CaelisLux updates 1\n';
export const setupName = (version) => `CaelisLux-${version}-Setup-x64.exe`;

/** Bytes. Never more than this, because CaelisLux 1.0.0 ignores longer ones. */
export const MOST_LIST = 16 * 1024;
const MOST_SETUP = 1024 ** 3;
const MOST_HOPS = 5;
const HOUR = 60 * 60 * 1000;
/** `first`: after the start. `next`: after a look that worked. `again`: after one that didn't. `busy`: a download by itself would disturb a call. `stalled`: without any bytes. */
const TIMES = { first: 10_000, next: 3 * HOUR, again: HOUR, busy: HOUR / 6, look: 20_000, stalled: 45_000, show: 250, gone: 5000 };

/** The message is shown as it is. */
export class UpdateError extends Error {}
const notGenuine = () => new UpdateError('This download wasn’t the genuine CaelisLux, so it was deleted. Try again later.');

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Gives { app: { version, size, sha256 }, server: { version }, news } if one of the keys has signed it. Everything else throws. */
export function readList(bytes, keys = UPDATE_KEYS) {
  const wrong = () => new UpdateError('GitHub’s list of versions isn’t genuine. CaelisLux ignores it.');
  let list;
  try {
    const outer = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!isObject(outer) || typeof outer.list !== 'string' || typeof outer.signature !== 'string') throw wrong();
    const signature = Buffer.from(outer.signature, 'base64url');
    const signed = signature.length === 64 && keys.some((x) => verify(null, Buffer.from(SIGNED_AS + outer.list), createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' }), signature));
    if (!signed) throw wrong();
    list = JSON.parse(outer.list);
  } catch { throw wrong(); }
  const { app, server } = isObject(list) ? list : {};
  if (!cleanVersion(app?.version) || !cleanVersion(server?.version) || !/^[0-9a-f]{64}$/.test(app.sha256) || !Number.isSafeInteger(app.size) || app.size < 1 || app.size > MOST_SETUP) throw wrong();
  return { app: { version: app.version, size: app.size, sha256: app.sha256 }, server: { version: server.version }, news: readNews(list.news) };
}

export function isAllowed({ protocol, hostname, port, username, password }) {
  return protocol === 'https:' && !port && !username && !password && (hostname === 'github.com' || hostname.endsWith('.githubusercontent.com'));
}

/** Follows GitHub to a file. Every address on the way is checked. */
async function load(address, { fetchFn, signal }) {
  let url = new URL(address);
  for (let hop = 0; hop <= MOST_HOPS && isAllowed(url); hop++) {
    const answer = await fetchFn(url, { redirect: 'manual', signal });
    if (answer.ok && answer.body) return answer;
    answer.body?.cancel().catch(() => {}); // nobody needs the rest
    const next = answer.status >= 300 && answer.status < 400 ? answer.headers.get('location') : null;
    if (!next) throw new UpdateError(answer.status === 404 ? 'GitHub has no list of versions at the moment.' : `GitHub can’t answer at the moment (${answer.status}).`);
    url = new URL(next, url);
  }
  throw new UpdateError('GitHub sent CaelisLux to an unknown address, so it stopped there.');
}

/** The signed list that every app reads, as it's on GitHub. */
export async function loadList({ fetchFn = fetch, signal }) {
  const answer = await load(`${RELEASES}/latest/download/${LIST_NAME}`, { fetchFn, signal });
  const chunks = [];
  let size = 0;
  for await (const chunk of answer.body) {
    if ((size += chunk.length) > MOST_LIST) throw new UpdateError('GitHub’s list of versions isn’t genuine. CaelisLux ignores it.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function hashOf(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function isGenuine(file, { size, sha256 }) {
  try { return (await stat(file)).size === size && await hashOf(file) === sha256; } catch { return false; }
}

/** Starts the setup file without its window. It asks CaelisLux to end, replaces it, and opens it again if `again` is true. */
export function startSetup(file, { again }) {
  const child = spawn(file, ['--updated', '/S', ...again ? ['--force-run'] : []], { detached: true, stdio: 'ignore', cwd: path.dirname(file) });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve({ ended: new Promise((done) => { child.once('exit', done); }) });
    });
  });
}

/**
 * `folder` is only for setup files. `isBusy`: whether you're talking to someone. Until set() is called, nothing happens.
 * The state is 'idle', 'loading', 'ready' or 'starting'. `next` is the newer version, or null. `onNews` gets the messages
 * to everyone after each look that worked.
 */
export function createUpdates({ version, folder, onChange = () => {}, onNews = () => {}, isBusy = () => false, keys = UPDATE_KEYS, fetchFn = fetch, run = startSetup, times: given = {} }) {
  const times = { ...TIMES, ...given };
  const wish = { look: false, auto: false };
  let [state, next, server, looked, done] = ['idle', null, null, null, 0];
  let [looking, getting, timer, closed] = [null, null, null, false];
  const stop = new AbortController();
  const fileOf = ({ version: name }) => path.join(folder, setupName(name));

  const snapshot = () => ({ state, version: next?.version ?? null, server, looked, done: state === 'loading' ? Math.floor(done / next.size * 100) : null });
  const changed = () => { if (!closed) onChange(snapshot()); };
  function become(value) { state = value; changed(); }

  /** Setup files that have done their work. The last one may still be ending. */
  async function clean() {
    for (const name of await readdir(folder).catch(() => [])) {
      const [, found, part] = /^CaelisLux-(.+)-Setup-x64\.exe(\.part)?$/.exec(name) ?? [];
      if (!found || (!part && isNewer(found, version))) continue;
      await rm(path.join(folder, name), { force: true, recursive: true, maxRetries: 6, retryDelay: 500 }).catch(() => {});
    }
  }
  const cleaned = clean();

  function plan(ms) {
    clearTimeout(timer);
    if (closed || !wish.look) return;
    timer = setTimeout(() => { look().catch(() => {}); }, ms);
    timer.unref();
  }

  async function lookNow() {
    try {
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(times.look)]);
      const list = readList(await loadList({ fetchFn, signal }), keys);
      server = list.server.version;
      looked = Date.now();
      if (!closed) onNews(list.news);
      plan(times.next);
      if (['loading', 'starting'].includes(state)) return; // that one first
      next = isNewer(list.app.version, version) ? list.app : null;
      await cleaned;
      state = next && await isGenuine(fileOf(next), next) ? 'ready' : 'idle';
    } catch (error) {
      plan(times.again);
      throw error instanceof UpdateError ? error : new UpdateError('GitHub can’t be reached at the moment. Check your Internet connection, or try again later.');
    } finally { changed(); }
    fetchQuietly();
  }
  /** For those who update automatically. If it doesn't work, the next look tries it again. */
  function fetchQuietly() {
    if (!wish.auto || !next || state !== 'idle') return;
    if (isBusy()) plan(times.busy);
    else get().catch(() => {});
  }
  /** Asks GitHub for the newest version. Gives it if it's newer than this one, otherwise null. */
  function look() {
    looking ??= lookNow().finally(() => { looking = null; });
    return looking.then(() => next?.version ?? null);
  }

  async function getNow() {
    const wanted = next;
    const target = fileOf(wanted);
    const partial = `${target}.part`;
    const quiet = new AbortController();
    let watch = null;
    const alive = () => { clearTimeout(watch); watch = setTimeout(() => quiet.abort(), times.stalled); };
    let handle = null;
    done = 0;
    become('loading');
    try {
      await cleaned;
      await mkdir(folder, { recursive: true });
      alive();
      const answer = await load(`${RELEASES}/download/v${wanted.version}/${setupName(wanted.version)}`, { fetchFn, signal: AbortSignal.any([stop.signal, quiet.signal]) });
      handle = await open(partial, 'w');
      const hash = createHash('sha256');
      let shown = 0;
      for await (const chunk of answer.body) {
        alive();
        if ((done += chunk.length) > wanted.size) throw notGenuine();
        hash.update(chunk);
        await handle.writeFile(chunk);
        if (Date.now() - shown >= times.show) { shown = Date.now(); changed(); }
      }
      if (done < wanted.size) throw new UpdateError('The download was cut off. Try again.');
      if (hash.digest('hex') !== wanted.sha256) throw notGenuine();
      await handle.close();
      handle = null;
      await rename(partial, target);
      become('ready');
    } catch (error) {
      await handle?.close().catch(() => {});
      await rm(partial, { force: true }).catch(() => {});
      become('idle');
      if (error instanceof UpdateError) throw error;
      throw new UpdateError(error.code === 'ENOSPC' ? 'There isn’t enough room on your drive for the update.' : 'The download didn’t work. Check your Internet connection and try again.');
    } finally { clearTimeout(watch); }
  }
  const get = () => (getting ??= getNow().finally(() => { getting = null; }));

  /** Downloads the update if that hasn't happened yet, and starts it. Then the setup file ends CaelisLux. */
  async function install({ again = true } = {}) {
    if (!next) throw new UpdateError('You have the newest version already.');
    if (state === 'starting') return;
    if (isBusy()) throw new UpdateError('You’re talking to someone. Hang up or leave the voice channel first.');
    if (state !== 'ready') await get();
    if (isBusy()) throw new UpdateError('The update is ready. You can restart once you’ve stopped talking.');
    if (state !== 'ready') return; // a second click was faster
    become('starting');
    const file = fileOf(next);
    try {
      if (!await isGenuine(file, next)) {
        await rm(file, { force: true }).catch(() => {});
        state = 'idle';
        throw notGenuine();
      }
      const { ended } = await run(file, { again });
      // Usually, CaelisLux is gone long before the setup file ends.
      void ended.then(() => { setTimeout(() => { if (state === 'starting') become('ready'); }, times.gone).unref(); });
    } catch (error) {
      if (state === 'starting') state = 'ready';
      changed();
      if (error instanceof UpdateError) throw error;
      throw new UpdateError('Windows didn’t let the update start. A virus scanner may have stopped it.');
    }
  }

  return {
    snapshot, look, install,
    /** `look`: ask GitHub now and then. `auto`: download by itself, and install at the end. */
    set({ look: wanted, auto }) {
      const before = wish.look;
      Object.assign(wish, { look: wanted, auto: wanted && auto });
      if (!wanted) clearTimeout(timer);
      else if (!before) plan(times.first);
      fetchQuietly();
    },
    /** You've quit CaelisLux. If you want that, a finished download is installed now, and CaelisLux stays closed. */
    async finish() { if (wish.auto && state === 'ready') await install({ again: false }).catch(() => {}); },
    close() {
      closed = true;
      clearTimeout(timer);
      stop.abort();
      return Promise.allSettled([looking, getting, cleaned]);
    },
  };
}
