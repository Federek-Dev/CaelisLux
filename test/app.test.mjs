import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, readdirSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRequests } from '../app/lib/friends/requests.mjs';
import { VaultError, createVault, filePermissionProtector } from '../app/lib/vault.mjs';
import { createApp } from '../app/server.mjs';
import { inspectPicture } from '../node/media.mjs';
import { newSecrets } from '../shared/identity.mjs';
import { RefusedError, memberNumber } from '../shared/protocol.mjs';
import { makeInviteLink } from '../shared/link.mjs';
import { TAB, testApp } from './helpers/app.mjs';
import { FAST, createFakeTorNetwork, testTor } from './helpers/friends.mjs';
import { makeGif } from './helpers/gif.mjs';
import { HOSTING_PORTS, afterwards, person, temporaryFolder, testServer, until } from './helpers/world.mjs';

/** A request with headers that fetch would not let us set. */
function rawRequest(origin, { path: target = '/', method = 'GET', headers = {} }) {
  return new Promise((resolve, reject) => {
    http.request(origin + target, { method, headers }, (response) => { response.resume(); resolve(response.statusCode); }).on('error', reject).end();
  });
}
const SETTLE = 150; // ms, see requests.mjs

test('two people join, chat, close the app and find their messages again', async (t) => {
  const server = await testServer(t);
  const folder = temporaryFolder(t);
  const vault = (name) => createVault({ file: path.join(folder, `${name}.vault`), protector: filePermissionProtector() });
  const mira = await testApp(t, { vault: vault('mira') });
  await mira.listen();
  await until(() => mira.last('state'));
  const { media, ...start } = mira.last('state');
  assert.match(media, /^\/media\/[0-9a-f]{64}\/$/);
  assert.deepEqual(start, { version: '1.2.3', ready: true, problem: null, blocked: [], trusted: [], sounds: true, typing: true, clean: true, requests: true, mailboxHint: true, backupHint: true, updates: true, autoUpdate: false, update: null, news: { version: '1.2.3', message: null, messages: [] }, background: false, status: 'online', unsaved: null, widths: { channels: null, members: null },
    profile: { name: '', username: null, bio: '', color: null, design: null, avatar: null, banner: null }, look: { theme: 'lux', own: [], text: null, headings: null, fonts: [] }, servers: [], friends: null, asking: [], hosting: null, backup: null, talk: null, call: null,
    voice: { input: null, output: null, inputVolume: 100, outputVolume: 100, gate: null, echo: true, noise: 'strong', boost: true, louder: false, deafScreens: false, screen: { height: 1080, rate: 30, sound: false, place: null } }, shortcuts: {} });
  assert.equal((await mira.ask('join', { link: server.link })).code, 'name-not-allowed'); // a name comes first
  await mira.ask('profile', { name: 'Mira' });
  assert.equal((await mira.ask('join', { link: server.link })).code, 'username-not-allowed'); // and a username
  await mira.ask('profile', { username: 'mira' });
  assert.deepEqual(await mira.ask('join', { link: server.link }), { status: 200, server: server.id, numbered: null });
  const channel = (await until(() => mira.last('server'))).channels[0].id;
  const { link } = await mira.ask('invite', { server: server.id, uses: null, days: 7 });
  assert.equal((await mira.ask('server/change', { server: server.id, name: '' })).code, 'server-name');
  assert.deepEqual(await mira.ask('server/change', { server: server.id, name: 'Moon Club' }), { status: 200 });
  await until(() => mira.last('server').name === 'Moon Club');
  assert.equal((await mira.ask('server/delete', { server: server.id, name: 'Test server' })).code, 'server-name-differs');

  const tom = await testApp(t, { vault: vault('tom') });
  await tom.listen();
  await tom.ask('profile', { name: 'Mira', username: 'Mira' }); // the same name is fine, the same username gets a number
  assert.deepEqual(await tom.ask('join', { link }), { status: 200, server: server.id, numbered: 'mira2' });
  assert.deepEqual(await tom.ask('profile', { username: 'tom' }), { status: 200, failed: [], numbered: [] });
  const nonce = 'AAAAAAAAAAAAAAAAAAAAAA';
  assert.equal((await tom.ask('send', { server: server.id, channel, nonce, text: 'Hi Mira <b>!</b>' })).message.text, 'Hi Mira <b>!</b>');
  assert.equal((await until(() => mira.last('message'))).message.text, 'Hi Mira <b>!</b>');
  await tom.app.close();
  await mira.app.close();

  const again = await testApp(t, { vault: vault('mira') });
  await again.listen();
  await until(() => again.last('server')?.state === 'online');
  assert.equal(again.last('server').channels[0].unread, 1);
  const retry = async (data) => { const { status, online } = await again.ask('retry', data); return [status, online]; };
  assert.deepEqual([await retry({ server: server.id }), await retry({})], [[200, true], [200, undefined]]);
  assert.notEqual((await retry({ server: 'x' }))[0], 200);
  const { messages } = await again.ask('open', { server: server.id, channel });
  assert.deepEqual(messages.map((message) => message.text), ['Hi Mira <b>!</b>']);
  await again.ask('read', { server: server.id, channel, message: messages[0].id });
  await until(() => again.last('server').channels[0].unread === 0);
  // No secret key ever goes to the page.
  const { secrets } = await vault('mira').open();
  for (const secret of Object.values(secrets)) assert.equal(JSON.stringify(again.events).includes(secret), false);
});

test('only this page can use the local part', async (t) => {
  const { app, headers, listen, ask } = await testApp(t);
  const own = headers();
  const json = { 'Content-Type': 'application/json' };
  const request = (options) => rawRequest(app.origin, options);
  assert.equal(await request({ headers: { Host: 'evil.example' } }), 403);
  assert.equal(await request({ headers: { Host: `localhost:${new URL(app.origin).port}` } }), 403);
  assert.equal(await request({ headers: { Origin: 'https://evil.example' } }), 403);
  assert.equal(await request({ headers: { 'Sec-Fetch-Site': 'cross-site' } }), 403);
  assert.equal(await request({ path: '/api/events' }), 403);
  assert.equal(await request({ path: '/api/events', headers: { ...own, 'X-Local-Token': 'f'.repeat(64) } }), 403);
  assert.equal(await request({ path: '/api/events', headers: { ...own, 'X-Tab': 'x' } }), 403);
  assert.equal(await request({ path: '/api/join', method: 'POST', headers: { ...own, ...json } }), 409); // no page is open yet
  assert.equal((await listen()).status, 200);
  assert.equal((await listen('another-tab-0123456789')).status, 409);
  assert.equal((await ask('retry', {}, 'another-tab-0123456789')).status, 409);
  assert.equal(await request({ path: '/api/settings', method: 'POST', headers: own }), 415); // a plain form from another site
  assert.equal(await request({ path: '/api/settings', headers: own }), 404);
  assert.equal(await request({ path: '/api/upload', method: 'POST', headers: { ...json, 'X-Server': 'x', 'X-Name': 'x' } }), 403);
  for (const wrong of ['nothing', 'constructor', '../server.mjs', 'account']) assert.equal((await ask(wrong)).status, 404, wrong);
  for (const wrong of ['/main.mjs?x', '/server.mjs', '/../server.mjs', '/shared/identity.mjs', '/%2e%2e/server.mjs']) assert.equal(await request({ path: wrong }), 404, wrong);
  assert.equal((await ask('open', { server: 5, channel: 1 })).status, 400);
  assert.equal((await ask('open', { server: 'x', channel: 1 })).status, 422);
  assert.equal((await ask('join', { link: 'x'.repeat(70_000), name: 'Tom' })).status, 413);
  const response = await fetch(app.origin);
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'; script-src 'self'; style-src 'self'/);
  // Only the thread for sound may run something that isn't JavaScript: RNNoise, which takes out noise.
  const [thread, filter] = await Promise.all(['sound-worker.mjs', 'rnnoise.wasm'].map((name) => fetch(`${app.origin}/${name}`)));
  assert.match(thread.headers.get('content-security-policy'), /default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'/);
  assert.doesNotMatch(filter.headers.get('content-security-policy'), /unsafe/);
  assert.equal(filter.headers.get('content-type'), 'application/wasm');
  assert.equal(response.headers.get('cache-control'), 'no-store, max-age=0');
});

test('a closed tab makes room for a new one', async (t) => {
  const { listen } = await testApp(t);
  const first = await listen();
  await first.stop();
  await until(async () => (await listen('another-tab-0123456789')).status === 200);
});

test('an account file that can’t be saved: the page hears of it, and it’s tried again', async (t) => {
  const vault = createVault();
  const { save } = vault;
  let full = false;
  vault.save = (data) => (full ? Promise.reject(new VaultError('Your account file couldn’t be saved.', 'write')) : save(data));
  const { listen, ask, last, events } = await testApp(t, { vault, saveAgainMs: 100 });
  await listen();
  await until(() => last('state')?.ready);
  full = true;
  assert.equal((await ask('settings', { sounds: false })).status, 422);
  await until(() => last('unsaved'), 'the warning');
  assert.match(last('unsaved'), /couldn’t be saved/);
  assert.equal((await ask('account/save')).status, 422);
  assert.equal(events.filter(([kind]) => kind === 'unsaved').length, 1); // told once, not at every attempt
  full = false;
  await until(() => last('unsaved') === null, 'the end of the warning');
  assert.equal((await vault.open()).sounds, false); // what couldn't be saved then
  assert.equal((await ask('account/save')).status, 200);
});

test('when even the first save fails, no empty account is written later', async (t) => {
  const vault = createVault();
  const saved = [];
  let full = true;
  vault.save = async (data) => { if (full) throw new VaultError('Your account file couldn’t be saved.', 'write'); saved.push(data); };
  const { listen, ask, last } = await testApp(t, { vault, saveAgainMs: 30 });
  await listen();
  await until(() => last('state')?.problem);
  full = false;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(saved, []);
  await ask('account/retry');
  await until(() => last('state').problem === null);
  assert.ok(saved.length && saved.every((data) => data?.secrets));
});

test('an account file that can’t be opened is kept, and starting over is a choice', async (t) => {
  const file = path.join(temporaryFolder(t), 'account.vault');
  await writeFile(file, 'damaged');
  const { listen, ask, last } = await testApp(t, { vault: createVault({ file, protector: filePermissionProtector() }) });
  await listen();
  await until(() => last('state')?.problem);
  assert.deepEqual([last('state').ready, last('state').problem.startOver], [true, true]);
  assert.equal((await ask('join', { link: 'x', name: 'y' })).status, 409);
  await ask('account/retry');
  assert.equal(await readFile(file, 'utf8'), 'damaged'); // still untouched
  await ask('account/start-over');
  await until(() => last('state').problem === null);
  assert.equal((await ask('account/start-over')).status, 409);
  const kept = (await readdir(path.dirname(file))).find((name) => name.includes('unreadable'));
  assert.equal(await readFile(path.join(path.dirname(file), kept), 'utf8'), 'damaged');
  await ask('settings', { sounds: false, typing: 'x' });
  const { sounds, typing } = await createVault({ file, protector: filePermissionProtector() }).open();
  assert.deepEqual([sounds, typing], [false, true]);
});

test('odd contents of the account file: broken servers are left out, unknown fields stay', async (t) => {
  const vault = createVault();
  await vault.save({ secrets: newSecrets(), future: 'kept', servers: [null, { id: 'x' }, { id: 'x', addresses: ['a.de'] }] });
  const { listen, ask, last } = await testApp(t, { vault });
  await listen();
  assert.deepEqual((await until(() => last('state'))).servers, []);
  await ask('settings', { sounds: true });
  assert.equal((await vault.open()).future, 'kept');
});

test('the widths of the columns are remembered, and odd ones are ignored', async (t) => {
  const vault = createVault();
  await vault.save({ secrets: newSecrets(), servers: [], widths: 'wide' });
  const first = await testApp(t, { vault });
  await first.listen();
  assert.deepEqual((await until(() => first.last('state'))).widths, { channels: null, members: null });
  await first.ask('settings', { widths: { channels: 312, members: null } });
  await first.ask('settings', { sounds: false }); // leaves them alone
  await first.app.close();
  const again = await testApp(t, { vault });
  await again.listen();
  assert.deepEqual((await until(() => again.last('state'))).widths, { channels: 312, members: null });
  for (const odd of [{ channels: 5, members: 1e9 }, { channels: '300', members: 250.5 }, []]) {
    await again.ask('settings', { widths: odd });
    assert.deepEqual((await vault.open()).widths, { channels: null, members: null });
  }
});

test('trusted websites are remembered, and only real names get into the list', async (t) => {
  const vault = createVault();
  await vault.save({ secrets: newSecrets(), servers: [], trusted: ['tiktok.com', 'https://a.example', 'xn--pple-43d.com', 5] });
  const first = await testApp(t, { vault });
  await first.listen();
  assert.deepEqual((await until(() => first.last('state'))).trusted, ['tiktok.com']);
  assert.deepEqual((await first.ask('site/trust', { site: 'a.example', on: true })).trusted, ['a.example', 'tiktok.com']);
  assert.deepEqual((await first.ask('site/trust', { site: 'a.example', on: true })).trusted, ['a.example', 'tiktok.com']);
  for (const site of ['xn--pple-43d.com', 'http://b.example', 'router', '192.168.1.1', '', null, ['b.example']]) assert.equal((await first.ask('site/trust', { site, on: true })).status, 400, String(site));
  assert.deepEqual((await first.ask('site/trust', { site: 'tiktok.com', on: false })).trusted, ['a.example']);
  await first.app.close();
  const again = await testApp(t, { vault });
  await again.listen();
  assert.deepEqual((await until(() => again.last('state'))).trusted, ['a.example']);
  for (let i = 0; i < 199; i++) await again.ask('site/trust', { site: `s${i}.example`, on: true });
  assert.match((await again.ask('site/trust', { site: 'one-more.example', on: true })).error, /list of trusted websites is full/);
  assert.equal((await again.ask('site/trust', { site: 'a.example', on: true })).status, 200); // it's in there already
});

test('files: sent without hidden data, shown by the browser, and saved without overwriting', async (t) => {
  const server = await testServer(t);
  const downloads = path.join(temporaryFolder(t), 'Lux');
  const shown = [];
  const { app, headers, events, listen, ask, last } = await testApp(t, { downloads, show: (file) => shown.push(file) });
  await listen();
  await ask('profile', { name: 'Mira', username: 'mira' });
  await ask('join', { link: server.link });
  const channel = (await until(() => last('server')?.channels.length && last('server'))).channels[0].id;
  const put = async (action, bytes, more) => {
    const response = await fetch(`${app.origin}/api/${action}`, { method: 'POST', headers: { ...headers(), 'Content-Type': 'application/octet-stream', ...more }, body: bytes });
    return { status: response.status, ...await response.json() };
  };
  const upload = (bytes, name) => put('upload', bytes, { 'X-Server': server.id, 'X-Name': encodeURIComponent(name), 'X-Key': 'k1' });
  const fixture = (name) => readFileSync(new URL(`fixtures/${name}`, import.meta.url));

  const picture = Buffer.concat([fixture('sample.png'), Buffer.from('the uncropped original')]);
  const video = fixture('video/phone.mp4');
  const list = [[picture, 'Ferie w górach.png'], [video, 'clip.mp4'], [Buffer.from('MZ'), 'run.exe']];
  const files = [];
  for (const [bytes, name] of list) files.push({ upload: (await upload(bytes, name)).upload, name });
  const { message } = await ask('send', { server: server.id, channel, nonce: 'AAAAAAAAAAAAAAAAAAAAAA', text: '', files, reply: null });
  assert.deepEqual(message.files.map(({ name, kind }) => [name, kind]), [['Ferie w górach.png', 'picture'], ['clip.mp4', 'video'], ['run.exe', 'file']]);
  assert.ok(events.some(([kind, value]) => kind === 'progress' && value.key === 'k1' && value.done === value.total));

  // The browser loads pictures and videos by address, videos also in parts. Other files never open in it.
  const address = (file, media = last('state').media) => `${app.origin}${media}${server.id}/${file.id}`;
  const seen = await fetch(address(message.files[0]));
  assert.equal(seen.headers.get('content-type'), 'image/png');
  assert.match(seen.headers.get('content-security-policy'), /sandbox/);
  assert.ok(Buffer.from(await seen.arrayBuffer()).equals(fixture('sample.png')));
  const part = await fetch(address(message.files[1]), { headers: { Range: 'bytes=4-7' } });
  assert.deepEqual([part.status, part.headers.get('content-range'), await part.text()], [206, 'bytes 4-7/9047', 'ftyp']);
  assert.equal(Buffer.from(await (await fetch(address(message.files[1]))).arrayBuffer()).includes('Holiday'), false);
  assert.equal((await fetch(address(message.files[1]), { headers: { Range: 'bytes=99999-' } })).status, 416);
  assert.equal((await fetch(address(message.files[2]))).status, 404);
  assert.equal((await fetch(address(message.files[0], `/media/${'0'.repeat(64)}/`))).status, 404);
  assert.equal((await fetch(address({ id: 'f'.repeat(64) }))).status, 422);
  assert.equal(await rawRequest(app.origin, { path: new URL(address(message.files[0])).pathname, headers: { 'Sec-Fetch-Site': 'cross-site' } }), 403);

  const { upload: unwanted } = await upload(Buffer.from('x'), 'x.txt');
  assert.equal((await ask('upload/cancel', { server: server.id, upload: unwanted })).status, 200);
  assert.equal((await ask('send', { server: server.id, channel, nonce: 'BBBBBBBBBBBBBBBBBBBBBA', text: '', files: [{ upload: unwanted, name: 'x' }], reply: null })).code, 'upload-unknown');

  const save = (file, name, sure) => ask('file/save', { server: server.id, file: file.id, name, key: 's', sure });
  for (const sure of [undefined, false, 'yes']) assert.equal((await save(message.files[2], '..\\run.exe', sure)).code, 'program'); // the page asks first
  assert.match((await save(message.files[2], 'holiday.lnk', true)).error, /doesn’t save it/);
  await assert.rejects(readdir(downloads), { code: 'ENOENT' }); // nothing was written yet
  const first = await save(message.files[2], '..\\run.exe', true);
  const second = await save(message.files[2], '..\\run.exe', true);
  assert.deepEqual([first.name, second.name], ['_run.exe', '_run (1).exe']);
  assert.equal(await readFile(path.join(downloads, '_run.exe'), 'utf8'), 'MZ');
  if (process.platform === 'win32') assert.match(await readFile(`${path.join(downloads, '_run.exe')}:Zone.Identifier`, 'utf8'), /ZoneId=3/);
  await ask('file/show', { saved: second.saved });
  assert.deepEqual(shown, [path.join(downloads, '_run (1).exe')]);
  assert.equal((await ask('file/show', { saved: 99 })).status, 404);

  // A real picture that carries a script, with the name of a program: it can't be saved as one, whatever the server says.
  await ask('settings', { clean: false });
  const gif = makeGif({ width: 20, height: 20, frames: 1 });
  const script = Buffer.from('<script>alert(1)</script>');
  const palette = 13 + 3 * 128;
  const both = Buffer.concat([gif.subarray(0, palette), Buffer.from([0x21, 0xfe, script.length]), script, Buffer.from([0]), gif.subarray(palette)]);
  const { message: trick } = await ask('send', { server: server.id, channel, nonce: 'CCCCCCCCCCCCCCCCCCCCCA', text: '', files: [{ upload: (await upload(both, 'cute.hta')).upload, name: 'cute.hta' }], reply: null });
  assert.deepEqual([trick.files[0].kind, trick.files[0].name], ['picture', 'cute.hta.gif']);
  assert.equal((await save(trick.files[0], 'cute.hta')).name, 'cute.hta.gif');
  assert.ok((await readFile(path.join(downloads, 'cute.hta.gif'))).equals(both));
  await ask('settings', { clean: true });

  // A video that can't be cleaned isn't sent, unless that is switched off.
  assert.match((await upload(video.subarray(0, 900), 'broken.mp4')).error, /hidden data from “broken.mp4”/);
  await ask('settings', { clean: false });
  assert.equal((await upload(video.subarray(0, 900), 'broken.mp4')).status, 200);
});

test('your profile: kept in the account file, and every server has the same one', async (t) => {
  const [one, two] = [await testServer(t), await testServer(t)];
  const vault = createVault();
  const { app, headers, listen, ask, last } = await testApp(t, { vault });
  await listen();
  const picture = async (part, name, body = readFileSync(new URL(`fixtures/${name}`, import.meta.url))) => {
    const response = await fetch(`${app.origin}/api/profile/picture`, { method: 'POST', headers: { ...headers(), 'Content-Type': 'application/octet-stream', 'X-Part': part }, body });
    return { status: response.status, ...await response.json() };
  };
  await ask('profile', { name: 'Mira', username: 'mira' });
  await ask('join', { link: one.link });
  const { picture: avatar } = await picture('avatar', 'animated.gif');
  assert.match(avatar, /^[0-9a-f]{64}$/);
  assert.equal((await picture('avatar', 'video/phone.mp4')).code, 'picture-not-allowed');
  assert.equal((await picture('other', 'sample.png')).status, 422);
  assert.equal((await ask('profile', { avatar: 'f'.repeat(64) })).code, 'picture-not-allowed');
  assert.deepEqual(await ask('profile', { bio: 'Hi!', color: '#ff8800', design: 'waves', avatar }), { status: 200, failed: [], numbered: [] });
  assert.deepEqual(last('profile'), { name: 'Mira', username: 'mira', bio: 'Hi!', color: '#ff8800', design: 'waves', avatar, banner: null });
  assert.equal((await fetch(`${app.origin}${last('state').media}me/${avatar}`)).headers.get('content-type'), 'image/gif');
  const mine = () => last('server')?.members.find((member) => member.name === 'Mira');
  await until(() => mine()?.avatar === avatar);

  // A server that you join later gets it by itself.
  await ask('join', { link: two.link });
  await until(() => last('server').id === two.id && mine()?.avatar === avatar && mine().bio === 'Hi!');
  assert.equal((await ask('profile', { bio: 'x'.repeat(400) })).code, 'bio-not-allowed');

  // The biggest ones have to get through every door: the page's request, the account file and both servers.
  const { picture: banner } = await picture('banner', null, makeGif({ width: 960, height: 320, frames: 25 }));
  assert.deepEqual(await ask('profile', { banner }), { status: 200, failed: [], numbered: [] });
  await until(() => last('server').members.find((member) => member.name === 'Mira').banner === banner);
  assert.equal((await picture('avatar', null, makeGif({ width: 480, height: 480, frames: 24 }))).code, 'picture-not-allowed');
  await ask('profile', { avatar: null });
  assert.deepEqual((({ bio, avatar: gone }) => [bio, gone])((await vault.open()).profile), ['Hi!', null]);
});

test('the picture of a server: chosen by its owner, and still there without a connection', async (t) => {
  const server = await testServer(t);
  const vault = createVault();
  const first = await testApp(t, { vault });
  await first.listen();
  const choose = async (body) => {
    const response = await fetch(`${first.app.origin}/api/server/picture`, { method: 'POST', headers: { ...first.headers(), 'Content-Type': 'application/octet-stream', 'X-Server': server.id }, body });
    return { status: response.status, ...await response.json() };
  };
  const show = async ({ app, last }, picture) => { const response = await fetch(`${app.origin}${last('state').media}${server.id}/${picture}`); return [response.status, Buffer.from(await response.arrayBuffer())]; };
  await first.ask('profile', { name: 'Mira', username: 'mira' });
  await first.ask('join', { link: server.link });
  await until(() => first.last('server')?.state === 'online');
  assert.deepEqual([first.last('server').picture, first.last('server').pictures], [null, true]);
  assert.equal((await choose(Buffer.from('<svg/>'))).code, 'picture-not-allowed');

  const png = readFileSync(new URL('fixtures/sample.png', import.meta.url));
  assert.deepEqual(await choose(png), { status: 200 });
  const picture = await until(() => first.last('server').picture);
  const [status, bytes] = await show(first, picture);
  assert.equal(status, 200);
  assert.equal(inspectPicture(bytes).mime, 'image/png');
  await until(async () => (await vault.open()).servers[0].picture?.id === picture);
  await first.app.close();

  // The next start, while the server is off.
  await server.close();
  const second = await testApp(t, { vault });
  await second.listen();
  assert.equal((await until(() => second.last('state')?.servers[0])).picture, picture);
  assert.deepEqual(await show(second, picture), [200, bytes]);
  await second.app.close();

  // A big GIF isn't kept in the account file, and a picture that was taken away goes from there too.
  const again = await testServer(t, { folder: server.folder, port: server.port });
  const third = await testApp(t, { vault });
  await third.listen();
  await until(() => third.last('server')?.state === 'online');
  const gif = makeGif({ width: 256, height: 256, frames: 12 });
  assert.ok(gif.length > 300_000);
  await fetch(`${third.app.origin}/api/server/picture`, { method: 'POST', headers: { ...third.headers(), 'Content-Type': 'application/octet-stream', 'X-Server': server.id }, body: gif });
  const moving = await until(() => third.last('server').picture !== picture && third.last('server').picture);
  assert.equal((await show(third, moving))[0], 200);
  assert.equal((await vault.open()).servers[0].picture, undefined);
  assert.deepEqual(await third.ask('server/picture/remove', { server: server.id }), { status: 200 });
  await until(() => third.last('server').picture === null);
  await again.close();
});

/** What your servers call you, once they are all online. */
async function namesOf({ events }, servers) {
  const now = (id) => events.findLast(([kind, value]) => (kind === 'server' && value.id === id) || (kind === 'state' && value.servers.some((entry) => entry.id === id)));
  return Promise.all(servers.map(({ id }) => until(() => {
    const [kind, value] = now(id) ?? [];
    const entry = kind === 'state' ? value.servers.find((one) => one.id === id) : value;
    return entry?.state === 'online' && entry.members.find((member) => member.id === entry.you)?.name;
  })));
}

test('one server only: muted, its privacy, and everything read', async (t) => {
  const server = await testServer(t);
  const folder = temporaryFolder(t);
  const vault = () => createVault({ file: path.join(folder, 'account.vault'), protector: filePermissionProtector() });
  const mira = await testApp(t, { vault: vault() });
  await mira.listen();
  await mira.ask('profile', { name: 'Mira', username: 'mira' });
  await mira.ask('join', { link: server.link });
  const place = (app = mira) => app.last('server');
  await until(() => place()?.state === 'online', 'the server');
  const choices = ({ muted, typing, requests }) => ({ muted, typing, requests });
  const usual = { muted: null, typing: true, requests: true };
  assert.deepEqual(choices(place()), usual);
  const { invite } = await mira.ask('invite', { server: server.id, uses: 1, days: 1 }).then(({ link }) => ({ invite: link }));
  const tom = await person('Tom', newSecrets(), 'tom').signIn(t, { link: invite });

  // Quiet for a while, for good, or not any more.
  const later = Date.now() + 60_000;
  for (const until_ of [later, true, null]) {
    assert.equal((await mira.ask('server/mute', { server: server.id, until: until_ })).status, 200);
    await until(() => place().muted === until_, 'the change');
  }
  for (const odd of [0, -5, 'soon', false, undefined, Date.now() + 1e12]) assert.equal((await mira.ask('server/mute', { server: server.id, until: odd })).status, 400);
  for (const odd of [{ typing: 1 }, { requests: null }]) assert.equal((await mira.ask('server/privacy', { server: server.id, ...odd })).status, 400);
  assert.deepEqual(choices(place()), usual);

  // Typing is only shown where you want it.
  const channel = tom.welcome.channels[0].id;
  const writes = async (text) => {
    await mira.ask('typing', { server: server.id, channel });
    await mira.ask('send', { server: server.id, channel, nonce: Buffer.from(text.padEnd(16)).toString('base64url'), text, files: [], reply: null });
    assert.equal((await tom.next('message')).message.text, text);
    return tom.events.splice(0).filter(({ kind }) => kind === 'typing').length;
  };
  assert.equal(await writes('One'), 1);
  await mira.ask('server/privacy', { server: server.id, typing: false });
  assert.equal(await writes('Two'), 0);
  await mira.ask('server/privacy', { server: server.id, typing: true });
  assert.equal(await writes('Three'), 1);

  // What an admin can find out about someone.
  const { number } = place().members.find(({ id }) => id === tom.welcome.you);
  assert.equal(place().numbers && memberNumber(number) === number, true);
  await tom.ask('me.rename', { name: 'Thomas' });
  const { past } = await mira.ask('member/past', { server: server.id, member: tom.welcome.you });
  assert.deepEqual([past.names.map(({ name }) => name), past.banned, past.invited.by.name, past.invited.others], [['Tom'], false, 'Mira', []]);
  assert.equal((await mira.ask('member/past', { server: server.id, member: 'x' })).status, 400);

  // All channels are read at once.
  await mira.ask('channel/create', { server: server.id, name: 'Music', topic: '' });
  const music = (await tom.next('channels')).channels.find(({ name }) => name === 'Music').id;
  for (const where of [channel, channel, music]) await tom.ask('message.send', { channel: where, nonce: Buffer.from(`${where}${Math.random()}`.padEnd(16).slice(0, 16)).toString('base64url'), text: 'News' });
  const unread = (app) => place(app).channels.map((entry) => entry.unread);
  await until(() => unread().join() === '2,1', 'the new messages');
  assert.equal((await mira.ask('server/read', { server: server.id })).status, 200);
  await until(() => unread().join() === '0,0', 'the end of the numbers');

  // Everything is still so after a restart.
  await mira.ask('server/mute', { server: server.id, until: true });
  await mira.ask('server/privacy', { server: server.id, requests: false });
  await mira.app.close();
  const again = await testApp(t, { vault: vault() });
  await again.listen();
  await until(() => again.last('server')?.state === 'online', 'the server');
  assert.deepEqual(choices(place(again)), { muted: true, typing: true, requests: false });
  assert.deepEqual(unread(again), [0, 0]);
});

test('your status: the same on all servers, quiet when it should be, and kept', async (t) => {
  const servers = [await testServer(t), await testServer(t)];
  const folder = temporaryFolder(t);
  const vault = () => createVault({ file: path.join(folder, 'account.vault'), protector: filePermissionProtector() });
  const mira = await testApp(t, { vault: vault() });
  await mira.listen();
  assert.equal((await until(() => mira.last('state'), 'the state')).status, 'online');
  await mira.ask('profile', { name: 'Mira', username: 'mira' });
  const others = [];
  for (const server of servers) {
    await mira.ask('join', { link: server.link });
    const { link } = await until(async () => { const answer = await mira.ask('invite', { server: server.id, uses: 1, days: 1 }); return answer.status === 200 && answer; }, 'the link');
    others.push(await person('Tom', newSecrets(), 'tom').signIn(t, { link }));
  }
  const you = (app, index) => { const found = app.events.findLast(([kind, value]) => kind === 'server' && value.id === servers[index].id)[1]; return { statuses: found.statuses, ...found.members.find(({ id }) => id === found.you) }; };
  const told = async () => { const list = []; for (const one of others) { const { online, status } = await one.next('presence'); list.push(online ? status : 'offline'); } return list.join(); };
  for (const status of ['busy', 'hidden', 'away']) {
    assert.equal((await mira.ask('status', { status })).status, 200);
    assert.equal(mira.last('status'), status);
    const shown = status === 'hidden' ? 'offline' : status;
    assert.equal(await told(), `${shown},${shown}`);
    for (const index of [0, 1]) await until(() => { const { online, status: now, statuses } = you(mira, index); return statuses && online === (status !== 'hidden') && (now ?? 'offline') === shown; }, 'your own line');
  }
  for (const odd of [undefined, 'offline', 7, ['busy']]) assert.equal((await mira.ask('status', { status: odd })).status, 400);

  // Whoever looks offline isn't shown as typing.
  await mira.ask('status', { status: 'hidden' });
  await told();
  const channel = others[0].welcome.channels[0].id;
  await mira.ask('typing', { server: servers[0].id, channel });
  await mira.ask('send', { server: servers[0].id, channel, nonce: 'AAAAAAAAAAAAAAAAAAAAAA', text: 'Hi', files: [], reply: null });
  await others[0].next('message');
  assert.deepEqual(others[0].events.filter(({ kind }) => kind === 'typing'), []);

  // Clicking around faster than a server takes it: the last choice still arrives.
  for (let i = 0; i < 14; i++) await mira.ask('status', { status: i % 2 ? 'busy' : 'online' });
  await mira.ask('status', { status: 'away' });
  await until(() => others.every((one) => one.events.findLast(({ kind }) => kind === 'presence')?.status === 'away'), 'the last status');

  // "Do not disturb" and "Look offline" stay, and nobody sees you as online in between. "Be right back" ends with a new start.
  let app = mira;
  for (const [before, after] of [['busy', 'busy'], ['hidden', 'hidden'], ['away', 'online']]) {
    const now = () => others.map((one) => { const found = one.events.findLast(({ kind }) => kind === 'presence'); return found && (found.online ? found.status : 'offline'); });
    await app.ask('status', { status: before });
    await until(() => now().every((seen) => seen === (before === 'hidden' ? 'offline' : before)), 'the status before');
    await app.app.close();
    await until(() => now().every((seen) => seen === 'offline'), 'the end');
    for (const one of others) one.events.length = 0;
    app = await testApp(t, { vault: vault() });
    await app.listen();
    assert.equal((await until(() => app.last('state'), 'the state')).status, after);
    await until(() => servers.every(({ id }) => app.events.findLast(([kind, value]) => kind === 'server' && value.id === id)?.[1].state === 'online'), 'the servers');
    if (after === 'hidden') {
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(others.flatMap((one) => one.events), []);
    } else assert.equal(await told(), `${after},${after}`);
  }
});

test('your name: one for all servers, and another one where you want it', async (t) => {
  const servers = [await testServer(t), await testServer(t)];
  const [one, two] = servers;
  const vault = createVault();
  const mira = await testApp(t, { vault });
  await mira.listen();
  const called = (...names) => until(async () => (await namesOf(mira, servers)).join() === names.join(), names.join());
  assert.equal((await mira.ask('profile', { name: 'x' })).code, 'name-not-allowed');
  await mira.ask('profile', { name: 'Mira', username: 'mira' });
  for (const { link } of servers) await mira.ask('join', { link });
  await called('Mira', 'Mira');
  assert.deepEqual(await mira.ask('profile', { name: 'Mira Star' }), { status: 200, failed: [], numbered: [] });
  await called('Mira Star', 'Mira Star');

  // A name for one server stays when the one in the profile changes, until you give it up.
  await mira.ask('rename', { server: two.id, name: 'Boss' });
  await mira.ask('profile', { name: 'Luna' });
  await called('Luna', 'Boss');
  await mira.ask('rename', { server: two.id, name: null });
  await called('Luna', 'Luna');

  // Someone else may have the same name.
  const tom = await testApp(t);
  await tom.listen();
  await tom.ask('profile', { name: 'Tom', username: 'tom' });
  await tom.ask('join', { link: (await mira.ask('invite', { server: one.id, uses: null, days: 7 })).link });
  assert.deepEqual(await mira.ask('profile', { name: 'Tom' }), { status: 200, failed: [], numbered: [] });
  await until(() => tom.last('server')?.members.filter(({ name }) => name === 'Tom').length === 2);
});

test('your username: the same everywhere, with a number where it is taken, and you can change it', async (t) => {
  const servers = [await testServer(t, { name: 'One' }), await testServer(t, { name: 'Two' }), await testServer(t, { name: 'Three' })];
  const [one, two, three] = servers;
  const mira = await testApp(t);
  await mira.listen();
  const now = (id) => mira.events.findLast(([kind, value]) => kind === 'server' && value.id === id)?.[1].username;
  assert.equal((await mira.ask('profile', { username: 'mi ra' })).code, 'username-not-allowed');
  await mira.ask('profile', { name: 'Mira', username: 'luna' });
  assert.equal((await mira.ask('join', { link: one.link })).numbered, null);

  // On the second server, someone else already has it.
  const owner = await person('Luna', newSecrets(), 'luna').signIn(t, { link: two.link });
  const answer = await owner.ask('invite.create', {});
  const link = makeInviteLink({ serverId: two.id, addresses: two.addresses, code: answer.invite.code });
  assert.equal((await mira.ask('join', { link })).numbered, 'luna2');
  await until(() => now(one.id) === 'luna' && now(two.id) === 'luna2');
  assert.equal(mira.last('profile').username, 'luna');

  // A new one goes to all servers. Another one on the same day has to wait, but you can always go back.
  assert.deepEqual(await mira.ask('profile', { username: 'stella' }), { status: 200, failed: [], numbered: [] });
  await until(() => now(one.id) === 'stella' && now(two.id) === 'stella');
  const early = await mira.ask('profile', { username: 'sol' });
  assert.deepEqual(early.failed.map(({ server, code }) => [server, code]), [['One', 'username-wait'], ['Two', 'username-wait']]);
  assert.deepEqual(await mira.ask('profile', { username: 'luna' }), { status: 200, failed: [], numbered: [{ server: 'Two', username: 'luna2' }] });
  await until(() => now(one.id) === 'luna' && now(two.id) === 'luna2');

  // Another one for a single server stays there, until you want the usual one again.
  await mira.ask('join', { link: three.link });
  assert.equal((await mira.ask('username', { server: three.id, username: 'x' })).code, 'username-not-allowed');
  assert.equal((await mira.ask('username', { server: three.id, username: '@Moon' })).status, 200);
  await mira.ask('profile', { username: 'stella' });
  await until(() => now(one.id) === 'stella' && now(three.id) === 'moon');
  assert.equal((await mira.ask('username', { server: three.id, username: null })).code, 'username-wait');
  await mira.ask('profile', { username: 'luna' });
  assert.equal((await mira.ask('username', { server: three.id, username: null })).status, 200);
  await until(() => now(three.id) === 'luna');
});

test('a server you come back to gets your present username', async (t) => {
  const server = await testServer(t);
  const tom = await person('Tom', newSecrets(), 'tom').signIn(t, { link: server.link });
  const { invite } = await tom.ask('invite.create', {});
  const link = makeInviteLink({ serverId: server.id, addresses: server.addresses, code: invite.code });
  const mira = await testApp(t);
  await mira.listen();
  await mira.ask('profile', { name: 'Mira', username: 'mira' });
  await mira.ask('join', { link });
  await mira.ask('leave', { server: server.id });
  assert.equal((await mira.ask('profile', { username: 'luna' })).status, 200);
  await mira.ask('join', { link });
  await until(() => mira.last('server')?.state === 'online' && mira.last('server').username === 'luna');
  assert.equal(mira.last('server').needsUsername, false);
});

test('your username when you joined before usernames existed', async (t) => {
  const servers = [await testServer(t, { name: 'One' }), await testServer(t, { name: 'Two' })];
  const [one, two] = servers;
  // Tom has "tom" on the second server. Mira joined both with an older app.
  const tom = await person('Tom', newSecrets(), 'tom').signIn(t, { link: two.link });
  const { invite } = await tom.ask('invite.create', {});
  const mira = person('Mira');
  await mira.signIn(t, { link: one.link });
  await mira.signIn(t, { link: makeInviteLink({ serverId: two.id, addresses: two.addresses, code: invite.code }) });
  const vault = createVault();
  await vault.save({ secrets: mira.secrets, profile: { name: 'Mira' }, servers: servers.map(({ id, addresses }) => ({ id, addresses, name: 'Server', joined: 1 })) });
  const app = await testApp(t, { vault });
  await app.listen();
  const now = (id) => app.events.findLast(([kind, value]) => kind === 'server' && value.id === id)?.[1];
  await until(() => servers.every(({ id }) => now(id)?.state === 'online' && now(id).needsUsername));

  assert.equal((await app.ask('username', { server: two.id, username: 'tom' })).code, 'username-taken');
  assert.equal((await app.ask('username', { server: two.id, username: null })).code, 'username-not-allowed'); // there is no usual one yet
  assert.equal(app.last('profile')?.username ?? null, null);
  assert.deepEqual(await app.ask('profile', { username: 'tom' }), { status: 200, failed: [], numbered: [{ server: 'Two', username: 'tom2' }] });
  await until(() => now(one.id).username === 'tom' && now(two.id).username === 'tom2' && servers.every(({ id }) => !now(id).needsUsername));
  assert.equal((await app.ask('username', { server: two.id, username: 'tommy' })).status, 200);
  await until(() => now(two.id).username === 'tommy');
  assert.equal(app.last('profile').username, 'tom');
  for (const username of [null, 'tom2', 'tommy']) assert.equal((await tom.next('member')).member.username, username);
  assert.deepEqual((await vault.open()).servers.map(({ username, usernameFor }) => [username, usernameFor]), [['tom', 'tom'], ['tommy', null]]);
});

test('your name in an account file from before it was part of the profile', async (t) => {
  const servers = [await testServer(t), await testServer(t)];
  const first = await testApp(t, { vault: createVault() });
  await first.listen();
  await first.ask('profile', { name: 'Mira', username: 'mira', bio: 'Hi' });
  for (const { link } of servers) await first.ask('join', { link });
  await first.ask('rename', { server: servers[1].id, name: 'Boss' });
  await namesOf(first, servers);
  await first.app.close();
  const older = async (change) => {
    const vault = createVault();
    // Such a file had the last name outside of the profile, and no word on whose name it is.
    const data = await first.vault.open();
    const { name, ...profile } = data.profile;
    await vault.save({ ...data, name, profile, servers: change(data.servers.map(({ ownName, ...entry }) => entry)) });
    const app = await testApp(t, { vault });
    await app.listen();
    return { ...app, vault };
  };

  // Several servers: where the name is a different one, it stays that way.
  const several = await older((list) => list);
  assert.deepEqual(await namesOf(several, servers), ['Mira', 'Boss']);
  assert.equal(several.last('state').profile.name, 'Mira');
  await until(async () => (await several.vault.open()).servers.every((entry) => entry.ownName !== undefined));
  assert.deepEqual(await several.vault.open().then((data) => [data.name, data.profile.name, data.profile.bio, data.servers.map((entry) => entry.ownName)]), [undefined, 'Mira', 'Hi', [false, true]]);
  await several.app.close();

  // Only one: the name you go by there is your name.
  const single = await older((list) => list.slice(1));
  assert.deepEqual(await namesOf(single, servers.slice(1)), ['Boss']);
  await until(() => (single.last('profile') ?? single.last('state').profile).name === 'Boss');
});

test('private chats: two people without a server, with pictures, and still there after a restart', async (t) => {
  const network = createFakeTorNetwork();
  const start = async (name, vault = createVault(), folder = temporaryFolder(t)) => {
    const one = await testApp(t, { vault, friends: { folder, tor: await testTor(t, { network }), times: FAST, publishing: { publishTimeoutMs: 3000, settleMs: 200 } } });
    await one.listen();
    await one.ask('profile', { name });
    return { ...one, vault, folder, friends: () => one.last('friends') ?? one.last('state').friends };
  };
  const [mira, tom] = [await start('Mira', createVault({ file: path.join(temporaryFolder(t), 'account.vault'), protector: filePermissionProtector() })), await start('Tom')];
  assert.equal((await tom.ask('friend/add', { code: 'nonsense' })).status, 422);
  assert.equal((await mira.ask('open', { server: 'friends', channel: 2 })).status, 422);
  await mira.ask('friend/code');
  const { text } = await until(() => mira.friends().code?.state === 'ready' && mira.friends().code, 'the code');
  assert.equal((await tom.ask('friend/add', { code: text })).friend, 2);
  await until(() => mira.last('befriended')?.name === 'Tom', 'the news');

  await mira.ask('settings', { clean: false }); // so the bytes can be compared
  const gif = makeGif({ width: 30, height: 20, frames: 2 });
  const response = await fetch(`${mira.app.origin}/api/upload`, { method: 'POST', body: gif,
    headers: { ...mira.headers(), 'Content-Type': 'application/octet-stream', 'X-Server': 'friends', 'X-Channel': '2', 'X-Name': 'hello.gif', 'X-Key': 'k' } });
  const { upload } = await response.json();
  const sent = await mira.ask('send', { server: 'friends', channel: 2, nonce: 'AAAAAAAAAAAAAAAAAAAAAA', text: 'Look!', files: [{ upload, name: 'hello.gif' }], reply: null });
  assert.equal(sent.message.files[0].kind, 'picture');
  const { message } = await until(() => tom.last('changed'), 'the picture');
  const picture = await fetch(`${tom.app.origin}${tom.last('state').media}friends/${message.files[0].id}`);
  assert.equal(picture.headers.get('content-type'), 'image/gif');
  assert.ok(Buffer.from(await picture.arrayBuffer()).equals(gif));
  await tom.ask('typing', { server: 'friends', channel: 2 });
  await until(() => mira.last('typing')?.server === 'friends', 'the typing');
  assert.deepEqual((await mira.ask('friend/checked', { friend: 2, checked: true })), { status: 200 });

  await mira.app.close();
  const again = await start('Mira', mira.vault, mira.folder);
  const { messages } = await again.ask('open', { server: 'friends', channel: 2 });
  assert.deepEqual(messages.map(({ text: words, from }) => [words, from]), [['Look!', 1]]);
  assert.equal(again.friends().friends[0].checked, true);
  await until(() => again.friends().members[1].online, 'Tom');
  assert.equal((await again.ask('friend/clear', { friend: 2 })).status, 200);
  // Someone who isn't there can't be blocked.
  assert.equal((await tom.ask('block', { friend: 7 })).code, 'channel-unknown');
  // Removing keeps the chat, and both can ask to be friends again. Deleting the chat ends that too.
  assert.equal((await again.ask('friend/remove', { friend: 2 })).status, 200);
  await until(() => tom.friends().members[1].ended, 'the end');
  await until(() => !again.friends().friends.length, 'the new list');
  assert.equal(again.friends().channels.length, 1);
  assert.equal((await tom.ask('friend/again', { friend: 2 })).status, 200);
  assert.deepEqual(await until(() => again.last('again'), 'the request'), { friend: 2 });
  assert.equal((await again.ask('friend/again/end', { friend: 2 })).status, 200);
  await until(() => tom.friends().members[1].declined, 'the no');
  assert.equal((await again.ask('friend/remove', { friend: 2, chat: true })).status, 200);
  await until(() => !again.friends().channels.length, 'the empty list');
  await until(() => !tom.friends().members[1].again, 'the end of the keys');
  assert.equal((await tom.ask('friend/again', { friend: 2 })).code, 'code-needed');
  assert.equal((await tom.ask('block', { friend: 2 })).status, 200);
  await until(() => tom.friends().members[1].blocked === 1, 'the block');
  assert.deepEqual(tom.last('blocked').map(({ id, name, friend, places }) => ({ id, name, friend, places })), [{ id: 1, name: 'Mira', friend: true, places: [] }]);
  assert.equal((await tom.ask('unblock', { id: 1 })).status, 200);
  await until(() => tom.friends().members[1].blocked === null, 'the end of the block');
});

/** A server whose members can add each other. `start(name)` lets someone join. */
async function neighbours(t, times = FAST) {
  const network = createFakeTorNetwork();
  const server = await testServer(t);
  let link = server.link;
  const start = async (name, { vault = createVault(), folder = temporaryFolder(t) } = {}) => {
    const asked = [];
    const tor = await testTor(t, { network });
    const again = Boolean(await vault.open());
    const one = await testApp(t, { vault, desktop: { background() {}, request: () => asked.push(name), startup: async () => null },
      friends: { folder, tor, times, requestTimes: { settle: SETTLE, stale: 600, pause: 300 }, publishing: { publishTimeoutMs: 3000, settleMs: 200 } } });
    await one.listen();
    if (!again) {
      await one.ask('profile', { name, username: name.toLowerCase() });
      assert.equal((await one.ask('join', { link })).status, 200);
    }
    if (name === 'Mira' && !again) ({ link } = await one.ask('invite', { server: server.id, uses: null, days: 7 }));
    const members = () => one.last('server')?.members ?? [];
    const id = (who) => until(() => members().find((member) => member.name === who && member.online)?.id, `${who} for ${name}`);
    return { ...one, vault, folder, asked, id, fake: tor.fake, calls: () => tor.fake.log.filter(([kind]) => kind === 'socks').length, friends: () => one.last('friends') ?? one.last('state').friends, requests: () => one.last('requests') ?? one.last('state')?.asking ?? [],
      act: async (action, who) => one.ask(`request/${action}`, { server: server.id, member: await id(who) }) };
  };
  return { server, start };
}

test('a mailbox: the owner offers it, a member chooses it, and friends see that it’s there', async (t) => {
  const network = createFakeTorNetwork();
  const server = await testServer(t);
  const open = async (name, link) => {
    const one = await testApp(t, { friends: { folder: temporaryFolder(t), tor: await testTor(t, { network }), times: FAST, mailboxes: { outside: () => true }, publishing: { publishTimeoutMs: 3000, settleMs: 200 } } });
    await one.listen();
    await until(() => one.last('state')?.ready);
    await one.ask('profile', { name, username: name.toLowerCase() });
    if (link) assert.equal((await one.ask('join', { link })).status, 200);
    return { ...one, friends: () => one.last('friends') ?? one.last('state').friends };
  };
  const mira = await open('Mira', server.link);
  const { link } = await mira.ask('invite', { server: server.id, uses: null, days: null });
  const tom = await open('Tom', link);
  assert.equal((await tom.ask('friends/mailbox', { server: server.id })).code, 'mailbox-off');
  assert.equal((await tom.ask('server/mailboxes', { server: server.id, on: true })).code, 'not-allowed');
  assert.equal(tom.friends().mailbox, null);
  assert.equal((await mira.ask('server/mailboxes', { server: server.id, on: true })).status, 200);
  await until(() => tom.last('server')?.mailboxes, 'the news');
  // The home page tells people about it until they have decided. It needs to know whether the server can be reached from outside.
  assert.equal(tom.last('server').outside, false);
  assert.deepEqual([tom.last('state').mailboxHint, tom.last('hint')], [true, undefined]);
  assert.equal((await tom.ask('friends/mailbox', { server: server.id })).status, 200);
  await until(() => tom.last('hint') === false, 'the end of the hint');
  await until(() => tom.friends().mailbox?.state === 'ready', 'the mailbox');
  assert.equal(JSON.stringify(tom.friends()).includes('secret'), false); // the page doesn't need the key
  // Eva isn't a member. An invite link is enough for a mailbox, and she doesn't become one.
  const eva = await open('Eva');
  assert.equal((await eva.ask('friends/mailbox', { link })).status, 200);
  await until(() => eva.friends().mailbox?.name === 'Test server');
  assert.equal(mira.last('server').members.length, 2);
  assert.equal((await eva.ask('friends/mailbox', {})).status, 200);
  await until(() => eva.friends().mailbox === null);
  assert.equal((await eva.ask('friends/mailbox', { server: 5 })).status, 400);
  assert.deepEqual(await eva.ask('friends/mailbox', { server: 'x' }), { status: 422, error: 'This server is no longer in your list.', code: 'mailbox' });
  assert.equal(mira.last('hint'), undefined);
  assert.deepEqual((await tom.ask('friends/mailbox/retry')).ready, true);
  assert.equal((await mira.ask('server/mailboxes', { server: server.id, on: false })).status, 200);
  await until(() => mira.last('hint') === false, 'the end of the hint for the owner');
  await until(() => /doesn’t offer mailboxes/.test(tom.friends().mailbox?.problem ?? ''), 'the reason');
  assert.equal(tom.friends().mailbox.trouble, 'off');
  assert.deepEqual((await tom.ask('friends/mailbox/retry')).ready, false);
  // The app hears from the server that they're back, and goes there.
  assert.equal((await mira.ask('server/mailboxes', { server: server.id, on: true })).status, 200);
  await until(() => tom.friends().mailbox.state === 'ready' && !tom.friends().mailbox.trouble, 'the mailbox again');
});

test('friends from a server: one asks, the other one accepts, and then it works without the server', async (t) => {
  const { server, start } = await neighbours(t);
  const mira = await start('Mira');
  const tom = await start('Tom');
  const ina = await start('Ina');
  assert.equal((await until(() => tom.last('server'), 'the server')).befriends, true);

  // Mira asks, and Tom says yes.
  assert.deepEqual(await mira.act('ask', 'Tom'), { status: 200 });
  await until(() => tom.requests()[0]?.state === 'asked', 'the request');
  assert.deepEqual([tom.asked, ina.asked], [['Tom'], []]);
  assert.deepEqual(mira.requests(), [{ server: server.id, member: await mira.id('Tom'), way: 'out', state: 'asking', problem: null }]);
  await tom.act('accept', 'Mira');
  for (const [one, other] of [[mira, 'Tom'], [tom, 'Mira']]) {
    assert.deepEqual(await until(() => one.last('befriended'), 'the news'), { friend: 2, name: other, quiet: true });
    assert.deepEqual(one.requests(), []);
    await until(() => one.friends().members[1]?.online, other);
    assert.deepEqual(one.friends().friends[0].places, [{ server: server.id, member: await one.id(other) }]);
  }
  assert.deepEqual(mira.friends().friends[0].words, tom.friends().friends[0].words); // nobody in between
  await tom.ask('send', { server: 'friends', channel: 2, nonce: 'AAAAAAAAAAAAAAAAAAAAAA', text: 'Hi!', files: [], reply: null });
  await until(() => mira.friends().channels[0].unread === 1, 'the message');
  assert.deepEqual([mira.calls(), tom.calls()], [1, 0]); // the connection on which they met is the chat

  // Ina says no, and can be asked again right away.
  for (const time of [1, 2]) {
    assert.deepEqual(await mira.act('ask', 'Ina'), { status: 200 });
    await until(() => ina.requests()[0]?.state === 'asked', 'the second request');
    assert.equal(ina.asked.length, time);
    await ina.act('end', 'Mira');
    await until(() => !ina.requests().length, 'the empty list');
    await until(() => mira.requests()[0]?.state === 'declined', 'the no');
  }
  await mira.act('end', 'Ina');
  await until(() => !mira.requests().length, 'the empty list');

  // Taking a request back.
  await ina.act('ask', 'Mira');
  await until(() => mira.requests()[0]?.state === 'asked', 'the third request');
  await ina.act('end', 'Mira');
  await until(() => !mira.requests().length, 'the end of the request');

  // Whoever doesn't want requests, doesn't see them.
  await tom.ask('settings', { requests: false });
  await ina.act('ask', 'Tom');
  await until(() => ina.requests()[0]?.state === 'declined', 'the no by itself');
  assert.deepEqual(tom.asked, ['Tom']);

  // The same for one server only. The setting for all of them stays as it is.
  await tom.ask('settings', { requests: true });
  const before = [...ina.asked];
  await ina.ask('server/privacy', { server: server.id, requests: false });
  await tom.act('ask', 'Ina');
  await until(() => tom.requests()[0]?.state === 'declined', 'the no from this server');
  assert.deepEqual(ina.asked, before);
  await tom.act('end', 'Ina');

  // Both ask at the same time.
  await ina.ask('server/privacy', { server: server.id, requests: true });
  const eva = await start('Eva');
  await Promise.all([eva.act('ask', 'Tom'), tom.act('ask', 'Eva')]);
  await until(() => eva.last('befriended') && tom.last('befriended')?.name === 'Eva', 'the friends');
  assert.deepEqual([eva.requests(), tom.requests()], [[], []]);

  // A request stays when the one who asked goes offline.
  await ina.act('end', 'Tom'); // puts the declined one away
  const shown = ina.asked.length;
  await ina.ask('status', { status: 'busy' }); // it waits in the app then, without a notification from Windows
  await eva.act('ask', 'Ina');
  await until(() => ina.requests()[0]?.state === 'asked', 'the last request');
  assert.equal(ina.asked.length, shown);
  // The PC hangs for a moment, just between "the request is over" and "she's offline".
  const { setTimeout: wait } = globalThis;
  const hang = t.mock.method(globalThis, 'setTimeout', (work, ms, ...more) => {
    const timer = wait(work, ms, ...more);
    if (ms === SETTLE) for (const end = Date.now() + 2 * ms; Date.now() < end;);
    return timer;
  });
  await eva.app.close();
  await until(() => ina.last('server').members.some(({ name, online }) => name === 'Eva' && !online), 'Eva to be offline');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(hang.mock.calls.some(({ arguments: [, ms] }) => ms === SETTLE));
  hang.mock.restore();
  assert.equal(ina.requests()[0]?.state, 'asked');
});

test('friends from a server: requests and answers wait for whoever is offline', async (t) => {
  const { server, start } = await neighbours(t);
  let mira = await start('Mira');
  let tom = await start('Tom');
  const [miraId, tomId] = [await tom.id('Mira'), await mira.id('Tom')];
  const act = (one, action, member) => one.ask(`request/${action}`, { server: server.id, member });
  const gone = (one, name) => until(() => one.last('server')?.members.some((member) => member.name === name && !member.online), `${name} to be offline`);
  const state = (one, wanted) => until(() => one.requests()[0]?.state === wanted, `“${wanted}”`);
  const none = (one) => until(() => one.last('requests')?.length === 0, 'the empty list');

  // Tom is away when Mira asks. She closes her app as well, and it still arrives.
  await tom.app.close();
  await gone(mira, 'Tom');
  assert.deepEqual(await act(mira, 'ask', tomId), { status: 200, waiting: true });
  await state(mira, 'waiting');
  assert.deepEqual(mira.requests(), [{ server: server.id, member: tomId, way: 'out', state: 'waiting', problem: null, agreed: false }]);
  await mira.app.close();
  mira = await start('Mira', mira);
  await until(() => mira.last('server')?.state === 'online', 'the server');
  assert.equal(mira.last('state').asking[0].state, 'waiting');
  tom = await start('Tom', tom);
  await state(tom, 'asked');
  assert.equal(tom.asked.length, 1);

  // Now Mira is away when Tom says yes.
  await mira.app.close();
  await gone(tom, 'Mira');
  await new Promise((resolve) => setTimeout(resolve, 300));
  await act(tom, 'accept', miraId);
  await until(() => tom.requests()[0].state === 'waiting' && tom.requests()[0].agreed, 'the yes');
  mira = await start('Mira', mira);
  for (const one of [mira, tom]) await until(() => one.last('befriended'), 'the friends');
  assert.deepEqual([mira.asked, tom.asked.length], [[], 1]);
  await until(() => mira.friends().members[1]?.online && tom.friends().members[1]?.online, 'the chat');

  // Ina is away when Tom says no, and hears it later.
  let ina = await start('Ina');
  const inaId = await tom.id('Ina');
  await act(ina, 'ask', tomId);
  await state(tom, 'asked');
  await ina.app.close();
  await gone(tom, 'Ina');
  await new Promise((resolve) => setTimeout(resolve, 300));
  await act(tom, 'end', inaId);
  await none(tom);
  ina = await start('Ina', ina);
  await state(ina, 'declined');
  assert.deepEqual([tom.requests(), tom.asked.length], [[], 2]);
  // That no was for this request only. The next one arrives, also when Tom is offline.
  await tom.app.close();
  await gone(ina, 'Tom');
  assert.deepEqual(await act(ina, 'ask', tomId), { status: 200, waiting: true });
  tom = await start('Tom', tom);
  await state(tom, 'asked');
  assert.equal(ina.requests()[0].state, 'asking');
  await act(tom, 'end', inaId);
  await state(ina, 'declined');

  // Eva takes her request back while Mira is away. Then it doesn't stay with Mira.
  const eva = await start('Eva');
  await act(eva, 'ask', miraId);
  await state(mira, 'asked');
  await mira.app.close();
  await until(() => eva.requests()[0]?.state === 'waiting', 'the end of the connection');
  await act(eva, 'end', miraId);
  mira = await start('Mira', mira);
  await until(() => mira.last('server')?.state === 'online', 'the server');
  assert.equal(mira.last('state').asking[0]?.state, 'asked');
  await none(mira);

  // The same, but Mira declines it before her app has noticed. Her no doesn't hit the next request.
  await act(eva, 'ask', miraId);
  await state(mira, 'asked');
  await mira.app.close();
  await until(() => eva.requests()[0]?.state === 'waiting', 'the end of the connection');
  await act(eva, 'end', miraId);
  mira = await start('Mira', mira);
  const evaId = await mira.id('Eva');
  assert.equal(mira.last('state').asking[0]?.state, 'asked');
  await act(mira, 'end', evaId);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  await act(eva, 'ask', miraId);
  await state(mira, 'asked');
  assert.equal(eva.requests()[0].state, 'asking');
});

test('friends from a server: an older server that turns a request away is named as the reason', async () => {
  const link = { state: 'online', you: 1, members: new Map([[2, { online: false }]]), async ask(kind) { assert.equal(kind, 'friend.ask'); throw new RefusedError('request-declined'); } };
  const server = randomBytes(32).toString('base64url');
  const requests = createRequests({ server: () => link, allowed: () => true, onEvent() {}, friends: { async prepare() {}, startTor() {}, usable: () => true } });
  assert.deepEqual(await requests.ask(server, 2), { waiting: true });
  link.members.get(2).online = true;
  requests.watch({ id: server, state: 'online' });
  await until(() => requests.snapshot()[0].state === 'failed', 'the end'); // not “declined”, because they haven't seen it
  assert.match(requests.snapshot()[0].problem, /this server makes you wait a day/);
  await assert.rejects(requests.ask(server, 2), { code: 'request-declined' });
  requests.close();
});

test('every kind of error with a text for people reaches the page as it is', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const files = ['app/lib', 'node', 'shared'].flatMap((folder) => readdirSync(path.join(root, folder), { recursive: true }).filter((name) => name.endsWith('.mjs')).map((name) => path.join(root, folder, name)));
  const kinds = files.flatMap((file) => [...readFileSync(file, 'utf8').matchAll(/^export class (\w+Error) /gm)].map(([, name]) => name)).sort();
  // These are caught inside, where they turn into one of the others or into something the page is told about.
  const inside = ['DamagedError', 'MetadataError', 'TorError', 'WireError'];
  const shown = readFileSync(path.join(root, 'app/server.mjs'), 'utf8').split('\n').filter((line) => line.includes('return answer(422')).join();
  assert.ok(kinds.length > 14);
  assert.deepEqual(kinds.filter((name) => !inside.includes(name) && !shown.includes(name)), []);
});

test('blocking a member: no requests, nothing new, and a list to unblock them', async (t) => {
  const { server, start } = await neighbours(t);
  let mira = await start('Mira');
  const tom = await start('Tom');
  const ina = await start('Ina');
  const [miraId, tomId, inaId] = [await tom.id('Mira'), await mira.id('Tom'), await mira.id('Ina')];
  const channel = mira.last('server').channels[0].id;
  const say = (one, text) => one.ask('send', { server: server.id, channel, nonce: randomBytes(16).toString('base64url'), text, files: [], reply: null });
  const unread = () => mira.last('server').channels[0].unread;
  const heard = (text) => until(() => mira.events.some(([kind, value]) => kind === 'message' && value.message.text === text), text);

  assert.equal((await mira.ask('block', { server: server.id, member: miraId })).status, 400);
  assert.equal((await mira.ask('block', { server: server.id, member: 999 })).status, 404);
  assert.equal((await mira.ask('block', { server: server.id, member: tomId })).status, 200);
  assert.deepEqual((await until(() => mira.last('blocked'), 'the list')).map(({ name, places }) => [name, places]), [['Tom', [{ server: server.id, member: tomId }]]]);
  assert.match((await mira.ask('request/ask', { server: server.id, member: tomId })).error, /blocked/);

  // What he writes arrives, but isn't new. The server learns that it has been read, and nothing else.
  await say(tom, 'one');
  await heard('one');
  assert.equal(unread(), 0);
  await say(ina, 'two');
  await until(() => unread() === 1, 'Ina’s message');
  await say(tom, 'three');
  await heard('three');
  assert.equal(unread(), 1);
  await tom.ask('typing', { server: server.id, channel });
  await ina.ask('typing', { server: server.id, channel });
  await until(() => mira.events.some(([kind]) => kind === 'typing'), 'someone who types');
  assert.deepEqual([...new Set(mira.events.filter(([kind]) => kind === 'typing').map(([, { member }]) => member))], [inaId]);

  // His request gets no answer, not even a no.
  await tom.act('ask', 'Mira');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual([mira.requests(), mira.asked, tom.requests()[0].state], [[], [], 'asking']);

  // While Mira is away, the server counts his messages too.
  await mira.ask('server/read', { server: server.id });
  await mira.app.close();
  await say(tom, 'four');
  await say(ina, 'five');
  await say(tom, 'six');
  mira = await start('Mira', mira);
  await until(() => mira.last('state')?.blocked.length === 1, 'the list');
  await until(() => mira.last('server')?.state === 'online' && unread() === 1, 'only Ina’s message');
  await mira.app.close();
  await until(() => ina.last('server').members.some(({ id, online }) => id === miraId && !online), 'Mira to be offline');

  // Unblocked, his request comes by itself, because he still wants it.
  mira = await start('Mira', mira);
  await mira.ask('unblock', { id: (await until(() => mira.last('state'), 'the page')).blocked[0].id });
  await until(() => mira.last('blocked')?.length === 0, 'the empty list');
  await tom.act('end', 'Mira');
  await tom.act('ask', 'Mira');
  await until(() => mira.requests()[0]?.state === 'asked', 'the request');
  await mira.act('accept', 'Tom');
  await until(() => mira.friends().friends.length === 1 && tom.friends().friends.length === 1, 'the friends');

  // Blocking a friend on the server also blocks the friend.
  await mira.ask('block', { server: server.id, member: tomId });
  await until(() => tom.friends().members[1].ended, 'the end');
  await until(() => !mira.friends().friends.length && mira.last('blocked').length === 1, 'the news');
  assert.equal(tom.friends().members[1].again, false);
});

test('friends from a server: when Tor gets stuck, it is tried again, and nobody waits in vain', async (t) => {
  const { start } = await neighbours(t, { ...FAST, meet: 400 });
  const mira = await start('Mira');
  const tom = await start('Tom');
  const both = async (state) => { for (const one of [mira, tom]) await until(() => one.requests()[0]?.state === state, `“${state}”`); };

  // Every attempt gets stuck, so Mira's app gives up and Tom hears of it.
  mira.fake.hang(5);
  await mira.act('ask', 'Tom');
  await until(() => tom.requests()[0]?.state === 'asked', 'the request');
  await tom.act('accept', 'Mira');
  await both('failed');
  assert.equal(mira.calls(), 5);
  for (const one of [mira, tom]) assert.equal(one.requests()[0].problem, 'You didn’t find each other.');

  // They had agreed already, so asking again is enough, whoever does it. Stopping reaches the other one as well.
  tom.fake.hang(5);
  await tom.act('ask', 'Mira');
  await until(() => tom.requests()[0]?.state === 'joining' && tom.calls(), 'the next attempt');
  await mira.act('end', 'Tom');
  await until(() => tom.requests()[0]?.state === 'failed', 'the end');
  assert.deepEqual([mira.requests(), tom.asked], [[], ['Tom']]);

  // Mira put it away, so now she is asked. The first attempt gets stuck, the second one works.
  tom.fake.hang(1);
  await tom.act('ask', 'Mira');
  await until(() => mira.requests()[0]?.state === 'asked', 'the new request');
  await mira.act('accept', 'Tom');
  await until(() => mira.last('befriended') && tom.last('befriended'), 'the friends');
  for (const one of [mira, tom]) await until(() => one.friends().members[1]?.online, 'the friend');
  assert.deepEqual([mira.requests(), tom.requests()], [[], []]);

  // Closing the app in the middle reaches the other one, too.
  const ina = await start('Ina');
  ina.fake.hang(5);
  await ina.act('ask', 'Mira');
  await until(() => mira.requests()[0]?.state === 'asked', 'the last request');
  await mira.act('accept', 'Ina');
  await until(() => ina.requests()[0]?.state === 'joining', 'the last attempt');
  await ina.app.close();
  await until(() => mira.requests()[0]?.state === 'failed', 'the news');
});

test('a server on this PC: made, opened and stopped by the page, and still there after a restart', async (t) => {
  const folder = temporaryFolder(t);
  const vault = () => createVault({ file: path.join(folder, 'mira.vault'), protector: filePermissionProtector() });
  const wall = { supported: true, state: 'missing', async look() { return wall.state; }, async allow({ unblock }) { if (wall.state === 'blocked') assert.ok(unblock); wall.state = 'fine'; } };
  const hosting = { folder: path.join(folder, 'server'), firewall: wall, trial: { router: { address: '127.0.0.1', port: 9 }, ports: HOSTING_PORTS }, through: null, names: async () => ({ address: '203.0.113.7' }) };
  const without = await testApp(t);
  await without.listen();
  assert.equal((await without.ask('host/create', { name: 'Moon Club' })).status, 404); // nothing to host with

  const mira = await testApp(t, { vault: vault(), hosting });
  await mira.listen();
  assert.equal((await until(() => mira.last('state'))).hosting.state, 'none');
  await mira.ask('profile', { name: 'Mira', username: 'mira' });
  assert.equal((await mira.ask('host/create', { name: ' ' })).status, 422);
  const { status, server } = await mira.ask('host/create', { name: 'Moon Club' });
  assert.equal(status, 200);
  // Joining and marking it as your own are two steps, so the news of both may come one after the other.
  await until(() => mira.last('server')?.state === 'online' && mira.last('server').hosted && mira.last('hosting').server === server);
  assert.equal(mira.last('server').id, server);
  assert.equal((await mira.ask('forget', { server })).code, 'hosted');

  wall.state = 'blocked';
  assert.equal((await mira.ask('host/open', {})).code, 'blocked');
  assert.equal((await mira.ask('host/open', { unblock: true })).status, 200);
  assert.equal((await mira.ask('host/name', { text: 'https://freemyip.com/update?token=0123456789abcdef' })).code, 'name-missing');
  assert.equal((await mira.ask('host/name', { text: 'https://freemyip.com/update?token=0123456789abcdef', label: 'moon-club' })).status, 200);
  const { address, port, named } = await until(() => { const now = mira.last('hosting'); return now.named && !now.busy && now.state === 'running' && now; });
  assert.deepEqual([address, named], [`moon-club.freemyip.com:${port}`, true]);
  assert.equal(JSON.stringify(mira.events).includes('0123456789abcdef'), false); // the token never goes to the page
  assert.equal((await mira.ask('host/stop')).status, 200);
  assert.equal((await mira.ask('host/start')).status, 200);
  await mira.app.close();

  const again = await testApp(t, { vault: vault(), hosting });
  await again.listen();
  await until(() => again.last('server')?.state === 'online');
  assert.equal((await until(() => again.last('hosting')?.state === 'running' && again.last('hosting'))).address, address);
  assert.equal((await again.ask('host/delete', {})).status, 400);
  assert.equal((await again.ask('host/delete', { name: 'Sun Club' })).code, 'server-name-differs');
  assert.equal((await again.ask('host/delete', { name: 'Moon Club' })).status, 200);
  await until(() => again.last('hosting').state === 'none' && again.last('removed')?.server === server);
});

test('the look: the page gets it before the account is open, and themes and fonts can be changed', async (t) => {
  const told = [];
  const downloads = temporaryFolder(t);
  const mira = await testApp(t, { downloads, desktop: { background() {}, request() {}, startup: async () => null, colors: (colors) => told.push(colors) } });
  assert.deepEqual(told, [{ bar: '#161121', symbols: '#c49af5' }]);
  const first = await fetch(`${mira.app.origin}/look.css`);
  assert.equal(first.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.match(first.headers.get('content-security-policy'), /style-src 'self';.*font-src 'self';/);
  assert.match(await first.text(), /--ink-1:#181322;/);
  await mira.listen();
  await until(() => mira.last('state'));
  assert.equal(mira.last('state').look.theme, 'lux');

  const bytes = Buffer.alloc(44);
  bytes.write('OTTO');
  bytes.writeUInt16BE(1, 4);
  const send = async (body, name = 'Zażółć') => { const response = await fetch(`${mira.app.origin}/api/look/font`, { method: 'POST', headers: { ...mira.headers(), 'Content-Type': 'application/octet-stream', 'X-Name': encodeURIComponent(name), 'X-Variable': 'no' }, body }); return { status: response.status, ...await response.json() }; };
  assert.equal((await send(Buffer.from('MZ'))).status, 422);
  const { font } = await send(bytes);
  assert.equal(font.name, 'Zażółć');
  const served = await fetch(`${mira.app.origin}/font/${font.id}`);
  assert.deepEqual([served.status, served.headers.get('content-type'), Buffer.from(await served.arrayBuffer())], [200, 'font/otf', bytes]);
  assert.equal(await rawRequest(mira.app.origin, { path: `/font/${font.id}`, headers: { 'Sec-Fetch-Site': 'cross-site' } }), 403); // no other website sees which fonts you have
  assert.equal((await fetch(`${mira.app.origin}/font/own-0`)).status, 404);

  const theme = { id: 'own-0123456789ab', name: 'Moon: light', colors: { background: '#ffffff', side: '#ddeeff', accent: '#225588', text: '#112233' } };
  assert.equal((await mira.ask('look', { theme: theme.id, own: [theme], text: font.id, headings: null })).status, 200);
  assert.notEqual(told.at(-1).bar, '#161121');
  assert.match(await (await fetch(`${mira.app.origin}/look.css`)).text(), /color-scheme:light;.*--ink-1:#ffffff;/);
  const file = await mira.ask('look/save', { theme: theme.id });
  assert.match(file.name, /^Moon.*light\.caelistheme$/);
  assert.deepEqual(JSON.parse(readFileSync(path.join(downloads, file.name), 'utf8')), { type: 'caelis-theme', version: 1, name: theme.name, colors: theme.colors });
  assert.equal((await mira.ask('look/save', { theme: 'own-ffffffffffff' })).status, 404);
  assert.equal((await mira.ask('look/font/remove', { font: font.id })).status, 200);
  assert.equal((await fetch(`${mira.app.origin}/font/${font.id}`)).status, 404);
});

test('the page: every file is served, every element exists, and text never becomes HTML', async (t) => {
  const { app } = await testApp(t);
  const folder = new URL('../app/public/', import.meta.url);
  const files = readdirSync(folder);
  for (const file of files) {
    const response = await fetch(`${app.origin}/${file}`);
    await response.arrayBuffer();
    assert.equal(response.status, 200, `${file} is missing in FILES (app/server.mjs)`);
  }
  const html = readFileSync(new URL('index.html', folder), 'utf8');
  const ids = [...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id);
  assert.equal(new Set(ids).size, ids.length);
  assert.doesNotMatch(html, / style="| on\w+="/); // the security policy blocks both
  // A profile picture fills its face everywhere. Without this rule, it would be shown in its own size.
  assert.match(readFileSync(new URL('pictures.mjs', folder), 'utf8'), /el\('img', 'face-picture'\)/);
  assert.match(readFileSync(new URL('lux.css', folder), 'utf8'), /\.face-picture \{ [^}]*width:100%; height:100%;/);
  for (const file of files.filter((name) => name.endsWith('.mjs'))) {
    const code = readFileSync(new URL(file, folder), 'utf8');
    for (const [, id] of code.matchAll(/(?:\$|getElementById)\('([\w-]+)'\)/g)) assert.ok(ids.includes(id), `${file} uses #${id}`);
    for (const [, name] of code.matchAll(/icon(?:\(|: )'([\w-]+)'/g)) assert.ok(ids.includes(`i-${name}`), `${file} uses the icon ${name}`);
    for (const [, from] of code.matchAll(/from '([^']+)'/g)) assert.equal((await fetch(new URL(from, app.origin))).status, 200, `${file} imports ${from}`);
    assert.doesNotMatch(code, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, file);
  }
  for (const [, name] of html.matchAll(/(?:href="#|aria-controls="|aria-labelledby="|for=")([\w-]+)"/g)) assert.ok(ids.includes(name), `#${name}`);
});

test('the app program starts, and a second copy on the same port says so', async (t) => {
  const main = fileURLToPath(new URL('../app/main.mjs', import.meta.url));
  const run = (...options) => {
    const child = spawn(process.execPath, [main, '--data', folder, ...options], { stdio: ['ignore', 'pipe', 'pipe'] });
    afterwards(t, () => { child.kill(); return output.code; });
    const output = { text: '', child, code: once(child, 'exit').then(([code]) => code) };
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output.text += chunk; });
    return output;
  };
  const folder = temporaryFolder(t);
  const first = run('--port', '0');
  const origin = (await until(() => /http:\/\/\S+/.exec(first.text), 'the address'))[0];
  assert.match(await (await fetch(origin)).text(), /<title>CaelisLux<\/title>/);
  const second = run('--port', new URL(origin).port);
  assert.equal(await second.code, 1);
  assert.match(second.text, /already open with this account/);
});
