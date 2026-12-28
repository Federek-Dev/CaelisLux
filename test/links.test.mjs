import assert from 'node:assert/strict';
import test from 'node:test';
import { MOST_SITES, cleanSites, hasOddLetters, isNearby, isSite, siteFrom, siteOf, splitLinks, webAddress } from '../app/public/links.mjs';

/** The links in a text, as [what the message shows, where it leads]. */
const linksIn = (text) => {
  const parts = splitLinks(text);
  assert.equal(parts.map((part) => part.text ?? part).join(''), text); // nothing is lost or changed
  return parts.filter((part) => typeof part !== 'string').map(({ text: shown, href }) => [shown, href]);
};

test('web addresses in a message become links, without what belongs to the sentence', () => {
  assert.deepEqual(splitLinks('Look: https://example.org/a?b=1#c, nice!'), ['Look: ', { text: 'https://example.org/a?b=1#c', href: 'https://example.org/a?b=1#c' }, ', nice!']);
  for (const [text, shown, href = shown] of [
    ['https://example.org.', 'https://example.org', 'https://example.org/'],
    ['(see https://example.org/x)', 'https://example.org/x'],
    ['https://en.wikipedia.org/wiki/Lux_(unit)', 'https://en.wikipedia.org/wiki/Lux_(unit)'],
    ['(https://en.wikipedia.org/wiki/Lux_(unit)).', 'https://en.wikipedia.org/wiki/Lux_(unit)'],
    ['[https://example.org/a]', 'https://example.org/a'],
    ['“https://example.org/a”', 'https://example.org/a'],
    ['<https://example.org/a>', 'https://example.org/a'],
    ['*https://example.org/a*', 'https://example.org/a'],
    ['www.example.org/a?', 'www.example.org/a', 'https://www.example.org/a'],
    ['HTTP://EXAMPLE.org/A', 'HTTP://EXAMPLE.org/A', 'http://example.org/A'],
    ['http://192.168.1.50:8006', 'http://192.168.1.50:8006', 'http://192.168.1.50:8006/'],
    ['http://[::1]:8080/', 'http://[::1]:8080/'],
    ['https://example.org/zażółć', 'https://example.org/zażółć', 'https://example.org/za%C5%BC%C3%B3%C5%82%C4%87'],
  ]) assert.deepEqual(linksIn(text), [[shown, href]], text);
  assert.deepEqual(linksIn('https://a.example\nand https://b.example').map(([shown]) => shown), ['https://a.example', 'https://b.example']);
  for (const plain of ['', 'hello', 'example.org', 'www.', 'www. hello', 'www.what', 'www...', 'https://', 'https://.', 'mira@www.example.org', 'xhttps://example.org', 'http:/example.org', 'mailto:mira@example.org', 'caelislux://join/abc', 'file:///C:/x', 'javascript:alert(1)//https'])
    assert.deepEqual(splitLinks(plain), plain ? [plain] : [], plain);
});

test('a link can’t hide where it leads', () => {
  // With a name in front, it would lead to another site than it seems. That stays plain text.
  for (const wrong of ['https://bank.example@other.example/', 'https://bank.example:secret@other.example', 'https://%62ank@other.example']) assert.deepEqual(linksIn(wrong), [], wrong);
  // The question shows the address as the browser reads it.
  assert.equal(webAddress('https://bank.example\\@other.example/'), 'https://bank.example/@other.example/');
  assert.equal(webAddress('https://аpple.com/'), 'https://xn--pple-43d.com/'); // the first letter is a Cyrillic one
  assert.equal(webAddress('http://0x7f.1/'), 'http://127.0.0.1/');
  assert.deepEqual([hasOddLetters('https://xn--pple-43d.com/'), hasOddLetters('https://www.xn--pple-43d.com/'), hasOddLetters('https://example.org/xn--')], [true, true, false]);
  // Invisible characters, and those that turn the text around, end a link.
  assert.deepEqual(linksIn('https://example.org/\u202egpj.exe'), [['https://example.org/', 'https://example.org/']]);
  assert.deepEqual(linksIn('https://exam\u200bple.org/'), [['https://exam', 'https://exam/']]);

  for (const near of ['http://localhost:8797/', 'http://127.0.0.1/', 'http://2130706433/', 'http://10.0.0.1/', 'http://172.20.1.1/', 'http://192.168.1.1/reboot', 'http://169.254.1.1/', 'http://0.0.0.0/', 'http://[::1]/', 'http://[fd00::1]/', 'http://[fe80::1]/', 'http://[::ffff:192.168.1.1]/', 'http://proxmox:8006/', 'http://fritz.box/', 'http://router.local./', 'http://nas.home.arpa/'])
    assert.equal(isNearby(new URL(near).href), true, near);
  for (const far of ['https://example.org/', 'http://172.32.0.1/', 'http://8.8.8.8/', 'http://192.169.1.1/', 'https://local.example/', 'https://10.example.org/', 'http://[2001:db8::1]/', 'https://caelislux-test.duckdns.org/'])
    assert.equal(isNearby(new URL(far).href), false, far);
});

test('a website you trust is one name, and nothing that only looks like it', () => {
  for (const [href, site] of [['https://www.tiktok.com/@mira/video/1', 'tiktok.com'], ['https://tiktok.com/', 'tiktok.com'], ['https://TIKTOK.com:443/a', 'tiktok.com'], ['https://vm.tiktok.com/ZN1/', 'vm.tiktok.com'], ['https://www.bbc.co.uk/', 'bbc.co.uk'],
    ['https://www.com/', 'www.com'], ['https://my_site.example.org/', 'my_site.example.org'], ['https://www.www.example.org/', 'www.example.org']]) assert.equal(siteOf(new URL(href).href), site, href);
  // These are other names, so they ask, although they look alike.
  for (const href of ['https://tiktok.com.example.org/', 'https://tikt0k.com/', 'https://tiktok-login.com/', 'https://example.org/tiktok.com', 'https://example.org/?www.tiktok.com', 'https://example.org#tiktok.com', 'https://tiktok.com。example.org/']) assert.notEqual(siteOf(new URL(href).href), 'tiktok.com', href);
  // And these always ask: special letters, no encryption, a port, numbers, and the home network.
  for (const href of ['https://tiktоk.com/', 'https://www.tıktok.com/', 'http://www.tiktok.com/', 'https://tiktok.com:8443/', 'https://tiktok.com./', 'https://8.8.8.8/', 'https://[2001:db8::1]/', 'https://192.168.1.1/', 'https://nas.local/', 'https://fritz.box/', 'https://router/']) assert.equal(siteOf(new URL(href).href), null, href);
  assert.deepEqual([isSite('tiktok.com'), isSite('xn--tiktk-jye.com'), isSite('Tiktok.com'), isSite('tiktok.com/'), isSite('com'), isSite('a..com'), isSite(`${'a'.repeat(300)}.com`), isSite(null), isSite('nas.home.arpa')], [true, false, false, false, false, false, false, false, false]);
  assert.deepEqual(cleanSites(['b.example', 'a.example', 'b.example', 'x', 7, null, 'xn--a.example']), ['a.example', 'b.example']);
  assert.deepEqual([cleanSites(undefined), cleanSites('tiktok.com'), cleanSites(Array.from({ length: 300 }, (_, i) => `s${i}.example`)).length], [[], [], MOST_SITES]);
  // What people type in the settings.
  for (const typed of ['tiktok.com', ' https://www.tiktok.com/ ', 'http://tiktok.com', 'www.tiktok.com/@mira', 'TikTok.com']) assert.deepEqual(siteFrom(typed), { site: 'tiktok.com' }, typed);
  for (const [typed, reason] of [['', /Type the address/], ['tiktok', /Type the address/], ['tik tok.com', /Type the address/], ['mira@tiktok.com', /Type the address/], ['ftp://tiktok.com', /Type the address/], ['tiktоk.com', /special letters/], ['192.168.1.1', /always ask/], ['tiktok.com:8443', /always ask/]]) assert.match(siteFrom(typed).reason ?? '', reason, typed);
});

test('long messages made to be slow are looked through at once', () => {
  const begin = performance.now();
  for (const text of [`https://a.example/${')'.repeat(3900)}`, `https://a.example/${'('.repeat(3900)}`, 'https://'.repeat(500), 'www.'.repeat(1000), `https://a.example/${'.'.repeat(3900)}x`, 'https://a.example '.repeat(220), `www.${'a'.repeat(3990)}`]) linksIn(text);
  assert.ok(performance.now() - begin < 2000);
  assert.equal(linksIn('https://a.example '.repeat(220)).length, 220);
});
