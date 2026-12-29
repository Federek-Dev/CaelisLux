import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { areWords, readRules } from '../shared/access.mjs';
import { fromBase64Url } from '../shared/crypto.mjs';
import { FILE_LIMITS, PICTURE_LIMITS, isFileId } from '../shared/files.mjs';
import { newSecrets } from '../shared/identity.mjs';
import { BackupError } from '../node/backup.mjs';
import { BlockError, createBlocks } from './lib/blocks.mjs';
import { NameError } from '../node/names.mjs';
import { LinkError, parseAddress } from '../shared/link.mjs';
import { acceptWebSocket } from '../node/websocket.mjs';
import { SCREEN_LIMITS, UPLOADS, isScreenPiece } from '../shared/screen.mjs';
import { VOICE_LIMITS, isPiece } from '../shared/voice.mjs';
import { FRIENDS, RefusedError } from '../shared/protocol.mjs';
import { SessionError } from '../shared/session.mjs';
import { ACTIONS, TALK, forHelper, isSame, problemWith, readShortcuts } from '../shared/shortcuts.mjs';
import { isStatus } from '../shared/status.mjs';
import { createBackups, suggestPassword } from './lib/backup.mjs';
import { CallError, createCalls } from './lib/calls.mjs';
import { createFriends, FriendError } from './lib/friends/friends.mjs';
import { CodeError } from './lib/friends/keys.mjs';
import { MailboxError } from './lib/friends/mailboxes.mjs';
import { createRequests } from './lib/friends/requests.mjs';
import { ChatStoreError } from './lib/friends/store.mjs';
import { FileError, createFileCache, defaultDownloads, saveFile, showInFolder, shownAs, withoutHiddenData } from './lib/files.mjs';
import { FirewallError } from './lib/firewall.mjs';
import { createHold } from './lib/hold.mjs';
import { HostError, createHosting } from './lib/hosting.mjs';
import { createPeeks } from './lib/peeks.mjs';
import { createLook } from './lib/look.mjs';
import { createProfile } from './lib/profile.mjs';
import { createServerBook } from './lib/servers.mjs';
import { VaultError, createVault } from './lib/vault.mjs';
import { createVoice } from './lib/voice.mjs';
import { MOST_SITES, cleanSites, isSite } from './public/links.mjs';
import { newcomer, readNews, readSeen } from './lib/news.mjs';
import { UpdateError, createUpdates } from './lib/updates.mjs';
import { LOOK_LIMITS, THEMES, packTheme } from './public/look.mjs';

/**
 * The app's local part. It holds your keys and the connections to your servers. The page only talks to this, on
 * 127.0.0.1, and never sees a key. The checks here come from an earlier app: other websites, other programs' pages and
 * other tabs can't use it.
 */

const PUBLIC = new URL('./public/', import.meta.url);
const TYPES = { html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', mjs: 'text/javascript; charset=utf-8', wav: 'audio/wav', mp3: 'audio/mpeg', png: 'image/png', wasm: 'application/wasm' };
// Every file the page may load. A new file in public/ returns nothing until it is listed here.
const FILES = ['index.html', 'styles.css', 'lux.css', 'main.mjs', 'api.mjs', 'dom.mjs', 'sky.mjs', 'sounds.mjs', 'messages.mjs', 'search-panel.mjs', 'links.mjs', 'trusted.mjs', 'words.mjs', 'updates.mjs', 'news.mjs', 'news-card.mjs', 'rich-text.mjs', 'whats-new.mjs', 'invites.mjs', 'dialogs.mjs', 'place-panel.mjs', 'menu.mjs', 'settings.mjs',
  'attachments.mjs', 'voice-details.mjs', 'composer.mjs', 'people.mjs', 'rights.mjs', 'roles.mjs', 'roles-panel.mjs', 'arrange.mjs', 'channels.mjs', 'dragging.mjs', 'pictures.mjs', 'server-picture.mjs', 'server-panel.mjs', 'server-menu.mjs', 'muting.mjs', 'blocking.mjs', 'status.mjs', 'gif.mjs', 'voice.mjs', 'calls.mjs', 'volume.mjs', 'voice-room.mjs', 'voice-settings.mjs', 'shortcuts.mjs', 'screens.mjs', 'screen-parts.mjs', 'screen-out.mjs', 'screen-in.mjs', 'sound.mjs', 'sound-parts.mjs', 'sound-filter.mjs', 'rnnoise.wasm', 'sound-worker.mjs', 'sound-worklet.mjs', 'columns.mjs', 'profile.mjs', 'viewer.mjs', 'names.mjs', 'friends.mjs', 'home.mjs', 'hosting.mjs', 'backup.mjs', 'notices.mjs', 'warnings.mjs', 'look.mjs', 'themes.mjs', 'fonts.mjs',
  'sound-message.wav', 'sound-notification.mp3', 'sound-connected.wav', 'sound-join.wav', 'sound-leave.wav', 'sound-left.wav', 'sound-muted.wav', 'sound-unmuted.wav', 'sound-deafened.wav', 'sound-undeafened.wav', 'sound-shared.wav', 'sound-unshared.wav', 'sound-ringing.wav', 'sound-calling.wav', 'icon.png'];
// The page checks names and lengths with the same rules as the server.
const SHARED = ['text.mjs', 'files.mjs', 'search.mjs', 'access.mjs', 'version.mjs', 'voice.mjs', 'screen.mjs', 'shortcuts.mjs', 'link.mjs', 'protocol.mjs', 'crypto.mjs'];

const LINE_MS = 15_000; // until the page has to be on the line for a voice channel. It opens the speakers before
const MAX_BODY = 64 * 1024;
const MAX_STALLED = 4 * 1024 * 1024;
const LONGEST_MUTE = 366 * 24 * 60 * 60 * 1000;
const RESTORE_PIECE = 8 * 1024 * 1024;
const HEADERS = {
  'Cache-Control': 'no-store, max-age=0',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(self), geolocation=(), payment=(), usb=()',
};

// Only the thread for sound may run RNNoise, never the page.
const POLICY = 'Content-Security-Policy';
const OWN_HEADERS = { 'sound-worker.mjs': { [POLICY]: HEADERS[POLICY].replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'") } };

class RequestError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const matches = (value, secret) => typeof value === 'string' && value.length === secret.length && timingSafeEqual(Buffer.from(value), Buffer.from(secret));

async function readBytes(request, type, most) {
  if (request.headers['content-type'] !== type) throw new RequestError(`Expected ${type}.`, 415);
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > most) throw new RequestError('This is too much at once.', 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readBody(request) {
  const bytes = await readBytes(request, 'application/json', MAX_BODY);
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* falls through */ }
  throw new RequestError('Expected a JSON object.');
}

/** Settings that are on or off, all on at first. `clean`: take hidden data out of pictures and videos. `requests`: members of your servers may ask to be your friend. `mailboxHint` and `backupHint`: the home page still tells you about mailboxes and backups. `updates`: ask GitHub for new versions. */
const SWITCHES = ['sounds', 'typing', 'clean', 'requests', 'mailboxHint', 'backupHint', 'updates'];
/** And those that are off at first. `autoUpdate`: new versions are installed without a question. */
const EXTRAS = ['autoUpdate'];
/** How wide the channels and the members are, in pixels. Null is the usual width. The page knows the limits. */
const readWidths = (widths) => Object.fromEntries(['channels', 'members'].map((name) => [name, Number.isInteger(widths?.[name]) && widths[name] >= 100 && widths[name] <= 1000 ? widths[name] : null]));

const isBetween = (value, least, most) => Number.isInteger(value) && value >= least && value <= most;
const readLabel = (value) => (typeof value === 'string' && value.length > 0 && value.length <= 300 ? value : null);
/**
 * How you talk and hear. The microphone and the speakers are kept by their names, because their numbers are others after every
 * start. Null: the ones that Windows uses. The volumes are in percent. `gate`: how loud something has to be to be sent, in
 * decibels, or null to find it out all the time. `echo`: whether it's taken out. `noise`: how that is done, see NOISE. Until
 * 0.25.0, it was true or false. `boost`: whether quiet speech gets louder. `louder`: whether you can turn others up to 400%
 * instead of 200%. `screen`: how a screen of yours is shown, by its height and the pictures per second, and whether the sound
 * of your PC is sent along. `place` in it: where the small picture of someone else's lies on the page, or null for its corner.
 */
const NOISE = ['strong', 'light', 'off']; // by RNNoise, by the browser engine, or not at all
const readPlace = (value) => ([value?.x, value?.y].every((at) => Number.isFinite(at) && at >= 0 && at <= 1) ? { x: value.x, y: value.y } : null);
const readScreen = (value) => ({ height: value?.height === 720 ? 720 : 1080, rate: [15, 30, 60].includes(value?.rate) ? value.rate : 30, sound: value?.sound === true, place: readPlace(value?.place) });
const readVoice = (value) => ({ input: readLabel(value?.input), output: readLabel(value?.output),
  ...Object.fromEntries(['inputVolume', 'outputVolume'].map((name) => [name, isBetween(value?.[name], 0, 200) ? value[name] : 100])),
  gate: isBetween(value?.gate, -80, -10) ? value.gate : null, echo: value?.echo !== false, noise: NOISE.includes(value?.noise) ? value.noise : value?.noise === false ? 'off' : 'strong', boost: value?.boost !== false, louder: value?.louder === true, deafScreens: value?.deafScreens === true, screen: readScreen(value?.screen) });

/** Checks what came out of the account file, so a file from a later version or a mistake can't confuse the app. */
function readAccount(data) {
  if (!fromBase64Url(data?.secrets?.account, 32) || !fromBase64Url(data.secrets.device, 32)) throw new VaultError('Your account file is damaged and can’t be opened.', 'damaged');
  const servers = (Array.isArray(data.servers) ? data.servers : []).filter((entry) => fromBase64Url(entry?.id, 32) && Array.isArray(entry.addresses) &&
    entry.addresses.length && entry.addresses.every((address) => parseAddress(address)));
  // Unknown fields are kept: a later version may have written them. The name used to stand outside of the profile.
  const { name, ...rest } = data;
  const profile = { ...typeof name === 'string' ? { name } : {}, ...data.profile && typeof data.profile === 'object' ? data.profile : {} };
  // Whoever starts CaelisLux is back.
  const status = isStatus(data.status) && data.status !== 'away' ? data.status : 'online';
  return { ...rest, status, news: readSeen(data.news), ...Object.fromEntries([...SWITCHES.map((name) => [name, data[name] !== false]), ...EXTRAS.map((name) => [name, data[name] === true])]), widths: readWidths(data.widths), voice: readVoice(data.voice), shortcuts: readShortcuts(data.shortcuts), trusted: cleanSites(data.trusted), profile, servers };
}

/**
 * Without a vault (tests), everything stays in memory. `port: 0` takes any free port. `desktop` is there when the page is
 * shown in the window of the desktop app, see desktop/backend.mjs. `friends`: { folder, tor } for private chats. Without it, there are none.
 * `look`: the folder for your themes and fonts. `hosting`: { folder } for a server of your own on this PC. Without it, there can't be one.
 * `updates`: { folder } for the installed app, which can update itself. Without it, it never asks for a new version.
 * `data`: the folder that all of these are in. Without it, there are no backups.
 */
export async function createApp({ port = 0, version = '0.0.0', desktop = null, vault = createVault(), book: bookOptions = {}, voice: voiceOptions = {}, friends: friendOptions = null, hosting: hostingOptions = null, updates: updateOptions = null, look: lookFolder = null, data: dataFolder = null, downloads = defaultDownloads(), show = showInFolder, heartbeatMs = 2000, saveAgainMs = 60_000 } = {}) {
  const token = randomBytes(32).toString('hex');
  // Pictures and videos are loaded by the browser itself, which can't add the token as a header. They have their own
  // one in the address, which opens nothing else.
  const mediaToken = randomBytes(32).toString('hex');
  const assets = new Map();
  for (const [folder, names, prefix] of [[PUBLIC, FILES, '/'], [new URL('../shared/', import.meta.url), SHARED, '/shared/']]) {
    await Promise.all(names.map(async (name) => {
      const content = await readFile(new URL(name, folder));
      assets.set(prefix + name, { headers: OWN_HEADERS[name], type: TYPES[name.split('.').pop()], content: name === 'index.html' ? content.toString('utf8').replace('__LOCAL_TOKEN__', token).replace('__APP_MODE__', desktop ? 'desktop-app' : 'browser-app') : content });
    }));
  }
  assets.set('/', assets.get('/index.html'));

  let page = null; // the one tab that is open: { id, response, timer }
  let account = null;
  let book = null;
  let friends = null;
  let requests = null; // from and to members of your servers who want to be friends
  let blocks = null; // the people you've blocked
  let hosting = null; // the server that runs on this PC
  let profile = null;
  let voice = null; // the voice channel or the call you're in
  let calls = null; // with friends
  let peeks = null; // at invites
  let ringing = false; // a friend is calling, as the window knows it
  let talking = false; // the same for a voice channel or a call
  let sharing = false; // the same for your screen
  const lines = new Map(); // the page's own connections, for 'voice', 'share' and 'watch': { key, connection }
  const openLook = () => createLook({ folder: lookFolder, tellWindow: (colors) => desktop?.colors?.(colors) });
  let look = await openLook();
  const backups = dataFolder && createBackups({ folder: dataFolder, vault, version, places: { look: lookFolder, chats: friendOptions?.folder ?? null, server: hostingOptions?.folder ?? null },
    check(stored) { const checked = readAccount(stored); createProfile(checked.profile); return checked; } });
  let messages = []; // to everyone, see lib/news.mjs
  const news = () => ({ version: account ? account.news.version : version, message: account?.news.message ?? null, messages: readNews(messages) });
  function receiveNews(list) {
    messages = list;
    if (!account) return;
    if (account.news.message === null) {
      account.news.message = list[0]?.id ?? 0;
      save().catch(() => {});
    }
    tellPage('news', news());
  }
  const updates = updateOptions && createUpdates({ version, onNews: receiveNews, onChange: (changed) => tellPage('update', changed), isBusy: () => talking, ...updateOptions });
  const useUpdates = () => updates?.set({ look: account?.updates === true, auto: account?.autoUpdate === true });
  const cache = createFileCache();
  const saved = new Map(); // number -> path of a file saved since the start
  let problem = null;
  let closing = false;

  function tellPage(kind, value) {
    if (!page) return;
    if (page.response.writableLength > MAX_STALLED) return page.response.destroy(); // a page that doesn't read any more
    page.response.write(`event: ${kind}\ndata: ${JSON.stringify(value)}\n\n`);
  }
  const state = () => ({ version, ready: Boolean(book) || Boolean(problem), problem, blocked: blocks?.list() ?? [],
    ...Object.fromEntries([...SWITCHES.map((name) => [name, account?.[name] ?? true]), ...EXTRAS.map((name) => [name, account?.[name] === true])]), update: updates?.snapshot() ?? null, news: news(), background: account?.background === true, status: account?.status ?? 'online', unsaved, widths: readWidths(account?.widths), voice: readVoice(account?.voice), shortcuts: account?.shortcuts ?? {}, trusted: account?.trusted ?? [], talk: voice?.snapshot() ?? null, call: calls?.snapshot() ?? null, profile: profile?.snapshot() ?? null, media: `/media/${mediaToken}/`, look: look.snapshot(), servers: book?.snapshot() ?? [], friends: friends?.snapshot() ?? null, asking: requests?.snapshot() ?? [], hosting: hosting?.snapshot() ?? null, backup: backups ? { at: Number.isSafeInteger(account?.backedUp) ? account.backedUp : null } : null });
  function onServerNews(kind, value) {
    if (kind === 'friend') return requests?.receive(value);
    if (kind === 'server' || kind === 'removed') requests?.watch(value);
    if (kind === 'server') friends?.serverChanged(value);
    if (kind === 'removed' && voice?.through === value.server) voice.leave();
    if (kind === 'knock' && account.status !== 'busy') {
      const { muted = null } = book.get(value.server).entry;
      if (muted !== true && !(muted > Date.now())) desktop?.knock?.();
    }
    tellPage(kind, value);
  }
  let unsaved = null; // why the account file couldn't be saved the last time
  let saveAgain = null;
  /** Whoever changes something hears of an error here. The page also gets a warning, because later changes would be lost too. */
  async function save() {
    clearTimeout(saveAgain);
    if (!account) return; // something that ends while another account takes over
    try { await vault.save(account); } catch (error) {
      if (!closing) {
        saveAgain = setTimeout(() => { if (account) save().catch(() => {}); }, saveAgainMs);
        saveAgain.unref();
      }
      if (unsaved !== error.message) tellPage('unsaved', unsaved = error.message);
      throw error;
    }
    if (unsaved) tellPage('unsaved', unsaved = null);
  }
  /** Whoever has decided about mailboxes knows that they exist. */
  async function knowsMailboxes() {
    if (!account.mailboxHint) return;
    account.mailboxHint = false;
    tellPage('hint', false);
    await save().catch(() => {}); // then it's shown once more after the next start
  }
  /** The window has to know whether it may only hide. As long as nobody has decided (null), it asks. */
  const tellWindow = () => {
    desktop?.background(!account ? false : typeof account.background === 'boolean' ? account.background : null);
    void keepKeys(account?.shortcuts);
  };
  /** The window gets the keys that Windows tells about, and gives those that another program has. The helper takes care of the others, see below. */
  const keepKeys = async (shortcuts = {}) => await desktop?.shortcuts?.(Object.fromEntries(Object.entries(shortcuts).filter(([action, keys]) => forHelper(action, keys) === null))) ?? [];
  const hold = desktop?.holder ? createHold({ ...desktop.holder, onChange: (on) => tellPage('hold', { on }), onPress: (action) => tellPage('shortcut', { action }), onLost: () => tellPage('hold', { on: false, lost: true }) }) : null;
  let choosing = false; // new keys
  const watchKey = () => hold?.set(talking && !choosing ? account?.shortcuts : {});

  function setChoosing(on) {
    choosing = on;
    desktop?.recording?.(on);
    watchKey();
  }

  /** Your servers, for a mailbox on one of them. */
  const places = {
    find(server) {
      try {
        const { entry, mailboxes } = book.get(server);
        return entry.deleted ? null : { name: entry.name, addresses: entry.addresses, offers: mailboxes };
      } catch { return null; }
    },
    ticket: async (server) => (await book.get(server).ask('mailbox.ticket')).ticket,
  };

  async function openAccount() {
    problem = null;
    unsaved = null;
    clearTimeout(saveAgain);
    try {
      if (await backups?.finish()) look = await openLook();
      const stored = await vault.open();
      account = readAccount(stored ?? { format: 1, secrets: newSecrets(), servers: [], news: newcomer(version) });
      profile = createProfile(account.profile);
      // The keys are saved before any server learns them. Otherwise a crash could lock you out of it.
      if (!stored) await vault.save(account);
      blocks = createBlocks({ account, save, onChange() { tellPage('blocked', blocks.list()); friends?.refresh(); } });
      if (!closing) book = createServerBook({ data: account, save, onEvent: onServerNews, app: version, profile, blocked: blocks, can: friendOptions?.tor ? [FRIENDS] : [], ...bookOptions });
      if (book) voice = createVoice({ book, app: version, onChange: onTalk, onSound: (data) => toPage('voice', data, VOICE_LIMITS.behind), onNeed: (news) => toPage('share', JSON.stringify(news)), onPiece: (data) => toPage('watch', data, SCREEN_LIMITS.bytesBurst), ...voiceOptions });
      if (book && friendOptions) friends = createFriends({ account, save, onEvent: tellPage, app: version, profile, places, blocked: blocks.byAddress,
        onAsk(friend) { tellPage('again', { friend }); if (account.status !== 'busy') desktop?.request(); },
        calls: { hear: (friend, message) => calls?.hear(friend, message), parted: (friend, over) => calls?.parted(friend, over) }, ...friendOptions });
      if (friends) peeks = createPeeks({ knows: (id) => book.has(id), through: friends.through, torRuns: friends.torRuns, hidden: () => account.status === 'hidden', app: version, onNews: (news) => tellPage('peek', news), ...friendOptions.peeks });
      if (friends) calls = createCalls({ book, friends, voice, isQuiet: () => account.status === 'busy', onChange: onCall, times: friendOptions.callTimes });
      if (book && hostingOptions) hosting = createHosting({ account, save, book, onChange: (news) => tellPage('hosting', news), through: friendOptions?.tor ? friends.through : null, ...hostingOptions });
      if (friends) requests = createRequests({ account, save, blocked: blocks.has, times: friendOptions.requestTimes, server: (name) => book.get(name), friends, allowed: (name) => account.requests && book.get(name).takesRequests, onEvent: tellPage, onRequest({ server, member }) { tellPage('request', { server, member }); if (account.status !== 'busy') desktop?.request(); } });
    } catch (error) {
      const known = error instanceof VaultError || error instanceof BackupError;
      if (!known) console.error(error);
      account = null;
      profile = null;
      problem = { message: known ? error.message : 'CaelisLux couldn’t open your account.', startOver: ['damaged', 'locked'].includes(error.code) };
    }
    tellWindow();
    useUpdates();
    tellPage('state', state());
  }
  /** Ends everything that uses the account, so it can be opened again. */
  async function closeAccount() {
    clearTimeout(saveAgain);
    const parts = [friends, hosting];
    peeks?.stop();
    peeks = null;
    calls?.drop();
    calls = null;
    voice?.leave();
    voice = null;
    requests?.close();
    book?.close();
    book = null; // nothing new starts
    await Promise.all(parts.map((part) => part?.close()));
    requests = friends = hosting = blocks = null;
    await vault.settled();
  }

  const id = (value) => (Number.isSafeInteger(value) && value > 0 ? value : (() => { throw new RequestError('This number isn’t valid.'); })());
  const text = (value) => (typeof value === 'string' ? value : (() => { throw new RequestError('Text is missing.'); })());
  const list = (value) => (Array.isArray(value) ? value : (() => { throw new RequestError('This list isn’t valid.'); })());
  const fileId = (value) => (isFileId(value) ? value : (() => { throw new RequestError('This file isn’t valid.'); })());
  /** A server, or the private chats, which can do the same with messages and files. */
  const place = (name) => (friends && name === 'friends' ? friends : book.get(text(name)));
  /** Who can do what in a channel or category, see shared/access.mjs. */
  const rulesOf = (value) => readRules(value) ?? (() => { throw new RequestError('These permissions aren’t valid.'); })();
  /** Where a channel is, and who can do what there. Only what the page gives goes on, because older servers don't know it. */
  const placeOf = ({ category, rules }) => ({ ...category !== undefined && { category: category === null ? null : id(category) }, ...rules !== undefined && { rules: rulesOf(rules) } });
  /** What is allowed on a whole server. The page gives it only for servers that know it. */
  const wordsOf = (value) => (areWords(value) ? value : (() => { throw new RequestError('These permissions aren’t valid.'); })());
  const roleOf = ({ name, color, apart, manages, can, powers }) => ({ name: text(name), color: color === null ? null : text(color), apart: apart === true, manages: manages === true, ...can !== undefined && { can: wordsOf(can) }, ...powers !== undefined && { powers: wordsOf(powers) } });
  const categoryOf = ({ name, rules }) => ({ name: text(name), ...rules !== undefined && { rules: rulesOf(rules) } });
  /** Asks a server for something that has no answer worth passing on. */
  const tell = (server, op, data) => place(server).ask(op, data).then(() => ({}));
  const withFriends = () => friends ?? (() => { throw new RequestError('This CaelisLux has no private chats.', 404); })();

  const withDesktop = () => (desktop?.sources ? desktop : (() => { throw new RequestError('Your browser asks for this itself.', 404); })());
  const withCalls = () => withFriends() && calls;
  const withVoice = () => voice ?? (() => { throw new RequestError('Your account isn’t open yet.', 409); })();
  const withUpdates = () => updates ?? (() => { throw new RequestError('This CaelisLux can’t update itself.', 404); })();
  const withRequests = () => withFriends() && requests;
  const withBackups = () => backups ?? (() => { throw new RequestError('This CaelisLux can’t make backups.', 404); })();
  const withHosting = () => hosting ?? (() => { throw new RequestError('This CaelisLux can’t host a server.', 404); })();

  /** Shows on the page how far a file is, but not more often than the eye can follow. */
  function progress(key) {
    let last = 0;
    return (done, total) => {
      if (done < total && Date.now() - last < 100) return;
      last = Date.now();
      tellPage('progress', { key, done, total });
    };
  }

  /** The bytes of a file from a server, or of your own profile pictures (`server` is "me"). */
  async function loadFile(server, file, onProgress) {
    if (server === 'me') return profile?.bytes(file) ?? (() => { throw new RefusedError('file-unknown'); })();
    const link = place(server);
    const bytes = await cache.get(file, () => link.download(file, { onProgress }));
    if (link !== friends) link.keepPicture(file, bytes);
    return bytes;
  }

  /** Runs saveFile() and remembers the result, so the page can show it in its folder. */
  async function keepDownload(run) {
    let target;
    try { target = await run(); } catch (error) {
      if (error instanceof FileError || !error.code) throw error; // others with a code come from the drive
      throw new FileError('The file couldn’t be saved. Is the drive full or write-protected?');
    }
    const number = saved.size + 1;
    saved.set(number, target);
    return { saved: number, name: path.basename(target), folder: downloads };
  }

  const actions = {
    /** Usually without a username: then it's the one from your profile. */
    join: ({ link, username = null }) => book.join(text(link), username === null ? null : text(username)),
    leave: ({ server }) => book.leave(text(server)),
    forget: ({ server }) => book.forget(text(server)),
    /** Tries one server at once and tells whether that worked, or starts trying all that are offline. */
    async retry({ server }) {
      if (server !== undefined) return { online: await book.get(text(server)).retry() };
      book.retryAll();
      friends?.retryAll();
      return {};
    },
    open: ({ server, channel }) => place(server).open(id(channel)),
    older: ({ server, channel, before }) => place(server).older(id(channel), id(before)),
    around: ({ server, channel, message }) => place(server).around(id(channel), id(message)),
    newer: ({ server, channel, after }) => place(server).newer(id(channel), id(after)),
    /** Looks for words in one channel or chat, or in all of them (null). `before`: the `next` from the page of results before. */
    search: ({ server, words, channel = null, before = null }) => place(server).search(text(words), { channel: channel === null ? null : id(channel), before: before === null ? null : id(before) }),
    send: ({ server, channel, nonce, text: message, files = [], reply = null }) => place(server).send(id(channel), text(nonce), text(message),
      { files: list(files).map((file) => ({ upload: id(file?.upload), name: text(file?.name) })), reply: reply === null ? null : id(reply) }),
    'message/edit': ({ server, channel, message, text: words }) => place(server).edit(id(channel), id(message), text(words)),
    'message/delete': ({ server, channel, message }) => place(server).remove(id(channel), id(message)),
    typing: ({ server, channel }) => (account.typing && account.status !== 'hidden' && place(server).showsTyping !== false ? tell(server, 'typing', { channel: id(channel) }) : {}),
    read: ({ server, channel, message }) => place(server).read(id(channel), id(message)),
    /** Your name on one server only. null: the one from your profile again. */
    rename: ({ server, name }) => book.get(text(server)).rename(name === null ? null : text(name)),
    /** `until` is a time, true for good, or null to hear from it again. */
    'server/mute'({ server, until }) {
      if (until !== null && until !== true && !(id(until) <= Date.now() + LONGEST_MUTE)) throw new RequestError('This time isn’t possible.');
      book.get(text(server)).mute(until);
      return {};
    },
    /** What this server's members may see and do: typing and requests, each true or false, and only what is given. */
    'server/privacy'({ server, typing, requests }) {
      if (![typing, requests].every((value) => value === undefined || typeof value === 'boolean')) throw new RequestError('These settings aren’t possible.');
      book.get(text(server)).changePrivacy({ typing, requests });
      return {};
    },
    // ---- Voice ----
    /** Goes into a voice channel. The page then connects to `line`, for the sound. */
    async 'voice/join'({ server, channel, muted, deaf }) {
      const { voice: offers } = book.get(text(server));
      if (!offers) throw new RequestError('This server is too old for voice channels.');
      // Somebody may have clicked another channel meanwhile. Then that one counts.
      if (!await withVoice().join(server, id(channel), { muted: muted === true, deaf: deaf === true })) return { line: null };
      return { line: makeLine('voice') };
    },
    'voice/leave'() { withVoice(); leaveVoice(); return {}; },
    'voice/details': () => ({ details: withVoice().details() }),
    'voice/state'({ muted, deaf }) { withVoice().set({ muted: muted === true, deaf: deaf === true }); return {}; },
    /** Mutes a member for everyone, or lets them talk again. */
    'voice/mute': ({ server, member, on }) => tell(server, 'voice.mute', { member: id(member), on: on === true }),
    'voice/disconnect': ({ server, member }) => tell(server, 'voice.disconnect', { member: id(member) }),
    /** Your windows and screens to choose from, with small pictures. In a browser, the browser asks for one itself. */
    'screen/sources': async () => ({ sources: await withDesktop().sources() }),
    /** What the page may capture next. */
    'screen/choose'({ source, sound }) { withDesktop().choose(text(source), sound === true); return {}; },
    /** Shows your screen in the voice channel you're in. The page then sends the pictures over `line`. */
    'screen/share': async () => ({ line: await withVoice().share() ? makeLine('share') : null }),
    'screen/stop'() { withVoice().unshare(); return {}; },
    /** Watches the screen of someone there. The pictures come over `line`. */
    'screen/watch': async ({ member }) => ({ line: await withVoice().watch(id(member)) ? makeLine('watch') : null }),
    'screen/leave'() { withVoice().unwatch(); return {}; },
    /** For those who look after a server: ends the screen of a member. */
    'screen/end': ({ server, member }) => tell(server, 'screen.stop', { member: id(member) }),
    /** How loud you hear someone, in percent. Above 200, it counts only while the setting `louder` is on. With `screen`, it's for the sound of their screen. */
    'voice/volume'({ server, member, volume, screen }) {
      const isScreen = screen === true;
      if (!isBetween(volume, 0, isScreen ? 200 : 400)) throw new RequestError('This volume isn’t possible.');
      place(server).setVolume(id(member), volume, { isScreen });
      return {};
    },
    // ---- Calls with a friend ----
    'call/start': async ({ friend }) => { await withCalls().start(id(friend)); return {}; },
    'call/accept'() { withCalls().accept(); return {}; },
    /** Both want to talk, and the page has the microphone. It then connects to `line`, as in a voice channel. */
    'call/enter': async ({ muted, deaf }) => ({ line: await withCalls().enter({ muted: muted === true, deaf: deaf === true }) ? makeLine('voice') : null }),
    /** Hangs up, gives up, or declines. */
    'call/end'() { withCalls().end(); return {}; },

    /** What is given changes, see readVoice(). */
    async 'voice/settings'(wish) {
      account.voice = readVoice({ ...account.voice, ...wish });
      await save();
      return { voice: account.voice };
    },

    /** The keys for something, see shared/shortcuts.mjs. null: none any more. In the desktop app, another program may have them already. */
    async 'shortcuts/set'({ action, keys }) {
      if (![TALK, ...ACTIONS].includes(action) || (keys !== null && problemWith(keys, action))) throw new RequestError('These keys can’t be a shortcut.');
      if (keys !== null && Object.entries(account.shortcuts).some(([other, theirs]) => other !== action && isSame(theirs, keys))) throw new RequestError('You use these keys for something else already.', 409);
      const { [action]: before, ...others } = account.shortcuts;
      const wish = { ...others, ...keys !== null && { [action]: keys } };
      if ((await keepKeys(wish)).includes(action)) {
        void keepKeys(account.shortcuts);
        throw new RequestError('Windows or another program uses these keys already. Choose others.', 409);
      }
      account.shortcuts = wish;
      watchKey();
      await save();
      return { shortcuts: account.shortcuts };
    },
    /** While you press new keys, the old ones don't count, or Windows would keep them away from the page. */
    'shortcuts/record'({ on }) { setChoosing(on === true); return {}; },
    /** The actions whose keys another program has now. */
    'shortcuts/check': async () => ({ taken: await keepKeys(account.shortcuts) }),

    /** Your status for everyone, see shared/status.mjs. */
    async status({ status }) {
      if (!isStatus(status)) throw new RequestError('This status isn’t possible.');
      account.status = status;
      if (status === 'hidden') peeks?.stop();
      void book.syncStatus();
      friends?.spreadStatus();
      tellPage('status', status);
      await save();
      return {};
    },
    'server/read': ({ server }) => book.get(text(server)).readAll(),
    /** For one server only. null: the one from your profile again. */
    username: ({ server, username }) => book.chooseUsername(text(server), username === null ? null : text(username)),
    'server/delete': ({ server, name }) => book.delete(text(server), text(name)),
    /** For the owner: whether people can have a mailbox on this server. */
    async 'server/mailboxes'({ server, on }) {
      await tell(server, 'server.mailboxes', { on: on === true });
      if (on !== true) await knowsMailboxes(); // switched off on purpose
      return {};
    },
    /** For admins: whether they let everyone in one by one, and who is waiting for that. */
    /** Only for calls, or with channels again. The owner can do that while nobody else is there. */
    'server/only': ({ server, on }) => place(server).setOnlyCalls(on === true),
    'server/approval': ({ server, on }) => tell(server, 'server.approval', { on: on === true }),
    /** How many Mbit/s all screens in voice channels may need together, or null. */
    'server/upload'({ server, limit }) {
      if (limit !== null && !UPLOADS.includes(limit)) throw new RequestError('This limit isn’t possible.');
      return tell(server, 'server.upload', { limit });
    },
    /** Whether members can call each other through the server. */
    'server/calls': ({ server, on }) => tell(server, 'server.calls', { on: on === true }),
    'waiting/list': async ({ server }) => ({ waiting: await book.get(text(server)).applicants() }),
    'waiting/admit': ({ server, request }) => tell(server, 'waiting.admit', { request: id(request) }),
    'waiting/decline': ({ server, request, ban }) => tell(server, 'waiting.decline', { request: id(request), ban: ban === true }),
    'server/change': ({ server, name }) => tell(server, 'server.change', { name: text(name) }),
    'server/picture/remove': ({ server }) => book.get(text(server)).changePicture(null),
    'channel/create': ({ server, name, topic, kind = 'text', ...rest }) => book.get(text(server)).ask('channel.create', { name: text(name), topic: text(topic), ...kind === 'voice' && { kind }, ...placeOf(rest) }).then(({ channel }) => ({ channel })),
    'channel/change': ({ server, channel, name, topic, ...rest }) => tell(server, 'channel.change', { channel: id(channel), name: text(name), topic: text(topic), ...placeOf(rest) }),
    /** The new order of all channels and categories: [{ category, channels }] with IDs. */
    'channel/order': ({ server, order }) => tell(server, 'channel.order', { order: list(order).map((group) => ({ category: group?.category === null ? null : id(group?.category), channels: list(group?.channels).map(id) })) }),
    'category/create': ({ server, ...wish }) => book.get(text(server)).ask('category.create', categoryOf(wish)).then(({ category }) => ({ category })),
    'category/change': ({ server, category, ...wish }) => tell(server, 'category.change', { category: id(category), ...categoryOf(wish) }),
    'category/delete': ({ server, category }) => tell(server, 'category.delete', { category: id(category) }),
    /** Only for you: whether a category shows its channels. */
    'category/fold'({ server, category, on }) {
      book.get(text(server)).fold(id(category), on === true);
      return {};
    },
    'role/create': ({ server, ...wish }) => book.get(text(server)).ask('role.create', roleOf(wish)).then(({ role }) => ({ role })),
    'role/change': ({ server, role, ...wish }) => tell(server, 'role.change', { role: id(role), ...roleOf(wish) }),
    'role/delete': ({ server, role }) => tell(server, 'role.delete', { role: id(role) }),
    'role/everyone': ({ server, can, powers }) => tell(server, 'role.everyone', { can: wordsOf(can), ...powers !== undefined && { powers: wordsOf(powers) } }),
    'role/order': ({ server, roles }) => tell(server, 'role.order', { roles: list(roles).map(id) }),
    'member/give': ({ server, member, role, on }) => tell(server, 'member.give', { member: id(member), role: id(role), on: on === true }),
    'channel/delete': ({ server, channel }) => book.get(text(server)).ask('channel.delete', { channel: id(channel) }).then(() => ({})),
    invite: ({ server, uses, days }) => book.get(text(server)).invite({ uses: uses === null ? null : id(uses), days: days === null ? null : id(days) }),
    /** The card of an invite is on the screen. The numbers for it come later, as "peek". */
    'invite/look'({ link }) { peeks?.look(text(link)); return {}; },
    'invite/list': ({ server }) => book.get(text(server)).ask('invite.list').then(({ invites }) => ({ invites })),
    'invite/revoke': ({ server, invite }) => book.get(text(server)).ask('invite.revoke', { invite: id(invite) }).then(() => ({})),
    'member/kick': ({ server, member }) => tell(server, 'member.kick', { member: id(member) }),
    'member/ban': ({ server, member, messages, link }) => tell(server, 'member.ban', { member: id(member), messages: messages === true, link: link === true }),
    'member/past': async ({ server, member }) => ({ past: await book.get(text(server)).past(id(member)) }),
    'member/role': ({ server, member, role }) => tell(server, 'member.role', { member: id(member), role: text(role) }),
    'ban/list': ({ server }) => book.get(text(server)).ask('ban.list').then(({ banned }) => ({ banned })),
    'ban/lift': ({ server, member }) => tell(server, 'ban.lift', { member: id(member) }),
    /** Saves a file into the downloads folder. `key` names it in the news about how far it is. `sure`: also if it's a program. */
    async 'file/save'({ server, file, name, key, sure }) {
      const bytes = await loadFile(text(server), fileId(file), progress(text(key)));
      return keepDownload(() => saveFile({ folder: downloads, name: text(name), bytes, sure: sure === true }));
    },
    'file/show'({ saved: number }) {
      if (!saved.has(number)) throw new RequestError('This file isn’t known.', 404);
      show(saved.get(number));
      return {};
    },
    'upload/cancel': ({ server, upload }) => tell(server, 'file.cancel', { upload: id(upload) }),
    /** Changes what is given: name, username, bio, color, design, and avatar or banner (a picture from profile/picture, or null). */
    async profile(wish) {
      profile.change(wish);
      // Where it isn't known yet whether your name belongs to the server only, your choice now decides it.
      if (wish.name !== undefined) for (const entry of account.servers) entry.ownName ??= false;
      await save();
      tellPage('profile', profile.snapshot());
      friends?.spreadProfile();
      const failed = await book.spreadProfile();
      return { failed, numbered: wish.username === undefined ? [] : book.numbered() };
    },
    /** Starts to make a one-time code. The news about friends say when it's ready. */
    'friend/code': () => withFriends().makeCode(),
    'friend/code/cancel': () => withFriends().cancelCode(),
    /** Uses the code of a friend. This can take a minute or two. */
    'friend/add': ({ code }) => withFriends().useCode(text(code)),
    'friend/add/cancel': () => withFriends().cancelJoining(),
    // The same without a code of your own, for a member of one of your servers.
    // While one of you is offline, it waits.
    'request/ask'({ server, member }) {
      if (blocks.has(text(server), id(member))) throw new BlockError('You’ve blocked them. Unblock them first.');
      return withRequests().ask(server, member);
    },
    'request/accept': ({ server, member }) => withRequests().accept(text(server), id(member)),
    'request/end': ({ server, member }) => withRequests().end(text(server), id(member)),
    /** Whether you've compared the safety words with a friend. */
    'friend/checked': ({ friend, checked }) => withFriends().setChecked(id(friend), checked === true),
    'friend/words-away': ({ friend }) => withFriends().putWordsAway(id(friend)),
    /** Ends a friendship. `chat`: also deletes the chat, and then it takes a new code to be friends again. */
    'friend/remove': ({ friend, chat = false }) => (chat === true ? withFriends().forgetFriend(id(friend)) : withFriends().removeFriend(id(friend))),
    /** Someone who was a friend: ask them to be one again, or accept when they've asked. */
    'friend/again': ({ friend }) => withFriends().askAgain(id(friend)),
    'friend/again/end': ({ friend }) => withFriends().endAsking(id(friend)),
    /** Blocks a friend, someone who was one, or a member of a server. Whoever is known as both is blocked as both. */
    async block({ friend = null, server = null, member = null }) {
      const place = friend === null ? { server: text(server), member: id(member) } : null;
      const link = place && book.get(place.server);
      if (place && place.member === link.you) throw new RequestError('You can’t block yourself.');
      const chat = place ? friends?.chatWith(place.server, place.member) ?? null : id(friend);
      const known = chat === null ? null : withFriends().whoIs(chat);
      const person = place && (link.members.get(place.member) ?? link.former.get(place.member));
      if (!known && !person) throw new RequestError('This person isn’t known.', 404);
      const places = [...known?.places ?? [], ...place ? [place] : []];
      await blocks.add({ name: known?.name ?? person.name, address: known?.address ?? null, places }, known ? () => friends.blockFriend(chat) : save);
      for (const one of places) {
        requests?.forget(one.server, one.member);
        book.recount(one.server);
      }
      return {};
    },
    async unblock({ id: number }) { await blocks.remove(id(number)); return {}; },
    'friend/clear': ({ friend }) => withFriends().clearChat(id(friend)),
    /** A mailbox for messages while you're offline: on one of your servers, on another one with an invite link, or none. */
    async 'friends/mailbox'({ server = null, link = null }) {
      await withFriends().chooseMailbox(server !== null ? { server: text(server) } : link !== null ? { link: text(link) } : null);
      await knowsMailboxes();
      return {};
    },
    'friends/tor/retry': () => withFriends().retryTor(),
    /** "Try again" when the account file couldn't be saved. */
    async 'account/save'() { await save(); return {}; },
    'friends/mailbox/retry': () => withFriends().retryMailbox(),
    'friends/limit': ({ limit }) => withFriends().setLimit(id(limit)),
    /** A server on this PC, see lib/hosting.mjs. `name` is null for one that is still there from before. */
    'host/create': ({ name = null, onlyCalls = false }) => withHosting().create({ name: name === null ? null : text(name), onlyCalls: onlyCalls === true }),
    'host/open': ({ unblock }) => withHosting().open({ unblock: unblock === true }),
    'host/port': () => withHosting().nextPort(),
    'host/name': ({ text: given = null, label = '' }) => withHosting().name({ text: given === null ? null : text(given), label: text(label) }),
    'host/check': () => withHosting().check(),
    'host/start': () => withHosting().start(),
    'host/stop': () => withHosting().stop(),
    'host/delete': ({ name }) => withHosting().delete({ name: text(name) }),
    async settings(wish) {
      for (const name of [...SWITCHES, ...EXTRAS]) if (typeof wish[name] === 'boolean') account[name] = wish[name];
      useUpdates();
      if (wish.widths) account.widths = readWidths(wish.widths);
      if (typeof wish.background === 'boolean') {
        account.background = wish.background;
        tellWindow();
      }
      await save();
      return {};
    },
    /** Asks GitHub now, also when it isn't asked by itself. */
    'update/look': async () => ({ version: await withUpdates().look() }),
    /** Answers when CaelisLux is about to end, or when that didn't work. */
    'update/install': async () => { await withUpdates().install(); return {}; },
    /** You've seen what's new in this version, or have read a message to everyone. */
    async 'news/seen'({ message }) {
      if (message === undefined) account.news.version = version;
      else if (messages.some(({ id: sent }) => sent === message)) account.news.message = Math.max(account.news.message ?? 0, message);
      tellPage('news', news());
      await save();
      return {};
    },
    /** A website whose links open without a question, or no longer. The page only gives names that siteOf() in public/links.mjs allows. */
    async 'site/trust'({ site, on }) {
      if (!isSite(site)) throw new RequestError('This website can’t be trusted.');
      if (on === true && !account.trusted.includes(site) && account.trusted.length >= MOST_SITES) throw new RequestError('Your list of trusted websites is full. Remove one first.');
      account.trusted = cleanSites(on === true ? [...account.trusted, site] : account.trusted.filter((name) => name !== site));
      await save();
      return { trusted: account.trusted };
    },
    /** Your look as a whole, see cleanLook() in public/look.mjs. */
    async look(wish) { await look.change(wish); return {}; },
    async 'look/font/remove'({ font }) { await look.removeFont(text(font)); return {}; },
    /** Writes a theme into the downloads folder, to give it to others. */
    async 'look/save'({ theme }) {
      const found = [...THEMES, ...look.snapshot().own].find((entry) => entry.id === theme);
      if (!found) throw new RequestError('This theme isn’t known.', 404);
      return keepDownload(() => saveFile({ folder: downloads, name: `${found.name}.caelistheme`, bytes: Buffer.from(packTheme(found)), mark: async () => {} }));
    },
    /** What a backup would have besides the account: how many bytes the server on this PC needs, or null. */
    'backup/ask': () => ({ server: withBackups() && (hosting?.size() ?? null) }),
    'backup/password': () => ({ password: suggestPassword() }),
    /** Whether CaelisLux starts with Windows, after changing it if `on` is given. null: not possible here. */
    startup: async ({ on = null }) => ({ on: desktop ? await desktop.startup(typeof on === 'boolean' ? on : null) : null }),
  };
  // These receive a file instead of JSON. What it's for stands in the headers.
  const uploads = {
    /** Sends a file to a server, or saves it for a private chat. The answer is its number there, for the message that follows. */
    async upload(request, response) {
      const link = place(request.headers['x-server']);
      const name = decodeURIComponent(text(request.headers['x-name']));
      let bytes = await readBytes(request, 'application/octet-stream', FILE_LIMITS.size);
      if (account.clean) bytes = withoutHiddenData(bytes, name);
      const stop = new AbortController();
      response.on('close', () => stop.abort(new SessionError('Cancelled.', 'cancelled')));
      return { upload: await link.upload(bytes, { onProgress: progress(text(request.headers['x-key'])), signal: stop.signal, channel: Number(request.headers['x-channel']) }) };
    },
    /** Makes a backup. This takes a while, and it ends when the page doesn't wait any more. */
    async 'backup/make'(request, response) {
      const { password, server: withServer, key } = await readBody(request);
      const stop = new AbortController();
      response.on('close', () => stop.abort());
      const made = await withBackups().make({ account, password: text(password), downloads, signal: stop.signal, onProgress: progress(text(key)),
        chats: friends && ((target) => friends.copyTo(target)), server: withServer === true && hosting?.size() ? (target) => hosting.copyTo(target) : null });
      account.backedUp = Date.now();
      tellPage('backup', { at: account.backedUp });
      await save().catch(() => {}); // the page has a warning for that
      return keepDownload(() => made);
    },
    /** A font of your own. The page has tried it already. */
    async 'look/font'(request) {
      const bytes = await readBytes(request, 'application/octet-stream', LOOK_LIMITS.fontBytes);
      return { font: await look.addFont({ name: decodeURIComponent(text(request.headers['x-name'])), variable: request.headers['x-variable'] === 'yes', bytes }) };
    },
    /** A new picture for a whole server, from its owner or an admin. */
    async 'server/picture'(request) {
      const link = book.get(text(request.headers['x-server']));
      return link.changePicture(withoutHiddenData(await readBytes(request, 'application/octet-stream', PICTURE_LIMITS.server.animatedBytes), 'picture'));
    },
    async 'profile/picture'(request) {
      return { picture: profile.draft(text(request.headers['x-part']), await readBytes(request, 'application/octet-stream', Math.max(PICTURE_LIMITS.avatar.animatedBytes, PICTURE_LIMITS.banner.animatedBytes))) };
    },
  };
  // What still works when the account file can't be opened.
  const repairs = {
    async 'account/retry'() { if (problem) await (opened = openAccount()); return {}; },
    // A backup comes in pieces, because it can be much bigger than anything else.
    'restore/begin': async ({ password, size }) => { await withBackups().begin({ password: text(password), size: id(size) }); return {}; },
    'restore/check': () => withBackups().check(),
    async 'restore/cancel'() { await withBackups().cancel(); return {}; },
    /** Puts the backup in place of the account that is open now. */
    async 'restore/finish'() {
      await withBackups().accept();
      await opened;
      if (closing) return {}; // then the next start goes on
      await (opened = closeAccount().then(openAccount));
      return { problem: problem?.message ?? null };
    },
    async 'account/start-over'() {
      if (!problem?.startOver) throw new RequestError('Your account file is fine.', 409);
      await vault.setAside();
      await (opened = openAccount());
      return {};
    },
  };
  async function restorePiece(request) {
    await withBackups().piece(await readBytes(request, 'application/octet-stream', RESTORE_PIECE));
    return {};
  }

  function connectPage(response, tab) {
    // The same tab after a reload takes over at once. Another tab has to wait until this one is closed.
    if (page && page.id !== tab) throw new RequestError('CaelisLux is already open in another tab. Close that tab first.', 409);
    page?.response.destroy();
    response.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8' });
    const current = page = { id: tab, response };
    const timer = setInterval(() => response.write(': still here\n\n'), heartbeatMs);
    timer.unref();
    response.on('close', () => {
      clearInterval(timer);
      if (page !== current) return;
      page = null;
      if (calls?.snapshot()?.state !== 'ringing' || calls.snapshot().caller) calls?.drop(); // after a reload, the page can still answer
      voice?.leave();
    });
    setChoosing(false); // a page that is new isn't asking for keys
    tellPage('state', state());
  }

  // ---- Sound and pictures between the page and a voice channel ----

  /** What may come from the page, and what happens when its connection ends. Nobody should sit in a channel, or show a screen, without a page that shows it. */
  const LINES = {
    voice: { maxMessage: VOICE_LIMITS.piece + 1, hear(data) { if (typeof data !== 'string' && isPiece(data)) voice?.send(data); }, end: () => voice?.leave() },
    share: { maxMessage: SCREEN_LIMITS.picture + 100, hear(data) { if (typeof data !== 'string' && isScreenPiece(data)) voice?.sendPiece(data); }, end: () => voice?.unshare() },
    watch: { maxMessage: 100, hear(data) { if (data === 'key') voice?.needKey(); else if (typeof data === 'string' && /^late \d{1,5}$/.test(data)) voice?.late(Number(data.slice(5))); }, end: () => voice?.unwatch() },
  };
  /** Gives the address of a new connection. It works once the page uses it soon, and only until this is over. */
  function makeLine(what) {
    dropLine(what);
    const mine = { key: randomBytes(32).toString('hex'), connection: null };
    lines.set(what, mine);
    setTimeout(() => { if (lines.get(what) === mine && !mine.connection) LINES[what].end(); }, voiceOptions.lineMs ?? LINE_MS).unref();
    return `/voice/${mine.key}`;
  }
  function dropLine(what) {
    const mine = lines.get(what);
    lines.delete(what);
    mine?.connection?.close();
  }
  /** Whoever can't take more than `behind` bytes gets nothing. False: the page isn't there yet. */
  function toPage(what, data, behind = Infinity) {
    const { connection } = lines.get(what) ?? {};
    if (connection && !(connection.waiting > behind)) connection.send(data);
    return Boolean(connection);
  }
  /** Leaving a call is hanging up. */
  function leaveVoice() {
    if (['joining', 'on'].includes(calls?.snapshot()?.state)) calls.end();
    else voice?.leave();
  }
  function onCall(call, end) {
    const rings = call?.state === 'ringing' && !call.caller && !call.quiet;
    if (rings !== ringing) desktop?.call?.(ringing = rings);
    tellPage('call', { call, end });
  }
  function onTalk(talk, reason, code) {
    for (const what of Object.keys(LINES)) if (!talk || (what !== 'voice' && !talk[what])) dropLine(what);
    if (talking !== Boolean(talk)) {
      desktop?.voice?.(talking = Boolean(talk), Boolean(talk?.through));
      watchKey();
    }
    if (sharing !== Boolean(talk?.share)) desktop?.sharing?.(sharing = Boolean(talk?.share));
    const isCall = calls?.talkChanged(talk, reason, code); // that gives the reason with the end of the call
    tellPage('talk', { talk, reason: isCall ? null : reason });
  }
  /** The page connects, see makeLine(). */
  function onUpgrade(request, socket, head) {
    const [what, mine] = [...lines].find(([, { key }]) => request.url.startsWith('/voice/') && matches(request.url.slice(7), key)) ?? [];
    if (closing || !mine || request.headers.host !== new URL(origin).host || request.headers.origin !== origin) {
      socket.on('error', () => socket.destroy());
      return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
    const connection = acceptWebSocket(request, socket, head, { path: request.url, maxMessage: LINES[what].maxMessage });
    if (!connection) return undefined;
    mine.connection?.close();
    mine.connection = connection;
    connection.onmessage = (data) => { if (lines.get(what) === mine) LINES[what].hear(data); };
    connection.onclose = () => { if (lines.get(what) === mine && mine.connection === connection) LINES[what].end(); };
    if (what !== 'voice') voice?.screenReady(what);
    return undefined;
  }

  /** What belongs to your look: its colours for the page, and your fonts. */
  async function lookAsset(url) {
    if (url === '/look.css') return { type: TYPES.css, content: look.css() };
    const font = url.startsWith('/font/') && await look.font(url.slice(6));
    return font ? { type: font.type, content: font.bytes } : null;
  }

  /** Pictures and videos for the page: /media/<token>/<server>/<file>. Anything else can only be saved. */
  async function sendMedia(request, response) {
    const [, , given, server, file] = request.url.split('/');
    if (request.method !== 'GET' || !matches(given, mediaToken) || !isFileId(file) || !profile) throw new RequestError('Not found.', 404);
    const bytes = await loadFile(server, file);
    const type = shownAs(bytes);
    if (!type) throw new RequestError('Not found.', 404);
    const headers = { ...HEADERS, 'Content-Type': type, 'Content-Security-Policy': "default-src 'none'; sandbox", 'Accept-Ranges': 'bytes' };
    // A video asks for the part it needs, so people can jump to any place in it.
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
    if (start > end) {
      response.writeHead(416, { ...headers, 'Content-Range': `bytes */${bytes.length}` });
      return response.end();
    }
    response.writeHead(range ? 206 : 200, { ...headers, 'Content-Length': end - start + 1, ...range && { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` } });
    return response.end(bytes.subarray(start, end + 1));
  }

  const server = http.createServer(async (request, response) => {
    const answer = (status, value) => {
      if (response.headersSent || response.destroyed) return;
      response.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(value));
    };
    try {
      if (closing) throw new RequestError('CaelisLux is closing.', 503);
      if (request.headers.host !== new URL(origin).host) throw new RequestError('Unknown local address.', 403);
      if (request.headers.origin && request.headers.origin !== origin) throw new RequestError('Other websites can’t use this.', 403);
      const site = request.headers['sec-fetch-site'];
      if (site && site !== 'same-origin' && site !== 'none') throw new RequestError('Other websites can’t use this.', 403);
      if (request.url.startsWith('/media/')) return await sendMedia(request, response);
      if (!request.url.startsWith('/api/')) {
        const asset = request.method === 'GET' && (assets.get(request.url) ?? await lookAsset(request.url));
        if (!asset) throw new RequestError('Not found.', 404);
        response.writeHead(200, { ...HEADERS, 'Content-Type': asset.type, ...asset.headers });
        response.end(asset.content);
        return;
      }
      if (!matches(request.headers['x-local-token'], token)) throw new RequestError('Reload this page.', 403);
      const tab = request.headers['x-tab'];
      if (typeof tab !== 'string' || !/^[\w-]{16,64}$/.test(tab)) throw new RequestError('Reload this page.', 403);
      if (request.method === 'GET' && request.url === '/api/events') return connectPage(response, tab);
      if (page?.id !== tab) throw new RequestError('CaelisLux is open in another tab.', 409);
      const name = request.url.slice(5);
      const find = (list) => (request.method === 'POST' && Object.hasOwn(list, name) ? list[name] : null);
      if (name === 'restore/piece' && request.method === 'POST') return answer(200, await restorePiece(request));
      const repair = find(repairs);
      if (repair) return answer(200, await repair(await readBody(request)));
      const [action, upload] = [find(actions), find(uploads)];
      if (!action && !upload) throw new RequestError('Not found.', 404);
      const body = action && await readBody(request);
      if (!book) throw new RequestError('Your account isn’t open yet.', 409);
      return answer(200, await (action ? action(body) : upload(request, response)));
    } catch (error) {
      if (error instanceof RequestError) return answer(error.status, { error: error.message });
      // `code` lets the page react (a name that is taken, a lost connection); the text is what people read.
      // A new kind of error with a text for people has to be in one of these two lines. A test checks that.
      if ([FriendError, CallError, BlockError, CodeError, ChatStoreError, MailboxError, HostError, FirewallError, NameError, BackupError, UpdateError].some((kind) => error instanceof kind)) return answer(422, { error: error.message, code: error.code });
      if (error instanceof RefusedError || error instanceof SessionError || error instanceof LinkError || error instanceof VaultError || error instanceof FileError) return answer(422, { error: error.message, code: error.code ?? (error instanceof FileError ? 'file' : 'link') });
      if (response.destroyed) return; // the page has cancelled this
      console.error(error);
      answer(500, { error: 'Something went wrong in CaelisLux. Try again.' });
    }
  });
  server.requestTimeout = 30_000;
  server.on('upgrade', onUpgrade);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  let opened = openAccount(); // the present or last time that the account was opened

  return {
    origin,
    get opened() { return opened; },
    /** From the menu beside the clock, because the window may be closed. */
    leaveVoice,
    stopSharing() { voice?.unshare(); },
    /** Someone pressed the keys for something. The page does it, because it knows the microphone. */
    useShortcut(action) { if (ACTIONS.includes(action)) tellPage('shortcut', { action }); },
    /** Another program has taken the keys for these in the meantime. */
    loseShortcuts(list) { tellPage('lost', { shortcuts: list.map((action) => account?.shortcuts[action]).filter(Boolean) }); },
    /** The answer to the question when the window is closed for the first time. */
    async setBackground(on) {
      if (!account) return;
      account.background = on;
      tellPage('background', on);
      await save();
    },
    async close() {
      closing = true;
      clearTimeout(saveAgain);
      await opened;
      peeks?.stop();
      calls?.drop();
      voice?.leave();
      requests?.close();
      book?.close();
      await Promise.all([friends?.close(), hosting?.close(), updates?.close()]);
      page?.response.destroy();
      const stopped = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await stopped;
      await vault.settled();
    },
    /** After close(), when someone has quit CaelisLux: a finished update is installed, if they want that. */
    async finishUpdate() { await updates?.finish(); },
  };
}
