import assert from 'node:assert/strict';
import { createHash, randomFillSync } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { randomBytes, toBase64Url } from '../shared/crypto.mjs';
import { saveFile } from '../app/lib/files.mjs';
import { FILE_LIMITS, cleanFileName, describeSize, honestName, isFileId, isProgram, isTrap } from '../shared/files.mjs';
import { makeInviteLink } from '../shared/link.mjs';
import { RefusedError, packPart, unpackPart } from '../shared/protocol.mjs';
import { cleanBio, cleanColor, shorten } from '../shared/text.mjs';
import { makeGif } from './helpers/gif.mjs';
import { person, temporaryFolder, testServer, until } from './helpers/world.mjs';

const nonce = () => toBase64Url(randomBytes(16));
const refusedWith = (code) => (error) => error instanceof RefusedError && error.code === code;
const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const [JPEG, PNG, GIF] = ['sample.jpg', 'sample.png', 'animated.gif'].map(fixture);

/** A server with an owner (Mira) and two members (Tom and Ana). */
async function world(t, options) {
  const server = await testServer(t, options);
  const mira = await person('Mira').signIn(t, { link: server.link });
  const invite = async () => {
    const answer = await mira.ask('invite.create', {});
    return makeInviteLink({ serverId: server.id, addresses: answer.addresses, code: answer.invite.code });
  };
  const people = { tom: person('Tom'), ana: person('Ana') };
  const link = await invite();
  const tom = await people.tom.signIn(t, { link });
  const ana = await people.ana.signIn(t, { link });
  const files = path.join(server.folder, 'files');
  const stored = () => readdirSync(files, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
  return { server, mira, tom, ana, people, invite, general: mira.welcome.channels[0].id, files, stored };
}

async function upload(session, bytes) {
  const { upload: number } = await session.ask('file.begin', { size: bytes.length });
  for (let start = 0; start < bytes.length; start += FILE_LIMITS.sendPart) await session.sendPart(number, bytes.subarray(start, start + FILE_LIMITS.sendPart));
  return number;
}
const send = (session, channel, more) => session.ask('message.send', { channel, nonce: nonce(), text: '', ...more }).then(({ message }) => message);

test('file names: safe to show and to save, whatever someone sends', () => {
  const cases = { 'photo.jpg': 'photo.jpg', '../../etc/passwd': '_.._etc_passwd', 'C:\\x\\a.txt': 'C__x_a.txt', 'photo\u202Egnp.exe': 'photognp.exe', 'a\u0000b\n.txt': 'ab.txt',
    'CON.txt': '_CON.txt', 'nul.tar.gz': '_nul.tar.gz', '  .hidden ': 'hidden', 'end. . .': 'end', '': 'file', '...': 'file', 'Ferie w górach.mp4': 'Ferie w górach.mp4' };
  for (const [name, clean] of Object.entries(cases)) assert.equal(cleanFileName(name), clean, JSON.stringify(name));
  for (const other of [null, undefined, 7, {}]) assert.equal(cleanFileName(other), 'file');
  const long = cleanFileName(`${'ä'.repeat(500)}.png`);
  assert.equal([...long].length, FILE_LIMITS.name);
  assert.ok(long.endsWith('.png'));
  assert.deepEqual(['a.EXE', 'b.pdf.scr', 'c.pdf', 'exe', 'd.appimage'].map(isProgram), [true, true, false, false, true]);
  assert.deepEqual([500, 2048, 1024 ** 2, 1.5 * 1024 ** 2, 50 * 1024 ** 2, 0.5 * 1024 ** 3, 2 * 1024 ** 3, 43.2 * 1024 ** 3].map(describeSize), ['500 B', '2 KB', '1 MB', '1.5 MB', '50 MB', '512 MB', '2 GB', '43 GB']);
});

test('disguised files: nothing hides what a file really is', () => {
  // Signs that look like empty space push the ending out of sight.
  assert.equal(cleanFileName(`photo.jpg${'\u2800'.repeat(40)}.exe`), 'photo.jpg .exe');
  for (const filler of ['\u3164', '\u115f', '\uffa0', '\u034f', '\ufe0f', '\u{e0041}']) assert.equal(cleanFileName(`photo.jpg${filler.repeat(40)}.exe`), 'photo.jpg.exe');
  // A long name is cut. The cut must not leave a dot behind the ending, or it wouldn't count as a program.
  const cut = cleanFileName(`${'x'.repeat(115)}.exe.${'y'.repeat(20)}`);
  assert.ok(cut.endsWith('x.exe') && isProgram(cut));
  assert.deepEqual(['desktop.ini', 'Autorun.inf', 'my desktop.ini'].map(cleanFileName), ['_desktop.ini', '_Autorun.inf', 'my desktop.ini']);
  assert.ok(['a.hta', 'a.msixbundle', 'a.ps1xml', 'a.one', 'a.Html', 'a.iso', 'a.cer', 'a.svg', 'a.py'].every(isProgram));
  assert.ok(['a.png', 'a.mp4', 'a.pdf', 'a.zip', 'a.docx', 'a.txt', 'a.mp3', 'hta', null].every((name) => !isProgram(name)));
  assert.deepEqual(['a.lnk', 'b.URL', 'c.library-ms', 'd.exe', 'e.txt'].map(isTrap), [true, true, true, false, false]);
  const cases = [['cute.hta', 'image/gif', 'cute.hta.gif'], ['x.lnk', 'video/mp4', 'x.lnk.mp4'], ['x', 'image/png', 'x.png'], ['x.svg', 'image/jpeg', 'x.svg.jpg'],
    ['cat.JPG', 'image/png', 'cat.JPG'], ['clip.mov', 'video/mp4', 'clip.mov'], ['run.exe', null, 'run.exe'], ['run.exe', 'application/octet-stream', 'run.exe']];
  for (const [name, mime, honest] of cases) assert.equal(honestName(name, mime), honest);
  assert.match(honestName(`${'x'.repeat(116)}.hta`, 'image/gif'), /^x+\.gif$/);
});

test('saving: marked as downloaded before anything is written, and never half', async (t) => {
  const folder = path.join(temporaryFolder(t), 'Lux');
  const seen = [];
  const mark = async (file) => { seen.push([path.basename(file), readFileSync(file).length]); };
  await saveFile({ folder, name: 'a.txt', bytes: Buffer.from('one'), platform: 'win32', mark });
  await saveFile({ folder, name: 'a.exe', bytes: Buffer.from('two'), platform: 'win32', mark, sure: true });
  assert.deepEqual(seen, [['a.txt', 0], ['a.exe', 0]]);
  // A drive that can't keep the mark: programs aren't saved, because Windows wouldn't warn. Everything else is.
  const failing = async () => { throw Object.assign(new Error('x'), { code: 'EINVAL' }); };
  await saveFile({ folder, name: 'b.txt', bytes: Buffer.from('three'), platform: 'win32', mark: failing });
  await assert.rejects(saveFile({ folder, name: 'b.exe', bytes: Buffer.from('four'), platform: 'win32', mark: failing, sure: true }), /couldn’t mark/);
  await assert.rejects(saveFile({ folder, name: 'c.txt', bytes: 7, platform: 'win32', mark })); // stands for a full drive
  await assert.rejects(saveFile({ folder, name: 'd.exe', bytes: Buffer.from('five') }), { code: 'program' });
  assert.deepEqual(readdirSync(folder).filter((name) => !name.includes(':')).sort(), ['a.exe', 'a.txt', 'b.txt']);
});

test('profiles, quotes and pieces: small rules', () => {
  assert.equal(cleanBio('  Hello\r\nthere  '), '  Hello\nthere');
  assert.equal(cleanBio(''), '');
  for (const wrong of ['x'.repeat(301), 'a\n'.repeat(9) + 'b', 'a\u0300\u0301\u0302\u0303', null]) assert.equal(cleanBio(wrong), null);
  assert.deepEqual(['#7A37CF', '#fff', 'red', 'url(x)', null].map(cleanColor), ['#7a37cf', null, null, null, null]);
  assert.equal(shorten('one\n\n two', 20), 'one two');
  assert.equal(shorten('🌙'.repeat(10), 4), '🌙🌙🌙…');
  const part = unpackPart(packPart(7, 4_000_000_000, new Uint8Array([1, 2])));
  assert.deepEqual([part.id, part.number, [...part.bytes]], [7, 4_000_000_000, [1, 2]]);
  assert.equal(unpackPart(new Uint8Array(7)), null);
  assert.deepEqual([hash(PNG), hash(PNG).toUpperCase(), '../x', 5].map(isFileId), [true, false, false, false]);
});

test('a message with files: they arrive, are stored once, and go when nothing uses them', async (t) => {
  const { tom, ana, general, stored, server, people } = await world(t);
  const big = randomFillSync(Buffer.alloc(FILE_LIMITS.readPart + 5000));
  const message = await send(tom, general, { text: 'Look', files: [
    { upload: await upload(tom, PNG), name: 'moon\u202E.png' }, { upload: await upload(tom, big), name: 'data.bin' }, { upload: await upload(tom, fixture('video/phone.mp4')), name: 'clip.mp4' }] });
  assert.deepEqual(message.files.map(({ id, name, kind, size, width }) => [id, name, kind, size, width]), [
    [hash(PNG), 'moon.png', 'picture', PNG.length, 320], [hash(big), 'data.bin', 'file', big.length, null], [hash(fixture('video/phone.mp4')), 'clip.mp4', 'video', 9047, null]]);
  assert.deepEqual((await ana.next('message')).message, message);
  assert.deepEqual((await ana.ask('history', { channel: general })).messages, [message]);

  const first = await ana.ask('file.read', { file: hash(big), offset: 0, length: FILE_LIMITS.readPart });
  const rest = await ana.ask('file.read', { file: hash(big), offset: FILE_LIMITS.readPart, length: FILE_LIMITS.readPart });
  assert.equal(first.size, big.length);
  assert.ok(Buffer.concat([first.bytes, rest.bytes]).equals(big));

  // The same picture from someone else is stored only once, and stays until the last message with it is gone.
  const second = await send(ana, general, { files: [{ upload: await upload(ana, PNG), name: 'x.png' }] });
  assert.equal(second.text, '');
  assert.equal(stored().length, 3);
  await assert.rejects(ana.ask('message.delete', { message: message.id }), refusedWith('not-allowed'));
  await tom.ask('message.delete', { message: message.id });
  assert.equal((await ana.next('deleted')).message, message.id);
  assert.deepEqual(stored(), [hash(PNG)]);
  await assert.rejects(ana.ask('file.read', { file: hash(big), offset: 0, length: 10 }), refusedWith('file-unknown'));
  await ana.ask('message.delete', { message: second.id });
  assert.deepEqual(stored(), []);

  // After a restart, the files are still there.
  const kept = await send(tom, general, { files: [{ upload: await upload(tom, JPEG), name: 'a.jpg' }] });
  await tom.ask('file.begin', { size: 100 }); // never finished
  await server.close();
  const again = await testServer(t, { folder: server.folder });
  const back = await people.tom.signIn(t, { server: again });
  assert.deepEqual((await back.ask('history', { channel: general })).messages, [kept]);
  assert.ok(Buffer.from((await back.ask('file.read', { file: hash(JPEG), offset: 0, length: 100_000 })).bytes).equals(JPEG));
  assert.deepEqual(stored(), [hash(JPEG)]);
});

test('uploads: wrong pieces, other people’s numbers and too much are refused', async (t) => {
  const { tom, ana, general, stored } = await world(t);
  for (const size of [0, -1, 1.5, '5', null]) await assert.rejects(tom.ask('file.begin', { size }), refusedWith('not-understood'));
  await assert.rejects(tom.ask('file.begin', { size: FILE_LIMITS.size + 1 }), refusedWith('file-too-big'));

  const { upload: number } = await tom.ask('file.begin', { size: 100 });
  await assert.rejects(ana.sendPart(number, new Uint8Array(100)), refusedWith('upload-unknown'));
  await assert.rejects(tom.ask('message.send', { channel: general, nonce: nonce(), text: 'x', files: [{ upload: number, name: 'x' }] }), refusedWith('upload-unknown')); // not finished
  await assert.rejects(tom.sendPart(number, new Uint8Array(50)), refusedWith('upload-unknown')); // a crumb ends the upload
  await assert.rejects(tom.sendPart(number, new Uint8Array(100)), refusedWith('upload-unknown'));
  const done = await upload(tom, PNG);
  await assert.rejects(tom.sendPart(done, new Uint8Array(1)), refusedWith('upload-unknown')); // more than announced

  const good = await upload(tom, PNG);
  const attempt = (files, more = {}) => tom.ask('message.send', { channel: general, nonce: nonce(), text: 'x', files, ...more });
  await assert.rejects(attempt([{ upload: good, name: 'a' }, { upload: good, name: 'b' }]), refusedWith('not-understood'));
  await assert.rejects(attempt('x'), refusedWith('not-understood'));
  await assert.rejects(attempt([null]), refusedWith('upload-unknown'));
  await assert.rejects(attempt(Array.from({ length: 11 }, (_, upload) => ({ upload, name: 'x' }))), refusedWith('too-many-files'));
  await assert.rejects(attempt([{ upload: good, name: 'a' }], { channel: 999 }), refusedWith('channel-unknown'));
  await assert.rejects(attempt([], { text: '' }), refusedWith('message-not-allowed'));
  assert.equal((await attempt([{ upload: good, name: 'a' }])).message.files.length, 1); // it's still there after the mistakes

  for (let i = 0; i < FILE_LIMITS.perMessage; i++) await tom.ask('file.begin', { size: 10 });
  await assert.rejects(tom.ask('file.begin', { size: 10 }), refusedWith('too-many-files'));
  assert.equal(stored().length, 11);
  tom.close();
  await until(() => stored().length === 1, 'the unfinished uploads to go');
  for (const wrong of [{ file: '../../server.db' }, { file: hash(PNG), offset: -1 }, { file: hash(PNG), length: FILE_LIMITS.readPart + 1 }, {}]) {
    await assert.rejects(ana.ask('file.read', { offset: 0, length: 10, ...wrong }), refusedWith('not-understood'));
  }
});

test('storage: a limit per person, one for the server, and room that stays free on the drive', async (t) => {
  const { tom, ana, general } = await world(t, { storage: { total: 3000, each: 2500 } });
  const message = await send(tom, general, { files: [{ upload: await upload(tom, Buffer.alloc(2000, 1)), name: 'a' }] });
  await assert.rejects(tom.ask('file.begin', { size: 600 }), refusedWith('storage-yours'));
  await assert.rejects(ana.ask('file.begin', { size: 1100 }), refusedWith('storage-full'));
  const { upload: running } = await ana.ask('file.begin', { size: 900 }); // running uploads count too
  await assert.rejects(ana.ask('file.begin', { size: 200 }), refusedWith('storage-full'));
  await ana.ask('file.cancel', { upload: running });
  await ana.ask('file.begin', { size: 200 });
  await tom.ask('message.delete', { message: message.id });
  await tom.ask('file.begin', { size: 2400 });
  const full = await world(t, { storage: { spare: Number.MAX_SAFE_INTEGER } });
  await assert.rejects(full.tom.ask('file.begin', { size: 10 }), refusedWith('storage-full'));
  assert.ok(await send(full.tom, full.general, { text: 'Messages still work' }));
});

test('replies: a short quote, also after the author left, and a note when it was deleted', async (t) => {
  const { mira, tom, ana, general } = await world(t);
  const { channel: other } = await mira.ask('channel.create', { name: 'other' });
  const question = await send(tom, general, { text: `Who\nis ${'very '.repeat(60)}hungry?` });
  const picture = await send(tom, general, { files: [{ upload: await upload(tom, GIF), name: 'cake.gif' }] });
  const reply = await send(ana, general, { text: 'Me!', reply: question.id });
  assert.deepEqual([reply.reply.id, reply.reply.from, [...reply.reply.text].length], [question.id, tom.welcome.you, 160]);
  assert.ok(reply.reply.text.startsWith('Who is very'));
  assert.deepEqual((await send(ana, general, { text: 'Yum', reply: picture.id })).reply, { id: picture.id, from: tom.welcome.you, text: '', file: { kind: 'picture', name: 'cake.gif' } });
  await assert.rejects(send(ana, other, { text: 'x', reply: question.id }), refusedWith('message-unknown')); // from another channel
  await assert.rejects(send(ana, general, { text: 'x', reply: 'x' }), refusedWith('not-understood'));
  await tom.ask('message.delete', { message: question.id });
  await tom.ask('me.leave');
  const { messages, former } = await ana.ask('history', { channel: general });
  assert.deepEqual(messages[1].reply, { id: question.id });
  assert.deepEqual(former.map(({ id, name, username }) => [id, name, username]), [[tom.welcome.you, 'Tom', null]]);
});

test('typing reaches the others, but not more often than needed', async (t) => {
  const { mira, tom, ana, general, people, server } = await world(t);
  const phone = await people.tom.signIn(t, { server });
  await tom.ask('typing', { channel: general });
  assert.deepEqual(await ana.next('typing'), { t: 'event', kind: 'typing', channel: general, member: tom.welcome.you });
  for (let i = 0; i < 20; i++) await tom.ask('typing', { channel: general });
  await mira.ask('history', { channel: general });
  assert.ok(ana.events.filter((event) => event.kind === 'typing').length <= 6);
  assert.equal([...tom.events, ...phone.events].some((event) => event.kind === 'typing'), false);
});

test('unread counts stay right when messages are deleted', async (t) => {
  const { tom, ana, general } = await world(t);
  const first = await send(tom, general, { text: 'one' });
  await send(tom, general, { text: 'two' });
  await tom.ask('message.delete', { message: first.id });
  const { read, unread } = await ana.next('read');
  assert.deepEqual([read, unread], [0, 1]);
});

test('profiles: everyone gets the change, limits hold, and old pictures are deleted', async (t) => {
  const { mira, tom, stored, server, people } = await world(t);
  const { member } = await tom.ask('me.profile', { bio: 'I like\ncake', color: '#FF8800', design: 'stars', avatar: await upload(tom, GIF), banner: await upload(tom, PNG) });
  assert.deepEqual([member.bio, member.color, member.design, member.avatar, member.banner], ['I like\ncake', '#ff8800', 'stars', hash(GIF), hash(PNG)]);
  assert.deepEqual((await mira.next('member')).member.name, 'Tom');
  assert.deepEqual((await mira.next('member')).member.name, 'Ana');
  assert.deepEqual((await mira.next('member')).member, member);
  assert.equal(stored().length, 2);
  await tom.ask('me.profile', { avatar: await upload(tom, JPEG) }); // the rest stays
  assert.deepEqual(stored(), [hash(JPEG), hash(PNG)].sort());
  assert.equal((await people.tom.signIn(t, { server })).welcome.members.find((one) => one.name === 'Tom').bio, 'I like\ncake');

  const refused = [[{ bio: 'x'.repeat(301) }, 'bio-not-allowed'], [{ color: 'red' }, 'not-understood'], [{ design: 'evil' }, 'not-understood'], [{ avatar: 999 }, 'upload-unknown']];
  for (const [wish, code] of refused) await assert.rejects(tom.ask('me.profile', wish), refusedWith(code));
  await assert.rejects(tom.ask('me.profile', { avatar: await upload(tom, fixture('video/phone.mp4')) }), refusedWith('picture-not-allowed'));
  await assert.rejects(tom.ask('me.profile', { avatar: await upload(tom, Buffer.from('<svg onload="alert(1)"/>')) }), refusedWith('picture-not-allowed'));
  await tom.ask('me.profile', { avatar: null, banner: null, color: null });
  assert.deepEqual(stored(), []);
});

test('moving pictures in a profile may be bigger than still ones, but not endless', async (t) => {
  const { tom, stored } = await world(t);
  const MB = 1024 ** 2;
  const [avatar, banner] = [makeGif({ width: 480, height: 480, frames: 20 }), makeGif({ width: 960, height: 320, frames: 25 })];
  assert.ok(avatar.length > 4 * MB && avatar.length < 5 * MB && banner.length > 7 * MB && banner.length < 8 * MB);
  const { member } = await tom.ask('me.profile', { avatar: await upload(tom, avatar), banner: await upload(tom, banner) });
  assert.deepEqual([member.avatar, member.banner], [hash(avatar), hash(banner)]);
  await assert.rejects(tom.ask('me.profile', { avatar: await upload(tom, makeGif({ width: 480, height: 480, frames: 24 })) }), refusedWith('picture-not-allowed'));
  await assert.rejects(tom.ask('me.profile', { banner: await upload(tom, makeGif({ width: 960, height: 320, frames: 29 })) }), refusedWith('picture-not-allowed'));
  assert.deepEqual(stored(), [hash(avatar), hash(banner)].sort());
});

test('the picture of a server: for the owner and admins, with limits, and it goes when nothing uses it', async (t) => {
  const { server, mira, tom, people, invite, stored, general } = await world(t);
  assert.equal(mira.welcome.server.picture, null);
  await assert.rejects(tom.ask('server.change', { picture: null }), refusedWith('not-allowed'));
  await mira.ask('server.change', { picture: await upload(mira, GIF) });
  assert.deepEqual((({ name, picture }) => [name, picture])(await tom.next('server')), ['Test server', hash(GIF)]);
  assert.deepEqual(stored(), [hash(GIF)]);
  for (const [wish, code] of [[{ picture: 999 }, 'upload-unknown'], [{ picture: 'x' }, 'upload-unknown'], [{}, 'server-name'], [{ picture: null, name: '' }, 'server-name']]) await assert.rejects(mira.ask('server.change', wish), refusedWith(code), code);
  for (const bad of [Buffer.from('<svg onload="alert(1)"/>'), fixture('video/phone.mp4'), makeGif({ width: 480, height: 480, frames: 24 })]) {
    await assert.rejects(mira.ask('server.change', { picture: await upload(mira, bad) }), refusedWith('picture-not-allowed'));
  }

  // Another message with the same file going doesn't take the picture along.
  const message = await send(mira, general, { files: [{ upload: await upload(mira, GIF), name: 'a.gif' }] });
  await mira.ask('message.delete', { message: message.id });
  assert.deepEqual(stored(), [hash(GIF)]);

  // Admins may change it too, and people who join later see it.
  await mira.ask('member.role', { member: tom.welcome.you, role: 'admin' });
  await tom.ask('server.change', { name: 'Moon Club', picture: await upload(tom, JPEG) });
  assert.deepEqual(stored(), [hash(JPEG)]);
  const eva = await person('Eva').signIn(t, { link: await invite() });
  assert.deepEqual([eva.welcome.server.name, eva.welcome.server.picture], ['Moon Club', hash(JPEG)]);
  assert.deepEqual(Buffer.from((await eva.ask('file.read', { file: hash(JPEG), offset: 0, length: FILE_LIMITS.readPart })).bytes), JPEG);

  await server.close();
  const again = await testServer(t, { folder: server.folder });
  const back = await people.tom.signIn(t, { server: again });
  assert.equal(back.welcome.server.picture, hash(JPEG));
  await back.ask('server.change', { picture: null });
  assert.equal((await back.next('server')).picture, null);
  assert.deepEqual(stored(), []);
});

test('removing someone: they are signed out, may come back with an invite, and admins have limits', async (t) => {
  const { mira, tom, ana, people, invite, server, general } = await world(t);
  const [m, a, b] = [mira, tom, ana].map((session) => session.welcome.you);
  for (const [op, data] of [['member.kick', { member: b }], ['member.ban', { member: b }], ['ban.list', {}], ['ban.lift', { member: b }], ['member.role', { member: b, role: 'admin' }]]) {
    await assert.rejects(tom.ask(op, data), refusedWith('not-allowed'), op);
  }
  await mira.ask('member.role', { member: a, role: 'admin' });
  assert.equal((await tom.next('member')).member.name, 'Ana');
  assert.equal((await tom.next('member')).member.role, 'admin');
  await assert.rejects(tom.ask('member.role', { member: b, role: 'admin' }), refusedWith('not-allowed')); // only the owner
  await assert.rejects(tom.ask('member.kick', { member: m }), refusedWith('not-allowed'));
  await assert.rejects(tom.ask('member.kick', { member: a }), refusedWith('not-allowed')); // yourself
  await assert.rejects(tom.ask('member.kick', { member: 999 }), refusedWith('member-unknown'));
  await assert.rejects(mira.ask('member.role', { member: a, role: 'owner' }), refusedWith('not-understood'));

  await ana.ask('me.profile', { bio: 'Hi' });
  await tom.ask('member.kick', { member: b });
  assert.ok(refusedWith('removed')(await ana.ended));
  const { number, ...left } = await mira.next('left');
  assert.deepEqual([left, number], [{ t: 'event', kind: 'left', id: b, name: 'Ana', username: null }, ana.welcome.members.find((one) => one.id === b).number]);
  await assert.rejects(people.ana.signIn(t, { server }), refusedWith('removed'));
  const back = await people.ana.signIn(t, { link: await invite() });
  assert.deepEqual([back.welcome.you, back.welcome.members.find((one) => one.id === b).bio], [b, '']); // the profile was deleted
  await mira.ask('member.role', { member: b, role: 'admin' });
  await assert.rejects(tom.ask('member.ban', { member: b }), refusedWith('not-allowed')); // admins can't touch each other
  await mira.ask('member.role', { member: a, role: 'member' });
  await assert.rejects(tom.ask('invite.create', {}), refusedWith('not-allowed'));
  assert.ok(await send(back, general, { text: 'Still here' }));
});

test('banning someone: no invite helps, their messages can go too, and it can be lifted', async (t) => {
  const { server, mira, tom, ana, people, invite, general, stored } = await world(t);
  await send(tom, general, { text: 'spam', files: [{ upload: await upload(tom, PNG), name: 'a.png' }] });
  await send(ana, general, { text: 'hello' });
  await send(tom, general, { text: 'spam' });
  const id = tom.welcome.you;
  await mira.ask('member.ban', { member: id, messages: true });
  assert.ok(refusedWith('banned')(await tom.ended));
  assert.equal((await ana.next('purged')).member, id);
  assert.deepEqual((await ana.ask('history', { channel: general })).messages.map((message) => message.text), ['hello']);
  assert.deepEqual(stored(), []);
  const link = await invite();
  await assert.rejects(people.tom.signIn(t, { link }), refusedWith('banned'));
  await assert.rejects(people.tom.signIn(t, { server }), refusedWith('banned'));
  assert.deepEqual((await mira.ask('ban.list')).banned.map(({ id: who, name }) => [who, name]), [[id, 'Tom']]);
  await mira.ask('ban.lift', { member: id });
  assert.deepEqual((await mira.ask('ban.list')).banned, []);
  assert.equal((await people.tom.signIn(t, { link })).welcome.you, id);
});

test('deleting a channel deletes its files', async (t) => {
  const { mira, tom, files, stored } = await world(t);
  const { channel } = await mira.ask('channel.create', { name: 'pictures' });
  await send(tom, channel, { files: [{ upload: await upload(tom, PNG), name: 'a.png' }] });
  assert.equal(existsSync(path.join(files, hash(PNG).slice(0, 2), hash(PNG))), true);
  await mira.ask('channel.delete', { channel });
  assert.deepEqual(stored(), []);
});
