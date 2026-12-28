import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { MIGRATIONS, openStore } from '../server/lib/store.mjs';
import { ADMIN, NOTHING, PERMISSIONS, POWERS, USUAL, accessTo, decide, forEveryone, isPrivate, letsMoreIn, levelsOf, mergeRules, readRules, settingOf, withSetting, withoutRole } from '../shared/access.mjs';
import { randomBytes, toBase64Url } from '../shared/crypto.mjs';
import { makeInviteLink } from '../shared/link.mjs';
import { PERMITS, ROLES, RefusedError } from '../shared/protocol.mjs';
import { LIMITS } from '../shared/text.mjs';
import { groupsOf, orderOf, putCategory, putChannel, stepCategory, stepChannel } from '../app/public/arrange.mjs';
import { createVault, filePermissionProtector } from '../app/lib/vault.mjs';
import { testApp } from './helpers/app.mjs';
import { makePng } from './helpers/png.mjs';
import { person, temporaryFolder, testServer, until } from './helpers/world.mjs';

/** Roles and categories: who can do what in which channel. */

/** Rules for tests: partly('-see', { [role]: 'see files' }) says what is a yes, and with a minus a no. Everything else is open. */
const partly = (everyone, roles = {}) => {
  const read = (words) => {
    const list = words.split(' ').filter(Boolean);
    return { yes: list.filter((word) => !word.startsWith('-')), no: list.filter((word) => word.startsWith('-')).map((word) => word.slice(1)) };
  };
  return readRules({ everyone: read(everyone), roles: Object.entries(roles).map(([role, words]) => ({ role: Number(role), ...read(words) })) });
};
/** The same, but for everyone, nothing is open: what isn't in the list is a no. */
const rules = (everyone, roles) => partly([everyone, ...PERMISSIONS.filter((what) => !everyone.split(' ').includes(what)).map((what) => `-${what}`)].join(' '), roles);
/** Only people with one of these roles see it. */
const onlyFor = (...roles) => rules('write files', Object.fromEntries(roles.map((role) => [role, 'see'])));
/** Everyone sees it, and only people with one of these roles write there. */
const writtenBy = (...roles) => rules('see', Object.fromEntries(roles.map((role) => [role, 'write files'])));

const nonce = () => toBase64Url(randomBytes(16));
const refusedWith = (code) => (error) => error instanceof RefusedError && error.code === code;
const PICTURE = makePng(8, 8, [200, 40, 90], [30, 60, 200]);

const KNOWN = [ROLES, PERMITS];
/** A server with its owner Mira and with members, whose apps all know roles and permissions. */
async function serverWith(t, ...names) {
  const server = await testServer(t);
  const mira = person('Mira');
  const owner = await mira.signIn(t, { link: server.link, can: KNOWN });
  const answer = await owner.ask('invite.create', {});
  const link = makeInviteLink({ serverId: server.id, addresses: answer.addresses, code: answer.invite.code });
  const members = [];
  for (const name of names) members.push(await person(name).signIn(t, { link, can: KNOWN }));
  const general = owner.welcome.channels[0].id;
  const say = async (session, channel, text, more = {}) => (await session.ask('message.send', { channel, nonce: nonce(), text, ...more })).message;
  const role = async (name, ...people) => {
    const { role: id } = await owner.ask('role.create', typeof name === 'string' ? { name } : name);
    for (const { welcome } of people) await owner.ask('member.give', { member: welcome.you, role: id, on: true });
    return id;
  };
  return { server, mira, owner, link, members, general, say, role };
}
/** Everything a session has heard so far. A question after it makes sure that it has all arrived. */
async function heard(session) {
  await session.ask('me.status', { status: 'online' });
  return session.events.splice(0);
}
const lastOf = (events, kind) => events.findLast((event) => event.kind === kind);

test('the rules: reading and changing them', () => {
  assert.deepEqual(readRules({ everyone: { yes: ['write', 'see', 'see'], no: ['files'], more: 1 }, roles: [{ role: 3, yes: ['files'], no: [] }, { role: 2, yes: [], no: [] }, { role: 1, yes: [], no: ['write', 'see'] }] }),
    { everyone: { yes: ['see', 'write'], no: ['files'] }, roles: [{ role: 1, yes: [], no: ['see', 'write'] }, { role: 3, yes: ['files'], no: [] }] });
  // A newer server may know more. The app gives it back as it was.
  assert.deepEqual(readRules({ everyone: { yes: ['pin', 'see'], no: [] }, roles: [] }), { everyone: { yes: ['see', 'pin'], no: [] }, roles: [] });
  assert.deepEqual(readRules(NOTHING), NOTHING);
  const all = { yes: [], no: [] };
  const one = { role: 1, yes: ['see'], no: [] };
  for (const wrong of [null, undefined, 'all', 1, [], {}, { everyone: 'see', roles: [] }, { everyone: ['see'], roles: [] }, { everyone: { yes: [] }, roles: [] }, { everyone: { yes: ['see'], no: ['see'] }, roles: [] }, { everyone: all, roles: {} }, { everyone: all }, ...[['See'], [5], ['x'.repeat(21)], Array(21).fill('see'), 'see', null].flatMap((bad) => [{ everyone: { yes: bad, no: [] }, roles: [] }, { everyone: { yes: [], no: bad }, roles: [] }]),
    ...[null, 1, { role: 1 }, { ...one, role: '1' }, { ...one, role: 0 }, { ...one, yes: 'see' }, { ...one, no: ['see'] }, { ...one, no: [null] }].map((bad) => ({ everyone: all, roles: [bad] })), { everyone: all, roles: [one, one] }, { everyone: all, roles: Array.from({ length: 201 }, (_, index) => ({ ...one, role: index + 1 })) }]) assert.equal(readRules(wrong), undefined, JSON.stringify(wrong)?.slice(0, 80));

  assert.deepEqual(levelsOf({ rules: writtenBy(2) }, { rules: onlyFor(1) }), [writtenBy(2), onlyFor(1)]);
  assert.deepEqual([levelsOf({ rules: NOTHING }), levelsOf(null, { rules: onlyFor(1) }), levelsOf({ rules: NOTHING }, null)], [[NOTHING], [onlyFor(1)], [NOTHING]]);
  assert.deepEqual(levelsOf({ rules: writtenBy(2) }, null, onlyFor(1)), [writtenBy(2), onlyFor(1)]);
  assert.deepEqual([forEveryone(['files', 'see']), forEveryone([])], [{ yes: ['see', 'files'], no: ['write', 'moderate', 'speak', 'share'] }, { yes: [], no: PERMISSIONS }]);
  assert.deepEqual([[], [NOTHING], [onlyFor(1)], [rules('see', { 1: '-see' })], [NOTHING, onlyFor(1)], [partly('see'), onlyFor(1)], [partly('-see'), NOTHING]].map(isPrivate), [false, false, true, false, true, false, true]);

  // Every setting can be changed and read, and changing it back gives the same rules.
  for (const role of [null, 1, 2]) for (const what of PERMISSIONS) for (const setting of ['yes', 'no', null]) {
    const start = partly('see -files', { 1: 'moderate -files' });
    const next = withSetting(start, role, what, setting);
    assert.equal(settingOf(next, role, what), setting);
    assert.deepEqual(withSetting(next, role, what, settingOf(start, role, what)), start);
    for (const other of [null, 1, 2]) for (const word of PERMISSIONS) if (other !== role || word !== what) assert.equal(settingOf(next, other, word), settingOf(start, other, word));
  }
  assert.deepEqual(withoutRole(rules('see', { 1: 'write', 2: '-see' }), 1), rules('see', { 2: '-see' }));
});

test('the rules: what someone can do with their roles', () => {
  const all = (levels, roles, manages = false) => Object.entries(accessTo([levels].flat(), { manages, roles })).filter(([, on]) => on).map(([what]) => what);
  const can = (...how) => all(...how).filter((what) => !['speak', 'share'].includes(what)).join(' ');
  assert.equal(can([], []), 'see write files');
  assert.equal(can(NOTHING, []), 'see write files');
  assert.equal(can(NOTHING, [], true), 'see write files moderate');
  assert.equal(can(writtenBy(1), [2]), 'see');
  assert.equal(can(writtenBy(1), [2, 1]), 'see write files');
  assert.equal(can(onlyFor(1), [2]), '');
  assert.equal(can(onlyFor(1), [1]), 'see write files');
  assert.equal(can(onlyFor(), [1, 2]), '');
  assert.equal(can(onlyFor(), [], true), 'see write files moderate');
  // One thing needs the other: nothing works in a channel that someone can't see, and files need writing.
  assert.equal(can(rules('', { 1: 'write files moderate' }), [1]), '');
  assert.equal(can(rules('see files'), []), 'see');
  assert.equal(can(rules('see', { 1: 'moderate' }), [1]), 'see moderate');
  // A no counts, unless another role says yes.
  assert.equal(can(partly('', { 1: '-write' }), [1]), 'see');
  assert.equal(can(partly('', { 1: '-write', 2: 'write' }), [1, 2]), 'see write files');
  assert.equal(can(partly('', { 1: '-see', 2: 'moderate' }), [1, 2]), '');
  assert.equal(can(partly('', { 1: '-files' }), [1]), 'see write');
  // Talking in a voice channel only needs seeing it. People who only read can still talk, and the other way round.
  const speaks = (...how) => all(...how).includes('speak');
  assert.deepEqual([speaks([], []), speaks(partly('-see'), []), speaks(partly('-see'), [], true), speaks(partly('-write'), []), speaks(partly('-speak'), []), speaks(partly('-speak', { 1: 'speak' }), [1]), speaks([NOTHING, partly('-speak')], [])], [true, false, true, true, false, true, false]);
  assert.equal(can(partly('-speak'), []), 'see write files');
  // Whoever shows a screen can also talk there.
  const shares = (...how) => all(...how).includes('share');
  assert.deepEqual([shares([], []), shares(partly('-see'), []), shares(partly('-speak'), []), shares(partly('-speak'), [], true), shares(partly('-share'), []), shares(partly('-share', { 1: 'share' }), [1])], [true, false, false, true, false, true]);
  // Without anything in the channel, its category decides, one setting at a time.
  assert.equal(can([NOTHING, writtenBy(1)], [1]), 'see write files');
  assert.equal(can([NOTHING, writtenBy(1)], [2]), 'see');
  assert.equal(can([partly('moderate'), writtenBy(1)], [2]), 'see moderate');
  assert.equal(can([partly('', { 2: 'see' }), onlyFor(1)], [1]), 'see write files');
  assert.equal(can([partly('', { 2: 'see' }), onlyFor(1)], [2]), 'see write files');
  assert.equal(can([partly('', { 2: 'see' }), onlyFor(1)], [3]), '');
  // The channel counts first, also when only everyone is set there: a private channel is closed for the roles of its category.
  assert.equal(can([partly('-see'), onlyFor(1)], [1]), '');
  assert.equal(can([partly('-write', { 2: 'write' }), writtenBy(1)], [1]), 'see');
  assert.equal(can([partly('', { 2: '-see' }), onlyFor(1)], [1, 2]), '');
  assert.equal(can([partly('see'), onlyFor(1)], []), 'see write files');
  // Who has decided, for the page.
  const levels = [partly('-write', { 1: 'files' }), partly('see', { 1: 'moderate', 2: '-moderate' })];
  assert.deepEqual(PERMISSIONS.map((what) => decide(levels, [1], what)), [{ setting: 'yes', by: null, level: 1 }, { setting: 'no', by: null, level: 0 }, { setting: 'yes', by: 1, level: 0 }, { setting: 'yes', by: 1, level: 1 }, { setting: 'yes', by: null, level: null }, { setting: 'yes', by: null, level: null }]);
  assert.deepEqual([decide(levels, [2, 1], 'moderate'), decide(levels, [2], 'moderate'), decide(levels, [], 'moderate')], [{ setting: 'yes', by: 1, level: 1 }, { setting: 'no', by: 2, level: 1 }, { setting: 'no', by: null, level: null }]);

  const more = (before, after) => letsMoreIn([before].flat(), [after].flat());
  assert.deepEqual([more(NOTHING, onlyFor()), more(onlyFor(), NOTHING), more(onlyFor(1), onlyFor(1)), more(onlyFor(1, 2), onlyFor(1)), more(onlyFor(1), onlyFor(1, 2)), more(onlyFor(1), onlyFor(2)), more(NOTHING, writtenBy(1))], [false, true, false, false, true, true, false]);
  assert.deepEqual([more(partly('', { 1: '-see' }), []), more([], partly('', { 1: '-see' })), more(partly('', { 1: '-see' }), partly('', { 1: '-see', 2: 'see' }))], [true, false, true]);
  assert.deepEqual([more([NOTHING, onlyFor(1)], [NOTHING]), more([partly('-see'), NOTHING], [partly('-see'), onlyFor(1)]), more([NOTHING, onlyFor(1)], [NOTHING, onlyFor(1)])], [true, false, false]);
});

test('the rules: a thousand random ones, asked for all people', () => {
  let seed = 7;
  const chance = (most) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % most; };
  const words = () => PERMISSIONS.map((what) => ['', '', what, `-${what}`][chance(4)]).filter(Boolean).join(' ');
  const random = () => partly(words(), Object.fromEntries([1, 2, 3].filter(() => chance(3)).map((role) => [role, words()])));
  const people = [[], [1], [2], [3], [1, 2], [1, 3], [2, 3], [1, 2, 3]];
  // For the whole server, there is a yes or no for everyone, and a role has no no.
  const list = () => PERMISSIONS.filter(() => chance(2));
  const everywhere = () => readRules({ everyone: forEveryone(list()), roles: [1, 2, 3].map((role) => ({ role, yes: chance(2) ? list() : [], no: [] })) });
  let closed = 0;
  for (let i = 0; i < 1000; i++) {
    const [a, b, c] = [random(), random(), random()];
    const last = chance(4) ? [everywhere()] : [];
    const sees = (levels) => people.map((roles) => accessTo(levels, { roles }).see);
    const [before, after] = [sees([a, b, ...last]), sees([a, c, ...last])];
    assert.equal(letsMoreIn([a, b, ...last], [a, c, ...last]), after.some((see, index) => see && !before[index]), JSON.stringify([a, b, c]));
    // Without its category, a channel never opens more than before. It only closes something where one level can't say both.
    const merged = mergeRules(a, b);
    for (const roles of people) for (const what of PERMISSIONS) {
      const [then, now] = [decide([a, b, ...last], roles, what), decide([merged, ...last], roles, what)].map(({ setting }) => setting);
      const both = !settingOf(a, null, what) && a.roles.some(({ no }) => no.includes(what)) && b.roles.some(({ yes }) => yes.includes(what));
      if (then === now) continue;
      assert.ok(both && then === 'yes', JSON.stringify([a, b, roles, what]));
      closed++;
    }
    assert.deepEqual(mergeRules(a, NOTHING), a);
    assert.deepEqual(mergeRules(NOTHING, b), b);
  }
  assert.ok(closed > 0 && closed < 1500, `${closed}`);
});

test('the order: channels and categories move by one or to any place', () => {
  const channels = [[1, null], [2, null], [3, 10], [4, 10], [5, 20]].map(([id, category]) => ({ id, category }));
  const groups = groupsOf({ channels, categories: [{ id: 10 }, { id: 20 }, { id: 30 }] });
  const show = (list) => orderOf(list).map(({ category, channels: ids }) => `${category ?? ''}:${ids.join()}`).join(' ');
  assert.equal(show(groups), ':1,2 10:3,4 20:5 30:');
  assert.equal(show(groupsOf({ channels: [{ id: 1, category: 99 }], categories: [] })), ':1'); // a category that isn't known
  assert.equal(show(putChannel(groups, 1, null, 2)), ':2,1 10:3,4 20:5 30:');
  assert.equal(show(putChannel(groups, 1, null, 1)), show(groups)); // where it is already
  assert.equal(show(putChannel(groups, 5, 10, 1)), ':1,2 10:3,5,4 20: 30:');
  assert.equal(show(putCategory(groups, 10, 4)), ':1,2 20:5 30: 10:3,4');
  assert.equal(show(putCategory(groups, 30, 0)), ':1,2 30: 10:3,4 20:5');
  const steps = [];
  for (let list = groups; list; list = stepChannel(list, 1, 1)) steps.push(show(list));
  assert.deepEqual(steps, [':1,2 10:3,4 20:5 30:', ':2,1 10:3,4 20:5 30:', ':2 10:1,3,4 20:5 30:', ':2 10:3,1,4 20:5 30:', ':2 10:3,4,1 20:5 30:', ':2 10:3,4 20:1,5 30:', ':2 10:3,4 20:5,1 30:', ':2 10:3,4 20:5 30:1']);
  let back = stepChannel(groups, 5, -1);
  assert.equal(show(back), ':1,2 10:3,4,5 20: 30:');
  while (stepChannel(back, 5, -1)) back = stepChannel(back, 5, -1);
  assert.equal(show(back), ':5,1,2 10:3,4 20: 30:');
  assert.equal(show(stepCategory(groups, 10, 1)), ':1,2 20:5 10:3,4 30:');
  assert.equal(show(stepCategory(groups, 30, -1)), ':1,2 10:3,4 30: 20:5');
  assert.deepEqual([stepCategory(groups, 10, -1), stepCategory(groups, 30, 1)], [null, null]);
  assert.equal(show(groups), ':1,2 10:3,4 20:5 30:'); // the one from the start is still the same
});

test('a channel for a few: nobody else gets anything from it, not even a sign that it’s there', async (t) => {
  const { owner, members: [tom, ina], general, say, role } = await serverWith(t, 'Tom', 'Ina');
  const team = await role('Team', tom);
  const { channel: secret } = await owner.ask('channel.create', { name: 'secret', rules: onlyFor(team) });
  assert.deepEqual(lastOf(await heard(tom), 'channels').channels.map(({ id, name, limited, writes, rules: said }) => [id, name, limited, writes, said]), [[general, 'general', false, true, undefined], [secret, 'secret', true, true, undefined]]);
  assert.deepEqual(lastOf(await heard(owner), 'channels').channels[1].rules, onlyFor(team)); // only those who can change them learn the rules
  assert.equal(lastOf(await heard(ina), 'channels'), undefined);

  // Everything that can happen in a channel.
  const { upload } = await tom.ask('file.begin', { size: PICTURE.length });
  await tom.sendPart(upload, PICTURE);
  const first = await say(tom, secret, 'The word is moon', { files: [{ upload, name: 'plan.png' }] });
  await say(owner, secret, 'Good', { reply: first.id });
  await tom.ask('message.edit', { message: first.id, text: 'The word is sun' });
  await tom.ask('typing', { channel: secret });
  const second = await say(tom, secret, 'Oops');
  await tom.ask('message.delete', { message: second.id });
  await owner.ask('channel.change', { channel: secret, name: 'very secret', topic: 'Nothing' });
  assert.deepEqual([...new Set((await heard(owner)).map(({ kind }) => kind))].sort(), ['channels', 'deleted', 'edited', 'message', 'read', 'typing']);
  assert.deepEqual(await heard(ina), []);

  // Asking for it gives the same answers as for something that has never been there.
  const file = first.files[0].id;
  for (const [op, data, there, never] of [
    ['history', { channel: secret }, 'channel-unknown', { channel: 999 }],
    ['history', { channel: secret, around: first.id }, 'channel-unknown', { channel: 999, around: first.id }],
    ['search', { channel: secret, words: 'sun' }, 'channel-unknown', { channel: 999, words: 'sun' }],
    ['message.send', { channel: secret, nonce: nonce(), text: 'Hi' }, 'channel-unknown', { channel: 999, nonce: nonce(), text: 'Hi' }],
    ['message.send', { channel: general, nonce: nonce(), text: 'Hi', reply: first.id }, 'message-unknown', { channel: general, nonce: nonce(), text: 'Hi', reply: 999 }],
    ['message.edit', { message: first.id, text: 'Hi' }, 'message-unknown', { message: 999, text: 'Hi' }],
    ['typing', { channel: secret }, 'channel-unknown', { channel: 999 }],
    ['read', { channel: secret, message: first.id }, 'channel-unknown', { channel: 999, message: 1 }],
    ['file.read', { file, offset: 0, length: 100 }, 'file-unknown', { file: 'a'.repeat(64), offset: 0, length: 100 }],
  ]) {
    await assert.rejects(ina.ask(op, data), refusedWith(there), op);
    await assert.rejects(ina.ask(op, never), refusedWith(there), op);
  }
  const answers = [await ina.ask('message.delete', { message: first.id }), await ina.ask('message.delete', { message: 999 })];
  assert.deepEqual({ ...answers[0], id: 0 }, { ...answers[1], id: 0 });
  const { messages, next, former } = await ina.ask('search', { words: 'the' });
  assert.deepEqual([messages, next, former], [[], null, []]);
  assert.equal((await tom.ask('search', { words: 'the' })).messages.length, 1);
  assert.equal((await tom.ask('history', { channel: secret })).messages.length, 2);
  assert.ok((await tom.ask('file.read', { file, offset: 0, length: 100 })).size);

  // The same picture in a channel for everyone, or in a profile, is for everyone.
  const again = await tom.ask('file.begin', { size: PICTURE.length });
  await tom.sendPart(again.upload, PICTURE);
  const open = await say(tom, general, '', { files: [{ upload: again.upload, name: 'x.png' }] });
  assert.equal(open.files[0].id, file);
  assert.ok((await ina.ask('file.read', { file, offset: 0, length: 100 })).size);
  await tom.ask('message.delete', { message: open.id });
  await assert.rejects(ina.ask('file.read', { file, offset: 0, length: 100 }), refusedWith('file-unknown'));
});

test('getting a role opens a channel at once, and losing it closes it', async (t) => {
  const { server, owner, members: [tom], general, say, role } = await serverWith(t, 'Tom');
  const team = await role('Team');
  const { channel: secret } = await owner.ask('channel.create', { name: 'secret', rules: onlyFor(team) });
  for (let i = 0; i < 3; i++) await say(owner, secret, `Before ${i}`);
  await heard(tom);

  await owner.ask('member.give', { member: tom.welcome.you, role: team, on: true });
  const news = await heard(tom);
  assert.deepEqual(lastOf(news, 'member').member.roles, [team]);
  // What was there before isn't new for them, but they can read it.
  const { messages } = await tom.ask('history', { channel: secret });
  assert.deepEqual(messages.map(({ text }) => text), ['Before 0', 'Before 1', 'Before 2']);
  assert.deepEqual(lastOf(news, 'channels').channels.map(({ id, read, unread }) => [id, read, unread]), [[general, undefined, undefined], [secret, messages.at(-1).id, 0]]);
  await say(owner, secret, 'After');
  assert.equal(lastOf(await heard(tom), 'message').message.text, 'After');

  await owner.ask('member.give', { member: tom.welcome.you, role: team, on: false });
  assert.deepEqual(lastOf(await heard(tom), 'channels').channels.map(({ id }) => id), [general]);
  await say(owner, secret, 'Without Tom');
  assert.deepEqual(await heard(tom), []);
  await assert.rejects(tom.ask('history', { channel: secret }), refusedWith('channel-unknown'));

  // Admins see everything, whatever roles they have, and only as long as they are one.
  await owner.ask('member.role', { member: tom.welcome.you, role: 'admin' });
  assert.deepEqual(lastOf(await heard(tom), 'channels').channels.map(({ id, rules: said }) => [id, said]), [[general, NOTHING], [secret, onlyFor(team)]]);
  assert.ok(await say(tom, secret, 'Hi'));
  await owner.ask('member.role', { member: tom.welcome.you, role: 'member' });
  assert.deepEqual(lastOf(await heard(tom), 'channels').channels.map(({ id, rules: said }) => [id, said]), [[general, undefined]]);
  await assert.rejects(tom.ask('message.edit', { message: 1, text: 'x' }), refusedWith('message-unknown'));

  // Whoever leaves loses their roles, and is a member without any after coming back.
  await owner.ask('member.give', { member: tom.welcome.you, role: team, on: true });
  await owner.ask('member.kick', { member: tom.welcome.you });
  const answer = await owner.ask('invite.create', {});
  const back = await person('Lena').signIn(t, { link: makeInviteLink({ serverId: server.id, addresses: answer.addresses, code: answer.invite.code }), can: KNOWN });
  assert.deepEqual(back.welcome.channels.map(({ id }) => id), [general]);
  assert.deepEqual(back.welcome.members.find(({ id }) => id === back.welcome.you).roles, []);
  assert.deepEqual(back.welcome.roles, [{ id: team, name: 'Team', color: null, apart: false, manages: false, powers: [] }]);
});

test('reading without writing: messages, changes and typing are refused, and older apps hear a word they know', async (t) => {
  const { owner, members: [tom], say, role, link } = await serverWith(t, 'Tom');
  const speakers = await role('Speakers');
  const { channel: news } = await owner.ask('channel.create', { name: 'news', rules: writtenBy(speakers) });
  const old = await person('Old').signIn(t, { link, can: [] });
  assert.deepEqual(old.welcome.channels.map(({ name, writes, limited }) => [name, writes, limited]), [['general', true, false], ['news', false, false]]);

  await say(owner, news, 'Welcome');
  assert.equal((await tom.ask('history', { channel: news })).messages.length, 1);
  await assert.rejects(say(tom, news, 'Hi'), refusedWith('read-only'));
  await assert.rejects(tom.ask('typing', { channel: news }), refusedWith('read-only'));
  await assert.rejects(say(old, news, 'Hi'), refusedWith('not-allowed'));

  await owner.ask('member.give', { member: tom.welcome.you, role: speakers, on: true });
  const mine = await say(tom, news, 'Hi');
  await owner.ask('member.give', { member: tom.welcome.you, role: speakers, on: false });
  await assert.rejects(tom.ask('message.edit', { message: mine.id, text: 'Buy this' }), refusedWith('read-only'));
  await tom.ask('message.delete', { message: mine.id }); // taking something back is still possible
  assert.equal((await tom.ask('history', { channel: news })).messages.length, 1);
});

test('files and tidying up: both can be allowed or forbidden for a role, and older apps hear a word they know', async (t) => {
  const { owner, members: [tom, ina], say, role, link } = await serverWith(t, 'Tom', 'Ina');
  const keepers = await role('Keepers', tom);
  const { channel: talk } = await owner.ask('channel.create', { name: 'talk', rules: rules('see write', { [keepers]: 'files moderate' }) });
  const seen = (session) => { const { writes, attaches, moderates } = session.channels.find(({ id }) => id === talk); return [writes, attaches, moderates]; };
  assert.deepEqual([seen(lastOf(await heard(tom), 'channels')), seen(lastOf(await heard(ina), 'channels'))], [[true, true, true], [true, false, false]]);
  const old = await person('Old').signIn(t, { link, can: [ROLES] });

  const attach = async (session) => {
    const { upload } = await session.ask('file.begin', { size: PICTURE.length });
    await session.sendPart(upload, PICTURE);
    return say(session, talk, 'Look', { files: [{ upload, name: 'x.png' }] });
  };
  assert.equal((await attach(tom)).files.length, 1);
  await assert.rejects(attach(ina), refusedWith('files-not-allowed'));
  await assert.rejects(attach(old), refusedWith('not-allowed'));
  const mine = await say(ina, talk, 'Only words');

  // Whoever can tidy up here can't do it elsewhere, and still can't change what others wrote.
  const elsewhere = await say(ina, ina.welcome.channels[0].id, 'Elsewhere');
  await assert.rejects(tom.ask('message.delete', { message: elsewhere.id }), refusedWith('not-allowed'));
  await assert.rejects(tom.ask('message.edit', { message: mine.id, text: 'x' }), refusedWith('not-yours'));
  await assert.rejects(ina.ask('message.delete', { message: 1 }), refusedWith('not-allowed'));
  await heard(ina);
  await tom.ask('message.delete', { message: mine.id });
  assert.equal(lastOf(await heard(ina), 'deleted').message, mine.id);

  // A no for one role, and a second role that says yes.
  const [quiet, loud] = [await role('Quiet', ina), await role('Loud')];
  await owner.ask('channel.change', { channel: talk, name: 'talk', rules: rules('see write files', { [quiet]: '-write', [loud]: 'write' }) });
  await assert.rejects(say(ina, talk, 'Hm'), refusedWith('read-only'));
  await owner.ask('member.give', { member: ina.welcome.you, role: loud, on: true });
  assert.ok(await say(ina, talk, 'Hm'));
  await owner.ask('role.delete', { role: loud });
  await assert.rejects(say(ina, talk, 'Hm'), refusedWith('read-only'));
  await owner.ask('role.delete', { role: quiet });
  assert.ok(await say(ina, talk, 'Hm'));
});

test('a role that can manage channels: everything about channels, and nothing else', async (t) => {
  const { owner, members: [tom, ina], general, say, role } = await serverWith(t, 'Tom', 'Ina');
  const team = await role('Team');
  const { channel: secret } = await owner.ask('channel.create', { name: 'secret', rules: onlyFor(team) });
  await owner.ask('category.create', { name: 'Empty' });
  await heard(tom);
  const builders = await role({ name: 'Builders', manages: true }, tom);
  const news = await heard(tom);
  assert.deepEqual(lastOf(news, 'roles').roles.map(({ manages }) => manages), [false, true]);
  const seen = lastOf(news, 'channels');
  assert.deepEqual([seen.channels.map(({ id, rules: said }) => [id, said]), seen.categories.map(({ name, rules: said }) => [name, said])], [[[general, NOTHING], [secret, onlyFor(team)]], [['Empty', NOTHING]]]);

  const { category } = await tom.ask('category.create', { name: 'Work', rules: onlyFor() });
  const { channel } = await tom.ask('channel.create', { name: 'plans', category });
  await tom.ask('channel.change', { channel: secret, name: 'secret', category, rules: NOTHING });
  await tom.ask('category.change', { category, name: 'Work', rules: onlyFor(team) });
  await tom.ask('channel.order', { order: [{ category: null, channels: [general] }, { category: seen.categories[0].id, channels: [] }, { category, channels: [channel, secret] }] });
  await tom.ask('category.delete', { category: seen.categories[0].id });
  const written = await say(tom, secret, 'I can write here');
  await owner.ask('message.delete', { message: written.id });
  const others = await say(ina, general, 'Hello');
  await tom.ask('message.delete', { message: others.id });
  await tom.ask('channel.delete', { channel });

  // Whatever else runs the server stays with the owner and admins.
  for (const [op, data] of [['role.create', { name: 'x' }], ['role.change', { role: builders, name: 'x', manages: true }], ['role.delete', { role: team }], ['role.order', { roles: [builders, team] }], ['member.give', { member: tom.welcome.you, role: team, on: true }],
    ['member.give', { member: ina.welcome.you, role: builders, on: true }], ['member.role', { member: ina.welcome.you, role: 'admin' }], ['member.kick', { member: ina.welcome.you }], ['member.ban', { member: ina.welcome.you }], ['invite.create', {}], ['invite.list', {}], ['server.change', { name: 'x' }], ['ban.list', {}], ['member.past', { member: ina.welcome.you }]]) {
    await assert.rejects(tom.ask(op, data), refusedWith('not-allowed'), op);
  }

  // It ends at once, with the role, with its right, or when someone loses it.
  const left = async () => { const { channels, categories } = lastOf(await heard(tom), 'channels'); return [channels.map(({ id, rules: said }) => [id, said]), categories.length]; };
  await heard(tom);
  await owner.ask('role.change', { role: builders, name: 'Builders' });
  assert.deepEqual(await left(), [[[general, undefined]], 0]);
  await assert.rejects(tom.ask('channel.create', { name: 'x' }), refusedWith('not-allowed'));
  await assert.rejects(tom.ask('history', { channel: secret }), refusedWith('channel-unknown'));
  await owner.ask('role.change', { role: builders, name: 'Builders', manages: true });
  assert.equal((await left())[0].length, 2);
  await owner.ask('member.give', { member: tom.welcome.you, role: builders, on: false });
  assert.equal((await left())[0].length, 1);
  await owner.ask('member.give', { member: tom.welcome.you, role: builders, on: true });
  await owner.ask('role.delete', { role: builders });
  assert.equal((await left())[0].length, 1);
  await assert.rejects(tom.ask('category.delete', { category }), refusedWith('not-allowed'));
});

test('the whole server: what everyone and each role can do where nothing else is set', async (t) => {
  const { owner, members: [tom, ina, lena], general, say, role } = await serverWith(t, 'Tom', 'Ina', 'Lena');
  const code = (question) => question.then(() => 'fine', (error) => error.code);
  const everyone = (...can) => owner.ask('role.everyone', { can });
  const seen = async (session) => lastOf(await heard(session), 'channels');
  await role({ name: 'Builders', manages: true }, ina);
  const mods = await role({ name: 'Moderators', can: ['moderate'] }, tom);
  const { channel: secret } = await owner.ask('channel.create', { name: 'secret', rules: partly('-see') });
  const { channel: calm } = await owner.ask('channel.create', { name: 'calm', rules: partly('-moderate') });

  // It counts in every channel, also in later ones, but what is set for a channel comes first.
  const { channel: later } = await owner.ask('channel.create', { name: 'later' });
  for (const channel of [general, later]) {
    const written = await say(lena, channel, 'x');
    assert.equal(await code(lena.ask('message.delete', { message: (await say(owner, channel, 'y')).id })), 'not-allowed');
    await tom.ask('message.delete', { message: written.id });
  }
  assert.equal(await code(tom.ask('message.delete', { message: (await say(lena, calm, 'x')).id })), 'not-allowed');
  assert.deepEqual((await seen(tom)).channels.map(({ name, moderates }) => [name, moderates]), [['general', true], ['calm', false], ['later', true]]);

  // Only those who can change channels hear what is set. For the others, there isn't even a sign of it.
  const rules = (can, roles) => readRules({ everyone: forEveryone(can), roles: Object.entries(roles).map(([id, yes]) => ({ role: Number(id), yes, no: [] })) });
  assert.deepEqual((await seen(ina)).everywhere, rules(USUAL, { [mods]: ['moderate'] }));
  await heard(lena);
  await owner.ask('role.change', { role: mods, name: 'Moderators', can: ['files', 'moderate'] });
  assert.deepEqual((await seen(ina)).everywhere, rules(USUAL, { [mods]: ['files', 'moderate'] }));
  assert.equal(await seen(lena), undefined);
  assert.equal(JSON.stringify([tom.welcome, lena.welcome]).includes('everywhere'), false);
  assert.deepEqual(owner.welcome.everywhere, rules(USUAL, {}));
  // An app from before 0.22.0 changes the name, and the rest stays.
  await owner.ask('role.change', { role: mods, name: 'Mods' });
  assert.equal(await seen(ina), undefined);

  // Everyone can only read, and a role gives back a part of it.
  await everyone('see');
  const writers = await role({ name: 'Writers', can: ['write'] }, lena);
  assert.equal(await code(say(tom, general, 'x')), 'read-only');
  await say(lena, general, 'I can');
  assert.deepEqual((await seen(lena)).channels.map(({ name, writes, attaches }) => [name, writes, attaches]), [['general', true, false], ['calm', true, false], ['later', true, false]]);
  await owner.ask('channel.change', { channel: later, name: 'later', rules: partly('write', { [writers]: '-write' }) });
  await say(tom, later, 'Here I can');
  assert.equal(await code(say(lena, later, 'x')), 'read-only');

  // Nobody sees anything until a role lets them, and a private channel stays closed for that role.
  await everyone();
  assert.deepEqual([(await seen(tom)).channels, (await seen(lena)).channels, (await seen(ina)).channels.length], [[], [], 4]);
  assert.equal(await code(tom.ask('history', { channel: general })), 'channel-unknown');
  await owner.ask('role.change', { role: writers, name: 'Writers', can: ['see'] });
  assert.deepEqual((await seen(lena)).channels.map(({ name, limited, writes }) => [name, limited, writes]), [['general', true, false], ['calm', true, false], ['later', true, false]]);
  assert.equal(await code(lena.ask('history', { channel: secret })), 'channel-unknown');
  await owner.ask('role.delete', { role: writers });
  assert.deepEqual((await seen(lena)).channels, []);

  // Only for the owner and admins, and only with permissions that exist.
  for (const session of [tom, ina]) {
    assert.equal(await code(session.ask('role.everyone', { can: ['see'] })), 'not-allowed');
    assert.equal(await code(session.ask('role.change', { role: mods, name: 'Mods', can: PERMISSIONS })), 'not-allowed');
  }
  for (const can of [undefined, null, 'see', {}, ['pin'], ['see', 'see'], [5], Array(5).fill('see')]) {
    assert.equal(await code(owner.ask('role.everyone', { can })), 'not-understood', JSON.stringify(can));
    if (can !== undefined) assert.equal(await code(owner.ask('role.create', { name: 'x', can })), 'not-understood', JSON.stringify(can));
  }
  await everyone(...USUAL);
  assert.equal((await seen(tom)).channels.length, 3);
});

/** What a question is refused with, or 'fine'. */
const codeOf = (question) => question.then(() => 'fine', (error) => error.code);

test('a role that lets its people kick and ban others: only those who don’t help to run the server', async (t) => {
  const { owner, link, members: [tom, ina, bob, ada, lena], role } = await serverWith(t, 'Tom', 'Ina', 'Bob', 'Ada', 'Lena');
  const [a, b, c, d, e] = [tom, ina, bob, ada, lena].map(({ welcome }) => welcome.you);
  assert.deepEqual([owner.welcome.powers, tom.welcome.powers], [{ yours: POWERS, everyone: [] }, { yours: [], everyone: [] }]);
  for (const op of ['member.kick', 'member.ban']) assert.equal(await codeOf(tom.ask(op, { member: e })), 'not-allowed');
  const guards = await role({ name: 'Guards', powers: ['kick'] }, tom);
  await role({ name: 'Judges', powers: ['ban'] }, ina);
  await role({ name: 'Builders', manages: true }, bob);
  const hosts = await role({ name: 'Hosts', powers: ['invite'] }, ada);
  assert.deepEqual(lastOf(await heard(tom), 'channels').powers, { yours: ['kick'], everyone: [] });
  await owner.ask('role.change', { role: hosts, name: 'Hosts' }); // from an app before 0.23.0
  assert.deepEqual(lastOf(await heard(lena), 'roles').roles.map(({ name, powers }) => [name, powers]), [['Guards', ['kick']], ['Judges', ['ban']], ['Builders', []], ['Hosts', ['invite']]]);

  // Nobody can touch the owner, admins, themselves, or anyone who does the same or looks after the channels.
  await owner.ask('member.role', { member: d, role: 'admin' });
  for (const member of [owner.welcome.you, a, b, c, d]) {
    assert.equal(await codeOf(tom.ask('member.kick', { member })), 'not-allowed', `kick ${member}`);
    assert.equal(await codeOf(ina.ask('member.ban', { member })), 'not-allowed', `ban ${member}`);
  }
  await owner.ask('member.role', { member: d, role: 'member' });
  // One of them doesn't include the other, and neither of them anything else that admins can do.
  assert.equal(await codeOf(tom.ask('member.ban', { member: e })), 'not-allowed');
  assert.equal(await codeOf(ina.ask('member.kick', { member: e })), 'not-allowed');
  for (const session of [tom, ina]) {
    for (const [op, data] of [['member.past', { member: e }], ['member.role', { member: e, role: 'admin' }], ['member.give', { member: e, role: guards, on: true }], ['role.create', { name: 'x', powers: POWERS }],
      ['role.change', { role: guards, name: 'x', powers: POWERS }], ['role.everyone', { can: [], powers: ['invite'] }], ['server.approval', { on: true }], ['waiting.list', {}], ['invite.create', {}], ['invite.list', {}], ['invite.revoke', { invite: 1 }],
      ['server.change', { name: 'x' }], ['channel.create', { name: 'x' }]]) assert.equal(await codeOf(session.ask(op, data)), 'not-allowed', op);
  }
  assert.equal(await codeOf(tom.ask('ban.list')), 'not-allowed');

  // Someone with links to make isn't safe from it.
  await tom.ask('member.kick', { member: d });
  await ada.ended;
  await ina.ask('member.ban', { member: e });
  assert.deepEqual((await ina.ask('ban.list')).banned.map(({ id }) => id), [e]);
  assert.equal(await codeOf(ina.ask('member.ban', { member: d })), 'fine'); // who has left already
  await ina.ask('ban.lift', { member: e });
  assert.deepEqual((await owner.ask('ban.list')).banned.map(({ id }) => id), [d]);

  // Ten in a row, and then not so fast. The owner can go on.
  const many = [];
  for (let index = 0; index < 12; index++) many.push((await person(`P${index}`).signIn(t, { link, can: KNOWN })).welcome.you);
  const codes = [];
  for (const member of many.slice(0, 10)) codes.push(await codeOf(tom.ask('member.kick', { member })));
  assert.deepEqual([codes.filter((code) => code === 'fine').length, codes.at(-1)], [9, 'too-fast']);
  for (const member of many.slice(9)) await owner.ask('member.kick', { member });

  // Whoever loses the role can't do it any more, on the same connection.
  await owner.ask('member.give', { member: b, role: 2, on: false });
  assert.deepEqual(lastOf(await heard(ina), 'channels').powers, { yours: [], everyone: [] });
  assert.equal(await codeOf(ina.ask('ban.list')), 'not-allowed');
  assert.equal((await heard(owner)).filter(({ kind }) => kind === 'left').length, 14);
});

test('a role that lets its people invite: only their own links, a few at a time, and none stays when it’s over', async (t) => {
  const { server, owner, members: [tom, ina], role } = await serverWith(t, 'Tom', 'Ina');
  const [a, b] = [tom, ina].map(({ welcome }) => welcome.you);
  const hosts = await role({ name: 'Hosts', powers: ['invite'] }, tom, ina);
  const makes = (session, data = {}) => session.ask('invite.create', data).then(({ invite }) => invite);
  const linkOf = ({ code }) => makeInviteLink({ serverId: server.id, addresses: [`127.0.0.1:${server.port}`], code });
  const list = async (session) => (await session.ask('invite.list')).invites.map(({ id, by }) => [id, by]);
  const joins = (name, invite) => codeOf(person(name).signIn(t, { link: linkOf(invite), can: KNOWN }));
  const own = await makes(tom);
  const other = await makes(ina);
  assert.deepEqual([await list(tom), await list(ina), (await list(owner)).length], [[[own.id, a]], [[other.id, b]], 3]);
  await tom.ask('invite.revoke', { invite: other.id }); // as if it weren't there
  assert.deepEqual(await list(ina), [[other.id, b]]);
  for (let index = 0; index < 4; index++) await makes(tom);
  assert.equal(await codeOf(makes(tom)), 'invites-yours');
  await tom.ask('invite.revoke', { invite: (await list(tom))[0][0] });
  await makes(tom);

  // Links end with the right to make them: without the role, when the role changes, and when someone goes.
  assert.equal(await joins('Bob', own), 'fine');
  await owner.ask('member.give', { member: a, role: hosts, on: false });
  assert.equal(await joins('Ada', own), 'invite-unknown');
  assert.deepEqual((await list(owner)).filter(([, by]) => by === a), []);
  assert.equal(await joins('Ada', other), 'fine');
  await owner.ask('role.change', { role: hosts, name: 'Hosts', powers: [] });
  assert.equal(await joins('Eva', other), 'invite-unknown');
  // Everyone may do it now, and then not any more.
  await owner.ask('role.everyone', { can: USUAL, powers: ['invite'] });
  assert.deepEqual(lastOf(await heard(tom), 'channels').powers, { yours: ['invite'], everyone: ['invite'] });
  const last = await makes(tom);
  await owner.ask('role.everyone', { can: ['see'] }); // from an app before 0.23.0
  await owner.ask('role.delete', { role: hosts });
  assert.equal(await joins('Eva', last), 'fine');
  await owner.ask('role.everyone', { can: USUAL, powers: [] });
  assert.equal(await joins('Tim', last), 'invite-unknown');
  // An admin is no exception. Those of the others stay.
  const before = await list(owner);
  await owner.ask('member.role', { member: a, role: 'admin' });
  const [one, two] = [await makes(tom), await makes(tom)];
  assert.equal((await list(owner)).length, before.length + 2);
  await owner.ask('member.kick', { member: a });
  for (const invite of [one, two]) assert.equal(await joins('Tim', invite), 'invite-unknown');
  assert.deepEqual(await list(owner), before);

  // Only what exists, and for everyone only inviting.
  for (const powers of [null, 'kick', {}, ['see'], ['kick', 'kick'], [5], [...POWERS, 'x']]) assert.equal(await codeOf(owner.ask('role.create', { name: 'x', powers })), 'not-understood', JSON.stringify(powers));
  for (const powers of [null, ['kick'], ['ban'], ['invite', 'kick']]) assert.equal(await codeOf(owner.ask('role.everyone', { can: USUAL, powers })), 'not-understood', JSON.stringify(powers));
});

test('a role that makes its people admins: they can do everything, and only the owner decides about it', async (t) => {
  const { owner, link, members: [tom, ina, bob, ada], general, role } = await serverWith(t, 'Tom', 'Ina', 'Bob', 'Ada');
  const [o, a, b, c, d] = [owner, tom, ina, bob, ada].map(({ welcome }) => welcome.you);
  const { channel: secret } = await owner.ask('channel.create', { name: 'secret', rules: rules('') });
  const old = await person('Lena').signIn(t, { link }); // an app that knows no roles at all
  await owner.ask('member.role', { member: b, role: 'admin' }); // Ina is an admin in the old way
  const team = await role('Team', bob);
  const roleOf = async (session, id) => lastOf((await heard(session)).filter(({ member }) => member?.id === id), 'member')?.member.role;
  await heard(tom);

  // Only the owner makes such a role, gives it, takes it away, changes it into one or back, and deletes it.
  assert.equal(await codeOf(ina.ask('role.create', { name: 'Bosses', powers: [ADMIN] })), 'not-allowed');
  assert.equal(await codeOf(ina.ask('role.change', { role: team, name: 'Team', powers: [ADMIN] })), 'not-allowed');
  const chiefs = await role({ name: 'Chiefs', powers: ['invite', ADMIN] });
  for (const [op, data] of [['member.give', { member: a, role: chiefs, on: true }], ['member.give', { member: b, role: chiefs, on: true }], ['role.change', { role: chiefs, name: 'Chiefs', powers: ['invite'] }], ['role.delete', { role: chiefs }]]) assert.equal(await codeOf(ina.ask(op, data)), 'not-allowed', op);
  assert.equal(await codeOf(owner.ask('role.everyone', { can: [...USUAL], powers: [ADMIN] })), 'not-understood');
  // The rest of it, admins can change. Apps from before 0.23.0 don't mention its powers at all.
  await ina.ask('role.change', { role: chiefs, name: 'Heads', color: '#ff0000', powers: [ADMIN, 'kick'] });
  await ina.ask('role.change', { role: chiefs, name: 'Heads' });
  await ina.ask('role.order', { roles: [chiefs, team] });
  assert.deepEqual(lastOf(await heard(tom), 'roles').roles.map(({ name, powers }) => [name, powers]), [['Heads', ['kick', ADMIN]], ['Team', []]]);

  // With it, Tom is an admin for everyone, also for an app that has never heard of roles.
  assert.equal(await codeOf(tom.ask('server.change', { name: 'Mine' })), 'not-allowed');
  await heard(old);
  await owner.ask('member.give', { member: a, role: chiefs, on: true });
  assert.deepEqual([await roleOf(old, a), await roleOf(tom, a)], ['admin', 'admin']);
  const news = await (async () => { await owner.ask('channel.change', { channel: secret, name: 'secrets', topic: '' }); return lastOf(await heard(tom), 'channels'); })();
  assert.deepEqual([news.channels.map(({ id, moderates }) => [id, moderates]), news.powers.yours, Boolean(news.everywhere)], [[[general, true], [secret, true]], [...POWERS], true]);
  await tom.ask('server.change', { name: 'Ours' });
  await tom.ask('member.past', { member: d });
  await tom.ask('member.give', { member: d, role: team, on: true });
  await tom.ask('server.approval', { on: false });
  const { invite } = await tom.ask('invite.create', {});
  await tom.ask('member.kick', { member: c });
  // He is no owner, though, and can't touch other admins, or make more of them.
  for (const [op, data] of [['member.kick', { member: o }], ['member.ban', { member: b }], ['member.role', { member: d, role: 'admin' }], ['member.give', { member: d, role: chiefs, on: true }], ['member.give', { member: a, role: chiefs, on: false }],
    ['server.mailboxes', { on: true }], ['server.delete', { name: 'Ours' }]]) assert.equal(await codeOf(tom.ask(op, data)), 'not-allowed', op);
  for (const op of ['member.kick', 'member.ban']) assert.equal(await codeOf(ina.ask(op, { member: a })), 'not-allowed');
  const guards = await role({ name: 'Guards', powers: ['kick', 'ban'] }, ada);
  for (const op of ['member.kick', 'member.ban']) assert.equal(await codeOf(ada.ask(op, { member: a })), 'not-allowed');
  await ina.ask('role.delete', { role: guards });

  // Without the word in the role, it all ends, with his links. Then the role comes back, goes, and so does he.
  await heard(old);
  await owner.ask('role.change', { role: chiefs, name: 'Heads', powers: [] });
  assert.equal(await roleOf(old, a), 'member');
  assert.equal(await codeOf(tom.ask('server.change', { name: 'Mine' })), 'not-allowed');
  assert.deepEqual(lastOf(await heard(tom), 'channels').channels.map(({ id }) => id), [general]);
  assert.ok(!(await owner.ask('invite.list', {})).invites.some(({ id }) => id === invite.id));
  await owner.ask('server.approval', { on: true });
  await assert.rejects(person('Max').signIn(t, { link, can: [...KNOWN, 'approval'] }), refusedWith('awaiting-approval'));
  await heard(tom);
  await owner.ask('role.change', { role: chiefs, name: 'Heads', powers: [ADMIN] });
  assert.equal(lastOf(await heard(tom), 'waiting').count, 1); // now that's his business, too
  await owner.ask('role.delete', { role: chiefs });
  assert.deepEqual([await roleOf(old, a), await codeOf(tom.ask('waiting.list', {}))], ['member', 'not-allowed']);
  // Someone who was made an admin in the other way stays one without such a role.
  const again = await role({ name: 'Chiefs', powers: [ADMIN] }, ina);
  await owner.ask('role.delete', { role: again });
  assert.equal(await codeOf(ina.ask('server.change', { name: 'Still here' })), 'fine');
  // The owner can take a role from an admin, and remove them.
  await role({ name: 'Bosses', powers: [ADMIN] }, tom);
  await owner.ask('member.kick', { member: a });
  await tom.ended;
});

test('a ban because of a role: messages go only where that person can delete them, and the link they came with ends', async (t) => {
  const { server, owner, members: [tom, lena], general, say, role } = await serverWith(t, 'Tom', 'Lena');
  const { channel: calm } = await owner.ask('channel.create', { name: 'calm', rules: partly('-moderate') });
  const { channel: secret } = await owner.ask('channel.create', { name: 'secret', rules: partly('-see') });
  const judges = await role({ name: 'Judges', powers: ['ban'] }, tom);
  const { invite: mine } = await owner.ask('invite.create', { uses: 5 });
  const { invite: other } = await owner.ask('invite.create', { uses: 5 });
  const eva = await person('Eva').signIn(t, { link: makeInviteLink({ serverId: server.id, addresses: [`127.0.0.1:${server.port}`], code: mine.code }), can: KNOWN });
  const left = () => Promise.all([general, calm, secret].map(async (channel) => (await owner.ask('history', { channel })).messages.length));
  const open = async () => { const { invites } = await owner.ask('invite.list'); return [mine, other].map((one) => invites.some(({ id }) => id === one.id)); };
  for (const channel of [general, calm]) await say(eva, channel, 'x');
  await owner.ask('channel.change', { channel: secret, name: 'secret', rules: NOTHING });
  await say(eva, secret, 'x');
  await owner.ask('channel.change', { channel: secret, name: 'secret', rules: partly('-see') });

  // Without the right to delete, nothing is deleted, even when an app asks for it.
  await heard(lena);
  await tom.ask('member.ban', { member: eva.welcome.you, messages: true });
  assert.deepEqual(await left(), [1, 1, 1]);
  assert.equal(lastOf(await heard(lena), 'purged'), undefined);
  assert.deepEqual(await open(), [true, true]);

  await owner.ask('role.change', { role: judges, name: 'Judges', can: ['moderate'], powers: ['ban'] });
  await tom.ask('member.ban', { member: eva.welcome.you, messages: true, link: true });
  assert.deepEqual(await left(), [0, 1, 1]);
  assert.deepEqual((await heard(lena)).filter(({ kind }) => kind === 'purged'), [{ t: 'event', kind: 'purged', channel: general, member: eva.welcome.you }]);
  assert.deepEqual(await open(), [false, true]);
  // The owner's word counts everywhere.
  await owner.ask('member.ban', { member: eva.welcome.you, messages: true });
  assert.deepEqual(await left(), [0, 0, 0]);
  assert.deepEqual(lastOf(await heard(lena), 'purged'), { t: 'event', kind: 'purged', member: eva.welcome.you });
});

test('data from 0.22.0: no role gets more than it had, and links stay', (t) => {
  const file = path.join(temporaryFolder(t), 'server.db');
  const old = new DatabaseSync(file);
  old.exec(`${MIGRATIONS.slice(0, 10).join('')} PRAGMA user_version = 10;
    INSERT INTO members (account, name, role, joined_at) VALUES ('mira', 'Mira', 'owner', 1), ('tom', 'Tom', 'admin', 1), ('ina', 'Ina', 'member', 1);
    INSERT INTO roles (name, name_key, position, manages, can) VALUES ('A', 'a', 1, 1, '["moderate"]');
    INSERT INTO member_roles VALUES (3, 1);
    INSERT INTO invites (code_hash, created_by, created_at) VALUES ('1', 1, 1), ('2', 2, 1), ('3', 3, 1);`);
  old.close();
  const store = openStore(file);
  assert.deepEqual(store.roles(), [{ id: 1, name: 'A', color: null, apart: false, manages: true, powers: [] }]);
  assert.deepEqual([1, 2, 3].map((id) => store.powers(id)), [POWERS, POWERS, []]);
  assert.deepEqual([store.openPowers(), store.isProtected(3)], [[], true]);
  store.giveRole(3, 1, false);
  assert.equal(store.isProtected(3), false);
  assert.equal(store.invites().length, 3); // she was an admin once, and nothing has changed about that now
  store.setRole(2, 'member');
  assert.deepEqual(store.invites().map(({ by }) => by), [3, 1]);

  // The last places for links are for the owner and admins.
  while (store.invites().length < LIMITS.invites - LIMITS.invitesKept) store.createInvite({ memberId: 1 });
  assert.throws(() => store.createInvite({ memberId: 2, limited: true }), refusedWith('invites-full'));
  while (store.invites().length < LIMITS.invites) store.createInvite({ memberId: 1 });
  assert.throws(() => store.createInvite({ memberId: 1 }), refusedWith('invite-limit'));
  store.close();
});

test('categories: their rules count for all channels in them, and nothing opens when one is deleted', async (t) => {
  const { owner, members: [tom, ina], general, role } = await serverWith(t, 'Tom', 'Ina');
  const team = await role('Team', tom);
  const readOnly = rules('', { [team]: 'see' });
  const { category } = await owner.ask('category.create', { name: 'Team', rules: readOnly });
  const { channel: a } = await owner.ask('channel.create', { name: 'a', category });
  const { channel: b } = await owner.ask('channel.create', { name: 'b', category, rules: writtenBy(team) });
  const seen = (event) => event.channels.map(({ id, category: place, limited, writes }) => `${id} in ${place}${limited ? ' limited' : ''}${writes ? ' writes' : ''}`);
  assert.deepEqual(seen(lastOf(await heard(tom), 'channels')), [`${general} in null writes`, `${a} in ${category} limited`, `${b} in ${category} writes`]);
  const others = lastOf(await heard(ina), 'channels');
  assert.deepEqual(seen(others), [`${general} in null writes`, `${b} in ${category}`]);
  assert.deepEqual(others.categories, [{ id: category, name: 'Team' }]);

  // A category without a channel for them isn't mentioned.
  await owner.ask('channel.change', { channel: b, name: 'b', rules: onlyFor(team) });
  const less = lastOf(await heard(ina), 'channels');
  assert.deepEqual([seen(less), less.categories], [[`${general} in null writes`], []]);
  await owner.ask('category.change', { category, name: 'Hidden from Ina' }); // without rules, they stay
  assert.deepEqual(await heard(ina), []);
  assert.equal(lastOf(await heard(tom), 'channels').categories[0].name, 'Hidden from Ina');

  // An app from before 0.19.0 changes a name, and the rest stays.
  await owner.ask('channel.change', { channel: b, name: 'bee', topic: '' });
  assert.deepEqual(lastOf(await heard(owner), 'channels').channels.find(({ id }) => id === b), { id: b, name: 'bee', kind: 'text', topic: '', category, limited: true, writes: true, attaches: true, moderates: true, rules: onlyFor(team) });
  assert.deepEqual(lastOf(await heard(tom), 'channels').channels.find(({ id }) => id === b), { id: b, name: 'bee', kind: 'text', topic: '', category, limited: true, writes: true, attaches: true, moderates: false });

  await owner.ask('category.delete', { category });
  assert.deepEqual(await heard(ina), []);
  const after = lastOf(await heard(owner), 'channels');
  assert.deepEqual(after.channels.map(({ id, category: place, rules: said }) => [id, place, said]), [[general, null, NOTHING], [a, null, readOnly], [b, null, onlyFor(team)]]);

  // Neither does anything open when the role is deleted.
  await owner.ask('role.delete', { role: team });
  const end = await heard(tom);
  assert.deepEqual([lastOf(end, 'roles').roles, seen(lastOf(end, 'channels'))], [[], [`${general} in null writes`]]);
  assert.deepEqual(lastOf(await heard(owner), 'channels').channels.map(({ rules: said }) => said), [NOTHING, rules(''), onlyFor()]);
  assert.deepEqual((await heard(ina)).map(({ kind }) => kind), ['roles']);
});

test('the order of channels, categories and roles', async (t) => {
  const { owner, members: [tom], general, role } = await serverWith(t, 'Tom');
  const make = async (name, category = null) => (await owner.ask('channel.create', { name, category })).channel;
  const { category: games } = await owner.ask('category.create', { name: 'Games' });
  const { category: talk } = await owner.ask('category.create', { name: 'Talk' });
  const [chess, music, cards] = [await make('chess', games), await make('music'), await make('cards', games)];
  const order = async () => { const { channels, categories } = lastOf(await heard(tom), 'channels'); return [channels.map(({ id }) => id), categories.map(({ id }) => id)]; };
  assert.deepEqual(await order(), [[general, music, chess, cards], [games]]);
  await owner.ask('channel.order', { order: [{ category: null, channels: [music] }, { category: talk, channels: [general] }, { category: games, channels: [cards, chess] }] });
  assert.deepEqual(await order(), [[music, general, cards, chess], [talk, games]]);
  // A new one comes last in its place, also after another one was moved there.
  const movies = await make('movies', talk);
  await owner.ask('channel.change', { channel: music, name: 'music', category: talk });
  assert.deepEqual((await order())[0], [general, movies, music, cards, chess]);

  for (const wrong of [[], [{ category: talk, channels: [] }], [{ category: null, channels: [general, movies, music, cards, chess] }],
    [{ category: null, channels: [general, movies, music, cards] }, { category: talk, channels: [] }, { category: games, channels: [] }],
    [{ category: null, channels: [general, movies, music, cards, chess, chess] }, { category: talk, channels: [] }, { category: games, channels: [] }],
    [{ category: null, channels: [general, movies, music, cards, 999] }, { category: talk, channels: [] }, { category: games, channels: [] }],
    [{ category: null, channels: [general, movies, music, cards, chess] }, { category: talk, channels: [] }, { category: talk, channels: [] }]]) {
    await assert.rejects(owner.ask('channel.order', { order: wrong }), refusedWith('order-outdated'));
  }
  for (const wrong of [null, 'x', [null], [{ category: null }], [{ category: null, channels: 'x' }]]) await assert.rejects(owner.ask('channel.order', { order: wrong }), refusedWith('not-understood'));
  await owner.ask('category.delete', { category: talk });
  assert.deepEqual(await order(), [[general, movies, music, cards, chess], [games]]);

  const [a, b, c] = [await role('A'), await role('B'), await role('C')];
  await owner.ask('role.order', { roles: [c, a, b] });
  assert.deepEqual(lastOf(await heard(tom), 'roles').roles.map(({ name }) => name), ['C', 'A', 'B']);
  for (const wrong of [[a, b], [a, b, b], [a, b, 999], [a, b, c, c]]) await assert.rejects(owner.ask('role.order', { roles: wrong }), refusedWith('order-outdated'));
});

test('who can change roles, and give them to whom', async (t) => {
  const { owner, members: [tom, ina, lena], role } = await serverWith(t, 'Tom', 'Ina', 'Lena');
  const team = await role('Team');
  const you = (session) => session.welcome.you;
  for (const [op, data] of [['role.create', { name: 'Mine' }], ['role.change', { role: team, name: 'Mine' }], ['role.delete', { role: team }], ['role.order', { roles: [team] }], ['member.give', { member: you(ina), role: team, on: true }],
    ['category.create', { name: 'x' }], ['category.change', { category: 1, name: 'x' }], ['category.delete', { category: 1 }], ['channel.order', { order: [] }]]) await assert.rejects(ina.ask(op, data), refusedWith('not-allowed'), op);

  await owner.ask('member.role', { member: you(tom), role: 'admin' });
  await owner.ask('member.role', { member: you(lena), role: 'admin' });
  await tom.ask('member.give', { member: you(tom), role: team, on: true });
  await tom.ask('member.give', { member: you(ina), role: team, on: true });
  await tom.ask('member.give', { member: you(ina), role: team, on: true }); // twice is no problem
  await owner.ask('member.give', { member: you(lena), role: team, on: true });
  await owner.ask('member.give', { member: you(owner), role: team, on: true });
  for (const member of [you(lena), you(owner)]) await assert.rejects(tom.ask('member.give', { member, role: team, on: false }), refusedWith('not-allowed'));
  await assert.rejects(tom.ask('member.give', { member: 999, role: team, on: true }), refusedWith('member-unknown'));
  await assert.rejects(tom.ask('member.give', { member: you(ina), role: 999, on: true }), refusedWith('role-unknown'));
  await assert.rejects(tom.ask('member.give', { member: you(ina), role: team, on: 'yes' }), refusedWith('not-understood'));

  // Names and rules that aren't right.
  for (const name of ['', ' ', 'x'.repeat(33), 5]) await assert.rejects(owner.ask('role.create', { name }), refusedWith('role-name'));
  await assert.rejects(owner.ask('role.create', { name: 'TEAM' }), refusedWith('role-name-taken'));
  await assert.rejects(owner.ask('role.create', { name: 'Red', color: 'red' }), refusedWith('not-understood'));
  const { role: red } = await owner.ask('role.create', { name: 'Red', color: '#ff0000', apart: true });
  await assert.rejects(owner.ask('role.change', { role: red, name: 'team' }), refusedWith('role-name-taken'));
  await owner.ask('role.change', { role: red, name: 'red', color: null });
  assert.deepEqual(lastOf(await heard(ina), 'roles').roles, [{ id: team, name: 'Team', color: null, apart: false, manages: false, powers: [] }, { id: red, name: 'red', color: null, apart: false, manages: false, powers: [] }]);
  await assert.rejects(owner.ask('category.create', { name: '' }), refusedWith('category-name'));
  for (const [wish, code] of [[rules('', { 999: 'see' }), 'role-unknown'], [rules('pin'), 'not-understood'], [rules('', { [team]: '-pin' }), 'not-understood'], [{ everyone: ['see'], roles: [] }, 'not-understood'], [null, 'not-understood'], ['none', 'not-understood']]) await assert.rejects(owner.ask('category.create', { name: 'x', rules: wish }), refusedWith(code));
  // Versions 0.19.0 and 0.20.0 said it in other ways. Without a word, the place would be open.
  for (const wish of [{ see: [team] }, { write: [] }, { see: 'all', write: 'all' }]) for (const [op, more] of [['category.create', {}], ['channel.create', {}], ['channel.change', { channel: 1 }]]) await assert.rejects(owner.ask(op, { name: 'x', ...more, ...wish }), refusedWith('not-understood'));
  await assert.rejects(owner.ask('channel.create', { name: 'x', category: 999 }), refusedWith('category-unknown'));
  await assert.rejects(owner.ask('channel.create', { name: 'x', rules: onlyFor(team, 999) }), refusedWith('role-unknown'));
  await assert.rejects(owner.ask('channel.create', { name: 'x', category: 'x' }), refusedWith('not-understood'));
  assert.equal(lastOf(await heard(ina), 'channels'), undefined); // nothing half done

  // A new role never takes over what an old one opened, also when it was the last.
  await owner.ask('channel.create', { name: 'x', rules: onlyFor(red) });
  await owner.ask('role.delete', { role: red });
  assert.ok((await owner.ask('role.create', { name: 'red' })).role > red);
});

test('a server without a channel for someone: they can still be there', async (t) => {
  const { owner, members: [tom], general, role } = await serverWith(t, 'Tom');
  const team = await role('Team');
  await owner.ask('channel.change', { channel: general, name: 'general', rules: onlyFor(team) });
  const news = lastOf(await heard(tom), 'channels');
  assert.deepEqual([news.channels, news.categories], [[], []]);
  assert.deepEqual((await tom.ask('search', { words: 'x' })).messages, []);
  await owner.ask('member.give', { member: tom.welcome.you, role: team, on: true });
  assert.deepEqual(lastOf(await heard(tom), 'channels').channels.map(({ id }) => id), [general]);
});

test('whatever happens in whichever order: what the server keeps in mind is what a fresh look gives', (t) => {
  let seed = 20261227;
  const chance = (most) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % most; };
  const pick = (list) => list[chance(list.length)];
  const folder = temporaryFolder(t);
  const store = openStore(':memory:');
  const { code: hosts } = store.createInvite({ role: 'owner', uses: null });
  const { code } = store.createInvite({ lifetimeMs: null });
  store.join({ account: 'a0', device: 'd0', name: 'A0', code: hosts });
  let count = 1;
  const words = () => PERMISSIONS.filter(() => chance(3) > 0);
  const powers = () => [...POWERS.filter(() => chance(4) === 0), ...chance(8) ? [] : [ADMIN]];
  let [most, ended] = [0, 0]; // open links
  const some = () => { const yes = words().filter(() => chance(2)); return { yes, no: words().filter((word) => !yes.includes(word)) }; };
  const wish = (like) => pick([NOTHING, ...like ? [NOTHING, NOTHING] : [], readRules({ everyone: some(), roles: store.roles().filter(() => chance(3) === 0).map(({ id }) => ({ role: id, ...some() })) })]);
  const attempts = {
    join() { store.join({ account: `a${count}`, device: `d${count}`, name: `A${count++}`, code }); },
    back() { const left = `a${chance(count)}`; store.join({ account: left, device: left.replace('a', 'd'), name: left, code }); },
    owner() { const next = `a${chance(count)}`; if (store.memberByAccount(next)?.leftAt === null) store.join({ account: next, device: 'x', name: next, code: hosts }); },
    leave() { store.leave(pick(store.members()).id, pick([null, 'kicked'])); },
    admin() { const { id, role } = pick(store.members()); if (role !== 'owner') store.setRole(id, pick(['admin', 'member', 'member'])); },
    newRole() { store.createRole({ name: `R${count++}`, color: null, apart: false, manages: chance(8) === 0, can: chance(2) ? words() : undefined, powers: powers() }); },
    everyone() { store.changeEveryone(chance(3) ? USUAL : words(), pick([undefined, [], [], ['invite']])); },
    invite() { const { id } = pick(store.members()); if (store.powers(id).includes('invite')) store.createInvite({ memberId: id, limited: store.member(id).role === 'member' }); },
    changeRole() { if (store.roles().length) { const { id, name } = pick(store.roles()); store.changeRole(id, { name, color: null, apart: true, manages: chance(6) === 0, can: pick([undefined, words()]), powers: pick([undefined, powers()]) }); } },
    deleteRole() { if (store.roles().length) store.deleteRole(pick(store.roles()).id); },
    give() { if (store.roles().length) store.giveRole(pick(store.members()).id, pick(store.roles()).id, chance(3) > 0); },
    newCategory() { store.createCategory({ name: 'C', rules: wish(false) }); },
    changeCategory() { if (store.categories().length) store.changeCategory(pick(store.categories()).id, { name: 'C', rules: pick([undefined, wish(false)]) }); },
    deleteCategory() { if (store.categories().length) store.deleteCategory(pick(store.categories()).id); },
    newChannel() { store.createChannel(`c${count++}`, '', { category: pick([null, ...store.categories().map(({ id }) => id), 999]), rules: wish(true) }); },
    changeChannel() { const { id, name } = pick(store.channels()); store.changeChannel(id, { name, topic: '', category: pick([undefined, null, ...store.categories().map((one) => one.id)]), rules: pick([undefined, wish(true)]) }); },
    deleteChannel() { store.deleteChannel(pick(store.channels()).id); },
    order() {
      const groups = groupsOf({ channels: store.channels(), categories: store.categories() });
      const next = chance(2) && store.categories().length ? stepCategory(groups, pick(store.categories()).id, pick([1, -1])) : stepChannel(groups, pick(store.channels()).id, pick([1, -1]));
      if (next) store.orderChannels(orderOf(next));
    },
    write() { store.addMessage(pick(store.members()).id, pick(store.channels()).id, `n${count++}`, 'x'); },
  };
  const names = [...Object.keys(attempts), 'newChannel', 'newCategory', 'newRole']; // more is made than deleted
  const look = (from) => from.members().map(({ id, role, roles }) => [id, role, roles, from.manages(id), from.powers(id), from.isProtected(id), [...from.access(id)]]);
  let refused = 0;
  for (let step = 0; step < 1500; step++) {
    const before = store.channels();
    const ruled = new Map(before.map((channel) => [channel.id, levelsOf(channel, store.categories().find(({ id }) => id === channel.category), store.everywhere())]));
    const closed = new Map(store.members().map(({ id }) => [id, new Set(store.channels().filter((channel) => !store.access(id).has(channel.id)).map(({ id: channel }) => channel))]));
    const name = pick(names);
    try { attempts[name](); } catch (error) {
      if (!(error instanceof RefusedError)) throw error;
      refused++;
      assert.deepEqual(store.channels(), before);
    }
    if (['deleteCategory', 'write', 'leave'].includes(name)) for (const { id } of store.members()) {
      // These never open anything. An order can, because a channel follows its new category, and the page asks first.
      if (closed.has(id)) for (const channel of store.access(id).keys()) assert.ok(!closed.get(id).has(channel), `${name} opened a channel`);
    }
    // Without a role, only what it forbade opens.
    if (name === 'deleteRole') for (const [id, channels] of closed) for (const channel of store.access(id).keys()) {
      if (channels.has(channel)) assert.ok(ruled.get(channel).some(({ roles }) => roles.some(({ role, no }) => no.includes('see') && !store.roles().some((one) => one.id === role))));
    }
    // What someone couldn't see before isn't new for them.
    for (const [id, channels] of closed) if (name !== 'write') for (const channel of store.access(id).keys()) if (channels.has(channel)) assert.equal(store.unreadIn(id, channel).unread, 0, name);
    // Nobody keeps a link without the right to make one.
    const links = store.invites();
    for (const { by } of links) assert.ok(by === null || store.powers(by).includes('invite'), `${name} left a link open`);
    if (name !== 'invite' && links.length < most) ended++;
    most = links.length;
    if (step % 25) continue;
    const file = path.join(folder, `${step}.db`);
    store.copyTo(file);
    const fresh = openStore(file);
    assert.deepEqual(look(store), look(fresh), `after ${name}`);
    assert.deepEqual([store.channels(), store.everywhere()], [fresh.channels(), fresh.everywhere()]);
    fresh.close();
  }
  assert.ok(ended > 10, `${ended}`);
  assert.ok(refused > 10 && store.channels().length > 3 && store.members().length > 3, `${refused} ${store.channels().length} ${store.members().length}`);
  store.close();
});

test('data from 0.18.0: every channel stays as it was, for everyone', (t) => {
  const file = path.join(temporaryFolder(t), 'server.db');
  const old = new DatabaseSync(file);
  old.exec(`${MIGRATIONS.slice(0, 6).join('')} PRAGMA user_version = 6;
    INSERT INTO members (account, name, role, joined_at) VALUES ('mira', 'Mira', 'owner', 1), ('tom', 'Tom', 'member', 1);
    INSERT INTO channels (name, name_key, created_at) VALUES ('general', 'general', 1), ('a', 'a', 1);
    INSERT INTO messages (channel_id, member_id, nonce, text, sent_at) VALUES (2, 1, 'n', 'From before', 1);`);
  old.close();
  const store = openStore(file);
  assert.deepEqual(store.channels(), [{ id: 1, name: 'general', kind: 'text', topic: '', category: null, rules: NOTHING }, { id: 2, name: 'a', kind: 'text', topic: '', category: null, rules: NOTHING }]);
  assert.deepEqual([...store.access(2)].map(([id, { write, files }]) => [id, write, files]), [[1, true, true], [2, true, true]]);
  assert.equal(store.unreadIn(2, 2).unread, 1);
  store.createChannel('b', ''); // comes after the old ones
  assert.deepEqual(store.channels().map(({ name }) => name), ['general', 'a', 'b']);

  for (let i = 0; i < LIMITS.roles; i++) store.createRole({ name: `${i}`, color: null, apart: true });
  assert.throws(() => store.createRole({ name: 'x', color: null, apart: true }), refusedWith('role-limit'));
  for (let i = 0; i < LIMITS.categories; i++) store.createCategory({ name: 'The same name' });
  assert.throws(() => store.createCategory({ name: 'x' }), refusedWith('category-limit'));
  store.close();
});

test('data from 0.19.0: whoever could see something or write there still can, and nobody else', (t) => {
  const file = path.join(temporaryFolder(t), 'server.db');
  const old = new DatabaseSync(file);
  // Every pair of old rules: as a category with a channel that follows it, and as a channel in it that has its own.
  const kinds = ['"all"', '[]', '[1]', '[2]', '[1,2]'];
  const pairs = kinds.flatMap((see) => kinds.map((write) => [see, write]));
  const quote = (value) => (value === null ? 'NULL' : `'${value}'`);
  old.exec(`${MIGRATIONS.slice(0, 7).join('')} PRAGMA user_version = 7;
    INSERT INTO members (account, name, role, joined_at) VALUES ('mira', 'Mira', 'owner', 1), ('tom', 'Tom', 'member', 1), ('ina', 'Ina', 'member', 1), ('lena', 'Lena', 'member', 1), ('old', 'Old', 'member', 1);
    INSERT INTO roles (name, name_key, position) VALUES ('A', 'a', 1), ('B', 'b', 2);
    INSERT INTO member_roles VALUES (2, 1), (3, 2), (4, 1), (4, 2);`);
  const before = [];
  const channel = (category, see, write, counts) => {
    before.push(counts);
    old.exec(`INSERT INTO channels (name, name_key, created_at, category, see, write) VALUES ('c${before.length}', 'c${before.length}', 1, ${category}, ${quote(see)}, ${quote(write)});`);
  };
  pairs.forEach(([see, write], index) => {
    old.exec(`INSERT INTO categories (name, position, see, write) VALUES ('C', ${index + 1}, '${see}', '${write}');`);
    channel(index + 1, null, null, [see, write]);
    channel(index + 1, '[1]', null, ['[1]', write]);
    channel(index + 1, null, '"all"', [see, '"all"']);
    channel('NULL', see, write, [see, write]);
  });
  old.close();
  const store = openStore(file);
  const passes = (rule, roles) => rule === '"all"' || JSON.parse(rule).some((role) => roles.includes(role));
  for (const member of store.members()) for (const { id } of store.channels()) {
    const [see, write] = before[id - 1].map((rule) => member.role === 'owner' || passes(rule, member.roles));
    const can = store.access(member.id).get(id);
    assert.deepEqual([Boolean(can), can?.write ?? false, can?.files ?? false, can?.moderate ?? false], [see, see && write, see && write, member.role === 'owner'], `${member.name} in ${before[id - 1]}`);
  }
  const open = store.channels().filter(({ rules: own }) => isDeepStrictEqual(own, NOTHING)).length;
  assert.equal(open, pairs.length + 1); // those still follow their category, and one never had a rule
  store.close();
});

test('data from 0.20.0: everyone can do exactly what they could before', (t) => {
  let seed = 20;
  const chance = (most) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % most; };
  const words = () => PERMISSIONS.slice(0, 4).filter(() => chance(2)); // those of that time
  const random = () => ({ everyone: words(), roles: [1, 2].filter(() => chance(3)).map((role) => { const yes = words(); return { role, yes, no: words().filter((word) => !yes.includes(word)) }; }) });
  const file = path.join(temporaryFolder(t), 'server.db');
  const old = new DatabaseSync(file);
  old.exec(`${MIGRATIONS.slice(0, 8).join('')} PRAGMA user_version = 8;
    INSERT INTO members (account, name, role, joined_at) VALUES ('mira', 'Mira', 'owner', 1), ('tom', 'Tom', 'member', 1), ('ina', 'Ina', 'member', 1), ('lena', 'Lena', 'member', 1), ('old', 'Old', 'member', 1);
    INSERT INTO roles (name, name_key, position) VALUES ('A', 'a', 1), ('B', 'b', 2);
    INSERT INTO member_roles VALUES (2, 1), (3, 2), (4, 1), (4, 2);`);
  const usual = { everyone: ['see', 'write', 'files'], roles: [] };
  const counts = []; // the rules for each channel. In 0.20.0, those of the category counted only for a channel without its own
  for (let i = 0; i < 150; i++) {
    const own = chance(3) ? random() : null;
    const category = chance(4) ? { id: i + 1, rules: chance(6) ? random() : usual } : null;
    if (category) old.prepare('INSERT INTO categories (id, name, position, rules) VALUES (?, ?, ?, ?)').run(category.id, 'C', i, JSON.stringify(category.rules));
    old.prepare('INSERT INTO channels (name, name_key, created_at, category, rules) VALUES (?, ?, 1, ?, ?)').run(`c${i}`, `c${i}`, category?.id ?? null, own && JSON.stringify(own));
    counts.push(own ?? category?.rules ?? usual);
  }
  old.close();
  const store = openStore(file);
  const could = ({ everyone, roles }, mine) => {
    const own = roles.filter(({ role }) => mine.includes(role));
    const can = (what) => own.some(({ yes }) => yes.includes(what)) || (everyone.includes(what) && !own.some(({ no }) => no.includes(what)));
    const [see, write] = [can('see'), can('see') && can('write')];
    return { see, write, files: write && can('files'), moderate: see && can('moderate'), speak: see, share: see };
  };
  for (const member of store.members().filter(({ role }) => role === 'member')) for (const { id } of store.channels()) {
    const before = could(counts[id - 1], member.roles);
    assert.deepEqual(store.access(member.id).get(id) ?? null, before.see ? before : null, `${member.name} in ${JSON.stringify(counts[id - 1])}`);
  }
  // What was as usual is open now, where nothing can come between.
  for (const { rules: said } of [...store.categories(), ...store.channels().filter(({ category }) => category === null)]) {
    assert.equal(said.everyone.yes.some((word) => usual.everyone.includes(word)) || said.everyone.no.includes('moderate'), false);
  }
  store.close();
});

test('data from 0.21.0: everyone can do exactly what they could before', (t) => {
  const file = path.join(temporaryFolder(t), 'server.db');
  const old = new DatabaseSync(file);
  const places = [NOTHING, onlyFor(1), writtenBy(2), partly('', { 1: 'moderate', 2: '-files' }), partly('see -write', { 2: 'write' })];
  old.exec(`${MIGRATIONS.slice(0, 9).join('')} PRAGMA user_version = 9;
    INSERT INTO members (account, name, role, joined_at) VALUES ('mira', 'Mira', 'owner', 1), ('tom', 'Tom', 'member', 1), ('ina', 'Ina', 'member', 1), ('lena', 'Lena', 'member', 1);
    INSERT INTO roles (name, name_key, position) VALUES ('A', 'a', 1), ('B', 'b', 2);
    INSERT INTO member_roles VALUES (2, 1), (3, 2);`);
  const levels = [];
  places.forEach((rules, index) => old.prepare('INSERT INTO categories (name, position, rules) VALUES (?, ?, ?)').run('C', index, JSON.stringify(rules)));
  for (const own of places) for (const [index, above] of [NOTHING, ...places].entries()) {
    old.prepare('INSERT INTO channels (name, name_key, created_at, category, rules) VALUES (?, ?, 1, ?, ?)').run(`c${levels.length}`, `c${levels.length}`, index || null, JSON.stringify(own));
    levels.push([own, above]);
  }
  old.close();
  const store = openStore(file);
  assert.deepEqual(store.everywhere(), { everyone: forEveryone(USUAL), roles: [] });
  for (const member of store.members().filter(({ role }) => role === 'member')) levels.forEach((one, index) => {
    const before = accessTo(one, { roles: member.roles });
    assert.deepEqual(store.access(member.id).get(index + 1) ?? null, before.see ? before : null, `${member.name} in ${JSON.stringify(one)}`);
  });
  store.close();
});

test('the app: roles, categories and the order through its own requests, and folded categories stay folded', async (t) => {
  const { server, owner, link, general } = await serverWith(t);
  const file = path.join(temporaryFolder(t), 'account.vault');
  const start = async () => {
    const app = await testApp(t, { vault: createVault({ file, protector: filePermissionProtector() }) });
    await app.listen();
    return { ...app, server: () => app.last('server') ?? app.last('state').servers[0], tell: (action, data) => app.ask(action, { server: server.id, ...data }) };
  };
  const tom = await start();
  await tom.ask('profile', { name: 'Tom', username: 'tom' });
  assert.equal((await tom.ask('join', { link })).status, 200);
  await until(() => tom.server()?.state === 'online', 'the server');
  const { you } = tom.server();
  assert.deepEqual([tom.server().arranges, tom.server().roles, tom.server().categories], [true, [], []]);
  assert.equal((await tom.tell('role/create', { name: 'Team', color: null, apart: true })).code, 'not-allowed');
  await owner.ask('member.role', { member: you, role: 'admin' });
  await until(() => isDeepStrictEqual(tom.server().channels[0].rules, NOTHING) && tom.server().manages, 'the rules');

  const { role } = await tom.tell('role/create', { name: 'Team', color: '#2b9a83', apart: true });
  const { role: other } = await tom.tell('role/create', { name: 'Other', color: null, apart: false });
  const { category } = await tom.tell('category/create', { name: 'Work', rules: onlyFor(role) });
  const own = rules('', { [role]: 'see', [other]: 'see write -files' });
  const { channel } = await tom.tell('channel/create', { name: 'plans', topic: '', category, rules: own });
  assert.equal((await tom.tell('member/give', { member: you, role, on: true })).status, 200);
  assert.equal((await tom.tell('role/order', { roles: [other, role] })).status, 200);
  assert.equal((await tom.tell('role/change', { role: other, name: 'Others', color: '#d0574f', apart: true })).status, 200);
  await until(() => tom.server().roles[0]?.name === 'Others' && tom.server().channels.length === 2, 'the news');
  assert.deepEqual(tom.server().roles, [{ id: other, name: 'Others', color: '#d0574f', apart: true, manages: false, powers: [] }, { id: role, name: 'Team', color: '#2b9a83', apart: true, manages: false, powers: [] }]);
  assert.deepEqual(tom.server().members.find(({ id }) => id === you).roles, [role]);
  assert.deepEqual(tom.server().categories, [{ id: category, name: 'Work', rules: onlyFor(role) }]);
  assert.deepEqual(tom.server().channels[1], { id: channel, name: 'plans', voice: false, topic: '', category, limited: true, writes: true, attaches: true, moderates: true, rules: own, read: 0, unread: 0 });

  // Only the name changes: what isn't given stays.
  await tom.tell('channel/change', { channel, name: 'ideas', topic: '' });
  await tom.tell('category/change', { category, name: 'Work' });
  await tom.tell('channel/order', { order: [{ category: null, channels: [] }, { category, channels: [channel, general] }] });
  await until(() => tom.server().channels[1].id === general, 'the order');
  assert.deepEqual(tom.server().channels.map(({ name, category: place, rules: said }) => [name, place, said]), [['ideas', category, own], ['general', category, NOTHING]]);
  assert.deepEqual(tom.server().categories[0].rules, onlyFor(role));
  assert.equal((await tom.tell('channel/order', { order: [{ category: null, channels: [general] }] })).code, 'order-outdated');
  for (const [action, data] of [['channel/order', { order: 'x' }], ['channel/order', { order: [{ channels: ['x'] }] }], ['role/create', { name: 5, color: null }], ['category/create', { name: 'x', rules: 5 }], ['category/create', { name: 'x', rules: null }], ['channel/create', { name: 'x', topic: '', rules: { everyone: ['see'], roles: [] } }], ['channel/create', { name: 'x', topic: '', rules: null }],
    ['channel/create', { name: 'x', topic: '', category: 'x' }], ['member/give', { member: you }], ['category/fold', { category: 'x', on: true }]]) assert.equal((await tom.tell(action, data)).status, 400, action);

  // What counts on the whole server.
  assert.deepEqual(tom.server().everywhere, { everyone: forEveryone(USUAL), roles: [] });
  assert.equal((await tom.tell('role/change', { role: other, name: 'Others', color: null, apart: true, can: ['moderate'] })).status, 200);
  assert.equal((await tom.tell('role/everyone', { can: ['see', 'write'] })).status, 200);
  await until(() => tom.server().everywhere.roles.length && !tom.server().everywhere.everyone.yes.includes('files'), 'both');
  assert.deepEqual(tom.server().everywhere, { everyone: forEveryone(['see', 'write']), roles: [{ role: other, yes: ['moderate'], no: [] }] });
  for (const can of ['see', ['See'], [5], null]) assert.equal((await tom.tell('role/everyone', { can })).status, 400);
  assert.equal((await tom.tell('role/everyone', { can: USUAL })).status, 200);

  // What people can do with others.
  assert.deepEqual(tom.server().powers, { yours: POWERS, everyone: [] });
  assert.equal((await tom.tell('role/change', { role: other, name: 'Others', color: null, apart: true, powers: ['ban', 'kick'] })).status, 200);
  assert.equal((await tom.tell('role/everyone', { can: USUAL, powers: ['invite'] })).status, 200);
  await until(() => tom.server().powers.everyone.length && tom.server().roles[0].powers.length, 'the powers');
  assert.deepEqual([tom.server().roles[0].powers, tom.server().powers.everyone, tom.server().everywhere.roles.length], [['kick', 'ban'], ['invite'], 1]);
  for (const powers of ['ban', [5], null]) assert.equal((await tom.tell('role/everyone', { can: USUAL, powers })).status, 400);

  // Folding is only for you, and stays after a restart.
  await tom.tell('category/fold', { category, on: true });
  await until(() => tom.server().folded.length, 'the fold');
  await tom.app.close();
  const again = await start();
  await until(() => again.last('server')?.state === 'online', 'the server');
  assert.deepEqual(again.server().folded, [category]);
  await again.tell('category/fold', { category, on: false });
  await until(() => !again.server().folded.length, 'the end of the fold');
  assert.equal((await again.tell('role/delete', { role: other })).status, 200);
  assert.equal((await again.tell('category/delete', { category })).status, 200);
  await until(() => !again.server().categories.length && again.server().roles.length === 1, 'the end of both');
  assert.deepEqual(again.server().channels.map(({ category: place, rules: said }) => [place, said]), [[null, rules('', { [role]: 'see' })], [null, onlyFor(role)]]);
  await again.tell('member/give', { member: you, role, on: false });

  // Without a role, a member hears nothing from a channel they could see before, and their app forgets it.
  await owner.ask('member.role', { member: you, role: 'member' });
  await until(() => !again.server().channels.length, 'no channel');
  assert.equal(again.server().state, 'online');
  assert.equal((await again.tell('open', { channel: general })).code, 'channel-unknown');
});
