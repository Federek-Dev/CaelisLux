import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { after, before } from 'node:test';
import { createApp } from '../../app/server.mjs';
import { FAST, createFakeTorNetwork, testTor } from './friends.mjs';
import { NO_WINDOW, startWindows } from './window.mjs';
import { afterwards, temporaryFolder, testServer } from './world.mjs';

/** Two friends with a page each, in invisible windows with stand-ins for Tor and the microphone. */

let windows = null;
before(async () => { if (!NO_WINDOW) windows = await startWindows(); });
after(() => windows?.close());
const TIMES = { ring: 20_000, forget: 25_000, enter: 10_000, ping: 1500, calm: 60_000 };
export const picture = async (page, name) => { if (process.env.PICS) writeFileSync(`${process.env.PICS}/${name}.png`, await page.picture()); };

/** Runs something of the page's own way to the local part. */
export const ask = (page, action, data = {}) => page.run((name, more) => import('/api.mjs').then((api) => api.ask(name, more)), action, data);
/** Someone with a page, who remembers which sounds were played. */
export async function open(t, network, name, { links = [], size, color = '#c2559a', design = 'aurora', bio = '', desktop = {}, outside = false, ...options } = {}) {
  const called = [];
  const app = await createApp({ version: '1.2.3', downloads: temporaryFolder(t), desktop: { background() {}, colors() {}, startup: async () => false, call: (on) => called.push(on), ...desktop }, ...options,
    friends: { folder: temporaryFolder(t), tor: await testTor(t, { network }), times: FAST, callTimes: TIMES, ...outside && { peeks: { outside: () => true } }, publishing: { publishTimeoutMs: 3000, settleMs: 200 } } });
  afterwards(t, () => app.close());
  await app.opened;
  const page = await windows.open(app.origin, size);
  afterwards(t, async () => { await page.close(); assert.deepEqual(page.errors, []); });
  await page.run(() => {
    window.heard = [];
    const { start } = AudioBufferSourceNode.prototype;
    AudioBufferSourceNode.prototype.start = function begin(...more) { window.heard.push([this.loop, Math.round(this.buffer.duration * 100) / 100]); return start.apply(this, more); };
    const { stop } = AudioScheduledSourceNode.prototype;
    AudioScheduledSourceNode.prototype.stop = function end(...more) { if (this.loop) window.heard.push('silence'); return stop.apply(this, more); };
  });
  await ask(page, 'profile', { name, username: name.toLowerCase(), color, design, bio });
  for (const link of links) await ask(page, 'join', { link });
  return Object.assign(page, { app, called, heard: () => page.run(() => window.heard.splice(0)) });
}
export const befriend = async (maker, guest) => {
  await ask(maker, 'friend/code');
  await maker.run(() => { window.code = null; });
  await maker.click('#friends-button');
  await maker.click('#add-friend');
  await maker.see('Copy code');
  const text = await maker.run(() => document.querySelector('.friend-code').value || document.querySelector('.friend-code').textContent);
  await ask(guest, 'friend/add', { code: text });
  await maker.gone('Copy code');
  for (const page of [maker, guest]) {
    await page.click('#friends-button');
    await page.until(() => document.querySelector('.friend-item.online'), 'the friend');
    await page.click('.friend-item');
    await page.until(() => !document.querySelector('#call-button').hidden && !document.querySelector('#call-button').classList.contains('faint'), 'the call button');
  }
};
/** Two friends who look at their chat. */
export async function pair(t, options = {}) {
  const network = createFakeTorNetwork();
  const server = await testServer(t, { name: 'Moon Club', ...options.server });
  const mira = await open(t, network, 'Mira', { links: [server.link], ...options.mira });
  const { link } = await ask(mira, 'invite', { server: server.id, uses: null, days: null });
  const tom = await open(t, network, 'Tom', { links: options.apart ? [] : [link], color: '#3f6fd8', design: 'stars', ...options.tom });
  await befriend(mira, tom);
  return { network, server, link, mira, tom };
}
