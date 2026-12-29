import assert from 'node:assert/strict';
import test from 'node:test';
import { createScreens as createAppScreens } from '../app/lib/screens.mjs';
import { createHold, createPace, createStrength, fitSize } from '../app/public/screen-parts.mjs';
import { choice, mayCapture } from '../desktop/policy.mjs';
import { connectWebSocket } from '../node/websocket.mjs';
import { createScreens } from '../server/lib/screens.mjs';
import { makeInviteLink } from '../shared/link.mjs';
import { RefusedError, SOCKET_PATH } from '../shared/protocol.mjs';
import { CODECS, EXTRA, KEY, NEXT, SCREENS, SCREEN_LIMITS, TONE, createClock, isScreenPiece, packScreen, unpackScreen } from '../shared/screen.mjs';
import { openSession } from '../shared/session.mjs';
import { testApp } from './helpers/app.mjs';
import { afterwards, person, testServer, until } from './helpers/world.mjs';

/** Showing a screen in a voice channel: who can do that, who gets the pictures, and what happens on a slow line. */

const refusedWith = (code) => (error) => error instanceof RefusedError && error.code === code;
const codeOf = (work) => work.then(() => null, (error) => error.code);
const picture = (kind, time, ...bytes) => packScreen(kind, time, Uint8Array.from(bytes.length ? bytes : [1, 2, 3]), 0);
const tone = (time, ...bytes) => packScreen(TONE, time, Uint8Array.from(bytes));

/** Someone in the voice channel, with the connection for sound. */
async function inVoice(t, server, member, channel) {
  const { ticket } = await member.ask('voice.join', { channel });
  const voice = await open(t, server, { voice: { ticket } });
  return Object.assign(voice, { member, id: member.welcome.you });
}
async function open(t, server, how) {
  const connection = await connectWebSocket({ host: '127.0.0.1', port: server.port, path: SOCKET_PATH });
  afterwards(t, () => connection.close());
  const session = await openSession({ connection, serverId: server.id, app: '0.0.0', ...how });
  Object.assign(session, { pieces: [], events: [], onsound: (data) => session.pieces.push(unpackScreen(data)), onevent: (event) => session.events.push(event), ended: new Promise((resolve) => { session.onclose = resolve; }) });
  session.need = () => session.events.findLast(({ kind }) => kind === 'watched');
  session.keys = () => session.events.filter(({ kind }) => kind === 'key').length;
  return session;
}
const share = async (t, server, voice) => open(t, server, { screen: await voice.ask('screen.share') });
const watch = async (t, server, voice, member) => open(t, server, { screen: await voice.ask('screen.watch', { member }) });

async function serverWith(t, ...names) {
  const server = await testServer(t);
  const owner = await person('Mira').signIn(t, { link: server.link });
  const { invite, addresses } = await owner.ask('invite.create', {});
  const link = makeInviteLink({ serverId: server.id, addresses, code: invite.code });
  const members = [];
  for (const name of names) members.push(await person(name).signIn(t, { link }));
  const { channel } = await owner.ask('channel.create', { name: 'Talk', kind: 'voice' });
  return { server, owner, members, link, channel };
}
const told = (member, channel) => member.events.filter((event) => event.kind === 'voice' && event.channel === channel).at(-1)?.people;
const seen = (member, channel, id) => told(member, channel)?.find((one) => one.member === id);

test('pieces of a screen: only what can be one', () => {
  for (const right of [picture(KEY, 0), picture(NEXT, 4_000_000_000), picture(EXTRA, 7, 1), tone(5), tone(5, 1, 2), packScreen(KEY, 1, new Uint8Array(SCREEN_LIMITS.picture), 0)]) assert.equal(isScreenPiece(right), true);
  for (const wrong of [new Uint8Array(0), Uint8Array.of(KEY), Uint8Array.of(TONE, 0, 0, 0), Uint8Array.of(KEY, 0, 0, 0, 1, 0), Uint8Array.of(9, 0, 0, 0, 1, 0, 1, 1), Uint8Array.of(0, 0, 0, 0, 1, 0, 1), packScreen(TONE, 1, new Uint8Array(SCREEN_LIMITS.tone + 1)), packScreen(KEY, 1, new Uint8Array(SCREEN_LIMITS.picture + 1), 0)]) {
    assert.equal(isScreenPiece(wrong), false);
    assert.equal(unpackScreen(wrong), null);
  }
  assert.deepEqual(unpackScreen(picture(NEXT, 4_000_000_000, 5, 6)), { kind: NEXT, time: 4_000_000_000, codec: CODECS[0], bytes: Uint8Array.of(5, 6) });
  assert.deepEqual(unpackScreen(tone(9, 7)), { kind: TONE, time: 9, codec: null, bytes: Uint8Array.of(7) });
  assert.equal(unpackScreen(packScreen(KEY, 1, Uint8Array.of(1), 77)).codec, undefined); // from a newer app
});

test('showing a screen: whoever opens it gets the pictures, nobody else, and all see who does what', async (t) => {
  const { server, owner, members: [tom, ina, lena], channel } = await serverWith(t, 'Tom', 'Ina', 'Lena');
  assert.ok(owner.welcome.can.includes(SCREENS));
  const [mira, first, second] = [await inVoice(t, server, owner, channel), await inVoice(t, server, tom, channel), await inVoice(t, server, ina, channel)];
  assert.equal(await codeOf(first.ask('screen.watch', { member: mira.id })), 'screen-ended'); // nothing there yet
  const screen = await share(t, server, mira);
  await until(() => seen(lena, channel, mira.id)?.sharing, 'the news of the screen');
  assert.deepEqual(seen(lena, channel, first.id), { member: first.id, muted: false, deaf: false, silenced: false });
  await until(() => screen.need());
  assert.deepEqual(screen.need(), { t: 'event', kind: 'watched', count: 0, late: null, most: SCREEN_LIMITS.bytesPerSecond });

  const toms = await watch(t, server, first, mira.id);
  await until(() => screen.need().count === 1 && screen.keys() === 1, 'the wish for a picture');
  await until(() => seen(lena, channel, first.id).watching === mira.id);
  screen.sendPiece(picture(NEXT, 1)); // it builds on one that Tom doesn't have
  screen.sendPiece(picture(KEY, 2, 9));
  screen.sendPiece(tone(2, 5));
  screen.sendPiece(picture(EXTRA, 3));
  await until(() => toms.pieces.length === 3, 'the pictures');
  assert.deepEqual(toms.pieces.map(({ kind, time }) => [kind, time]), [[KEY, 2], [TONE, 2], [EXTRA, 3]]);
  assert.deepEqual([...toms.pieces[0].bytes], [9]);
  await toms.ask('late', { ms: 340 });
  await until(() => screen.need().late > 200 && screen.need().late <= 340, 'how late it is'); // without what came late to the server
  for (const wrong of [{}, { ms: -1 }, { ms: 'x' }]) assert.equal(await codeOf(toms.ask('late', wrong)), 'not-understood');
  assert.equal(await codeOf(screen.ask('late', { ms: 1 })), 'not-understood'); // that's for those who watch
  assert.equal(await codeOf(first.ask('screen.watch', { member: first.id })), 'screen-ended'); // not your own

  // Whoever watches can't send anything.
  toms.sendPiece(picture(KEY, 1));
  assert.equal((await toms.ended).code, 'not-understood');
  await until(() => screen.need().count === 0 && seen(lena, channel, first.id).watching === undefined);

  const inas = await watch(t, server, second, mira.id);
  screen.close();
  assert.equal((await inas.ended).code, 'screen-ended');
  await until(() => !seen(lena, channel, mira.id).sharing && !seen(lena, channel, second.id).watching);
  assert.equal(second.closed, false); // the talk goes on
});

test('tickets for screens: each works once, only for this, and not after leaving the channel', async (t) => {
  const { server, owner, members: [tom], channel } = await serverWith(t, 'Tom');
  const [mira, first] = [await inVoice(t, server, owner, channel), await inVoice(t, server, tom, channel)];
  const { ticket } = await mira.ask('screen.share');
  assert.equal(await codeOf(open(t, server, { voice: { ticket } })), 'ticket-unknown');
  const screen = await open(t, server, { screen: { ticket } });
  for (const wrong of [ticket, 'x', null, undefined, {}]) assert.equal(await codeOf(open(t, server, { screen: { ticket: wrong } })), 'ticket-unknown');
  const { ticket: left } = await first.ask('screen.watch', { member: mira.id });
  first.close();
  await until(() => told(owner, channel).length === 1);
  assert.equal(await codeOf(open(t, server, { screen: { ticket: left } })), 'ticket-unknown');
  // The end of the talk is the end of the screen.
  mira.close();
  assert.equal((await screen.ended).code, 'closing');
  assert.equal(await codeOf(owner.ask('screen.share')), 'not-understood'); // only from inside a channel
});

test('rights: who may share, who can end it, and being muted for everyone counts for screens too', async (t) => {
  const { server, owner, members: [tom, ina, lena], channel } = await serverWith(t, 'Tom', 'Ina', 'Lena');
  const [first, second] = [await inVoice(t, server, tom, channel), await inVoice(t, server, ina, channel)];
  const shares = (member) => member.events.findLast(({ kind }) => kind === 'channels').channels.find(({ id }) => id === channel).shares;
  assert.equal(shares(tom), true);
  const screen = await share(t, server, first);
  const inas = await watch(t, server, second, first.id);
  const { role } = await owner.ask('role.create', { name: 'Viewers' });
  await owner.ask('channel.change', { channel, name: 'Talk', rules: { everyone: { yes: [], no: [] }, roles: [{ role, yes: [], no: ['share'] }] } });
  await owner.ask('member.give', { member: first.id, role, on: true });
  assert.equal((await screen.ended).code, 'screen-not-allowed');
  assert.equal((await inas.ended).code, 'screen-ended');
  assert.equal(shares(tom), false);
  assert.equal(await codeOf(first.ask('screen.share')), 'screen-not-allowed');
  await owner.ask('member.give', { member: first.id, role, on: false });

  const again = await share(t, server, first);
  assert.equal(await codeOf(lena.ask('screen.stop', { member: first.id })), 'not-allowed');
  const { role: hosts } = await owner.ask('role.create', { name: 'Hosts', powers: ['mute'] });
  await owner.ask('member.give', { member: lena.welcome.you, role: hosts, on: true });
  await lena.ask('screen.stop', { member: first.id });
  assert.equal((await again.ended).code, 'screen-stopped');
  const third = await share(t, server, first);
  await lena.ask('voice.mute', { member: first.id, on: true });
  assert.equal((await third.ended).code, 'screen-not-allowed');
  assert.equal(await codeOf(first.ask('screen.share')), 'screen-not-allowed');
  assert.equal(first.closed, false);

  // The limit for the upload is for admins, and everyone knows it.
  assert.equal(await codeOf(tom.ask('server.upload', { limit: 10 })), 'not-allowed');
  for (const limit of [7, '10', undefined, 0]) assert.equal(await codeOf(owner.ask('server.upload', { limit })), 'not-understood');
  await owner.ask('server.upload', { limit: 10 });
  await until(() => tom.events.findLast(({ kind }) => kind === 'server')?.server?.upload === 10 || tom.events.findLast(({ kind }) => kind === 'server')?.upload === 10);
  const inasOwn = await share(t, server, second);
  await until(() => inasOwn.need()?.most === 1_250_000);
  await owner.ask('server.upload', { limit: 5 });
  await until(() => inasOwn.need().most === 625_000, 'less for everyone');
  await owner.ask('server.upload', { limit: null });
  await until(() => inasOwn.need().most === SCREEN_LIMITS.bytesPerSecond);
});

/** The server's part with stand-ins for connections. `sent` has what each of them got. */
function rig(options = {}) {
  const world = { time: 1_000_000, closed: [], told: 0, limit: null, may: () => true };
  const screens = createScreens({ mayShare: (...who) => world.may(...who), tell: () => { world.told++; }, turnAway: (client, code) => { world.closed.push([client.name, code]); }, upload: () => world.limit, now: () => world.time, ...options });
  const client = (name) => { const got = []; return { name, got, kinds: () => got.filter((one) => typeof one !== 'string').map(([kind]) => kind), news: () => got.filter((one) => typeof one === 'string').map((one) => JSON.parse(one)), connection: { waiting: 0, send: (data) => got.push(data) } }; };
  const seat = (member, channel = 1) => ({ member, channel });
  const shareAs = (one) => { const line = client(`share ${one.member}`); return Object.assign(screens.open(line, screens.asks['screen.share'](one)), { line, seat: one }); };
  const watchAs = (one, member) => { const line = client(`watch ${one.member}`); const opened = screens.open(line, screens.asks['screen.watch'](one, { member })); opened.report(); return Object.assign(opened, { line, seat: one }); };
  return Object.assign(world, { screens, client, seat, shareAs, watchAs });
}

test('a slow line: fewer pictures for this one, then none until the next one that stands on its own, and nobody else waits', () => {
  const world = rig();
  const screen = world.shareAs(world.seat(1));
  const [fast, slow] = [world.watchAs(world.seat(2), 1), world.watchAs(world.seat(3), 1)];
  const send = (...kinds) => { for (const kind of kinds) screen.hear(kind === TONE ? tone(world.time - 1_000_000, 1) : picture(kind, world.time - 1_000_000)); };
  const keys = () => screen.line.news().filter(({ kind }) => kind === 'key').length;
  send(KEY, EXTRA, NEXT);
  assert.deepEqual([fast.line.kinds(), slow.line.kinds()], [[KEY, EXTRA, NEXT], [KEY, EXTRA, NEXT]]);
  slow.line.connection.waiting = SCREEN_LIMITS.slow + 1;
  send(EXTRA, NEXT, TONE);
  assert.deepEqual(slow.line.kinds().slice(3), [NEXT, TONE]);
  slow.line.connection.waiting = SCREEN_LIMITS.stuck + 1;
  send(NEXT, TONE);
  slow.line.connection.waiting = 0;
  const before = keys();
  send(NEXT, EXTRA, KEY, NEXT, TONE); // too early after the jam, so only the sound
  assert.deepEqual(slow.line.kinds().slice(5), [TONE]);
  world.time += 5000;
  send(NEXT);
  assert.equal(keys(), before + 1); // now it's free again, and asks for one
  send(NEXT, KEY, NEXT);
  assert.deepEqual(slow.line.kinds().slice(6), [KEY, NEXT]);
  assert.equal(fast.line.kinds().length, 3 + 3 + 2 + 5 + 1 + 3);

  // The same when only the app knows that it's late.
  slow.ask({ op: 'late', ms: SCREEN_LIMITS.lateMs + 1 });
  send(NEXT);
  assert.equal(slow.line.kinds().length, 8);
  assert.equal(fast.line.kinds().length, 18);
  world.screens.close();
});

test('how late the others are: what at least half of them say, and only for a while', () => {
  const world = rig();
  const screen = world.shareAs(world.seat(1));
  const viewers = [2, 3, 4].map((member) => world.watchAs(world.seat(member), 1));
  const say = (...all) => all.forEach((ms, index) => { if (ms !== null) viewers[index].ask({ op: 'late', ms }); });
  const late = () => { world.screens.review(); return screen.line.news().findLast(({ kind }) => kind === 'watched').late; };
  assert.equal(late(), null);
  say(900, null, null);
  assert.equal(late(), 900);
  say(900, 20, 10);
  assert.equal(late(), 20); // one of three is on a bad line
  say(900, 700, 10);
  assert.equal(late(), 700);
  world.time += 6000;
  assert.equal(late(), null);
  world.screens.close();
});

test('what came late to the server isn’t the fault of those who watch', () => {
  const world = rig();
  const screen = world.shareAs(world.seat(1));
  const viewer = world.watchAs(world.seat(2), 1);
  const late = () => { world.screens.review(); return screen.line.news().findLast(({ kind }) => kind === 'watched').late; };
  const send = (time, delay) => { world.time = 1_000_000 + time + delay; screen.hear(picture(NEXT, time)); };
  for (let i = 0; i < 100; i++) send(i * 20, 0);
  viewer.ask({ op: 'late', ms: 500 });
  assert.equal(late(), 500);
  for (let i = 100; i < 300; i++) send(i * 20, 500);
  viewer.ask({ op: 'late', ms: 500 });
  assert.ok(late() < 10, String(late()));
  assert.equal(screen.ask({ op: 'line' }).arrived, 300 * picture(NEXT, 1).length);
  for (const [who, op] of [[viewer, 'line'], [screen, 'late'], [screen, 'toString'], [viewer, undefined]]) assert.throws(() => who.ask({ op, ms: 1 }), refusedWith('not-understood'));
  for (const ms of [-1, 1.5, '3', undefined]) assert.throws(() => viewer.ask({ op: 'late', ms }), refusedWith('not-understood'));
  world.screens.close();
});

test('your own line: how much waits in it, and how much gets through', async () => {
  let [delay, bytes, last] = [5, 0, null];
  const session = { waiting: 0, closed: false, close() {}, sendPiece() {}, ask: () => { bytes += 1000; const now = bytes; return new Promise((resolve) => setTimeout(resolve, delay, { arrived: now })); } };
  const parts = createAppScreens({ isBlocked: () => false, onChange() {}, onNeed: (news) => { last = news; }, onPiece: () => true, open: async () => session, times: { retry: 5, tries: 3, look: 20 } });
  await parts.share();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(bytes, 0); // nobody watches, so nothing is sent
  session.onevent({ kind: 'watched', count: 1, late: null, most: 1e6 });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(last.lag < 60, String(last.lag));
  assert.equal(last.room, null); // nothing waits, so nobody knows how much more there could be
  delay = 150;
  const [began, before] = [performance.now(), bytes];
  await until(() => last.room, 'the first measure');
  // 1000 bytes every 20 ms, or less if this computer is busy: then it's what really got through.
  const real = (bytes - before) / (performance.now() - began) * 1000;
  assert.ok(last.room > real * 0.3 && last.room < real * 2, `${last.room} instead of ${real}`);
  delay = 700; // a jam: even before the answer comes, it's clear that something waits
  await new Promise((resolve) => setTimeout(resolve, 400));
  await until(() => last.lag > 250, 'the jam');
  parts.end();
});

test('how strongly each picture is made smaller: so that all of them fit, and it gets sharp when nothing moves', () => {
  const pixels = 1280 * 720;
  const wish = { pixels, bits: 2_000_000, rate: 30 };
  const control = createStrength();
  let now = 0;
  /** An encoder: `hard` is how much there is to see. */
  const make = (hard, more = {}) => {
    now += 1000 / 30;
    const one = { isKey: false, ...wish, ...more };
    const strength = control.choose(one, now);
    assert.ok(Number.isInteger(strength) && strength >= 20 && strength <= 46, String(strength));
    const bits = pixels * hard * (one.isKey ? 8 : 1) / 2 ** (strength / 6);
    control.learn({ ...one, bits, strength });
    return { bits, strength };
  };
  assert.equal(control.mean, null);
  assert.ok(make(3, { isKey: true }).bits < 2_000_000 / 3);
  const many = (count, hard) => Array.from({ length: count }, () => make(hard));
  const sum = (list) => list.reduce((all, { bits }) => all + bits, 0);
  many(30, 3);
  const usual = sum(many(90, 3)) / 3;
  assert.ok(usual > 1_600_000 && usual < 2_300_000, String(usual));
  assert.ok(control.mean > 24 && control.mean < 36, String(control.mean));
  // Suddenly there's much more to see. That's one large picture, and then it fits again.
  assert.ok(sum(many(30, 20)) < 3_200_000);
  many(30, 20);
  const hard = sum(many(60, 20)) / 2;
  assert.ok(hard < 2_900_000, String(hard)); // that's as strong as it gets
  // A page that suddenly shows something else: one that stands on its own is smaller than the difference.
  const one = { isKey: false, pixels, bits: 6_000_000 };
  assert.deepEqual([one, { ...one, isKey: true }, { ...one, bits: 1_000_000 }].map((each) => control.isTooLarge(each, 2_000_000)), [true, false, false]);
  const before = control.mean;
  const steps = Array.from({ length: 6 }, () => make(0.5, { isStill: true }).strength);
  assert.deepEqual(steps, [...steps].sort((a, b) => b - a));
  assert.ok(steps[0] < before && control.isSharp(steps.at(-1)));
  assert.equal(control.mean, before);
  // With less, it follows at once.
  wish.bits = 700_000;
  many(10, 3);
  const less = sum(many(60, 3)) / 2;
  assert.ok(less < 850_000, String(less));
});

/** A line that takes `room(seconds)` bits per second, with everything that createPace() gets to hear about it. Gives the lags, in ms. */
function onLine(pace, room, { seconds = 60, most = SCREEN_LIMITS.bytesPerSecond, use = () => 1 } = {}) {
  let [free, next, height, way] = [0, 500, 0, 0];
  const [beats, lags, got] = [[], [], []];
  for (let ms = 0; ms < seconds * 1000; ms += 5) {
    const { now } = pace;
    if (ms >= next) {
      next = ms + 1000 / now.rate;
      if (!now.hold) {
        const size = use(ms / 1000) * (now.height === height ? now.bits / now.rate : now.bits * 0.35); // a new size begins with a large picture
        height = now.height;
        free = Math.max(free, ms) + size / room(ms / 1000) * 1000;
        got.push({ at: free, size });
      }
    }
    if (ms % 250) continue;
    beats.push(ms);
    const missing = Math.max(0, free - ms);
    lags.push(missing);
    while (beats.length > 1 && beats[0] + (lags[beats[0] / 250] ?? 0) <= ms) way = lags[beats.shift() / 250];
    const lag = Math.max(way, ms - beats[0]);
    const recent = got.filter(({ at }) => at <= ms && at > ms - 1500);
    pace.feed({ late: null, most, lag, room: lag > 0 && recent.length ? recent.reduce((sum, { size }) => sum + size, 0) / 8 / 1.5 : null, used: got.filter(({ at }) => at > ms - 1000).reduce((sum, { size }) => sum + size, 0) }, ms);
  }
  return lags;
}
const part = (list, share) => [...list].sort((a, b) => a - b)[Math.floor((list.length - 1) * share)];

test('how good a picture is: as good as the line can take, and voices still get through', () => {
  const best = { height: 1080, rate: 60 };
  const quick = createPace(best);
  assert.deepEqual(quick.now, { bits: 1_500_000, height: 720, rate: 30, hold: false });
  assert.ok(part(onLine(quick, () => 50e6, { seconds: 8 }), 1) < 20);
  assert.deepEqual(quick.now, { bits: 8_000_000, height: 1080, rate: 60, hold: false });
  for (const [room, least] of [[5e6, 3e6], [1.5e6, 0.9e6], [0.7e6, 0.4e6], [0.4e6, 0.25e6]]) {
    const pace = createPace(best);
    const lags = onLine(pace, () => room).slice(40);
    assert.ok(pace.now.bits >= least && pace.now.bits <= room * 1.2, `${room}: ${pace.now.bits}`);
    assert.ok(part(lags, 0.5) < 120 && part(lags, 0.95) < 500, `${room}: ${part(lags, 0.5)} and ${part(lags, 0.95)} ms`);
  }
  // Someone else needs the line for a while.
  const pace = createPace(best);
  const lags = onLine(pace, (s) => (s > 20 && s < 40 ? 1e6 : 10e6), { seconds: 80 });
  assert.ok(part(lags.slice(4 * 25, 4 * 40), 0.9) < 600);
  assert.equal(pace.now.height, 1080);
  // As long as the picture hardly moves, nobody knows what the line can take. So it doesn't try more.
  const still = createPace(best);
  onLine(still, () => 50e6, { use: () => 0.05 });
  assert.equal(still.now.bits, 1_500_000);
  // The host has a limit, and never more than what was chosen.
  const limited = createPace({ height: 720, rate: 30 });
  onLine(limited, () => 50e6, { most: 250_000 });
  assert.equal(limited.now.bits, 1_840_000);
  const small = createPace({ height: 720, rate: 30 });
  onLine(small, () => 50e6);
  assert.deepEqual(small.now, { bits: 2_800_000, height: 720, rate: 30, hold: false });
  // With 15 pictures per second, more is left for each of them.
  const calm = createPace({ height: 1080, rate: 15 });
  assert.deepEqual(calm.now, { bits: 1_500_000, height: 1080, rate: 15, hold: false });
  onLine(calm, () => 50e6);
  assert.deepEqual(calm.now, { bits: 3_000_000, height: 1080, rate: 15, hold: false });
  const weak = createPace({ height: 720, rate: 15 });
  assert.ok(part(onLine(weak, () => 0.4e6).slice(40), 0.95) < 500);
  assert.equal(weak.now.rate, 15);
});

test('the pictures wait as long as the sound does', () => {
  const hold = createHold();
  assert.equal(hold.now, 40); // without sound, only for a moment
  hold.hear(280, 1000);
  assert.equal(hold.now, 280); // it has just begun
  hold.hear(340, 1250);
  assert.equal(hold.now, 300); // small differences bit by bit
  hold.hear(340, 1500);
  hold.hear(340, 1750);
  assert.equal(hold.now, 340);
  hold.hear(700, 2000);
  assert.equal(hold.now, 700); // after a gap, at once
  hold.hear(90_000, 2250); // whatever someone sends as the time
  assert.equal(hold.now, 1500);
  hold.hear(-90_000, 2500);
  assert.equal(hold.now, 40);
  hold.hear(300, 2750);
  hold.look(7000);
  assert.equal(hold.now, 300);
  for (let ms = 7800; ms < 16_000; ms += 500) hold.look(ms); // the sound has stopped
  assert.equal(hold.now, 40);
});

test('most of the others are late: less for everyone, and not twice for the same reason', () => {
  const pace = createPace({ height: 1080, rate: 30 });
  let now = 0;
  const feed = (late, more = {}) => { now += 1000; pace.feed({ late, most: 1e9, lag: 0, room: null, used: 1e9, ...more }, now); return pace.now.bits; };
  for (let i = 0; i < 10; i++) feed(20);
  assert.equal(pace.now.bits, 5_000_000);
  feed(600);
  const less = feed(600);
  assert.ok(less < 3_600_000);
  assert.equal(feed(400), less); // it gets better by itself
  assert.equal(feed(200), less);
  for (let i = 0; i < 30; i++) feed(20);
  assert.ok(pace.now.bits > less);
  // Something waits in your own line: that explains why they are late.
  const before = feed(20);
  const after = feed(900, { lag: 300, room: before / 8 });
  assert.ok(after < before);
  assert.equal(feed(900, { lag: 10 }), after);
});

test('sizes and clocks', () => {
  assert.deepEqual(fitSize(1920, 1080, 1080), { width: 1920, height: 1080 });
  assert.deepEqual(fitSize(3840, 2160, 1080), { width: 1920, height: 1080 });
  assert.deepEqual(fitSize(641, 401, 1080), { width: 642, height: 402 }); // never larger, but even
  const [tall, wide] = [fitSize(1080, 1920, 720), fitSize(5120, 1440, 720)];
  for (const { width, height } of [tall, wide]) assert.ok(width % 2 === 0 && height % 2 === 0 && Math.abs(width * height / (1280 * 720) - 1) < 0.01);
  assert.deepEqual(tall, { width: 720, height: 1280 });
  const clock = createClock();
  assert.equal(clock.feed(1000, 500_040), 0); // the clocks don't agree
  assert.equal(clock.feed(1020, 500_090), 30);
  assert.equal(clock.feed(1040, 500_060), 0); // this one was faster
  assert.equal(clock.due(2000), 501_020);
  for (let i = 0; i < 50; i++) clock.feed(2000 + i * 1000, 501_020 + i * 1010); // a clock that is a bit slow
  assert.ok(clock.feed(52_000, 551_530) < 450);
});

test('limits of the server: pieces, bytes, screens, tickets, and the upload that the host allows', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const world = rig();
  const screen = world.shareAs(world.seat(1));
  const viewer = world.watchAs(world.seat(2), 1);
  assert.throws(() => screen.hear(Uint8Array.of(9, 0, 0, 0, 0, 0, 0)), refusedWith('not-understood'));
  const large = packScreen(KEY, 1, new Uint8Array(SCREEN_LIMITS.picture), 0);
  for (let i = 0; i < 20; i++) screen.hear(large);
  assert.equal(viewer.line.kinds().length, 4); // the burst
  screen.hear(picture(NEXT, 1)); // it builds on one that was left out
  assert.equal(viewer.line.kinds().length, 4);
  world.time += 60_000;
  for (let i = 0; i < 2000; i++) screen.hear(tone(1, 1));
  assert.equal(viewer.line.kinds().length, 4 + SCREEN_LIMITS.burst);

  // A picture that stands on its own is asked for at most once a second. What comes too early isn't forgotten.
  const keys = () => screen.line.news().filter(({ kind }) => kind === 'key').length;
  world.time += 60_000;
  const before = keys();
  for (let i = 0; i < 5; i++) viewer.ask({ op: 'key' });
  assert.equal(keys(), before + 1);
  world.time += 1000;
  t.mock.timers.tick(1000);
  t.mock.timers.tick(1000);
  assert.equal(keys(), before + 2);

  for (const member of [3, 4, 5]) world.shareAs(world.seat(member));
  assert.throws(() => world.shareAs(world.seat(6)), refusedWith('screen-limit'));
  world.shareAs(world.seat(5)); // the same person again takes the place of the one before
  assert.deepEqual(world.closed, [['share 5', 'closing']]);
  for (let member = 10; member < 18; member++) world.shareAs(world.seat(member, member));
  assert.throws(() => world.shareAs(world.seat(20, 20)), refusedWith('screen-limit')); // on the whole server
  assert.throws(() => { for (let i = 0; i < 11; i++) world.screens.asks['screen.share'](world.seat(30, 30)); }, refusedWith('too-fast'));
  const { ticket } = world.screens.asks['screen.share'](world.seat(31, 31));
  world.time += SCREEN_LIMITS.ticketMs + 1;
  assert.throws(() => world.screens.open(world.client('x'), { ticket }), refusedWith('ticket-unknown'));

  // What the host allows is shared by all who watch, and with too many nobody would see anything.
  const mostNow = () => screen.line.news().findLast(({ kind }) => kind === 'watched').most;
  world.limit = 625_000;
  world.screens.review();
  assert.equal(mostNow(), 625_000);
  world.watchAs(world.seat(6), 1);
  assert.equal(mostNow(), 312_500);
  for (let member = 100; member < 113; member++) world.watchAs(world.seat(member), 1);
  assert.throws(() => world.watchAs(world.seat(200), 1), refusedWith('screen-full'));
  world.watchAs(world.seat(100), 3); // someone who only changes to another screen needs no more
  world.screens.close();
});

test('leaving: whoever goes takes their screen along, and what they watched', () => {
  const world = rig();
  const screen = world.shareAs(world.seat(1));
  const viewer = world.watchAs(world.seat(2), 1);
  assert.deepEqual([1, 2, 3].map(world.screens.of), [{ sharing: true }, { watching: 1 }, {}]);
  world.screens.gone(viewer.seat, 'closing');
  assert.deepEqual([world.screens.of(2), screen.line.news().at(-1).count], [{}, 0]);
  const other = world.watchAs(world.seat(3), 1);
  world.may = () => false;
  world.screens.review();
  assert.deepEqual(world.closed, [['watch 2', 'closing'], ['share 1', 'screen-not-allowed'], ['watch 3', 'screen-ended']]);
  assert.throws(() => world.shareAs(world.seat(1)), refusedWith('screen-not-allowed'));
  other.report();
  world.screens.ended(other.line); // both are gone already
  world.screens.close();
});

// ---- The app ----

async function appOn(t, link, name) {
  const app = await testApp(t);
  await app.listen();
  await app.ask('profile', { name, username: name.toLowerCase() });
  const { server } = await app.ask('join', { link });
  await until(() => app.last('server')?.state === 'online', 'the server');
  const line = async (path) => {
    const socket = new WebSocket(app.app.origin.replace('http', 'ws') + path, { headers: { origin: app.app.origin } });
    socket.binaryType = 'arraybuffer';
    Object.assign(socket, { pieces: [], needs: [] });
    socket.onmessage = ({ data }) => { if (typeof data === 'string') socket.needs.push(JSON.parse(data)); else socket.pieces.push(unpackScreen(new Uint8Array(data))); };
    socket.ended = new Promise((resolve) => { socket.onclose = () => resolve('closed'); });
    await new Promise((resolve) => { socket.onopen = resolve; });
    afterwards(t, () => socket.close());
    return socket;
  };
  return Object.assign(app, { server, line, you: () => app.last('server').you, talk: () => app.last('talk')?.talk, people: (channel) => app.last('server').channels.find(({ id }) => id === channel)?.people,
    join: async (channel) => { const { line: path } = await app.ask('voice/join', { server, channel, muted: false, deaf: false }); return line(path); } });
}

test('the app: sharing and watching, from page to page', async (t) => {
  const { link, channel } = await serverWith(t);
  const [tom, ina] = [await appOn(t, link, 'Tom'), await appOn(t, link, 'Ina')];
  assert.deepEqual([tom.last('server').screens, tom.last('server').upload, tom.last('server').channels[1].shares], [true, null, true]);
  assert.equal((await tom.ask('screen/share')).status, 422); // not without a channel
  const voices = [await tom.join(channel), await ina.join(channel)];
  await until(() => ina.people(channel)?.length === 2);
  assert.deepEqual([tom.talk().share, tom.talk().watch], [null, null]);

  const out = await tom.line((await tom.ask('screen/share')).line);
  await until(() => tom.talk().share?.state === 'on' && ina.people(channel).some(({ member, sharing }) => member === tom.you() && sharing), 'the screen');
  const { line: path } = await ina.ask('screen/watch', { member: tom.you() });
  await until(() => tom.talk().share.count === 1 && out.needs.some(({ key }) => key), 'the first wish');
  assert.deepEqual(out.needs.filter(({ count }) => count).at(-1), { count: 1, late: null, most: SCREEN_LIMITS.bytesPerSecond, lag: 0, room: null });
  // The first pictures are there before the page is. They wait for it.
  for (const piece of [picture(KEY, 10), picture(NEXT, 20), Uint8Array.of(9, 9), tone(20, 1)]) out.send(piece);
  await until(() => ina.talk().watch?.state === 'on');
  await new Promise((resolve) => setTimeout(resolve, 100));
  const into = await ina.line(path);
  out.send(picture(EXTRA, 30));
  await until(() => into.pieces.length === 4, 'the pictures');
  assert.deepEqual(into.pieces.map(({ kind, time }) => [kind, time]), [[KEY, 10], [NEXT, 20], [TONE, 20], [EXTRA, 30]]);
  assert.deepEqual(ina.talk().watch, { member: tom.you(), state: 'on' });
  assert.equal(ina.people(channel).find(({ member }) => member === ina.you()).watching, tom.you());
  into.send('late 450');
  into.send('late x');
  into.send('hello');
  await until(() => out.needs.some(({ late }) => late > 350 && late <= 450), 'how late it is');
  await until(() => out.needs.some(({ lag }) => lag > 0), 'an answer about your own line');
  const { length } = out.needs.filter(({ key }) => key);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  into.send('key');
  await until(() => out.needs.filter(({ key }) => key).length > length, 'another picture that stands on its own');

  // Without the page's line, nothing is shown any more.
  out.close();
  await until(() => tom.talk().share === null && ina.talk().watch === null, 'the end');
  assert.equal(await into.ended, 'closed');
  assert.equal(ina.last('talk').reason, null);
  assert.ok(voices.every((voice) => voice.readyState === WebSocket.OPEN));

  // Whoever is blocked can't be watched.
  await tom.line((await tom.ask('screen/share')).line);
  await until(() => ina.people(channel).some(({ sharing }) => sharing));
  await ina.ask('block', { server: ina.server, member: tom.you() });
  assert.equal((await ina.ask('screen/watch', { member: tom.you() })).status, 422);
  await ina.ask('unblock', { id: ina.last('blocked')[0].id });
  const last = await ina.line((await ina.ask('screen/watch', { member: tom.you() })).line);
  await ina.ask('screen/leave');
  assert.equal(await last.ended, 'closed');
  await tom.ask('voice/leave');
  await until(() => ina.people(channel).length === 1);
  assert.equal((await ina.ask('screen/sources')).status, 404); // that's for the window
});

test('the app: why a screen ends, and coming back after a loss', async () => {
  const [changes, needs, sessions] = [[], [], []];
  let problem = null;
  const parts = createAppScreens({ isBlocked: () => false, onChange: (reason) => changes.push(reason), onNeed: (news) => needs.push(news), onPiece: () => true, times: { retry: 5, tries: 3, look: 5 },
    async open(op) {
      if (problem) throw problem;
      const session = { op, waiting: 0, closed: false, sent: [], close() { session.closed = true; }, sendPiece: (data) => session.sent.push(data[0]), ask: async () => ({}) };
      sessions.push(session);
      return session;
    } });
  assert.equal(await parts.share(), true);
  sessions[0].onevent({ kind: 'watched', count: 2, late: 'x', most: 9e9 });
  sessions[0].onevent({ kind: 'watched', count: -1 });
  sessions[0].onevent({ kind: 'other' });
  assert.deepEqual([parts.snapshot().share, needs], [{ state: 'on', count: 2 }, [{ count: 2, late: null, most: SCREEN_LIMITS.bytesPerSecond, lag: 0, room: null }]]);

  // Your own line is the slow one: pictures are left out, and once it's free, one that stands on its own comes first.
  sessions[0].waiting = 2 * 1024 * 1024;
  for (const kind of [NEXT, TONE, KEY]) parts.send(kind === TONE ? tone(1, 1) : picture(kind, 1));
  await new Promise((resolve) => setTimeout(resolve, 20));
  sessions[0].waiting = 0;
  await until(() => needs.some(({ key }) => key));
  for (const kind of [KEY, NEXT]) parts.send(picture(kind, 1));
  assert.deepEqual(sessions[0].sent, [TONE, KEY, NEXT]);

  sessions[0].onclose(new Error('lost'));
  assert.equal(parts.snapshot().share.state, 'connecting');
  await until(() => sessions.length === 2 && parts.snapshot().share.state === 'on', 'the way back');
  sessions[1].onclose(new RefusedError('screen-stopped'));
  assert.equal(parts.snapshot().share, null);
  assert.equal(changes.at(-1), 'Someone who looks after this server has stopped your screen.');

  assert.equal(await parts.watch(5), true);
  sessions[2].onclose(new RefusedError('screen-ended'));
  assert.deepEqual([parts.snapshot().watch, changes.at(-1)], [null, null]); // the page sees that by itself
  await parts.share();
  problem = new Error('no way');
  sessions[3].onclose(new Error('lost'));
  await until(() => parts.snapshot().share === null, 'giving up');
  assert.match(changes.at(-1), /can’t see your screen any more/);
  await assert.rejects(parts.share(), /no way/);
  assert.equal(parts.snapshot().share, null);
  parts.end();
});

test('the window: the page may capture only what was just chosen from the list, after a click, in a voice channel', () => {
  const origin = 'http://127.0.0.1:50001';
  const right = { ownFrame: true, gesture: true, talking: true, origin, requester: `${origin}/`, chosen: choice('window:123:0', false, 1000), offered: ['screen:1:0', 'window:123:0'], now: 1500 };
  assert.equal(mayCapture(right), true);
  for (const wrong of [{ ownFrame: false }, { gesture: false }, { talking: false }, { requester: 'https://example.com/' }, { requester: undefined }, { chosen: null }, { chosen: choice('window:9:0', false, 1000) }, { offered: [] }, { now: 11_001 }]) assert.equal(mayCapture({ ...right, ...wrong }), false, JSON.stringify(wrong));
  assert.equal(mayCapture(), false);
});
