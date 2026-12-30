import assert from 'node:assert/strict';
import test from 'node:test';
import { createVault } from '../app/lib/vault.mjs';
import { packScreen, KEY, isScreenPiece } from '../shared/screen.mjs';
import { PAUSE, SOUND, unpackVoice } from '../shared/voice.mjs';
import { testApp } from './helpers/app.mjs';
import { FAST, createFakeTorNetwork, testTor } from './helpers/friends.mjs';
import { afterwards, temporaryFolder, testServer, until } from './helpers/world.mjs';

/** Private calls between two whole apps: ringing over the private chat, and talking through a server that both are on. */

const TIMES = { ring: 1500, forget: 2500, enter: 1500, ping: 800, calm: 60_000 };

/** Whole apps of people who can become friends. `start(name, links)` opens one and joins these servers. */
function world(t, options = {}) {
  const network = createFakeTorNetwork();
  return async (name, links = []) => {
    const rung = [];
    const one = await testApp(t, { vault: createVault(), desktop: { background() {}, startup: async () => null, call: (on) => { if (on) rung.push(name); } },
      friends: { folder: temporaryFolder(t), tor: await testTor(t, { network }), times: FAST, callTimes: { ...TIMES, ...options.times }, publishing: { publishTimeoutMs: 3000, settleMs: 200 } }, voice: { times: { ping: 100, pong: 2000, first: 50, retry: 100, giveUp: 1500 } } });
    await one.listen();
    await one.ask('profile', { name, username: name.toLowerCase() });
    for (const link of links) assert.equal((await one.ask('join', { link })).status, 200);
    const servers = () => one.events.filter(([kind]) => kind === 'server').map(([, value]) => value);
    const mine = { ...one, name, rung,
      friends: () => one.last('friends') ?? one.last('state').friends,
      call: () => one.last('call')?.call ?? null,
      end: () => one.last('call')?.end ?? null,
      talk: () => one.last('talk')?.talk ?? null,
      server: (id) => servers().findLast((server) => server.id === id),
      state: (wanted) => until(() => (one.last('call')?.call?.state ?? null) === wanted, `${name}’s call to be ${wanted}`),
      over: () => until(() => one.last('call') && one.last('call').call === null && one.last('call').end, `the end of ${name}’s call`),
      notes: () => one.ask('open', { server: 'friends', channel: 2 }).then(({ messages }) => messages.filter(({ call }) => call).map(({ from, call }) => ({ mine: from === 1, talked: call.ms !== null, declined: call.declined }))),
      async line(path) {
        const socket = new WebSocket(one.app.origin.replace('http', 'ws') + path, { headers: { origin: one.app.origin } });
        socket.binaryType = 'arraybuffer';
        socket.heard = [];
        socket.onmessage = ({ data }) => socket.heard.push(typeof data === 'string' ? data : new Uint8Array(data));
        socket.words = () => socket.heard.map((data) => { const { member, kind, bytes } = unpackVoice(data); return [member, kind, [...bytes]]; });
        socket.onerror = () => {};
        afterwards(t, () => socket.close());
        await new Promise((resolve) => { socket.onopen = socket.onclose = resolve; });
        return socket;
      },
      /** What the page does once both have agreed. */
      async enter(state = {}) { const { line } = await one.ask('call/enter', { muted: false, deaf: false, ...state }); return line && mine.line(line); } };
    return mine;
  };
}
async function befriend(maker, guest) {
  await maker.ask('friend/code');
  const { text } = await until(() => maker.friends().code?.state === 'ready' && maker.friends().code, 'the code');
  assert.equal((await guest.ask('friend/add', { code: text })).status, 200);
  for (const one of [maker, guest]) await until(() => one.friends().friends[0]?.calls === true, `the friend of ${one.name}`);
}
/** Two friends on the same server. */
async function pair(t, options) {
  const server = await testServer(t);
  const start = world(t, options);
  const mira = await start('Mira', [server.link]);
  const { link } = await mira.ask('invite', { server: server.id, uses: null, days: null });
  const tom = await start('Tom', [link]);
  await befriend(mira, tom);
  return { server, start, link, mira, tom };
}
async function talking(from, to) {
  assert.equal((await from.ask('call/start', { friend: 2 })).status, 200);
  await to.state('ringing');
  await to.ask('call/accept');
  await Promise.all([from.state('agreed'), to.state('agreed')]);
  const lines = await Promise.all([from.enter(), to.enter()]);
  await Promise.all([from.state('on'), to.state('on')]);
  return lines;
}
const sound = (...bytes) => Uint8Array.of(SOUND, ...bytes);

test('a call: ringing, accepting, talking, hanging up, and the note in the chat', async (t) => {
  const { server, mira, tom } = await pair(t);
  assert.equal((await mira.ask('call/start', { friend: 2 })).status, 200);
  await tom.state('ringing');
  await mira.state('ringing');
  assert.deepEqual([mira.call(), tom.call()], [{ friend: 2, caller: true, state: 'ringing', quiet: false, since: null }, { friend: 2, caller: false, state: 'ringing', quiet: false, since: null }]);
  assert.deepEqual([tom.rung, mira.rung], [['Tom'], []]);
  assert.deepEqual([mira.talk(), tom.talk()], [null, null]); // nobody is on the line before both want it
  await tom.ask('call/accept');
  await Promise.all([mira.state('agreed'), tom.state('agreed')]);
  const [here, there] = await Promise.all([mira.enter(), tom.enter({ muted: true })]);
  await Promise.all([mira.state('on'), tom.state('on')]);
  assert.deepEqual([mira.talk().server, mira.talk().channel, mira.talk().through], ['friends', 2, server.id]);
  await until(() => mira.talk().people.find(({ member }) => member === 2)?.muted, 'the state of Tom');
  assert.deepEqual(mira.talk().people.map(({ member, muted }) => [member, muted]).sort(), [[1, false], [2, true]]);

  here.send(sound(1, 2, 3));
  here.send(Uint8Array.of(PAUSE));
  await until(() => there.heard.length === 2, 'the sound');
  assert.deepEqual(there.words(), [[2, SOUND, [1, 2, 3]], [2, PAUSE, []]]);
  there.send(sound(9)); // muted
  await tom.ask('voice/state', { muted: false, deaf: false });
  there.send(sound(8));
  await until(() => here.heard.length === 1, 'the answer');
  assert.deepEqual(here.words(), [[2, SOUND, [8]]]);
  const { details } = await mira.ask('voice/details');
  assert.ok(details.sent > 0 && details.got > 0);

  await tom.ask('voice/leave'); // what the button does
  const [ended, hungUp] = [await mira.over(), await tom.over()];
  assert.deepEqual([ended.by, hungUp.by, ended.reason, hungUp.reason], ['friend', 'you', null, null]);
  assert.deepEqual([mira.talk(), tom.talk()], [null, null]);
  await until(async () => (await mira.notes()).length && (await tom.notes()).length, 'the notes');
  assert.deepEqual([await mira.notes(), await tom.notes()], [[{ mine: true, talked: true, declined: false }], [{ mine: false, talked: true, declined: false }]]);
  assert.equal(tom.friends().channels[0].unread, 0);
});

test('declining, giving up, and not answering', async (t) => {
  const { mira, tom } = await pair(t);
  await mira.ask('call/start', { friend: 2 });
  await tom.state('ringing');
  await tom.ask('call/end');
  assert.deepEqual([(await mira.over()).reason, (await tom.over()).by], ['Tom can’t talk right now.', 'you']);
  await until(async () => (await tom.notes()).length === 1);
  assert.deepEqual((await tom.notes())[0], { mine: false, talked: false, declined: true });
  assert.equal(tom.friends().channels[0].unread, 0); // Tom knows about it

  await mira.ask('call/start', { friend: 2 });
  await tom.state('ringing');
  await mira.ask('call/end');
  assert.deepEqual([(await tom.over()).by, (await mira.over()).by], ['friend', 'you']);
  await until(() => tom.friends().channels[0].unread === 1, 'the missed call');

  await mira.ask('call/start', { friend: 2 });
  await tom.state('ringing');
  await until(() => mira.end()?.reason === 'Tom didn’t answer.', 'the end of the ringing');
  await until(() => tom.friends().channels[0].unread === 2, 'the second missed call');
  assert.equal((await mira.notes()).length, 3);
});

test('two who call each other at the same moment are in one call at once', async (t) => {
  const { mira, tom } = await pair(t);
  await Promise.all([mira.ask('call/start', { friend: 2 }), tom.ask('call/start', { friend: 2 })]);
  await Promise.all([mira.state('agreed'), tom.state('agreed')]);
  assert.notEqual(mira.call().caller, tom.call().caller);
  const [here, there] = await Promise.all([mira.enter(), tom.enter()]);
  await Promise.all([mira.state('on'), tom.state('on')]);
  here.send(sound(4));
  await until(() => there.heard.length === 1);
  await mira.ask('call/end');
  await tom.over();
  assert.deepEqual([(await mira.notes()).length, (await tom.notes()).length], [1, 1]);
});

test('why a call can’t start: no server in common, switched off, offline, or looking offline', async (t) => {
  const start = world(t);
  const [one, two] = [await testServer(t), await testServer(t)];
  const mira = await start('Mira', [one.link]);
  const tom = await start('Tom');
  await befriend(mira, tom);
  // Mira’s app can’t know whether there is one. Tom’s app says so.
  assert.equal((await tom.ask('call/start', { friend: 2 })).code, 'no-server');
  assert.equal((await tom.ask('join', { link: two.link })).status, 200);
  assert.equal((await mira.ask('call/start', { friend: 2 })).status, 200);
  assert.deepEqual([(await mira.over()).code, tom.last('call').call, tom.rung], ['no-server', null, []]);
  assert.deepEqual([await mira.notes(), await tom.notes()], [[], []]);

  const { link } = await mira.ask('invite', { server: one.id, uses: null, days: null });
  assert.equal((await tom.ask('join', { link })).status, 200);
  await mira.ask('server/calls', { server: one.id, on: false });
  await until(() => mira.server(one.id).calls === false && tom.server(one.id).calls === false, 'the switch');
  assert.equal((await mira.ask('call/start', { friend: 2 })).code, 'no-server');
  assert.equal((await tom.ask('server/calls', { server: one.id, on: true })).code, 'not-allowed');
  await mira.ask('server/calls', { server: one.id, on: true });
  await until(() => mira.server(one.id).calls && tom.server(one.id).calls, 'the switch');

  await tom.ask('status', { status: 'hidden' });
  assert.equal((await tom.ask('call/start', { friend: 2 })).code, 'hidden');
  await until(() => !mira.friends().members[1].online, 'Tom to be offline');
  assert.match((await mira.ask('call/start', { friend: 2 })).error, /Tom is offline/);
  assert.equal((await mira.ask('call/start', { friend: 7 })).status, 422);
});

test('the host switches calls off, or the one who has called closes the app: the call ends for both', async (t) => {
  const { server, mira, tom } = await pair(t);
  await talking(mira, tom);
  await mira.ask('server/calls', { server: server.id, on: false });
  assert.match((await tom.over()).reason, /switched private calls off/);
  await mira.over();
  await mira.ask('server/calls', { server: server.id, on: true });
  await until(() => tom.server(server.id).calls && mira.server(server.id).calls);
  await talking(tom, mira);
  await tom.app.close();
  assert.equal((await mira.over()).by, 'friend');
});

test('do not disturb and calling all the time: it’s shown, and doesn’t ring', async (t) => {
  const { mira, tom } = await pair(t);
  await tom.ask('status', { status: 'busy' });
  await mira.ask('call/start', { friend: 2 });
  await tom.state('ringing');
  assert.deepEqual([tom.call().quiet, tom.rung], [true, []]);
  await mira.ask('call/end');
  await tom.over();
  await tom.ask('status', { status: 'online' });
  for (let ring = 2; ring <= 6; ring++) {
    await mira.ask('call/start', { friend: 2 });
    await tom.state('ringing');
    assert.equal(tom.call().quiet, ring > 5, String(ring));
    await mira.ask('call/end');
    await tom.over();
  }
  assert.equal(tom.rung.length, 4);
});

test('busy, the end of a friendship, and a call that nobody comes to', async (t) => {
  const { start, link, mira, tom } = await pair(t);
  const ina = await start('Ina', [link]);
  await ina.ask('friend/code');
  const { text } = await until(() => ina.friends().code?.state === 'ready' && ina.friends().code);
  await tom.ask('friend/add', { code: text });
  await until(() => ina.friends().friends[0]?.calls && tom.friends().friends[1]?.calls);
  await talking(mira, tom);
  await ina.ask('call/start', { friend: 2 });
  assert.equal((await ina.over()).reason, 'Tom is in another call.');
  assert.equal(tom.call().state, 'on');
  await until(() => tom.friends().channels.find(({ id }) => id === 3).unread === 1, 'the missed call from Ina');
  await mira.ask('friend/remove', { friend: 2 });
  await Promise.all([mira.over(), tom.over()]);

  await ina.ask('call/start', { friend: 2 });
  await tom.state('ringing');
  await tom.ask('call/accept');
  await ina.state('agreed'); // and neither page comes
  const ends = [await ina.over(), await tom.over()];
  assert.ok(ends.some(({ reason }) => /didn’t work/.test(reason))); // the other one may have heard first that it's over
});

test('calling someone ends what you’re in: a voice channel, and a call with someone else', async (t) => {
  const { server, start, link, mira, tom } = await pair(t);
  const ina = await start('Ina', [link]);
  await ina.ask('friend/code');
  const { text } = await until(() => ina.friends().code?.state === 'ready' && ina.friends().code);
  await tom.ask('friend/add', { code: text });
  await until(() => ina.friends().friends[0]?.calls && tom.friends().friends[1]?.calls);
  await mira.ask('channel/create', { server: server.id, name: 'Lounge', topic: '', kind: 'voice' });
  const lounge = await until(() => tom.server(server.id).channels.find(({ name }) => name === 'Lounge'), 'the channel');
  const inside = () => mira.server(server.id).channels.find(({ id }) => id === lounge.id).people.length;
  const enter = () => tom.ask('voice/join', { server: server.id, channel: lounge.id, muted: false, deaf: false });

  // Nobody can be called: you stay where you are.
  assert.equal((await enter()).status, 200);
  await until(() => inside() === 1, 'Tom in the channel');
  assert.equal((await tom.ask('call/start', { friend: 7 })).status, 422);
  assert.equal(tom.talk().channel, lounge.id);

  // It doesn't wait until the friend accepts.
  await tom.ask('call/start', { friend: 2 });
  assert.equal(tom.talk(), null);
  await until(() => inside() === 0, 'the empty channel');
  await mira.state('ringing');

  // Someone else instead, while it still rings, and in the middle of a call.
  await tom.ask('call/start', { friend: 3 });
  assert.equal((await mira.over()).by, 'friend');
  await ina.state('ringing');
  assert.equal(tom.call().friend, 3);
  await ina.ask('call/accept');
  await Promise.all([tom.state('agreed'), ina.state('agreed')]);
  await Promise.all([tom.enter(), ina.enter()]);
  await Promise.all([tom.state('on'), ina.state('on')]);
  await tom.ask('call/start', { friend: 2 });
  assert.equal((await ina.over()).by, 'friend');
  await mira.state('ringing');
  assert.deepEqual([tom.call().friend, tom.talk()], [2, null]);
  await mira.ask('call/accept');
  await Promise.all([tom.state('agreed'), mira.state('agreed')]);
  await Promise.all([tom.enter(), mira.enter()]);
  await Promise.all([tom.state('on'), mira.state('on')]);
  await tom.ask('call/end');
  await mira.over();

  // Someone is calling you, and you call another friend. That's a no.
  await mira.ask('call/start', { friend: 2 });
  await tom.state('ringing');
  await tom.ask('call/start', { friend: 3 });
  assert.equal((await mira.over()).reason, 'Tom can’t talk right now.');
  await ina.state('ringing');
  await tom.ask('call/end');
  await ina.over();
});

test('a screen in a call: encrypted on the way, and the other one sees it', async (t) => {
  const { mira, tom } = await pair(t);
  await talking(mira, tom);
  const { line: up } = await mira.ask('screen/share');
  const share = await mira.line(up);
  await until(() => tom.talk().people.find(({ member }) => member === 2)?.sharing, 'the news');
  const { line: down } = await tom.ask('screen/watch', { member: 2 });
  const watch = await tom.line(down);
  await until(() => share.heard.some((news) => typeof news === 'string' && JSON.parse(news).count === 1), 'the watcher');
  const picture = packScreen(KEY, 5, new Uint8Array(200_000).fill(3), 0);
  share.send(picture);
  await until(() => watch.heard.length, 'the picture');
  assert.ok(isScreenPiece(watch.heard[0]));
  assert.deepEqual(Buffer.from(watch.heard[0]), Buffer.from(picture));
  await until(() => mira.talk().people.find(({ member }) => member === 2)?.watching === 1);
  await mira.ask('screen/stop');
  await until(() => !tom.talk().people.some(({ sharing }) => sharing));
  assert.equal(tom.call().state, 'on');
});

test('a lost connection: the call goes on, and ends if nobody comes back', async (t) => {
  const server = await testServer(t);
  const start = world(t);
  const mira = await start('Mira', [server.link]);
  const { link } = await mira.ask('invite', { server: server.id, uses: null, days: null });
  const tom = await start('Tom', [link]);
  await befriend(mira, tom);
  const [here, there] = await talking(mira, tom);
  await server.close();
  await until(() => mira.talk().state !== 'on', 'the loss');
  const again = await testServer(t, { folder: server.folder, port: server.port });
  await until(() => [mira, tom].every((one) => one.talk()?.state === 'on' && one.talk().people.length === 2), 'both to be back');
  here.send(sound(6));
  await until(() => there.heard.length === 1);
  await again.close();
  // Both give up at almost the same moment. Whoever is first knows why, and tells the other one that it's over.
  const ends = await Promise.all([mira.over(), tom.over()]);
  assert.ok(ends.some(({ reason }) => /connection was lost/.test(reason)), JSON.stringify(ends));
  for (const { by, reason } of ends) assert.ok(by === 'friend' || /connection was lost/.test(reason), JSON.stringify(ends));
  assert.equal((await mira.notes())[0].talked, true);
});
