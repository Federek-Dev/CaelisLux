import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createFakeTorNetwork } from './helpers/friends.mjs';
import { ask, befriend, open, pair, picture } from './helpers/two-pages.mjs';
import { NO_WINDOW } from './helpers/window.mjs';
import { testServer, until } from './helpers/world.mjs';

/** Private calls with the mouse, see helpers/two-pages.mjs. */

const pageTest = (name, work) => test(name, { skip: NO_WINDOW }, work);
const cards = (page) => page.run(() => [...document.querySelectorAll('#voice-cards .voice-card')].map((node) => [node.querySelector('.voice-name').textContent, node.classList.contains('waiting')]));

pageTest('a call from the first click to the last: ringing, the card, talking, and the line in the chat', async (t) => {
  const { mira, tom } = await pair(t);
  await mira.run(async (text) => {
    const { ask: tell, uploadPicture } = await import('/api.mjs');
    await tell('profile', { avatar: await uploadPicture('avatar', new Blob([Uint8Array.from(atob(text), (c) => c.charCodeAt(0))])) });
  }, readFileSync(new URL('fixtures/sample.png', import.meta.url)).toString('base64'));
  await tom.until(() => document.querySelector('.friend-item img')?.naturalWidth > 0, 'the picture in the list');
  await Promise.all([mira.heard(), tom.heard()]);
  await tom.click('#home-button'); // the card comes wherever you are
  await mira.click('#call-button');
  await mira.see('Ringing…');
  assert.deepEqual(await cards(mira), [['Mira', false], ['Tom', true]]);
  assert.equal(await mira.run(() => document.querySelector('.voice-where').textContent), 'Tom · Private call');
  await tom.see('is calling you');
  await tom.until(() => document.querySelector('.call-face img')?.naturalWidth > 0, 'the picture on the card');
  assert.deepEqual(tom.called, [true]);
  await tom.until(() => window.heard.length, 'the ringing');
  await picture(mira, 'ringing');
  await picture(tom, 'incoming');
  assert.deepEqual(await tom.flaws(), []);
  await tom.click('Accept');
  await Promise.all([mira, tom].map((page) => page.until(() => document.querySelector('#voice-note')?.classList.contains('call-time') && document.querySelectorAll('#voice-cards .voice-card:not(.waiting)').length === 2, 'the call')));
  assert.deepEqual(await cards(tom), [['Tom', false], ['Mira', false]]);
  // The stand-in for the microphone talks, so both light up.
  await mira.until(() => document.querySelectorAll('#voice-cards .voice-card.speaking').length === 2, 'both to be heard');
  await mira.until(() => /^0:0[1-9]/.test(document.querySelector('#voice-note').textContent), 'the time');
  assert.deepEqual([await mira.heard(), await tom.heard()], [[[true, 3.19], 'silence', [false, 0.48]], [[true, 3.55], 'silence', [false, 0.48]]]); // calling, ringing, and one "join" each
  await picture(mira, 'call');
  await picture(tom, 'call-tom');
  // Both see the same words, and this is the moment to read them out.
  for (const page of [mira, tom]) await page.see('only the two of you can hear this call');
  const [hers, his] = await Promise.all([mira, tom].map((page) => page.run(() => [...document.querySelectorAll('#words-list li')].map((node) => node.textContent))));
  assert.equal(hers.length, 6);
  assert.deepEqual(hers, his);
  await mira.click('They match');
  await mira.gone('Read these six words to each other');
  await tom.click('Don’t show this again'); // which isn't the same
  await tom.gone('Read these six words to each other');
  assert.deepEqual([await mira.run(() => document.querySelector('#words-button').title), await tom.run(() => document.querySelector('#words-button').title)], ['Safety words (compared)', 'Safety words (not compared yet)']);

  await tom.click('.voice-state');
  await tom.see('End-to-end, between the two of you');
  await tom.see('Moon Club');
  await picture(tom, 'details');
  await tom.key('Escape');
  await mira.click('Mute');
  await tom.until(() => document.querySelector('[data-voice="friends/2/2"] .voice-mark'), 'the mark');
  await tom.click('[data-voice="friends/2/2"].voice-card', { right: true });
  await tom.see('Volume');
  await picture(tom, 'menu');
  await tom.key('Escape');
  // They can write to each other beside it.
  await mira.type('Message', 'Can you hear me?');
  await mira.key('Enter');
  await tom.see('Can you hear me?');
  await Promise.all([mira.heard(), tom.heard()]);
  await mira.click('#voice-foot .call-decline');
  for (const page of [mira, tom]) await page.until(() => document.querySelector('#voice-room').hidden && document.querySelector('#voice-bar').hidden, 'the end');
  await mira.see('Call with Tom');
  await tom.see('Call with Mira');
  assert.deepEqual([(await mira.heard()).at(-1), (await tom.heard()).at(-1)], [[false, 0.51], [false, 1.07]]); // you've left, and someone else has
  await tom.see('Can you hear me?');
  await picture(mira, 'after');
});

const PICTURE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const inCall = (page) => page.until(() => document.querySelector('#voice-note')?.classList.contains('call-time') && document.querySelectorAll('#voice-cards .voice-card:not(.waiting)').length === 2, 'the call');
/** Until the cards have found their size. */
const settle = (page) => page.run(() => new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(resolve)); }));
const isOver = (page) => page.until(() => document.querySelector('#voice-room').hidden && document.querySelector('#voice-bar').hidden && !document.querySelector('.call-card').matches(':popover-open'), 'the end of the call');
const lines = (page) => page.run(() => [...document.querySelectorAll('.call-line')].map((node) => [node.querySelector('.call-text').textContent, node.classList.contains('missed')]));

pageTest('calls that nobody takes: declining, giving up, and calling back from the chat', async (t) => {
  const { mira, tom } = await pair(t);
  // Declining, while a window is open that would otherwise be in front.
  await tom.click('#me-bar');
  await tom.click('Edit profile');
  await tom.see('Username');
  await mira.click('#call-button');
  await tom.see('is calling you', { anywhere: true });
  await picture(tom, 'over-a-window');
  await tom.click('Decline');
  await mira.see('Tom can’t talk right now.', { anywhere: true });
  await Promise.all([mira, tom].map(isOver));
  assert.ok(await tom.run(() => document.querySelector('dialog[open]') !== null)); // the window is still there
  await tom.key('Escape');
  await tom.see('Mira called you');
  assert.deepEqual([await lines(mira), await lines(tom)], [[['You called TomNo answer', false]], [['Mira called youDeclined', false]]]);

  // Giving up. The other one has missed it, and calls back.
  await tom.click('#home-button');
  await mira.click('#call-button');
  await tom.see('is calling you');
  await mira.click('Cancel');
  await Promise.all([mira, tom].map(isOver));
  await tom.see('Missed call', { anywhere: true });
  await picture(tom, 'missed');
  await tom.click('#friends-button');
  await tom.click('.friend-item');
  await tom.see('Missed call from Mira');
  await picture(tom, 'missed-chat');
  assert.deepEqual((await lines(tom)).at(-1), ['Missed call from Mira', true]);
  await tom.click('Call back');
  await mira.see('is calling you');
  assert.equal(await tom.run(() => document.querySelector('.call-again').checkVisibility()), false); // not while there's a call
  await mira.click('Accept');
  await Promise.all([mira, tom].map(inCall));
  await tom.click('Hang up', { within: 'Share your screen' });
  await Promise.all([mira, tom].map(isOver));

  // A call in the list can be deleted like a message.
  await mira.click('.call-line:last-of-type', { right: true });
  await mira.click('Delete');
  await mira.click('Delete');
  await mira.until(() => document.querySelectorAll('.call-line').length === 2, 'one less');
  assert.equal((await lines(tom)).length, 3); // only here
});

pageTest('a call where it is narrow, and while you’re in a voice channel', async (t) => {
  const { server, mira, tom } = await pair(t);
  await ask(mira, 'channel/create', { server: server.id, name: 'Lounge', topic: '', kind: 'voice' });
  await tom.click('.server-list .server-button');
  await tom.click('.channel-item[title="Lounge"]');
  await tom.until(() => document.querySelectorAll('#voice-cards .voice-card').length === 1, 'the voice channel');
  await mira.click('#call-button');
  await tom.see('You leave the voice channel if you accept.');
  // The window can still be moved: nothing lies over the bar at the top, also not the layer behind the card.
  assert.deepEqual(await tom.run(async () => {
    document.body.classList.add('desktop-app');
    const card = document.querySelector('.call-card');
    await Promise.all(card.getAnimations().map(({ finished }) => finished)); // it comes from above
    const bar = document.querySelector('.titlebar').getBoundingClientRect();
    return [bar.height, card.matches(':popover-open'), getComputedStyle(card, '::backdrop').top, card.getBoundingClientRect().top >= bar.bottom];
  }), [48, true, '48px', true]);
  const found = [];
  for (const [width, height] of [[1280, 800], [780, 580], [420, 760]]) {
    for (const [name, page] of [['ringing', mira], ['incoming', tom]]) {
      await page.size(width, height);
      await page.until((wide) => innerWidth === wide, 'the size', width);
      await page.run((app) => document.body.classList.toggle('desktop-app', app), width >= 780);
      await settle(page);
      for (const flaw of await page.flaws()) found.push(`${name}, ${width}: ${flaw}`);
      await picture(page, `${name}-${width}`);
    }
  }
  await tom.click('Accept');
  await Promise.all([mira, tom].map(inCall));
  for (const [width, height] of [[420, 760], [780, 580]]) {
    await tom.size(width, height);
    await tom.until((wide) => innerWidth === wide, 'the size', width);
    await tom.run((app) => document.body.classList.toggle('desktop-app', app), width >= 780);
    await settle(tom);
    for (const flaw of await tom.flaws()) found.push(`call, ${width}: ${flaw}`);
    await picture(tom, `call-${width}`);
  }
  assert.deepEqual(found, []);
  await mira.size(1280, 800);
  assert.equal(await tom.run(() => document.querySelectorAll('.channel-list .voice-person').length), 0); // out of the channel
  // Going back into the channel hangs up.
  await tom.size(1280, 800);
  await tom.click('.server-list .server-button');
  await tom.click('.channel-item[title="Lounge"]');
  await isOver(mira);
  await tom.until(() => document.querySelector('.voice-where')?.textContent === 'Lounge · Moon Club', 'the channel');
  await mira.see('Call with Tom');

  // Whoever calls leaves the channel at once, and doesn't stay in it until the friend accepts.
  await tom.click('#home-button');
  await tom.click('#recent-list button');
  await tom.click('#call-button');
  await tom.see('Ringing…', { anywhere: true });
  assert.equal(await tom.run(() => document.querySelectorAll('.channel-list .voice-person').length), 0);
  await mira.see('is calling you', { anywhere: true });
  await tom.click('.voice-end');
  await isOver(tom);
});

pageTest('without a server for it: what is missing, and what helps', async (t) => {
  const { link, mira, tom } = await pair(t, { apart: true });
  await mira.click('#call-button');
  await mira.see('No server for your call');
  await mira.see('You could invite Tom to “Moon Club”');
  await picture(mira, 'no-server');
  assert.deepEqual(await mira.flaws(), []);
  await mira.click('Invite');
  await mira.see('Invite people to');
  await mira.key('Escape');
  await isOver(mira);
  assert.deepEqual([await lines(mira), await lines(tom)], [[], []]); // that wasn't a call
  await tom.click('#call-button');
  await tom.see('No server for your call');
  await tom.click('Join a server');
  await tom.see('Invite link');

  // Both are on it now, but its host switches calls off.
  await mira.click('.server-list .server-button');
  await mira.click('#server-menu');
  await mira.click('Private calls');
  await mira.until(() => !document.querySelector('#server-calls').checked, 'the switch');
  await picture(mira, 'switch');
  await mira.key('Escape');
  await mira.click('#friends-button');
  await mira.click('.friend-item');
  await mira.click('#call-button');
  await mira.see('Private calls are switched off on “Moon Club”.');
  await ask(tom, 'join', { link });
  await tom.click('#friends-button');
  await tom.click('.friend-item');
  await tom.click('#call-button');
  await tom.see('Private calls are switched off on “Moon Club”.');
  await picture(tom, 'switched-off');
  assert.deepEqual(await tom.flaws(), []);
  await tom.click('OK');
  await isOver(tom);
  await mira.click('Open settings');
  await mira.click('Private calls');
  await mira.until(() => document.querySelector('#server-calls').checked, 'the switch');
  await tom.click('#call-button');
  await mira.see('is calling you', { anywhere: true });
  await mira.click('Accept');
  await Promise.all([mira, tom].map(inCall));
});

pageTest('showing a screen in a call, and the volume of your friend', async (t) => {
  const SOURCES = [{ id: 'screen:1:0', name: 'Entire screen', picture: PICTURE, icon: null }, { id: 'window:77:0', name: 'Rocket Game', picture: PICTURE, icon: null }];
  const desktop = { voice() {}, sharing() {}, sources: async () => SOURCES, choose() {} };
  const { mira, tom } = await pair(t, { mira: { desktop } });
  await mira.click('#call-button');
  await tom.click('Accept');
  await Promise.all([mira, tom].map(inCall));
  await mira.click('#voice-foot .button-secondary, #voice-foot .button:not(.call-decline):not([hidden])');
  await mira.click('Rocket Game');
  await mira.click('Share');
  await mira.see('Nobody is watching yet');
  await tom.click('Mira’s screen, watch');
  await tom.until(() => document.querySelector('.screen-stage canvas')?.width > 100, 'the picture');
  await mira.see('Tom is watching');
  await picture(tom, 'watching');
  await picture(mira, 'sharing');
  assert.deepEqual([await tom.flaws(), await mira.flaws()], [[], []]);
  await tom.click('#home-button');
  await tom.until(() => document.querySelector('#screen-float .screen-stage')?.checkVisibility(), 'the small picture');
  await tom.click('.voice-where');
  await tom.until(() => document.querySelector('#voice-stage .screen-stage')?.checkVisibility(), 'the large picture');

  // The volumes stay for the next call, one for the voice and one for the screen.
  await tom.run(() => { const range = document.querySelector('.stage-volume input'); range.value = 160; range.dispatchEvent(new Event('input')); });
  await tom.click('.friend-item', { right: true });
  await tom.see('Volume');
  await tom.run(() => { const range = document.querySelector('#menu .volume input'); range.value = 150; for (const kind of ['input', 'change']) range.dispatchEvent(new Event(kind, { bubbles: true })); });
  await tom.key('Escape');
  await mira.click('Hang up', { within: 'Hang up' });
  await Promise.all([mira, tom].map(isOver));
  await mira.click('#call-button');
  await tom.click('Accept');
  await Promise.all([mira, tom].map(inCall));
  await tom.click('.friend-item', { right: true });
  await tom.see('150%');
  await tom.key('Escape');
  await mira.click('#voice-foot .button-secondary, #voice-foot .button:not(.call-decline):not([hidden])');
  await mira.click('Rocket Game');
  await mira.click('Share');
  await tom.click('Mira’s screen, watch');
  await tom.until(() => document.querySelector('.stage-volume output')?.textContent === '160%', 'the volume of her screen');
});
