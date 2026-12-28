import assert from 'node:assert/strict';
import test from 'node:test';
import { createWarnings } from '../app/public/warnings.mjs';
import { describeSize } from '../shared/files.mjs';
import { isNewer } from '../shared/version.mjs';

const MB = 1024 ** 2;
const calls = [];
const call = (name) => (value) => { calls.push([name, value]); };
/** One of your servers. */
const server = (name, { state = 'offline', trouble = state === 'offline' ? 'away' : null, role = 'member', mailboxes = true, hosted = false } = {}) =>
  ({ id: name, name, you: 7, state, trouble, mailboxes, hosted, members: [{ id: 7, role }] });

/** What the page knows. `chats: null`: friends aren't loaded yet. */
function world({ servers = [], mailbox = null, tor = {}, space = {}, friend = false, online = true, unsaved = null, chats = {}, works = false, hosting = null, update = null, auto = false } = {}) {
  const state = { online, unsaved, now: 0, works, hosting, update, auto,
    chats: chats && { you: 1, choosing: false, problem: null, members: [{ id: 1, online: true }, { id: 2, online: friend }], tor: { state: 'ready', problem: null, trouble: false, ...tor },
      space: { low: false, free: 9000 * MB, spare: 500 * MB, ...space }, mailbox: mailbox && { server: 'Moon Club', name: 'Moon Club', state: 'waiting', problem: null, ...mailbox }, ...chats },
    servers: new Map(servers.map((one) => [one.id, one])) };
  const find = createWarnings({ chats: () => state.chats, servers: state.servers, unsaved: () => state.unsaved, online: () => state.online, size: describeSize,
    retryServers: async (ids) => { calls.push(['servers', ids]); return ids.map(() => ({ online: state.works })); }, retryTor: async () => ({ ready: state.works }), retryMailbox: async () => ({ ready: state.works }),
    saveAccount: async () => { if (!state.works) throw new Error('Still full.'); }, chooseMailbox: call('choose'), offerMailboxes: call('offer'), openSettings: call('settings'),
    hosting: () => state.hosting, startServer: async () => { if (!state.works) throw new Error('Still in use.'); }, manageServer: call('manage'), isMuted: ({ muted }) => muted === true, isListed: ({ only: forCalls }) => !forCalls, isNewer, update: () => state.update, auto: () => state.auto, installUpdate: async () => { calls.push(['install']); if (!state.works) throw new Error('Cut off.'); }, lookForUpdate: async () => (state.works ? '1.2.4' : null), openRelease: call('release'), openServerRelease: call('server-release'), applicants: ({ name }) => { calls.push(['applicants', name]); } }, () => state.now);
  return Object.assign(state, { find, ids: () => find().map(({ id }) => id) });
}
/** The only warning for this state. */
function only(state) {
  const { find } = world(state);
  const list = find();
  assert.equal(list.length, 1, list.map(({ id }) => id).join());
  assert.ok(list[0].actions.filter(({ main }) => main).length <= 1);
  return list[0];
}
const labels = ({ actions }) => actions.map(({ label }) => label);
const away = { trouble: 'server' };

test('no warnings when nothing is wrong, or as long as it could be a short break', () => {
  assert.deepEqual(world({ chats: null }).ids(), []);
  assert.deepEqual(world({ servers: [server('A', { state: 'online' })], mailbox: { state: 'ready', trouble: null } }).ids(), []);
  assert.deepEqual(world({ servers: [server('A', { trouble: null }), server('B', { state: 'connecting' })], tor: { state: 'starting' }, online: false }).ids(), []);
  // A server that is only for calls isn't missed: a call that finds none says so itself.
  assert.deepEqual(world({ servers: [{ ...server('A'), only: 'calls' }] }).ids(), []);
  // Someone who was banned or whose server was deleted sees that there. Nothing needs to be done.
  assert.deepEqual(world({ servers: [server('A', { state: 'refused', trouble: null })] }).ids(), []);
});

test('a newer version: a question, its progress, and the restart', async () => {
  const now = (state, more) => ({ update: { state, version: '1.2.4', server: '1.2.4', done: state === 'loading' ? 45 : null }, ...more });
  assert.deepEqual(world({ update: { state: 'idle', version: null, server: '1.2.4', done: null } }).ids(), []);
  const found = only(now('idle'));
  assert.deepEqual([found.id, found.symbol, found.title, labels(found)], ['update', 'download', 'CaelisLux 1.2.4 is here', ['Update now', 'What’s new']]);
  assert.match(found.text, /closes and opens again by itself\.$/);
  await assert.rejects(found.actions[0].run(), /Cut off/);
  found.actions[1].run();
  assert.deepEqual(calls.splice(0), [['install'], ['release', '1.2.4']]);
  assert.match(only(now('idle', { hosting: { state: 'running', open: false } })).text, /your server is offline for that moment/);
  assert.match(only(now('loading')).text, /^Downloading… 45 %/);
  assert.deepEqual(labels(only(now('ready'))), ['Restart now', 'What’s new']);
  assert.deepEqual(labels(only(now('starting'))), []);
  // With automatic updates, there's nothing to do until it's ready.
  for (const state of ['idle', 'loading']) assert.deepEqual(world(now(state, { auto: true })).ids(), []);
  assert.match(only(now('ready', { auto: true })).text, /installed when you quit CaelisLux/);
});

test('a newer version for your own server on Linux, and for an app that is too old', async () => {
  const update = { state: 'idle', version: null, server: '1.2.4', done: null };
  const mine = { ...server('Moon Club', { state: 'online', role: 'owner' }), version: '1.2.3' };
  const notice = only({ update, servers: [mine] });
  assert.deepEqual([notice.title, notice.symbol, labels(notice)], ['An update for “Moon Club”', 'server', ['Show the download']]);
  notice.actions[0].run();
  assert.deepEqual(calls.splice(0), [['server-release', '1.2.4']]);
  for (const other of [{ ...mine, version: '1.2.4' }, { ...mine, version: '1.3.0' }, { ...mine, version: null }, { ...mine, hosted: true }, { ...mine, members: [{ id: 7, role: 'admin' }] }]) assert.deepEqual(world({ update, servers: [other] }).ids(), []);
  assert.deepEqual(world({ servers: [mine] }).ids(), [], 'the browser version doesn’t know');
  const old = { servers: [server('Moon Club', { state: 'refused', trouble: 'app-too-old' })] };
  assert.deepEqual(labels(only(old)), []);
  const { actions: [look] } = only({ ...old, update });
  assert.match(await look.run(), /no newer version yet/);
  assert.equal(await only({ ...old, update, works: true }).actions[0].run(), '');
  assert.deepEqual(world({ ...old, update: { ...update, version: '1.2.4' } }).find().map(labels), [[], ['Update now', 'What’s new']], 'one button is enough');
});

test('each trouble with a mailbox says what is wrong and what helps', async () => {
  const gone = only({ mailbox: away });
  assert.match(gone.text, /“Moon Club” doesn’t answer.*or your Internet connection may be down/);
  assert.deepEqual(labels(gone), ['Try again', 'Choose another']);
  assert.match(await gone.actions[0].run(), /still doesn’t work/);
  assert.equal(await only({ mailbox: away, works: true }).actions[0].run(), '');
  // A friend is there, so the connection works.
  assert.doesNotMatch(only({ mailbox: away, friend: true }).text, /your Internet/);

  // Only the way over the Internet is broken. Its owner can do something about it.
  assert.match(only({ mailbox: away, servers: [server('Moon Club', { state: 'online', role: 'owner' })] }).text, /connected to “Moon Club”.*router/);
  assert.doesNotMatch(only({ mailbox: away, servers: [server('Moon Club', { state: 'online' })] }).text, /router/);

  const off = only({ mailbox: { trouble: 'off' }, servers: [server('Moon Club', { state: 'online', role: 'owner', mailboxes: false })] });
  assert.deepEqual(labels(off), ['Switch on again', 'Choose another']);
  for (const { run } of off.actions) run();
  assert.deepEqual(calls.splice(0).map(([name, value]) => [name, value?.id]), [['offer', 'Moon Club'], ['choose', undefined]]);
  assert.deepEqual(labels(only({ mailbox: { trouble: 'off' }, servers: [server('Moon Club', { state: 'online', mailboxes: false })] })), ['Choose another']);
  assert.deepEqual(labels(only({ mailbox: { trouble: 'gone' } })), ['Choose a mailbox']);
  assert.deepEqual(labels(only({ mailbox: { trouble: 'inside' } })), ['Choose another']);
  // While you choose another one, it's being taken care of. What the server said is true without a connection too.
  assert.deepEqual(world({ mailbox: { trouble: 'off' }, chats: { choosing: true } }).ids(), []);
  assert.deepEqual(world({ mailbox: { trouble: 'off' }, online: false }).ids(), ['mailbox-off']);
});

test('servers that stay away share one warning, which knows who is new and who is back', async () => {
  const one = only({ servers: [server('A'), server('B', { state: 'online' })] });
  assert.match(one.title, /“A” is offline/);
  assert.doesNotMatch(one.text, /your Internet|Check that/);
  assert.match(only({ servers: [server('A', { role: 'owner' })] }).text, /or your Internet connection may be down\. Check that it’s running/);

  const state = world({ servers: [server('A'), server('B'), server('C'), server('D', { state: 'online' })] });
  const [all] = state.find();
  assert.deepEqual([all.title, all.about], ['3 servers are offline', ['A', 'B', 'C']]);
  assert.match(all.text, /^“A”, “B” and “C” haven’t answered/);
  assert.match(await all.actions[0].run(), /Not all/);
  assert.deepEqual(calls.splice(0), [['servers', ['A', 'B', 'C']]]);
  assert.equal(all.solved(), null);
  state.servers.set('A', server('A', { state: 'online' }));
  assert.equal(all.solved(), '“A” is back.');
  state.servers.set('C', server('C', { state: 'online' }));
  state.servers.delete('B'); // left
  assert.equal(all.solved(), '“A” and “C” are back.');
  assert.deepEqual(state.ids(), []);
});

test('what waiting doesn’t solve has a warning of its own for each server', () => {
  const list = world({ servers: [server('A', { trouble: 'app-too-old' }), server('B', { trouble: 'app-too-new' }), server('C', { trouble: 'wrong-server' })] }).find();
  assert.deepEqual(list.map(({ title }) => title), ['Update CaelisLux', '“B” needs an update', '“C” can’t be reached']);
  assert.match(list[0].text, /“A” needs a newer version/);
  assert.match(list[2].text, /new invite link/);
});

test('Tor: says why, and that servers aren’t affected', async () => {
  const text = (tor, more) => only({ tor: { trouble: true, ...tor }, ...more }).text;
  assert.match(text({ state: 'failed', problem: 'Another CaelisLux is using Tor.' }), /^Another CaelisLux is using Tor\. Your messages wait.*Servers aren’t affected/);
  assert.match(text({ state: 'starting' }), /still can’t connect to Tor/);
  assert.match(text({ state: 'ready' }), /can’t find this device yet/);
  // Without Tor, the mailbox can't be reached either. That isn't a second problem.
  assert.match(text({ state: 'failed', problem: 'x.' }, { mailbox: away }), /^x\./);
  assert.match(await only({ tor: { trouble: true } }).actions[0].run(), /still doesn’t work/);
});

test('one cause, one warning: the mailbox’s server, and no connection at all', () => {
  assert.deepEqual(world({ servers: [server('Moon Club')], mailbox: away }).ids(), ['mailbox-server']);
  assert.deepEqual(world({ servers: [server('Moon Club'), server('B')], mailbox: away }).find().map(({ id, about }) => [id, about]), [['mailbox-server', undefined], ['servers', ['B']]]);
  // The only server is off. That doesn't mean that you are offline.
  assert.deepEqual(world({ servers: [server('A')] }).ids(), ['servers']);
  assert.deepEqual(world({ servers: [server('A')], tor: { trouble: true, state: 'starting' } }).ids(), ['offline']);
  assert.deepEqual(world({ servers: [server('A')], tor: { trouble: true, state: 'starting' }, friend: true }).ids(), ['tor', 'servers']); // someone can be reached
  assert.deepEqual(world({ servers: [server('A'), server('B', { state: 'online' })], tor: { trouble: true, state: 'starting' } }).ids(), ['tor', 'servers']);
  assert.deepEqual(world({ servers: [server('A'), server('B')], tor: { trouble: true }, mailbox: away, online: false }).ids(), ['offline']);
});

test('once the Internet is back, everything gets a minute before it counts as broken', () => {
  const state = world({ servers: [server('A'), server('B')], online: false });
  const [offline] = state.find();
  assert.equal(offline.solved(), null);
  state.online = true;
  assert.equal(offline.solved(), 'Your connection is back.');
  assert.deepEqual(state.ids(), []);
  state.now += 59_000;
  assert.deepEqual(state.ids(), []);
  state.now += 1000;
  assert.deepEqual(state.ids(), ['servers']);
});

test('the server on this PC: only what its host has to do something about', async () => {
  const mine = (state) => server('Moon Club', { state, role: 'owner', hosted: true });
  const now = { state: 'running', server: 'Moon Club', busy: false, open: true, problem: null, firewall: 'fine', nameProblem: null };
  const ids = (hosting, servers = [mine('online')]) => world({ servers, hosting: hosting && { ...now, ...hosting } }).ids();
  assert.deepEqual(ids({}), []);
  assert.deepEqual(ids({ state: 'stopped' }, [mine('offline')]), []); // you've stopped it yourself
  assert.deepEqual(ids({ state: 'starting' }, [mine('offline')]), []);
  assert.deepEqual(ids({ firewall: 'missing', open: false }), []);
  assert.deepEqual(ids({ firewall: 'missing', busy: true }), []); // it's being taken care of

  const state = world({ servers: [mine('offline')], hosting: { ...now, state: 'failed', problem: 'Another program uses its port.' } });
  const [failed, ...others] = state.find();
  assert.deepEqual([failed.id, others.length], ['host', 0]); // one cause, one warning
  assert.match(failed.text, /^Another program uses its port\. Nobody can reach/);
  await assert.rejects(failed.actions[0].run(), /Still in use/);
  failed.actions[1].run();
  assert.deepEqual(calls.splice(0), [['manage', undefined]]);
  assert.equal(failed.solved(), null);
  state.hosting = now;
  assert.equal(failed.solved(), '“Moon Club” is running again.');

  assert.deepEqual([ids({ firewall: 'blocked' }), ids({ nameProblem: 'freemyip.com doesn’t accept this.' })], [['host-firewall'], ['host-name']]);
  // It answers without the Internet, so it says nothing about the connection.
  const cut = [mine('online'), server('B')];
  assert.deepEqual(world({ servers: cut, hosting: now, tor: { trouble: true, state: 'starting' } }).ids(), ['offline']);
});

test('this computer: saving, private chats and the drive', async () => {
  const state = world({ unsaved: 'Your account file couldn’t be saved.' });
  const [unsaved] = state.find();
  assert.match(unsaved.text, /^Your account file couldn’t be saved\. New friends/);
  await assert.rejects(unsaved.actions[0].run(), /Still full/);
  state.works = true;
  assert.equal(await unsaved.actions[0].run(), undefined);

  assert.match(only({ chats: { problem: 'They were saved by a newer CaelisLux.' } }).text, /^They were saved by a newer CaelisLux\. Friends can’t reach you now/);

  const drive = only({ space: { low: true, free: 800 * MB } });
  assert.match(drive.text, /^Only 800 MB are free.*Below 500 MB, new pictures/);
  drive.actions[0].run();
  assert.deepEqual(calls.splice(0), [['settings', 'friends']]);
  assert.match(only({ space: { low: true, free: 20 * MB } }).text, /Until there are 500 MB again/);
  // The mailbox already says that the drive is full.
  const full = only({ space: { low: true, free: 0 }, mailbox: { trouble: 'full', state: 'ready', problem: 'Your drive is full, so this couldn’t be saved.' } });
  assert.match(full.text, /^Your drive is full, .* They stay in your mailbox/);
});

test('"works again" is only said when it does', () => {
  const state = world({ mailbox: away });
  const [{ solved }] = state.find();
  const change = (mailbox) => { state.chats = { ...state.chats, mailbox: mailbox && { ...state.chats.mailbox, ...mailbox } }; }; // news always come as new objects
  assert.equal(solved(), null);
  change({ state: 'ready', trouble: null });
  assert.equal(solved(), 'Your mailbox works again.');
  change({ server: 'another' });
  assert.equal(solved(), null);
  change(null);
  assert.equal(solved(), null);
});

test('the most important comes first', () => {
  assert.deepEqual(world({ servers: [server('A'), server('B', { state: 'online' }), server('C', { trouble: 'app-too-old' })], unsaved: 'x', mailbox: { trouble: 'gone' }, space: { low: true, free: 1 } }).ids(),
    ['unsaved', 'app-too-old-C', 'mailbox-gone', 'servers', 'drive']);
});

test('people who want to join a server are shown last, and come back when there are more', () => {
  const club = { ...server('Moon Club', { state: 'online', role: 'admin' }), waiting: 1 };
  const quiet = { ...server('Sun Club', { state: 'online', role: 'owner' }), waiting: 3, muted: true };
  const [one, ...others] = world({ servers: [club, quiet] }).find();
  assert.deepEqual([one.title, one.symbol, one.about, others], ['Someone wants to join', 'inbox', [0], []]);
  one.actions[0].run();
  assert.deepEqual(calls.at(-1), ['applicants', 'Moon Club']);
  const more = world({ servers: [{ ...club, waiting: 2 }], unsaved: 'The drive is full.' }).find();
  assert.deepEqual(more.map(({ title }) => title), ['Your changes can’t be saved', '2 people want to join']);
  assert.ok(more[1].about.some((entry) => !one.about.includes(entry)));
  // Someone who waits to be let in isn't disconnected.
  assert.deepEqual(world({ servers: [server('Star Club', { state: 'waiting' }), server('Moon Club')], tor: { state: 'failed', trouble: true } }).ids(), ['offline']);
});
