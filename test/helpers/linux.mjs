import { execFile, spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { makeSetup, makeTar, programFiles } from '../../tools/linux/build.mjs';
import { afterwards, temporaryFolder } from './world.mjs';

/**
 * A stand-in for a Linux system in a temporary folder, for testing the server's setup file. The script itself and the
 * server it starts are the real ones. Only the system's own commands (systemctl, useradd, pct …) are replaced, and
 * write down how they were called. The server listens on 127.0.0.1 only.
 */

const END = '<the end of the output>';

/** Bash, on Windows the one from Git. Never System32\bash.exe, which belongs to the Linux subsystem. */
export const BASH = (() => {
  if (process.platform !== 'win32') return ['/bin/bash', '/usr/bin/bash'].find(existsSync) ?? null;
  const roots = [process.env.ProgramFiles, process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')].filter(Boolean).map((folder) => path.join(folder, 'Git'));
  return roots.map((folder) => path.join(folder, 'usr', 'bin', 'bash.exe')).find(existsSync) ?? null;
})();
/** Why these tests can't run here, or false. */
export const NO_LINUX = !BASH ? 'needs Bash (Git for Windows)' : /\s/.test(os.tmpdir()) ? 'needs a temporary folder without spaces' : false;

const unixPath = (file) => (process.platform === 'win32' ? file.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`).replaceAll('\\', '/') : file);
const NODE_FOLDER = 'node-v9.9.9-linux-x64';

// Node.js for Windows understands neither /c/… nor the links that Bash makes there.
const WINDOWS_PATHS = `all=()
for one in "$@"; do case "$one" in /*) one="$(cygpath -w "$(readlink -m "$one")")" ;; esac; all+=("$one"); done
set -- "\${all[@]}"
`;

/** Node.js as the setup file expects it, but it starts the one that runs this test. */
function packedNode({ works = true } = {}) {
  const script = works ? `#!/bin/bash
[ "$1" = --version ] && { echo v9.9.9; exit; }
case "$1" in *main.mjs) set -- "$@" --local \${FAKE_ROUTER:+--router "$FAKE_ROUTER"} ;; *name.mjs) set -- "$@" --url "$FAKE_NAMES" ;; esac
${process.platform === 'win32' ? WINDOWS_PATHS : ''}exec '${unixPath(process.execPath)}' "$@"
` : '#!/bin/bash\nexit 1\n';
  // makeTar gives files no right to run, so this one gets it here, together with the sum in its head.
  const tar = makeTar([{ name: `${NODE_FOLDER}/bin/node`, time: 0, bytes: Buffer.from(script) }, { name: `${NODE_FOLDER}/LICENSE`, time: 0, bytes: Buffer.from('MIT') }]);
  const at = tar.indexOf(`${NODE_FOLDER}/bin/node`);
  tar.write('0000755', at + 100, 'latin1');
  tar.fill(' ', at + 148, at + 156);
  tar.write(`${tar.subarray(at, at + 512).reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, at + 148, 'latin1');
  return { version: '9.9.9', folder: NODE_FOLDER, bytes: gzipSync(tar) };
}

/** Writes a setup file of this version. `main` replaces the server program, to see what happens when it's broken. `old`: from before names could be kept up to date. */
export function setupFile(t, version, { main = null, old = false, nodeWorks = true } = {}) {
  const folder = temporaryFolder(t);
  let root;
  if (main || old) {
    root = path.join(folder, 'source');
    const own = path.resolve(import.meta.dirname, '../..');
    for (const file of [...programFiles(own), 'tools/linux/setup.sh']) cpSync(path.join(own, file), path.join(root, file));
    if (main) writeFileSync(path.join(root, 'server/main.mjs'), main);
    if (old) rmSync(path.join(root, 'server/name.mjs'));
  }
  const file = path.join(folder, `Setup-${version}.sh`);
  writeFileSync(file, makeSetup({ ...root && { root }, version, node: packedNode({ works: nodeWorks }) }));
  return file;
}

const COMMANDS = {
  id: 'echo 0',
  uname: 'case "$1" in -n) echo caelislux ;; -m) echo "${FAKE_MACHINE:-x86_64}" ;; *) echo Linux ;; esac',
  getent: 'case "$1" in passwd) [ -f "$STATE/user" ] ;; *) true ;; esac',
  useradd: 'touch "$STATE/user"',
  userdel: 'rm -f "$STATE/user"',
  chown: 'true',
  runuser: '[ "$1 $2 $3" = "-u caelislux --" ] || exit 9; shift 3; case "$*" in *"backup.mjs ${FAKE_FAILS:-nothing}"*) exit 1 ;; esac; exec "$@"',
  ldconfig: 'echo "libstdc++.so.6 (libc6,x86-64)"',
  xz: 'exit 1',
  'apt-get': 'true',
  hostname: 'echo "192.168.1.201 fd00::1 "',
  ip: 'echo "default via 192.168.1.1 dev eth0 proto static"',
  ping: '[ "${*: -1}" = 192.168.1.77 ]',
  journalctl: 'number="$(printf "%s\\n" "$@" | sed -n "s/^_SYSTEMD_INVOCATION_ID=//p")"; cat "$STATE/log.$number"',
  systemctl: `
stop() { if [ -f "$STATE/pid" ]; then kill "$(cat "$STATE/pid")" 2>/dev/null; for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$(cat "$STATE/pid")" 2>/dev/null || break; sleep 0.1; done; rm -f "$STATE/pid"; fi; }
unit="$CAELISLUX_TEST_ROOT/etc/systemd/system/caelislux.service"
extra="$CAELISLUX_TEST_ROOT/run/systemd/system/caelislux.service.d/owner.conf"
# The timers for names and SSH are only noted down. "tick duckdns" is that timer going off.
case "$*" in
  *ssh.service*) exit ;;
  *'able --now caelislux-'*.timer) exit ;;
  tick*) exec $(sed -n 's/^ExecStart=//p' "$CAELISLUX_TEST_ROOT/etc/systemd/system/caelislux-$2.service") ;;
esac
case "$1" in
  enable) touch "$STATE/enabled" ;;
  disable) rm -f "$STATE/enabled"; stop ;;
  stop) stop ;;
  restart)
    stop
    [ -f "$unit" ] || exit 5
    number=$(( $(cat "$STATE/number" 2>/dev/null || echo 0) + 1 )); echo $number > "$STATE/number"
    command="$(cat "$unit" "$extra" 2>/dev/null | sed -n 's/^ExecStart=//p' | tail -n 1)"
    $command >"$STATE/log.$number" 2>&1 </dev/null &
    echo $! > "$STATE/pid" ;;
  is-active) [ -f "$STATE/pid" ] && kill -0 "$(cat "$STATE/pid")" 2>/dev/null ;;
  show) cat "$STATE/number" ;;
esac`,
};

const PROXMOX = {
  pveversion: 'echo "pve-manager/${FAKE_PROXMOX:-9.1.2}/abcdef (running kernel: 6.17.2-1-pve)"',
  pvesm: `echo 'Name             Type     Status     Total (KiB)      Used (KiB) Available (KiB)        %'
case "$3" in
  rootdir) echo "local-lvm     lvmthin     active       148086784               0       \${FAKE_FREE:-148086784}    0.00%"; echo 'old-disk          dir   disabled               0               0       999999999        0' ;;
  *) echo 'local             dir     active        98497780         9876543        83571316   10.03%' ;;
esac`,
  pvesh: `case "$1 $2" in
  'get /cluster/nextid') if [ "\${3:-}" = --vmid ]; then [ ! -d "$STATE/ct/$4" ] && [ "$4" != 101 ]; else n=100; while [ -d "$STATE/ct/$n" ]; do n=$((n + 1)); done; echo $n; fi ;;
esac`,
  pveam: `case "$1" in
  available) printf 'system          %s\\n' alpine-3.22-default_20250617_amd64.tar.xz debian-12-standard_12.12-1_amd64.tar.zst debian-13-standard_13.1-2_amd64.tar.zst debian-13-standard_13.6-1_amd64.tar.zst ;;
esac`,
  ip: `case "$*" in
  *route*) echo 'default via 192.168.1.1 dev vmbr0 proto kernel onlink' ;;
  *addr*) echo '3: vmbr0    inet 192.168.1.50/24 scope global vmbr0\\       valid_lft forever preferred_lft forever' ;;
esac`,
  pct: `folder="$STATE/ct/\${2:-}"
case "$1" in
  list) echo 'VMID       Status     Lock         Name'; for one in "$STATE"/ct/*/; do [ ! -d "$one" ] || echo "$(basename "$one")        running                 caelislux"; done ;;
  config) cat "$folder/config" ;;
  create) mkdir -p "$folder/root/run/systemd/system" "$folder/root/etc/apt/apt.conf.d" "$folder/root/root" "$folder/state"; echo 'ID=debian' > "$folder/root/etc/os-release"; printf 'arch: amd64\\ntags: caelislux\\n' > "$folder/config" ;;
  start) [ -z "\${FAKE_START_FAILS:-}" ] ;;
  status) echo 'status: running' ;;
  stop) true ;;
  destroy) rm -rf "$folder" ;;
  push) cp "$3" "$folder/root$4" ;;
  pull) cp "$folder/root$3" "$4" ;;
  exec)
    shift 3
    # Inside the container there is no Proxmox, and /root is its own.
    export STATE="$folder/state" CAELISLUX_TEST_ROOT="$folder/root" PATH="\${PATH#*:}"
    if [ "$1" = bash ] && [ "$2" != -c ]; then
      file="$folder/root$2"; shift 2
      for one in "$@"; do shift; case "$one" in /root/*) one="$folder/root$one" ;; esac; set -- "$@" "$one"; done
      exec bash "$file" "$@"
    fi
    if [ "$1" = rm ]; then shift 2; for one in "$@"; do rm -f "$folder/root$one"; done; exit; fi
    exec "$@" ;;
esac`,
};

/** A fresh system. `run(setup, ...options)` starts a setup file on it, and `input` answers its questions. */
export function linux(t, { proxmox = false, env = {} } = {}) {
  const folder = temporaryFolder(t);
  const [bin, host, state, root] = ['bin', 'host', 'state', 'root'].map((name) => path.join(folder, name));
  for (const one of [bin, host, state, path.join(root, 'run/systemd/system'), path.join(root, 'etc')]) mkdirSync(one, { recursive: true });
  writeFileSync(path.join(root, 'etc/os-release'), 'NAME="Debian GNU/Linux"\nID=debian\n');
  for (const [place, commands] of [[bin, COMMANDS], [host, PROXMOX]]) {
    for (const [name, script] of Object.entries(commands)) {
      writeFileSync(path.join(place, name), `#!/bin/bash\necho "${name} $*" >> "$CALLS"\n${script}\n`);
      chmodSync(path.join(place, name), 0o755);
    }
  }
  const calls = path.join(folder, 'calls');
  writeFileSync(calls, '');
  const tools = process.platform === 'win32' ? [path.dirname(BASH)] : ['/usr/bin', '/bin'];
  const environment = { SystemRoot: process.env.SystemRoot, TEMP: os.tmpdir(), TMP: os.tmpdir(), TMPDIR: unixPath(folder), HOME: unixPath(folder), MSYS: 'winsymlinks:sys',
    PATH: [...proxmox ? [host] : [], bin, ...tools].join(path.delimiter), STATE: unixPath(state), CALLS: unixPath(calls), CAELISLUX_TEST_ROOT: unixPath(root), ...env };
  const system = {
    folder, root, state,
    calls: () => readFileSync(calls, 'utf8').trim().split('\n'),
    run(setup, options = [], { input = '', env: more = {} } = {}) {
      return new Promise((resolve, reject) => {
        // Both kinds of output through one pipe, so they arrive in the order in which people see them. The server that was
        // started keeps the pipe open, so a mark says when everything has arrived: on a busy PC, that's well after the end.
        const child = spawn(BASH, ['-c', `"$BASH" "$@" 2>&1; code=$?; printf '%s' '${END}'; exit $code`, 'setup', unixPath(setup), ...options], { env: { ...environment, ...more }, stdio: 'pipe' });
        let text = '';
        let ended = null; // the exit code
        const finish = () => {
          if (ended === null) return;
          clearTimeout(late);
          text = text.replace(END, '');
          resolve({ code: ended, text, link: /caelislux:\/\/join\/[\w-]+/.exec(text)?.[0] ?? null });
        };
        let late;
        for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (more) => { text += more; if (text.includes(END)) finish(); });
        child.stdin.on('error', () => {});
        child.stdin.end(input);
        child.on('error', reject);
        child.on('exit', (code) => {
          ended = code;
          if (text.includes(END)) finish();
          else late = setTimeout(finish, 10_000); // it was stopped from outside
        });
      });
    },
    /** Runs one of the stand-in commands. */
    command: (script) => new Promise((resolve, reject) => {
      execFile(BASH, ['-c', script], { env: environment, encoding: 'utf8' }, (error, stdout) => (error ? reject(error) : resolve(stdout.trim())));
    }),
    read: (file) => readFileSync(path.join(root, file), 'utf8'),
    has: (file) => existsSync(path.join(root, file)),
    /** The version in use, as the link "current" says. */
    version: () => system.command(`readlink '${unixPath(root)}/opt/caelislux/program/current'`),
  };
  afterwards(t, () => new Promise((resolve) => {
    // Ends every server that is still running, also inside containers.
    execFile(BASH, ['-c', 'for pid in "$STATE"/pid "$STATE"/ct/*/state/pid; do [ ! -f "$pid" ] || kill "$(cat "$pid")"; done; sleep 0.3'], { env: environment }, () => resolve());
  }));
  return system;
}

/** A stand-in for DuckDNS and freemyip.com that knows one name and its token. `address` can be changed, as a provider would do it. */
export async function fakeNames(t, { name = 'home', token = 'a1b2c3d4-0000-4000-8000-123456789abc' } = {}) {
  const duck = { name, token, address: '203.0.113.7', known: null, asked: [] };
  const server = http.createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url, 'http://duck');
    duck.asked.push(Object.fromEntries(searchParams));
    if (duck.trouble) { response.writeHead(500).end(); return; }
    const other = searchParams.get('domain'); // freemyip.com asks for that, and repeats a wrong token
    if (other) { response.end(other === `${name}.freemyip.com` && searchParams.get('token') === token ? `OK\nIP: ${duck.address}\n` : `ERROR\nRequested token doesn't exist: ${searchParams.get('token')}`); return; }
    if (pathname !== '/update' || searchParams.get('domains') !== name || searchParams.get('token') !== token) { response.end('KO'); return; }
    response.end(`OK\n${duck.address}\n\n${duck.known === duck.address ? 'NOCHANGE' : 'UPDATED'}`);
    duck.known = duck.address;
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  duck.url = `http://127.0.0.1:${server.address().port}`;
  afterwards(t, () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return duck;
}

/**
 * A port for a server that starts a little later. It's not one that the system gives out by itself (from 32768 on Linux,
 * from 49152 on Windows): other tests that run at the same time could get that one in between.
 */
export async function freePort() {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    const server = net.createServer();
    const free = await new Promise((resolve) => { server.once('error', () => resolve(false)); server.listen(port, '127.0.0.1', () => resolve(true)); });
    if (!free) continue;
    await new Promise((resolve) => server.close(resolve));
    return port;
  }
}
