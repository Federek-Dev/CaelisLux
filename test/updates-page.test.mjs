import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { createApp } from '../app/server.mjs';
import { createVault } from '../app/lib/vault.mjs';
import { fakeReleases } from './helpers/releases.mjs';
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
