import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { makeInviteLink, parseInviteLink } from '../shared/link.mjs';
import { ask, open, pair, picture, befriend } from './helpers/two-pages.mjs';
import { createFakeTorNetwork } from './helpers/friends.mjs';
import { NO_WINDOW } from './helpers/window.mjs';
import { HOSTING_PORTS, temporaryFolder, testServer } from './helpers/world.mjs';

/** Invite links in messages, and servers only for calls, with the mouse. */

const pageTest = (name, work) => test(name, { skip: NO_WINDOW }, work);
/** The cards in the open chat: [kind, name, detail, until, button]. */
const cards = (page) => page.until(() => document.querySelector('.invite-card'), 'the card').then(() => page.run(() => [...document.querySelectorAll('.invite-card')].map((node) => ['kind', 'name', 'detail', 'until'].map((part) => node.querySelector(`.invite-${part}`).textContent)
  .concat(window.look.isVisible(node.querySelector('.button')) ? node.querySelector('.button').textContent : null))));
const words = (page) => page.run(() => [...document.querySelectorAll('.message')].filter((node) => window.look.isVisible(node.querySelector('.message-text'))).map((node) => node.querySelector('.message-words').textContent));
const write = async (page, text) => { await page.type('#message-input', text); await page.key('Enter'); };
const rail = (page) => page.run(() => [...document.querySelectorAll('#server-list .server-label')].map((node) => node.textContent));
const tabs = (page) => page.run(() => [...document.querySelectorAll('#server-tabs [role="tab"]')].filter((node) => !node.hidden).map((node) => window.look.nameOf(node)));
const LEADS_NOWHERE = '192.0.2.1:47480'; // an address that nobody can have

pageTest('an invite goes to a friend with one click, is a card there, and joining comes after a question', async (t) => {
  const { server, mira, tom } = await pair(t, { apart: true, server: { addresses: [LEADS_NOWHERE] } });
  await mira.click('#server-list .server-button');
  await mira.click('#invite-button');
  await mira.click('Make a link');
  await mira.see('Send it to a friend');
  await picture(mira, 'invite-dialog');
  await mira.click('Send it to Tom');
  await mira.see('Sent to Tom');
  const link = await mira.run(() => document.querySelector('.invite-link').value);
  await mira.key('Escape');

  await tom.see('Invite to a server');
  const [[kind, name, detail, until, label]] = await cards(tom);
  assert.deepEqual([kind, name, detail, label], ['Invite to a server', 'Moon Club', 'Join to see its channels.', 'Join']);
  assert.match(until, /^Works until .*\d/);
  assert.equal((await tom.text(true)).includes('caelislux://'), false);
  assert.deepEqual(await words(tom), []); // the card is the whole message
  await picture(tom, 'invite-card');
  await tom.click('Join Moon Club');
  await tom.see('Join “Moon Club”?');
  const asked = await tom.text();
  for (const part of [...parseInviteLink(link).addresses, 'You join as Tom (@tom)', 'your IP address', 'Your private chats go through Tor, but servers are reached directly.']) assert.ok(asked.includes(part), part);
  assert.deepEqual(await tom.run(() => window.look.flaws()), []);
  await picture(tom, 'invite-question');
  await mira.click('#server-list .server-button');
  assert.equal(await mira.run(() => document.querySelectorAll('.member').length), 1); // nobody was asked yet
  await tom.click('Cancel');
  assert.deepEqual(await rail(tom), []);
  await tom.click('Join Moon Club');
  await tom.click('Join');
  await tom.until(() => document.querySelector('#server-name').textContent === 'Moon Club', 'the server');
  assert.deepEqual(await rail(tom), ['Moon Club']);
  await tom.click('#friends-button');
  assert.deepEqual((await cards(tom))[0].slice(2), ['You’re on this server.', '', 'Open']);
  await tom.click('Open Moon Club');
  assert.equal(await tom.run(() => document.querySelector('#server-name').textContent), 'Moon Club');
  // The one who sent it sees the same card.
  await mira.click('#friends-button');
  assert.deepEqual((await cards(mira))[0].slice(1), ['Moon Club', 'You’re on this server.', '', 'Open']);
  await server.close();
  await tom.click('#friends-button');
  await tom.see('You’re on this server, but it isn’t there right now.');
  await tom.click('Try this link for Moon Club');
  await tom.see('Try this link for “Moon Club”?');
  await tom.click('Cancel');
});

pageTest('the card says how many people are on a server, and the server doesn’t learn who asks', async (t) => {
  const { server, link, mira, tom } = await pair(t, { apart: true, tom: { outside: true } });
  const ina = await open(t, createFakeTorNetwork(), 'Ina', { links: [link] });
  await ina.click('#server-list .server-button');
  await write(mira, link);
  await tom.see('2 online');
  const people = (page) => page.run(() => [...document.querySelectorAll('.invite-people')].filter(window.look.isVisible).map((node) => [...node.children].map((part) => part.textContent)));
  assert.deepEqual([await people(tom), (await cards(tom))[0][2]], [[['2 online', '2 members']], '']);
  await picture(tom, 'invite-people');
  assert.deepEqual(await people(mira), [['2 online', '2 members']]); // Mira's app knows it by itself
  await ask(ina, 'status', { status: 'hidden' });
  await mira.see('1 online');
  assert.deepEqual(await people(mira), [['1 online', '2 members']]);
  // An invite that was taken back says so before anyone tries it.
  const { link: other, id } = await ask(mira, 'invite', { server: server.id, uses: null, days: 7 });
  await ask(mira, 'invite/revoke', { server: server.id, invite: id });
  await write(mira, other);
  await tom.see('This invite doesn’t work any more. Ask for a new one.');
  assert.equal((await cards(tom))[1][4], null);
  assert.deepEqual(await tom.run(() => window.look.flaws()), []);
});

pageTest('invites among other words, in quotes, in the search and in menus', async (t) => {
  const { link, mira, tom } = await pair(t, { apart: true });
  const about = (more) => makeInviteLink({ ...parseInviteLink(link), about: more });
  const [old, second] = [about({ name: 'Old Club', expires: Date.now() - 1000 }), about({ name: 'Second Club' })];
  const bare = makeInviteLink({ ...parseInviteLink(link), about: null });
  await write(mira, `Come here: ${link}`);
  await write(mira, `Take ${old} or ${second}, please. And https://example.org`);
  await write(mira, bare);
  await tom.until(() => document.querySelectorAll('.invite-card').length === 4, 'the cards');
  assert.deepEqual(await words(tom), ['Come here:', 'Take Invite to “Old Club” or Invite to “Second Club”, please. And https://example.org']);
  const shown = await cards(tom);
  assert.deepEqual(shown.map(([, name, , , label]) => [name, label]), [['Moon Club', 'Join'], ['Old Club', null], ['Second Club', 'Join'], ['A CaelisLux server', 'Join']]);
  assert.equal(shown[1][2], 'This invite has expired. Ask for a new one.');
  assert.deepEqual(await tom.run(() => window.look.flaws()), []);
  await picture(tom, 'invite-more');
  await picture(mira, 'invite-more-own');
  // A message that is only an invite: its menu copies the link.
  await tom.click('.message:last-child .invite-card', { right: true });
  await tom.click('Copy invite link');
  assert.equal(await tom.run(() => window.copied), bare);
  await tom.click('.message:last-child .invite-card', { right: true });
  await tom.click('Reply');
  assert.equal(await tom.run(() => document.querySelector('#reply-text').textContent), 'Invite to a server');
  await write(tom, 'Which one is this?');
  await mira.see('Which one is this?');
  assert.equal(await mira.run(() => document.querySelector('.quote-text').textContent), 'Invite to a server');
  await tom.click('#search-button');
  await tom.type('#search-input', 'come');
  await tom.until(() => document.querySelector('.search-text'), 'the result');
  assert.equal(await tom.run(() => document.querySelector('.search-text').textContent), 'Come here: Invite to “Moon Club”');
  // Words that change around an invite.
  await mira.click('.message', { right: true, within: 'Come here:' });
  await mira.click('Edit');
  assert.ok((await mira.run(() => document.querySelector('#message-input').value)).endsWith(link)); // the whole link can be changed
  await write(mira, `Now: ${second}`);
  await tom.see('Now:');
  assert.deepEqual((await cards(tom))[0][1], 'Second Club');
  await tom.see('edited');
  // Someone without a name chooses one first.
  assert.equal(await tom.run(() => window.look.isVisible(document.querySelector('.invite-card'))), true);
});

pageTest('a server only for calls: made, joined by a card, in nobody’s list, and calls go through it', async (t) => {
  const network = createFakeTorNetwork();
  const mira = await open(t, network, 'Mira', { hosting: { folder: path.join(temporaryFolder(t), 'server'), firewall: { supported: false }, trial: { router: { address: '127.0.0.1', port: 9 }, ports: HOSTING_PORTS } } });
  const tom = await open(t, network, 'Tom', { color: '#3f6fd8', design: 'stars' });
  await befriend(mira, tom);
  await mira.click('#call-button');
  await mira.see('You could host one on this PC that is only for calls.');
  await mira.click('Host one for calls');
  await mira.see('Host a server');
  assert.deepEqual(await mira.run(() => [document.querySelector('.kind-card:has(:checked) .kind-title').textContent, document.querySelector('#dialog input[type="text"]').value]), ['Only for calls', 'Calls with Mira']);
  await mira.click('.kind-card', { within: 'With channels' });
  assert.deepEqual(await mira.run(() => document.querySelector('#dialog input[type="text"]').value), 'Mira’s server');
  await mira.click('.kind-card', { within: 'Only for calls' });
  assert.deepEqual(await mira.run(() => window.look.flaws()), []);
  await picture(mira, 'calls-host');
  await mira.click('Create server');
  await mira.see('Your server on this PC');
  await mira.see('Let friends in');
  await picture(mira, 'calls-manage');
  await mira.key('Escape');
  assert.deepEqual(await rail(mira), []);
  await mira.click('#call-button'); // now it's only that nobody else is there yet
  await mira.see('You could invite Tom to “Calls with Mira”.');
  await mira.click('Invite');
  await mira.click('Let friends in', { within: 'Windows asks you for permission first' });
  await mira.click('Invite friends');
  await mira.click('Make a link');
  await mira.see('Your new link');
  const link = await mira.run(() => document.querySelector('.invite-link').value);
  await mira.key('Escape');
  await write(mira, link);

  await tom.see('Invite to a server only for calls');
  assert.deepEqual((await cards(tom))[0].slice(1, 3), ['Calls with Mira', 'No channels, and nobody can write to you there.']);
  await picture(tom, 'calls-card');
  await tom.click('Join Calls with Mira');
  await tom.see('It’s only for calls. There are no channels, nobody can write to you there, and it stays out of your list of servers.');
  await tom.until(() => getComputedStyle(document.querySelector('#dialog')).opacity === '1', 'the window');
  await picture(tom, 'calls-question');
  await tom.click('Join');
  await tom.see('You’re on “Calls with Mira” now. Calls with friends there can go through it.', { anywhere: true });
  assert.deepEqual([await rail(tom), (await cards(tom))[0].slice(2)], [[], ['You’re on it. Calls with friends there can go through it.', '', null]]);
  assert.equal(await tom.run(() => document.querySelector('#friends-button').classList.contains('selected')), true); // the chat stays open

  // In the settings of both.
  await tom.click('#settings-button');
  await tom.click('Servers');
  await tom.see('They have no channels, so they aren’t in your list on the left.');
  assert.deepEqual(await tom.run(() => window.look.flaws()), []);
  await picture(tom, 'calls-settings');
  await tom.click('Settings of Calls with Mira');
  await tom.see('This server belongs to Mira. It’s only for calls');
  assert.deepEqual(await tabs(tom), ['Overview', 'Your settings']);
  await picture(tom, 'calls-panel');
  await tom.key('Escape');
  await tom.key('Escape');
  await mira.click('#settings-button');
  await mira.click('Servers');
  await mira.click('Settings of Calls with Mira');
  await mira.see('This is your server for calls. It runs on this PC.');
  assert.deepEqual(await mira.run(() => window.look.flaws()), []);
  await picture(mira, 'calls-own');
  await mira.click('People');
  await mira.see('Only you see who is here.');
  assert.deepEqual(await mira.run(() => [...document.querySelectorAll('#server-people .setting-name')].map((node) => node.textContent)), ['Mira (you)', 'Tom (@tom)']);
  await picture(mira, 'calls-people');
  await mira.click('#server-people .sheet-link', { within: 'Tom' });
  await mira.see('Kick');
  await mira.key('Escape');
  await mira.key('Escape');
  await mira.key('Escape');

  await mira.click('#call-button');
  await tom.see('Mira is calling', { anywhere: true });
  await tom.click('Accept');
  for (const page of [mira, tom]) await page.until(() => document.querySelector('#voice-note')?.classList.contains('call-time'), 'the call');
  // Both have their line only once they're heard.
  for (const page of [mira, tom]) await page.until(() => document.querySelectorAll('#voice-cards .voice-card.speaking').length === 2, 'both to be heard');
  await mira.click('Hang up', { within: 'Share your screen' });
  await tom.until(() => document.querySelector('#voice-room').hidden, 'the end');
  // Away, it doesn't bother anyone.
  await ask(mira, 'host/stop');
  await tom.click('#settings-button');
  await tom.until(() => /Not connected/.test(document.querySelector('#settings-call-list .manage-detail').textContent), 'the server to be away');
  assert.equal(await tom.run(() => document.querySelectorAll('.notice').length), 0);
});

pageTest('the owner makes an ordinary server one for calls, and back', async (t) => {
  const server = await testServer(t, { name: 'Moon Club' });
  const mira = await open(t, createFakeTorNetwork(), 'Mira', { links: [server.link] });
  await mira.click('#server-list .server-button');
  await mira.click('#server-menu');
  await mira.click('Only for calls');
  await mira.see('This deletes its channels and messages, roles, picture and invite links.');
  await picture(mira, 'calls-switch');
  await mira.click('Cancel');
  assert.equal(await mira.run(() => document.querySelector('#server-only').checked), false);
  await mira.click('Only for calls');
  await mira.click('Only for calls', { within: 'This deletes its channels' });
  await mira.see('This is your server for calls.');
  await mira.until(() => document.querySelector('#server-only').checked && !document.querySelector('#server-only').disabled, 'the switch');
  assert.deepEqual(await rail(mira), []);
  assert.deepEqual(await tabs(mira), ['Overview', 'People', 'New people', 'Banned people', 'Your settings']);
  await mira.click('Only for calls');
  await mira.click('Add channels');
  await mira.until(() => document.querySelector('#server-list .server-label')?.textContent === 'Moon Club', 'the list');
  await mira.click('#server-panel-close');
  await mira.click('#server-list .server-button');
  await mira.see('general');
});
