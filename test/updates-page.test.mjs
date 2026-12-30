import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { createApp } from '../app/server.mjs';
import { createVault } from '../app/lib/vault.mjs';
import { startEditor } from '../tools/news.mjs';
import { fakeReleases } from './helpers/releases.mjs';
import { WHATS_NEW } from '../app/public/whats-new.mjs';
import { NO_WINDOW, startWindows } from './helpers/window.mjs';
import { afterwards, temporaryFolder, until } from './helpers/world.mjs';

// Updates as someone sees them, in a real (but invisible) window. GitHub and the setup file are stand-ins.

let windows = null;
before(async () => { if (!NO_WINDOW) windows = await startWindows(); });
after(() => windows?.close());
const pageTest = (name, work) => test(name, { skip: NO_WINDOW }, work);
const picture = async (page, name) => { if (process.env.PICS) writeFileSync(`${process.env.PICS}/${name}.png`, await page.picture()); };
const desktop = { background() {}, colors() {}, startup: async () => false };

/** The installed app 1.2.3. `slow`: the setup file comes in two halves, and more() lets the second one through. */
async function installed(t, { slow = false, vault = createVault(), first = 60_000, ...release } = {}) {
  const github = fakeReleases(release);
  const started = [];
  let more = () => {};
  if (slow) {
    const waits = new Promise((resolve) => { more = resolve; });
    github.files.set(github.file, () => new Response(new ReadableStream({ async start(to) { to.enqueue(github.setup.subarray(0, 8)); await waits; to.enqueue(github.setup.subarray(8)); to.close(); } })));
  }
  const app = await createApp({ version: '1.2.3', downloads: temporaryFolder(t), desktop, vault,
    updates: { folder: temporaryFolder(t), keys: github.keys, fetchFn: github.fetchFn, times: { first, show: 0 }, run: async (file, { again }) => { started.push(again); return { ended: new Promise(() => {}) }; } } });
  afterwards(t, () => app.close());
  await app.opened;
  const page = await windows.open(app.origin, { width: 1280, height: 800 });
  afterwards(t, async () => { await page.close(); assert.deepEqual(page.errors, []); });
  return { app, page, github, started, more: () => more() };
}
const openUpdates = async (page) => { await page.click('#settings-button'); await page.click('#tab-updates'); };

pageTest('a newer version: the card in the corner, the download, and the restart', async (t) => {
  const { page, started, more } = await installed(t, { slow: true, first: 50 });
  await page.see('CaelisLux 1.2.4 is here');
  await picture(page, 'update-found');
  assert.equal(await page.run(() => document.querySelector('#notices-button').title || document.querySelector('#notices-button').getAttribute('aria-label')).then((text) => /warning/i.test(text ?? '')), false, 'an update isn’t a warning');
  await page.click('Update now');
  await page.see('Downloading… 50 %');
  await picture(page, 'update-loading');
  assert.deepEqual(started, []);
  more();
  await page.see('CaelisLux closes in a moment');
  await until(() => started.length > 0);
  assert.deepEqual(started, [true]);
});

pageTest('the settings: what is new, looking now, and updating automatically', async (t) => {
  const vault = createVault();
  const { app, page, github, started } = await installed(t, { vault });
  await openUpdates(page);
  await page.see('CaelisLux 1.2.3');
  await page.see('It hasn’t looked for a newer version yet.');
  const toggles = () => page.run(() => ['updates', 'autoUpdate'].map((name) => { const { checked, disabled } = document.querySelector(`#${name}-toggle`); return [checked, disabled]; }));
  assert.deepEqual(await toggles(), [[true, false], [false, false]], 'it asks first');
  const list = github.files.get(github.list);
  github.files.delete(github.list);
  await page.click('Look now');
  await page.see('GitHub has no list of versions');
  github.files.set(github.list, list);
  await page.click('Look now');
  await page.see('CaelisLux 1.2.4 is here.');
  await picture(page, 'update-settings');
  assert.deepEqual(github.asked.filter((address) => address === github.file), [], 'nothing is downloaded yet');
  await page.click('#autoUpdate-toggle');
  await page.see('CaelisLux 1.2.4 is ready.');
  await page.see('Restart now');
  assert.deepEqual(started, []);
  await page.click('#updates-toggle');
  await until(async () => (await toggles())[1][1]);
  await until(async () => { const { updates, autoUpdate } = await vault.open(); return updates === false && autoUpdate === true; });
  await page.click('#updates-toggle');
  await until(async () => (await vault.open()).updates === true);
  // Quitting installs it, and CaelisLux stays closed.
  await app.close();
  await app.finishUpdate();
  assert.deepEqual(started, [false]);
});

const DAY = 24 * 60 * 60 * 1000;
const YESTERDAY = Date.now() - DAY;
const message = (id, more = {}) => ({ id: YESTERDAY + id, kind: 'news', title: `Message ${id}`, text: 'Hello!', until: Date.now() + DAY, ...more });
/** An account that has been used with an older version. */
async function usedVault(news) {
  const vault = createVault();
  const app = await createApp({ version: '1.0.0', vault });
  await app.opened;
  await app.close();
  const account = await vault.open();
  await vault.save({ ...account, news });
  return vault;
}

pageTest('what is new after an update is shown once, and never to someone new', async (t) => {
  const vault = await usedVault(undefined); // 1.0.0 doesn't write it down
  const { page } = await installed(t, { app: '1.2.3', vault });
  await page.until(() => document.querySelector('#news-panel').open, 'the window');
  assert.equal(await page.run(() => document.querySelector('#splash').hidden), true, 'after the animation at the start');
  for (const { lead } of WHATS_NEW) await page.see(lead); // everything since 1.0.0
  assert.deepEqual(await page.run(() => [...document.querySelector('.news-heading').children].map((node) => node.textContent)), ['What’s new', 'CaelisLux 1.2.3']);
  await page.see('All versions');
  await picture(page, 'news-update');
  assert.deepEqual(await page.flaws(), []);
  for (const [width, height] of [[780, 620], [420, 640]]) {
    await page.size(width, height);
    assert.deepEqual(await page.flaws(), []);
    await picture(page, `news-update-${width}`);
  }
  await page.size(1280, 800);
  assert.equal(typeof (await vault.open()).news?.version, 'undefined', 'not before it’s closed');
  await page.click('Got it');
  await until(async () => (await vault.open()).news?.version === '1.2.3');
  assert.equal(await page.run(() => document.querySelector('#news-panel').open), false);
  await page.run(() => location.reload());
  await page.see('Make yourself at home.');
  assert.equal(await page.run(() => document.querySelector('#news-panel').open), false);
  await openUpdates(page);
  await page.click('#news-versions');
  await page.see(WHATS_NEW[0].lead);
  await page.key('Escape');
  assert.deepEqual(await page.run(() => ['#news-panel', '#settings-panel'].map((id) => document.querySelector(id).open)), [false, true]);
  const { page: fresh } = await installed(t);
  await fresh.see('Make yourself at home.');
  assert.equal(await fresh.run(() => document.querySelector('#news-panel').open), false);
});

pageTest('messages to everyone wait in the corner, and an important one opens by itself', async (t) => {
  const text = '# A big evening\nOn **Saturday** at *8 pm* we ==play together==. ~~Friday~~\n\n1. Open `Friends`\n2. Read [the page](https://example.org/a_b)\n\n> Bring a friend\n> or two\n\n---\n- <img src=x onerror=alert(1)>\n- 2 * 3 * 4 = 24 \\*really\\*\n- [bad](javascript:alert(1)) https://example.org/x==y==.';
  const seen = { version: '1.2.3', message: message(0).id };
  const vault = await usedVault(seen);
  const { page, github } = await installed(t, { app: '1.2.3', vault, first: 50, news: [message(3, { kind: 'party', title: 'Game night on Saturday', text }), message(2), message(-5, { title: 'An old one' }), { id: 'x' }] });
  await page.see('Message 2');
  await page.see('A message from the people who make CaelisLux.');
  await picture(page, 'news-card');
  assert.equal(await page.run(() => document.querySelectorAll('#notices > li').length), 1, 'one after the other');
  await page.click('Read it');
  await page.see('Hello!');
  await page.click('Got it');
  await page.see('Game night on Saturday');
  await until(async () => (await vault.open()).news.message === message(2).id);
  await page.click('Read it');
  await page.see('A big evening');
  await picture(page, 'news-party');
  assert.deepEqual(await page.flaws(), []);
  assert.deepEqual(await page.run(() => { const node = document.querySelector('.rich-text'); return [[...node.children].map(({ tagName }) => tagName).join(' '), ...['strong', 'em', 'mark', 's', 'code', 'ol', 'blockquote', 'ul'].map((name) => node.querySelector(name).textContent), node.querySelectorAll('img, script').length]; }),
    ['H3 P OL BLOCKQUOTE HR UL', 'Saturday', '8 pm', 'play together', 'Friday', 'Friends', 'Open FriendsRead the page', 'Bring a friendor two', '<img src=x onerror=alert(1)>2 * 3 * 4 = 24 *really*[bad](javascript:alert(1)) https://example.org/x==y==.', 0]);
  assert.deepEqual(await page.run(() => [...document.querySelectorAll('.rich-text a')].map((link) => [link.textContent, link.title, link.hasAttribute('href')])), [['the page', 'https://example.org/a_b', false], ['https://example.org/x==y==', 'https://example.org/x==y==', false]]);
  await page.click('.rich-text ol a'); // the question comes first, like in messages
  await page.see('example.org/a_b');
  await page.key('Escape');
  await page.click('Got it');
  await until(async () => (await page.run(() => document.querySelectorAll('#notices > li').length)) === 0);
  await openUpdates(page);
  await page.see('Game night on Saturday');
  // Later, one that people should read soon.
  github.files.set(github.list, github.signed({ ...github.makeList(), news: [message(9, { kind: 'warning', title: 'Please update this week', text: 'It’s important.' })] }));
  await page.click('Look now');
  await page.see('Please update this week');
  assert.equal(await page.run(() => document.querySelector('#news-panel').open), false, 'not over another window');
  await page.click('#news-last');
  await page.see('It’s important.');
  await picture(page, 'news-warning');
  await page.click('Got it');
  await page.key('Escape');
  github.files.set(github.list, github.signed({ ...github.makeList(), news: [message(12, { kind: 'warning', title: 'One more thing' })] }));
  await page.run(async () => { await (await import('/api.mjs')).ask('update/look'); });
  await page.until(() => document.querySelector('#news-panel').open, 'the window by itself');
  await page.see('One more thing');
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.ok(await page.run(() => document.querySelector('#news-panel .news-title')), 'it stays');
  await page.key('Escape');
  await until(async () => (await vault.open()).news.message === message(12).id);
});

pageTest('someone new doesn’t get what was sent before', async (t) => {
  const { page } = await installed(t, { app: '1.2.3', news: [message(1, { kind: 'warning' })] });
  await openUpdates(page);
  await page.click('Look now');
  await page.see('You have the newest version.');
  await page.see('Message 1'); // they can still read it
  await page.key('Escape');
  assert.deepEqual(await page.run(() => [document.querySelector('#news-panel').open, document.querySelectorAll('#notices > li').length]), [false, 0]);
});

pageTest('writing a message to everyone, with the window as everyone will see it', async (t) => {
  const kept = [];
  const out = message(1, { title: 'An earlier one' });
  const editor = await startEditor({ news: [out], version: '1.0.1', draft: { kind: 'party', title: 'Half', text: '', days: 7 }, keep: (draft) => kept.push(draft) });
  t.after(() => editor.close());
  const { origin } = new URL(editor.url);
  for (const [address, options, status] of [['/state', {}, 403], ['/state', { headers: { 'X-Key': 'x' } }, 403], ['/news.mjs', {}, 404], ['/../package.json', {}, 404], ['/', {}, 200]]) assert.equal((await fetch(origin + address, options)).status, status, address);
  const page = await windows.open(editor.url, { width: 1280, height: 900 });
  afterwards(t, async () => { await page.close(); assert.deepEqual(page.errors, []); });
  await page.until(() => document.querySelector('.news-card'), 'the preview');
  assert.deepEqual(await page.run(() => [document.querySelector('#title').value, document.querySelector('.news-card').dataset.kind, document.querySelector('#days').value]), ['Half', 'party', '7']);
  await page.click('Send to everyone');
  await page.see('The message is empty.');
  await page.type('#title', 'Game night on Saturday');
  await page.type('#text', 'We play together.');
  await page.run(() => { const text = document.querySelector('#text'); text.focus(); text.setSelectionRange(3, 7); });
  await page.click('B');
  await page.run(() => { const text = document.querySelector('#text'); text.setSelectionRange(text.value.length, text.value.length); });
  await page.click('Line');
  await page.click('• List');
  await page.until(() => document.querySelector('#text').value === 'We **play** together.\n---\n- ', 'the signs');
  assert.equal(await page.run(() => document.querySelector('#result').textContent), '', 'the old error is gone');
  assert.deepEqual(await page.run(() => [document.querySelector('.news-title').textContent, document.querySelector('.rich-text strong').textContent, document.querySelectorAll('.rich-text hr').length]), ['Game night on Saturday', 'play', 1]);
  assert.deepEqual(await page.flaws(), []);
  await picture(page, 'news-editor');
  await until(() => kept.at(-1)?.text.endsWith('- '));
  await page.click('Send to everyone');
  await page.see('type your password in the black window');
  assert.deepEqual(await editor.chosen(), { send: { kind: 'party', title: 'Game night on Saturday', text: 'We **play** together.\n---\n- ', days: 7 } });
  editor.tell({ problem: 'This password is wrong.' });
  await page.see('This password is wrong.');
  assert.equal(await page.run(() => document.querySelector('#title').value), 'Game night on Saturday', 'nothing is lost');
  await page.click('Send to everyone');
  await editor.chosen();
  editor.tell({ done: 'It’s on its way.', news: [message(5, { title: 'Game night' }), out] });
  await page.see('It’s on its way.');
  await page.see('Game night (until');
  await page.click('#sent-list li:last-child button');
  assert.deepEqual(await editor.chosen(), { remove: out.id });
  editor.tell({ done: 'It’s taken back.', news: [] });
  await page.see('It’s taken back.');
  assert.equal(await page.run(() => document.querySelector('#sent').hidden), true);
});

pageTest('without a newer version, and where there are no updates at all', async (t) => {
  const { page } = await installed(t, { app: '1.2.3' });
  await openUpdates(page);
  await page.click('Look now');
  await page.see('You have the newest version.');
  const app = await createApp({ version: '1.2.3', downloads: temporaryFolder(t), desktop });
  afterwards(t, () => app.close());
  await app.opened;
  const other = await windows.open(app.origin);
  afterwards(t, async () => { await other.close(); assert.deepEqual(other.errors, []); });
  await other.click('#settings-button');
  assert.equal(await other.run(() => document.querySelector('#tab-updates').hidden), true);
  assert.match(await other.run(() => import('/api.mjs').then(({ ask }) => ask('update/look')).catch(({ message }) => message)), /can’t update itself/);
});
