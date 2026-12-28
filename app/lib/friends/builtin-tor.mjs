import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { authenticate, openControl, parseSocksListener } from './tor.mjs';

/**
 * The Tor that comes with CaelisLux, taken over from an earlier app. It comes from the Tor Project's Expert Bundle, and
 * scripts/get-tor.mjs has checked its signature. It runs in the background with its own data folder and with ports it
 * picks itself, on 127.0.0.1 only, and nothing else on the PC is changed. Only this app can control it. If the app
 * ends without stopping it, Tor notices and ends too.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** Finds tor.exe: next to the installed app (resources\tor) or, when it runs from the source, in runtime\tor. */
export function findTor({ root = ROOT, platform = process.platform } = {}) {
  const name = platform === 'win32' ? 'tor.exe' : 'tor';
  return [path.join(root, '..', 'tor', name), path.join(root, 'runtime', 'tor', name)].find((file) => existsSync(file)) ?? null;
}

const BOOTSTRAP = /Bootstrapped (\d{1,3})%/;
const PROBLEM = /\[(?:warn|err)\] (.*)$/;
const IN_USE = /another Tor process is running with the same data directory/i;
const IN_USE_TEXT = 'Another CaelisLux on this PC is already using Tor with this account.';
const SLOW_TEXT = 'This takes longer than usual. Is this PC online? Some networks block Tor.';

/** `command` and `prefixArgs` let the tests run a stand-in instead of tor.exe. */
export function createTor({ executable, dataDir, command = executable, prefixArgs = [], readCookie, ownerPid = process.pid, startTimeoutMs = 30_000, slowAfterMs = 90_000, stuckAfterMs = 60_000 }) {
  let state = { state: 'stopped', progress: 0, problem: null }; // stopped, starting, ready or failed
  let ports = null; // { control, socks }
  let child = null;
  let run = 0; // changes with every start and stop, so late news from the last Tor are dropped
  let slowTimer = null;
  let stuckTimer = null;
  let again = 0; // how often this start was repeated because nothing moved any more
  const listeners = new Set();

  function set(change) {
    state = { ...state, ...change };
    for (const listener of [...listeners]) listener(state);
  }
  function calm() {
    clearTimeout(slowTimer);
    clearTimeout(stuckTimer);
    again = 0;
  }
  const failed = (problem) => { calm(); ports = null; set({ state: 'failed', problem }); };
  async function end(tor) {
    if (!tor || tor.exitCode !== null || tor.signalCode !== null) return;
    const ended = new Promise((resolve) => tor.once('exit', resolve));
    tor.kill();
    await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 2000).unref())]);
  }
  /**
   * Tor sometimes stops halfway while it connects. Then it is started again, and goes on with what it has saved. Only
   * twice, because a slow network needs time and not another start.
   */
  function watch() {
    clearTimeout(stuckTimer);
    if (again >= 2) return;
    const current = run;
    stuckTimer = setTimeout(async () => {
      if (current !== run || state.state !== 'starting') return;
      const next = ++run;
      again++;
      const tor = child;
      child = null;
      await end(tor);
      if (next === run) void launch();
    }, stuckAfterMs);
    stuckTimer.unref();
  }

  async function readControlPort(file, current) {
    const end = Date.now() + startTimeoutMs;
    while (current === run && child && Date.now() < end) {
      const match = /PORT=127\.0\.0\.1:(\d+)/.exec(await readFile(file, 'utf8').catch(() => ''));
      if (match) return Number(match[1]);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return null;
  }

  async function start() {
    if (child || state.state === 'starting') return;
    set({ state: 'starting', progress: 0, problem: null });
    slowTimer = setTimeout(() => { if (state.state === 'starting') set({ problem: SLOW_TEXT }); }, slowAfterMs);
    slowTimer.unref();
    await launch();
  }
  async function launch() {
    const current = ++run;
    set({ progress: 0 });
    watch();
    const torrc = path.join(dataDir, 'torrc');
    const portFile = path.join(dataDir, 'control-port');
    try {
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      // Without a file of its own, Tor would read one from the user's folder. Everything it needs is given below.
      if (!existsSync(torrc)) await writeFile(torrc, '# CaelisLux starts its Tor with its own settings. This file stays empty.\n');
      await rm(portFile, { force: true });
    } catch (error) { return failed(`Tor’s folder couldn’t be prepared (${error.code ?? error.message}).`); }
    if (current !== run) return;
    let tor;
    try {
      tor = spawn(command, [...prefixArgs, '-f', torrc, '--defaults-torrc', torrc, '--ignore-missing-torrc', '--DataDirectory', dataDir, '--ClientOnly', '1',
        '--SocksPort', '127.0.0.1:auto', '--ControlPort', '127.0.0.1:auto', '--ControlPortWriteToFile', portFile, '--CookieAuthentication', '1',
        '--CookieAuthFile', path.join(dataDir, 'control_auth_cookie'), '--__OwningControllerProcess', String(ownerPid), '--AvoidDiskWrites', '1',
        '--SafeLogging', '1', '--Log', 'notice stdout'], { cwd: dataDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) { return failed(`Tor couldn’t be started (${error.code ?? error.message}).`); }
    child = tor;
    let last = null;
    let control = null;
    let connected = false;

    async function finish() {
      if (!control || !connected || current !== run) return;
      let line = null;
      try {
        line = await openControl({ port: control });
        await authenticate(line, { readCookie });
        const socks = parseSocksListener(await line.send('GETINFO net/listeners/socks'));
        if (!socks) throw new Error('it didn’t say where it listens');
        if (current !== run) return;
        ports = { control, socks: socks.port };
        calm();
        set({ state: 'ready', progress: 100, problem: null });
      } catch (error) { if (current === run) failed(`CaelisLux couldn’t use its Tor (${error.message}).`); } finally { line?.close(); }
    }
    function onLine(text) {
      if (current !== run) return;
      const percent = BOOTSTRAP.exec(text)?.[1];
      if (percent) {
        connected = percent === '100';
        if (connected) void finish();
        else if (state.state === 'starting' && Number(percent) > state.progress) { watch(); set({ progress: Number(percent) }); }
      } else if (last !== IN_USE_TEXT) {
        const problem = PROBLEM.exec(text)?.[1];
        if (problem) last = IN_USE.test(problem) ? IN_USE_TEXT : problem.trim().slice(0, 200);
      }
    }
    for (const stream of [tor.stdout, tor.stderr]) createInterface({ input: stream }).on('line', onLine);
    const ended = (problem) => {
      if (child === tor) child = null;
      if (current === run) failed(problem);
    };
    tor.on('error', (error) => ended(`Tor couldn’t be started (${error.code ?? error.message}).`));
    tor.on('exit', (code) => ended(last === IN_USE_TEXT ? last : `Tor ended unexpectedly (${last ?? `code ${code}`}).`));

    control = await readControlPort(portFile, current);
    if (current !== run || !child) return;
    if (!control) { last ??= 'it didn’t answer'; tor.kill(); return; }
    void finish();
  }

  return {
    start,
    async stop() {
      run++;
      calm();
      const tor = child;
      child = null;
      ports = null;
      await end(tor);
      set({ state: 'stopped', progress: 0, problem: null });
    },
    /** { state, progress, problem }. While it's starting, `problem` says that it takes long. */
    status: () => state,
    /** Where it listens: { control, socks, readCookie }, or null while it isn't connected. */
    where: () => ports && { control: { host: '127.0.0.1', port: ports.control }, socks: { host: '127.0.0.1', port: ports.socks }, readCookie },
    onChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    get pid() { return child?.pid ?? null; },
  };
}
