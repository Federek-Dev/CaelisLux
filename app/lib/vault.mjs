import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * The account file: your secret keys and the list of your servers, encrypted with AES-256-GCM. The file's key is
 * locked with Windows' Data Protection API (DPAPI) for your Windows account, so a copy of the file is useless
 * elsewhere. This comes from the vault of an earlier app, with its own names, so one can never open the other's file.
 *
 * On Linux and macOS only the file's permissions protect the key (readable by your user only).
 */

const FORMAT = 'caelislux-account';
const AAD = Buffer.from('CaelisLux account file v1');
const ENTROPY = 'CaelisLux account file v1';

export class VaultError extends Error {
  /** `code`: 'damaged' and 'locked' won't get better by trying again; 'read', 'write' and 'timeout' may. */
  constructor(message, code) { super(message); this.code = code; }
}

export function defaultDataFolder(env = process.env, platform = process.platform) {
  if (platform === 'win32') return path.join(env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'CaelisLux');
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'caelislux');
}

/** The PowerShell that calls DPAPI. The key travels through standard input and output only, never on the command line. */
export function dpapiScript(operation) {
  if (operation !== 'Protect' && operation !== 'Unprotect') throw new TypeError('Unknown DPAPI operation.');
  return `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$entropy = [Text.Encoding]::UTF8.GetBytes('${ENTROPY}')
$result = [System.Security.Cryptography.ProtectedData]::${operation}($bytes, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Array]::Clear($bytes, 0, $bytes.Length)
[Console]::Out.Write([Convert]::ToBase64String($result))
[Array]::Clear($result, 0, $result.Length)
`;
}

function runDpapi(operation, input, { run = spawn, timeout = 30_000 } = {}) {
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = Buffer.from(dpapiScript(operation), 'utf16le').toString('base64');
  return new Promise((resolve, reject) => {
    const child = run(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', script], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let output = '';
    const timer = setTimeout(() => { child.kill(); reject(new VaultError('Windows didn’t answer in time.', 'timeout')); }, timeout);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.on('error', () => { clearTimeout(timer); reject(new VaultError('Windows PowerShell couldn’t be started.', 'timeout')); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(output.trim())) resolve(Buffer.from(output.trim(), 'base64'));
      else if (operation === 'Unprotect') reject(new VaultError('Windows couldn’t unlock your account keys. Only the Windows account that made them can open them.', 'locked'));
      else reject(new VaultError('Windows couldn’t lock your account keys.', 'write'));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input.toString('base64'));
  });
}

const dpapiProtector = (options) => ({
  name: 'dpapi',
  protect: (key) => runDpapi('Protect', key, options),
  unprotect: (blob) => runDpapi('Unprotect', blob, options),
});
export const filePermissionProtector = () => ({
  name: 'file-permissions',
  protect: async (key) => Buffer.from(key),
  unprotect: async (blob) => Buffer.from(blob),
});

function encrypt(key, data) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(AAD);
  const sealed = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return { nonce: nonce.toString('base64'), data: sealed.toString('base64') };
}

function decrypt(key, envelope) {
  const nonce = Buffer.from(envelope.nonce, 'base64');
  const sealed = Buffer.from(envelope.data, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(AAD);
  decipher.setAuthTag(sealed.subarray(-16));
  return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]).toString('utf8'));
}

/** Writes a new file and then swaps it in, so a crash or a full drive never leaves half a file behind. */
export async function writeSafely(file, content) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally { await handle.close(); }
    for (let tries = 1; ; tries++) {
      // Virus scanners and backup programs may hold the old file for a moment.
      try { return await rename(temporary, file); } catch (error) {
        if (tries >= 10 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50 * tries));
      }
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/** Without a file (tests), everything stays in memory. open() returns the stored data, or null when there is none yet. */
export function createVault({ file = null, protector = process.platform === 'win32' ? dpapiProtector() : filePermissionProtector() } = {}) {
  const damaged = () => new VaultError('Your account file is damaged and can’t be opened.', 'damaged');
  let key = null;
  let lockedKey = null;
  let memory = null;
  let writing = Promise.resolve();

  async function write(data) {
    if (!file) { memory = data; return; }
    if (!key) {
      const fresh = randomBytes(32);
      lockedKey = (await protector.protect(fresh)).toString('base64');
      key = fresh;
    }
    await writeSafely(file, `${JSON.stringify({ format: FORMAT, version: 1, protector: protector.name, key: lockedKey, ...encrypt(key, data) }, null, 2)}\n`).catch(() => {
      throw new VaultError('Your account file couldn’t be saved. Is the drive full or write-protected?', 'write');
    });
  }

  return {
    file,
    /** The same kind of vault for another file, with a key of its own. */
    beside: (other) => createVault({ file: other, protector }),
    async open() {
      if (!file) return structuredClone(memory);
      let text;
      try { text = await readFile(file, 'utf8'); } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw new VaultError('Your account file couldn’t be read.', 'read');
      }
      let envelope;
      try { envelope = JSON.parse(text); } catch { throw damaged(); }
      if (envelope?.format !== FORMAT || envelope.version !== 1 || !['key', 'nonce', 'data'].every((name) => typeof envelope[name] === 'string')) throw damaged();
      if (envelope.protector !== protector.name) throw new VaultError('Your account file comes from another system and can’t be opened here.', 'locked');
      const opened = await protector.unprotect(Buffer.from(envelope.key, 'base64'));
      let data;
      try { data = decrypt(opened, envelope); } catch { throw damaged(); }
      key = opened;
      lockedKey = envelope.key;
      return data;
    },
    /** Saves one after the other, in the order of the calls. */
    save(data) {
      const copy = structuredClone(data);
      const result = writing.then(() => write(copy));
      writing = result.catch(() => {});
      return result;
    },
    /** Waits until everything is saved. */
    settled: () => writing,
    /** Moves a file that can't be opened aside, so a new account can be made. It is never deleted. */
    async setAside() {
      key = null;
      memory = null;
      if (!file) return;
      try { await rename(file, `${file}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`); } catch (error) {
        if (error.code !== 'ENOENT') throw new VaultError('The old account file couldn’t be moved aside.', 'write');
      }
    },
  };
}
