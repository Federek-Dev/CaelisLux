import { readFileSync } from 'node:fs';

/** What server.conf may hold: each of these once, and any number of addresses. */
export const SERVER_SETTINGS = [['name', 'port', 'open-port', 'storage', 'storage-each', 'mailboxes'], ['address']];

/**
 * Reads a file with lines such as `name = My server`. Empty lines and those with # in front don't count. Only `keys`
 * may be there, each once, but those in `lists` can come more often and give a list. Throws an error with the line.
 */
export function readSettings(file, keys, lists = []) {
  const settings = {};
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (error) { throw new Error(`The settings can't be read (${error.message}).`); }
  for (const [index, line] of text.replace(/^\uFEFF/, '').split(/\r?\n/).entries()) {
    if (/^\s*(#|$)/.test(line)) continue;
    const [, key, value] = /^\s*([a-z-]+)\s*=\s*(.*?)\s*$/.exec(line) ?? [];
    if (!(keys.includes(key) || lists.includes(key)) || !value) throw new Error(`Line ${index + 1} of ${file} can't be used: ${line.trim()}`);
    if (lists.includes(key)) (settings[key] ??= []).push(value);
    else if (Object.hasOwn(settings, key)) throw new Error(`${file} has more than one line for "${key}".`);
    else settings[key] = value;
  }
  return settings;
}
