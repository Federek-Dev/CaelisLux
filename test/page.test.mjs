import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { createVault, filePermissionProtector } from '../app/lib/vault.mjs';
import { createApp } from '../app/server.mjs';
import { makeInviteLink } from '../shared/link.mjs';
import { toBase64Url } from '../shared/crypto.mjs';
import { newSecrets } from '../shared/identity.mjs';
import { suggestUsername } from '../shared/text.mjs';
import { openStore } from '../server/lib/store.mjs';
import { FAST, befriend, createFakeTorNetwork, friendly, mailboxServer, testTor } from './helpers/friends.mjs';
import { makeGif } from './helpers/gif.mjs';
import { makePng } from './helpers/png.mjs';
import { makeTyping } from './helpers/sounds.mjs';
import { NO_WINDOW, startWindows } from './helpers/window.mjs';
import { HOSTING_PORTS, afterwards, person, temporaryFolder, testServer, until } from './helpers/world.mjs';
import { VERSION } from '../server/lib/server.mjs';
import { fakeReleases } from './helpers/releases.mjs';
import { dial as dialServer } from '../app/lib/dial.mjs';
import { RefusedError } from '../shared/protocol.mjs';
import { PAUSE, SOUND, packVoice, unpackVoice } from '../shared/voice.mjs';

// The page in a real (but invisible) window, used with mouse and keyboard. Everything behind it is real as well,
// except for Tor, the router and Windows Firewall.

let windows = null;
before(async () => { if (!NO_WINDOW) windows = await startWindows(); });
after(() => windows?.close());

const pageTest = (name, work) => test(name, { skip: NO_WINDOW }, work);
const nonce = () => toBase64Url(randomBytes(16));

/** Someone's app with its page open. `names` are already in the profile. Any error in the page makes the test fail. */
async function open(t, { names = { name: 'Mira', username: 'mira' }, size, ...options } = {}) {
  const app = await createApp({ version: '1.2.3', downloads: temporaryFolder(t), ...options });
  afterwards(t, () => app.close());
  await app.opened;
  const page = await windows.open(app.origin, size);
  afterwards(t, async () => { await page.close(); assert.deepEqual(page.errors, []); });
  page.app = app;
  if (names) {
    await page.click('#me-bar');
    await page.click('Edit profile');
    await page.type('Name', names.name);
    await page.type('Username', names.username);
    await page.click('Save');
    await page.gone('Save');
    await page.see(names.name);
  }
  return page;
}
const joins = async (page, link) => {
  await page.click('#join-button');
  await page.type('Invite link', link);
  await page.click('#join-submit');
};
const vaultIn = (folder) => createVault({ file: path.join(folder, 'account.vault'), protector: filePermissionProtector() });
/** An invite link, from a page whose person can make one. */
async function makeLink(page) {
  await page.click('Invite people');
  await page.click('Make a link');
  await page.see('Your new link');
  const link = await page.run(() => document.querySelector('.invite-link').value);
  await page.key('Escape');
  await page.gone('Invite people to');
  return link;
}
/** Someone else on a server where the page's person can invite people. */
async function friendOn(t, page, name, options = {}) {
  const link = await makeLink(page);
  const who = person(name, newSecrets(), suggestUsername(name));
  return Object.assign(await who.signIn(t, { link, ...options }), { person: who });
}
const send = (one, text, more = {}, channel = one.welcome.channels[0].id) => one.ask('message.send', { channel, nonce: nonce(), text, ...more }).then((answer) => answer.message);
/** Mira's own server with the page showing it. */
async function atHome(t, options) {
  const server = await testServer(t, { name: 'Moon Club' });
  const page = await open(t, options);
  await joins(page, server.link);
  await page.see('Write the first message!');
  return { server, page };
}

pageTest('a new person: a wrong link, a name, a server, and the first messages', async (t) => {
  const server = await testServer(t, { name: 'Moon Club' });
  const page = await open(t, { names: null });
  await page.see('Make yourself at home.');
  await page.click('#join-submit');
  await page.see('Paste the invite link you were given.');
  await page.type('Invite link', 'https://example.com/join');
  await page.click('#join-submit');
  await page.see('This isn’t a complete CaelisLux invite link.');
  await page.type('Invite link', server.link.replace(/.{40}/g, '$&\n')); // as a mail program breaks it
  await page.click('#join-submit');
  await page.see('Choose your name');
  await page.type('Your name', 'Mira Moon');
  assert.equal(await page.run(() => document.querySelector('.username-input input').value), 'mira_moon'); // it follows the name
  await page.type('Your name', 'M');
  await page.click('Save and join');
  await page.see('Names have 2 to 32 characters');
  await page.type('Your name', 'Mira');
  await page.key('Enter');
  await page.see('Write the first message!');
  await page.type('Message', 'Hello **moon**');
  await page.key('Enter', { shift: true });
  await page.command('Input.insertText', { text: 'second line' });
  await page.key('Enter');
  await page.see('second line');
  assert.equal(await page.run(() => document.querySelector('#message-input').value), '');

  const tom = await friendOn(t, page, 'Tom');
  assert.match((await tom.ask('history', { channel: tom.welcome.channels[0].id })).messages.at(-1).text, /^Hello \*\*moon\*\*\nsecond line$/);
  await send(tom, '<img src=x onerror="document.title=1"><b>not bold</b>');
  await page.see('<b>not bold</b>'); // it's only text
  assert.equal(await page.run(() => document.querySelectorAll('#message-list :is(img, b)').length), 0);
  await tom.ask('typing', { channel: tom.welcome.channels[0].id });
  await page.see('Tom is typing…');
});

pageTest('messages: reply, copy, delete, files, and links that ask first', async (t) => {
  const { page } = await atHome(t);
  const tom = await friendOn(t, page, 'Tom');
  await send(tom, 'Look at https://example.com/moon?phase=full tonight');
  await page.see('tonight');
  await page.click('.message-link');
  await page.see('Open an external website?');
  await page.see('https://example.com/moon?phase=full');
  await page.click('Cancel');
  assert.deepEqual(page.opened, []);
  await page.click('.message-link');
  await page.click('Open website');
  await until(() => page.opened.length, 'the browser');
  assert.deepEqual(page.opened, ['https://example.com/moon?phase=full']);

  await page.click('.message-words', { right: true });
  await page.click('Copy text');
  assert.equal(await page.until(() => window.copied, 'the copy'), 'Look at https://example.com/moon?phase=full tonight');
  await page.click('.message-words', { right: true });
  await page.click('Reply');
  await page.type('Message', 'I will!');
  await page.key('Enter');
  const answer = (await tom.next('message')).message;
  assert.equal(answer.text, 'I will!');
  assert.match(answer.reply.text, /^Look at/);

  // A picture with a text, and a picture seen large.
  const folder = temporaryFolder(t);
  const [picture, notes] = [path.join(folder, 'night.png'), path.join(folder, 'notes.txt')];
  writeFileSync(picture, makePng(300, 200, '#101840', '#8040c0'));
  writeFileSync(notes, 'some notes');
  await page.choose('Add pictures or files', [picture, notes]);
  await page.see('notes.txt');
  await page.type('Message', 'From yesterday');
  await page.click('Send message');
  const { files } = (await tom.next('message')).message;
  assert.deepEqual(files.map(({ name, kind }) => [name, kind]), [['night.png', 'picture'], ['notes.txt', 'file']]);
  await page.gone('Sending', { anywhere: true });
  await page.click('.image-open');
  await page.see('night.png');
  await page.key('Escape');
  await page.gone('Next picture');

  await page.click('.message-words', { right: true, within: 'From yesterday' });
  await page.click('Delete');
  await page.see('Delete your message?');
  await page.click('Delete');
  await page.gone('From yesterday');
  await tom.next('deleted');
});

pageTest('a card never shows the pictures of the person before', async (t) => {
  const { page } = await atHome(t);
  const [first, second] = ['#d06020', '#2040c0'].map((color) => `data:image/png;base64,${makePng(900, 300, color, color).toString('base64')}`);
  const seen = await page.run(async (one, other) => {
    const { createCard } = await import('/people.mjs');
    const card = createCard();
    document.body.append(card.node);
    const paint = (id, name, address) => card.paint({ id, name, username: name.toLowerCase(), color: null, avatarUrl: address, bannerUrl: address, status: '', bio: '' });
    const pictures = () => [...card.node.querySelectorAll('img')].map((node) => [node.src.length, node.naturalWidth]);
    paint(1, 'Mira', one);
    await Promise.all([...card.node.querySelectorAll('img')].map((node) => node.decode()));
    const before = pictures();
    const [kept] = card.node.querySelectorAll('img');
    paint(1, 'Mira', one);
    const isSame = kept === card.node.querySelector('img');
    paint(2, 'Tom', other);
    const after = pictures(); // his are still on their way
    await Promise.all([...card.node.querySelectorAll('img')].map((node) => node.decode()));
    const loaded = pictures();
    paint(3, 'Ina', null);
    const none = pictures();
    card.node.remove();
    return { before, isSame, after, loaded, none };
  }, first, second);
  assert.deepEqual(seen, { before: [[first.length, 900], [first.length, 900]], isSame: true, after: [[second.length, 0], [second.length, 0]], loaded: [[second.length, 900], [second.length, 900]], none: [] });
});

pageTest('a picture seen large: zooming around the pointer, and a magnifying glass while the button is held', async (t) => {
  const { page } = await atHome(t);
  await page.see('Write the first message!');
  const folder = temporaryFolder(t);
  const [small, large] = [path.join(folder, 'small.png'), path.join(folder, 'large.png')];
  writeFileSync(small, makePng(300, 200, '#101840', '#8040c0'));
  writeFileSync(large, makePng(2400, 1600, '#d06020', '#2040c0'));
  await page.choose('Add pictures or files', [small, large]);
  await page.see('large.png');
  await page.click('Send message');
  await page.gone('Sending', { anywhere: true });
  await page.until(() => document.querySelectorAll('.image-open').length === 2, 'the pictures');
  const mouse = (type, x, y, more = {}) => page.command('Input.dispatchMouseEvent', { type, x, y, ...more });
  /** With Shift, Windows says that the wheel scrolls sideways. */
  const wheel = (x, y, turn, shift = false, held = false) => mouse('mouseWheel', x, y, { deltaX: shift ? turn : 0, deltaY: shift ? 0 : turn, modifiers: shift ? 8 : 0, buttons: held ? 1 : 0 });
  const press = (x, y) => mouse('mousePressed', x, y, { button: 'left', buttons: 1, clickCount: 1 });
  const release = (x, y) => mouse('mouseReleased', x, y, { button: 'left', buttons: 0, clickCount: 1 });
  const look = () => page.run(() => {
    const box = (what) => { const { left, top, width, height } = document.querySelector(what).getBoundingClientRect(); return { left, top, width, height }; };
    return { open: document.querySelector('#viewer').open, name: document.querySelector('#viewer-image').alt, ready: document.querySelector('#viewer-image').complete && document.querySelector('#viewer-image').naturalWidth > 0,
      picture: box('#viewer-image'), glass: document.querySelector('#viewer-lens').hidden ? null : box('#viewer-lens'), inside: box('#viewer-lens-image'), percent: document.querySelector('#viewer-zoom').textContent, tip: document.querySelector('#viewer-tip').textContent };
  });
  const when = (check, what) => until(async () => { const now = await look(); return check(now) && now; }, what);
  /** Which part of the picture is at this place: from 0 to 1 in both directions. */
  const partAt = ({ left, top, width, height }, x, y) => [(x - left) / width, (y - top) / height];
  const isNear = (a, b, by = 0.006) => assert.ok(a.every((value, i) => Math.abs(value - b[i]) < by), `${a} isn’t ${b}`);

  // The menu copies one picture, the one that was clicked. Without a click on one of them, it only saves them all.
  await page.run(() => { document.querySelectorAll('.image-open')[1].id = 'second-picture'; });
  await page.click('#second-picture', { right: true });
  await page.click('Copy picture');
  assert.deepEqual(await page.until(async () => { if (!window.copied) return null; const { width, height } = await createImageBitmap(window.copied); return [window.copied.type, width, height]; }, 'the copy'), ['image/png', 2400, 1600]);
  await page.run(() => { window.copied = null; });

  // A small one, which "actual size" did nothing for.
  await page.run(() => document.querySelectorAll('.image-open')[0].click());
  let now = await when(({ ready }) => ready, 'the picture');
  assert.deepEqual([now.name, now.percent, now.picture.width, now.glass], ['small.png', '100%', 300, null]);
  await page.click('#viewer-image');
  assert.deepEqual([(await look()).percent, (await look()).picture.width], ['200%', 600]);
  await page.click('#viewer-image');
  assert.equal((await look()).picture.width, 300);
  await wheel(640, 420, -100, true);
  now = await when(({ picture }) => picture.width > 340, 'a larger picture');
  assert.ok(now.picture.width < 380, now.picture.width);
  for (let i = 0; i < 20; i++) await wheel(640, 420, -300, true);
  assert.equal((await when(({ percent }) => percent === '800%', 'the limit')).picture.width, 2400);
  await wheel(640, 420, 100); // without Shift, it only moves
  assert.equal((await look()).percent, '800%');
  for (let i = 0; i < 6; i++) await wheel(640, 420, 300, true);
  await when(({ percent }) => parseInt(percent, 10) < 700, 'a smaller picture');
  // Two more ways it can come: Shift with a wheel that isn't turned sideways, and a pinch on a touchpad.
  for (let i = 0; i < 6; i++) for (const modifiers of [8, 2]) await mouse('mouseWheel', 640, 420, { deltaX: 0, deltaY: 300, modifiers });
  await when(({ picture }) => picture.width === 300, 'the size that fits');
  assert.deepEqual(await page.flaws(), []);

  // Copying it, with the button and with the keys. Other programs take only PNG.
  const copied = async () => { await page.until(() => window.copied, 'the copy'); return page.run(async () => { const { copied: png } = window; window.copied = null; const { width, height } = await createImageBitmap(png); return [png.type, width, height]; }); };
  await page.click('Copy picture');
  assert.deepEqual(await copied(), ['image/png', 300, 200]);
  await page.see('Copied.');

  // A large one. What is under the pointer stays there.
  await page.key('ArrowRight');
  now = await when(({ name, ready }) => ready && name === 'large.png', 'the other picture');
  assert.ok(now.picture.width < 1200 && parseInt(now.percent, 10) < 50, now.percent);
  const [x, y] = [now.picture.left + now.picture.width * 0.7, now.picture.top + now.picture.height * 0.3];
  for (let i = 0; i < 5; i++) await wheel(x, y, -200, true);
  now = await when(({ picture }) => picture.width > 3000, 'a larger picture');
  isNear(partAt(now.picture, x, y), [0.7, 0.3]);

  await page.key('c', { ctrl: true });
  assert.deepEqual(await copied(), ['image/png', 2400, 1600]);

  // The magnifying glass, on top of that.
  await press(x, y);
  now = await when(({ glass }) => glass, 'the magnifying glass');
  const { percent } = now;
  assert.deepEqual([Math.round(now.glass.left + now.glass.width / 2), Math.round(now.glass.top + now.glass.height / 2), now.glass.width], [Math.round(x), Math.round(y), 240]);
  isNear(partAt(now.inside, x, y), partAt(now.picture, x, y));
  assert.equal(Math.round(now.inside.width / now.picture.width * 100), 200);
  assert.match(now.tip, /Scroll down for a larger glass/);
  await mouse('mouseMoved', x - 120, y + 60, { button: 'left', buttons: 1 });
  now = await when(({ glass }) => Math.round(glass.left + glass.width / 2) === Math.round(x - 120), 'it to follow');
  isNear(partAt(now.inside, x - 120, y + 60), partAt(now.picture, x - 120, y + 60));
  await wheel(x - 120, y + 60, -100, false, true); // up is smaller, and down is larger
  now = await when(({ glass }) => glass.width < 210, 'a smaller glass');
  for (let i = 0; i < 2; i++) await wheel(x - 120, y + 60, 100, false, true);
  now = await when(({ glass }) => glass.width > 280, 'a larger glass');
  assert.equal(Math.round(now.inside.width / now.picture.width * 100), 200);
  await wheel(x - 120, y + 60, -100, true, true);
  now = await when(({ inside, picture }) => inside.width / picture.width > 2.3, 'a stronger glass');
  assert.equal(now.percent, percent); // the picture itself stays as it is
  isNear(partAt(now.inside, x - 120, y + 60), partAt(now.picture, x - 120, y + 60));
  if (process.env.SHOTS) writeFileSync(path.join(process.env.SHOTS, 'glass.png'), await page.picture());
  const { width } = now.glass;
  await release(x - 120, y + 60);
  now = await when(({ glass }) => !glass, 'the end');
  assert.deepEqual([now.open, now.percent], [true, percent]); // it was no click

  // It's as large and strong as last time, and letting go beside the picture closes nothing.
  await page.click('#viewer-zoom');
  now = await when(({ picture }) => picture.width < 1200, 'the size that fits');
  await press(now.picture.left + 40, now.picture.top + 40);
  await mouse('mouseMoved', now.picture.left - 30, now.picture.top + 40, { button: 'left', buttons: 1 });
  now = await when(({ glass }) => glass, 'the magnifying glass at once');
  assert.equal(now.glass.width, width);
  await release(now.picture.left - 30, now.picture.top + 40);
  now = await when(({ glass }) => !glass, 'the end');
  assert.equal(now.open, true);
  await page.key('+');
  assert.notEqual((await look()).percent, now.percent);
  await page.key('0');
  assert.equal((await look()).percent, now.percent);
  await mouse('mousePressed', now.picture.left - 30, 420, { button: 'left', buttons: 1, clickCount: 1 });
  await release(now.picture.left - 30, 420);
  await when(({ open }) => !open, 'the end');
});

pageTest('trusted websites: links to them open at once, and everything that only looks like them asks', async (t) => {
  const { page } = await atHome(t);
  const tom = await friendOn(t, page, 'Tom');
  const question = () => page.run(() => document.querySelector('#dialog').open);
  const link = async (address) => {
    await send(tom, `${address} look`);
    await page.until((text) => [...document.querySelectorAll('.message-link')].at(-1)?.textContent === text, 'the link', address);
    await page.run(() => { for (const node of [...document.querySelectorAll('.message-link')].slice(0, -1)) node.classList.replace('message-link', 'older'); }); // so there is just one to click
  };
  await link('https://www.tiktok.com/@mira/video/1');
  // A change of mind counts for nothing.
  await page.click('.message-link');
  await page.click('Trust tiktok.com');
  assert.deepEqual(await page.flaws(), []);
  await page.click('Cancel');
  await page.click('.message-link');
  await page.see('Trust tiktok.com');
  assert.equal(await page.run(() => document.querySelector('#trust-site').checked), false);
  await page.click('Trust tiktok.com');
  await page.click('Open website');
  await page.see('Links to tiktok.com now open without asking.', { anywhere: true });
  assert.deepEqual(page.opened, ['https://www.tiktok.com/@mira/video/1']);
  await page.click('.message-link');
  await until(() => page.opened.length === 2, 'the browser');
  assert.equal(await question(), false);

  for (const [address, offered] of [['https://tiktоk.com/@mira', false], ['https://tiktok.com.example.org/', true], ['http://www.tiktok.com/', false], ['https://vm.tiktok.com/ZN1/', true], ['https://192.168.1.1/', false]]) {
    await link(address);
    await page.click('.message-link');
    await page.see('Open ');
    assert.deepEqual([address, await question(), await page.run(() => Boolean(document.querySelector('#trust-site')))], [address, true, offered]);
    await page.click('Cancel');
  }
  assert.equal(page.opened.length, 2);

  // In the settings, you see and change the list.
  await page.click('#settings-button');
  const sites = () => page.run(() => [...document.querySelectorAll('#trusted-list .manage-name')].map((node) => node.textContent));
  assert.deepEqual(await sites(), ['tiktok.com']);
  await page.type('#trusted-name', 'https://www.youtube.com/');
  await page.click('Add');
  await page.see('youtube.com');
  assert.deepEqual(await sites(), ['tiktok.com', 'youtube.com']);
  await page.type('#trusted-name', 'tiktоk.com');
  await page.key('Enter');
  await page.see('This name has special letters.');
  assert.deepEqual(await page.flaws(), []);
  await page.click('Remove tiktok.com');
  await page.gone('tiktok.com');
  assert.deepEqual(await sites(), ['youtube.com']);
  await page.key('Escape');
  await link('https://www.tiktok.com/@mira/video/2');
  await page.click('.message-link');
  await page.see('Open an external website?');
  assert.equal(page.opened.length, 2);
});

const words = (page) => page.run(() => [...document.querySelectorAll('.message-words')].map((node) => node.textContent));
const box = (page) => page.run(() => document.querySelector('#message-input').value);

pageTest('changing a message: with the menu or the arrow key, and what you were writing stays', async (t) => {
  const { page } = await atHome(t);
  const tom = await friendOn(t, page, 'Tom');
  await page.type('Message', 'Helo Tom');
  await page.key('Enter');
  const { message } = await tom.next('message');
  await send(tom, 'Hi!', { reply: message.id });
  await page.see('Hi!');
  // Something is half written, and it waits until the change is done.
  await page.type('Message', 'By the way');
  await page.click('.message-words', { right: true, within: 'Helo Tom' });
  await page.click('Edit');
  await page.see('Change your message');
  assert.equal(await box(page), 'Helo Tom');
  await page.type('Message', 'Hello Tom');
  await page.key('Enter');
  const { message: changed } = await tom.next('edited');
  assert.equal(changed.text, 'Hello Tom');
  await page.gone('Change your message');
  assert.equal(await box(page), 'By the way');
  assert.deepEqual(await words(page), ['Hello Tom', 'Hi!']);
  assert.deepEqual(await page.run(() => [...document.querySelectorAll('.message')].map((node) => window.look.isVisible(node.querySelector('.message-edited')))), [true, false]);
  assert.equal(await page.run(() => document.querySelector('.quote-text').textContent), 'Hello Tom');

  // Someone else's message has no such entry, and the arrow only works in an empty box.
  await page.click('.message-words', { right: true, within: 'Hi!' });
  await page.see('Copy text');
  assert.equal((await menuOf(page)).includes('Edit'), false);
  await page.key('Escape');
  await page.click('Message');
  await page.key('ArrowUp');
  assert.equal(await box(page), 'By the way');
  await page.type('Message', '');
  await page.key('ArrowUp');
  await page.see('Change your message');
  assert.equal(await box(page), 'Hello Tom');
  await page.key('Escape');
  await page.gone('Change your message');
  assert.equal(await box(page), '');

  // Tom changes his. If yours is deleted while you change it, there is nothing left to change.
  const [, his] = (await tom.ask('history', { channel: tom.welcome.channels[0].id, limit: 10 })).messages;
  await page.key('ArrowUp');
  await tom.ask('message.edit', { message: his.id, text: 'Hi there!' });
  await page.see('Hi there!');
  await page.see('Change your message');
  await page.type('Message', '');
  assert.equal(await page.run(() => document.querySelector('#send-button').disabled), true);
  await page.click('.message-words', { right: true, within: 'Hello Tom' });
  await page.click('Delete');
  await page.click('Delete');
  await page.gone('Change your message');
  await page.see('Deleted message');
});

pageTest('searching: marked words, one channel or all, and a jump to a message that is far back', async (t) => {
  const { page, server } = await atHome(t, { book: { retryFactor: 0.02 } });
  const guest = await friendOn(t, page, 'Tom');
  await create(page, 'channel');
  await page.type('Name', 'food');
  await page.click('Create channel');
  const isOpen = (name) => page.until((wanted) => document.querySelector('#channel-name').textContent === wanted, name, name);
  await isOpen('food');
  const { channels: [general, food] } = await guest.next('channels');
  // Nobody can write 400 messages at once, so they get into the server's store while it's off.
  await server.close();
  const store = openStore(path.join(server.folder, 'server.db'));
  const write = (text, channel) => store.addMessage(guest.welcome.you, channel.id, nonce(), text).message;
  write('Pizza is best on Fridays', food);
  const old = write('My favourite pízza has mushrooms', general);
  for (let i = 1; i <= 400; i++) write(`Message number ${i}`, general);
  store.close();
  await testServer(t, { folder: server.folder, port: server.port });
  const tom = await guest.person.signIn(t, { server });
  // Once they're read, the channel opens at its end.
  const read = () => page.until((name) => { const list = document.querySelector('#message-list'); list.scrollTop = list.scrollHeight; return ![...document.querySelectorAll('.channel-item')].find((item) => item.textContent.includes(name)).querySelector('.unread'); }, 'that everything is read', general.name);
  await page.click('.channel-item', { within: general.name });
  await page.see('Message number 400');
  await read();
  await page.click('.channel-item', { within: 'food' });
  await page.see('Fridays');
  await page.click('.channel-item', { within: general.name });
  await page.see('Message number 400');
  assert.equal((await page.text()).includes('mushrooms'), false);

  await page.key('f', { ctrl: true });
  await page.type('Search messages', 'pizza');
  const found = () => page.run(() => [...document.querySelectorAll('.search-result')].map((node) => [node.querySelector('.search-text').textContent, [...node.querySelectorAll('mark')].map((mark) => mark.textContent).join()]));
  await page.until(() => document.querySelector('.search-result'), 'the result');
  assert.deepEqual(await found(), [['My favourite pízza has mushrooms', 'pízza']]);
  await page.click('All channels');
  await page.until(() => document.querySelectorAll('.search-result').length === 2, 'both');
  assert.deepEqual(await found(), [['My favourite pízza has mushrooms', 'pízza'], ['Pizza is best on Fridays', 'Pizza']]);

  // The message is 400 messages back, so the chat opens there. New ones don't push it away.
  await page.click('.search-result', { within: 'mushrooms' });
  await page.until(() => document.querySelector('.message.highlight .message-words')?.textContent.includes('mushrooms'), 'the message');
  const seen = await words(page);
  assert.equal(seen.includes('Message number 400'), false);
  await send(tom, 'Something new', {}, general.id);
  await page.until(() => document.querySelector('.channel-item .unread'), 'the number at the channel');
  assert.equal((await words(page)).includes('Something new'), false);
  await page.click('#jump-button');
  await page.see('Something new');
  await page.until(() => !document.querySelector('.channel-item .unread'), 'that it’s read');

  // Going down by hand leads to the same place, without gaps.
  await page.click('.search-result', { within: 'mushrooms' });
  await page.until(() => document.querySelector('.message.highlight .message-words')?.textContent.includes('mushrooms'), 'the message again');
  await page.until(() => { const list = document.querySelector('#message-list'); list.scrollTop = list.scrollHeight; return [...document.querySelectorAll('.message-words')].at(-1).textContent === 'Something new'; }, 'the end');
  const all = await words(page);
  assert.deepEqual(all.slice(-401), [...Array.from({ length: 400 }, (_, index) => `Message number ${index + 1}`), 'Something new']);
  await send(tom, 'The newest', {}, general.id);
  await page.see('The newest');

  // A result in another channel opens that one. What is deleted goes from the results as well.
  await page.click('.search-result', { within: 'Fridays' });
  await isOpen('food');
  await page.see('Pizza is best on Fridays');
  await tom.ask('message.delete', { message: old.id });
  await page.until(() => document.querySelectorAll('.search-result').length === 1, 'one result');
  await page.type('Search messages', 'nothing like this');
  await page.see('Nothing found.');
  await page.key('Escape');
  await page.until(() => !window.look.isVisible(document.querySelector('#search-panel')), 'the search to close');
});

pageTest('a private chat: changing a message while the friend is away, and searching in one or all', async (t) => {
  const network = createFakeTorNetwork();
  const page = await open(t, { friends: { folder: temporaryFolder(t), tor: await testTor(t, { network }), times: FAST, publishing: { publishTimeoutMs: 3000, settleMs: 200 } } });
  const leo = await friendly(t, 'Leo', { network });
  await page.click('#friends-button');
  await page.click('Add a friend', { within: 'You don’t need a server' });
  await page.click('Make a code');
  await page.see('Send this code to your friend');
  await leo.friends.useCode(await page.run(() => document.querySelector('.friend-code').textContent));
  await page.see('Leo is your friend now.', { anywhere: true });
  await page.see('Write the first message!');
  await page.type('Message', 'See you at eigth');
  await page.key('Enter');
  await page.see('Delivered');
  await leo.stop();
  await page.see('Offline. What you write is sent');
  await page.click('Message');
  await page.key('ArrowUp');
  await page.type('Message', 'See you at eight');
  await page.key('Enter');
  await page.see('The change waits until Leo is online');
  leo.start();
  await page.see('Delivered');
  assert.deepEqual(await leo.texts(), ['See you at eight']);
  const [{ id }] = (await leo.friends.open(2)).messages;
  await leo.friends.send(2, nonce(), 'Finee', { reply: id });
  await page.see('Finee');
  await leo.friends.edit(2, (await leo.friends.open(2)).messages.at(-1).id, 'Fine');
  await page.gone('Finee');
  await page.see('edited');

  await page.click('Search');
  await page.type('Search messages', 'EIGHT');
  await page.until(() => document.querySelector('.search-result mark')?.textContent === 'eight', 'the result');
  await page.click('All chats');
  await page.until(() => document.querySelector('.search-place')?.textContent === 'Leo', 'whose chat it is');
  await page.click('.search-result');
  await page.until(() => document.querySelector('.message.highlight'), 'the message');
});

pageTest('letting people in one by one: waiting, a no, a yes, and changing one’s mind', async (t) => {
  const { page } = await atHome(t);
  await page.click('#server-menu');
  await page.click('New people');
  await page.click('Let people in one by one');
  await page.see('Nobody is waiting right now.');
  await page.click('Invite people');
  await page.see('They come in once you or an admin says yes.');
  await page.click('Make a link');
  await page.see('Your new link');
  const link = await page.run(() => document.querySelector('.invite-link').value);
  await page.key('Escape');
  await page.gone('Invite people to');
  await page.key('Escape');
  await page.gone('Server settings');

  const other = await open(t, { names: { name: 'Tom', username: 'tom' }, book: { retryFactor: 0.02 } });
  await joins(other, link);
  await other.see('Waiting to be let in');
  await other.see('Moon Club');
  assert.equal((await other.text()).includes('Write the first message'), false);
  await page.see('Tom wants to join “Moon Club”.', { anywhere: true });
  await page.click('Show me');
  await page.see('Waiting to join');
  await page.see('Invited by Mira');
  await page.click('Decline');
  await page.see('They’ll see that their request was declined.');
  await page.click('Decline', { within: 'They’ll see' });
  await page.gone('Someone wants to join', { anywhere: true });
  await page.see('Nobody is waiting right now.'); // back where it was
  await other.see('declined your request to join');
  // His window has nothing but the way out.
  await other.click('Server settings');
  await other.see('The owner or an admin declined your request to join.');
  assert.deepEqual(await tabsOf(other), ['Overview', 'Remove from my list']);
  await other.key('Escape');
  await page.key('Escape');

  // He asks again, takes it back, and asks once more.
  await joins(other, link);
  await other.see('Waiting to be let in');
  await page.see('Someone wants to join', { anywhere: true });
  await other.click('Take back my request');
  await other.click('Take back');
  await other.gone('Moon Club');
  await page.gone('Someone wants to join', { anywhere: true });
  await joins(other, link);
  await other.see('Waiting to be let in');
  await page.click('#waiting-button');
  await page.click('Let in');
  await page.see('Nobody is waiting right now.');
  await page.key('Escape');
  await other.see('Write the first message!');
  await other.see('You were let in to “Moon Club”.', { anywhere: true });
  await page.see('Tom');
  await other.type('Message', 'Thanks!');
  await other.key('Enter');
  await page.see('Thanks!');
});

pageTest('what happens elsewhere leaves you alone: your reply, the “New” line, and the window that is open', async (t) => {
  const { page } = await atHome(t);
  const ina = await friendOn(t, page, 'Ina');
  const there = await testServer(t, { name: 'Sun Club' });
  await joins(page, there.link);
  await page.see('Sun Club');
  await page.see('Write the first message!');
  const tom = await friendOn(t, page, 'Tom');

  // Messages have the same numbers on every server. Only the one that you reply to matters.
  const [hers, his] = [await send(ina, 'Hello from the moon'), await send(tom, 'Hello from the sun')];
  assert.equal(hers.id, his.id);
  await page.see('Hello from the sun');
  await page.click('.message-words', { right: true });
  await page.click('Reply');
  await page.see('Reply to Tom');
  const elsewhere = () => page.run(() => document.querySelectorAll('.server-list .unread').length);
  assert.equal(await elsewhere(), 1);
  await ina.ask('message.delete', { message: hers.id });
  await until(async () => await elsewhere() === 0, 'the message on the other server to go');
  await page.see('Reply to Tom');
  await tom.ask('message.delete', { message: his.id });
  await page.gone('Reply to Tom');

  // The line stands before the first message that you haven't seen, also the second time you look away.
  const look = (on) => page.run((value) => { document.hasFocus = () => value; window.dispatchEvent(new Event(value ? 'focus' : 'blur')); }, on);
  const news = () => page.run(() => { const all = [...document.querySelector('#message-list').children]; return all.slice(all.findIndex((node) => node.matches('.new')) + 1).map((node) => node.querySelector('.message-words').textContent); });
  await look(false);
  for (const text of ['One', 'Two']) await send(tom, text);
  await page.see('Two');
  assert.deepEqual(await news(), ['One', 'Two']);
  await look(true);
  await page.until(() => !document.title.startsWith('('), 'that you’ve read them');
  assert.deepEqual(await news(), ['One', 'Two']); // it stays while you read
  await look(false);
  await send(tom, 'Three');
  await page.see('Three');
  assert.deepEqual(await news(), ['Three']);

  // A server takes its time, and meanwhile you close the window and open another one.
  await page.run(() => {
    const real = window.fetch;
    window.fetch = async (address, options) => {
      if (!String(address).endsWith('category/create')) return real(address, options);
      await new Promise((resolve) => { window.goOn = resolve; });
      return real(address, window.broken ? { ...options, body: '{"server":"x","name":"y"}' } : options);
    };
  });
  const grouping = async (name) => {
    await create(page, 'category');
    await page.type('Name', name);
    await page.click('Create category');
    await page.until(() => window.goOn, 'the server to be asked');
    await page.key('Escape');
    await page.gone('Private category');
    await create(page, 'channel');
    await page.type('Name', 'my plans');
    await page.run(() => { window.goOn(); window.goOn = null; });
  };
  const typed = () => page.run(() => document.querySelector('#dialog').open && document.querySelector('#dialog input').value);
  await grouping('Games');
  await page.see('Games', { anywhere: true });
  assert.equal(await typed(), 'my plans');
  await page.key('Escape');
  await page.gone('Create channel');
  // If it doesn't work, you still hear about it.
  await page.run(() => { window.broken = true; });
  await grouping('Work');
  await page.until(() => !document.querySelector('#action-error').hidden, 'the problem');
  assert.equal(await typed(), 'my plans');
});

/** Right-clicks the empty space below the channels. */
async function clickEmpty(page) {
  await page.until(() => !document.querySelector('dialog[open]'), 'the windows to close');
  const { x, y } = await page.run(() => { const box = document.querySelector('.contacts-scroll').getBoundingClientRect(); return { x: box.left + 60, y: box.bottom - 14 }; });
  for (const type of ['mousePressed', 'mouseReleased']) await page.command('Input.dispatchMouseEvent', { type, x, y, button: 'right', buttons: 2, clickCount: 1 });
}
/** Opens the window for a new channel or category that way. */
async function create(page, what) {
  await clickEmpty(page);
  await menuIsOpen(page);
  await page.click(`Create ${what}`);
}
/** Opens the permissions of a channel or a category in the list. */
async function permissionsOf(page, name) {
  await page.click(await page.run((wanted) => (document.querySelector(`.channel-item[title^="${wanted}"]`) ? `.channel-item[title^="${wanted}"]` : wanted), name), { right: true });
  await menuIsOpen(page);
  await page.click('Permissions');
  await page.see('If someone has several roles');
}
/** The tabs in the settings of a server, and the ways out at the bottom left. */
const tabsOf = (page) => page.run(() => [...document.querySelectorAll('#server-tabs button, .server-ends button')].filter((node) => node.checkVisibility()).map((node) => node.ariaLabel ?? node.innerText.trim()));
/** The lines about the versions in the settings of a server: which one, what it says, and whether it's marked as old. */
const versionsIn = (page) => page.run(() => [...document.querySelectorAll('.sheet-row:has(.version-badge)')].filter((node) => node.checkVisibility()).map((node) => [node.querySelector('.version-badge').textContent, node.querySelector('.setting-summary').textContent, node.dataset.old]));
/** Opens the window for roles through the settings of the server. */
async function openRoles(page) {
  await page.click('#server-menu');
  await page.click('Roles');
  await page.click('Manage roles');
  await page.see('Roles on');
}
/** Makes a role in that window and types its name. */
async function addRole(page, name) {
  await page.click('#role-add');
  await page.until(() => document.activeElement?.value?.startsWith('New role'), 'the new role');
  await page.type('Name', name);
}
const rolesIn = (page) => page.run(() => [...document.querySelectorAll('#role-list .place-person-name')].map((node) => node.textContent));
async function saveRoles(page) {
  await page.click('Save');
  await page.see('Saved.');
}
/** The list of channels as people see it: "general", "> Work" for a category, "v Work" when it's open, and "*" for a lock. */
const channelRows = (page) => page.run(() => [...document.querySelectorAll('#channel-list > li')].map((row) => {
  const category = row.querySelector('.category-name');
  if (category) return `${category.ariaExpanded === 'true' ? 'v' : '>'} ${category.textContent}`;
  return `${row.querySelector('.contact-name').textContent}${row.querySelector('use').getAttribute('href') === '#i-lock' ? '*' : ''}`;
}).join(', '));
const rowsAre = (page, wanted) => until(async () => await channelRows(page) === wanted, `the channels: ${wanted}`).catch(async (error) => { throw new Error(`${error.message} There is: ${await channelRows(page)}`); });
const groupsOf = (page) => page.run(() => [...document.querySelectorAll('#member-list section')].map((group) => `${group.querySelector('.member-group-name').textContent}: ${[...group.querySelectorAll('.contact-name')].map((name) => name.textContent).join(', ')}`));

pageTest('roles: made, given, and what someone with or without one sees', async (t) => {
  const { page } = await atHome(t);
  const link = await makeLink(page);
  const tom = await open(t, { names: { name: 'Tom', username: 'tom' } });
  await joins(tom, link);
  await tom.see('Write the first message!');
  await page.see('Tom', { anywhere: true });

  // Without any role, a private channel is only for those who run the server, and the page says so.
  await create(page, 'channel');
  await page.click('Private channel');
  await page.see('There are no roles yet, so only the owner and admins will see it.');
  await page.key('Escape');

  await openRoles(page);
  await page.see('There are no roles yet');
  await addRole(page, ' ');
  await page.click('Save');
  await page.see('Names of roles have 1 to 32 characters.');
  await page.type('Name', 'Team');
  await page.click('Colour 4');
  await saveRoles(page);
  await page.click('People');
  await page.see('Tick everyone who should have this role.');
  await page.click('Tom (@tom)');
  await until(async () => (await groupsOf(page)).join(' | ') === 'Team: Tom | Online: Mira (you)', 'the group');
  await page.see('1 person');
  await addRole(page, 'team');
  await page.click('Save');
  await page.see('There is already a role with this name.');
  await page.type('Name', 'News');
  await page.click('None');
  await page.click('Their own group in the list of members');
  await saveRoles(page);
  await page.click('Move up');
  await until(async () => (await rolesIn(page)).join() === 'News,Team,Everyone', 'the order');
  await page.key('Escape');
  await page.gone('Roles on');

  // A channel only for them, and one where only few can write.
  await create(page, 'channel');
  await page.type('Name', 'secret');
  assert.equal((await page.text()).includes('Team'), false); // the roles only come with the tick
  await page.click('Private channel');
  await page.click('Team');
  await page.click('Create channel');
  await rowsAre(page, 'general, secret*');
  await rowsAre(tom, 'general, secret*');
  await clickEmpty(tom); // nothing for him to do there
  assert.deepEqual(await tom.run(() => [document.querySelector('#menu').hidden, window.look.isVisible(document.querySelector('#edit-channel'))]), [true, false]);
  await create(page, 'channel');
  await page.type('Name', 'news');
  await page.click('Create channel');
  await rowsAre(tom, 'general, secret*, news');
  await permissionsOf(page, 'news');
  await page.see('What everyone can do');
  await page.click('No', { within: 'Write messages' });
  await page.click('Add a role');
  await page.click('News');
  await page.see('What “News” can do');
  await page.see('No, from Everyone');
  await page.click('Yes', { within: 'Write messages' });
  await page.click('Save');
  await page.see('Saved.');
  await page.type('Message', 'We have a new roof');
  await page.key('Enter');
  await tom.click('news1');
  await tom.see('We have a new roof');
  await tom.until(() => document.querySelector('#message-input').disabled && document.querySelector('#message-input').placeholder === 'You can’t write in this channel.', 'the message box');
  await tom.click('.message.incoming .message-text', { right: true });
  assert.deepEqual(await menuOf(tom), ['Copy text']);
  await tom.key('Escape');
  await tom.run(() => document.querySelector('.message.incoming').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
  assert.equal(await tom.run(() => document.querySelector('#reply-bar').hidden), true);

  // Mira gives the right to write from Tom's profile, and it works at once.
  await page.click('.member[title*="@tom"]');
  await page.click('Roles');
  await page.see('Roles of Tom');
  assert.deepEqual(await page.run(() => [...document.querySelectorAll('#dialog .role-people input')].map((box) => box.checked)), [false, true]);
  await page.click('News');
  await tom.until(() => !document.querySelector('#message-input').disabled, 'the message box');
  await tom.type('Message', 'It looks good');
  await tom.key('Enter');
  await page.click('Done');
  await page.see('It looks good');
  // Names have the colour of the upper role that has one.
  const color = (one, selector) => one.run((name) => { const node = document.querySelector(name); return node.style.color; }, selector);
  assert.ok(await color(page, '.member[title*="@tom"] .contact-name'));
  assert.equal(await color(page, '.member[title*="@tom"] .contact-name'), await color(page, '.message.incoming .message-author'));
  assert.equal(await color(page, '.member[title*="@mira"] .contact-name'), '');
  await tom.click('.member[title*="@tom"]');
  assert.deepEqual(await tom.run(() => [...document.querySelectorAll('.card-roles li')].map((role) => role.textContent)), ['News', 'Team']);
  assert.equal((await tom.text()).includes('Roles'), false); // he can't change them
  await tom.key('Escape');

  // Tom looks at the channel when he loses the role.
  await tom.click('secret');
  await tom.see('Write the first message!');
  await openRoles(page);
  await page.click('Team');
  await page.click('Delete role');
  await page.see('Channels that only this role opened stay closed');
  await page.click('Delete role');
  await until(async () => (await rolesIn(page)).join() === 'News,Everyone', 'the end of the role');
  await page.gone('Channels that only this role opened stay closed'); // or Escape closes only the question
  await page.key('Escape');
  await page.gone('Roles on');
  await rowsAre(tom, 'general, news');
  await tom.see('“secret” was deleted, or you can’t see it any more.');
  assert.equal(await tom.run(() => document.querySelector('#channel-name').textContent), 'general');
  await rowsAre(page, 'general, secret*, news');

  // Without any channel, the page says why it's empty.
  for (const name of ['general', 'news']) {
    await permissionsOf(page, name);
    await page.click('Private channel');
    await page.click('Save');
    await page.gone('If someone has several roles');
  }
  await tom.see('No channels for you yet');
  assert.equal(await tom.run(() => window.look.isVisible(document.querySelector('#message-form'))), false);
  await permissionsOf(page, 'general');
  await page.click('Private channel');
  await page.click('Save');
  await rowsAre(tom, 'general');
  await tom.see('Write the first message!');
});

pageTest('categories: folding, moving with the mouse and the menu, and a question before more people see a channel', async (t) => {
  const { page } = await atHome(t);
  const tom = await friendOn(t, page, 'Tom', { can: ['roles', 'permissions'] });
  await clickEmpty(page);
  await menuIsOpen(page);
  assert.deepEqual(await menuOf(page), ['Create channel', 'Create category']);
  await page.click('Create category');
  await page.type('Name', 'Work');
  await page.click('Private category');
  await page.click('Create category');
  await page.see('Work', { anywhere: true });
  await create(page, 'category');
  await page.type('Name', 'Games');
  await page.click('Create category');
  await page.click('Create a channel in Work');
  await page.see('“Work” is private, so only those who can see it will see this channel.');
  await page.type('Name', 'plans');
  await page.click('Create channel');
  await page.click('Create a channel in Games');
  await page.see('Create a channel in “Games”');
  await page.type('Name', 'chess');
  await page.click('Create channel');
  await rowsAre(page, 'general, v Work, plans*, v Games, chess');

  // With the mouse: into another place, and Escape in the middle changes nothing.
  await page.drag('chess', 'general');
  await rowsAre(page, 'chess, general, v Work, plans*, v Games');
  await page.drag('chess', 'plans', { drop: false });
  await page.key('Escape');
  await page.command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 200, y: 400, button: 'left', buttons: 0, clickCount: 1 });
  await page.drag('general', 'Games', { below: true });
  await rowsAre(page, 'chess, v Work, plans*, v Games, general');
  await page.drag('Games', 'chess'); // the channels without a category stay the first
  await rowsAre(page, 'chess, v Games, general, v Work, plans*');
  assert.equal(await page.run(() => document.querySelector('#channel-name').textContent), 'chess'); // moving something doesn't open it

  // Fewer people can see it, and the page says so. More people: there's a question first.
  await page.drag('general', 'Work', { below: true });
  await rowsAre(page, 'chess, v Games, v Work, general*, plans*');
  await page.see('Fewer people can see “general” now', { anywhere: true });
  await until(() => tom.events.findLast(({ kind }) => kind === 'channels')?.channels.length === 1, 'one channel less');
  await page.click('.channel-item[title^="general"]', { right: true });
  await page.click('Move up');
  await page.see('Let more people see “general”?');
  await page.click('Cancel');
  await rowsAre(page, 'chess, v Games, v Work, general*, plans*');
  await page.click('.channel-item[title^="general"]', { right: true });
  await page.click('Move up');
  await page.click('Move it');
  await rowsAre(page, 'chess, v Games, general, v Work, plans*');
  await page.click('Work', { right: true });
  await menuIsOpen(page);
  assert.deepEqual(await menuOf(page), ['Create channel', 'Edit category', 'Permissions', 'Move up', 'Delete category']);
  await page.click('Move up');
  await rowsAre(page, 'chess, v Work, plans*, v Games, general');

  // A folded category shows only what is open or new.
  await page.click('chess');
  await page.click('Games');
  await rowsAre(page, 'chess, v Work, plans*, > Games');
  await send(tom, 'Anyone here?');
  await rowsAre(page, 'chess, v Work, plans*, > Games, general');
  await page.click('.channel-item[title^="general"]');
  await page.see('Anyone here?');
  await page.click('chess');
  await rowsAre(page, 'chess, v Work, plans*, > Games');
  await page.click('Games');
  await rowsAre(page, 'chess, v Work, plans*, v Games, general');

  await page.click('Work', { right: true });
  await page.click('Delete category');
  await page.see('Its channels stay');
  await page.click('Delete category');
  await rowsAre(page, 'chess, plans*, v Games, general');
  assert.deepEqual(tom.events.findLast(({ kind }) => kind === 'channels').channels.map(({ name }) => name), ['chess', 'general']);
});

pageTest('the window for a channel or a category: permissions for each role, and nothing is lost or saved by accident', async (t) => {
  const { page, server } = await atHome(t);
  const tom = await friendOn(t, page, 'Tom', { can: ['roles', 'permissions'] });
  const change = (action, wish) => page.run((name, id, data) => import('/api.mjs').then(({ ask }) => ask(name, { server: id, ...data })), action, server.id, wish);
  const { role: team } = await change('role/create', { name: 'Team', color: '#2b9a83', apart: false });
  await change('role/create', { name: 'Builders', color: null, apart: false, manages: true });
  await change('member/give', { member: tom.welcome.you, role: team, on: true });
  const { category: games } = await change('category/create', { name: 'Games' });
  const { channel: chess } = await change('channel/create', { name: 'chess', topic: '', category: games });
  await page.see('chess', { anywhere: true });
  // Lena is an admin, so she hears all rules.
  const lena = await friendOn(t, page, 'Lena', { can: ['roles', 'permissions'] });
  await change('member/role', { member: lena.welcome.you, role: 'admin' });
  await page.gone('Your new link', { anywhere: true });
  const place = (kind, id) => { const { channels, categories } = lena.events.findLast((event) => event.kind === 'channels'); return (kind === 'channel' ? channels : categories).find((one) => one.id === id); };
  const saved = async () => { await page.click('Save'); await page.see('Saved.'); };
  /** What is chosen for the role that is shown, in the order of the page: "x", "/ Yes, on the whole server" with what comes out of it, or "v". */
  const chosen = () => page.run(() => [...document.querySelectorAll('.place-row')].map((row) => {
    const choice = row.querySelector('[aria-checked="true"]').ariaLabel;
    return choice === 'Not set here' ? `/ ${row.querySelector('.setting-summary').textContent}` : { No: 'x', Yes: 'v' }[choice];
  }));

  // A channel follows its category until something is changed, and it still does when that is changed back.
  await page.click('chess');
  await page.click('#edit-channel');
  await page.see('This channel has the permissions of its category.');
  assert.deepEqual(await page.run(() => [document.activeElement.value, document.querySelector('#place-footer .button-primary').disabled]), ['chess', true]);
  await page.click('Permissions');
  await page.see('This channel has the permissions of “Games”.');
  // Only everyone is in the list, until a role is added or something is set for one.
  const people = () => page.run(() => [...document.querySelectorAll('.place-person')].map((node) => (node.ariaCurrent === 'true' ? '*' : '') + node.textContent).join(', '));
  assert.equal(await people(), '*Everyone');
  await page.see('add their role with the plus');
  await page.click('Add a role');
  assert.deepEqual(await menuOf(page), ['Team', 'Builders']);
  await page.key('Escape'); // closes only the menu
  assert.equal(await page.run(() => document.activeElement.ariaLabel), 'Add a role');
  await page.click('Add a role');
  await page.click('Team');
  assert.equal(await people(), '*Team, Everyone');
  assert.equal(await page.run(() => document.querySelector('#place-footer .button-primary').disabled), true); // nothing is set by that
  await page.see('What “Team” can do');
  assert.deepEqual(await page.run(() => [...document.querySelectorAll('.place-row .setting-name')].map((node) => node.textContent)), ['See the channel', 'Write messages', 'Send pictures and files', 'Delete others’ messages']);
  assert.deepEqual(await chosen(), ['/ Yes, on the whole server', '/ Yes, on the whole server', '/ Yes, on the whole server', '/ No, on the whole server']);
  await page.click('No', { within: 'Send pictures and files' });
  await page.see('What is set here comes first, and the rest is from “Games”.');
  assert.equal(await page.run(() => document.activeElement.dataset.choice), 'files no'); // the keyboard goes on from there
  await page.click('Not set here', { within: 'Send pictures and files' });
  await page.see('This channel has the permissions of “Games”.');
  // What isn't set for a role comes from everyone, and it says so.
  await page.click('Everyone');
  await page.see('What everyone can do');
  await page.click('No', { within: 'Write messages' });
  assert.deepEqual(await chosen(), ['/ Yes, on the whole server', 'x', '/ No, because they can’t write', '/ No, on the whole server']);
  await page.click('Team');
  await page.see('What “Team” can do');
  assert.deepEqual(await chosen(), ['/ Yes, on the whole server', '/ No, from Everyone', '/ No, because they can’t write', '/ No, on the whole server']);
  await page.click('Yes', { within: 'Write messages' });
  assert.deepEqual(await chosen(), ['/ Yes, on the whole server', 'v', '/ Yes, on the whole server', '/ No, on the whole server']);
  await page.click('Remove from this list');
  await page.see('What everyone can do');
  assert.equal(await people(), '*Everyone');
  await page.click('Use only “Games”');
  await page.see('This channel has the permissions of “Games”.');
  assert.equal(await page.run(() => document.querySelector('#place-footer .button-primary').disabled), true);
  await page.click('Add a role');
  await page.click('Team');

  // Closing asks first, and what was chosen is still there.
  await page.click('No', { within: 'Send pictures and files' });
  await page.click('Yes', { within: 'Delete others’ messages' });
  await page.key('Escape');
  await page.see('Discard your changes?');
  await page.click('Cancel');
  await page.see('Not saved yet');
  await page.click('Add a role');
  assert.deepEqual(await menuOf(page), ['Builders']);
  await page.click('Builders');
  assert.equal(await page.run(() => document.querySelector('.place-add').disabled), true); // all roles are there
  await page.see('This role can manage channels, so its people can see every channel and do everything there.');
  await saved();
  await until(() => place('channel', chess).rules.roles.length, 'its own rules');
  assert.deepEqual(place('channel', chess).rules, { everyone: { yes: [], no: [] }, roles: [{ role: team, yes: ['moderate'], no: ['files'] }] });
  await until(() => tom.events.findLast(({ kind }) => kind === 'channels')?.channels.find(({ id }) => id === chess)?.moderates, 'the news');

  // The category closes, and so does the channel: whether someone can see it isn't set there.
  const seen = () => tom.events.findLast(({ kind }) => kind === 'channels').channels.map(({ name }) => name).join();
  await permissionsOf(page, 'Games');
  await page.see('In “chess”, something else is set, and that comes first.');
  assert.equal(await people(), '*Everyone');
  await page.click('Private category');
  await page.click('Add a role');
  await page.click('Team');
  await page.see('Whoever has only this role can’t see these channels.');
  assert.deepEqual((await chosen())[0], '/ No, from Everyone');
  await saved();
  await until(() => seen() === 'general', 'a closed channel');
  assert.deepEqual(place('category', games).rules, { everyone: { yes: [], no: ['see'] }, roles: [] });
  // The switch of the channel shows that. Without it, the channel is open although its category isn't.
  await permissionsOf(page, 'chess');
  assert.equal(await people(), '*Team, Everyone'); // and Builders is gone again
  assert.equal(await page.run(() => document.querySelector('#place-private').checked), true);
  assert.deepEqual(await chosen(), ['/ No, from “Games”', '/ Yes, on the whole server', 'x', 'v']);
  await page.click('Private channel');
  assert.deepEqual((await chosen())[0], '/ Yes, from Everyone');
  await page.click('Private channel');
  await page.click('Private channel');
  await saved();
  await until(() => seen() === 'general,chess', 'an open channel');
  assert.deepEqual(place('channel', chess).rules.everyone, { yes: ['see'], no: [] });
  // The role gets it from the category.
  await permissionsOf(page, 'Games');
  await page.click('Add a role');
  await page.click('Team');
  await page.click('Yes', { within: 'See its channels' });
  await saved();
  await permissionsOf(page, 'chess');
  await page.click('Use only “Games”');
  await page.see('This channel has the permissions of “Games”.');
  assert.equal(await people(), '*Team, Everyone'); // because of the category, and so it can't be removed here
  assert.equal((await page.text()).includes('Remove from this list'), false);
  assert.deepEqual(await chosen(), ['/ Yes, from “Games”', '/ Yes, on the whole server', '/ Yes, on the whole server', '/ No, on the whole server']);
  await page.click('Everyone');
  await page.see('No, from “Games”');
  await saved();
  await until(() => !place('channel', chess).rules.roles.length, 'only the category');
  assert.equal(seen(), 'general,chess');

  // Out of the category, more people can see it: there is a question first.
  await page.click('#edit-channel');
  await page.type('Name', 'chess club');
  await page.run(() => { const select = document.querySelector('#place-category'); select.value = ''; select.dispatchEvent(new Event('change')); });
  await page.click('Save');
  await page.see('Let more people see “chess”?');
  await page.click('Cancel');
  assert.deepEqual([place('channel', chess).name, place('channel', chess).category], ['chess', games]);
  await page.type('Name', ' ');
  await page.key('Enter');
  await page.see('Channel names have 1 to 32 characters.');
  await page.type('Name', 'chess club');
  await page.click('Save');
  await page.click('Save', { within: 'Let more people' });
  await until(() => place('channel', chess).name === 'chess club', 'the new name');
  assert.deepEqual([place('channel', chess).category, place('channel', chess).rules], [null, { everyone: { yes: [], no: [] }, roles: [] }]);

  // While the window is open, another admin deletes the role, and then the channel.
  await page.gone('Let more people', { anywhere: true });
  await permissionsOf(page, 'chess');
  await page.click('Add a role');
  await page.click('Team');
  await page.click('No', { within: 'Write messages' });
  await change('role/delete', { role: team });
  await page.see('What everyone can do');
  assert.equal((await page.text()).includes('Team'), false);
  await change('channel/delete', { channel: chess });
  await page.until(() => !document.querySelector('#place-panel').open, 'the window to close');

  // Deleting from the window itself, for a category.
  await page.click('Games', { right: true });
  await menuIsOpen(page);
  await page.click('Edit category');
  await page.click('Delete category');
  await page.click('Delete category', { within: 'Its channels stay' });
  await rowsAre(page, 'general');
  await page.see('“Games” was deleted.', { anywhere: true });
});

pageTest('someone with a role that can manage channels: everything about channels, without being an admin', async (t) => {
  const { page, server } = await atHome(t);
  const tom = await open(t, { names: { name: 'Tom', username: 'tom' } });
  await joins(tom, await makeLink(page));
  await tom.see('Write the first message!');
  const change = (action, wish) => page.run((name, id, data) => import('/api.mjs').then(({ ask }) => ask(name, { server: id, ...data })), action, server.id, wish);
  await change('channel/create', { name: 'secret', topic: '', rules: { everyone: { yes: [], no: ['see'] }, roles: [] } });
  await openRoles(page);
  await addRole(page, 'Builders');
  await page.click('People');
  await page.click('Tom (@tom)');
  await page.click('Permissions');
  await page.click('Manage channels');
  await saveRoles(page);
  await page.see('1 person · can manage channels');
  await page.key('Escape');
  await rowsAre(tom, 'general, secret*');

  await create(tom, 'category');
  await tom.type('Name', 'Work');
  await tom.click('Create category');
  await tom.click('Create a channel in Work');
  await tom.type('Name', 'plans');
  await tom.click('Private channel');
  assert.deepEqual(await tom.run(() => [...document.querySelectorAll('.access-roles input')].map(({ checked, disabled }) => [checked, disabled])), [[true, true]]);
  await tom.click('Create channel');
  await rowsAre(tom, 'general, secret*, v Work, plans*');
  await rowsAre(page, 'general, secret*, v Work, plans*');
  await permissionsOf(tom, 'secret');
  assert.equal((await tom.text()).includes('Manage roles'), false); // only for the owner and admins
  await tom.click('Private channel');
  await tom.click('Save');
  await rowsAre(page, 'general, secret, v Work, plans*');

  // He finds it in the settings and the menu of the server, too, and nothing else of what admins can do.
  await tom.click('#server-menu');
  assert.deepEqual(await tabsOf(tom), ['Overview', 'Your settings', 'Leave server']);
  assert.equal((await tom.text()).includes('Server picture'), false);
  await tom.see('Or right-click an empty space in the list');
  await tom.click('Create channel');
  await tom.type('Name', 'music');
  await tom.click('Create channel');
  await rowsAre(tom, 'general, secret, music, v Work, plans*');
  await rightClick(tom);
  assert.deepEqual(await menuOf(tom), ['Mute', 'Change my name here', 'Privacy', 'Server settings', 'Channels', 'Create channel', 'Create category', '—', 'Leave server']);
  await tom.key('Escape');
  assert.equal(await tom.run(() => window.look.isVisible(document.querySelector('#invite-button'))), false);

  // While he changes something, he loses the role.
  await permissionsOf(tom, 'music');
  await tom.click('No', { within: 'Write messages' });
  await change('member/give', { member: 2, role: 1, on: false });
  await tom.see('You can’t change this channel any more.', { anywhere: true });
  await rowsAre(tom, 'general, secret, music');
  await clickEmpty(tom);
  assert.equal(await tom.run(() => document.querySelector('#menu').hidden), true);
});

pageTest('the whole server: what a role and everyone can do in all channels', async (t) => {
  const { page } = await atHome(t);
  const tom = await friendOn(t, page, 'Tom');
  await page.gone('Your new link', { anywhere: true });
  const channel = () => tom.events.findLast(({ kind }) => kind === 'channels')?.channels[0];
  /** The switches: "on", "off", or "on!" when it can't be changed. With `text`, the lines under them. */
  const switches = () => page.run(() => [...document.querySelectorAll('#role-permissions .switch')].filter(window.look.isVisible).map((node) => (node.checked ? 'on' : 'off') + (node.disabled ? '!' : '')).join(' '));
  const lines = () => page.run(() => [...document.querySelectorAll('#role-permissions .setting-summary')].filter(window.look.isVisible).map((node) => node.textContent));
  await openRoles(page);
  await addRole(page, 'Moderators');
  await saveRoles(page);
  await page.click('People');
  await page.click('Tom (@tom)');
  await page.click('Permissions');
  assert.equal(await switches(), 'off off off off off off off off off off off off'); // the last one is for administrators
  assert.deepEqual((await lines()).slice(0, 4), [...Array(3).fill('Everyone can do this already'), 'Everyone can delete their own']);
  await page.click('Manage channels');
  assert.equal(await switches(), 'on! on! on! on! on! on! on off off off off off'); // what people can do with others is something else
  await page.click('Manage channels');
  await page.click('Delete others’ messages');
  assert.equal(await switches(), 'off off off on off off off off off off off off');
  // The name is in another tab, and nothing is lost on the way. A problem leads back to it.
  await page.click('Overview');
  await page.type('Name', ' ');
  await page.click('Permissions');
  await page.click('Save');
  await page.see('Names of roles have 1 to 32 characters.');
  await page.type('Name', 'Mods');
  await saveRoles(page);
  await until(() => channel()?.moderates, 'the right to delete');

  await page.click('Everyone');
  assert.equal(await switches(), 'on on on off on on off');
  await page.click('Send pictures and files');
  await saveRoles(page);
  await until(() => !channel().attaches && channel().writes, 'the end of files');
  assert.equal(await switches(), 'on on off off on on off');
  await page.click('See channels');
  await page.see('people see no channel until they have a role');
  await saveRoles(page);
  await until(() => tom.events.findLast(({ kind }) => kind === 'channels').channels.length === 0, 'the end of the channel');
  await page.click('Mods');
  await page.click('Permissions');
  assert.equal(await switches(), 'off off off on off off off off off off off off');
  assert.deepEqual((await lines()).slice(0, 2), ['With everything that was written there', 'Everyone can do this already']);
  await page.click('See channels');
  await saveRoles(page);
  await until(() => channel(), 'the channel');
  assert.deepEqual([channel().limited, channel().writes, channel().moderates], [true, true, true]);
  await page.key('Escape');

  // The windows for channels know that not everyone sees them, and where that comes from.
  await create(page, 'category');
  await page.see('On this server, not everyone can see channels.');
  await page.key('Escape');
  await permissionsOf(page, 'general');
  assert.equal(await page.run(() => document.querySelector('#place-private').checked), true);
  await page.see('No, on the whole server');
  await page.see('On this server, only some roles can see channels.');
  await page.click('Private channel');
  await page.see('Only the owner, admins and the roles you allow can see it.');
  await page.click('Save');
  await page.see('Saved.');
  await until(() => channel().limited === false, 'an open channel');
});

pageTest('the window for roles: several changes at once, the order, and what other admins do meanwhile', async (t) => {
  const { page, server } = await atHome(t);
  const tom = await friendOn(t, page, 'Tom', { can: ['roles', 'permissions'] });
  await page.gone('Your new link', { anywhere: true });
  const change = (action, wish) => page.run((name, id, data) => import('/api.mjs').then(({ ask }) => ask(name, { server: id, ...data })), action, server.id, wish);
  const news = () => tom.events.findLast(({ kind }) => kind === 'roles')?.roles.map(({ name, color }) => `${name} ${color}`);
  const title = () => page.run(() => document.querySelector('#role-name').textContent);
  const unsaved = () => page.run(() => [...document.querySelectorAll('#role-list .unsaved')].map((node) => node.ariaLabel).join());
  await openRoles(page);
  assert.equal(await title(), 'Everyone');
  assert.equal(await page.run(() => window.look.isVisible(document.querySelector('#role-tabs'))), false);
  // New roles have names that are still free.
  for (const name of ['New role', 'New role 2', 'New role 3']) {
    await page.click('#role-add');
    await page.until((wanted) => document.activeElement?.value === wanted, name, name);
  }
  assert.deepEqual(await rolesIn(page), ['New role', 'New role 2', 'New role 3', 'Everyone']);

  // Changes to several roles wait together, are marked in the list, and are saved together.
  await page.type('Name', 'Third');
  assert.deepEqual([await title(), await unsaved()], ['Third', 'Third']);
  await page.click('#role-list [aria-label="New role"]');
  await page.type('Name', 'First');
  await page.click('Colour 6');
  await page.click('Everyone');
  await page.click('Invite people');
  assert.equal(await unsaved(), 'First,Third,Everyone');
  await page.click('Invite people');
  assert.equal(await unsaved(), 'First,Third'); // it's as before
  await page.click('Third');
  assert.equal(await page.run(() => document.querySelector('#role-overview input').value), 'Third');
  await saveRoles(page);
  await until(() => news()?.map((role) => role.split(' ')[0]).join() === 'First,New,Third', 'the names');
  assert.equal(news()[0], 'First #d0574f');
  assert.equal(await unsaved(), '');
  assert.equal(await page.run(() => document.querySelector('#roles-footer .button-primary').disabled), true);

  // The order: with the mouse, the arrows and the menu. Nothing goes below everyone.
  await page.drag('Third', 'First');
  await until(async () => (await rolesIn(page)).join() === 'Third,First,New role 2,Everyone', 'the order after dragging');
  await page.drag('Third', 'Everyone', { below: true });
  await until(async () => (await rolesIn(page)).join() === 'First,New role 2,Third,Everyone', 'the last place');
  await page.click('Move up');
  await until(async () => (await rolesIn(page)).join() === 'First,Third,New role 2,Everyone', 'the order after the arrow');
  await page.click('First', { right: true });
  await menuIsOpen(page);
  assert.deepEqual(await menuOf(page), ['Move down', 'Delete role']);
  await page.click('Move down');
  await until(async () => (await rolesIn(page)).join() === 'Third,First,New role 2,Everyone', 'the order after the menu');

  // Another admin changes the colour while you type a name. Both stay.
  const { id } = tom.events.findLast(({ kind }) => kind === 'roles').roles.find(({ name }) => name === 'Third');
  await page.type('Name', 'Third one');
  await change('role/change', { role: id, name: 'Third', color: '#3f6fd8', apart: true, manages: false });
  await page.until(() => document.querySelector('#role-overview .avatar-2').classList.contains('active'), 'the new colour');
  assert.equal(await page.run(() => document.querySelector('#role-overview input').value), 'Third one');
  await saveRoles(page);
  await until(() => news()[0] === 'Third one #3f6fd8', 'both changes');

  // Closing asks first when something isn't saved. The role you look at may go meanwhile.
  await page.type('Name', 'Something else');
  await page.key('Escape');
  await page.see('Discard your changes?');
  await page.click('Cancel');
  await page.see('Not saved yet');
  await change('role/delete', { role: id });
  await until(async () => (await title()) === 'First', 'the next role');
  assert.equal(await unsaved(), '');
  await page.key('Escape');
  await page.gone('Roles on');
});

pageTest('people: a role for inviting, kicking and banning, and what someone who has it finds', async (t) => {
  const { page } = await atHome(t);
  const tom = await open(t, { names: { name: 'Tom', username: 'tom' } });
  await joins(tom, await makeLink(page));
  await tom.see('Write the first message!');
  const ana = await friendOn(t, page, 'Ana');
  const bob = await friendOn(t, page, 'Bob');
  const eva = await friendOn(t, page, 'Eva');
  await send(ana, 'From Ana');
  const buttons = () => tom.run(() => [...document.querySelectorAll('#person-body .card-actions button')].map((node) => node.textContent).filter((label) => !['Add friend', 'Block'].includes(label)));
  const visible = (selector) => tom.run((which) => document.querySelector(which).checkVisibility(), selector);
  await tom.click('.member', { within: 'Ana' });
  assert.deepEqual(await buttons(), []);
  await tom.key('Escape');
  assert.equal(await visible('#invite-button'), false);

  // Mira makes two roles: one for Tom, and one that keeps Bob safe from him.
  const makeRole = async (name, who, ...rights) => {
    await addRole(page, name);
    await page.click('People');
    await page.click(who);
    await page.click('Permissions');
    for (const right of rights) await page.click(right);
    if (rights.length === 3) await page.see('nobody can kick, ban or mute the owner');
    await saveRoles(page);
  };
  await openRoles(page);
  await makeRole('Guards', 'Tom (@tom)', 'Invite people', 'Kick members', 'Ban members');
  await page.see('can invite, kick and ban people');
  await makeRole('Builders', 'Bob (@bob)', 'Manage channels');
  await page.key('Escape');
  await tom.until(() => document.querySelector('#invite-button').checkVisibility(), 'the button for inviting');

  // He can make links, and sees only his own.
  assert.equal((await tom.text()).includes('Roles'), false);
  await tom.click('Invite people');
  assert.equal(await tom.run(() => document.querySelectorAll('#dialog .manage-row').length), 0);
  await tom.click('Make a link');
  await tom.see('Your open invites');
  await tom.see('Made by you');
  await tom.key('Escape');
  // The menu of the server has the same, and nothing else for admins.
  await tom.click('.server-button', { right: true, within: 'Moon Club' });
  await menuIsOpen(tom);
  assert.deepEqual((await menuOf(tom)).slice(-4), ['People', 'Invite people', '—', 'Leave server']);
  await tom.key('Escape');

  for (const [who, expected] of [['Ana', ['Kick', 'Ban']], ['Bob', []], ['Mira', []]]) {
    await tom.click('.member', { within: who });
    await tom.see(`Profile of ${who}`);
    assert.deepEqual(await buttons(), expected, who);
    assert.equal(await visible('.card-past'), false); // earlier names are for admins
    await tom.key('Escape');
  }
  // He can't delete messages, so the ban doesn't either.
  await tom.click('.member', { within: 'Ana' });
  await tom.click('Ban');
  await tom.see('Also remove the invite link they came with.');
  assert.equal((await tom.text()).includes('Also delete'), false);
  await tom.click('Ban');
  await tom.see('Ana was banned.', { anywhere: true });
  await ana.ended;
  await tom.click('#server-menu');
  assert.deepEqual(await tabsOf(tom), ['Overview', 'Banned people', 'Your settings', 'Leave server']);
  await tom.click('Banned people');
  await tom.click('Lift ban');
  await tom.see('Nobody is banned.');
  await tom.key('Escape');
  // Whoever left first can still be banned, over what they wrote.
  await tom.click('.message-author', { within: 'Ana' });
  await tom.click('Ban');
  await tom.see('They can’t come back until you lift the ban.');
  await tom.click('Ban');
  await tom.see('Ana was banned.', { anywhere: true });

  // With the right to delete messages somewhere, he is asked about that, too.
  await openRoles(page);
  await page.click('Guards');
  await page.click('Permissions');
  await page.click('Delete others’ messages');
  await saveRoles(page);
  await page.key('Escape');
  await tom.until(() => document.querySelector('#server-menu'), 'the page');
  await send(eva, 'From Eva');
  await tom.see('From Eva');
  await tom.click('.member', { within: 'Eva' });
  await tom.click('Ban');
  await tom.click('Also delete what they wrote in the channels where you can delete messages');
  await tom.click('Ban');
  await tom.gone('From Eva');
  await page.gone('From Eva', { anywhere: true });
  await tom.see('From Ana');

  // Without the role, all of it is gone again.
  await openRoles(page);
  await page.click('Guards');
  await page.click('People');
  await page.click('Tom (@tom)');
  await tom.until(() => !document.querySelector('#invite-button').checkVisibility(), 'the end of it');
  await bob.ask('me.status', { status: 'online' });
});

pageTest('versions in the settings of a server: everyone sees both, and which one is older', async (t) => {
  let refuses = false;
  const refusing = (code) => ({ retryFactor: 0.02, dial: (options) => (refuses ? Promise.reject(new RefusedError(code)) : dialServer(options)) });
  const { server, page } = await atHome(t, { version: '99.0.0', book: refusing('app-too-new') });
  const link = await makeLink(page);
  await page.key('Escape');
  const seen = async (one) => {
    await one.click('#server-menu');
    await one.see('This server');
    return versionsIn(one);
  };
  const member = async (name, version, book = {}) => {
    const one = await open(t, { names: { name, username: name.toLowerCase() }, version, book });
    await joins(one, link);
    await one.see('Write the first message!');
    return one;
  };
  assert.deepEqual(await seen(page), [[VERSION, 'Older than your app. Some new things only work once you update it', 'yes'], ['99.0.0', '', '']]);
  const says = (version) => ({ async dial(options) { const found = await dialServer(options); found.session.version = version; return found; } }); // a server with another one
  const [ana, ben, tom, pia, eva] = await Promise.all([member('Ana', '99.0.0'), member('Ben', VERSION), member('Tom', '1.2.4', says('1.2.3')), member('Pia', '1.2.3-pre.2', says('1.2.3-pre.1')), member('Eva', '0.0.9', refusing('app-too-old'))]);
  assert.deepEqual(await seen(ana), [[VERSION, 'Older than your app. Some new things only work once its host updates it', 'yes'], ['99.0.0', '', '']]);
  assert.deepEqual(await tabsOf(ana), ['Overview', 'Your settings', 'Leave server']);
  await ana.see('This server belongs to Mira.');
  assert.deepEqual(await ana.run(() => window.look.flaws()), []);
  assert.deepEqual(await seen(ben), [[VERSION, 'The same as your app', ''], [VERSION, '', '']]);
  assert.deepEqual(await seen(tom), [['1.2.3', 'It fits your app. Only the last number is different', ''], ['1.2.4', '', '']]);
  assert.deepEqual(await seen(pia), [['1.2.3-pre.1', 'Older than your app. Some new things only work once its host updates it', 'yes'], ['1.2.3-pre.2', '', '']]);
  assert.deepEqual(await pia.run(() => window.look.flaws()), []);
  assert.deepEqual(await seen(eva), [[VERSION, '', ''], ['0.0.9', 'Older than this server. Some new things only work once you update it', 'yes']]);

  // They differ so much that they can't even connect.
  refuses = true;
  await server.close();
  await page.see('Too old for your app. Its host has to update it, then you can connect again');
  await eva.see('Too old for this server. Update CaelisLux, then you can connect again');
  assert.deepEqual([(await versionsIn(page)).map(([, , old]) => old), (await versionsIn(eva)).map(([, , old]) => old)], [['yes', ''], ['', 'yes']]);
});

pageTest('a role for administrators: the warning, what its people can do, and that only the owner decides', async (t) => {
  const { page } = await atHome(t);
  const tom = await open(t, { names: { name: 'Tom', username: 'tom' } });
  await joins(tom, await makeLink(page));
  await tom.see('Write the first message!');
  const ana = await friendOn(t, page, 'Ana');
  await openRoles(page);
  await addRole(page, 'Team');
  await saveRoles(page);
  await addRole(page, 'Chiefs');
  await saveRoles(page);
  await page.click('Permissions');
  await page.see('This gives all permissions. Only give it to people you trust completely.');
  const switches = (window) => window.run(() => [...document.querySelectorAll('#role-permissions .switch')].map((input) => (input.disabled ? input.checked ? 'fixed' : 'closed' : input.checked ? 'on' : 'off')).join(' '));
  const before = await switches(page);

  // It asks first, and "no" leaves everything as it was.
  await page.click('Administrator');
  await page.see('Give “Chiefs” all permissions?');
  await page.see('Everyone with this role becomes an admin. They can read every channel');
  await page.click('Cancel', { within: 'all permissions' });
  assert.equal(await switches(page), before);
  await page.click('Administrator');
  await page.click('Give all permissions');
  await page.see('Not saved yet');
  await page.see('Administrators can do everything, so there is nothing else to choose.');
  assert.equal(await switches(page), [...before.split(' ').slice(1).map(() => 'fixed'), 'on'].join(' '));
  await saveRoles(page);
  await page.see('0 people · administrators');
  assert.equal(await tom.run(() => document.querySelector('#invite-button').checkVisibility()), false);
  await page.click('People');
  await page.click('Tom (@tom)');
  await tom.until(() => document.querySelector('#invite-button').checkVisibility(), 'the button for inviting');
  await page.key('Escape');
  await page.gone('Roles on');

  // He is an admin for everyone, but not by himself: only the role can be taken from him.
  await until(async () => (await groupsOf(page))[0].startsWith('Chiefs'), 'his group');
  await page.click('.member', { within: 'Tom' });
  await page.see('Profile of Tom');
  const buttons = (window) => window.run(() => [...document.querySelectorAll('#person-body .card-actions button')].map((node) => node.textContent).filter((label) => !['Add friend', 'Block'].includes(label)));
  assert.deepEqual(await buttons(page), ['Roles', 'Kick', 'Ban']);
  await page.key('Escape');
  await page.click('.member', { within: 'Ana' });
  assert.deepEqual(await buttons(page), ['Roles', 'Kick', 'Ban']); // only a role makes admins
  await page.key('Escape');

  // What Tom finds: everything for admins, and roles for administrators that he can't change or give.
  await tom.click('.member', { within: 'Ana' });
  await tom.see('Profile of Ana');
  assert.deepEqual(await buttons(tom), ['Roles', 'Kick', 'Ban']);
  await tom.click('Roles');
  await tom.see('Roles of Ana');
  assert.deepEqual(await tom.run(() => [...document.querySelectorAll('#dialog .role-person')].map((row) => [row.textContent, row.querySelector('input').disabled])), [['Team', false], ['Chiefs', true]]);
  await tom.click('Team');
  await tom.click('Done');
  await openRoles(tom);
  await tom.click('Chiefs');
  assert.equal(await tom.run(() => document.querySelector('#role-delete').hidden), true);
  await tom.click('Permissions');
  await tom.see('This gives all permissions. Only the owner can change it.');
  assert.ok((await switches(tom)).split(' ').every((one) => one === 'fixed'));
  await tom.click('Team');
  assert.equal((await switches(tom)).endsWith('closed'), true);
  assert.equal(await tom.run(() => document.querySelector('#role-delete').hidden), false);
  await tom.key('Escape');
  await tom.gone('Roles on');
  await permissionsOf(tom, 'general');
  await tom.click('Add a role');
  await tom.click('Chiefs');
  await tom.see('This role is for administrators, so its people can see every channel and do everything there.');
  await tom.key('Escape');

  // Kicking someone, in the words of the window.
  await tom.click('.member', { within: 'Ana' });
  await tom.click('Kick');
  await tom.see('They have to leave this server.');
  await tom.click('Kick', { within: 'They have to leave' });
  await tom.see('Ana was kicked.', { anywhere: true });
  await ana.ended;

  // Without the switch, everything ends at once, also the open window.
  await tom.key('Escape');
  await openRoles(tom);
  await openRoles(page);
  await page.click('Chiefs');
  await page.click('Permissions');
  await page.click('Administrator');
  await saveRoles(page);
  await tom.gone('Roles on');
  await tom.until(() => !document.querySelector('#invite-button').checkVisibility(), 'the end of it');
});

pageTest('no pictures or files in a channel: the page says so, and nothing goes into the message', async (t) => {
  const { page, server } = await atHome(t);
  const tom = await open(t, { names: { name: 'Tom', username: 'tom' } });
  await joins(tom, await makeLink(page));
  await tom.see('Write the first message!');
  assert.equal(await tom.run(() => document.querySelector('#attach-button').disabled), false);
  await send({ ask: (op, data) => tom.run((id, channel, text) => import('/api.mjs').then(({ ask, newNonce }) => ask('send', { server: id, channel, nonce: newNonce(), text, files: [] })).then(() => ({ message: null })), server.id, data.channel, data.text) }, 'From Tom', {}, 1);
  await page.see('From Tom');
  await permissionsOf(page, 'general');
  await page.click('No', { within: 'Send pictures and files' });
  await page.click('Yes', { within: 'Delete others’ messages' });
  await page.click('Save');
  await tom.until(() => document.querySelector('#attach-button').disabled && !document.querySelector('#message-input').disabled, 'the end of files');
  assert.equal(await tom.run(() => document.querySelector('#attach-button').title), 'You can’t send pictures or files in this channel.');
  await tom.run(() => {
    const data = new DataTransfer();
    data.items.add(new File(['x'], 'x.txt'));
    document.querySelector('.conversation-panel').dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
  });
  await tom.see('You can’t send pictures or files in this channel.', { anywhere: true });
  assert.equal(await tom.run(() => document.querySelector('#attachment-list').hidden), true);

  // Tom can delete here what Mira wrote.
  await page.type('Message', 'From Mira');
  await page.key('Enter');
  await tom.click('.message.incoming .message-text', { right: true });
  await tom.click('Delete');
  await tom.see('Delete this message by Mira?');
  await tom.click('Delete');
  await page.gone('From Mira', { anywhere: true });
});

pageTest('the owner: channels, a new name and a picture for the server, members and a ban', async (t) => {
  const { page } = await atHome(t);
  const tom = await friendOn(t, page, 'Tom');
  await create(page, 'channel');
  await page.type('Name', 'Music');
  await page.click('Create channel');
  await page.see('Music');
  await page.click('Edit channel');
  await page.type('Name', 'Songs');
  await page.type('Topic', 'What are you listening to?');
  await page.click('Save');
  await page.see('What are you listening to?');
  await page.see('Songs');
  await page.click('.channel-item', { right: true, within: 'Songs' });
  await page.click('Delete channel');
  await page.click('Delete channel');
  await page.see('was deleted.', { anywhere: true });
  await page.see('general');

  await page.click('Server settings');
  assert.deepEqual(await tabsOf(page), ['Overview', 'New people', 'Roles', 'Banned people', 'Your settings', 'Delete server']);
  // What is typed isn't lost by accident, and a name that doesn't work leads back to it.
  await page.type('Server name', 'Sun Club');
  await page.see('Not saved yet');
  await page.key('Escape');
  await page.see('Discard your changes?');
  await page.click('Cancel', { within: 'Discard' });
  await page.click('Roles');
  await page.run(() => { const input = document.querySelector('#server-overview input'); input.value = ' '; input.dispatchEvent(new Event('input')); });
  await page.click('Save');
  await page.see('Server names have 1 to');
  assert.equal(await page.run(() => document.activeElement === document.querySelector('#server-overview input')), true);
  await page.type('Server name', 'Sun Club');
  await page.click('Save');
  await page.see('Saved.');
  await until(() => page.run(() => document.querySelector('#server-name').textContent === 'Sun Club'), 'the new name'); // the news come after the answer
  await page.key('Escape');
  await page.gone('Server settings');
  const folder = temporaryFolder(t);
  for (const [name, content] of [['sun.png', makePng(400, 300, '#ffd060', '#e06020')], ['sun.gif', makeGif({ width: 64, height: 64, frames: 3 })]]) {
    writeFileSync(path.join(folder, name), content);
    await page.click('Server settings');
    await page.choose('Choose picture', path.join(folder, name));
    await page.see('Place your picture');
    // Someone who changes their mind is back where they were.
    await page.click('Cancel');
    await page.see('Server picture');
    await page.choose('Choose picture', path.join(folder, name));
    await page.see('Place your picture');
    await page.click('Use picture');
    await page.see('“Sun Club” has a new picture.', { anywhere: true });
    await tom.next('server');
    await page.until(() => document.querySelector('.server-button img')?.complete, 'the picture');
    await page.run(() => { document.querySelector('#action-status').textContent = ''; });
    await page.key('Escape');
    await page.gone('Server settings');
  }
  await page.click('Server settings');
  await page.click('Remove the server’s picture');
  await page.until(() => !document.querySelector('.server-face img'), 'the letter');
  await page.key('Escape');

  await page.click('.member', { within: 'Tom' });
  await page.see('@tom');
  assert.equal((await page.text()).includes('Make admin'), false);
  await page.key('Escape');
  // Before 1.0.2, someone could also become an admin without a role. The owner can still take that back.
  await page.run((member) => import('/api.mjs').then(({ ask }) => ask('member/role', { server: document.querySelector('.server-list li').dataset.key, member, role: 'admin' })), tom.welcome.you);
  await page.see('Admin', { anywhere: true });
  await page.click('.member', { within: 'Tom' });
  await page.click('Remove as admin');
  await page.see('They stay a member.');
  await page.click('Remove as admin');
  await page.until(() => ![...document.querySelectorAll('.member')].some((node) => node.textContent.includes('Admin')), 'him as a member again');
  await page.click('.member', { right: true, within: 'Tom' });
  await page.click('Ban');
  await page.see('Ban Tom');
  await page.click('Ban');
  await tom.ended;
  await page.see('Tom was banned.', { anywhere: true });
  await page.click('Server settings');
  await page.click('Banned people');
  await page.see('ID ');
  await page.click('Lift ban');
  await page.see('Nobody is banned.');
});

pageTest('a username that is taken gets a number, and you can change yours everywhere or on one server', async (t) => {
  const server = await testServer(t, { name: 'Star Club' });
  const owner = await person('Hanna', newSecrets(), 'mira').signIn(t, { link: server.link });
  const { invite } = await owner.ask('invite.create', {});
  const page = await open(t);
  await joins(page, makeInviteLink({ serverId: server.id, addresses: server.addresses, code: invite.code }));
  await page.see('Someone here already has “@mira”, so you’re @mira2 on this server.');
  assert.equal((await owner.next('member')).member.username, 'mira2');
  await page.click('Keep it');
  await page.gone('Someone here already has');

  // In the profile, for all servers.
  const edit = async (username) => {
    await page.click('#me-bar');
    await page.click('Edit profile');
    if (!username) return;
    await page.type('Username', username);
    await page.click('Save');
    await page.gone('About you');
  };
  await edit();
  await page.see('On “Star Club”, yours is @mira2.');
  await page.key('Escape');
  await edit('stella');
  assert.equal((await owner.next('member')).member.username, 'stella');
  await edit('sol');
  await page.see('You can change your username only once a day on a server. “Star Club” will get the new one later', { anywhere: true });
  assert.equal(await page.run(() => document.querySelector('#action-error').classList.contains('calm')), true); // it's no error
  await edit('mira');
  await page.see('Someone on “Star Club” already has this username, so you’re @mira2 there.', { anywhere: true });
  assert.equal((await owner.next('member')).member.username, 'mira2');

  // For this server only. What doesn't work is said in the window, and the name isn't changed either.
  await rightClick(page, 'Star Club');
  await page.click('Change my name here');
  await page.see('Leave it empty to use @mira from your profile.');
  await page.type('Your name on this server', 'Captain');
  await page.type('Your username on this server', 'mira');
  await page.click('Save');
  await page.see('already has this username');
  await page.type('Your username on this server', 'stella');
  await page.click('Save');
  await page.see('Saved.');
  assert.equal((await owner.next('member')).member.username, 'stella');
  assert.equal((await owner.next('member')).member.name, 'Captain');
  await page.key('Escape');
  await page.gone('Server settings');
  await page.click('Server settings');
  const names = () => page.run(() => [...document.querySelectorAll('#server-yours input[type="text"]')].map(({ value }) => value));
  assert.deepEqual([await tabsOf(page), await names()], [['Overview', 'Your settings', 'Leave server'], ['Captain', 'stella']]);
  await page.click('Your settings');
  await page.type('Your username on this server', '');
  await page.key('Backspace');
  await page.click('Save');
  await page.see('Saved.');
  await until(async () => (await names())[1] === 'mira2', 'the username from the profile'); // what counts now
  assert.deepEqual([(await owner.next('member')).member.username, owner.events.filter(({ kind }) => kind === 'member')], ['mira2', []]); // the name stays
});

pageTest('an ID in the profile, and what admins see of someone’s past', async (t) => {
  const { page } = await atHome(t);
  const tom = await friendOn(t, page, 'Tom');
  const digits = String(tom.welcome.members.find(({ id }) => id === tom.welcome.you).number);
  const shown = `ID ${digits.slice(0, 3)} ${digits.slice(3)}`;
  await page.click('.member', { within: 'Tom' });
  await page.see(shown);
  await page.see('Earlier names None');
  await page.see('Invited by Mira (@mira)');
  await page.click(shown);
  await page.see('Copied');
  assert.equal(await page.run(() => window.copied), digits);
  await page.click('#person-close');

  // Another name, a message, and gone: the same number, and still a ban.
  await tom.ask('me.rename', { name: 'Totally New' });
  await tom.ask('me.username', { username: 'nobody' });
  await send(tom, 'You don’t know me');
  await page.see('You don’t know me');
  await tom.ask('me.leave');
  await page.until(() => document.querySelectorAll('.member').length === 1, 'only you');
  await page.click('Profile of Totally New');
  await page.see(shown);
  await page.see('Not on this server any more');
  await page.see('Earlier names Tom');
  await page.see('Earlier usernames @tom');
  await page.click('Ban');
  await page.see('They can’t come back until you lift the ban.');
  await page.click('Ban');
  await page.see('Totally New was banned.', { anywhere: true });
  await page.click('Profile of Totally New');
  await page.see('Banned Can’t come back');
  assert.equal(await page.run(() => document.querySelectorAll('#person-body .card-actions .button').length), 0);
  await page.click('#person-close');

  // Yours is in your own profile. In the menu, it can be copied too.
  await page.click('.member', { right: true, within: 'Mira' });
  await page.click('Copy ID');
  await page.see('The ID was copied.', { anywhere: true });
  await page.click('.member', { within: 'Mira' });
  await page.see('ID ');
  assert.equal(await page.run(() => document.querySelector('.card-past').hidden), true);
});

/** What the menu shows, one entry per line. */
const menuOf = (page) => page.run(() => [...document.querySelectorAll('#menu > *')].map((node) => (node.role === 'separator' ? '—' : node.innerText.replace(/\s*\n\s*/g, ' | '))));
const menuIsOpen = (page) => page.until(() => window.look.front().id === 'menu', 'the menu');
const rightClick = (page, name = 'Moon Club') => page.click('.server-button', { right: true, within: name });

pageTest('a right click on a server, as a member: quiet, private, read, and leaving', async (t) => {
  const server = await testServer(t, { name: 'Moon Club' });
  const hanna = await person('Hanna', newSecrets(), 'hanna').signIn(t, { link: server.link });
  const { invite, addresses } = await hanna.ask('invite.create', {});
  const page = await open(t);
  await page.run(() => {
    window.played = 0;
    AudioBufferSourceNode.prototype.start = () => { window.played += 1; };
    Object.defineProperty(BaseAudioContext.prototype, 'state', { get: () => 'running' }); // also on a PC without a sound card
  });
  await joins(page, makeInviteLink({ serverId: server.id, addresses, code: invite.code }));
  await page.see('Write the first message!');
  await page.until(() => window.played === 1, 'the sound of joining');
  await page.run(() => { window.played = 0; });
  const me = (await hanna.next('member')).member.id;
  await page.click('#home-button');
  await page.until(() => !document.querySelector('.server-button.selected'), 'the home page');

  await rightClick(page);
  assert.deepEqual(await menuOf(page), ['Mute', 'Change my name here', 'Privacy', 'Server settings', '—', 'Leave server']);
  // The keys skip the lines, go into the second page and back.
  await page.key('ArrowUp');
  assert.equal(await page.run(() => document.activeElement.innerText.trim()), 'Leave server');
  await page.key('ArrowDown');
  await page.key('ArrowRight');
  assert.deepEqual(await menuOf(page), ['Mute', '—', 'For 1 hour', 'For 8 hours', 'Until I unmute it']);
  await page.key('ArrowLeft');
  assert.equal(await page.run(() => document.activeElement.innerText.trim()), 'Mute');
  await page.click('Mute');
  await page.click('Until I unmute it');
  await page.see('“Moon Club” is muted.', { anywhere: true });

  // A muted server is still counted in the list, but not in the title, which the taskbar and Windows' notifications follow.
  const numbers = () => page.run(() => [document.querySelector('.server-button .unread')?.textContent ?? '', document.title, window.played]);
  await page.until(() => document.querySelector('.server-button.muted'), 'the quiet server');
  const [, title] = await numbers();
  await send(hanna, 'Psst');
  await page.until(() => document.querySelector('.server-button .unread')?.textContent === '1', 'the number');
  assert.deepEqual(await numbers(), ['1', title, 0]);
  await rightClick(page);
  assert.deepEqual((await menuOf(page)).slice(0, 2), ['Mark as read', 'Unmute']);
  await page.click('Unmute');
  await page.until((before) => document.title !== before, 'the title', title);
  await send(hanna, 'Hello?');
  await until(async () => (await numbers())[2] === 1, 'the sound');
  await rightClick(page);
  await page.click('Mark as read');
  await page.until((before) => document.title === before && !document.querySelector('.server-button .unread'), 'the end of the numbers', title);

  // Muted for some time, which then ends by itself.
  await rightClick(page);
  await page.click('Mute');
  await page.click('For 1 hour');
  await page.until(() => document.querySelector('.server-button.muted .muted-mark'), 'the mark');
  await rightClick(page);
  assert.match((await menuOf(page))[0], /^Unmute \| Muted until \d/);
  await page.key('Escape');
  await page.run((id) => import('/api.mjs').then(({ ask }) => ask('server/mute', { server: id, until: Date.now() + 1500 })), server.id);
  await page.until(() => !document.querySelector('.server-button.muted, .muted-mark'), 'the end of it');

  await rightClick(page);
  await page.click('Change my name here');
  await page.type('Your name on this server', 'Mira the Second');
  await page.key('Enter');
  assert.equal((await hanna.next('member')).member.name, 'Mira the Second');
  await page.see('Saved.');
  await page.key('Escape');
  await page.gone('Server settings');

  await rightClick(page);
  await page.click('Privacy');
  await page.see('What you choose here counts only for this server.');
  assert.equal(await page.run(() => document.activeElement.id), 'server-typing');
  const switches = () => page.run(() => [...document.querySelectorAll('#server-yours .switch')].map(({ checked }) => checked));
  assert.deepEqual(await switches(), [false, true, true]);
  await page.click('Show when I’m typing');
  await until(async () => !(await switches())[1], 'the switch');
  await page.key('Escape');
  await page.click('.server-button', { within: 'Moon Club' });
  // The same is in the window of the server, for those who don't think of a right click.
  await page.click('Server settings');
  await page.see('This server belongs to Hanna.');
  assert.deepEqual(await switches(), [false, false, true]);
  await page.click('Your settings');
  await page.click('Mute this server');
  await page.click('For 8 hours');
  await page.see('Muted until');
  await page.click('Until I unmute it');
  await page.gone('Muted until');
  assert.deepEqual(await switches(), [true, false, true]);
  await page.until(() => document.querySelector('.server-button.muted'), 'the quiet server');
  await page.click('Mute this server');
  await page.gone('For 8 hours');
  await page.until(() => !document.querySelector('.server-button.muted'), 'the end of it');
  await page.key('Escape');

  await rightClick(page);
  await page.click('Leave server');
  await page.see('Moon Club');
  await page.click('Leave');
  assert.equal((await hanna.next('left')).id, me);
  await page.gone('Moon Club', { anywhere: true });
});

pageTest('a status: chosen at the bottom left, seen by the others, and quiet when it should be', async (t) => {
  const { page } = await atHome(t);
  const tom = await friendOn(t, page, 'Tom');
  const corner = () => page.run(() => [document.querySelector('#me-bar').dataset.status, document.querySelector('#me-status').textContent]);
  await page.until(() => document.querySelector('#me-status').textContent === 'Online', 'the corner');
  await page.run(() => {
    window.played = 0;
    AudioBufferSourceNode.prototype.start = () => { window.played += 1; };
    Object.defineProperty(BaseAudioContext.prototype, 'state', { get: () => 'running' });
  });
  await page.click('#home-button');
  await page.click('#me-bar');
  await page.see('Others see that you’re here.');
  const you = tom.welcome.members[0].id;
  for (const [name, text, news] of [['Be right back', 'away for a moment', { online: true, status: 'away' }], ['Look offline', 'they still notice when you write', { online: false }], ['Do not disturb', 'Messages and calls stay silent', { online: true, status: 'busy' }]]) {
    await page.click(name);
    await page.see(text);
    assert.deepEqual(await tom.next('presence'), { t: 'event', kind: 'presence', id: you, ...news });
    assert.equal(await page.run(() => document.querySelector('.status-option[aria-checked="true"]').innerText.trim()), name);
  }
  assert.deepEqual(await corner(), ['busy', 'Do not disturb']);
  await page.key('Escape');

  // Nothing makes a sound or counts in the title, but the list shows it.
  const title = await page.run(() => document.title);
  await send(tom, 'Psst');
  await page.until(() => document.querySelector('.server-list .unread')?.textContent === '1', 'the number');
  assert.deepEqual(await page.run(() => [document.title, window.played]), [title, 0]);
  // The keys work in it as in every choice of this kind.
  await page.click('#me-bar');
  await page.run(() => document.querySelector('.status-option[aria-checked="true"]').focus());
  await page.key('ArrowUp');
  await page.key('Enter');
  await page.see('Others see that you’re here.');
  await page.key('Escape');
  await page.until((before) => document.title !== before, 'the title', title);
  await send(tom, 'Hello?');
  await page.until(() => window.played === 1, 'the sound');

  // The others' status is in the list of members and on their card.
  await page.click('.server-button', { within: 'Moon Club' });
  await tom.ask('me.status', { status: 'away' });
  await page.until(() => document.querySelector('.member[data-status="away"]')?.innerText.includes('Tom'), 'the crescent');
  await page.click('.member', { within: 'Tom' });
  await page.see('Be right back');
  await page.key('Escape');
  await tom.ask('me.status', { status: 'hidden' });
  await page.until(() => document.querySelector('.member[data-status="offline"]')?.innerText.includes('Tom'), 'nobody');
});

pageTest('what happens in a chat while the page is still loading it isn’t lost', async (t) => {
  const { page } = await atHome(t);
  const tom = await friendOn(t, page, 'Tom');
  const first = await send(tom, 'Oops, wrong chat');
  await page.see('Oops, wrong chat');
  // The answer with the messages takes longer than the news. The page may ask again meanwhile, but the first answer counts.
  await page.run(() => {
    const { fetch } = window;
    window.answers = [];
    window.fetch = async (url, options) => {
      const answer = await fetch(url, options);
      if (String(url).endsWith('/open')) await new Promise((resolve) => { window.answers.push(resolve); });
      return answer;
    };
  });
  await page.click('#home-button');
  await page.click('.server-button', { within: 'Moon Club' });
  await page.until(() => window.answers.length, 'the answer');
  const unread = await page.run(() => Number(document.querySelector('.server-list .unread')?.textContent ?? 0));
  await tom.ask('message.delete', { channel: tom.welcome.channels[0].id, message: first.id });
  await send(tom, 'Hello everyone');
  await page.until((count) => Number(document.querySelector('.server-list .unread')?.textContent) > count, 'the news', unread);
  assert.equal((await page.text()).includes('Hello everyone'), false);
  await page.run(() => window.answers[0]());
  await page.see('Hello everyone');
  assert.equal((await page.text()).includes('Oops, wrong chat'), false);
});

pageTest('a right click on a server, as its owner: everything to run it', async (t) => {
  const { page } = await atHome(t);
  const tom = await friendOn(t, page, 'Tom');
  await page.click('#home-button');
  await page.run(() => document.querySelector('#home-hint-no').click()); // the second click of a double click: the hint is gone already
  await rightClick(page);
  assert.deepEqual(await menuOf(page), ['Mute', 'Change my name here', 'Privacy', 'Server settings', 'Your server', 'Invite people', 'Create channel', 'Create category', 'Roles', '—', 'Delete server']);
  await page.click('Invite people');
  await page.see('How long it works');
  await page.key('Escape');
  await rightClick(page);
  await page.click('Create channel');
  await page.type('Name', 'Music');
  await page.click('Create channel');
  assert.deepEqual((await tom.next('channels')).channels.map(({ name }) => name), ['general', 'Music']);
  await page.see('Music'); // it leads there from the home page
  // Everything else is behind "Server settings".
  await rightClick(page);
  await page.click('Server settings');
  await page.type('Server name', 'Sun Club');
  await page.key('Enter');
  await page.see('Saved.');
  await page.see('Sun Club');
  await page.key('Escape');

  const picture = path.join(temporaryFolder(t), 'sun.png');
  writeFileSync(picture, makePng(400, 300, '#ffd060', '#e06020'));
  await rightClick(page, 'Sun Club');
  await page.click('Server settings');
  await page.choose('Choose picture', picture);
  await page.click('Use picture');
  await page.until(() => document.querySelector('.server-button img')?.complete, 'the picture');
  await page.click('Remove the server’s picture');
  await page.until(() => !document.querySelector('.server-button img'), 'the letter');
  await page.click('Banned people');
  await page.see('Nobody is banned.');
  await page.key('Escape');
  await page.click('.member', { within: 'Tom' });
  await page.click('Ban');
  await page.click('Ban');
  await tom.ended;
  await rightClick(page, 'Sun Club');
  await page.click('Server settings');
  await page.click('Banned people');
  await page.click('Lift ban');
  await page.see('Nobody is banned.');
  await page.key('Escape');
  // On the name above the channels, it's the same menu.
  await page.click('#server-name', { right: true });
  await page.click('Delete server');
  await page.see('This can’t be undone');
});

pageTest('a server that its owner deleted can go from the list, and one that is away can be tried again', async (t) => {
  const page = await open(t);
  const servers = [];
  for (const name of ['Old Cabin', 'Book Nook']) {
    const server = await testServer(t, { name });
    const host = await person('Hanna', newSecrets(), 'hanna').signIn(t, { link: server.link });
    const { invite, addresses } = await host.ask('invite.create', {});
    await joins(page, makeInviteLink({ serverId: server.id, addresses, code: invite.code }));
    await page.see('Hanna');
    servers.push({ server, host });
  }
  await servers[1].host.ask('server.delete', { name: 'Book Nook' }).catch(() => {});
  await page.see('This server was deleted');
  await page.click('#empty-remove');
  await page.see('The owner deleted this server, so there is nothing left on it.');
  await page.click('Remove');
  await page.gone('Book Nook', { anywhere: true });
  await page.click('.server-button');
  await servers[0].server.close();
  await page.see('This server can’t be reached right now.');
  await page.click('Refresh');
  await page.see('Old Cabin still isn’t there.', { anywhere: true });
});

pageTest('looking offline: a question without a mailbox, and what the page says meanwhile', async (t) => {
  const network = createFakeTorNetwork();
  const page = await open(t, { friends: { folder: temporaryFolder(t), tor: await testTor(t, { network }), times: FAST, mailboxes: { outside: () => true }, publishing: { publishTimeoutMs: 3000, settleMs: 200 } } });
  const box = await mailboxServer(t);
  const leo = await friendly(t, 'Leo', { network, places: box.places });
  await page.click('#friends-button');
  await page.click('Add a friend', { within: 'You don’t need a server' });
  await page.click('Make a code');
  await page.see('Send this code to your friend');
  await leo.friends.useCode(await page.run(() => document.querySelector('.friend-code').textContent));
  await page.see('Leo is your friend now.', { anywhere: true });
  const status = async (name) => { await page.click('#me-bar'); await page.click(name); };
  const topic = (text) => page.until((wanted) => document.querySelector('#channel-topic').textContent === wanted, text, text);

  await status('Look offline');
  await page.see('Look offline without a mailbox?');
  await page.click('Choose a mailbox');
  await page.see('Choose a server that is always on.');
  await page.key('Escape');
  await page.gone('Choose a server that is always on.');
  await topic('Online');
  await status('Look offline');
  await page.see('Look offline without a mailbox?');
  await page.click('Look offline');
  await page.gone('Look offline without a mailbox?');
  await topic('You look offline. What you write waits until you stop.');
  await leo.online(2, false);
  await page.see('You look offline, so you can’t see which friends are online.');
  assert.equal(await page.run(() => document.querySelector('.friend-item .contact-status').textContent), 'Status unknown');
  await page.type('Message', 'Later');
  await page.key('Enter');
  await page.see('Waits until you stop looking offline');
  await page.click('#home-button');
  await page.see('You look offline, so you can’t see which friends are online.');
  assert.deepEqual(await page.run(() => [document.querySelector('#home-filter').hidden, ...['#recent-list', '#home-friends'].map((id) => document.querySelector(id).children.length)]), [true, 1, 1]);

  // There's no question when it changes back, and with a mailbox there is none at all.
  await status('Online');
  await page.key('Escape');
  await page.click('#friends-button');
  await page.see('Delivered');
  assert.deepEqual(await leo.texts(), ['Later']);
  await leo.friends.chooseMailbox({ server: box.id });
  const { invite } = await box.host.ask('invite.create', {});
  await status('Look offline');
  await page.click('Choose a mailbox');
  await page.type('Another server', makeInviteLink({ serverId: box.id, addresses: [`127.0.0.1:${box.port}`], code: invite.code }));
  await page.click('Use this server');
  await page.see('Your friends’ apps learn about it when you’re both online.', { anywhere: true });
  await until(() => leo.friends.snapshot().friends[0].mailbox, 'Leo to know the mailbox');
  await status('Look offline');
  await page.key('Escape');
  await topic('You look offline. What you write goes into their mailbox.');
  await leo.online(2, false);
  await leo.friends.send(2, nonce(), 'Are you there?');
  await page.see('Are you there?');
  await leo.stop(); // otherwise he takes it out of there at once
  await page.type('Message', 'Only for you');
  await page.key('Enter');
  await page.see('In Leo’s mailbox');
  leo.start();
  await until(async () => (await leo.texts()).includes('Only for you'), 'the message');
  await page.gone('In Leo’s mailbox');
  await page.see('Delivered');
});

pageTest('a friend: added with a code, a chat, safety words, and removed again', async (t) => {
  const network = createFakeTorNetwork();
  const page = await open(t, { friends: { folder: temporaryFolder(t), tor: await testTor(t, { network }), times: FAST, publishing: { publishTimeoutMs: 3000, settleMs: 200 } } });
  const leo = await friendly(t, 'Leo', { network });
  const server = await testServer(t);
  await joins(page, server.link);
  // The message box moves up when it gets the focus. A click that was meant for the field then lands just below it.
  await page.see('Write the first message!');
  await page.run(() => document.activeElement.blur());
  const below = await page.run(() => { const box = document.querySelector('#message-form').getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.bottom - 3 }; });
  for (const type of ['mousePressed', 'mouseReleased']) await page.command('Input.dispatchMouseEvent', { type, ...below, button: 'left', clickCount: 1 });
  assert.equal(await page.run(() => document.activeElement.id), 'message-input');
  await page.type('Message', 'Only for the server');
  await page.key('Enter');
  await page.see('Only for the server');
  await page.click('#friends-button');
  await page.see('You don’t need a server for this.');
  assert.equal((await page.text()).includes('Only for the server'), false);
  assert.equal(await page.run(() => getComputedStyle(document.querySelector('.conversation-footer')).visibility), 'hidden'); // nobody to write to
  await page.click('Add a friend', { within: 'You don’t need a server' });
  await page.click('Make a code');
  await page.see('Send this code to your friend');
  await leo.friends.useCode(await page.run(() => document.querySelector('.friend-code').textContent));
  await page.see('Leo is your friend now.', { anywhere: true });
  await page.type('Message', 'Hi Leo');
  await page.key('Enter');
  await page.see('Delivered');
  assert.deepEqual(await leo.texts(), ['Hi Leo']);
  await leo.friends.send(2, nonce(), 'Hi Mira');
  await page.see('Hi Mira');

  // The card asks for the words until they've been compared.
  await page.see('Read these six words to each other');
  await page.see('not in a message');
  const words = leo.friends.snapshot().friends[0].words;
  assert.deepEqual(await page.run(() => [...document.querySelectorAll('#words-list li')].map((node) => node.textContent)), words);
  await page.click('They don’t');
  await page.see('Someone may sit between you and Leo');
  await page.click('Remove Leo…');
  await page.see('Remove Leo?');
  await page.click('Cancel');
  await page.click('Safety words');
  assert.deepEqual(await page.run(() => [...document.querySelectorAll('.word-list li')].map((node) => node.textContent)), words);
  await page.click('They are the same');
  await page.until(() => document.querySelector('#words-button.is-checked'), 'the mark');
  await page.gone('Read these six words to each other');
  await page.click('Safety words');
  await page.click('Not compared yet');
  await page.see('Read these six words to each other');
  await page.click('They match');
  await page.until(() => document.querySelector('#words-button.is-checked') && document.querySelector('#words-note').hidden, 'the mark again');
  await page.click('CaelisLux, home page');
  await page.see('Recent chats');
  await page.see('Hi Mira');
  await page.click('.friend-item', { right: true, within: 'Hi Mira' });
  await page.click('Remove friend');
  await page.see('Both of you keep the chat and can ask to be friends again.');
  await page.click('Remove friend');
  await page.see('Leo was removed.', { anywhere: true });
  await page.see('No friends here yet');
  await page.see('Recent chats');

  // The chat goes too when you want it.
  await until(() => leo.friends.snapshot().members[1].ended, 'the end for Leo');
  await page.click('.friend-item');
  await page.click('Add again');
  await page.see('You asked Leo to be friends again. They haven’t answered yet.');
  await leo.friends.askAgain(2);
  await page.see('You and Leo are friends again.', { anywhere: true });
  await page.type('Message', 'Sorry, that was a mistake');
  await page.key('Enter');
  await until(async () => (await leo.texts()).length === 3, 'the message');
  await page.click('.friend-item', { right: true, within: 'Leo' });
  await page.click('Remove friend');
  await page.click('Also delete the chat on this device. Then it takes a new code to be friends again.');
  await page.click('Remove friend');
  await page.see('Chat with a friend');
});

pageTest('a friend removes you: the chat stays to read, until you delete it', async (t) => {
  const network = createFakeTorNetwork();
  const page = await open(t, { friends: { folder: temporaryFolder(t), tor: await testTor(t, { network }), times: FAST, publishing: { publishTimeoutMs: 3000, settleMs: 200 } } });
  const leo = await friendly(t, 'Leo', { network });
  await page.click('#lobby-add-friend');
  await page.click('Make a code');
  await page.see('Send this code to your friend');
  await leo.friends.useCode(await page.run(() => document.querySelector('.friend-code').textContent));
  await page.see('Leo is your friend now.', { anywhere: true });
  await page.type('Message', 'Hi Leo');
  await page.key('Enter');
  await page.see('Delivered');

  await leo.friends.removeFriend(2);
  await page.see('You and Leo are no longer friends. You can still read this chat.');
  for (const width of [1320, 780, 500]) {
    await page.size(width, 620);
    assert.deepEqual(await page.flaws(), [], `${width} wide`);
  }
  await page.size(1120, 720);
  const seen = await page.run(() => ({ message: document.querySelector('.message-list').textContent.includes('Hi Leo'), composer: document.querySelector('.composer-zone').checkVisibility(), label: document.querySelector('.past-label')?.textContent,
    line: document.querySelector('#channel-list .friend-item').className, words: document.querySelector('#words-button').checkVisibility(), warnings: document.querySelectorAll('#notices > li').length, error: document.querySelector('#action-error').hidden }));
  assert.deepEqual({ ...seen, line: seen.line.includes('past') }, { message: true, composer: false, label: 'No longer friends', line: true, words: false, warnings: 0, error: true });
  await page.click('Profile');
  await page.see('No longer friends');
  await page.see('Add again');
  await page.key('Escape');
  await page.see('You can still read this chat.');
  await page.click('.message', { right: true, within: 'Hi Leo' });
  assert.deepEqual(await page.run(() => [...document.querySelectorAll('[role=menuitem]')].map((node) => node.textContent)), ['Copy text', 'Delete']);
  await page.key('Escape');

  await page.click('CaelisLux, home page');
  await page.see('Recent chats');
  await page.see('No friends here yet.');
  await page.click('.friend-item');

  // Asking again takes one click. Leo says no at first, and then asks himself.
  await page.click('Add again');
  await page.see('You asked Leo to be friends again. They haven’t answered yet.');
  await page.click('Friend requests');
  await page.see('Hasn’t answered yet');
  await page.click('Take back');
  await page.key('Escape');
  await page.click('Add again');
  await until(() => leo.friends.snapshot().members[1].asked, 'the request');
  await leo.friends.endAsking(2);
  await page.see('Leo declined your request. You can still read this chat.');
  await page.see('Ask again');
  await leo.friends.askAgain(2);
  await page.see('Leo wants to be friends again.');
  await page.until(() => document.querySelector('#requests-button').textContent === '1', 'the number');
  await page.click('Friend requests');
  await page.see('From your private chats');
  for (const width of [1320, 780]) {
    await page.size(width, 620);
    assert.deepEqual(await page.flaws(), [], `requests, ${width} wide`);
  }
  await page.size(500, 620); // only the chat fits, so the list closes with its button
  await page.until(() => !document.querySelector('#requests-panel').matches(':popover-open'), 'the list to close');
  await page.size(1120, 720);
  await page.click('Friend requests');
  await page.click('Decline');
  await page.key('Escape');
  await page.see('You and Leo are no longer friends.');

  // Without the keys, it takes a new code.
  await leo.friends.forgetFriend(2);
  await page.see('To be friends again, you need a new code.');
  await page.click('Add with a code');
  await page.see('You got a code');
  await page.key('Escape');
  await page.click('Delete chat');
  await page.see('Delete the chat with Leo?');
  await page.click('Delete chat');
  await page.see('The chat with Leo was deleted.', { anywhere: true });
  await page.see('Chat with a friend');
});

pageTest('blocking: a member of a server, a friend, and the list to unblock them', async (t) => {
  const network = createFakeTorNetwork();
  const page = await open(t, { friends: { folder: temporaryFolder(t), tor: await testTor(t, { network }), times: FAST, publishing: { publishTimeoutMs: 3000, settleMs: 200 } } });
  const server = await testServer(t, { name: 'Moon Club' });
  await joins(page, server.link);
  await page.see('Write the first message!');
  const [ina, tom] = [await friendOn(t, page, 'Ina'), await friendOn(t, page, 'Tom')];
  const first = await send(tom, 'Buy my things');
  await send(tom, 'Really cheap');
  await send(ina, 'Tom, stop it', { reply: first.id });
  await page.see('Tom, stop it');

  await page.click('.member', { right: true, within: 'Tom' });
  await page.click('Block');
  await page.see('Block Tom (@tom)?');
  await page.see('They aren’t told');
  await page.click('Block');
  await page.see('Tom was blocked.', { anywhere: true });
  await page.see('2 blocked messages');
  const shown = () => page.run(() => document.querySelector('#message-list').textContent);
  await page.until(() => !document.querySelector('#message-list').textContent.includes('Buy my things'), 'the message to fold away');
  assert.ok((await shown()).includes('Tom, stop it'));
  await page.see('Blocked message'); // in the quote
  await send(tom, 'One more thing');
  await page.until(() => document.querySelectorAll('.hidden-messages').length === 2, 'the next one');
  for (const width of [1320, 780, 500]) {
    await page.size(width, 620);
    assert.deepEqual(await page.flaws(), [], `${width} wide`);
  }
  await page.size(1120, 720);

  // Anyone may look anyway.
  await page.click('Show', { within: '2 blocked messages' });
  await page.see('Buy my things');
  assert.equal(await page.run(() => document.querySelectorAll('.hidden-messages').length), 1);
  await page.click('.member', { within: 'Tom' });
  await page.see('Profile of Tom');
  await page.see('Blocked · ');
  assert.deepEqual(await page.run(() => [...document.querySelectorAll('#person-body .card-actions button')].map((node) => node.textContent)), ['Unblock', 'Roles', 'Kick', 'Ban']);
  await page.key('Escape');

  await page.click('Settings');
  await page.click('#tab-friends');
  await page.see('Moon Club · since');
  await page.click('Unblock Tom');
  await page.see('Tom is no longer blocked.', { anywhere: true });
  await page.see('Nobody is blocked.');
  await page.key('Escape');
  await page.see('One more thing');

  // Someone who is offline can be asked too.
  ina.close();
  await page.until(() => [...document.querySelectorAll('.member-group')].some((node) => node.textContent === 'Offline · 1'), 'Ina to be offline');
  await page.click('.member', { right: true, within: 'Ina' });
  await page.click('Add friend');
  await page.see('Ina is offline. Your request goes out once you’re both online.', { anywhere: true });
  await page.click('#friends-button');
  await page.click('Friend requests');
  await page.see('Goes out once you’re both online');
  await page.click('Take back');
  await page.see('No requests right now.');
  await page.key('Escape');

  const leo = await friendly(t, 'Leo', { network });
  await page.click('Add a friend', { within: 'You don’t need a server' });
  await page.click('Make a code');
  await page.see('Send this code to your friend');
  await leo.friends.useCode(await page.run(() => document.querySelector('.friend-code').textContent));
  await page.see('Leo is your friend now.', { anywhere: true });
  await page.click('.friend-item', { right: true, within: 'Leo' });
  await page.click('Block');
  await page.see('Their app only says that you’re no longer friends.');
  await page.click('Block');
  await page.see('You’ve blocked Leo. You can still read this chat.');
  await until(() => leo.friends.snapshot().members[1].ended, 'the end for Leo');
  assert.equal(JSON.stringify(leo.events).replaceAll('"blocked":null', '').includes('block'), false);
  await page.click('Unblock');
  await page.see('To be friends again, you need a new code.');
});

pageTest('a server on this PC: made, friends let in before inviting, stopped, started and deleted', async (t) => {
  const page = await open(t, { hosting: { folder: path.join(temporaryFolder(t), 'server'), firewall: { supported: false }, trial: { router: { address: '127.0.0.1', port: 9 }, ports: HOSTING_PORTS } } });
  await page.click('Host a server');
  await page.see('Your server runs right here');
  await page.type('Name of your server', 'Moon Club');
  await page.click('Create server');
  await page.see('Your server on this PC');
  await page.see('Only you can reach it so far.');
  await page.gone('Do this first'); // only for people who wanted to invite someone
  await page.key('Escape');
  await page.click('Invite people');
  await page.see('Nobody else can reach your server yet. Do this first, then you can invite people.');
  await page.click('Stop');
  await page.see('Nobody can reach it now.');
  await page.key('Escape');
  await page.see('Your server is stopped');
  await page.click('Start server', { within: 'Your server is stopped' });
  await page.see('Write the first message!');
  // What it starts with: the channel to write in is open, and one to talk in is there too.
  assert.deepEqual(await page.run(() => [...document.querySelectorAll('.category-label, .channel-item .channel-label, .channel-item .contact-name')].map((node) => node.textContent)), ['Text Channels', 'general', 'Voice Channels', 'Lounge']);
  assert.equal(await page.run(() => document.querySelector('#channel-name').textContent), 'general');
  await page.click('Server settings');
  await page.click('Delete server');
  await page.type('Type the server’s name to confirm', 'Sun Club');
  await page.click('Delete server');
  await page.see('That isn’t the name of this server.');
  await page.type('Type the server’s name to confirm', 'Moon Club');
  await page.click('Delete server');
  await page.see('Make yourself at home.', { anywhere: true });
});

pageTest('the profile: changes are saved, and not lost by accident', async (t) => {
  const page = await open(t);
  await page.click('#me-bar');
  await page.click('Edit profile');
  await page.type('About you', 'Night owl');
  await page.key('Escape');
  await page.see('Discard your changes?');
  await page.click('Cancel');
  await page.click('Colour 3');
  await page.click('Waves');
  const file = path.join(temporaryFolder(t), 'me.png');
  writeFileSync(file, makePng(300, 300, '#1d4f8a', '#7fd0e8'));
  await page.choose('Choose a picture', file);
  await page.click('Use picture');
  await page.until(() => document.querySelector('#profile-preview .card-face img'), 'the preview');
  await page.click('Save');
  await page.see('Your profile is saved.', { anywhere: true });
  await page.click('#me-bar');
  await page.see('Night owl');
  await page.until(() => document.querySelector('#me-card .design-waves .card-face img')?.naturalWidth > 0, 'the saved picture');
});

pageTest('the settings: every page opens, and switches and themes stay the way they were set', async (t) => {
  const look = path.join(temporaryFolder(t), 'look');
  const page = await open(t, { look });
  const shown = () => page.run(() => ({ side: getComputedStyle(document.documentElement).getPropertyValue('--bar').trim(), sounds: document.querySelector('#sounds-toggle').checked }));
  await page.click('Settings');
  const usual = await shown();
  assert.equal(usual.sounds, true);
  await page.click('Play sounds');
  const tabs = await page.run(() => [...document.querySelectorAll('#settings-nav [role="tab"]')].filter(window.look.isVisible).map((node) => node.textContent.trim()));
  assert.deepEqual(tabs, ['Chat', 'Voice', 'Shortcuts', 'Look', 'Servers', 'Account', 'Help']); // the others need friends or the desktop app
  for (const tab of tabs) {
    await page.click(tab);
    await page.until((name) => window.look.tidy(document.querySelector('.settings-section:not([hidden]) h3').textContent) === name, tab, tab);
  }
  await page.see('Slightly different versions can still talk to each other.');
  await page.click('Look');
  await page.click('Daylight');
  await page.until((before) => getComputedStyle(document.documentElement).getPropertyValue('--bar').trim() !== before, 'the theme', usual.side);
  const chosen = await shown();
  await page.key('Escape');
  await until(() => existsSync(path.join(look, 'look.json')) && readFileSync(path.join(look, 'look.json'), 'utf8').includes('"theme":"daylight"'), 'the saved theme');
  await page.command('Page.reload');
  await page.until(() => document.readyState === 'complete' && window.look?.text(true).includes('Mira'), 'the page again');
  assert.deepEqual(await shown(), chosen);
  assert.equal(chosen.sounds, false);
});

pageTest('a backup: made with a password, and restored in a new app', async (t) => {
  const [data, other, downloads] = [temporaryFolder(t), temporaryFolder(t), temporaryFolder(t)];
  const page = await open(t, { data, vault: vaultIn(data), downloads });
  await page.click('Settings');
  await page.click('Account');
  await page.click('Make a backup');
  await page.type('Password', 'short');
  await page.click('Make a backup');
  await page.see('Choose a password with at least 10 characters.');
  await page.type('Password', 'moon and stars');
  await page.type('The same password again', 'moon and star');
  await page.click('Make a backup');
  await page.see('The two passwords are different.');
  await page.type('The same password again', 'moon and stars');
  await page.key('Enter');
  await page.see('Your backup is ready');
  const file = path.join(downloads, readdirSync(downloads).find((name) => name.endsWith('.caelisbackup')));

  const fresh = await open(t, { names: null, data: other, vault: vaultIn(other) });
  await fresh.click('Restore it');
  await fresh.choose('Choose a file', file);
  await fresh.type('Password of the backup', 'sun and stars');
  await fresh.key('Enter');
  await fresh.see('password', {});
  await fresh.until(() => document.querySelector('.form-error:not([hidden])')?.textContent.includes('password'), 'the problem');
  await fresh.type('Password of the backup', 'moon and stars');
  await fresh.key('Enter');
  await fresh.see('Is this the right backup?');
  await fresh.see('Mira');
  await fresh.click('Restore');
  await fresh.see('Welcome back, Mira.');
});

pageTest('every window at every size: nothing is cut off, sticks out, or lies on something else', async (t) => {
  const network = createFakeTorNetwork();
  const data = temporaryFolder(t);
  const releases = fakeReleases({ app: '1.2.30', server: '1.0.0-pre.1' }); // an old server, so that no card for it lies over the page
  const page = await open(t, { names: { name: 'Maximiliane van der Berg-Lindqvi', username: 'maximiliane_van_berg' }, size: { width: 1280, height: 800 }, desktop: { background() {}, request() {}, colors() {}, startup: async () => false },
    data, vault: vaultIn(data), hosting: { folder: path.join(temporaryFolder(t), 'server'), firewall: { supported: false }, trial: { router: { address: '127.0.0.1', port: 9 }, ports: HOSTING_PORTS } },
    updates: { folder: temporaryFolder(t), keys: releases.keys, fetchFn: releases.fetchFn },
    friends: { folder: temporaryFolder(t), tor: await testTor(t, { network }), times: FAST, publishing: { publishTimeoutMs: 3000, settleMs: 200 } } });
  const found = [];
  const SIZES = [[1280, 800], [780, 580], [420, 760]];
  /** Opens something as a script, whatever the size, and looks at it in every size. */
  async function look(what, show, ready, { closes = false } = {}) {
    await page.run(show);
    if (ready && !closes) await page.see(ready);
    for (const [width, height] of SIZES) {
      await page.size(width, height);
      await page.until((wide) => innerWidth === wide, 'the size', width);
      // The app's window can't get narrower than 780, so the narrow size is a browser.
      await page.run((app) => document.body.classList.toggle('desktop-app', app), width >= 780);
      if (closes) { // a menu does when the size changes
        await page.run(() => new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(resolve)); }));
        await page.run(show);
        await page.see(ready);
      }
      for (const flaw of await page.flaws()) found.push(`${what}, ${width} pixels wide: ${flaw}`);
    }
    await page.size(1280, 800);
    await page.run(() => { document.body.classList.add('desktop-app'); for (const window of document.querySelectorAll('dialog[open]')) window.close(); });
  }
  const click = (selector) => `() => document.querySelector('${selector}').click()`;
  await look('Start page', '() => {}', 'Join a server');
  await look('Restoring', click('#lobby-restore-button'), 'Restore a backup');
  await look('Hosting', click('#lobby-host-button'), 'Host a server');
  await look('Updates', () => { document.querySelector('#settings-button').click(); document.querySelector('#tab-updates').click(); document.querySelector('#update-look').click(); }, 'CaelisLux 1.2.30 is here.');
  await look('The card for an update', '() => {}', 'What’s new');
  await page.run(() => document.querySelector('#notices .notice-close').click());

  const server = await testServer(t, { name: 'The very long name of a club with forty' });
  await joins(page, server.link);
  await page.see('Write the first message!');
  const others = [];
  for (const name of ['Tom', 'Anneliese-Charlotte Wolkenstein X']) others.push(await friendOn(t, page, name.slice(0, 32), { can: ['friends'] }));
  await others[0].ask('message.send', { channel: others[0].welcome.channels[0].id, nonce: nonce(), text: `A long word: ${'abcdefghij'.repeat(12)} and a link https://example.com/${'path/'.repeat(30)}` });
  await page.see('A long word');
  await look('A server', '() => {}', 'A long word');
  await look('Its settings', click('#server-menu'), 'Server picture');
  await look('Its menu', () => document.querySelector('.server-list .server-button').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 700 })), 'Delete server', { closes: true });
  await page.run(() => document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
  await look('Banned people', () => { document.querySelector('#server-menu').click(); document.querySelector('#tab-server-bans').click(); }, 'Nobody is banned');
  await look('Your privacy there', () => { document.querySelector('.server-list .server-button').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 90 })); document.querySelector('#menu [data-label="Privacy"]').click(); }, 'Show when I’m typing');
  await others[0].ask('me.rename', { name: 'Wolfeschlegelsteinhausenbergerd' });
  await others[0].ask('me.rename', { name: 'Maximiliane van der Berg-Lindqvi' });
  await look('A profile', () => [...document.querySelectorAll('.member')].find((node) => node.title.includes('@tom')).click(), 'Wolfeschlegelsteinhausenbergerd');
  await look('Your card', () => { if (!document.querySelector('#me-card').matches(':popover-open')) document.querySelector('#me-bar').click(); document.querySelector('.status-option[data-status="hidden"]').click(); }, 'they still notice when you write');
  await page.run(() => { document.querySelector('.status-option[data-status="online"]').click(); document.querySelector('#me-card').hidePopover(); });
  await look('Muting it', () => { document.querySelector('#server-menu').click(); document.querySelector('#tab-server-yours').click(); if (!document.querySelector('#server-quiet').checked) document.querySelector('#server-quiet').click(); document.querySelector('#server-panes').scrollTop = 999; }, 'Until I unmute it');
  await look('Searching', () => { if (document.body.dataset.search !== 'on') document.querySelector('#search-button').click(); const input = document.querySelector('#search-input'); input.value = 'long word'; document.querySelector('#search-form').requestSubmit(); }, 'A long word');
  await page.run(click('#search-close'));
  await look('New people', () => { document.querySelector('#server-menu').click(); document.querySelector('#tab-server-joining').click(); }, 'says yes');
  await page.click('#server-menu');
  await page.click('New people');
  await page.click('Let people in one by one');
  await page.see('Nobody is waiting right now.');
  await page.key('Escape');
  for (const name of ['Leo', 'Wolfeschlegelsteinhausenbergerd']) await assert.rejects(friendOn(t, page, name, { can: ['approval'] }), (error) => error.code === 'awaiting-approval');
  await page.see('2 people want to join', { anywhere: true });
  await look('With people who wait', '() => {}', '2 people want to join');
  await look('Its settings with people who wait', click('#server-menu'), 'New people');
  await look('Those who wait', click('#waiting-button'), 'Invited by');
  await look('Declining someone', () => { document.querySelector('#waiting-button').click(); return new Promise((resolve) => { const wait = () => { const node = document.querySelector('#server-joining .sheet-list button'); if (node) resolve(node.click()); else setTimeout(wait, 10); }; wait(); }); }, 'their request was declined');
  await page.click('#server-menu');
  await page.click('New people, 2 waiting');
  await page.click('Let people in one by one');
  await page.until(() => !document.querySelector('#server-approval').checked, 'the switch');
  await page.key('Escape');
  await look('The page for roles, before there are any', () => { document.querySelector('#server-menu').click(); document.querySelector('#tab-server-roles').click(); }, 'There are no roles yet');
  await look('Roles, before there are any', () => { document.querySelector('#server-menu').click(); document.querySelector('#server-roles > .button').click(); }, 'There are no roles yet');
  const { you } = others[0].welcome;
  const change = (action, wish) => page.run((name, id, data) => import('/api.mjs').then(({ ask }) => ask(name, { server: id, ...data })), action, server.id, wish);
  const roles = [];
  for (const [index, name] of ['Team', 'Wolfeschlegelsteinhausenbergerd', 'A role with many words in it', 'Kai'].entries()) roles.push((await change('role/create', { name, color: ['#ffffff', null, '#2b9a83', '#000000'][index], apart: true })).role);
  for (const role of roles) await change('member/give', { member: you, role, on: true });
  const { category } = await change('category/create', { name: 'A category with a long name', rules: { everyone: { yes: ['write'], no: ['see'] }, roles: [{ role: roles[1], yes: ['see'], no: ['files'] }] } });
  await change('channel/create', { name: 'Wolfeschlegelsteinhausenbergerd', topic: '', category, rules: { everyone: { yes: ['see'], no: ['write'] }, roles: roles.map((role) => ({ role, yes: ['write'], no: [] })) } });
  await page.see('A category with a long name', { anywhere: true });
  await look('With a category', '() => {}', 'A long word');
  const inRoles = (...clicks) => `() => { document.querySelector('#server-menu').click(); document.querySelector('#server-roles > .button').click(); ${clicks.map((what) => `document.querySelector(${JSON.stringify(what)}).click();`).join(' ')} }`;
  await look('The page for roles', () => { document.querySelector('#server-menu').click(); document.querySelector('#tab-server-roles').click(); }, 'What people can do without a role');
  await look('A role', inRoles(), 'For the names of the people who have it.');
  await look('A role with a long name', inRoles('#role-list button[aria-label^="Wolfe"]'), 'For the names of the people who have it.');
  await look('Who has it', inRoles('#role-list button[aria-label^="Wolfe"]', '#tab-role-people'), 'Tick everyone who should have this role.');
  await look('What a role can do', inRoles('#role-list button[aria-label^="Wolfe"]', '#tab-role-permissions'), 'This counts in all channels.');
  await change('role/change', { role: roles[3], name: 'Kai', color: '#000000', apart: true, manages: false, powers: ['admin'] });
  await look('A role for administrators', inRoles('#role-list button[aria-label^="Kai"]', '#tab-role-permissions'), 'This gives all permissions.');
  await change('role/change', { role: roles[3], name: 'Kai', color: '#000000', apart: true, manages: false, powers: [] });
  await look('What everyone can do', inRoles('.role-everyone button'), 'also for people without a role');
  await look('The profile of someone with roles', () => [...document.querySelectorAll('.member')].find((node) => node.title.includes('@tom')).click(), 'A role with many words');
  await page.run(click('.member[title*="@tom"]'));
  await look('Someone’s roles', `() => [...document.querySelectorAll('#person-panel button')].find((node) => node.textContent === 'Roles').click()`, 'Roles of');
  const space = `document.querySelector('.contacts-scroll').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 300 }));`;
  const entry = (label) => `document.querySelector('#menu [data-label="${label}"]').click();`;
  await look('The menu of the list', `() => { ${space} }`, 'Create category', { closes: true });
  await page.run(() => document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
  await look('A new category', `() => { ${space} ${entry('Create category')} document.querySelector('.private-check input').click(); }`, 'Private category');
  await look('Its menu', click('.category-more'), 'Edit category', { closes: true });
  await page.run(() => document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
  const more = `document.querySelector('.category-more').click();`;
  const role = (name) => `[...document.querySelectorAll('.place-person')].find((node) => node.textContent.startsWith('${name}')).click();`;
  await look('A category', `() => { ${more} ${entry('Edit category')} }`, 'Overview');
  await look('Its permissions', `() => { ${more} ${entry('Permissions')} }`, 'something else is set');
  await look('Its permissions for a role', `() => { ${more} ${entry('Permissions')} ${role('Everyone')} }`, 'What everyone can do');
  await look('A channel', click('#edit-channel'), 'Topic');
  await look('Its permissions', () => { document.querySelector('#edit-channel').click(); document.querySelector('#tab-place-permissions').click(); }, 'If someone has several');
  await look('A new channel in a private category', click('.category-button:not(.category-more)'), 'is private, so');
  await look('Deleting it', () => { document.querySelector('#server-menu').click(); document.querySelector('#server-delete').click(); }, 'This can’t be undone');
  await look('Inviting', click('#invite-button'), 'How long it works');
  await look('A new channel', `() => { ${space} ${entry('Create channel')} document.querySelector('.private-check input').click(); }`, 'Private channel');
  await look('A member', click('.member:not([title*="maximiliane"])'), 'Kick');
  const button = (words) => `() => [...document.querySelectorAll('dialog[open] button')].findLast((node) => node.textContent === '${words}').click()`;
  await page.run(click('.member[title*="@tom"]'));
  await look('Blocking someone', button('Block'), 'They aren’t told');
  await page.run(click('.member[title*="@tom"]'));
  await page.run(button('Block'));
  await page.click('Block');
  await page.see('was blocked.', { anywhere: true });
  await look('With someone blocked', '() => {}', 'blocked message');
  await look('A blocked member', click('.member.blocked'), 'Unblock');
  const club = await testServer(t, { name: 'Where the username is taken' });
  const first = await person('Max', newSecrets(), 'maximiliane_van_berg').signIn(t, { link: club.link });
  await joins(page, makeInviteLink({ serverId: club.id, addresses: club.addresses, code: (await first.ask('invite.create', {})).invite.code }));
  await page.see('so you’re @maximiliane_van_ber2');
  await look('A taken username', '() => {}', 'so you’re @');
  await look('Your name there', click('#username-choose'), 'Your username on this server');
  const leo = await friendly(t, 'Leopold-Alexander von Hohenfels X'.slice(0, 32), { network });
  await page.run(click('#friends-button'));
  await page.click('Add a friend', { within: 'You don’t need a server' });
  await look('Adding a friend', '() => {}', 'You got a code');
  await page.click('Add a friend', { within: 'You don’t need a server' });
  await page.click('Make a code');
  await page.see('Send this code to your friend');
  await look('A code', '() => {}', 'Send this code');
  await page.click('Show');
  await leo.friends.useCode(await page.run(() => document.querySelector('.friend-code').textContent));
  await page.see('is your friend now.', { anywhere: true });
  await look('A chat', '() => {}', 'Write the first message!');
  await leo.friends.send(2, nonce(), 'Hello!');
  await page.see('Hello!');
  await look('The card with the safety words', '() => {}', 'Read these six words to each other');
  await look('Different words', click('#words-differ'), 'Read the words once more');
  await look('Safety words', click('#words-button'), 'Read these words to each other in a call');
  await page.run(click('#words-away')); // so that the rest is seen without it
  await page.gone('Read these six words to each other');
  await look('A friend', click('#friend-button'), 'Clear chat');
  await look('Home', click('#home-button'), 'Recent chats');
  await page.run(click('#friends-button'));
  await page.run(click('#friend-button'));
  await look('Removing a friend', button('Remove friend'), 'Both of you keep the chat');
  await page.run(click('#friend-button'));
  await look('Blocking a friend', button('Block'), 'Their app only says');
  await page.run(click('#friend-button'));
  await page.run(button('Remove friend'));
  await page.click('Remove friend');
  await page.see('was removed.', { anywhere: true });
  await page.run('() => document.querySelector(".friend-item").click()');
  await look('A past friend', '() => {}', 'Add again');
  await page.run(click('#ended-first'));
  await page.see('They haven’t answered yet');
  await look('Asking again', '() => {}', 'They haven’t answered yet');
  await look('The past friend’s card', click('#friend-button'), 'Delete chat');
  await page.run(click('#home-button'));
  await look('Home with a past friend', '() => {}', 'You asked to be friends again');
  await look('The profile', () => { document.querySelector('#me-bar').click(); document.querySelector('#me-card .button').click(); }, 'About you');
  for (const tab of await page.run(() => [...document.querySelectorAll('#settings-nav [role="tab"]:not([hidden])')].map(({ id }) => id))) {
    await look(`The settings, ${tab}`, `() => { document.querySelector('#settings-button').click(); document.querySelector('#${tab}').click(); }`);
  }
  await look('A backup', () => { document.querySelector('#settings-button').click(); document.querySelector('#backup-make').click(); }, 'The same password again');
  assert.deepEqual(found, []);
});

// ---- Voice channels ----

/** Someone in a voice channel without a window. `heard` counts the pieces of sound per member. */
async function talkIn(t, server, member, channel, state = {}) {
  const { ticket } = await member.ask('voice.join', { channel });
  const { session } = await dialServer({ addresses: [`127.0.0.1:${server.port}`], serverId: server.id, app: '0.0.0', voice: { ticket, muted: false, deaf: false, ...state } });
  afterwards(t, () => session.close());
  session.heard = new Map();
  session.last = null; // the bytes of the newest piece
  session.onsound = (data) => {
    const { member: from, kind, bytes } = unpackVoice(data);
    if (kind !== SOUND) return;
    session.heard.set(from, (session.heard.get(from) ?? 0) + 1);
    session.last = bytes.slice();
  };
  return session;
}
const inVoice = (page) => page.see('In voice', { anywhere: true });
const ring = (page, name, on = true) => page.until((who, wanted) => [...document.querySelectorAll('.voice-people .voice-person')].find((node) => node.querySelector('.voice-name').textContent === who)?.classList.contains('speaking') === wanted, `the ring of ${name}`, name, on);
const channelNamed = async (session, name) => (await session.next('channels')).channels.find((one) => one.name === name).id;

pageTest('voice channels: making one, talking with someone, muting, and leaving', async (t) => {
  const { server, page } = await atHome(t);
  const tom = await friendOn(t, page, 'Tom');
  await page.click('.contacts-scroll', { right: true });
  await page.click('Create channel');
  await page.type('Name', 'Lounge');
  await page.click('Voice');
  await page.click('Create channel');
  // You're there, but talking takes a click of its own.
  await page.see('Nobody is here right now');
  assert.equal(await page.run(() => document.querySelector('#voice-bar').hidden), true);
  const lounge = await channelNamed(tom, 'Lounge');
  const his = await talkIn(t, server, tom, lounge);
  await page.see('Tom', { anywhere: true });
  await page.click('Join voice');
  await inVoice(page);
  const you = 1; // the owner
  await until(() => his.heard.get(you) > 20, 'your voice');
  await ring(page, 'Mira');
  // What Tom says is real sound: here, he repeats what he hears.
  const talking = setInterval(() => his.last && his.sendSound(packVoice(0, Uint8Array.of(SOUND, ...his.last)).subarray(4)), 20);
  await ring(page, 'Tom');
  clearInterval(talking);
  his.sendSound(Uint8Array.of(PAUSE));
  await ring(page, 'Tom', false);

  await page.click('Mute');
  await page.until(() => document.querySelector('.voice-cards [aria-label="Mira (you), Muted"]'), 'the mark on your card');
  await until(() => tom.events.findLast(({ kind }) => kind === 'voice').people.some(({ member, muted }) => member === you && muted), 'the news that you’re muted');
  await ring(page, 'Mira', false);
  const count = his.heard.get(you);
  await new Promise((resolve) => setTimeout(resolve, 1200)); // the microphone would have been loud in this time
  assert.equal(his.heard.get(you), count);
  await page.click('Unmute');
  await until(() => his.heard.get(you) > count + 5, 'your voice again');
  // Whoever hears nobody doesn't talk either, and talking again means hearing again.
  await page.click('Deafen');
  await until(() => tom.events.findLast(({ kind }) => kind === 'voice').people.some(({ member, muted, deaf }) => member === you && muted && deaf));
  await page.click('Unmute');
  await until(() => tom.events.findLast(({ kind }) => kind === 'voice').people.some(({ member, muted, deaf }) => member === you && !muted && !deaf));

  // The bar stays wherever you go, and leads back.
  await page.click('general');
  await page.see('Write the first message!');
  await page.click('#home-button');
  await page.click('.voice-where');
  await page.until(() => document.querySelector('.voice-room.inside .voice-cards')?.childElementCount === 2, 'the room');
  assert.equal(await page.run(() => document.querySelector('#channel-name').textContent), 'Lounge');
  assert.deepEqual(await page.flaws(), []);
  his.close();
  await page.see('You’re the only one here so far.');
  await page.click('.voice-end');
  await page.see('Nobody is here right now');
  assert.equal(await page.run(() => document.querySelector('#voice-bar').hidden), true);
  // A click on the channel goes in. Its chat can be opened without that.
  await page.click('general');
  await page.click('.channel-item[title="Lounge"]', { right: true });
  await page.click('Open the chat only');
  await page.see('Join voice');
  await page.see('Write the first message!');
  await page.click('.channel-item[title="Lounge"]');
  await inVoice(page);
  await page.click('.channel-item[title="Lounge"]', { right: true });
  await page.click('Leave voice');
  await page.see('Join voice');
});

pageTest('the bar for voice: a long name is cut off, and all buttons stay inside', async (t) => {
  const { page } = await atHome(t);
  await page.click('#server-menu');
  await page.type('Server name', 'The Midnight Pancake Club of Elmwood');
  await page.key('Enter');
  await page.see('Saved.');
  await page.key('Escape');
  await page.click('.contacts-scroll', { right: true });
  await page.click('Create channel');
  await page.type('Name', '§ Night talk');
  await page.click('Voice');
  await page.click('Create channel');
  await page.click('Join voice');
  await inVoice(page);
  const wrong = [];
  // As a phone, as a narrow window, and with the narrowest and the widest list of channels.
  for (const [width, app, wish] of [[420, false], [780, true], [1280, true, 220], [1280, true, 300], [1280, true, 480]]) {
    await page.size(width, 760);
    await page.until((wide) => innerWidth === wide, 'the size', width);
    const place = await page.run((inApp, column) => {
      document.body.classList.toggle('desktop-app', inApp);
      if (column) document.documentElement.style.setProperty('--channels-wish', `${column}px`);
      const [panel, name, bar, rail] = ['#me-panel', '.voice-where', '#voice-bar', '.rail'].map((what) => document.querySelector(what).getBoundingClientRect());
      const buttons = [...document.querySelectorAll('.voice-tools button')].filter((node) => node.checkVisibility()).map((node) => node.getBoundingClientRect());
      return { edge: panel.right, name: name.width, count: buttons.length, last: Math.max(...buttons.map(({ right }) => right)), top: bar.top, servers: rail.bottom - parseFloat(getComputedStyle(document.querySelector('.rail')).paddingBottom), settings: document.querySelector('#settings-button').getBoundingClientRect().right };
    }, app, wish);
    if (width === 780 && place.servers > place.top) wrong.push(`the servers end at ${place.servers}, and the bar begins at ${place.top}`);
    if (place.count !== 4) wrong.push(`${width}/${wish}: ${place.count} buttons`);
    if (place.last > place.edge - 8) wrong.push(`${width}/${wish}: the buttons end at ${place.last}, and the bar at ${place.edge}`);
    if (width > 780 && Math.abs(place.last - place.settings) > 1.5) wrong.push(`${width}/${wish}: the buttons end at ${place.last}, and the one for the settings at ${place.settings}`);
    if (width !== 780 && place.name < 60) wrong.push(`${width}/${wish}: only ${place.name} pixels for the name`);
  }
  assert.deepEqual(wrong, []);
});

pageTest('the page of a voice channel: a card for everyone, and the chat beside them', async (t) => {
  const { server, page } = await atHome(t);
  const tom = await friendOn(t, page, 'Tom');
  await tom.ask('me.profile', { color: '#d0574f', design: 'waves' });
  await page.run(async () => { const { ask } = await import('/api.mjs'); const id = document.querySelector('.server-list li').dataset.key; await ask('channel/create', { server: id, name: 'Lounge', topic: '', kind: 'voice' }); });
  const lounge = await channelNamed(tom, 'Lounge');
  await talkIn(t, server, tom, lounge, { muted: true });
  await page.click('.channel-item[title="Lounge"]');
  await inVoice(page);
  await page.until(() => document.querySelectorAll('.voice-cards li').length === 2, 'both cards');
  const shown = () => page.run(() => Object.fromEntries(['#voice-room', '#message-list', '#empty-state', '#message-input', '#member-panel'].map((part) => [part, document.querySelector(part).checkVisibility()])));
  assert.deepEqual(await shown(), { '#voice-room': true, '#message-list': false, '#empty-state': false, '#message-input': false, '#member-panel': true });
  assert.deepEqual(await page.run(() => { const card = document.querySelector('.voice-cards [aria-label="Tom, Muted"]'); return [card.classList.contains('design-waves'), card.style.getPropertyValue('--person')]; }), [true, '#d0574f']);
  // The buttons for your voice are in one place only. Sharing a screen is here as well, so that people find it.
  assert.deepEqual(await page.run(() => [...document.querySelectorAll('#voice-foot button:not([hidden])')].map((node) => node.textContent)), ['Share your screen']);

  // What someone writes is counted on the button, and isn't read before you open the chat.
  const unread = () => page.run(() => document.querySelector('#room-chat .unread')?.textContent ?? null);
  await send(tom, 'Can you hear me?', {}, lounge);
  await page.until(() => document.querySelector('#room-chat .unread')?.textContent === '1', 'the number');
  await page.click('#room-chat');
  await page.see('Can you hear me?');
  await page.until(() => !document.querySelector('.conversation-header .unread, .channel-item .unread'), 'it to be read');
  assert.deepEqual(await shown(), { '#voice-room': true, '#message-list': true, '#empty-state': false, '#message-input': true, '#member-panel': false });
  assert.deepEqual(await page.flaws(), []);
  await page.type('Message', 'I can he');
  // The members come back instead of the chat, and the chat keeps what you began to write.
  await page.click('#members-button');
  assert.deepEqual(await shown(), { '#voice-room': true, '#message-list': false, '#empty-state': false, '#message-input': false, '#member-panel': true });
  await send(tom, 'Say something about the moon', {}, lounge);
  await page.until(() => document.querySelector('#room-chat .unread')?.textContent === '1', 'the next number');
  await page.click('general');
  await page.see('Write the first message!');
  assert.equal(await page.run(() => document.querySelector('#message-input').value), '');
  await page.click('.channel-item[title="Lounge"]');
  await page.click('#room-chat');
  await page.see('Say something about the moon');
  assert.equal(await page.run(() => document.querySelector('#message-input').value), 'I can he');
  await page.click('#room-chat');
  assert.equal(await unread(), null);

  // A message that was found opens the chat, too.
  await page.click('#search-button');
  await page.type('Search messages', 'moon');
  await page.key('Enter');
  await page.click('#search-results button');
  await page.until(() => document.querySelector('#message-list').checkVisibility() && document.querySelector('#message-list').textContent.includes('about the moon'), 'the message');
  await page.click('#search-close');
  await page.click('#room-chat');
  // Where it's narrow, the chat stands in place of the cards.
  await page.size(560, 760);
  await page.click('#room-chat');
  assert.deepEqual(await page.run(() => [document.querySelector('#voice-room').checkVisibility(), document.querySelector('#message-input').checkVisibility()]), [false, true]);
  assert.deepEqual(await page.flaws(), []);
  await page.click('#room-chat');
  assert.deepEqual(await page.run(() => [document.querySelector('#voice-room').checkVisibility(), document.querySelector('#message-input').checkVisibility()]), [true, false]);
  await page.size(1280, 800);
  // Without the server there is nobody to show, only what happened.
  await server.close();
  await page.see('Refresh');
  assert.equal(await page.run(() => document.querySelector('#voice-room').checkVisibility()), false);
});

pageTest('the cards of a voice channel: as large as they fit, in calm rows', async (t) => {
  const { page } = await atHome(t);
  const fit = (...cases) => page.run(async (list) => { const { fitCards } = await import('/voice-room.mjs'); return list.map((one) => { const { columns, size, fits } = fitCards(...one); return [columns, size, fits]; }); }, cases);
  // One is never larger than it should be, two stand side by side, and five are three and two if there's room, not four and one.
  assert.deepEqual(await fit([1, 540, 620], [2, 540, 620], [5, 540, 620], [5, 1056, 798], [4, 1056, 798]), [[1, 320, true], [2, 262, true], [2, 261, true], [3, 320, true], [2, 320, true]]);
  assert.deepEqual(await fit([25, 540, 620], [25, 100, 100]), [[3, 163, false], [1, 82, false]]);
  for (const [columns, size, fits] of await fit(...Array.from({ length: 25 }, (_, index) => [index + 1, 780, 620]))) {
    assert.ok(columns * size + (columns - 1) * 16 <= 780, 'a row is never too wide');
    assert.ok(size >= 132 && size <= 320 && (fits || columns >= 5));
  }
});

pageTest('voice channels: how loud someone is, muting them for everyone, and disconnecting', async (t) => {
  const { server, page } = await atHome(t);
  const tom = await friendOn(t, page, 'Tom');
  const ina = await friendOn(t, page, 'Ina');
  await page.run(async () => { const { ask } = await import('/api.mjs'); const id = document.querySelector('.server-list li').dataset.key; await ask('channel/create', { server: id, name: 'Lounge', topic: '', kind: 'voice' }); });
  const lounge = await channelNamed(tom, 'Lounge');
  const his = await talkIn(t, server, tom, lounge);
  await talkIn(t, server, ina, lounge, { muted: true });
  await page.click('.channel-item[title="Lounge"]');
  await inVoice(page);
  assert.equal(await page.run(() => document.querySelector('.voice-people [aria-label="Ina, Muted"]') !== null), true);
  await page.click('.voice-people [aria-label="Tom"]', { right: true });
  // The slider is in the menu itself. With the keyboard, up and down lead past it, and left and right move it.
  await page.click('#menu input');
  await page.key('ArrowRight');
  await page.see('105%');
  await page.key('ArrowDown');
  assert.equal(await page.run(() => document.activeElement.dataset.label), 'Mute for everyone');
  await page.key('ArrowUp');
  assert.equal(await page.run(() => document.activeElement.type), 'range');
  await page.key('Escape');
  assert.equal(await page.run(() => document.querySelector('#menu').hidden), true);
  await page.click('.voice-people [aria-label="Tom"]', { right: true });
  await page.click('Mute for everyone');
  await page.until(() => document.querySelector('.voice-people [aria-label="Tom, Muted for everyone"]'), 'the mark');
  await tom.next('member');
  await page.click('.voice-cards [aria-label="Tom, Muted for everyone"]');
  await page.see('Volume');
  await page.see('105%');
  await page.click('Let them talk again');
  await page.until(() => document.querySelector('.voice-people [aria-label="Tom"]'), 'the mark to go');
  await page.click('.voice-people [aria-label="Tom"]', { right: true });
  await page.click('Disconnect from voice');
  await until(() => his.closed);
  await page.until(() => document.querySelectorAll('.voice-cards li').length === 2, 'Tom to be gone');

  // Someone with less to say here only listens, and hears why.
  await page.click('.voice-end');
  await page.see('Join voice');
  assert.deepEqual(await page.flaws(), []);
});

pageTest('how loud someone is: up to 200%, and up to 400% for those who allow it', async (t) => {
  const vault = vaultIn(temporaryFolder(t));
  const { server, page } = await atHome(t, { vault });
  const tom = await friendOn(t, page, 'Tom');
  await page.run(async () => { const { ask } = await import('/api.mjs'); const id = document.querySelector('.server-list li').dataset.key; await ask('channel/create', { server: id, name: 'Lounge', topic: '', kind: 'voice' }); });
  await talkIn(t, server, tom, await channelNamed(tom, 'Lounge'));
  // What the part that plays the voices is told.
  await page.run(() => {
    const send = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (data, ...more) { if (data?.gains) window.gains = data.gains; return send.call(this, data, ...more); };
  });
  const { you } = tom.welcome;
  const heard = (factor) => page.until((member, wanted) => window.gains?.[member] === wanted, `Tom at ${factor}`, you, factor);
  await page.click('.channel-item[title="Lounge"]');
  await inVoice(page);
  const menu = () => page.click('.voice-cards [aria-label="Tom"]', { right: true });
  await menu();
  await page.click('#menu input');
  await page.key('ArrowRight');
  await heard(1.05);
  assert.equal(await page.run(() => window.look.text().includes('Still too quiet?')), false);
  await page.key('End');
  await page.see('200%');
  await page.see('Still too quiet?');
  assert.deepEqual(await page.flaws(), []);
  await page.key('ArrowLeft');
  await page.gone('Still too quiet?');
  await page.key('End');
  await heard(2);
  // The hint stands beside the menu, and leads to the setting.
  assert.equal(await page.run(() => { const [hint, menu] = [document.querySelector('#menu .volume-hint'), document.querySelector('#menu')].map((node) => node.getBoundingClientRect()); return hint.right <= menu.left || hint.left >= menu.right; }), true);
  await page.click('Open settings');
  await page.see('Turn people up to 400%');
  assert.deepEqual(await page.run(() => [document.activeElement.id, document.querySelector('#menu').hidden]), ['voice-louder', true]);
  await page.click('#voice-louder');
  await until(async () => (await vault.open()).voice.louder === true, 'the file');
  await page.key('Escape');
  await menu();
  await page.see('200%');
  await page.click('#menu input');
  await page.key('End');
  await page.see('400%');
  await heard(4);
  assert.equal(await page.run(() => window.look.text().includes('Still too quiet?')), false);
  await until(async () => (await vault.open()).servers[0].volumes[you] === 400, 'the file');
  await page.key('Escape');

  // Without the setting, 200% is the most again, at once. What was chosen comes back with it.
  const allow = async () => { await page.click('Settings'); await page.click('#tab-voice'); await page.click('#voice-louder'); await page.key('Escape'); };
  await allow();
  await heard(2);
  await page.click('.voice-cards [aria-label="Tom"]');
  await page.see('200%');
  // In a profile, the hint also comes when the slider is at its end already.
  await page.run(() => { const { right, top } = document.querySelector('#person-panel input[type="range"]').getBoundingClientRect(); document.elementFromPoint(right - 9, top + 12).click(); });
  await page.see('Still too quiet?');
  await page.key('Escape');
  await page.click('.voice-cards [aria-label="Tom"]');
  await page.see('200%');
  assert.equal(await page.run(() => window.look.text().includes('Still too quiet?')), false);
  await page.key('Escape');
  await allow();
  await heard(4);
  assert.deepEqual(await page.flaws(), []);
});

pageTest('voice channels: only listening, muted by an admin, disconnected, and looking offline', async (t) => {
  const server = await testServer(t, { name: 'Moon Club' });
  const owner = await person('Olga').signIn(t, { link: server.link });
  const { invite, addresses } = await owner.ask('invite.create', {});
  const { channel } = await owner.ask('channel.create', { name: 'Lounge', kind: 'voice' });
  const { channel: stage } = await owner.ask('channel.create', { name: 'Radio', kind: 'voice', rules: { everyone: { yes: [], no: ['speak'] }, roles: [] } });
  const hers = await talkIn(t, server, owner, stage);
  const page = await open(t);
  await joins(page, makeInviteLink({ serverId: server.id, addresses, code: invite.code }));
  await page.click('Radio');
  await inVoice(page);
  await page.see('You can listen here, but not talk.');
  await page.click('You can only listen here');
  await page.see('You can only listen in this channel.', { anywhere: true });
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(hers.heard.size, 0);

  // Into another channel, straight from this one.
  const lounge = await talkIn(t, server, owner, channel);
  await page.click('Lounge');
  await until(() => lounge.heard.get(2) > 5, 'the voice');
  // Someone who clicks around is in the last one, and stays there.
  await page.run(async () => { for (const name of ['Radio', 'Lounge', 'Radio', 'Lounge']) { document.querySelector(`.channel-item[title="${name}"]`).click(); await new Promise((resolve) => setTimeout(resolve, 30)); } });
  await until(() => lounge.heard.get(2) > 5);
  const before = lounge.heard.get(2);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await until(() => lounge.heard.get(2) > before + 20, 'your voice in the last one');
  await inVoice(page);
  await owner.ask('voice.mute', { member: 2, on: true });
  await page.click('Muted for everyone');
  await page.see('You were muted for everyone on this server.', { anywhere: true });
  await owner.ask('voice.mute', { member: 2, on: false });
  await page.until(() => document.querySelector('.voice-tool').ariaLabel === 'Mute', 'the microphone to be on again');
  await owner.ask('voice.disconnect', { member: 2 });
  await page.see('You were disconnected from the voice channel.', { anywhere: true });
  await page.see('Join voice');

  await page.click('#me-bar');
  await page.click('Look offline');
  await page.key('Escape');
  await page.click('Join voice');
  await page.see('everyone on “Moon Club” who can see it also sees you there');
  await page.click('Cancel');
  assert.equal(await page.run(() => document.querySelector('#voice-bar').hidden), true);
  await page.click('Join voice');
  await page.click('Join anyway');
  await inVoice(page);
  // The channel is deleted while you're in it.
  await owner.ask('channel.delete', { channel });
  await page.until(() => document.querySelector('#voice-bar').hidden, 'the end');
});

pageTest('voice settings: another microphone, a test that you can hear, and what is kept', async (t) => {
  const vault = vaultIn(temporaryFolder(t));
  const { page } = await atHome(t, { vault });
  await page.click('Settings');
  await page.click('#tab-voice');
  await page.until(() => document.querySelector('#voice-input').options.length > 2, 'the microphones');
  await page.run(() => { const node = document.querySelector('#voice-input'); node.value = 'Fake Audio Input 2'; node.dispatchEvent(new Event('change')); });
  await page.click('Test');
  await page.until(() => document.querySelector('.voice-meter.on.open'), 'the meter');
  await page.see('What is green is sent.');
  await page.see('This is how you sound.'); // the stand-in types after each sentence, and that isn't speech
  await page.see('As soon as you pause'); // and once more from the start
  await page.click('Stop');
  await page.until(() => !document.querySelector('.voice-meter.on'), 'the end of the test');
  await page.see('Only speech is sent.');
  assert.deepEqual(await page.flaws(), []);
  await page.click('Automatic sensitivity');
  await page.see('Only what is louder than the mark is sent.');
  await page.click('#voice-gate');
  await page.key('ArrowRight');
  await page.click('Take out echo');
  await page.click('Even out my volume');
  await page.run(() => { const node = document.querySelector('#voice-noise'); node.value = 'light'; node.dispatchEvent(new Event('change')); });
  await page.see('Takes out even noise');
  assert.deepEqual(await page.flaws(), []);
  await until(async () => { const { voice } = await vault.open(); return voice.input === 'Fake Audio Input 2' && voice.gate === -44 && !voice.echo && !voice.boost && voice.noise === 'light'; }, 'the file');
  await page.click('Automatic sensitivity');
  await page.see('Only speech is sent.');
  await page.key('Escape');

  // While you talk, the settings show how loud you are without a test.
  await page.run(async () => { const { ask } = await import('/api.mjs'); const id = document.querySelector('.server-list li').dataset.key; await ask('channel/create', { server: id, name: 'Lounge', topic: '', kind: 'voice' }); });
  await page.click('.channel-item[title="Lounge"]');
  await inVoice(page);
  await page.click('Settings');
  await page.click('#tab-voice');
  await page.until(() => document.querySelector('.voice-meter.on.open'), 'the meter while talking');
  await page.until(() => document.querySelector('.voice-meter.on:not(.open)'), 'a pause');
  await page.key('Escape');
  await page.click('.voice-end');
});

pageTest('taking out noise: RNNoise runs beside the page and never in it', async (t) => {
  const { page } = await atHome(t);
  /** Gives pieces of typing to the thread for sound, and tells how loud it takes them and what else it says. */
  const loudness = (wish) => page.run(async (typing, noise) => {
    const thread = new Worker('/sound-worker.mjs', { type: 'module' });
    const [said, heard] = [new MessageChannel(), new MessageChannel()];
    const news = [];
    thread.onmessage = ({ data }) => news.push(data);
    thread.postMessage({ from: said.port2, to: heard.port1 }, [said.port2, heard.port1]);
    thread.postMessage({ gain: 1, gate: null, noise, muted: false, testing: false, watching: true });
    for (let round = 0; round < 400 && news.filter(({ level }) => level !== undefined).length < 100; round++) {
      const at = round % 100 * 960;
      said.port1.postMessage(Float32Array.from(typing.slice(at, at + 960)));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    thread.terminate();
    const levels = news.map(({ level }) => level).filter((level) => level !== undefined).slice(10);
    return { most: Math.max(...levels), failed: news.some(({ noFilter }) => noFilter), sent: news.some(({ speaking }) => speaking) };
  }, [...makeTyping(2)].map((value) => Math.round(value * 1e4) / 1e4), wish);
  const [strong, off] = [await loudness('strong'), await loudness('off')];
  assert.ok(strong.most < -60, `${strong.most}`);
  assert.ok(off.most > -30, `${off.most}`);
  assert.deepEqual([strong.failed, strong.sent, off.failed], [false, false, false]);
  assert.equal(await page.run(() => WebAssembly.compile(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)).then(() => 'runs', () => 'refused')), 'refused');
});

pageTest('voice channels without a microphone: you can listen, and it works as soon as it may', async (t) => {
  const { server, page } = await atHome(t);
  const tom = await friendOn(t, page, 'Tom');
  await page.run(async () => { const { ask } = await import('/api.mjs'); const id = document.querySelector('.server-list li').dataset.key; await ask('channel/create', { server: id, name: 'Lounge', topic: '', kind: 'voice' }); });
  const his = await talkIn(t, server, tom, await channelNamed(tom, 'Lounge'));
  await page.microphone(false);
  await page.click('.channel-item[title="Lounge"]');
  await inVoice(page);
  await page.see('CaelisLux isn’t allowed to use your microphone.', { anywhere: true });
  await until(() => tom.events.findLast(({ kind }) => kind === 'voice').people.some(({ member, muted }) => member === 1 && muted));
  assert.equal(his.heard.size, 0);
  await page.microphone(true);
  await page.click('Your microphone doesn’t work. Try again');
  await until(() => his.heard.get(1) > 5, 'the voice');
});

pageTest('voice channels: whoever leaves while the sound is still starting doesn’t connect any more', async (t) => {
  const { page } = await atHome(t);
  await page.run(async () => {
    const { ask } = await import('/api.mjs');
    await ask('channel/create', { server: document.querySelector('.server-list li').dataset.key, name: 'Lounge', topic: '', kind: 'voice' });
    const { addModule } = AudioWorklet.prototype;
    AudioWorklet.prototype.addModule = async function late(...more) { window.starting = true; await new Promise((resolve) => setTimeout(resolve, 800)); return addModule.apply(this, more); };
    const { postMessage } = Worker.prototype;
    window.lines = [];
    Worker.prototype.postMessage = function send(data, ...more) { if (data?.line) window.lines.push(data.line); return postMessage.call(this, data, ...more); };
  });
  await page.click('.channel-item[title="Lounge"]');
  await page.until(() => window.starting, 'the sound to start');
  await page.run(() => import('/api.mjs').then(({ ask }) => ask('voice/leave')));
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.deepEqual(await page.run(() => window.lines), []); // and the page has no errors, see atHome()
  // The next time, it works.
  await page.click('.channel-item[title="Lounge"]');
  await inVoice(page);
  await page.until(() => window.lines.length === 1, 'the line');
});

// ---- Screens in voice channels ----

const PICTURE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SOURCES = [{ id: 'screen:1:0', name: 'Entire screen', picture: PICTURE, icon: null }, { id: 'window:77:0', name: 'Rocket Game', picture: PICTURE, icon: PICTURE }, { id: 'window:78:0', name: 'Notes about a really long and winding story', picture: PICTURE, icon: null }];
/** The desktop's part, with a list that is made up. What is captured is the page from window-main.mjs. */
const desktopWithScreens = (chosen = []) => ({ background() {}, request() {}, knock() {}, colors() {}, voice() {}, sharing() {}, startup: async () => false, sources: async () => SOURCES, choose: (source, sound) => chosen.push([source, sound]) });
/** The colours in the corners of the picture that is shown, as 'red green blue yellow' when they're right. */
const corners = (page) => page.run(() => {
  const canvas = document.querySelector('.screen-stage canvas');
  if (!canvas) return null;
  const copy = new OffscreenCanvas(100, 100).getContext('2d');
  copy.drawImage(canvas, 0, 0, 100, 100);
  return [[10, 10], [90, 10], [10, 90], [90, 90]].map(([x, y]) => {
    const [r, g, b] = copy.getImageData(x, y, 1, 1).data;
    return r > 170 && g > 140 && b < 110 ? 'yellow' : r > 150 && g < 100 ? 'red' : g > 130 && r < 110 ? 'green' : b > 150 && r < 110 ? 'blue' : `${r}/${g}/${b}`;
  }).join(' ');
});

pageTest('sharing a screen: choosing a window, watching it, and stopping', async (t) => {
  const chosen = [];
  const { server, page } = await atHome(t, { desktop: desktopWithScreens(chosen) });
  const link = await makeLink(page);
  const ina = await friendOn(t, page, 'Ina');
  await page.run(async () => { const { ask } = await import('/api.mjs'); const id = document.querySelector('.server-list li').dataset.key; await ask('channel/create', { server: id, name: 'Lounge', topic: '', kind: 'voice' }); });
  const lounge = await channelNamed(ina, 'Lounge');
  const people = () => ina.events.findLast(({ kind, channel }) => kind === 'voice' && channel === lounge)?.people ?? [];
  const other = await open(t, { names: { name: 'Tom', username: 'tom' } });
  await joins(other, link);
  await page.click('.channel-item[title="Lounge"]');
  await inVoice(page);

  // A tone on the left, at the rate that many speakers have.
  await page.run(() => {
    const real = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getDisplayMedia = async (wish) => {
      window.wished = wish.video;
      window.asked = (window.asked ?? 0) + 1;
      const stream = await real(wish);
      if (!wish.audio) return stream;
      const context = new AudioContext({ sampleRate: 44_100 });
      const out = new MediaStreamAudioDestinationNode(context, { channelCount: 2 });
      const tone = new OscillatorNode(context, { frequency: 440 });
      tone.connect(new GainNode(context, { gain: 0.3 })).connect(new StereoPannerNode(context, { pan: -1 })).connect(out);
      tone.start();
      for (const track of stream.getAudioTracks()) track.stop();
      return new MediaStream([...stream.getVideoTracks(), ...out.stream.getAudioTracks()]);
    };
  });
  await page.click('Share your screen', { within: 'Share your screen' });
  await page.see('Rocket Game');
  await page.see('Your whole screen');
  assert.deepEqual(await page.flaws(), []);
  await page.click('Share');
  await page.see('Choose a window or a screen first.');
  await page.click('Your whole screen');
  await page.see('Everyone who watches sees all that’s on this screen');
  await page.click('Rocket Game');
  await page.see('Only this window is shown');
  const rates = () => page.run(() => [document.querySelector('[aria-label="Frame rate"] [aria-checked="true"]').textContent, document.querySelector('.choice-hint').textContent]);
  assert.deepEqual(await rates(), ['30 FPS', 'good for most things']);
  await page.click('60 FPS');
  assert.deepEqual(await rates(), ['60 FPS', 'good for games']);
  await page.click('15 FPS');
  assert.deepEqual(await rates(), ['15 FPS', 'good for text']);
  await page.click('[for="share-sound"]');
  await page.click('Share');
  await page.see('Nobody is watching yet');
  assert.deepEqual(chosen, [['window:77:0', true]]);
  assert.deepEqual(await page.run(() => window.wished.frameRate), { ideal: 15, max: 15 });
  await page.see('Sharing screen', { anywhere: true });
  await until(() => people().some(({ member, sharing }) => member === 1 && sharing), 'the news of the screen');

  // Your own screen can be large as well. That needs neither the server nor a place in the corner.
  const own = () => page.run(() => {
    const node = document.querySelector('#voice-stage .screen-stage');
    const video = node?.querySelector('video');
    return video && node.checkVisibility() ? [video.videoWidth > 0 && !video.paused, node.getBoundingClientRect().width > 400, node.querySelector('.stage-name').textContent] : null;
  });
  await page.click('.screen-large');
  await until(async () => (await own())?.[0], 'your own picture');
  assert.deepEqual(await own(), [true, true, 'Your screen']);
  assert.equal(await page.run(() => document.querySelectorAll('.screen-card').length), 0);
  assert.equal(people().some(({ watching }) => watching), false);
  assert.deepEqual(await page.flaws(), []);
  await page.click('general');
  await page.gone('Your screen');
  assert.equal(await page.run(() => document.querySelector('#screen-float').hidden), true);
  await page.click('.voice-where');
  await until(async () => (await own())?.[0], 'your own picture again');
  await page.click('Make it small again');
  await page.see('Nobody is watching yet');
  assert.equal(await own(), null);
  await page.click('general');
  await page.click('.voice-people .voice-live'); // and the symbol beside your name, from everywhere
  await until(async () => (await own())?.[0], 'your own picture');
  await page.click('Make it small again');
  await page.click('.screen-preview'); // the picture itself works too
  await until(async () => (await own())?.[0], 'your own picture');
  await page.click('Make it small again');

  // Watching from outside goes into the channel too.
  await other.click('.channel-item[title="Lounge"]', { right: true });
  await other.click('Open the chat only');
  await other.see('Join and watch');
  // The speakers take a while, but the sound of the screen isn't lost.
  await other.run(() => {
    const { addModule } = AudioWorklet.prototype;
    AudioWorklet.prototype.addModule = async function late(...all) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return addModule.apply(this, all);
    };
  });
  await other.run(() => { window.AudioWorkletNode = class extends AudioWorkletNode { constructor(...all) { super(...all); if (all[1] === 'player') window.player = this; } }; });
  await other.click('general');
  await other.click('.voice-people .voice-live[title="Join and watch Mira’s screen"]');
  await inVoice(other);
  await other.until(() => document.querySelector('.screen-stage canvas')?.width > 100, 'the picture');
  await until(async () => await corners(other) === 'red green blue yellow', 'the right colours');
  await page.see('Tom is watching');
  assert.equal(await corners(other), 'red green blue yellow');
  await page.click('.screen-large');
  await page.until(() => document.querySelector('.stage-count')?.title === 'Watching: Tom', 'the one who watches');
  await page.click('Make it small again');
  // The tone of that window is on the left only, and loud enough.
  const loud = () => other.run(async () => {
    const { player } = window;
    if (!player) return [-200, -200];
    if (!window.ears) {
      const sides = new ChannelSplitterNode(player.context, { numberOfOutputs: 2 });
      player.connect(sides);
      window.ears = [0, 1].map((side) => { const ear = new AnalyserNode(player.context, { fftSize: 8192, smoothingTimeConstant: 0 }); sides.connect(ear, side); return ear; });
    }
    return window.ears.map((ear) => { const levels = new Float32Array(ear.frequencyBinCount); ear.getFloatFrequencyData(levels); return Math.max(-200, Math.round(levels[Math.round(440 / (player.context.sampleRate / 8192))])); });
  });
  await until(async () => { const [left, right] = await loud(); return left > -30 && right < left - 30; }, 'the sound on the left'); // it's at -24
  // Its volume begins in the middle, and goes up to twice as loud.
  const slider = () => other.run(() => { const range = document.querySelector('.stage-volume input'); return [range.value, range.max, getComputedStyle(range).getPropertyValue('--part'), document.querySelector('.stage-volume output').textContent]; });
  const turn = (volume) => other.run((value) => { const range = document.querySelector('.stage-volume input'); range.value = value; range.dispatchEvent(new Event('input')); }, volume);
  assert.deepEqual(await slider(), ['100', '200', '0.5', '100%']);
  // On a busy PC, a single measurement can be too low. So it's the loudest of some.
  let usual = -200;
  for (let i = 0; i < 12; i++) {
    usual = Math.max(usual, (await loud())[0]);
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  await turn(200);
  assert.deepEqual(await slider(), ['200', '200', '1', '200%']);
  await until(async () => { const [left] = await loud(); return left > usual + 4 && left < usual + 8; }, 'twice as loud'); // 6 decibels
  await other.run(() => { document.querySelector('.screen-stage').dispatchEvent(new Event('pointermove')); }); // the buttons hide when the mouse rests
  await other.click('.stage-volume input');
  assert.equal((await slider())[0], '100'); // a click into the middle
  await turn(0);
  await until(async () => (await loud())[0] < -60, 'silence');
  await turn(90);
  await until(async () => { const [left] = await loud(); return left > usual - 3 && left < usual + 1; }, 'the sound again');
  // A right click mutes only the screen, and brings back the volume from before.
  const rightClick = async (place, label) => {
    await other.click(place, { right: true });
    await other.see('Mira’s screen');
    assert.deepEqual(await other.run(() => [...document.querySelectorAll('#menu button')].map((node) => node.textContent)), [label]);
    await other.click(label);
  };
  await rightClick('#voice-stage .screen-stage canvas', 'Mute');
  await until(async () => (await loud())[0] < -60, 'silence');
  assert.deepEqual(await slider(), ['0', '200', '0', '0%']);
  await other.until(() => document.querySelector('[aria-label="Unmute this screen"]'), 'the crossed out speaker');
  await rightClick('.voice-people .voice-live', 'Unmute');
  await until(async () => (await loud())[0] > usual - 3, 'the sound again');
  assert.equal((await slider())[3], '90%');
  // The speaker beside the volume does the same, and moving the volume unmutes as well.
  await other.run(() => { document.querySelector('.screen-stage').dispatchEvent(new Event('pointermove')); });
  await other.click('Mute this screen');
  await until(async () => (await loud())[0] < -60, 'silence');
  await turn(90);
  await until(async () => (await loud())[0] > usual - 3, 'the sound again');
  assert.equal((await slider())[3], '90%');
  // On your own screen, it's the sound that you send.
  await page.click('.screen-preview', { right: true });
  await page.see('Stop sending the sound of your PC');
  await page.key('Escape');
  // Whoever is deafened still hears the screen, unless they've chosen otherwise.
  await other.click('.voice-tools [aria-label="Deafen"]');
  await other.until(() => document.querySelector('.voice-tools [aria-label="Undeafen"]'), 'being deafened');
  await new Promise((resolve) => setTimeout(resolve, 600));
  await until(async () => (await loud())[0] > usual - 3, 'the sound of the screen while deafened');
  const chooseDeaf = async () => { await other.click('Settings'); await other.click('#tab-voice'); await other.click('#voice-deafScreens'); await other.key('Escape'); };
  await chooseDeaf();
  await until(async () => (await loud())[0] < -60, 'silence as chosen');
  await chooseDeaf();
  await until(async () => (await loud())[0] > usual - 3, 'the sound while deafened');
  await other.click('.voice-tools [aria-label="Undeafen"]');
  assert.deepEqual(await other.flaws(), []);

  // The sound of the PC can be switched while the screen stays, in the bar and on your own large screen.
  const music = (place) => page.run((where) => { const node = document.querySelector(where); return node.checkVisibility() && [node.title, node.classList.contains('sending')]; }, place);
  const isSaved = async () => (await page.run(() => import('/api.mjs').then((api) => api.ask('voice/settings', {})))).voice.screen.sound;
  const [sends, silent] = [['Stop sending the sound of your PC', true], ['Also send the sound of your PC', false]];
  assert.deepEqual([await music('.voice-music'), await isSaved()], [sends, true]);
  assert.equal(await other.run(() => document.querySelector('.voice-music').checkVisibility()), false); // only whoever shares has it
  await page.click('.voice-music');
  assert.deepEqual(await music('.voice-music'), silent);
  await until(async () => (await loud())[0] < -60, 'silence for the others');
  assert.equal(await corners(other), 'red green blue yellow');
  assert.equal(await isSaved(), false);
  assert.deepEqual(await page.flaws(), []);
  await page.click('.screen-large');
  await page.until(() => document.querySelector('.stage-bar [title="Also send the sound of your PC"]'), 'the same button on your own screen');
  await page.click('.stage-bar [title="Also send the sound of your PC"]');
  await until(async () => (await loud())[0] > usual - 3, 'the sound of the PC again');
  assert.deepEqual(await music('.voice-music'), sends);
  assert.equal(await isSaved(), true);
  assert.equal(await page.run(() => window.asked), 1); // nothing was captured anew
  await page.click('Make it small again');

  // It comes along in a corner, and leads back.
  await other.click('general');
  const isSmall = () => other.until(() => document.querySelector('#screen-float .screen-stage')?.checkVisibility(), 'the small picture');
  await isSmall();
  assert.equal(await corners(other), 'red green blue yellow');
  assert.deepEqual(await other.flaws(), []);

  // It can be moved, but not out of the window. That's no click, so it stays small.
  const lies = () => other.run(() => { const style = getComputedStyle(document.querySelector('#screen-float')); return ['left', 'top', 'width', 'height'].map((name) => Math.round(parseFloat(style[name]))); });
  // What you see follows a moment later.
  const seen = () => other.run(() => { const { left, top } = document.querySelector('#screen-float').getBoundingClientRect(); return [left, top].map(Math.round); });
  const rests = () => other.until(() => !document.querySelector('#screen-float').style.translate, 'the end of its way');
  const [left, top, width, height] = await lies();
  assert.deepEqual([left + width, top + height], [1280 - 22, 800 - 104]);
  const mouse = (type, x, y, buttons) => other.command('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1 });
  const moves = async (x, y, { drop = true, thrown = false } = {}) => {
    await rests();
    const [fromX, fromY] = await lies();
    await mouse('mousePressed', fromX + 60, fromY + 50, 1);
    for (let i = 1; i <= 4; i++) {
      await mouse('mouseMoved', fromX + 60 + x * i / 4, fromY + 50 + y * i / 4, 1);
      if (thrown) await new Promise((resolve) => setTimeout(resolve, 15)); // as fast as a hand, or the browser makes one movement of it
    }
    if (!thrown) await new Promise((resolve) => setTimeout(resolve, 120)); // whoever holds still gets exactly this place
    if (drop) await mouse('mouseReleased', fromX + 60 + x, fromY + 50 + y, 0);
  };
  const saved = async () => (await other.run(() => import('/api.mjs').then((api) => api.ask('voice/settings', {})))).voice.screen.place;
  await moves(-300, -200);
  assert.deepEqual(await lies(), [left - 300, top - 200, width, height]);
  assert.ok((await saved()).x > 0.5);
  await moves(200, 100, { drop: false });
  assert.deepEqual((await lies()).slice(0, 2), [left - 100, top - 100]);
  assert.equal(await other.run(() => document.querySelector('#screen-float').matches('.moving')), true);
  await other.key('Escape'); // changed their mind
  await mouse('mouseReleased', 700, 500, 0);
  assert.deepEqual((await lies()).slice(0, 2), [left - 300, top - 200]);
  // Until here, it was simply where the mouse is, as without animations in Windows. With them, what you see follows softly, and it glides on when it's thrown.
  await other.command('Emulation.setEmulatedMedia', { features: [] });
  await other.run(() => { const node = document.querySelector('#screen-float'); window.ways = []; const look = () => { const { x } = node.getBoundingClientRect(); if (window.ways.at(-1) !== x) window.ways.push(x); window.looking = requestAnimationFrame(look); }; look(); });
  await moves(-120, 0, { thrown: true });
  const [thrown] = await lies();
  assert.ok(thrown < left - 300 - 120 && thrown >= left - 300 - 120 - 181, `${thrown}, from ${left - 300}`);
  await rests();
  assert.deepEqual(await seen(), (await lies()).slice(0, 2));
  assert.ok(await other.run(() => { cancelAnimationFrame(window.looking); return window.ways.length; }) > 8); // in many small steps
  await other.command('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await moves(50, 0, { thrown: true });
  assert.deepEqual([await seen(), (await lies())[0]], [(await lies()).slice(0, 2), thrown + 50]);
  await moves(-3000, -3000);
  assert.deepEqual((await lies()).slice(0, 2), [8, 56]);
  assert.deepEqual(await saved(), { x: 0, y: 0 });
  await moves(3000, 3000);
  assert.deepEqual(await lies(), [1280 - width - 8, 800 - height - 8, width, height]);
  await other.size(900, 640); // it stays in the window, and in its corner
  assert.deepEqual(await lies(), [900 - width - 8, 640 - height - 8, width, height]);
  await other.size(1280, 800);
  await other.run(() => document.querySelector('#screen-float .stage-back').focus());
  await other.key('ArrowLeft');
  await other.key('ArrowUp');
  const place = [1280 - width - 8 - 24, 800 - height - 8 - 24, width, height];
  assert.deepEqual(await lies(), place);
  // A click still leads back, and next time it's at its new place.
  await other.click('#screen-float canvas');
  await other.until(() => document.querySelector('#voice-stage .screen-stage')?.checkVisibility(), 'the large picture');
  await other.click('general');
  await isSmall();
  assert.deepEqual(await lies(), place);
  await other.click('Back to the voice channel');
  await other.until(() => document.querySelector('#voice-stage .screen-stage')?.checkVisibility(), 'the large picture');
  await other.click('general');
  await isSmall();
  await other.click('.voice-people .voice-live[title="Watch Mira’s screen"]');
  await other.until(() => document.querySelector('#voice-stage .screen-stage')?.checkVisibility(), 'the large picture');
  await other.click('Stop watching');
  await other.see('Watch');
  await page.see('Nobody is watching yet');
  await other.click('Mira’s screen, watch');
  await until(async () => await corners(other) === 'red green blue yellow', 'the picture again');
  assert.deepEqual(await slider(), ['90', '200', '0.45', '90%']); // it was kept
  await until(async () => { const [left] = await loud(); return left > usual - 3 && left < usual + 1; }, 'the sound as before');

  // The window is closed.
  await page.endShow();
  await page.see('because that window was closed', { anywhere: true });
  await other.see('Mira has stopped sharing.', { anywhere: true });
  await until(() => people().every(({ sharing, watching }) => !sharing && !watching), 'the end');
  await inVoice(page);

  // Again, and stopping it with the button.
  await page.click('.voice-tools [aria-label="Share your screen"]');
  await page.click('Your whole screen');
  await page.click('Share');
  await page.see('Nobody is watching yet');
  await page.click('Stop');
  await until(() => people().every(({ sharing }) => !sharing), 'the end');
  await inVoice(page);

  // Both share. A click on yours takes the place of the other one, and it goes away when you stop.
  for (const one of [page, other]) {
    await one.click('.voice-tools [aria-label="Share your screen"]');
    if (one === page) await one.click('Your whole screen');
    await one.click('Share');
    await until(() => people().some(({ member, sharing }) => sharing && (member === 1) === (one === page)), 'the screen');
  }
  await page.click('Tom’s screen, watch');
  await until(async () => await corners(page) === 'red green blue yellow', 'his picture');
  await until(() => people().some(({ member, watching }) => member === 1 && watching), 'the news that you watch');
  await page.click('.screen-large');
  await until(async () => (await own())?.[0], 'your own picture');
  await until(() => !people().some(({ member, watching }) => member === 1 && watching), 'the news that you don’t watch any more');
  assert.equal((await page.text(true)).includes('has stopped sharing'), false);
  await page.click('.stage-bar [aria-label="Stop sharing"]');
  await until(() => !people().some(({ member, sharing }) => member === 1 && sharing), 'the end');
  assert.equal(await own(), null);
  await page.see('Watch');
});

pageTest('the sound of your PC while you share: off at first, on a PC without speakers, and in every size of the window', async (t) => {
  const chosen = [];
  const { page } = await atHome(t, { desktop: desktopWithScreens(chosen) });
  await page.run(async () => { const { ask } = await import('/api.mjs'); const id = document.querySelector('.server-list li').dataset.key; await ask('channel/create', { server: id, name: 'Lounge', topic: '', kind: 'voice' }); });
  await page.click('.channel-item[title="Lounge"]');
  await inVoice(page);
  await page.run(() => {
    const real = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
    window.speakers = false;
    navigator.mediaDevices.getDisplayMedia = async (wish) => {
      if (!wish.audio) return real(wish);
      const stream = await real({ video: wish.video });
      if (!window.speakers) {
        for (const track of stream.getTracks()) track.stop();
        throw new DOMException('Could not start audio source', 'NotReadableError');
      }
      const context = new AudioContext();
      const out = new MediaStreamAudioDestinationNode(context, { channelCount: 2 });
      const tone = new OscillatorNode(context, { frequency: 440 });
      tone.connect(out);
      tone.start();
      return new MediaStream([...stream.getVideoTracks(), ...out.stream.getAudioTracks()]);
    };
    // What goes to the part that packs and sends it.
    const Processor = MediaStreamTrackProcessor;
    window.MediaStreamTrackProcessor = class extends Processor { constructor(wish) { super(wish); if (wish.track.kind === 'audio') window.given = wish.track; } };
    window.loudest = async () => {
      const track = window.given.clone();
      const reader = new Processor({ track }).readable.getReader();
      let most = 0;
      for (let i = 0; i < 15; i++) {
        const { value } = await reader.read();
        const samples = new Float32Array(value.numberOfFrames);
        value.copyTo(samples, { planeIndex: 0, format: 'f32-planar' });
        value.close();
        if (i > 4) for (const sample of samples) most = Math.max(most, Math.abs(sample));
      }
      track.stop();
      return most;
    };
  });
  const music = () => page.run(() => { const node = document.querySelector('.voice-music'); return node.checkVisibility() && [node.title, node.disabled]; });
  const share = async ({ withSound }) => {
    await page.click('.voice-tools [aria-label="Share your screen"]');
    await page.click('Rocket Game');
    if (await page.run(() => document.querySelector('#share-sound').checked) !== withSound) await page.click('[for="share-sound"]');
    await page.click('Share');
    await page.see('Nobody is watching yet');
  };
  assert.equal(await music(), false);

  // Without speakers, there's still the picture.
  await share({ withSound: true });
  await page.see('there’s no sound of your PC to send', { anywhere: true });
  assert.deepEqual(chosen, [['window:77:0', true], ['window:77:0', false]]);
  assert.deepEqual(await music(), ['There’s no sound of your PC to send', true]);
  await page.click('Stop');
  await inVoice(page);
  assert.equal(await music(), false);

  // While it's off, there's really nothing: not one sample of it.
  await page.run(() => { window.speakers = true; });
  await share({ withSound: false });
  assert.deepEqual(await music(), ['Also send the sound of your PC', false]);
  assert.equal(await page.run(() => window.loudest()), 0);
  await page.click('.voice-music');
  assert.deepEqual(await music(), ['Stop sending the sound of your PC', false]);
  assert.ok(await page.run(() => window.loudest()) > 0.5);
  await page.click('.voice-music');
  assert.equal(await page.run(() => window.loudest()), 0);

  // One button more in the bar still leaves room for the name, and in a narrow window for the servers.
  const wrong = [];
  for (const [width, app, wish] of [[420, false], [780, true], [1280, true, 220], [1280, true, 300], [1280, true, 480]]) {
    await page.size(width, 760);
    await page.until((wide) => innerWidth === wide, 'the size', width);
    const place = await page.run((inApp, column) => {
      document.body.classList.toggle('desktop-app', inApp);
      document.body.dataset.panel = 'room'; // the list of channels makes way in a narrow window
      if (column) document.documentElement.style.setProperty('--channels-wish', `${column}px`);
      const box = (what) => document.querySelector(what).getBoundingClientRect();
      const buttons = [...document.querySelectorAll('.voice-tools button')].filter((node) => node.checkVisibility()).map((node) => node.getBoundingClientRect());
      const rail = document.querySelector('.rail');
      return { edge: box('#me-panel').right, name: box('.voice-where').width, count: buttons.length, last: Math.max(...buttons.map(({ right }) => right)), top: box('#voice-bar').top, servers: rail.getBoundingClientRect().bottom - parseFloat(getComputedStyle(rail).paddingBottom) };
    }, app, wish);
    if (place.count !== 5) wrong.push(`${width}/${wish}: ${place.count} buttons`);
    if (place.last > place.edge - 8) wrong.push(`${width}/${wish}: the buttons end at ${place.last}, and the bar at ${place.edge}`);
    if (width !== 780 && place.name < 60) wrong.push(`${width}/${wish}: only ${place.name} pixels for the name`);
    if (width === 420 && place.servers < 0) wrong.push('no room for the servers on a phone');
    if (width === 780 && place.servers > place.top) wrong.push(`the servers end at ${place.servers}, and the bar begins at ${place.top}`);
    if (process.env.PICTURES) (await import('node:fs')).writeFileSync(`${process.env.PICTURES}/music-${width}-${wish}.png`, await page.picture());
  }
  assert.deepEqual(wrong, []);
});

pageTest('screens in the hands of those who look after the server: stopping one, who may share, and how much the server sends', async (t) => {
  const { page } = await atHome(t, { desktop: desktopWithScreens() });
  const link = await makeLink(page);
  await page.run(async () => { const { ask } = await import('/api.mjs'); const id = document.querySelector('.server-list li').dataset.key; await ask('channel/create', { server: id, name: 'Lounge', topic: '', kind: 'voice' }); });
  const tom = await open(t, { names: { name: 'Tom', username: 'tom' }, desktop: desktopWithScreens() });
  await joins(tom, link);
  for (const one of [page, tom]) {
    await one.click('.channel-item[title="Lounge"]');
    await inVoice(one);
  }
  const shares = async () => {
    await tom.click('.voice-tools [aria-label="Share your screen"]');
    await tom.click('Rocket Game');
    await tom.click('Share');
    await tom.see('Sharing screen', { anywhere: true });
  };
  const watches = async () => { await until(async () => await corners(page) === 'red green blue yellow', 'the picture'); };
  await shares();
  await page.click('Tom’s screen, watch');
  await watches();
  // While you watch, the others stand below the picture, and all of it fits.
  assert.deepEqual(await page.flaws(), []);
  await page.click('.voice-cards .voice-person[aria-label^="Tom"]', { right: true });
  await page.click('Stop their screen');
  // Both messages go away by themselves.
  await Promise.all([tom.see('Someone who looks after this server has stopped your screen.', { anywhere: true }), page.see('Tom has stopped sharing.', { anywhere: true })]);
  await page.until(() => !document.querySelector('.screen-stage') && !document.querySelector('.screen-card'), 'the people again');
  assert.doesNotMatch(await page.text(), /They’ve stopped sharing/); // it doesn't try to watch a screen that is gone
  await inVoice(tom);
  // Whoever watched is back when it goes on soon.
  await shares();
  await watches();

  // On a busy PC, the picture's line can end before the page hears why. That changes nothing.
  await page.run(() => {
    document.querySelector('#action-error').hidden = true;
    const { read } = ReadableStreamDefaultReader.prototype;
    ReadableStreamDefaultReader.prototype.read = async function late() {
      const found = await read.call(this);
      if (typeof found.value === 'string') await new Promise((resolve) => setTimeout(resolve, 300));
      return found;
    };
  });
  await tom.click('Stop');
  await page.see('Tom has stopped sharing.', { anywhere: true });
  await page.until(() => !document.querySelector('.screen-stage'), 'the people again');
  await shares();
  await watches();

  // How much the server may send.
  await page.click('#server-menu');
  const chosen = (value) => page.until((to) => document.querySelector('#server-upload')?.value === to, 'the limit', value);
  await chosen('');
  await page.run(() => { const node = document.querySelector('#server-upload'); node.value = '20'; node.dispatchEvent(new Event('change')); });
  await chosen('20');
  await page.key('Escape');
  await page.click('#server-menu');
  await chosen('20');
  await page.key('Escape');

  // Without the permission, a screen ends, and nobody can begin a new one.
  await page.click('.channel-item[title="Lounge"]', { right: true });
  await page.click('Edit channel');
  await page.click('Permissions');
  await page.see('Share their screen');
  await page.click('No', { within: 'Share their screen' });
  await page.click('Save');
  await page.until(() => !document.querySelector('.screen-stage'), 'the end');
  await inVoice(tom);
  await tom.until(() => document.querySelector('.voice-tools [aria-label="You can’t share your screen here"]'), 'the button that is off');
});

/** Writes down which sounds are played, because tests are silent. Before the first one is loaded. */
const listenTo = (page) => page.run(() => {
  window.played = [];
  const { fetch } = window;
  window.fetch = async (...all) => {
    const response = await fetch(...all);
    const [, name] = /sound-(\w+)\./.exec(all[0]) ?? [];
    if (name) { const read = response.arrayBuffer.bind(response); response.arrayBuffer = async () => Object.assign(await read(), { sound: name }); }
    return response;
  };
  const { decodeAudioData } = BaseAudioContext.prototype;
  BaseAudioContext.prototype.decodeAudioData = async function decode(bytes) { const { sound } = bytes; return Object.assign(await decodeAudioData.call(this, bytes), { sound }); };
  const { start } = AudioBufferSourceNode.prototype;
  AudioBufferSourceNode.prototype.start = function begin(...all) { window.played.push(this.buffer.sound); return start.apply(this, all); };
});
/** Waits for exactly these. */
async function hears(page, ...names) {
  await page.until((count) => window.played.length >= count, names.join(), names.length);
  assert.deepEqual(await page.run(() => window.played.splice(0)), names);
}
const keysFor = (page) => page.run(() => Object.fromEntries([...document.querySelectorAll('#shortcut-list .setting')].map((node) => [node.querySelector('.setting-name').textContent, node.querySelector('.shortcut-keys').textContent])));
const noteFor = (page, name) => page.run((what) => { const note = [...document.querySelectorAll('#shortcut-list .setting')].find((node) => node.querySelector('.setting-name').textContent === what).querySelector('.shortcut-note'); return note.hidden ? null : note.textContent; }, name);

pageTest('shortcuts in the app: choosing keys, and what they do while you look at something else', async (t) => {
  const told = [];
  const desktop = { ...desktopWithScreens(), recording: (on) => told.push(on), shortcuts: async (keys) => { told.push(keys); return Object.keys(keys).filter((action) => keys[action] === 'F9'); } };
  const { page } = await atHome(t, { desktop });
  await page.run(async () => { const { ask } = await import('/api.mjs'); const id = document.querySelector('.server-list li').dataset.key; await ask('channel/create', { server: id, name: 'Lounge', topic: '', kind: 'voice' }); });
  await page.click('Settings');
  await page.click('Shortcuts');
  await page.see('They also work in a game');
  assert.deepEqual(await keysFor(page), { 'Push to talk': 'Not set', 'Mute or unmute': 'Not set', 'Deafen or undeafen': 'Not set', 'Share or stop sharing your screen': 'Not set', 'Leave the voice channel': 'Not set', 'Open CaelisLux': 'Not set' });
  assert.deepEqual(await page.flaws(), []);

  const mute = 'Mute or unmute';
  await page.click(`${mute}: not set. Change`);
  assert.equal((await keysFor(page))[mute], 'Press the keys…');
  await until(() => told.at(-1) === true);
  await page.key('c', { ctrl: true });
  assert.match(await noteFor(page, mute), /Other programs need these keys/);
  await page.key('Tab');
  assert.match(await noteFor(page, mute), /This key doesn’t work/);
  await page.key('m', { ctrl: true, shift: true });
  await page.until(() => document.querySelector('#shortcut-mute').textContent === 'CtrlShiftM', 'the keys');
  assert.equal(await noteFor(page, mute), null);
  assert.deepEqual(told.slice(-2), [false, { mute: 'Ctrl+Shift+M' }]);

  // The one that opens CaelisLux works all the time, so it can't have keys that you type with.
  await page.click('Open CaelisLux: not set. Change');
  await page.key('m');
  assert.match(await noteFor(page, 'Open CaelisLux'), /Add Ctrl or Alt/);
  await page.key('}', { shift: true });
  assert.match(await noteFor(page, 'Open CaelisLux'), /Take a letter, a digit, the number pad or F1 to F24/);
  await page.key('Escape');

  // Not twice, not what another program has, and Escape changes nothing. The settings stay open.
  const deafen = 'Deafen or undeafen';
  await page.click(`${deafen}: not set. Change`);
  await page.key('m', { ctrl: true, shift: true });
  assert.match(await noteFor(page, deafen), /for “Mute or unmute” already/);
  await page.key('F9');
  await page.see('Windows or another program uses these keys already.');
  assert.equal((await keysFor(page))[deafen], 'Not set');
  await page.click(`${deafen}: not set. Change`);
  await page.key('Escape');
  await page.until(() => !document.querySelector('.shortcut-keys.recording'), 'the end');
  assert.equal(await page.run(() => document.querySelector('#settings-panel').open), true);
  assert.equal(told.at(-1), false);
  // A click somewhere else ends it too.
  await page.click(`${deafen}: not set. Change`);
  await until(() => told.at(-1) === true);
  await page.click('Voice');
  await until(() => told.at(-1) === false);
  await page.click('Shortcuts');
  await page.click(`${deafen}: not set. Change`);
  await page.key('F8');
  await page.see('F8');
  await page.click('Leave the voice channel: not set. Change');
  await page.key('5', { ctrl: true, alt: true });
  await page.until(() => document.querySelectorAll('#shortcut-list kbd').length === 7, 'the third one');
  await page.key('Escape');

  // In a voice channel. Windows tells the app, and you hear what is true now.
  await listenTo(page);
  page.app.useShortcut('mute');
  await page.click('.channel-item[title="Lounge"]');
  await inVoice(page);
  await hears(page, 'join');
  const bar = () => page.run(() => [...document.querySelectorAll('.voice-tools button')].filter((node) => node.checkVisibility()).map((node) => node.title));
  assert.deepEqual(await bar(), ['Mute (Ctrl + Shift + M)', 'Deafen (F8)', 'Share your screen', 'Leave the voice channel (Ctrl + Alt + 5)']);
  page.app.useShortcut('mute');
  await page.until(() => document.querySelector('.voice-tools button').ariaLabel === 'Unmute', 'muted');
  await hears(page, 'muted');
  page.app.useShortcut('mute');
  await page.until(() => document.querySelector('.voice-tools button').ariaLabel === 'Mute', 'not muted');
  await hears(page, 'unmuted');
  page.app.useShortcut('deafen');
  await page.until(() => document.querySelector('.voice-tools button:nth-child(2)').ariaLabel === 'Undeafen', 'deaf');
  await hears(page, 'deafened');
  page.app.useShortcut('deafen');
  await page.until(() => document.querySelector('.voice-tools button:nth-child(2)').ariaLabel === 'Deafen', 'hearing');
  await hears(page, 'undeafened');

  // The one for the screen only opens the window where you choose.
  page.app.useShortcut('share');
  await page.see('Rocket Game');
  assert.equal(await page.run(() => document.querySelector('.voice-state').textContent), 'In voice');
  await page.click('Rocket Game');
  await page.click('Share');
  await page.see('Nobody is watching yet');
  page.app.useShortcut('share');
  await page.gone('Nobody is watching yet');
  page.app.loseShortcuts(['mute']);
  await page.see('Another program uses Ctrl + Shift + M at the moment', { anywhere: true });
  page.app.useShortcut('leave');
  await page.see('Join voice');

  await page.click('Settings');
  await page.click('Shortcuts');
  await page.click('Remove the shortcut for “Mute or unmute”');
  await page.until(() => document.querySelector('#shortcut-mute').textContent === 'Not set', 'nothing');
  assert.deepEqual(told.at(-1), { deafen: 'F8', leave: 'Ctrl+Alt+5' });
});

pageTest('sounds in a voice channel: each thing has its own, for you and for the others', async (t) => {
  const { server, page } = await atHome(t, { desktop: desktopWithScreens() });
  const tom = await friendOn(t, page, 'Tom');
  await loungeFor(page);
  const lounge = await channelNamed(tom, 'Lounge');
  await listenTo(page);
  const first = await talkIn(t, server, tom, lounge);
  await page.see('Tom', { anywhere: true });
  await page.click('.channel-item[title="Lounge"]');
  await inVoice(page);
  await hears(page, 'join'); // Tom's was before you were there
  await new Promise((resolve) => setTimeout(resolve, 350)); // two at once would be one
  first.close();
  await hears(page, 'left');
  const his = await talkIn(t, server, tom, lounge);
  await hears(page, 'join');
  await page.click('Mute');
  await hears(page, 'muted');
  await page.click('Unmute');
  await hears(page, 'unmuted');
  await page.click('Deafen');
  await hears(page, 'deafened');
  await page.until(() => document.querySelector('.voice-cards [aria-label="Mira (you), Muted, Deafened"]'), 'the marks on your card');
  // Talking again means hearing again, and that's what counts more.
  await page.click('Unmute');
  await hears(page, 'undeafened');
  // What he does with his own microphone is only shown.
  await his.ask('state', { muted: true, deaf: false });
  await page.until(() => document.querySelector('.voice-cards [aria-label="Tom, Muted"]'), 'his mark');

  // Screens: his and yours.
  const { session: screen } = await dialServer({ addresses: [`127.0.0.1:${server.port}`], serverId: server.id, app: '0.0.0', screen: await his.ask('screen.share') });
  afterwards(t, () => screen.close());
  await hears(page, 'shared');
  screen.close();
  await hears(page, 'unshared');
  await page.click('Share your screen', { within: 'Share your screen' });
  await page.click('Rocket Game');
  await page.click('Share');
  await page.see('Nobody is watching yet');
  await hears(page, 'shared');
  await page.click('.voice-tools [aria-label="Stop sharing your screen"]');
  await hears(page, 'unshared');

  // "Do not disturb" silences messages, but not what happens where you talk.
  await page.run(async () => { const { ask } = await import('/api.mjs'); await ask('status', { status: 'busy' }); });
  await new Promise((resolve) => setTimeout(resolve, 350));
  await send(tom, 'Are you there?');
  await page.until(() => document.querySelector('.channel-item[title="general"] .unread')?.textContent === '1', 'his message');
  assert.deepEqual(await page.run(() => window.played), []);
  his.close();
  await page.see('You’re the only one here so far.');
  await hears(page, 'left');
  await page.click('Mute');
  await hears(page, 'muted');
  await page.click('.voice-end');
  await hears(page, 'leave');
  // And without sounds, nothing.
  await page.click('Settings');
  await page.click('Joined a voice channel');
  await hears(page, 'join');
  await page.click('[for="sounds-toggle"]');
  await page.key('Escape');
  await page.click('Join voice');
  await inVoice(page);
  await page.click('Unmute');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(await page.run(() => window.played), []);
});

pageTest('shortcuts in a browser: they work in this tab', async (t) => {
  const { page } = await atHome(t);
  await page.run(async () => { const { ask } = await import('/api.mjs'); const id = document.querySelector('.server-list li').dataset.key; await ask('channel/create', { server: id, name: 'Lounge', topic: '', kind: 'voice' }); });
  await page.click('Settings');
  await page.click('Shortcuts');
  await page.see('In a browser, they only work in this tab');
  assert.equal(Object.keys(await keysFor(page)).length, 5); // the browser window can't be opened from here
  await page.click('Mute or unmute: not set. Change');
  await page.key('F8');
  await page.see('F8');
  await page.key('Escape');
  await page.click('.channel-item[title="Lounge"]');
  await inVoice(page);
  await page.key('F8');
  await page.until(() => document.querySelector('.voice-tools button').ariaLabel === 'Unmute', 'muted');
  await page.key('F8');
  await page.until(() => document.querySelector('.voice-tools button').ariaLabel === 'Mute', 'not muted');
});

const loungeFor = async (page) => { await page.run(async () => { const { ask } = await import('/api.mjs'); const id = document.querySelector('.server-list li').dataset.key; await ask('channel/create', { server: id, name: 'Lounge', topic: '', kind: 'voice' }); }); };
/** Whether you can be heard, for longer than the stand-in for a microphone is silent. */
const heardWithin = (page, ms) => page.run((time) => new Promise((done) => {
  const end = performance.now() + time;
  (function look() { if (document.querySelector('.voice-people .speaking')) done(true); else if (performance.now() > end) done(false); else setTimeout(look, 20); })();
}), ms);
const isQuiet = (page) => page.until(() => !document.querySelector('.voice-people .speaking'), 'nothing is sent');

pageTest('push to talk in a browser: only what you say while you hold the key is sent', async (t) => {
  const { page } = await atHome(t);
  await loungeFor(page);
  await page.click('Settings');
  await page.click('Voice');
  await page.see('The others only hear you while you hold a key.');
  await page.click('Choose a key');
  assert.equal(await page.run(() => document.activeElement.id), 'shortcut-talk');
  await page.click('Push to talk: not set. Change');
  assert.match(await noteFor(page, 'Push to talk'), /a button at the side of your mouse/);
  await page.key('Enter');
  assert.match(await noteFor(page, 'Push to talk'), /This key doesn’t work/);
  // A held Space isn't a click on the button that is in front.
  await page.key(' ', { only: 'keyDown' });
  await page.until(() => document.querySelector('#shortcut-talk').textContent === 'Space', 'the key');
  await page.key(' ', { only: 'keyUp' });
  assert.equal((await keysFor(page))['Push to talk'], 'Space');
  // Shift alone and the buttons of a mouse are possible as well.
  for (const [button, name] of [[3, 'Mouse 4'], [1, 'Mouse 3']]) {
    await page.click(await page.run(() => document.querySelector('#shortcut-talk').ariaLabel));
    await page.run((number) => { for (const type of ['mousedown', 'mouseup']) document.querySelector('#shortcut-talk').dispatchEvent(new MouseEvent(type, { button: number, bubbles: true, cancelable: true })); }, button);
    await page.until((label) => document.querySelector('#shortcut-talk').textContent === label, 'the button', name);
  }
  await page.click('Mute or unmute: not set. Change');
  await page.key('F8');
  await page.until(() => document.querySelector('#shortcut-mute').textContent === 'F8', 'the other one');
  await page.click(await page.run(() => document.querySelector('#shortcut-talk').ariaLabel));
  await page.key('F8');
  assert.match(await noteFor(page, 'Push to talk'), /You use this key for “Mute or unmute” already/);
  await page.key('v');
  await page.until(() => document.querySelector('#shortcut-talk').textContent === 'V', 'the key');
  assert.deepEqual(await page.flaws(), []);
  await page.click('Voice');
  await page.see('The others only hear you while you hold V.');
  assert.equal(await page.run(() => document.querySelector('#voice-auto').disabled), true);
  assert.deepEqual(await page.flaws(), []);
  await page.key('Escape');

  await page.click('.channel-item[title="Lounge"]');
  await page.until(() => document.querySelector('.voice-state')?.textContent === 'Hold V to talk', 'the hint');
  assert.equal(await heardWithin(page, 2600), false);
  await page.key('v', { only: 'keyDown' });
  assert.equal(await heardWithin(page, 1500), true);
  await page.key('v', { only: 'keyUp' });
  await isQuiet(page);
  // While you write, a V is only a V.
  await page.click('Chat');
  await page.run(() => document.querySelector('#message-input').focus());
  await page.key('v', { only: 'keyDown' });
  assert.equal(await heardWithin(page, 1300), false);
  await page.key('v', { only: 'keyUp' });
  // The key can't be let go here once the window is in the back.
  await page.run(() => document.activeElement.blur());
  await page.key('v', { only: 'keyDown' });
  assert.equal(await heardWithin(page, 1500), true);
  await page.run(() => window.dispatchEvent(new Event('blur')));
  await isQuiet(page);
  await page.key('v', { only: 'keyUp' });
  // Whoever is muted stays that way.
  await page.key('F8');
  await page.until(() => document.querySelector('.voice-state').textContent === 'In voice', 'muted');
  await page.key('v', { only: 'keyDown' });
  assert.equal(await heardWithin(page, 1300), false);
  await page.key('v', { only: 'keyUp' });
  await page.key('F8');
  // Leaving while the key is down: next time, it has to be pressed again, and then it counts.
  await page.key('v', { only: 'keyDown' });
  assert.equal(await heardWithin(page, 1500), true);
  await page.click('Leave the voice channel');
  await page.see('Join voice');
  await page.click('Join voice');
  await page.until(() => document.querySelector('.voice-state')?.textContent === 'Hold V to talk', 'the hint again');
  assert.equal(await heardWithin(page, 2600), false);
  await page.key('v', { only: 'keyUp' });
  await page.key('v', { only: 'keyDown' });
  assert.equal(await heardWithin(page, 1500), true);
  // Another key while the old one is down.
  await page.click('Settings');
  await page.click('Shortcuts');
  await page.click('Push to talk: V. Change');
  await page.key('F9');
  await page.until(() => document.querySelector('#shortcut-talk').textContent === 'F9', 'the new key');
  await isQuiet(page);
  assert.equal(await heardWithin(page, 2600), false);
  await page.key('v', { only: 'keyUp' });
  await page.key('Escape');

  // Without the key, your voice opens the microphone again.
  await page.click('Settings');
  await page.click('Shortcuts');
  await page.click('Remove the shortcut for “Push to talk”');
  await page.until(() => document.querySelector('.voice-state').textContent === 'In voice', 'the usual way');
  assert.equal(await heardWithin(page, 2600), true);
});

pageTest('push to talk in the app: the key counts in other programs too, and you are told when it stops working', async (t) => {
  const helpers = [];
  const spawn = (file, [code]) => {
    const child = Object.assign(new EventEmitter(), { code, stdin: new EventEmitter(), stdout: new EventEmitter(), kill() { child.killed = true; } });
    helpers.push(child);
    return child;
  };
  const { page } = await atHome(t, { desktop: { ...desktopWithScreens(), recording() {}, shortcuts: async () => [], holder: { executable: 'nothing.exe', spawn, pause: 10 } } });
  await loungeFor(page);
  await page.click('Settings');
  await page.click('Shortcuts');
  await page.click('Push to talk: not set. Change');
  await page.key('ShiftLeft');
  await page.until(() => document.querySelector('#shortcut-talk').textContent === 'Left Shift', 'Shift alone');
  await page.click('Push to talk: Left Shift. Change');
  await page.key('F9');
  await page.until(() => document.querySelector('#shortcut-talk').textContent === 'F9', 'the key');
  await page.key('Escape');
  assert.equal(helpers.length, 0);
  await page.click('.channel-item[title="Lounge"]');
  await page.until(() => document.querySelector('.voice-state')?.textContent === 'Hold F9 to talk', 'the hint');
  await until(() => helpers.length === 1);
  assert.equal(helpers[0].code, '120');
  await page.key('F9', { only: 'keyDown' }); // in the app, only the helper counts
  assert.equal(await heardWithin(page, 1300), false);
  helpers[0].stdout.emit('data', Buffer.from('A'));
  assert.equal(await heardWithin(page, 1500), true);
  helpers[0].stdout.emit('data', Buffer.from('a'));
  await isQuiet(page);
  helpers[0].stdout.emit('data', Buffer.from('A'));
  assert.equal(await heardWithin(page, 1500), true);
  helpers[0].emit('exit', 1);
  await isQuiet(page);
  for (const count of [2, 3]) { await until(() => helpers.length === count); helpers[count - 1].emit('error', new Error('gone')); }
  await page.see('Push to talk stopped working', { anywhere: true });
});

pageTest('shortcuts with keys that you type with: in the app, other programs keep them', async (t) => {
  const helpers = [];
  const spawn = (file, given) => {
    const child = Object.assign(new EventEmitter(), { given, stdin: new EventEmitter(), stdout: new EventEmitter(), kill() { child.killed = true; } });
    helpers.push(child);
    return child;
  };
  const told = [];
  const { page } = await atHome(t, { desktop: { ...desktopWithScreens(), recording() {}, shortcuts: async (keys) => { told.push(keys); return []; }, holder: { executable: 'nothing.exe', spawn, pause: 10 } } });
  await loungeFor(page);
  await page.click('Settings');
  await page.click('Shortcuts');
  await page.click('Mute or unmute: not set. Change');
  await page.key('}', { shift: true });
  await page.until(() => [...document.querySelectorAll('#shortcut-mute kbd')].map((node) => node.textContent).join(' ') === 'Shift }', 'the keys');
  assert.match(await noteFor(page, 'Mute or unmute'), /Other programs still get these keys/);
  assert.deepEqual(told.at(-1), {}); // Windows doesn't take them away
  assert.deepEqual(await page.flaws(), []);
  await page.click('Leave the voice channel: not set. Change');
  await page.key('}', { shift: true });
  assert.match(await noteFor(page, 'Leave the voice channel'), /for “Mute or unmute” already/);
  await page.key('m', { shift: true });
  await page.until(() => document.querySelector('#shortcut-leave').textContent === 'ShiftM', 'the other keys');
  await page.key('Escape');
  assert.equal(helpers.length, 0);
  await page.click('.channel-item[title="Lounge"]');
  await inVoice(page);
  await until(() => helpers.length === 1);
  assert.deepEqual(helpers[0].given, ['Shift+221', 'Shift+77']);
  const press = (which) => helpers[0].stdout.emit('data', Buffer.from(which));
  const muteIs = (label) => page.until((wanted) => document.querySelector('.voice-tools button').ariaLabel === wanted, label, label);
  assert.equal(await page.run(() => document.querySelector('.voice-tools button').title), 'Mute (Shift + })');
  press('A');
  await muteIs('Unmute');
  press('A');
  await muteIs('Mute');
  // In a message, they're only characters.
  await page.click('general');
  await page.click('#message-input');
  await page.key('}', { shift: true, write: true });
  press('A');
  press('B');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(await page.run(() => document.querySelector('#message-input').value), '}');
  await muteIs('Mute');
  await page.run(() => document.activeElement.blur());
  press('B');
  await page.until(() => document.querySelector('#voice-bar').hidden, 'the end');
  assert.equal(helpers[0].killed, true);
});

pageTest('shortcuts with keys that you type with, in a browser', async (t) => {
  const { page } = await atHome(t);
  await loungeFor(page);
  await page.click('Settings');
  await page.click('Shortcuts');
  await page.click('Mute or unmute: not set. Change');
  await page.key('}', { shift: true });
  await page.until(() => document.querySelector('#shortcut-mute').textContent === 'Shift}', 'the keys');
  assert.equal(await noteFor(page, 'Mute or unmute'), null); // here, other programs don't matter
  await page.key('Escape');
  await page.click('.channel-item[title="Lounge"]');
  await inVoice(page);
  await page.key('}', { shift: true });
  await page.until(() => document.querySelector('.voice-tools button').ariaLabel === 'Unmute', 'muted');
  await page.key(']'); // without Shift, it's something else
  await page.click('general');
  await page.click('#message-input');
  await page.key('}', { shift: true, write: true });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(await page.run(() => [document.querySelector('#message-input').value, document.querySelector('.voice-tools button').ariaLabel]), ['}', 'Unmute']);
});

pageTest('details of the connection: a click on the green text shows the ping and what goes over the line', async (t) => {
  const { server, page } = await atHome(t);
  const tom = await friendOn(t, page, 'Tom');
  await loungeFor(page);
  const his = await talkIn(t, server, tom, await channelNamed(tom, 'Lounge'));
  await page.click('.channel-item[title="Lounge"]');
  await inVoice(page);
  await page.until(() => /, ping \d+ ms\. /.test(document.querySelector('.voice-state').title), 'the ping');
  assert.equal(await page.run(() => document.querySelector('.voice-state').dataset.quality), 'good');
  await page.click('In voice. Details of the connection');
  const read = () => page.run(() => ({ heading: document.querySelector('.details-head h3').textContent, ping: document.querySelector('.details-ping').textContent, why: !document.querySelector('.details-why').hidden,
    ...Object.fromEntries([...document.querySelectorAll('.details-list > div:not([hidden])')].map((row) => [row.firstChild.textContent, row.lastChild.textContent])) }));
  await page.until(() => /^\d+ kbit\/s$/.test([...document.querySelectorAll('.details-list > div')].find((row) => row.firstChild.textContent === 'You receive').lastChild.textContent), 'how much is received');
  const { ping, 'You send': sent, 'You receive': got, ...rest } = await read();
  assert.match(ping, /^\d+ ms$/);
  assert.match(sent, /^\d+ kbit\/s$/);
  assert.equal(got, '0 kbit/s');
  assert.deepEqual(rest, { heading: 'Good connection', why: false, 'Connected for': 'Less than a minute', 'Gaps in what you hear': 'None', 'The server is': 'In your own network', Encryption: 'TLS 1.3, up to the server' });
  assert.deepEqual(await page.flaws(), []);
  // The graph has the pings, and pointing at it names one.
  await page.until(() => /L/.test(document.querySelector('.details-line').getAttribute('d')), 'a line');
  await page.run(() => { const graph = document.querySelector('.details-graph'); graph.dispatchEvent(new PointerEvent('pointermove', { clientX: graph.getBoundingClientRect().right, bubbles: true })); });
  assert.match(await page.run(() => document.querySelector('.details-pointed').textContent), /^\d+ ms, (now|\d+ seconds ago)$/);

  // Tom's line is bad: three times, he's gone in the middle of a word and then goes on.
  await until(() => his.last, 'your voice');
  const word = () => { for (let i = 0; i < 12; i++) his.sendSound(packVoice(0, Uint8Array.of(SOUND, ...his.last)).subarray(4)); };
  word();
  for (let round = 1; round <= 3; round++) {
    await ring(page, 'Tom');
    await ring(page, 'Tom', false);
    word();
    await page.until((count) => document.querySelector('.details-list').textContent.includes(`${count} in 2 minutes`), 'the gap', round);
  }
  await page.see('Uneven connection', { anywhere: true });
  assert.equal((await read()).why, true);
  await page.until(() => /You receive[1-9]\d* kbit/.test(document.querySelector('.details-list').textContent), 'what was received');
  assert.equal(await page.run(() => document.querySelector('.voice-state').dataset.quality), 'fair');
  assert.deepEqual(await page.flaws(), []);

  // It closes with a second click, with Escape, and when the talk is over. The channel's name still leads to the channel.
  const isOpen = () => page.run(() => document.querySelector('#voice-details').matches(':popover-open'));
  await page.click('.voice-state', { anywhere: true });
  assert.equal(await isOpen(), false);
  await page.click('.voice-state');
  assert.equal(await isOpen(), true);
  await page.key('Escape');
  assert.equal(await isOpen(), false);
  await page.click('general');
  await page.click('.voice-where');
  await page.until(() => document.querySelector('#channel-name').textContent === 'Lounge', 'the channel');
  await page.click('.voice-state');
  page.app.leaveVoice();
  await page.until(() => !document.querySelector('#voice-details').matches(':popover-open'), 'the end');
});
