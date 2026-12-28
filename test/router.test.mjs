import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshAddresses } from '../app/lib/servers.mjs';
import { isInside, keepPortOpen } from '../server/lib/router.mjs';
import { startServer } from '../server/lib/server.mjs';
import { fakeRouter } from './helpers/router.mjs';
import { afterwards, person, temporaryFolder } from './helpers/world.mjs';

/** Opens port 47480 at this router. Gives the results so far, and closes again. */
async function open(t, router, more = {}) {
  const results = [];
  const first = Promise.withResolvers();
  const opened = keepPortOpen({ port: 47480, target: router.target, wait: 200, onResult: (result) => { results.push(result); first.resolve(result); }, ...more });
  afterwards(t, () => opened.close());
  await first.promise;
  return { results, close: () => opened.close() };
}

test('opens the port on the router, and closes it again', async (t) => {
  const router = await fakeRouter(t);
  const { results, close } = await open(t, router);
  assert.deepEqual(results, [{ state: 'open', address: '203.0.113.7' }]);
  assert.deepEqual(router.mappings.get('47480'), { client: '127.0.0.1', label: 'CaelisLux', lease: 3600 });
  await close();
  assert.equal(router.mappings.size, 0);
});

test('notices a new address from outside, and renews its rule', async (t) => {
  const router = await fakeRouter(t);
  const { results } = await open(t, router, { every: 400 });
  router.address = '203.0.113.8';
  router.mappings.clear(); // it was restarted
  while (results.length < 2) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(results[1], { state: 'open', address: '203.0.113.8' });
  assert.equal(router.mappings.size, 1);
});

test('gets along with routers that only know rules without an end', async (t) => {
  const router = await fakeRouter(t, { forever: true });
  assert.equal((await open(t, router)).results[0].state, 'open');
  assert.equal(router.mappings.get('47480').lease, 0);
});

test('leaves the rules of the host and of other devices alone', async (t) => {
  const own = await fakeRouter(t);
  own.mappings.set('47480', { client: '127.0.0.1', label: 'my rule', lease: 0 });
  const { results, close } = await open(t, own);
  assert.equal(results[0].state, 'open');
  await close();
  assert.deepEqual(own.mappings.get('47480'), { client: '127.0.0.1', label: 'my rule', lease: 0 });
  assert.ok(!own.asked.includes('AddPortMapping') && !own.asked.includes('DeletePortMapping'));

  const other = await fakeRouter(t);
  other.mappings.set('47480', { client: '192.168.1.9', label: 'game', lease: 0 });
  const second = await open(t, other);
  assert.equal(second.results[0].state, 'taken');
  await second.close();
  assert.equal(other.mappings.get('47480').client, '192.168.1.9');
  assert.equal((await open(t, await fakeRouter(t, { conflict: true }))).results[0].state, 'taken');
});

test('says why friends can’t get in', async (t) => {
  assert.deepEqual((await open(t, await fakeRouter(t, { address: '100.72.3.4' }))).results, [{ state: 'shared', address: '100.72.3.4' }]);
  assert.equal((await open(t, await fakeRouter(t, { refuses: true }))).results[0].state, 'refused');
  // An answer that leads to another device doesn't count, and nonsense isn't an address.
  assert.deepEqual((await open(t, await fakeRouter(t, { location: 'http://203.0.113.50/igd.xml' }))).results, [{ state: 'none', address: null }]);
  assert.deepEqual((await open(t, await fakeRouter(t, { address: '&lt;b&gt;' }))).results, [{ state: 'open', address: null }]);
  assert.deepEqual(['10.1.2.3', '172.16.0.1', '192.168.1.1', '100.64.0.1', '169.254.1.1', '127.0.0.1', '0.0.0.0', '224.0.0.1'].filter((address) => !isInside(address)), []);
  assert.deepEqual(['83.8.73.42', '172.32.0.1', '100.128.0.1', '192.169.0.1'].filter(isInside), []);
});

test('invites and apps get the address from outside by themselves', async (t) => {
  const router = await fakeRouter(t);
  const folder = temporaryFolder(t);
  const start = async (more) => {
    const states = [];
    const server = await startServer({ folder, port: 0, local: true, onRouter: ({ state }) => states.push(state), ...more });
    afterwards(t, () => server.close());
    return { server, states };
  };
  const { server, states } = await start({ openPort: true, router: router.target });
  while (!states.length) await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const mira = person('Mira');
  const session = await mira.signIn(t, { link: server.link });
  const outside = `203.0.113.7:${server.port}`;
  assert.deepEqual(session.welcome.server.addresses, [outside, `127.0.0.1:${server.port}`]);
  assert.deepEqual((await session.ask('invite.create', {})).addresses, [outside, `127.0.0.1:${server.port}`]);
  await server.close();
  assert.equal(router.mappings.size, 0);
  assert.deepEqual((await start({ openPort: true })).states, ['none']); // never the real router in tests
});

test('apps keep the addresses that the server names, and no old numbers', () => {
  const now = ['home.freemyip.com:47480', '203.0.113.8:47480', '192.168.1.201:47480'];
  assert.deepEqual(freshAddresses('192.168.1.201:47480', now, ['203.0.113.7:47480', 'old.example.org:47480', '[2001:db8::1]:47480']),
    ['192.168.1.201:47480', 'home.freemyip.com:47480', '203.0.113.8:47480', 'old.example.org:47480']);
  assert.deepEqual(freshAddresses('203.0.113.7:47480', undefined, ['203.0.113.7:47480', '192.168.1.5:47480']), ['203.0.113.7:47480', '192.168.1.5:47480']); // an older server
  assert.deepEqual(freshAddresses('203.0.113.7:47480', ['127.0.0.1:1', 'http://x', 5, null], []), ['203.0.113.7:47480']);
  assert.equal(freshAddresses('203.0.113.7:47480', Array.from({ length: 50 }, (_, index) => `h${index}.org`), []).length, 8);
});
