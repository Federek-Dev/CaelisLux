import { execFile, spawnSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KINDS, NEWS_LIMITS, readNews } from '../app/lib/news.mjs';
import { UPDATE_KEYS } from '../app/lib/update-key.mjs';
import { LIST_NAME, MOST_LIST, RELEASES, UpdateError, loadList, readList } from '../app/lib/updates.mjs';
import { isNewer } from '../shared/version.mjs';
import { appTag, newsFolder } from './releases.mjs';
import { KEY_FILE, SigningError, askPassword, openKey, signList } from './signing.mjs';

/**
 * Sends a message to everyone who uses CaelisLux, see "Messages from us" in SECURITY.md. Only the owner runs this:
 *
 *   node tools/news.mjs     opens a page for writing, where the window looks the way everyone will see it. Then it asks for
 *                           the password here, signs the message, and puts it into the newest release on GitHub.
 *
 * The messages are in updates.json, the signed list that every app reads anyway. Only they change in it: it's the list from
 * GitHub, and what it says about versions stays exactly as it is. The page is only on this PC (127.0.0.1) and never gets the password.
 */

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const FIRST = '1.0.1'; // the first version that can show messages
const DAY = 24 * 60 * 60 * 1000;
export const DAYS = [1, 3, 7, 30];
const MOST_BODY = 64 * 1024;

// ---- The message and the list ----

/** What was written, as a message, or an error that says what's missing. */
export function makeMessage(draft, now = Date.now()) {
  const [title, text] = ['title', 'text'].map((name) => (typeof draft?.[name] === 'string' ? draft[name].trim() : ''));
  if (!title) throw new SigningError('The title is missing.');
  if (!text) throw new SigningError('The message is empty.');
  if (!KINDS.includes(draft.kind) || !DAYS.includes(draft.days)) throw new SigningError('This message isn’t complete.');
  const message = { id: now, kind: draft.kind, title, text, until: now + draft.days * DAY };
  if (!readNews([message], now).length) throw new SigningError(`A title has at most ${NEWS_LIMITS.title} characters, and a text ${NEWS_LIMITS.text}.`);
  return message;
}

/** The list from GitHub with other messages, signed again. Older messages give way when there isn't room for all. */
export function replaceNews(bytes, news, privateKey, keys = UPDATE_KEYS) {
  readList(bytes, keys);
  const list = JSON.parse(JSON.parse(bytes).list); // as it is, also with what a later version has added
  for (let kept = news.slice(0, NEWS_LIMITS.count); ; kept = kept.slice(0, -1)) {
    const signed = signList({ ...list, news: kept }, privateKey);
    if (signed.length <= MOST_LIST) { readList(signed, keys); return signed; }
    if (kept.length < 2) throw new SigningError('This message is too long. Make it a bit shorter.');
  }
}

/** `choice`: { send: draft } or { remove: id }. Gives the new messages. */
export function applyChoice(news, choice, now = Date.now()) {
  if (choice.send) return [makeMessage(choice.send, now), ...news];
  return news.filter(({ id }) => id !== choice.remove);
}

// ---- The page for writing ----

const TYPES = { html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', mjs: 'text/javascript; charset=utf-8', png: 'image/png' };
const PAGES = { '/': 'tools/news/index.html', '/editor.mjs': 'tools/news/editor.mjs', '/editor.css': 'tools/news/editor.css',
  ...Object.fromEntries(['styles.css', 'lux.css', 'dom.mjs', 'links.mjs', 'rich-text.mjs', 'news-card.mjs', 'icon.png'].map((name) => [`/${name}`, `app/public/${name}`])) };
const HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" };

/**
 * Opens the page on 127.0.0.1. Gives { url, chosen(), tell(result), close() }: chosen() waits for the next choice, see
 * applyChoice(), and tell({ done } or { problem }) shows on the page what became of it. `keep(draft)` hears of every change.
 */
export async function startEditor({ news, version, draft = null, keep = () => {} }) {
  const key = randomBytes(24).toString('hex');
  const files = new Map();
  for (const [address, file] of Object.entries(PAGES)) files.set(address, { type: TYPES[file.split('.').pop()], content: await readFile(path.join(ROOT, file)) });
  // The window uses the app's own symbols.
  const sprite = /<svg class="icon-sprite"[^]*?<\/svg>/.exec(await readFile(path.join(ROOT, 'app/public/index.html'), 'utf8'))[0];
  files.get('/').content = files.get('/').content.toString('utf8').replace('<!-- symbols -->', sprite);
  let [choose, answer] = [null, null];
  let waiting = []; // choices that nobody has asked for yet
  const hasKey = (given) => typeof given === 'string' && given.length === key.length && timingSafeEqual(Buffer.from(given), Buffer.from(key));

  async function read(request) {
    let text = '';
    for await (const chunk of request.setEncoding('utf8')) if ((text += chunk).length > MOST_BODY) throw new SigningError('This is too long.');
    return JSON.parse(text);
  }
  const routes = {
    'GET /state': () => ({ news, version, draft, first: FIRST, ready: !isNewer(FIRST, version), days: DAYS, limits: NEWS_LIMITS }),
    'POST /draft': async (request) => { keep(await read(request)); return {}; },
    /** Answers once the message is out, or when that didn't work. */
    async 'POST /choose'(request) {
      const { send, remove } = await read(request);
      const choice = send ? { send } : { remove: news.find(({ id }) => id === remove)?.id };
      if (send) makeMessage(send);
      else if (!choice.remove) throw new SigningError('This message isn’t there any more.');
      const result = new Promise((resolve) => { answer = resolve; });
      if (choose) choose(choice);
      else waiting.push(choice);
      choose = null;
      return result;
    },
  };
  const server = http.createServer(async (request, response) => {
    const reply = (status, type, content) => response.writeHead(status, { ...HEADERS, 'Content-Type': type }).end(content);
    const json = (status, value) => reply(status, 'application/json', JSON.stringify(value));
    if (request.headers.host !== `127.0.0.1:${server.address().port}`) return reply(403, 'text/plain', '');
    const file = request.method === 'GET' && files.get(request.url);
    if (file) return reply(200, file.type, file.content);
    const route = Object.hasOwn(routes, `${request.method} ${request.url}`) ? routes[`${request.method} ${request.url}`] : null;
    if (!route) return reply(404, 'text/plain', '');
    if (!hasKey(request.headers['x-key'])) return reply(403, 'text/plain', '');
    try { return json(200, await route(request)); } catch (error) { return json(400, { problem: error instanceof SigningError ? error.message : 'This didn’t work.' }); }
  });
  server.requestTimeout = 0; // someone may take a while to find their password
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    url: `http://127.0.0.1:${server.address().port}/#${key}`,
    chosen: () => (waiting.length ? Promise.resolve(waiting.shift()) : new Promise((resolve) => { choose = resolve; })),
    tell(result) { if (result.news) news = result.news; answer?.(result); answer = null; },
    close() { server.close(); server.closeAllConnections(); },
  };
}

// ---- GitHub ----

/** GitHub's own program, which is signed in as the owner. */
function findGh() {
  const places = ['gh', path.join(homedir(), 'tools', 'gh', 'bin', 'gh.exe'), path.join(process.env.ProgramFiles ?? '', 'GitHub CLI', 'gh.exe')];
  return places.find((place) => spawnSync(place, ['--version'], { windowsHide: true }).status === 0) ?? null;
}
/** Replaces updates.json in a release. */
function upload(file, version) {
  const gh = findGh();
  if (!gh) throw new SigningError(`GitHub’s program “gh” is missing. Put this file into the release ${appTag(version)} yourself, in place of the old one:\n${file}`);
  const { status, stderr } = spawnSync(gh, ['release', 'upload', appTag(version), file, '--clobber', '--repo', new URL(RELEASES).pathname.split('/').slice(1, 3).join('/')], { encoding: 'utf8', windowsHide: true });
  if (status !== 0) throw new SigningError(`GitHub didn’t take it: ${stderr?.trim() || 'no reason given'}`);
}

/**
 * Puts a list into its release and looks whether everyone gets it now. The file stays in releases/news: GitHub has none for
 * a moment while it's replaced, so if something goes wrong right then, the next try has it. Gives false if GitHub still shows the old one.
 */
export async function publish(signed, { releases, keys = UPDATE_KEYS, fetchFn = fetch, put = upload, tries = 8, pause = 3000 }) {
  const { version } = readList(signed, keys).app;
  const file = path.join(releases, newsFolder, LIST_NAME);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, signed);
  for (let left = 2; ; left--) try { put(file, version); break; } catch (error) { if (!left) throw error; }
  if (existsSync(path.join(releases, version))) copyFileSync(file, path.join(releases, version, LIST_NAME));
  for (let left = tries; left > 0; left--) {
    const there = await loadList({ fetchFn, signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (there?.equals(signed)) return true;
    await new Promise((resolve) => { setTimeout(resolve, pause); });
  }
  return false;
}

/** The list on GitHub, or the one that didn't get there completely the last time: { bytes, missing }. */
export async function findList({ releases, keys = UPDATE_KEYS, fetchFn = fetch }) {
  try { return { bytes: await loadList({ fetchFn, signal: AbortSignal.timeout(20_000) }), missing: false }; } catch (error) {
    const file = path.join(releases, newsFolder, LIST_NAME);
    if (!(error instanceof UpdateError)) throw new SigningError('GitHub can’t be reached at the moment. Check your Internet connection.');
    if (!existsSync(file)) throw new SigningError(error.message);
    const bytes = readFileSync(file);
    readList(bytes, keys);
    return { bytes, missing: true };
  }
}

// ---- The whole way ----

async function main() {
  if (!UPDATE_KEYS.length || !existsSync(KEY_FILE)) throw new SigningError(`The key is missing: ${KEY_FILE}\nWithout it, nobody can send messages.`);
  const releases = path.join(ROOT, 'releases');
  const draftFile = path.join(releases, newsFolder, 'draft.json');
  console.log('Asking GitHub what is there already…');
  const { bytes, missing } = await findList({ releases });
  if (missing) {
    console.log('The last time, GitHub didn’t get everything. Trying that again first…');
    await publish(bytes, { releases });
  }
  const live = readList(bytes);
  let draft = null;
  try { draft = JSON.parse(readFileSync(draftFile, 'utf8')); } catch { /* there is none */ }
  mkdirSync(path.dirname(draftFile), { recursive: true });
  const editor = await startEditor({ news: live.news, version: live.app.version, draft, keep: (value) => writeFileSync(draftFile, JSON.stringify(value)) });
  console.log(`\nWrite your message in the browser: ${editor.url}\nKeep this window open. You type your password here at the end. To stop without sending anything, just close it.\n`);
  execFile(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'start', '', editor.url], { windowsHide: true }, () => {});
  for (;;) {
    const choice = await editor.chosen();
    try {
      const { bytes: now } = await findList({ releases }); // it may have changed while someone was writing
      const { app, news } = readList(now);
      if (isNewer(FIRST, app.version)) throw new SigningError(`Everyone still has CaelisLux ${app.version}, and only ${FIRST} and later show messages. Publish that first. Your message is kept.`);
      const next = applyChoice(news, choice);
      console.log(choice.send ? `This goes to everyone who uses CaelisLux:\n\n  ${next[0].title}\n\n${next[0].text.replace(/^/gm, '  ')}\n` : `This takes back: ${news.find(({ id }) => id === choice.remove)?.title}\nWhoever has read it already has seen it, of course.\n`);
      const signed = replaceNews(now, next, openKey(readFileSync(KEY_FILE, 'utf8'), await askPassword('Your password: ')));
      console.log('Sending it…');
      const there = await publish(signed, { releases });
      if (choice.send) rmSync(draftFile, { force: true });
      editor.tell({ done: `${choice.send ? 'It’s on its way. Everyone who has CaelisLux open gets it within three hours, and the others when they start it.' : 'It’s taken back.'}${there ? '' : ' GitHub still shows the old list, but that only takes a few minutes.'}`, news: readList(signed).news });
      console.log('Done. You can close this window, or write another one.\n');
    } catch (error) {
      const problem = error instanceof SigningError || error instanceof UpdateError ? error.message : 'Something went wrong. Nothing was sent.';
      if (!(error instanceof SigningError || error instanceof UpdateError)) console.error(error);
      console.log(`\n${problem}\n`);
      editor.tell({ problem });
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); } catch (error) {
    console.error(error instanceof SigningError || error instanceof UpdateError ? `\n${error.message}` : error);
    process.exitCode = 1;
  }
}
