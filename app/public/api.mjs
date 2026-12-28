/** Talks to the app's local part (app/server.mjs). */

const TOKEN = document.querySelector('meta[name="local-token"]').content;
const TAB = crypto.randomUUID();
const HEADERS = { 'X-Local-Token': TOKEN, 'X-Tab': TAB };

class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function check(response) {
  if (response.ok) return response;
  const { error, code } = await response.json().catch(() => ({}));
  throw new ApiError(error ?? 'Something went wrong in CaelisLux. Try again.', response.status, code);
}

async function post(action, headers, body, signal) {
  let response;
  try {
    response = await fetch(`/api/${action}`, { method: 'POST', headers: { ...HEADERS, ...headers }, body, signal });
  } catch {
    if (signal?.aborted) throw new ApiError('Cancelled.', 0, 'cancelled');
    throw new ApiError('CaelisLux isn’t running any more. Start it again.', 0, 'gone');
  }
  return (await check(response)).json();
}

/** Asks for something: ask('send', { … }). Rejects with an error whose message people can read. */
export const ask = (action, data = {}) => post(action, { 'Content-Type': 'application/json' }, JSON.stringify(data));

/** Who wants to hear how far a file is: key -> (done, total) => … */
export const progress = new Map();
let transfers = 0;

/** Sends a file to a server and gives its number there. For a private chat, it's only saved, and `channel` says for which one. `onProgress(done, total)` hears how far it is. */
export async function upload(server, channel, file, name, { onProgress, signal }) {
  // A file that was deleted or changed in the meantime can't be read any more. fetch() alone wouldn't tell why it failed.
  try { await file.slice(0, 1).arrayBuffer(); } catch { throw new ApiError(`“${name}” can’t be read any more. Was it moved or changed?`, 0, 'file'); }
  const key = `upload ${++transfers}`;
  progress.set(key, onProgress);
  try {
    return (await post('upload', { 'Content-Type': 'application/octet-stream', 'X-Server': server, 'X-Channel': channel, 'X-Name': encodeURIComponent(name), 'X-Key': key }, file, signal)).upload;
  } finally { progress.delete(key); }
}

/** Saves a file from a server into the downloads folder: { saved, name, folder }. Programs need `sure`, or the error's code is 'program'. */
export async function saveFile(server, { id, name }, onProgress, sure = false) {
  const key = `save ${++transfers}`;
  progress.set(key, onProgress);
  try { return await ask('file/save', { server, file: id, name, key, sure }); } finally { progress.delete(key); }
}

/** Hands over a new profile picture. It counts once ask('profile', …) names it. */
export const uploadPicture = (part, file) => post('profile/picture', { 'Content-Type': 'application/octet-stream', 'X-Part': part }, file).then(({ picture }) => picture);

/** A new picture for a whole server. */
export const uploadServerPicture = (server, file) => post('server/picture', { 'Content-Type': 'application/octet-stream', 'X-Server': server }, file);

/** Adds a font of your own, see openFont() in fonts.mjs. Resolves to { id, name, variable }. */
export const uploadFont = ({ name, bytes, variable }) => post('look/font', { 'Content-Type': 'application/octet-stream', 'X-Name': encodeURIComponent(name), 'X-Variable': variable ? 'yes' : 'no' }, bytes).then(({ font }) => font);

/** Makes a backup in the downloads folder: { saved, name, folder }. onProgress(done, total) hears how far it is. */
export async function makeBackup(wish, { onProgress, signal }) {
  const key = `backup ${++transfers}`;
  progress.set(key, onProgress);
  try { return await post('backup/make', { 'Content-Type': 'application/json' }, JSON.stringify({ ...wish, key }), signal); } finally { progress.delete(key); }
}

const PIECE = 4 * 1024 * 1024; // the local part takes up to 8 MB at once

/** Gives a backup to the local part, which checks it: { made, name, servers, friends, server }. Nothing is replaced yet. */
export async function openBackup(file, password, { onProgress, signal }) {
  await ask('restore/begin', { password, size: file.size });
  try {
    for (let at = 0; at < file.size; at += PIECE) {
      let bytes;
      try { bytes = await file.slice(at, at + PIECE).arrayBuffer(); } catch { throw new ApiError(`“${file.name}” can’t be read any more. Was it moved or changed?`, 0, 'file'); }
      await post('restore/piece', { 'Content-Type': 'application/octet-stream' }, bytes, signal);
      onProgress(at + bytes.byteLength, file.size);
    }
    return await post('restore/check', { 'Content-Type': 'application/json' }, '{}', signal);
  } catch (error) {
    ask('restore/cancel').catch(() => {});
    throw error;
  }
}

/** Receives everything that happens, until the connection to the local part ends. */
export async function listen(onEvent) {
  const response = await check(await fetch('/api/events', { headers: HEADERS }));
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    text += value;
    for (let end = text.indexOf('\n\n'); end >= 0; end = text.indexOf('\n\n')) {
      const event = /^event: (\S+)\ndata: (.*)$/.exec(text.slice(0, end));
      text = text.slice(end + 2);
      if (event) onEvent(event[1], JSON.parse(event[2]));
    }
  }
}

/** A new random number for a message. Sending the same one again never doubles the message. */
export function newNonce() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
