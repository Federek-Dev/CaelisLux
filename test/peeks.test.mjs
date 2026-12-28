import assert from 'node:assert/strict';
import test from 'node:test';
import { socksConnect } from '../app/lib/friends/tor.mjs';
import { createPeeks } from '../app/lib/peeks.mjs';
import { randomBytes, toBase64Url } from '../shared/crypto.mjs';
import { makeInviteLink, parseInviteLink } from '../shared/link.mjs';
import { RefusedError } from '../shared/protocol.mjs';
import { openSession } from '../shared/session.mjs';
import { connectWebSocket } from '../node/websocket.mjs';
import { createFakeTorNetwork, testTor } from './helpers/friends.mjs';
import { person, testServer, until } from './helpers/world.mjs';

/** The numbers on the card of an invite. What the host may learn is in SECURITY.md, under "Links in messages". */

const calm = () => new Promise((resolve) => setTimeout(resolve, 80));

/** A server with Mira as its owner, and someone's app that looks at its invites. */
async function setUp(t, options = {}, given = {}) {
  const server = await testServer(t, { name: 'Moon Club', ...options });
  const owner = await person('Mira').signIn(t, { link: server.link, can: ['approval', 'only-calls'] });
  const invite = async (wish = {}) => {
    const { addresses, invite: { code, id } } = await owner.ask('invite.create', wish);
    return { id, link: makeInviteLink({ serverId: server.id, addresses, code }) };
  };
  const tor = await testTor(t, { network: createFakeTorNetwork() });
  await tor.start();
  await until(() => tor.where(), 'Tor');
  const me = { news: [], ways: [], hidden: false, runs: true, mine: [], time: 1_000_000_000 };
  me.peeks = createPeeks({ app: '0.0.0', knows: (id) => me.mine.includes(id), hidden: () => me.hidden, torRuns: () => me.runs, now: () => me.time, onNews: (news) => me.news.push(news), outside: () => true,
    through({ host, port, signal }) { me.ways.push(`${host}:${port}`); return socksConnect({ socks: tor.where().socks, host, port, server: true, signal }); }, ...given });
  t.after(() => me.peeks.stop());
  return { server, owner, invite, me };
}

test('two numbers for someone who doesn’t say who they are, always through Tor', async (t) => {
  const { server, owner, invite, me } = await setUp(t);
  const { link } = await invite({ uses: 2 });
  const { serverId, code } = parseInviteLink(link);
  const tom = await person('Tom').signIn(t, { link });
  await tom.ask('me.status', { status: 'hidden' });
  owner.events.length = 0;
  me.peeks.look(link);
  me.peeks.look(link); // once is enough
  await until(() => me.news.length, 'the numbers');
  assert.deepEqual(me.news, [{ server: serverId, code, members: 2, online: 1 }]); // whoever looks offline isn't given away
  assert.deepEqual(me.ways, [`127.0.0.1:${server.port}`]);
  await calm();
  assert.deepEqual(owner.events, []); // nobody has come
  assert.equal((await owner.ask('invite.list')).invites[0].uses, 1); // and the invite isn't used
  // The same answer counts for five minutes.
  me.peeks.look(link);
  assert.deepEqual([me.news.length, me.ways.length], [2, 1]);
  me.time += 5 * 60_000 + 1;
  await tom.ask('me.status', { status: 'online' });
  me.peeks.look(link);
  await until(() => me.news.length === 3, 'new numbers');
  assert.equal(me.news[2].online, 2);
});

test('an invite that doesn’t work any more', async (t) => {
  const { owner, invite, me } = await setUp(t);
  const { link, id } = await invite();
  await owner.ask('invite.revoke', { invite: id });
  me.peeks.look(link);
  await until(() => me.news.length, 'the answer');
  assert.equal(me.news[0].gone, true);
});

test('when nobody is asked: while you look offline, without Tor, at home, for your own servers and for those only for calls', async (t) => {
  const { server, invite, me } = await setUp(t);
  const { link } = await invite();
  me.hidden = true;
  me.peeks.look(link);
  Object.assign(me, { hidden: false, runs: false });
  me.peeks.look(link);
  Object.assign(me, { runs: true, mine: [server.id] });
  me.peeks.look(link);
  me.mine = [];
  me.peeks.look(makeInviteLink({ ...parseInviteLink(link), about: { name: 'Calls', only: 'calls' } }));
  assert.throws(() => me.peeks.look('nonsense'));
  await calm();
  assert.deepEqual([me.news, me.ways], [[], []]);
  const inside = await setUp(t, {}, { outside: undefined });
  inside.me.peeks.look((await inside.invite()).link); // 127.0.0.1
  await calm();
  assert.deepEqual(inside.me.ways, []);
  // Looking offline also ends what is on its way.
  me.peeks.look(link);
  me.hidden = true;
  me.peeks.stop();
  await calm();
  assert.deepEqual(me.news, []);
});

test('many links can’t make an app knock everywhere', async (t) => {
  const { invite, me } = await setUp(t);
  const { link } = await invite();
  const others = Array.from({ length: 30 }, () => makeInviteLink({ ...parseInviteLink(link), code: toBase64Url(randomBytes(16)) }));
  for (const other of others) me.peeks.look(other);
  await until(() => me.news.length === 9, 'the first and the last eight');
  await calm();
  for (const other of others.slice(0, 5)) me.peeks.look(other);
  await calm();
  assert.equal(me.ways.length, 10);
});

test('a server only for calls tells nothing, and the owner’s link neither', async (t) => {
  const { server, invite, me } = await setUp(t, { onlyCalls: true });
  const peek = async (link) => {
    const { serverId, addresses: [address], code } = parseInviteLink(link);
    const connection = await connectWebSocket({ host: address.split(':')[0], port: Number(address.split(':')[1]), path: '/caelislux' });
    return openSession({ connection, serverId, peek: { code }, app: '0.0.0' });
  };
  const { link } = await invite();
  await assert.rejects(peek(link), (error) => error instanceof RefusedError && error.code === 'only-calls');
  me.peeks.look(link); // this link doesn't say what the server is
  await until(() => me.ways.length, 'the question');
  await calm();
  assert.deepEqual(me.news, []);
  const other = await setUp(t);
  await assert.rejects(peek(other.server.link), (error) => error.code === 'invite-unknown');
  assert.ok(server.link);
});
