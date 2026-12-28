import { createFriends } from '../../app/lib/friends/friends.mjs';
import { createProfile } from '../../app/lib/profile.mjs';
import { createFakeTorNetwork, startFakeTor } from './fake-tor.mjs';
import { afterwards, person, temporaryFolder, testServer, until } from './world.mjs';

export { createFakeTorNetwork };

/** What builtin-tor.mjs offers, with the stand-in for Tor behind it. */
export async function testTor(t, options = {}) {
  const fake = await startFakeTor(options);
  afterwards(t, () => fake.close());
  let state = { state: 'stopped', progress: 0, problem: null };
  const listeners = new Set();
  const set = (next, problem = null) => { state = { state: next, progress: next === 'ready' ? 100 : 0, problem }; for (const listener of [...listeners]) listener(state); };
  return { fake, set, starts: 0,
    /** A new Tor process doesn't remember which addresses it didn't find. */
    async start() { this.starts++; fake.newIdentity(); set('starting'); setTimeout(() => { if (state.state === 'starting') set('ready'); }, 5); },
    async stop() { set('stopped'); fake.dropControlConnections(); },
    status: () => state,
    where: () => (state.state === 'ready' ? { control: { host: '127.0.0.1', port: fake.controlPort }, socks: { host: '127.0.0.1', port: fake.socksPort }, readCookie: fake.readCookie } : null),
    onChange(listener) { listeners.add(listener); return () => listeners.delete(listener); } };
}

export const FAST = { meet: 1500, retry: [30, 60, 120], notFound: 200, tor: [30, 60], settled: 50, eager: 0, spread: 10, knock: 200, poll: [100, 200, 400],
  leave: 30, leaveSoon: 10, acquaint: 600, acquaintMost: 20_000, idle: 300, goodbye: 20, post: [50, 100, 200], visit: [50, 100], trouble: 300, torTrouble: 300, drive: 50, patience: 20_000, mailbox: 5000, mailboxReach: 4000, mailboxStart: 300, choose: 10_000 };

/** Someone with friends. `start()` opens the app again with the same data after `stop()`. */
export async function friendly(t, name, { network, account = {}, folder = temporaryFolder(t), times = {}, tor = {}, store = {}, places = null, dial, friends = {} } = {}) {
  const me = { name, account, folder, events: [], saves: 0, tor: await testTor(t, { network, ...tor }) };
  account.profile ??= { name };
  me.profile = createProfile(account.profile);
  me.start = () => {
    me.friends = createFriends({ account, save: async () => { me.saves++; await me.whileSaving?.(); if (me.cannotSave) throw new Error('full'); }, onEvent: (kind, value) => me.events.push([kind, structuredClone(value)]), app: '0.0.0', profile: me.profile, folder, tor: me.tor, places,
      mailboxes: { outside: () => true, ...dial && { dial } }, // the test servers are on this computer
      times: { ...FAST, ...times }, publishing: { publishTimeoutMs: 10_000, settleMs: 200 }, store, ...friends });
  };
  me.stop = () => me.friends.close();
  me.start();
  afterwards(t, () => me.stop());
  me.all = (kind) => me.events.filter((event) => event[0] === kind).map((event) => event[1]);
  me.last = (kind) => me.events.findLast((event) => event[0] === kind)?.[1];
  me.online = (id = 2, on = true) => until(() => Boolean(me.friends.snapshot().members.find((member) => member.id === id)?.online) === on, `${name}’s friend to be ${on ? 'online' : 'offline'}`);
  me.texts = async (id = 2) => (await me.friends.open(id)).messages.map((message) => message.text);
  me.until = (kind, check = () => true) => until(() => me.all(kind).find(check), `“${kind}” for ${name}`);
  return me;
}

/**
 * A server that offers mailboxes. `places` is what the app knows of it, for someone who is a member there. `restart()`
 * closes it and starts it again on the same port.
 */
export async function mailboxServer(t, options = {}) {
  const folder = temporaryFolder(t);
  let server = await testServer(t, { ...options, folder });
  const host = person('Host');
  let session = await host.signIn(t, { link: server.link });
  await session.ask('server.mailboxes', { on: true });
  const { id, port } = server;
  return { id, port, folder,
    get host() { return session; },
    places: { find: (wanted) => (wanted === id ? { name: 'Test server', addresses: [`127.0.0.1:${port}`], offers: true } : null), ticket: async () => (await session.ask('mailbox.ticket')).ticket },
    stop: () => server.close(),
    async restart(change = () => {}) {
      await server.close();
      await change(folder);
      server = await testServer(t, { ...options, folder, port });
      session = await host.signIn(t, { server });
    } };
}

/** Makes two people friends with a one-time code. Both have the number 2 for each other if it's their first. */
export async function befriend(maker, guest) {
  await maker.friends.makeCode();
  const { text } = await until(() => {
    const { code } = maker.friends.snapshot();
    if (code?.state === 'failed') throw new Error(`The code failed: ${code.problem}`);
    return code?.state === 'ready' && code;
  }, 'the code');
  const { friend } = await guest.friends.useCode(text);
  await guest.online(friend);
  await until(() => maker.friends.snapshot().code === null, 'the end of the code');
  return friend;
}
