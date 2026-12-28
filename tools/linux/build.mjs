import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { cleanVersion } from '../../shared/version.mjs';
import { isOut, serverFolder, serverSetupName, serverTag } from '../releases.mjs';

/**
 * Makes the setup file of the server for Linux: releases/server-<version>/CaelisLux-<version>-Server-Setup.sh
 *
 *   node tools/linux/build.mjs          makes it. The version is "serverVersion" in package.json
 *   node tools/linux/build.mjs check    only fails when that version is out already
 *
 * It is setup.sh with two packed files behind it: the server program, and Node.js exactly as nodejs.org publishes it.
 * The first time, this downloads Node.js for Linux (about 32 MB) into runtime/linux.
 */

/** The same version as in scripts/ensure-node.ps1. The hash is from https://nodejs.org/dist/v<version>/SHASUMS256.txt. */
export const NODE = Object.freeze({
  version: '24.22.1',
  folder: 'node-v24.22.1-linux-x64',
  sha256: '6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6',
});

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Everything the server needs, as paths from the main folder. */
export function programFiles(root = ROOT) {
  const files = ['package.json', 'LICENSE'];
  const walk = (folder) => {
    for (const entry of readdirSync(path.join(root, folder), { withFileTypes: true })) {
      const name = `${folder}/${entry.name}`;
      if (entry.isDirectory()) walk(name);
      else if (name.endsWith('.mjs')) files.push(name);
    }
  };
  for (const folder of ['node', 'server', 'shared']) walk(folder);
  return files.sort();
}

/** A tar archive (ustar) of small files that belong to root. Every build of the same files gives the same bytes. */
export function makeTar(files) {
  const blocks = [];
  const folders = new Set();
  const add = (name, bytes, { mode, type, time }) => {
    if (Buffer.byteLength(name) > 100) throw new Error(`This name is too long for the archive: ${name}`);
    const head = Buffer.alloc(512);
    const number = (value, at, length) => head.write(`${value.toString(8).padStart(length - 1, '0')}\0`, at, 'latin1');
    head.write(name, 0, 'utf8');
    number(mode, 100, 8);
    number(0, 108, 8); // user
    number(0, 116, 8); // group
    number(bytes.length, 124, 12);
    number(time, 136, 12);
    head.fill(' ', 148, 156); // counts as spaces in the sum
    head.write(type, 156, 'latin1');
    head.write('ustar\x0000', 257, 'latin1');
    head.write('root', 265, 'latin1');
    head.write('root', 297, 'latin1');
    head.write(`${head.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    blocks.push(head, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  };
  for (const { name, bytes, time } of files) {
    const parts = name.split('/').slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      const folder = `${parts.slice(0, i).join('/')}/`;
      if (folders.has(folder)) continue;
      folders.add(folder);
      add(folder, Buffer.alloc(0), { mode: 0o755, type: '5', time });
    }
    add(name, bytes, { mode: 0o644, type: '0', time });
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

/** The finished setup file. `node` is the packed Node.js: { version, folder, bytes }. */
export function makeSetup({ root = ROOT, version, node }) {
  const names = programFiles(root);
  // All files get the time of the newest one, so the archive only changes when they do.
  const time = Math.max(...names.map((name) => Math.floor(statSync(path.join(root, name)).mtimeMs / 1000)));
  const files = names.map((name) => ({ name, time, bytes: readFileSync(path.join(root, name)) }))
    .map((file) => (file.name === 'package.json' ? { ...file, bytes: Buffer.from(JSON.stringify({ ...JSON.parse(file.bytes), version, serverVersion: undefined }, null, 2)) } : file));
  const program = gzipSync(makeTar(files), { level: 9 });
  program[9] = 255; // zlib writes here which system packed it
  const values = { VERSION: version, NODE_VERSION: node.version, NODE_FOLDER: node.folder, PROGRAM_SIZE: program.length, PROGRAM_SHA256: sha256(program), NODE_SIZE: node.bytes.length, NODE_SHA256: sha256(node.bytes) };
  const script = readFileSync(path.join(root, 'tools/linux/setup.sh'), 'utf8').replace(/\r\n/g, '\n').replace(/@([A-Z0-9_]+)@/g, (_, name) => {
    if (!Object.hasOwn(values, name)) throw new Error(`setup.sh asks for ${name}, which isn't known.`);
    return values[name];
  });
  if (!script.endsWith('\nexit\n')) throw new Error('setup.sh has to end with "exit", or Bash would try to run the packed files.');
  return Buffer.concat([Buffer.from(script), program, node.bytes]);
}

/** Node.js for Linux from nodejs.org, kept for the next time. Anything with another hash is refused. */
async function getNode(root) {
  const file = path.join(root, 'runtime', 'linux', `${NODE.folder}.tar.xz`);
  if (!existsSync(file)) {
    const url = `https://nodejs.org/dist/v${NODE.version}/${NODE.folder}.tar.xz`;
    console.log(`Downloading ${url}`);
    const answer = await fetch(url, { signal: AbortSignal.timeout(300_000) });
    if (!answer.ok) throw new Error(`Node.js could not be downloaded (${answer.status}).`);
    const bytes = Buffer.from(await answer.arrayBuffer());
    if (sha256(bytes) !== NODE.sha256) throw new Error('The downloaded Node.js is not the expected file, so it was thrown away.');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(`${file}.new`, bytes);
    renameSync(`${file}.new`, file);
  }
  const bytes = readFileSync(file);
  if (sha256(bytes) !== NODE.sha256) throw new Error(`This file is damaged. Delete it and try again: ${file}`);
  return { ...NODE, bytes };
}

/** A file to double-click on Windows. It copies the setup file to the server and starts it there. */
export function makeStarter(version) {
  return readFileSync(new URL('./from-windows.cmd', import.meta.url), 'utf8').replaceAll('@VERSION@', version).replace(/\r?\n/g, '\r\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { serverVersion: version } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    if (!cleanVersion(version)) throw new Error(`"serverVersion" in package.json is "${version}". Use three numbers, for example 1.2.0, or 1.2.0-pre.1 for a pre-release.`);
    if (isOut(serverTag(version))) throw new Error(`Server ${version} is out already, so it can't change any more. Raise "serverVersion" in package.json first.`);
    if (process.argv[2] !== 'check') {
      const folder = path.join(ROOT, 'releases', serverFolder(version));
      const setup = makeSetup({ version, node: await getNode(ROOT) });
      mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(folder, serverSetupName(version)), setup);
      writeFileSync(path.join(folder, 'Set up a server.cmd'), makeStarter(version));
      console.log(`Done. The setup file for Linux: releases/${serverFolder(version)}/${serverSetupName(version)} (${Math.round(setup.length / 1024 ** 2)} MB)\nSHA-256: ${sha256(setup)}`);
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
