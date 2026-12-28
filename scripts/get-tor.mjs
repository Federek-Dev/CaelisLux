// Gets Tor for private chats: the Tor Expert Bundle for Windows from the Tor Project. Taken over from an earlier app.
//
//   node scripts/get-tor.mjs --out runtime/tor [--if-missing] [--version 16.0.4]
//
// 1. Asks the Tor Project which Tor Browser is current (the bundle has the same number).
// 2. Downloads the bundle and its signature, and checks it with the key of the Tor Browser developers that comes with
//    CaelisLux (tor-browser-developers.asc). Nothing from an unchecked download is ever unpacked or run.
// 3. Unpacks tor.exe into --out. An older copy is only replaced once the new one is complete.
// With --if-missing it does nothing when Tor is already there. Exit code 1: it couldn't be set up.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { readTrustedKey, verifyDetached } from './openpgp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Where the current stable release number is published (the first that answers wins):
// the Windows update file, the older all-platform file, then the download folder's listing.
export const RELEASE_INFO = [
  'https://aus1.torproject.org/torbrowser/update_3/release/download-windows-x86_64.json',
  'https://aus1.torproject.org/torbrowser/update_3/release/downloads.json',
  'https://dist.torproject.org/torbrowser/',
];
export const MIRRORS = ['https://dist.torproject.org/torbrowser', 'https://archive.torproject.org/tor-package-archive/torbrowser'];
const MAX_DOWNLOAD = 200 * 1024 * 1024;
const MAX_UNPACKED = 600 * 1024 * 1024;
const VERSION = /^\d{1,3}\.\d{1,3}(?:\.\d{1,3})?$/;

export class GetTorError extends Error {}

/** Reads a POSIX/ustar tar archive (with pax and GNU long names). Yields { name, type, data }. */
export function* readTar(archive) {
  let offset = 0;
  let longName = null;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, length) => header.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(field(124, 12).trim() || '0', 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new GetTorError('The Tor download is not a valid archive.');
    const type = String.fromCharCode(header[156] || 0x30);
    const prefix = field(345, 155);
    let name = (field(257, 6) === 'ustar' && prefix ? `${prefix}/` : '') + field(0, 100);
    const start = offset + 512;
    const data = archive.subarray(start, start + size);
    if (data.length !== size) throw new GetTorError('The Tor download is truncated.');
    offset = start + Math.ceil(size / 512) * 512;
    if (type === 'x' || type === 'L') {
      // pax extended header ("path=") or GNU long name: applies to the next entry.
      if (type === 'L') longName = data.toString('utf8').replace(/\0.*$/s, '');
      else {
        for (const record of data.toString('utf8').split('\n')) {
          const match = /^\d+ path=(.*)$/.exec(record);
          if (match) longName = match[1];
        }
      }
      continue;
    }
    if (type === 'g') continue;
    if (longName !== null) { name = longName; longName = null; }
    yield { name: name.replace(/^\.\//, ''), type, data };
  }
}

/** Picks what CaelisLux needs from the bundle: tor.exe, and the DLLs next to it in older versions. Returns Map(name -> Buffer). */
export function pickTorFiles(archive) {
  const entries = [...readTar(archive)].filter(({ type }) => type === '0' || type === '\0');
  const tor = entries.filter(({ name }) => path.posix.basename(name) === 'tor.exe');
  if (tor.length !== 1) throw new GetTorError('The Tor download does not contain tor.exe where expected.');
  const folder = path.posix.dirname(tor[0].name);
  return new Map([['tor.exe', tor[0].data], ...entries.filter(({ name }) => path.posix.dirname(name) === folder && /^[A-Za-z0-9._+-]+\.dll$/i.test(path.posix.basename(name)))
    .map(({ name, data }) => [path.posix.basename(name), data])]);
}

async function download(url, { fetchFn = fetch, limit = MAX_DOWNLOAD, timeoutMs = 300_000 } = {}) {
  const response = await fetchFn(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new GetTorError(`${url} answered ${response.status}.`);
  const length = Number(response.headers?.get?.('content-length') || 0);
  if (length > limit) throw new GetTorError('The Tor download is unexpectedly large.');
  const data = Buffer.from(await response.arrayBuffer());
  if (data.length > limit) throw new GetTorError('The Tor download is unexpectedly large.');
  return data;
}

const newer = (a, b) => {
  const [x, y] = [a, b].map((value) => value.split('.').map(Number));
  for (let index = 0; index < 3; index++) if ((x[index] || 0) !== (y[index] || 0)) return (x[index] || 0) > (y[index] || 0);
  return false;
};

/** The current stable Tor Browser version (the Expert Bundle uses the same number). */
export async function currentVersion({ fetchFn = fetch, releaseInfo = RELEASE_INFO } = {}) {
  const problems = [];
  for (const url of [releaseInfo].flat()) {
    try {
      const body = (await download(url, { fetchFn, limit: 1024 * 1024, timeoutMs: 30_000 })).toString('utf8');
      if (url.endsWith('.json')) {
        const { version } = JSON.parse(body);
        if (typeof version === 'string' && VERSION.test(version)) return version;
        throw new GetTorError('unexpected answer');
      }
      // A folder listing: the highest stable release folder (alphas such as 15.5a1 are skipped).
      const versions = [...body.matchAll(/href="(\d{1,3}\.\d{1,3}(?:\.\d{1,3})?)\/"/g)].map((match) => match[1]);
      if (versions.length) return versions.reduce((best, version) => (newer(version, best) ? version : best));
      throw new GetTorError('no releases listed');
    } catch (error) { problems.push(`${url}: ${error.message}`); }
  }
  throw new GetTorError(problems.join(' '));
}

async function installed(out) {
  try {
    const info = JSON.parse(await readFile(path.join(out, 'version.json'), 'utf8'));
    return existsSync(path.join(out, 'tor.exe')) ? info : null;
  } catch { return null; }
}

/**
 * Makes sure `out` holds a verified Tor. Options exist for the tests: a different key, mirrors,
 * release info address, and fetch function.
 */
export async function getTor({ out, ifMissing = false, version = null, fetchFn = fetch, mirrors = MIRRORS, releaseInfo = RELEASE_INFO,
  keyFile = path.join(HERE, 'tor-browser-developers.asc'), licenseFile = path.join(HERE, 'tor-LICENSE.txt'),
  platform = 'windows-x86_64', now = Date.now(), log = console.log } = {}) {
  if (!out) throw new GetTorError('Missing --out.');
  const current = await installed(out);
  if (ifMissing && current) {
    log(`Tor ${current.version} is already set up.`);
    return { version: current.version, changed: false };
  }
  let wanted = version;
  if (!wanted) {
    try {
      wanted = await currentVersion({ fetchFn, releaseInfo });
    } catch (error) {
      if (current) {
        log(`Could not check for a newer Tor (${error.message}). Keeping Tor ${current.version}.`);
        return { version: current.version, changed: false };
      }
      throw new GetTorError(`Could not find out which Tor to download: ${error.message}`);
    }
  }
  if (!VERSION.test(wanted)) throw new GetTorError('Invalid Tor version.');
  if (current?.version === wanted) {
    log(`Tor ${wanted} is up to date.`);
    return { version: wanted, changed: false };
  }

  const name = `tor-expert-bundle-${platform}-${wanted}.tar.gz`;
  log(`Downloading Tor ${wanted} (${name})...`);
  let archive = null;
  let signature = null;
  const problems = [];
  for (const mirror of mirrors) {
    try {
      archive = await download(`${mirror}/${wanted}/${name}`, { fetchFn });
      signature = (await download(`${mirror}/${wanted}/${name}.asc`, { fetchFn, limit: 64 * 1024 })).toString('utf8');
      break;
    } catch (error) { problems.push(error.message); archive = null; }
  }
  if (!archive && current) {
    log(`Tor ${wanted} could not be downloaded (${problems.join(' ')}). Keeping Tor ${current.version}.`);
    return { version: current.version, changed: false };
  }
  if (!archive) throw new GetTorError(`Tor ${wanted} could not be downloaded: ${problems.join(' ')}`);

  const trusted = readTrustedKey(await readFile(keyFile, 'utf8'));
  const signed = verifyDetached(archive, signature, trusted, { now }); // throws if anything is wrong
  const sha256 = createHash('sha256').update(archive).digest('hex');
  log(`Signature OK: signed by the Tor Browser developers (key ${signed.fingerprint}) on ${new Date(signed.created * 1000).toISOString().slice(0, 10)}.`);

  const unpacked = gunzipSync(archive, { maxOutputLength: MAX_UNPACKED });
  const files = pickTorFiles(unpacked);
  const stage = `${out}.new-${randomBytes(4).toString('hex')}`;
  await mkdir(stage, { recursive: true });
  try {
    for (const [file, data] of files) await writeFile(path.join(stage, file), data);
    await writeFile(path.join(stage, 'LICENSE.txt'), await readFile(licenseFile));
    await writeFile(path.join(stage, 'version.json'), `${JSON.stringify({
      version: wanted, file: name, sha256, signedBy: signed.fingerprint, signedAt: new Date(signed.created * 1000).toISOString(),
      installedAt: new Date(now).toISOString(), files: [...files.keys()],
    }, null, 2)}\n`);
    const old = `${out}.old-${randomBytes(4).toString('hex')}`;
    if (existsSync(out)) await rename(out, old);
    await rename(stage, out);
    await rm(old, { recursive: true, force: true });
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    if (['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) {
      throw new GetTorError(`The old Tor in ${out} is in use. Close CaelisLux (its Tor runs from there) and try again.`);
    }
    throw error;
  }
  log(`Tor ${wanted} is ready in ${out}.`);
  return { version: wanted, changed: true, sha256 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const value = (flag) => { const index = args.indexOf(flag); return index >= 0 ? args[index + 1] : null; };
  try {
    await getTor({ out: value('--out') && path.resolve(value('--out')), ifMissing: args.includes('--if-missing'), version: value('--version') });
  } catch (error) {
    console.error(`Tor could not be set up: ${error.message}`);
    process.exitCode = 1;
  }
}
