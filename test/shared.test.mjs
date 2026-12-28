import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { deriveSecret, fromBase64Url, randomBytes, signedBytes, signingKey, toBase64Url, verify } from '../shared/crypto.mjs';
import { keysForServer, newSecrets, serverIdOf } from '../shared/identity.mjs';
import { DEFAULT_PORT, LinkError, findInvites, makeInviteLink, parseAddress, parseInviteLink } from '../shared/link.mjs';
import { REASONS, RefusedError, SIGN, chooseProtocol, deviceApprovalParts, parseMessage } from '../shared/protocol.mjs';
import { cleanVersion, compareVersions, isNewer } from '../shared/version.mjs';
import { LIMITS, cleanChannelName, cleanMessage, cleanName, cleanTopic, cleanUsername, comesFrom, countCharacters, isServerName, nameKey, numberedUsername, suggestUsername, usernameKey } from '../shared/text.mjs';

test('shared code uses nothing that only Node has', () => {
  const folder = new URL('../shared/', import.meta.url);
  const files = readdirSync(folder);
  assert.ok(files.length >= 6);
  for (const file of files) {
    const code = readFileSync(new URL(file, folder), 'utf8');
    for (const [, from] of code.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) assert.match(from, /^\.\/[\w-]+\.mjs$/, `${file} imports ${from}`);
    assert.doesNotMatch(code.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''), /\b(?:Buffer|process|require|__dirname)\b/, file);
  }
});

test('a server’s name counts as typed, however its quotes and dashes look', () => {
  for (const [typed, name] of [["Mira's server", 'Mira’s server'], ['Mira’s server', "Mira's server"], ['  Moon   Club ', 'Moon Club'], ['"A" - B', '“A” – B'], ['A long name...', 'A long name…'], ['Zoe\u0308', 'Zoë'], ['🌙', '🌙']]) assert.ok(isServerName(typed, name), typed);
  for (const typed of ['', ' ', 'moon club', 'Moon', 'Moon Club!', 'MoonClub', null, undefined, 5, {}]) assert.equal(isServerName(typed, 'Moon Club'), false);
  assert.equal(isServerName('', ''), false);
});

test('base64url accepts only one spelling', () => {
  for (const length of [0, 1, 2, 3, 32]) {
    const bytes = randomBytes(length);
    assert.deepEqual(fromBase64Url(toBase64Url(bytes)), bytes);
  }
  assert.equal(fromBase64Url('AB'), null); // the last bits aren't zero
  for (const bad of ['A', 'AA==', 'A+A/', 'AA AA', 5, null, undefined]) assert.equal(fromBase64Url(bad), null);
  assert.equal(fromBase64Url(toBase64Url(randomBytes(31)), 32), null);
});

test('signatures belong to one key, one purpose and one list of parts', async () => {
  const key = await signingKey(randomBytes(32));
  const other = await signingKey(randomBytes(32));
  const signature = await key.sign('purpose', ['a', 'b']);
  assert.equal(await verify(key.publicText, signature, 'purpose', ['a', 'b']), true);
  assert.equal(await verify(other.publicText, signature, 'purpose', ['a', 'b']), false);
  assert.equal(await verify(key.publicText, signature, 'other', ['a', 'b']), false);
  assert.equal(await verify(key.publicText, signature, 'purpose', ['ab']), false);
  for (const bad of [null, '', 'x', 7, toBase64Url(randomBytes(64))]) {
    assert.equal(await verify(key.publicText, bad, 'purpose', ['a', 'b']), false);
    assert.equal(await verify(bad, signature, 'purpose', ['a', 'b']), false);
  }
  assert.notDeepEqual(signedBytes('x', ['a","b']), signedBytes('x', ['a', 'b']));
  assert.throws(() => signedBytes('x', [1]));
});

test('the signing key matches the published Ed25519 example', async () => {
  // RFC 8032, section 7.1, test 1.
  const seed = Uint8Array.from('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60'.match(/../g), (hex) => parseInt(hex, 16));
  const key = await signingKey(seed);
  assert.equal(Buffer.from(key.publicKey).toString('hex'), 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
});

test('every server gets its own keys, and the same ones each time', async () => {
  const secrets = newSecrets();
  const [one, two] = [toBase64Url(randomBytes(32)), toBase64Url(randomBytes(32))];
  const first = await keysForServer(secrets, one);
  const again = await keysForServer(secrets, one);
  const second = await keysForServer(secrets, two);
  assert.equal(first.account.publicText, again.account.publicText);
  assert.equal(first.device.publicText, again.device.publicText);
  assert.equal(new Set([first, second].flatMap((keys) => [keys.account.publicText, keys.device.publicText])).size, 4);
  const parts = { serverId: one, account: first.account.publicText, device: first.device.publicText };
  assert.equal(await verify(first.account.publicText, first.approval, SIGN.device, deviceApprovalParts(parts)), true);
  assert.equal(await verify(first.account.publicText, first.approval, SIGN.device, deviceApprovalParts({ ...parts, serverId: two })), false);
  // A second device: same account, another device key.
  const linked = await keysForServer({ account: secrets.account, device: newSecrets().device }, one);
  assert.equal(linked.account.publicText, first.account.publicText);
  assert.notEqual(linked.device.publicText, first.device.publicText);
  await assert.rejects(keysForServer({ account: 'x', device: 'y' }, one));
  assert.notDeepEqual(await deriveSecret(randomBytes(32), 'a'), await deriveSecret(randomBytes(32), 'a'));
});

test('addresses', () => {
  const good = { '192.168.1.20': `192.168.1.20:${DEFAULT_PORT}`, '192.168.1.20:5000': '192.168.1.20:5000', 'Chat.Example.org': `chat.example.org:${DEFAULT_PORT}`,
    'localhost:8080': 'localhost:8080', '[2001:db8::1]:443': '[2001:db8::1]:443', '[::1]': `[::1]:${DEFAULT_PORT}` };
  for (const [input, text] of Object.entries(good)) assert.equal(parseAddress(input)?.text, text, input);
  for (const bad of ['', '1.2.3', '256.1.1.1', '10.0.0.999', 'a b', 'http://x', 'x:0', 'x:70000', 'x:12:3', '::1', '[zz]', '[1.2.3.4]', '-a.de', 'a..b', 'user@host', 'x/y', null, 4]) {
    assert.equal(parseAddress(bad), null, String(bad));
  }
});

test('invite links', async () => {
  const invite = { serverId: await serverIdOf((await signingKey(randomBytes(32))).publicText), addresses: ['192.168.1.20', '[2001:db8::1]:443'], code: toBase64Url(randomBytes(16)) };
  const link = makeInviteLink(invite);
  const read = parseInviteLink(link);
  assert.deepEqual(read, { ...invite, about: null, addresses: [`192.168.1.20:${DEFAULT_PORT}`, '[2001:db8::1]:443'] });
  assert.deepEqual(parseInviteLink(`Join us! ${link}\nSee you`), read);
  assert.deepEqual(parseInviteLink(link.replace(/(.{60})/g, '$1\n')), read); // broken into lines by a mail program
  const make = (data) => `caelislux://join/${toBase64Url(new TextEncoder().encode(JSON.stringify(data)))}`;
  for (const bad of ['', 'hello', link.slice(0, -5), make({}), make([1]), make([1, invite.serverId, [], invite.code]),
    make([1, invite.serverId, ['bad address'], invite.code]), make([1, 'short', ['a.de'], invite.code]),
    make([1, invite.serverId, Array(9).fill('a.de'), invite.code]), make([1, invite.serverId, ['a.de'], invite.code, 'more']), null, 'x'.repeat(9000)]) {
    assert.throws(() => parseInviteLink(bad), LinkError);
  }
  assert.throws(() => parseInviteLink(make([2, 'something', 'new', 'x'.repeat(20)])), /newer version/);
  assert.throws(() => makeInviteLink({ ...invite, addresses: [] }), LinkError);
  assert.throws(() => makeInviteLink({ ...invite, code: 'x' }), LinkError);
});

test('invite links say what they lead to, and still work without that or when it’s broken', async () => {
  const invite = { serverId: await serverIdOf((await signingKey(randomBytes(32))).publicText), addresses: ['192.168.1.20:47480'], code: toBase64Url(randomBytes(16)) };
  const expires = Date.UTC(2027, 0, 31, 12, 0, 0);
  const link = makeInviteLink({ ...invite, about: { name: 'Moon Club 🌙', only: 'calls', expires } });
  assert.deepEqual(parseInviteLink(link), { ...invite, about: { name: 'Moon Club 🌙', only: 'calls', expires } });
  assert.deepEqual(parseInviteLink(`Join us!\n${link.replace(/(.{60})/g, '$1\n')}`).about, { name: 'Moon Club 🌙', only: 'calls', expires }); // broken into lines by a mail program
  assert.deepEqual(parseInviteLink(makeInviteLink({ ...invite, about: { name: 'Moon Club' } })).about, { name: 'Moon Club', only: null, expires: null });
  // How versions before 0.28.0 look for a link: they stop before the new part.
  const before = /caelislux:\/\/join\/([A-Za-z0-9_-]{40,2400})(?![A-Za-z0-9_-])/.exec(`Here: ${link} See you`)[0];
  assert.deepEqual(parseInviteLink(before), { ...invite, about: null });
  assert.equal(before, makeInviteLink(invite));
  const about = (value) => `${before}/${toBase64Url(new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value)))}`;
  for (const odd of [link.slice(0, -3), about('nonsense'), about({ name: 'x' }), about(['', null, null]), about(['x'.repeat(41), null, null]), about(['a\u202eb', null, null]), about([5, null, null]), `${before}/${'x'.repeat(5000)}`]) assert.deepEqual(parseInviteLink(odd), { ...invite, about: null }, odd);
  assert.deepEqual(parseInviteLink(about(['Moon Club', 'something new', 'soon'])).about, { name: 'Moon Club', only: null, expires: null });
  assert.equal(parseInviteLink(about(['Moon Club', null, -5])).about.expires, null);

  const [first, second] = [link, makeInviteLink({ ...invite, about: { name: 'Second' } })];
  const text = `One: ${first}, two: ${second}. And caelislux://join/${'x'.repeat(60)} is none`;
  assert.deepEqual(findInvites(text).map(({ index, link: found, invite: { about: { name } } }) => [text.slice(index, index + found.length), name]), [[first, 'Moon Club 🌙'], [second, 'Second']]);
  assert.deepEqual(findInvites('Nothing here'), []);
});

test('names', () => {
  assert.equal(cleanName('  Mira   Lune '), 'Mira Lune');
  assert.equal(cleanName('Ünal 🌙'), 'Ünal 🌙');
  assert.equal(cleanName('é'.normalize('NFD') + 'va'), 'éva');
  assert.equal(cleanName('a'.repeat(32)), 'a'.repeat(32));
  for (const bad of ['', 'a', ' a ', 'a'.repeat(33), 'a\nb', 'a\u202Eb', 'a\u200Bb', '\u3164\u3164', '\uD800ab', 'e' + '\u0301\u0302\u0303\u0304\u0305' + 'x', '\u2800\u2800', 'ab\0', 12, null]) {
    assert.equal(cleanName(bad), null, JSON.stringify(bad));
  }
  for (const bad of ['Mira @tom', 'Mira ＠tom', '﹫tom']) assert.equal(cleanName(bad), null, bad); // it would look like a username
  assert.equal(nameKey('Mira Lune'), nameKey('miraLUNE'));
  assert.equal(nameKey('Anna'), nameKey('Аnnа')); // the second one has Cyrillic letters
  assert.equal(nameKey('Anna'), nameKey('Ａｎｎａ'));
  assert.notEqual(nameKey('Anna'), nameKey('Hanna'));
  assert.equal(cleanChannelName('x'), 'x');
  assert.equal(cleanTopic(''), '');
  assert.equal(cleanTopic('x'.repeat(201)), null);
});

test('messages', () => {
  assert.equal(cleanMessage('\n\nHi\r\nthere  \n'), 'Hi\nthere');
  assert.equal(cleanMessage('a\0b\x1b[31m\tc'), 'ab[31m\tc');
  assert.equal(cleanMessage('🌙'.repeat(LIMITS.message)), '🌙'.repeat(LIMITS.message));
  for (const bad of ['', ' \n ', 'x'.repeat(LIMITS.message + 1), '\uDC00', {}, null]) assert.equal(cleanMessage(bad), null);
  assert.equal(countCharacters('a🌙'), 2);
});

test('protocol numbers: the newest one both know', () => {
  assert.equal(chooseProtocol([1, 1], 1, 1), 1);
  assert.equal(chooseProtocol([1, 5], 2, 3), 3);
  assert.equal(chooseProtocol([2, 3], 1, 9), 3);
  assert.equal(chooseProtocol([4, 5], 1, 3), null);
  assert.equal(chooseProtocol([1, 2], 3, 4), null);
  for (const bad of [null, [], [1], [2, 1], ['1', '1'], [0, 1], [1.5, 2]]) assert.equal(chooseProtocol(bad, 1, 3), null);
});

test('messages and reasons', () => {
  assert.deepEqual(parseMessage('{"t":"ask","id":1}'), { t: 'ask', id: 1 });
  for (const bad of ['', 'x', '[]', 'null', '{}', '{"t":1}']) assert.equal(parseMessage(bad), null);
  assert.equal(new RefusedError('name-taken').message, REASONS['name-taken']);
  // Words from a server never reach the app: an unknown code gives a general message.
  assert.equal(new RefusedError('<b>Call this number</b>').message, REASONS['server-problem']);
  assert.equal(new RefusedError('constructor').code, 'server-problem');
});

test('usernames: plain letters and digits, none that look like another one, and one that fits to a name', () => {
  for (const [typed, clean] of [['mira', 'mira'], [' @Mira_Star ', 'mira_star'], ['a.b_c.1', 'a.b_c.1'], ['x'.repeat(20), 'x'.repeat(20)]]) assert.equal(cleanUsername(typed), clean, typed);
  for (const wrong of ['', 'x', 'x'.repeat(21), '_mira', 'mira.', 'mi..ra', 'mi._ra', 'mi ra', 'mira!', 'míra', 'mіra', 'mi\u200Bra', '@@mira', null, undefined, 7, ['mira']]) assert.equal(cleanUsername(wrong), null, String(wrong));
  for (const same of ['mira_star', 'mira.star', 'mi_ra.star']) assert.equal(usernameKey(same), usernameKey('mirastar'));
  assert.equal(usernameKey('t0m1'), usernameKey('toml'));
  assert.notEqual(usernameKey('mira'), usernameKey('mira2'));
  for (const [username, count, given] of [['mira', 2, 'mira2'], ['mira2', 3, 'mira2_3'], ['x'.repeat(20), 12, `${'x'.repeat(18)}12`], [`${'x'.repeat(18)}_y`, 2, `${'x'.repeat(18)}2`], [`${'x'.repeat(19)}7`, 2, `${'x'.repeat(18)}_2`]]) {
    assert.equal(numberedUsername(username, count), given);
    assert.equal(cleanUsername(given), given);
    assert.ok(comesFrom(given, username) && comesFrom(username, username));
  }
  for (const other of ['luna', 'luna2', 'mira_star', 'miranda']) assert.equal(comesFrom(other, 'mira'), false, other);
  for (const [name, username] of [['Mira Star', 'mira_star'], ['Łukasz Żółć', 'lukasz_zolc'], ['  Größe! ', 'grosse'], ['🌙 Luna 🌙', 'luna'], ['Name with very many letters', 'name_with_very_many'], ['月', ''], ['X', ''], ['', '']]) {
    assert.equal(suggestUsername(name), username, name);
  }
});

test('versions: three plain numbers, or a pre-release, and the third number doesn’t make anyone older', () => {
  for (const good of ['0.24.1', '1.0.0', '10.20.9999', '1.0.0-pre.1', '1.0.0-pre.12', '1.0.0-pre.2.1', '1.0.0-pre.12.34']) assert.equal(cleanVersion(good), good);
  for (const bad of ['', '1.2', '1.2.3.4', 'v1.2.3', '1.2.3-beta', '1.2.3-pre', '1.2.3-pre.0', '1.2.3-pre.01', '1.2.3-pre.1.', '1.2.3-pre.1.0', '1.2.3-pre.1.01', '1.2.3-pre.1.1.1', '1.2.3-pre.1.1000', '1.2.3-pre..1', '1.2.3-pre.1\n', '1.2.3pre.1', '1.2-pre.1', '1.2.3-pre.1000', '01.2.3', '1.2.3\n', ' 1.2.3', '1.2.99999', '<b>', 1.2, null, undefined, ['1.2.3'], {}]) assert.equal(cleanVersion(bad), null);
  const all = [['0.24.1', '0.24.1', 'same'], ['0.24.1', '0.24.0', 'close'], ['0.24.0', '0.24.10', 'close'], ['0.24.1', '0.23.9', 'newer'], ['0.9.0', '0.10.0', 'older'], ['1.0.0', '0.99.0', 'newer'], ['0.99.9', '1.0.0', 'older'],
    ['1.0.0-pre.1', '1.0.0-pre.1', 'same'], ['1.0.0-pre.2', '1.0.0-pre.10', 'older'], ['1.0.0-pre.2', '1.0.0-pre.1', 'newer'], ['1.0.0-pre.9', '1.0.0', 'older'], ['1.0.0', '1.0.0-pre.9', 'newer'],
    ['1.0.0-pre.2.1', '1.0.0-pre.2.1', 'same'], ['1.0.0-pre.2.1', '1.0.0-pre.2', 'close'], ['1.0.0-pre.2', '1.0.0-pre.2.10', 'close'], ['1.0.0-pre.2.1', '1.0.0-pre.1', 'newer'], ['1.0.0-pre.2.1', '1.0.0-pre.3', 'older'], ['1.0.0-pre.2.1', '1.0.0', 'older'], ['1.0.0', '1.0.0-pre.2.1', 'newer'], ['1.0.0-pre.2.1', '1.0.1-pre.2', 'older'],
    ['1.0.0-pre.1', '0.28.0', 'newer'], ['0.28.0', '1.0.0-pre.1', 'older'], ['1.0.0-pre.1', '1.0.1', 'older'], ['1.0.2', '1.0.1-pre.3', 'newer'], ['1.1.0-pre.1', '1.0.9', 'newer'], ['0.24.1', null, null], ['x', '0.24.1', null]];
  for (const [mine, other, wanted] of all) assert.equal(compareVersions(mine, other), wanted, `${mine} and ${other}`);
  const rising = ['0.9.9', '0.10.0', '1.0.0-pre.2', '1.0.0-pre.2.1', '1.0.0-pre.10', '1.0.0', '1.0.1-pre.1', '1.0.1', '1.0.10', '1.1.0', '2.0.0'];
  for (const [i, one] of rising.entries()) for (const [j, other] of rising.entries()) assert.equal(isNewer(one, other), i > j, `${one} after ${other}`);
  for (const [one, other] of [['1.0.1', null], [null, '1.0.0'], ['1.0.1', 'x'], ['v2.0.0', '1.0.0']]) assert.equal(isNewer(one, other), false);
});
