import { createCipheriv, createDecipheriv, createHash, createPrivateKey, generateKeyPairSync, randomBytes, scryptSync, sign } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { UPDATE_KEYS } from '../app/lib/update-key.mjs';
import { LIST_NAME, SIGNED_AS, readList, setupName } from '../app/lib/updates.mjs';
import { WHATS_NEW } from '../app/public/whats-new.mjs';
import { cleanVersion } from '../shared/version.mjs';
import { appTag, isOut, newsFolder, serverFolder, serverSetupName } from './releases.mjs';

/**
 * Signs updates, see "Updates" in SECURITY.md. Only the owner of CaelisLux runs this, and types the password.
 *
 *   node tools/signing.mjs new      makes the key, once. The private half goes into a file outside of this folder
 *   node tools/signing.mjs sign     writes releases/<version>/updates.json, which names the newest app and the newest server
 *   node tools/signing.mjs check    fails when the app doesn't know any key, because it could never be updated then, and
 *                                   when its version is out already, or whats-new.mjs has nothing about it
 *
 * The list also has the messages to everyone, see news.mjs. Signing a new version keeps those that still count.
 * After an update of only the server, sign too, and replace updates.json in the present release of the app.
 *
 * The file with the key is encrypted with the password (scrypt, AES-256-GCM). Whoever has both can sign updates for
 * everyone, and without them nobody can. So keep a copy of the file on a USB stick, and never put it on GitHub.
 */

const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const KEY_FILE = path.join(homedir(), 'CaelisLux key', 'update-key.json');
export const LEAST = 12;
const WHAT = 'CaelisLux update key 1';

/** A mistake of the person, told without the place in the code. */
export class SigningError extends Error {}

const keyFrom = (password, salt) => scryptSync(password.normalize('NFC'), salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 2 ** 28 });

/** Gives { publicKey, file }: what goes into the app, and the encrypted private key. */
export function makeKey(password) {
  if (password.length < LEAST) throw new SigningError(`Use at least ${LEAST} characters.`);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const [salt, nonce] = [randomBytes(16), randomBytes(12)];
  const cipher = createCipheriv('aes-256-gcm', keyFrom(password, salt), nonce);
  cipher.setAAD(Buffer.from(WHAT));
  const sealed = Buffer.concat([cipher.update(privateKey.export({ type: 'pkcs8', format: 'der' })), cipher.final(), cipher.getAuthTag()]);
  const x = publicKey.export({ format: 'jwk' }).x;
  return { publicKey: x, file: `${JSON.stringify({ what: WHAT, publicKey: x, salt: salt.toString('base64url'), nonce: nonce.toString('base64url'), sealed: sealed.toString('base64url') }, null, 2)}\n` };
}

export function openKey(file, password) {
  let kept;
  try { kept = JSON.parse(file); } catch { /* below */ }
  if (kept?.what !== WHAT) throw new SigningError('This isn’t the file with the key.');
  const [salt, nonce, sealed] = ['salt', 'nonce', 'sealed'].map((name) => Buffer.from(kept[name], 'base64url'));
  try {
    const decipher = createDecipheriv('aes-256-gcm', keyFrom(password, salt), nonce, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(WHAT));
    decipher.setAuthTag(sealed.subarray(-16));
    return createPrivateKey({ key: Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]), type: 'pkcs8', format: 'der' });
  } catch { throw new SigningError('This password is wrong.'); }
}

/** The contents of updates.json. */
export function signList(list, privateKey) {
  const text = JSON.stringify(list);
  return Buffer.from(`${JSON.stringify({ list: text, signature: sign(null, Buffer.from(SIGNED_AS + text), privateKey).toString('base64url') })}\n`);
}

/** What the list says about the newest app and the newest server. `releases` is the folder with all of them. */
export async function describeRelease(releases, { version, serverVersion }) {
  for (const one of [version, serverVersion]) if (!cleanVersion(one)) throw new SigningError(`A version in package.json is “${one}”.`);
  const file = path.join(releases, version, setupName(version));
  const server = path.join(releases, serverFolder(serverVersion), serverSetupName(serverVersion));
  for (const [one, how] of [[file, 'Build installer.cmd'], [server, 'Build server.cmd']]) if (!existsSync(one)) throw new SigningError(`This file is missing: ${one}\nRun “${how}” first.`);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return { app: { version, size: statSync(file).size, sha256: hash.digest('hex') }, server: { version: serverVersion } };
}

/** The messages to everyone in the last list that news.mjs has sent. */
export function lastNews(releases, keys = UPDATE_KEYS) {
  const file = path.join(releases, newsFolder, LIST_NAME);
  return existsSync(file) ? readList(readFileSync(file), keys).news : [];
}

/** Asks for a password in the terminal, without showing it. */
export function askPassword(question) {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) throw new SigningError('Run this in a window where you can type the password.');
  stdout.write(question);
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    let typed = '';
    const end = (settle, value) => { stdin.setRawMode(false); stdin.pause(); stdin.off('data', hear); stdout.write('\n'); settle(value); };
    function hear(keys) {
      for (const key of keys) {
        if (key === '\r' || key === '\n') return end(resolve, typed);
        if (key === '\u0003') return end(reject, new SigningError('Cancelled.'));
        if (key === '\b' || key === '\u007f') typed = [...typed].slice(0, -1).join('');
        else if (key >= ' ') typed += key;
      }
    }
    stdin.on('data', hear);
    stdin.resume();
  });
}

const commands = {
  async new() {
    if (UPDATE_KEYS.length) throw new SigningError('The app has a key already. Another one would lock everyone out of updates.');
    if (existsSync(KEY_FILE)) throw new SigningError(`There is a key already: ${KEY_FILE}`);
    console.log(`This makes the key that signs updates of CaelisLux.\n\nChoose a password with at least ${LEAST} characters, and write it down in a safe place.\nNobody can recover it, and without it there can’t be any updates. You don’t see it while you type.\n`);
    const password = await askPassword('Password: ');
    if (password.length < LEAST) throw new SigningError(`Use at least ${LEAST} characters. Nothing was made.`);
    if (await askPassword('The same once more: ') !== password) throw new SigningError('These weren’t the same. Nothing was made.');
    const { publicKey, file } = makeKey(password);
    openKey(file, password); // it has to open again
    mkdirSync(path.dirname(KEY_FILE), { recursive: true });
    writeFileSync(KEY_FILE, file, { flag: 'wx', mode: 0o600 });
    const place = path.join(ROOT, 'app/lib/update-key.mjs');
    writeFileSync(place, readFileSync(place, 'utf8').replace('Object.freeze([])', `Object.freeze(['${publicKey}'])`));
    console.log(`\nDone. Your private key: ${KEY_FILE}\nCopy this file to a USB stick too. Never give it to anyone, and never put it on GitHub.`);
  },
  async sign() {
    if (!UPDATE_KEYS.length || !existsSync(KEY_FILE)) throw new SigningError(`The key is missing: ${KEY_FILE}\nIf there has never been one, run “Make the update key.cmd”.`);
    const about = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const releases = path.join(ROOT, 'releases');
    const news = lastNews(releases);
    const list = { ...await describeRelease(releases, about), ...news.length ? { news } : {} };
    if (news.length) console.log(`These messages to everyone stay: ${news.map(({ title }) => `“${title}”`).join(', ')}\n`);
    console.log(`This signs CaelisLux ${list.app.version} (${Math.round(list.app.size / 1024 ** 2)} MB) and names server ${list.server.version}.\nSHA-256: ${list.app.sha256}\n`);
    const signed = signList(list, openKey(readFileSync(KEY_FILE, 'utf8'), await askPassword('Your password: ')));
    readList(signed, UPDATE_KEYS); // exactly what the app will do
    writeFileSync(path.join(releases, about.version, LIST_NAME), signed);
    console.log(`Done: releases\\${about.version}\\${LIST_NAME}\nIt belongs into the release of the app on GitHub. After an update of only the server, it replaces the one there.`);
  },
  check() {
    if (!UPDATE_KEYS.length) throw new SigningError('The app has no key for updates yet, so it could never be updated. Run “Make the update key.cmd” first.');
    const { version } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    if (isOut(appTag(version))) throw new SigningError(`CaelisLux ${version} is out already, so it can’t change any more. Raise “version” in package.json first.`);
    if (WHATS_NEW[0]?.version !== version) throw new SigningError(`app/public/whats-new.mjs has nothing about ${version} yet. People read that after the update.`);
  },
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const command = Object.hasOwn(commands, process.argv[2] ?? '') ? commands[process.argv[2]] : null;
    if (!command) throw new SigningError('Use new, sign or check.');
    await command();
  } catch (error) {
    console.error(error instanceof SigningError ? `\n${error.message}` : error);
    process.exitCode = 1;
  }
}
