import { app, BrowserWindow, Menu, Notification, Tray, desktopCapturer, dialog, globalShortcut, nativeImage, screen, session, shell } from 'electron';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { allowPermission, allowRequest, backendEnvironment, choice, mayCapture, onClose, parseBackendMessage, unreadIn, webAddress } from './policy.mjs';
import { createShortcuts } from './shortcuts.mjs';
import { countText, createNews, createTray } from './tray.mjs';

// The window of CaelisLux. It shows the page from backend.mjs, which runs beside it as an ordinary Node program.
// CaelisLux.exe --data=<folder> uses another account file, for trials. --hidden starts it without showing the window,
// --quit ends the copy that is running (the setup file uses that).

app.setName('CaelisLux');
app.setAppUserModelId('org.caelis.lux');
app.enableSandbox();
for (const flag of ['disable-background-networking', 'disable-component-update', 'disable-domain-reliability',
  'disable-sync', 'disable-breakpad', 'disable-logging', 'no-pings']) app.commandLine.appendSwitch(flag);
app.commandLine.appendSwitch('disable-features', 'MediaRouter,OptimizationHints,AutofillServerCommunication');

const PROFILE = 'caelislux-window-';
const TITLE_BAR = 47; // the page's bar has 48 pixels, the last one is the line under it
const given = app.commandLine.getSwitchValue('data');
const data = given ? path.resolve(given) : null;
const [HIDDEN, QUIT] = ['--hidden', '--quit'];
// The entry in Windows' list of programs that start with it. The quotes keep a folder with a space in its name whole.
const STARTUP = { name: 'CaelisLux', path: `"${process.execPath}"`, args: [HIDDEN] };

let window = null;
let backend = null;
let pageSession = null;
let profile = null;
let stopping = false;
let stopped = false;
let failed = false;
let tray = null;
let background = false; // whether closing the window keeps CaelisLux running. The backend tells, see onClose() in policy.mjs
let colors = { bar: '#161121', symbols: '#c49af5' }; // of the bar with Windows' buttons. The backend tells them, before the window opens and after every change
let asking = false;
let talking = false; // in a voice channel or a call
let calling = false; // it's a call
let sharing = false; // and the others can see your screen
let offered = []; // the windows and screens in the list that was made last
let chosen = null; // one of them, see mayCapture() in policy.mjs
let showAtStart = !app.commandLine.hasSwitch('hidden');
const RINGS = 'A friend is calling you.';
const news = createNews({ show(body) {
  // The page has a sound of its own.
  const notification = new Notification({ title: 'CaelisLux', body, silent: true });
  notification.on('click', showWindow);
  notification.show();
  return notification;
} });

const tellBackend = (message) => { if (backend?.connected) backend.send(message); };
const shortcuts = createShortcuts(globalShortcut, {
  press(action) {
    if (stopping) return;
    if (action === 'open') return window?.isFocused() ? window.minimize() : showWindow();
    if (action === 'share' && !sharing) showWindow(); // there you choose what
    tellBackend({ type: 'shortcut', action });
  },
  lost: (list) => tellBackend({ type: 'shortcuts-lost', list }),
});

/** `quit`: a person has quit CaelisLux, so an update that waits for this can start. */
async function stopBackend(quit = false) {
  const child = backend;
  backend = null;
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    // Longer than the backend's own limit, so it can finish saving the account.
    const deadline = setTimeout(() => { child.kill(); resolve(); }, 5000);
    child.once('exit', () => { clearTimeout(deadline); resolve(); });
    if (child.connected) child.send({ type: 'stop', quit }, () => {});
    else child.kill();
  });
}

async function stop({ quit = false } = {}) {
  if (stopping) return;
  stopping = true;
  news.clear();
  shortcuts.close();
  tray?.close();
  await stopBackend(quit);
  await Promise.allSettled([pageSession?.clearCache(), pageSession?.clearStorageData()]);
  stopped = true;
  app.quit();
}

function showWindow() {
  showAtStart = true; // also when it isn't loaded yet
  if (!window || stopping) return;
  news.clear();
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/** Notifications are only for a closed window. Otherwise, its button in the taskbar blinks. */
function tellNews(text, { urgent = false } = {}) {
  if (window && !window.isVisible() && !stopping && Notification.isSupported()) news[urgent ? 'urgent' : 'tell'](text);
}

/** The first time the window is closed, you decide what that means. The settings can change it later. */
async function askHowToClose() {
  if (asking) return;
  asking = true;
  try {
    const { response } = await dialog.showMessageBox(window, { type: 'question', title: 'CaelisLux', message: 'Keep CaelisLux running?',
      detail: 'Then you still get messages, and a server that you host on this PC stays online. You find CaelisLux beside the clock, and can quit it there.\n\nYou can change this later in the settings.',
      buttons: ['Keep running', 'Quit', 'Cancel'], defaultId: 0, cancelId: 2, noLink: true });
    if (response === 2 || stopping) return;
    background = response === 0;
    tellBackend({ type: 'background', on: background });
    if (background) window?.hide();
    else await stop({ quit: true });
  } finally { asking = false; }
}

/** Whether CaelisLux starts with Windows, after changing it if `on` isn't null. A trial and a copy that isn't installed can't. */
function startup(on) {
  if (!app.isPackaged || data) return null;
  if (on !== null) app.setLoginItemSettings({ ...STARTUP, openAtLogin: on, enabled: true });
  return app.getLoginItemSettings(STARTUP).launchItems.some(({ name, enabled }) => name === STARTUP.name && enabled);
}

const SMALL = { width: 320, height: 180 };
/** The windows and screens to choose from, with small pictures. Windows that are minimized have none, and aren't in the list. */
async function listSources() {
  const found = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: SMALL, fetchWindowIcons: true });
  const isOwn = ({ id }) => id === window?.getMediaSourceId();
  const list = found.filter((source) => !isOwn(source) && !source.thumbnail.isEmpty()).slice(0, 60);
  offered = list.map(({ id }) => id);
  return list.map(({ id, name, thumbnail, appIcon }) => ({ id, name: String(name).slice(0, 200), picture: `data:image/jpeg;base64,${thumbnail.toJPEG(75).toString('base64')}`,
    icon: appIcon && !appIcon.isEmpty() ? appIcon.resize({ width: 32, height: 32 }).toDataURL() : null }));
}

function onBackendMessage(child, { type, on, call, id, bar, symbols, source, sound, keys }) {
  if (type === 'background') background = on;
  else if (type === 'colors') {
    colors = { bar, symbols };
    window?.setTitleBarOverlay({ color: bar, symbolColor: symbols, height: TITLE_BAR });
    window?.setBackgroundColor(bar);
  }
  else if (type === 'call') {
    if (!on) return news.over(RINGS);
    tellNews(RINGS, { urgent: true });
    if (window && !window.isFocused()) window.flashFrame(true);
  }
  else if (type === 'request') tellNews('Someone wants to be your friend.');
  else if (type === 'voice') {
    tray?.setVoice(talking = on, sharing &&= on, calling = call);
    shortcuts.setTalking(on);
  }
  else if (type === 'shortcuts') child.send({ type, id, list: stopping ? [] : shortcuts.set(keys) });
  else if (type === 'recording') shortcuts.setRecording(on);
  else if (type === 'sharing') tray?.setVoice(talking, sharing = on, calling);
  else if (type === 'sources') listSources().catch(() => []).then((list) => { if (child.connected) child.send({ type, id, list }); });
  else if (type === 'choose') chosen = choice(source, sound);
  else if (type === 'knock') tellNews('Someone wants to join your server.');
  else if (type === 'startup' && child.connected) child.send({ type, id, on: startup(on) });
}

/** Windows often still holds a file when the app ends. So folders of earlier windows are removed at the next start. */
async function removeOldProfiles() {
  for (const name of await readdir(tmpdir()).catch(() => [])) {
    if (!name.startsWith(PROFILE) || name === path.basename(profile)) continue;
    const old = path.join(tmpdir(), name);
    try {
      // Fails while another window uses the folder, which then keeps it.
      if (!name.endsWith('.old')) await rename(old, `${old}.old`);
      await rm(old.endsWith('.old') ? old : `${old}.old`, { recursive: true, force: true });
    } catch { /* The next start tries again. */ }
  }
}

function fail(busy = false) {
  if (failed || stopping) return;
  failed = true;
  void (async () => {
    await stopBackend();
    const [type, message, detail] = busy
      ? ['info', 'CaelisLux is already open', 'It’s running in your browser at the moment. Close its black window first, then start CaelisLux again.']
      : ['error', 'CaelisLux had to stop', 'A part of it couldn’t start or stopped by itself. Start CaelisLux again. If that doesn’t help, install it again. Your account stays.'];
    dialog.showMessageBoxSync({ type, title: 'CaelisLux', message, detail, buttons: ['OK'], noLink: true });
    await stop();
  })();
}

/** Starts the backend and gives the address of the page. */
function startBackend() {
  const root = app.isPackaged ? path.join(process.resourcesPath, 'app.asar.unpacked') : app.getAppPath();
  const node = app.isPackaged ? path.join(process.resourcesPath, 'runtime', 'node.exe') : path.join(root, 'runtime', `node-v24.22.1-win-${process.arch}`, 'node.exe');
  const child = backend = spawn(node, [path.join(root, 'desktop', 'backend.mjs'), ...data ? [data] : []], {
    windowsHide: true, shell: false, cwd: root, env: backendEnvironment(process.env), stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  return new Promise((resolve, reject) => {
    let ready = false;
    const end = (error) => { clearTimeout(deadline); if (ready) fail(); else reject(error); };
    const deadline = setTimeout(() => end(new Error('The backend took too long.')), 15_000);
    child.on('message', (raw) => {
      const message = parseBackendMessage(raw);
      if (!message) return;
      if (!['ready', 'busy'].includes(message.type)) return onBackendMessage(child, message);
      if (ready) return;
      if (message.type === 'busy') return end(Object.assign(new Error('Another copy is open.'), { busy: true }));
      ready = true;
      clearTimeout(deadline);
      resolve(message.origin);
    });
    child.on('error', end);
    child.on('exit', () => end(new Error('The backend stopped.')));
  });
}

async function openWindow(origin) {
  // Everything the page loads stays in memory.
  pageSession = session.fromPartition(`caelislux-${randomUUID()}`, { cache: false });
  await pageSession.setProxy({ mode: 'direct' });
  const allowed = (contents, permission, requester, isMainFrame, media) => allowPermission(permission, { ownWindow: contents === window?.webContents, isMainFrame, url: contents?.getURL(), requester, origin, media });
  pageSession.setPermissionRequestHandler((contents, permission, callback, details) => callback(allowed(contents, permission, details.requestingUrl, details.isMainFrame, details.mediaTypes)));
  pageSession.setPermissionCheckHandler((contents, permission, requester, details) => allowed(contents, permission, requester, details.isMainFrame, details.mediaType));
  pageSession.setDisplayMediaRequestHandler((request, callback) => {
    const now = chosen;
    chosen = null; // each choice counts once
    const allowed = mayCapture({ ownFrame: Boolean(window) && request.frame === window.webContents.mainFrame, gesture: request.userGesture, origin, requester: request.securityOrigin, talking, chosen: now, offered });
    if (!allowed || !request.videoRequested) return callback(null);
    // The page asks for the sound without its own, or everyone would hear themselves.
    return callback({ video: { id: now.source, name: '' }, ...now.sound && request.audioRequested && { audio: 'loopback' } });
  });
  pageSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => callback({ cancel: !allowRequest(details.url, origin) }));
  pageSession.on('will-download', (event) => event.preventDefault()); // files are saved by the backend
  const available = screen.getPrimaryDisplay().workAreaSize;
  window = new BrowserWindow({
    width: Math.min(1320, available.width), height: Math.min(900, available.height), minWidth: 780, minHeight: 620, show: false,
    // The same colour as the page's own bar, --bar in lux.css or in your theme.
    titleBarStyle: 'hidden', titleBarOverlay: { color: colors.bar, symbolColor: colors.symbols, height: TITLE_BAR },
    title: 'CaelisLux', backgroundColor: colors.bar, autoHideMenuBar: true,
    webPreferences: { session: pageSession, sandbox: true, contextIsolation: true,
      nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
      webSecurity: true, allowRunningInsecureContent: false, webviewTag: false, devTools: !app.isPackaged,
      spellcheck: false, navigateOnDragDrop: false, safeDialogs: true,
      autoplayPolicy: 'no-user-gesture-required' }, // or nothing would be heard before the first click
  });
  window.setMenu(null);
  // No second window. A web address goes to the user's browser. The page has asked before, or they trust the site (trusted.mjs).
  window.webContents.setWindowOpenHandler(({ url }) => {
    const address = webAddress(url);
    if (address) shell.openExternal(address).catch(() => {});
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => { if (!allowRequest(url, origin) || !url.startsWith(`${origin}/`)) event.preventDefault(); });
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
  window.webContents.on('render-process-gone', () => fail());
  // The page counts unread messages in its title. The button in the taskbar blinks when there are more of them. Without
  // a window, there is no such button, but a notification.
  let unread = 0;
  window.on('page-title-updated', (event, title) => {
    const now = unreadIn(title);
    if (now > unread && !window.isFocused()) window.flashFrame(true);
    if (now > unread) tellNews(`${countText(now)}.`);
    unread = now;
    tray?.set(now);
  });
  window.on('focus', () => window.flashFrame(false));
  window.on('close', (event) => {
    const action = onClose({ background, visible: window.isVisible(), stopping });
    if (action === 'quit') return;
    event.preventDefault();
    if (action === 'hide') window.hide();
    else void askHowToClose();
  });
  window.on('session-end', () => void stop()); // Windows is shutting down
  window.on('closed', () => { window = null; void stop({ quit: true }); });
  window.once('ready-to-show', () => { if (!stopping && showAtStart) window?.show(); });
  await window.loadURL(origin);
}

// Only one window per account: a second start brings the first one to the front.
if (data) app.setPath('userData', data);
if (!app.requestSingleInstanceLock() || app.commandLine.hasSwitch('quit')) app.exit(); // at once, before Electron writes anything into the folder of the account
else {
  // What Electron itself keeps goes into a folder of its own, which is deleted at the end.
  profile = mkdtempSync(path.join(tmpdir(), PROFILE));
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.on('second-instance', (event, argv) => { if (argv.includes(QUIT)) void stop(); else if (!argv.includes(HIDDEN)) showWindow(); });
  app.on('before-quit', (event) => { if (!stopped) { event.preventDefault(); void stop(); } });
  app.on('window-all-closed', () => void stop());
  app.on('will-quit', () => {
    // Only the folder that this program has just made.
    if (path.dirname(profile) === path.resolve(tmpdir()) && path.basename(profile).startsWith(PROFILE)) {
      try { rmSync(profile, { recursive: true, force: true, maxRetries: 2 }); } catch { /* Windows may still hold a file. */ }
    }
  });
  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    try {
      const origin = await startBackend();
      const root = app.isPackaged ? path.join(process.resourcesPath, 'app.asar.unpacked') : app.getAppPath();
      tray = createTray({ Menu, Tray, nativeImage }, { file: path.join(root, 'app', 'public', 'icon.png'), open: showWindow, quit: () => void stop({ quit: true }),
        leave: () => tellBackend({ type: 'leave' }), unshare: () => tellBackend({ type: 'stop-sharing' }) });
      if (!stopping) await openWindow(origin);
      await removeOldProfiles();
    } catch (error) { fail(error.busy === true); }
  });
}
