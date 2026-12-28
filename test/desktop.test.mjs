import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { holdFile } from '../app/lib/lock.mjs';
import { createVault } from '../app/lib/vault.mjs';
import { createApp } from '../app/server.mjs';
import { webAddress as pageAddress } from '../app/public/links.mjs';
import { THEMES, paint } from '../app/public/look.mjs';
import { allowPermission, allowRequest, backendEnvironment, isLocalOrigin, onClose, parseBackendMessage, unreadIn, webAddress } from '../desktop/policy.mjs';
import { addDot, countText, createNews, createTray } from '../desktop/tray.mjs';
import { afterwards, temporaryFolder, until } from './helpers/world.mjs';

const origin = 'http://127.0.0.1:50001';

test('the window loads only its own page', () => {
  assert.equal(isLocalOrigin(origin), true);
  for (const wrong of [undefined, null, 5, 'http://localhost:50001', `${origin}/`, `${origin}/path`, `${origin}#x`, 'http://user:pass@127.0.0.1:50001', 'https://127.0.0.1:50001',
    'http://0.0.0.0:50001', 'http://127.0.0.1', 'http://127.0.0.1:65536', 'http://127.1:50001', 'file:///C:/secret']) assert.equal(isLocalOrigin(wrong), false, String(wrong));
  for (const own of [`${origin}/`, `${origin}/api/events`, `blob:${origin}/${randomUUID()}`, `ws://127.0.0.1:50001/voice/${'a'.repeat(64)}`, 'data:,', 'data:image/png;base64,AA==', 'data:image/gif;base64,AA==']) assert.equal(allowRequest(own, origin), true, own);
  for (const other of ['https://example.com/', 'http://127.0.0.1:50002/', 'http://localhost:50001/', 'http://127.0.0.1.evil.example:50001/', 'http://x@127.0.0.1:50001/', 'ws://127.0.0.1:50001/', 'ws://127.0.0.1:50002/voice/a', 'ws://example.com/voice/a', 'wss://127.0.0.1:50001/voice/a',
    'file:///C:/secret', 'javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'data:image/svg+xml,<svg/>', 'blob:https://example.com/id', 'blob:null/id', undefined]) assert.equal(allowRequest(other, origin), false, String(other));
  assert.equal(allowRequest(`${origin}/`, 'https://example.com'), false);
});

test('the window may only copy text, show videos in full screen, use the microphone and ask for a screen', () => {
  const own = { ownWindow: true, isMainFrame: true, url: `${origin}/`, requester: `${origin}/`, origin };
  for (const allowed of ['clipboard-sanitized-write', 'fullscreen', 'display-capture']) assert.equal(allowPermission(allowed, own), true);
  for (const other of ['notifications', 'media', 'geolocation', 'clipboard-read', 'openExternal', 'unknown']) assert.equal(allowPermission(other, own), false, other);
  for (const wrong of [{ ownWindow: false }, { isMainFrame: false }, { url: 'http://127.0.0.1:50002/' }, { url: undefined }, { requester: 'https://example.com/' }, { requester: '' }]) assert.equal(allowPermission('fullscreen', { ...own, ...wrong }), false);
  assert.equal(allowPermission('fullscreen'), false);
  // Only sound, and nothing together with it. The engine gives a list when the page asks, and a word when it looks for devices.
  for (const media of [['audio'], 'audio']) assert.equal(allowPermission('media', { ...own, media }), true);
  for (const media of [['video'], ['audio', 'video'], ['video', 'audio'], 'video', 'unknown', [], null, undefined]) assert.equal(allowPermission('media', { ...own, media }), false, String(media));
  assert.equal(allowPermission('media', { ...own, media: ['audio'], isMainFrame: false }), false);
});

test('links: only websites leave the window, and the page and the window agree on what that is', () => {
  for (const [address, opened] of [['https://example.org', 'https://example.org/'], ['http://192.168.1.50:8006/#v1', 'http://192.168.1.50:8006/#v1'], ['HTTPS://Example.org/a b"c', 'https://example.org/a%20b%22c']]) {
    assert.equal(webAddress(address), opened);
    assert.equal(pageAddress(address), opened);
  }
  for (const wrong of ['file:///C:/Windows/System32/calc.exe', 'javascript:alert(1)', 'ms-settings:privacy', 'caelislux://join/x', 'data:text/html,x', 'ftp://example.org', '\\\\server\\share', 'C:\\Windows\\calc.exe', 'about:blank',
    'https://bank.example@other.example/', 'https://:secret@other.example/', 'https://', '', null, undefined, {}, `https://example.org/${'a'.repeat(2000)}`, `https://example.org/${'é'.repeat(700)}`]) {
    assert.equal(webAddress(wrong), null, String(wrong));
    assert.equal(pageAddress(wrong), null, String(wrong));
  }
});

test('the window and its backend: a clean environment, exact messages, and the unread count', () => {
  assert.deepEqual(backendEnvironment({ Path: 'x', TEMP: 'y', NODE_OPTIONS: '--require bad.cjs', node_extra_ca_certs: 'bad', ELECTRON_RUN_AS_NODE: '1', SSLKEYLOGFILE: 'keys', OPENSSL_CONF: 'bad' }), { Path: 'x', TEMP: 'y' });
  assert.deepEqual(parseBackendMessage({ type: 'ready', origin }), { type: 'ready', origin });
  assert.deepEqual(parseBackendMessage({ type: 'busy' }), { type: 'busy' });
  for (const right of [{ type: 'background', on: null }, { type: 'background', on: true }, { type: 'startup', id: 3, on: false }, { type: 'request' }, { type: 'knock' }, { type: 'voice', on: true, call: false }, { type: 'call', on: true }, { type: 'sharing', on: false }, { type: 'sources', id: 4 }, { type: 'choose', source: 'window:1234:0', sound: true }, { type: 'colors', bar: '#161121', symbols: '#c49af5' }]) assert.deepEqual(parseBackendMessage(right), right);
  for (const wrong of [{ type: 'voice', on: null, call: false }, { type: 'voice', on: true }, { type: 'voice' }, { type: 'call' }, { type: 'call', on: true, from: 'x' }, { type: 'sharing' }, { type: 'sources' }, { type: 'choose', source: 'window:1234:0' }, { type: 'choose', source: 'screen:-3:0', sound: false }, { type: 'choose', source: 'file:1:0', sound: false }, { type: 'background' }, { type: 'background', on: 1 }, { type: 'startup', on: true }, { type: 'startup', id: '1', on: true }, { type: 'request', name: 'x' }, { type: 'colors', bar: '#161121' }, { type: 'colors', bar: 'red', symbols: '#c49af5' }]) assert.equal(parseBackendMessage(wrong), null);
  for (const wrong of [null, 'ready', [], {}, { type: 'ready' }, { type: 'ready', origin: 'https://example.com' }, { type: 'ready', origin, more: 1 }, { type: 'busy', origin }, { type: 'stop' }]) assert.equal(parseBackendMessage(wrong), null);
  for (const [title, count] of [['(3) Moon Club · CaelisLux', 3], ['(99+) x', 99], ['Moon Club (3) · CaelisLux', 0], ['CaelisLux', 0], ['(1234) x', 0]]) assert.equal(unreadIn(title), count, title);
});

test('closing the window: it asks once, then hides or quits, and Windows can always end it', () => {
  const open = { visible: true, stopping: false };
  assert.equal(onClose({ ...open, background: null }), 'ask');
  assert.equal(onClose({ ...open, background: true }), 'hide');
  assert.equal(onClose({ ...open, background: false }), 'quit');
  for (const background of [null, true, false]) {
    assert.equal(onClose({ background, visible: false, stopping: false }), 'quit');
    assert.equal(onClose({ background, visible: true, stopping: true }), 'quit');
  }
});

test('the icon beside the clock: a dot when something is new, and the number without any names', () => {
  const size = 16;
  const plain = Buffer.alloc(size * size * 4, 100);
  const marked = addDot(plain, size);
  const pixel = (x, y) => [...marked.subarray((y * size + x) * 4, (y * size + x) * 4 + 4)];
  assert.deepEqual(pixel(2, 2), [100, 100, 100, 100]);
  assert.deepEqual(pixel(11, 11), [0xf5, 0x6f, 0xd9, 255]);
  assert.equal(plain.every((byte) => byte === 100), true);
  const [did, made] = [[], []];
  let menu = null;
  const image = () => ({ resize: ({ width }) => ({ toBitmap: () => Buffer.alloc(width * width * 4), toPNG: () => Buffer.from('plain') }), toPNG: () => Buffer.from('dot'), addRepresentation(one) { made.push(one); } });
  class Tray {
    setImage() { did.push('image'); }
    setToolTip(text) { did.push(text); }
    setContextMenu(list) { menu = list; }
    on(kind, listener) { did.push(kind); this.click = listener; }
    destroy() { did.push('gone'); }
  }
  const tray = createTray({ Tray, Menu: { buildFromTemplate: (list) => list }, nativeImage: { createFromPath: image, createEmpty: image, createFromBitmap: image } }, { file: 'x', open() {}, quit() {}, leave: () => did.push('left'), unshare: () => did.push('stopped') });
  assert.ok(made.length > 8 && made.every(({ width, height, scaleFactor }) => width === height && width === 16 * scaleFactor));
  for (const count of [1, 3, 3, 99, 0]) tray.set(count);
  const labels = () => menu.map(({ label }) => label).filter(Boolean);
  assert.deepEqual(labels(), ['Open CaelisLux', 'Quit CaelisLux']);
  for (const on of [true, true]) tray.setVoice(on);
  assert.deepEqual(labels(), ['Open CaelisLux', 'Leave the voice channel', 'Quit CaelisLux']);
  menu[1].click();
  tray.setVoice(true, true);
  assert.deepEqual(labels(), ['Open CaelisLux', 'Stop sharing your screen', 'Leave the voice channel', 'Quit CaelisLux']);
  menu[1].click();
  tray.setVoice(true, false);
  tray.set(2);
  tray.setVoice(false);
  assert.equal(labels().length, 2);
  assert.deepEqual(did, ['click', 'CaelisLux', 'CaelisLux', 'image', 'CaelisLux: 1 new message', 'CaelisLux: 3 new messages', 'CaelisLux: many new messages', 'image', 'CaelisLux', 'CaelisLux: in a voice channel', 'left', 'CaelisLux: in a voice channel, sharing your screen', 'stopped', 'CaelisLux: in a voice channel', 'image', 'CaelisLux: in a voice channel, 2 new messages', 'CaelisLux: 2 new messages']);
  tray.set(0);
  did.length = 0;
  tray.setVoice(true, false, true);
  assert.deepEqual([labels()[1], did.at(-1)], ['Hang up', 'CaelisLux: in a call']);
  menu[1].click();
  tray.setVoice(true, false, false);
  assert.equal(labels()[1], 'Leave the voice channel');
  tray.close();
  tray.setVoice(true);
  tray.set(2); // the page's title still changes while everything ends
  assert.deepEqual(did, ['CaelisLux: in a call', 'left', 'CaelisLux: in a voice channel', 'gone']);
  assert.equal(countText(99), 'Many new messages');
});

test('notifications: the first at once, then at most one in a while with the latest news', async () => {
  const [shown, closed] = [[], []];
  const news = createNews({ pause: 80, show(text) { shown.push(text); return { close: () => closed.push(text) }; } });
  news.tell('1');
  await until(() => shown.length === 1, 'the first one');
  for (const text of ['2', '3', '4']) news.tell(text);
  assert.deepEqual(shown, ['1']);
  await until(() => shown.length === 2, 'the next one');
  assert.deepEqual([shown, closed], [['1', '4'], ['1']]);
  news.tell('5');
  news.clear();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.deepEqual([shown, closed], [['1', '4'], ['1', '4']]);

  // A call doesn't wait, and is gone when it's over. What was waiting still comes.
  for (const list of [shown, closed]) list.length = 0;
  news.tell('6');
  await until(() => shown.length === 1, 'the first one');
  news.tell('7');
  news.urgent('call');
  assert.deepEqual([shown, closed], [['6', 'call'], ['6']]);
  news.over('call');
  news.over('call');
  assert.deepEqual(closed, ['6', 'call']);
  await until(() => shown.length === 3, 'what was waiting');
  assert.deepEqual([shown, closed], [['6', 'call', '7'], ['6', 'call']]);
  news.over('call');
  assert.equal(closed.length, 2);
  news.clear();
});

test('only one copy at a time has an account file', async (t) => {
  const file = path.join(temporaryFolder(t), 'account.vault');
  const release = await holdFile(file);
  assert.equal(await holdFile(file), null);
  if (process.platform === 'win32') assert.equal(await holdFile(file.toUpperCase()), null); // the same file for Windows
  const other = await holdFile(`${file}2`);
  await release();
  const again = await holdFile(file);
  assert.ok(again && other);
  await Promise.all([again(), other()]);
});

test('closing right after a change still saves it', async (t) => {
  const kept = [];
  const slow = { name: 'slow', protect: async (key) => { await new Promise((done) => setTimeout(done, 80)); return key; }, unprotect: async (key) => key };
  const vault = createVault({ file: path.join(temporaryFolder(t), 'account.vault'), protector: slow });
  const app = await createApp({ vault });
  await app.opened;
  void vault.save({ marker: 1 }).then(() => kept.push('saved'));
  await app.close();
  assert.deepEqual(kept, ['saved']);
});

/** The next message of a kind from the backend. The answer to it can be sent at once. */
const heard = (child, type) => new Promise((resolve) => {
  const listen = (message) => { if (message.type === type) { child.off('message', listen); resolve(message); } };
  child.on('message', listen);
});

/** Starts the backend like the window does, with its own data folder. */
function startBackend(t, folder) {
  const child = fork(fileURLToPath(new URL('../desktop/backend.mjs', import.meta.url)), [folder], { env: backendEnvironment(process.env), execArgv: [], silent: true });
  const exited = once(child, 'exit').then(([code]) => code);
  afterwards(t, async () => { child.kill(); await exited; });
  return { child, exited, background: heard(child, 'background'), first: new Promise((resolve) => { child.on('message', (message) => { if (['ready', 'busy'].includes(message.type)) resolve(message); }); }) };
}

for (const how of ['the window asks it to stop', 'the window is gone']) {
  test(`the backend: shows the page for the window, holds the account, and ends when ${how}`, async (t) => {
    const folder = temporaryFolder(t);
    const { child, exited, first } = startBackend(t, folder);
    const ready = parseBackendMessage(await first);
    assert.equal(ready.type, 'ready');
    const html = await (await fetch(ready.origin)).text();
    assert.match(html, /<body class="desktop-app"/);
    assert.deepEqual(await startBackend(t, folder).first, { type: 'busy' });
    await until(() => existsSync(path.join(folder, 'account.vault')), 'the new account file', 20_000);
    if (how === 'the window is gone') child.disconnect();
    else child.send({ type: 'stop' });
    assert.equal(await exited, 0);
    await assert.rejects(fetch(ready.origin));
    const free = await holdFile(path.join(folder, 'account.vault'));
    assert.ok(free);
    await free();
  });
}

test('the backend remembers what closing the window means, and asks the window about starting with Windows', async (t) => {
  const folder = temporaryFolder(t);
  const start = async () => {
    const { child, exited, first, background } = startBackend(t, folder);
    const { origin: address } = await first;
    const token = /name="local-token" content="([0-9a-f]{64})"/.exec(await (await fetch(address)).text())[1];
    const headers = { 'X-Local-Token': token, 'X-Tab': 'test-tab-0123456789', 'Content-Type': 'application/json' };
    const events = await fetch(`${address}/api/events`, { headers });
    const ask = async (action, data) => (await fetch(`${address}/api/${action}`, { method: 'POST', headers, body: JSON.stringify(data) })).json();
    return { child, ask, on: (await background).on, stop: async () => { child.send({ type: 'stop' }); await events.body.cancel().catch(() => {}); assert.equal(await exited, 0); } };
  };
  const one = await start();
  assert.equal(one.on, null); // nobody has decided yet
  const question = heard(one.child, 'startup');
  const answer = one.ask('startup', { on: true });
  const { id, on } = await question;
  assert.equal(on, true);
  one.child.send({ type: 'startup', id, on: true });
  assert.deepEqual(await answer, { on: true });
  one.child.send({ type: 'background', on: true });
  await one.stop();

  const two = await start();
  assert.equal(two.on, true);
  const changed = heard(two.child, 'background');
  await two.ask('settings', { background: false });
  assert.equal((await changed).on, false);
  await two.stop();
  const three = await start();
  assert.equal(three.on, false);
  await three.stop();
});

test('what goes into the setup file: all code the backend needs, and nothing it doesn’t', () => {
  const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
  const settings = read('electron-builder.yml');
  const list = (name) => new RegExp(`^${name}:\\r?\\n((?:  - .*\\r?\\n)+)`, 'm').exec(settings)[1].match(/[^\s-]\S*$/gm);
  assert.deepEqual(list('asarUnpack'), ['desktop/backend.mjs', 'app/**/*', 'node/**/*', 'server/**/*', 'shared/**/*', 'package.json']);
  for (const entry of list('asarUnpack')) if (!entry.startsWith('desktop')) assert.ok(list('files').includes(entry), entry);
  // The backend reads only from these folders.
  const seen = new Set();
  const follow = (url) => {
    if (seen.has(url.href)) return;
    seen.add(url.href);
    for (const [, target] of readFileSync(url, 'utf8').matchAll(/^(?:import|export)[^;]*?from '(\.[^']+)'/gms)) follow(new URL(target, url));
  };
  follow(new URL('../desktop/backend.mjs', import.meta.url));
  const root = new URL('../', import.meta.url).href;
  for (const href of seen) assert.match(href.slice(root.length), /^(desktop\/backend\.mjs|app\/|node\/|shared\/|server\/lib\/erase\.mjs$)/);
  // The Node version stands in several places.
  const { version } = /\$caelisVersion = '(?<version>[\d.]+)'/.exec(read('scripts/ensure-node.ps1')).groups;
  for (const file of ['electron-builder.yml', 'desktop/main.mjs']) assert.ok(read(file).includes(`node-v${version}-win-`), file);
  assert.equal(Object.hasOwn(JSON.parse(read('package.json')), 'dependencies'), false);
  // Windows' buttons have to look like a part of the page's bar.
  const [, bar] = /--bar:(#[0-9a-f]{6});/.exec(read('app/public/lux.css'));
  assert.match(read('app/public/lux.css'), /\.desktop-app \.titlebar \{ background:var\(--bar\); \}/);
  assert.ok(read('desktop/main.mjs').includes(`colors = { bar: '${bar}', symbols: '${paint(THEMES[0].colors).window.symbols}' }`));
});
