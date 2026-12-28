import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { connectWebSocket } from '../node/websocket.mjs';
import { MOST_SEALED, NO, SEAL, SEALED, STEP, isRoom, isSealedPiece, readCall } from '../shared/calls.mjs';
import { makeInviteLink } from '../shared/link.mjs';
import { RefusedError, SOCKET_PATH } from '../shared/protocol.mjs';
import { KEY, isScreenPiece } from '../shared/screen.mjs';
import { openSession } from '../shared/session.mjs';
import { SOUND } from '../shared/voice.mjs';
import { afterwards, person, testServer, until } from './helpers/world.mjs';

/** Private calls: the server's part. */

const codeOf = (work) => work.then(() => null, (error) => (error instanceof RefusedError ? error.code : `not refused: ${error.message}`));
const newRoom = () => randomBytes(16).toString('base64url');
const sealed = (fill, steps = 1) => { const data = new Uint8Array(1 + SEAL + STEP * steps).fill(fill); data[0] = SEALED; return data; };

async function serverWith(t, ...names) {
  const server = await testServer(t);
  const owner = await person('Mira').signIn(t, { link: server.link });
  const { invite, addresses } = await owner.ask('invite.create', {});
  const link = makeInviteLink({ serverId: server.id, addresses, code: invite.code });
  const members = [];
  for (const name of names) members.push(await person(name).signIn(t, { link }));
  return { server, owner, members };
}
/** A connection of its own, for sound or for a screen. */
async function line(t, server, way) {
  const connection = await connectWebSocket({ host: '127.0.0.1', port: server.port, path: SOCKET_PATH });
  afterwards(t, () => connection.close());
  const session = await openSession({ connection, serverId: server.id, ...way, app: '0.0.0' });
  Object.assign(session, { heard: [], events: [] });
  session.onsound = (data) => session.heard.push(data);
  session.onevent = (event) => session.events.push(event);
  session.ended = new Promise((resolve) => { session.onclose = resolve; });
  return session;
}
async function call(t, server, member, room, state = { muted: false, deaf: false }) {
  const { ticket } = await member.ask('call.join', { room });
  return line(t, server, { voice: { ticket, ...state } });
}
const people = (session) => session.events.findLast(({ kind }) => kind === 'call')?.people;

test('what a friend may say about a call, and what can be a sealed piece', () => {
  const [id, key, mark] = [newRoom(), randomBytes(32).toString('base64url'), newRoom()];
  assert.deepEqual(readCall({ t: 'call', step: 'ask', id, key, places: [{ mark, ms: 12, more: 1 }], more: 1 }), { step: 'ask', id, key, places: [{ mark, ms: 12 }] });
  assert.deepEqual(readCall({ step: 'yes', id, mark }), { step: 'yes', id, mark });
  assert.deepEqual([readCall({ step: 'no', id, why: NO[1] }).why, readCall({ step: 'no', id, why: 'something new' }).why], ['busy', 'declined']);
  assert.deepEqual([readCall({ step: 'rings', id, why: 1 }), readCall({ step: 'end', id })], [{ step: 'rings', id }, { step: 'end', id }]);
  for (const wrong of [{ step: 'ask', id, key }, { step: 'ask', id, key: mark, places: [] }, { step: 'ask', id, key, places: Array(201).fill({ mark, ms: 1 }) }, { step: 'ask', id, key, places: [{ mark, ms: -1 }] },
    { step: 'ask', id, key, places: [{ mark: 'x', ms: 1 }] }, { step: 'yes', id }, { step: 'later', id }, { step: 'end' }, { step: 'end', id: 7 }]) assert.equal(readCall(wrong), null, JSON.stringify(wrong).slice(0, 90));

  assert.deepEqual([sealed(1), sealed(1, 8), sealed(1, 9), sealed(1).subarray(0, -1), Uint8Array.of(SOUND, 1), new Uint8Array(0)].map(isSealedPiece), [true, true, false, false, false, false]);
  assert.equal(sealed(1, 8).length, MOST_SEALED);
  assert.deepEqual([newRoom(), 'x', 7, null, `${newRoom()}A`].map(isRoom), [true, false, false, false, false]);
});

test('a call: both hear each other, and nobody else on the server learns of it', async (t) => {
  const { server, owner, members: [tom, ina] } = await serverWith(t, 'Tom', 'Ina');
  const room = newRoom();
  const mira = await call(t, server, owner, room);
  await until(() => people(mira)?.length === 1, 'the news that Mira is there');
  const first = await call(t, server, tom, room, { muted: true, deaf: false });
  await until(() => people(mira)?.length === 2 && people(first)?.length === 2, 'both');
  assert.deepEqual(people(mira), [{ member: owner.welcome.you, muted: false, deaf: false, silenced: false }, { member: tom.welcome.you, muted: true, deaf: false, silenced: false }]);
  assert.deepEqual([mira.events.at(-1).you, first.events.at(-1).you], [owner.welcome.you, tom.welcome.you]);

  mira.sendSound(sealed(5));
  first.sendSound(sealed(6)); // that Tom is muted is a matter of his app: the server can't look into it
  await until(() => mira.heard.length && first.heard.length, 'the sound');
  assert.deepEqual([first.heard[0], mira.heard[0]].map((data) => [new DataView(data.buffer, data.byteOffset).getUint32(0), data[4], data[5], data.length]), [[owner.welcome.you, SEALED, 5, 25 + STEP], [tom.welcome.you, SEALED, 6, 25 + STEP]]);
  await first.ask('state', { muted: false, deaf: false });
  await until(() => people(mira)[1].muted === false);

  await ina.ask('ping');
  assert.deepEqual(ina.events.filter(({ kind }) => ['voice', 'call'].includes(kind)), []);
  assert.equal(await codeOf(call(t, server, ina, room)), 'voice-full'); // even someone who knew the room
  const { channel } = await owner.ask('channel.create', { name: 'Talk', kind: 'voice' });
  assert.deepEqual((await ina.next('channels')).channels.find(({ id }) => id === channel).people, []);

  // Whoever loses the connection can come back, and the other one stays.
  first.close();
  await until(() => people(mira).length === 1);
  const again = await call(t, server, tom, room);
  await until(() => people(mira).length === 2);
  // Hanging up ends it for both.
  await again.ask('end');
  assert.equal((await mira.ended).code, 'call-ended');
});

test('sound that isn’t encrypted never gets through, and a call isn’t a channel', async (t) => {
  const { server, owner, members: [tom] } = await serverWith(t, 'Tom');
  const room = newRoom();
  const [mira, first] = [await call(t, server, owner, room), await call(t, server, tom, room)];
  first.sendSound(Uint8Array.of(SOUND, 1, 2, 3));
  assert.equal((await first.ended).code, 'not-understood');
  assert.deepEqual(mira.heard, []);
  for (const wrong of ['x', 5, null, undefined]) assert.equal(await codeOf(tom.ask('call.join', { room: wrong })), 'not-understood');

  const { channel } = await owner.ask('channel.create', { name: 'Talk', kind: 'voice' });
  const { ticket } = await tom.ask('voice.join', { channel });
  const inChannel = await line(t, server, { voice: { ticket, muted: false, deaf: false } });
  assert.equal(await codeOf(inChannel.ask('end')), 'not-understood');
  inChannel.sendSound(sealed(1));
  assert.equal((await inChannel.ended).code, 'not-understood');
  // One place for everyone: going into a channel ends the part in the call.
  const { ticket: other } = await owner.ask('voice.join', { channel });
  await line(t, server, { voice: { ticket: other, muted: false, deaf: false } });
  assert.equal((await mira.ended).code, 'voice-elsewhere');
});

test('those who look after the server have no say in a call, but the host can switch calls off', async (t) => {
  const { server, owner, members: [tom, ina] } = await serverWith(t, 'Tom', 'Ina');
  assert.equal(owner.welcome.server.calls, true);
  const room = newRoom();
  const [first, second] = [await call(t, server, tom, room), await call(t, server, ina, room)];
  await until(() => people(first)?.length === 2);
  await owner.ask('voice.disconnect', { member: tom.welcome.you });
  await owner.ask('voice.mute', { member: tom.welcome.you, on: true });
  const { ticket } = await first.ask('screen.share');
  const share = await line(t, server, { screen: { ticket } });
  await until(() => people(second)?.find(({ sharing }) => sharing));
  await owner.ask('screen.stop', { member: tom.welcome.you });
  first.sendSound(sealed(3));
  await until(() => second.heard.length === 1, 'the sound');
  assert.deepEqual([first.closed, share.closed, people(second)[0].silenced, people(second)[0].sharing], [false, false, false, true]);

  assert.equal(await codeOf(tom.ask('server.calls', { on: false })), 'not-allowed');
  assert.equal(await codeOf(owner.ask('server.calls', { on: 1 })), 'not-understood');
  await owner.ask('server.calls', { on: false });
  assert.deepEqual([(await first.ended).code, (await second.ended).code], ['calls-off', 'calls-off']);
  assert.equal((await until(() => tom.events.findLast(({ kind }) => kind === 'server'))).calls, false);
  assert.equal(await codeOf(tom.ask('call.join', { room })), 'calls-off');
  await owner.ask('server.calls', { on: true });
  await call(t, server, tom, room);
});

test('a screen in a call: only the other one can watch it, and only encrypted', async (t) => {
  const { server, owner, members: [tom, ina] } = await serverWith(t, 'Tom', 'Ina');
  const [room, elsewhere] = [newRoom(), newRoom()];
  const [mira, first, second] = [await call(t, server, owner, room), await call(t, server, tom, room), await call(t, server, ina, elsewhere)];
  const share = await line(t, server, { screen: { ticket: (await mira.ask('screen.share')).ticket } });
  await until(() => people(first)?.find(({ member }) => member === owner.welcome.you).sharing);
  assert.equal(await codeOf(second.ask('screen.watch', { member: owner.welcome.you })), 'screen-ended');
  const watch = await line(t, server, { screen: { ticket: (await first.ask('screen.watch', { member: owner.welcome.you })).ticket } });
  await until(() => share.events.some(({ kind }) => kind === 'key'), 'someone who watches');
  const piece = new Uint8Array(5 + 1 + SEAL + 40).fill(9);
  piece[0] = KEY;
  assert.deepEqual([isScreenPiece(piece, SEAL), isScreenPiece(piece.subarray(0, 6 + SEAL), SEAL)], [true, false]);
  share.sendPiece(piece);
  await until(() => watch.heard.length === 1, 'the picture');
  assert.deepEqual([...watch.heard[0]], [...piece]);
  share.sendPiece(Uint8Array.of(KEY, 0, 0, 0, 1, 0, 5, 5)); // one that isn't encrypted is too short
  assert.equal((await share.ended).code, 'not-understood');
});

test('a member who has to leave is out of the call too', async (t) => {
  const { server, owner, members: [tom, ina] } = await serverWith(t, 'Tom', 'Ina');
  const room = newRoom();
  const [first, second] = [await call(t, server, tom, room), await call(t, server, ina, room)];
  await owner.ask('member.kick', { member: tom.welcome.you });
  assert.equal((await first.ended).code, 'removed');
  await until(() => people(second)?.length === 1);
  second.sendSound(sealed(1));
  await second.ask('ping');
});
