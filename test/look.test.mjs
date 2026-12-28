import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { createLook, fontKind } from '../app/lib/look.mjs';
import { fontFromZip, fontName } from '../app/public/fonts.mjs';
import { COLORS, FONTS, LOOK_LIMITS, MORE_COLORS, STANDARD, THEMES, cleanColors, cleanLook, contrast, dress, mix, packTheme, paint, unpackTheme } from '../app/public/look.mjs';
import { temporaryFolder } from './helpers/world.mjs';

const css = readFileSync(new URL('../app/public/lux.css', import.meta.url), 'utf8').replace(/\/\*[^]*?\*\//g, '');
const own = (number) => `own-${String(number).padStart(24, '0')}`;

/** The smallest file that looks like a font from the outside: one table with 16 bytes. */
function smallFont(mark = '\0\x01\0\0') {
  const bytes = Buffer.alloc(44);
  bytes.write(mark, 'latin1');
  bytes.writeUInt16BE(1, 4);
  bytes.write('name', 12, 'latin1');
  bytes.writeUInt32BE(28, 20);
  bytes.writeUInt32BE(16, 24);
  return bytes;
}

function makeZip(files) {
  const [parts, list] = [[], []];
  let at = 0;
  for (const [name, content, packed = true] of files) {
    const [title, data] = [Buffer.from(name), packed ? deflateRawSync(content) : content];
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(packed ? 8 : 0, 8);
    head.writeUInt32LE(crc32(content), 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(content.length, 22);
    head.writeUInt16LE(title.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    head.copy(entry, 6, 4, 30);
    entry.writeUInt32LE(at, 42);
    parts.push(head, title, data);
    list.push(entry, title);
    at += head.length + title.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(at, 16);
  return new Uint8Array(Buffer.concat([...parts, ...list, end]));
}

test('the standard look: the same colours in lux.css and look.mjs, and no rule names one directly', () => {
  for (const [name, value] of Object.entries(STANDARD)) {
    const [, there] = new RegExp(`${name}:(#[0-9a-f]+);`).exec(css) ?? [];
    assert.equal(there, value, name);
  }
  assert.deepEqual(paint(THEMES[0].colors).variables, STANDARD);
  // These stay the same in every theme: people's own pictures and colours, black behind pictures and videos, and glows.
  const free = /^(\.server-face|\.lobby-poster|\.lit|\.message-video|dialog\.image-viewer\[open\]|\.viewer-lens|\.card-|\.voice-card|\.screen-|\.stage-|\.person-|\.design-|\.color-input|\.lux-dialog::backdrop|:is\(\.me-bar, \.friend-item\):is\(\.online, \.offline\) \.me-face)/;
  for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const direct = body.split(';').filter((rule) => !/^\s*--/.test(rule)).join(';').match(/#[0-9a-f]{3,8}\b|\brgba?\([\d]/gi)?.filter((color) => color !== '#0000');
    if (direct?.length) assert.match(selector.trim(), free, `${selector.trim()} names ${direct}. Use one of the colours at the start of lux.css.`);
  }
});

test('every theme can be read, whatever colours someone chooses', () => {
  let state = 11;
  const random = () => (state = (state * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const any = () => `#${Array.from({ length: 3 }, () => Math.floor(random() * 256).toString(16).padStart(2, '0')).join('')}`;
  const edges = ['#000000', '#ffffff', '#777777', '#ffff00', '#0000ff'];
  const themes = [...THEMES.map(({ colors }) => colors), ...edges.flatMap((background) => edges.map((side) => ({ background, side, accent: side, text: background })))];
  for (let i = 0; i < 300; i++) themes.push(Object.fromEntries([...COLORS, ...i % 2 ? MORE_COLORS : []].map((name) => [name, any()])));
  const grounds = ['--ink-0', '--ink-1', '--ink-2', '--ink-3', '--sheet', '--bar', '--chip-hover'];
  const sides = ['--velvet-0', '--velvet-1', '--velvet-2', '--stage-0', '--stage-1', '--stage-2', '--stage-3', '--notice', '--hint', '--side-raised'];
  for (const colors of themes) {
    const { variables: v, scheme, window } = paint(colors);
    const standard = colors === themes[0];
    assert.deepEqual(Object.keys(v).sort(), Object.keys(STANDARD).sort());
    for (const value of Object.values(v)) assert.match(value, /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/);
    const check = (text, surface, least = 4.5) => assert.ok(contrast(v[text] ?? text, v[surface] ?? surface) >= least, `${text} on ${surface}: ${contrast(v[text] ?? text, v[surface] ?? surface).toFixed(2)} in ${JSON.stringify(colors)}`);
    // In the standard look, which is not computed, the quietest text is a little below on the brightest surfaces.
    for (const text of ['--text', '--bright', '--muted', '--dim', '--placeholder', '--violet', '--link', '--link-hover', '--wait', '--danger']) for (const ground of grounds) check(text, ground, standard ? 3.8 : 4.5);
    for (const text of ['--velvet-text', '--side-text', '--side-bright', '--velvet-muted', '--side-muted', '--side-dim', '--lit', '--side-wait', '--side-danger', '--side-violet', '--side-link']) for (const side of sides) if (!(standard && /dim|violet|danger/.test(text))) check(text, side);
    for (const ground of grounds) check('--live', ground, 3);
    for (const [text, surface] of [['--violet-ink', '--violet-fill'], ['--violet-ink', '--violet-fill-hover'], ['--on-wait', '--wait'], ['--danger', '--danger-bg']]) check(text, surface);
    check('--side-bright', mix(v['--velvet-2'], v['--side-bright'], 0.14)); // the chosen channel
    check(window.symbols, window.bar);
    assert.equal(window.bar, v['--bar']);
    assert.equal(scheme, contrast(v['--ink-1'], '#ffffff') > contrast(v['--ink-1'], '#000000') ? 'dark' : 'light');
  }
  assert.deepEqual(paint({ ...THEMES[1].colors, text: '#111111', background: '#808080' }).corrected, ['background', 'text']);
  assert.deepEqual(THEMES.flatMap(({ colors }) => paint(colors).corrected), []); // the ready-made ones are shown as they are
});

test('icons and links have colours of their own, and links follow the icons until someone chooses one', () => {
  const { colors } = THEMES[5];
  const [none, icons, links, both] = [{}, { icons: '#ffb347' }, { links: '#7fe0a0' }, { icons: '#ffb347', links: '#7fe0a0' }].map((more) => paint({ ...colors, ...more }).variables);
  assert.equal(none['--link'], none['--violet']);
  assert.deepEqual([icons['--violet'], icons['--link']], ['#ffb347', '#ffb347']);
  assert.deepEqual([both['--violet'], both['--link'], both['--side-link']], ['#ffb347', '#7fe0a0', '#7fe0a0']);
  // A colour for links changes links, and nothing else.
  assert.deepEqual(Object.keys(none).filter((name) => none[name] !== links[name]).sort(), ['--link', '--link-hover', '--side-link']);
  assert.deepEqual(paint({ ...colors, icons: '#000001', links: '#000002' }).corrected, ['icons', 'links']);
});

test('a look from the outside is checked, and what isn’t right is left out', () => {
  const [colors] = [THEMES[2].colors];
  const look = cleanLook({ theme: own(1), own: [
    { id: own(1), name: '  My   theme ', colors: { ...colors, links: null, more: '#ffffff' } },
    { id: own(1), name: 'Twice', colors }, { id: '../x', name: 'Path', colors }, { id: own(2), name: '', colors }, { id: own(3), name: 'Red', colors: { ...colors, text: 'red;}' } }, null,
  ], text: 'georgia', headings: own(9), more: 1 });
  assert.deepEqual(look, { theme: own(1), own: [{ id: own(1), name: 'My theme', colors }], text: 'georgia', headings: null });
  assert.deepEqual(cleanLook('x'), { theme: 'lux', own: [], text: null, headings: null });
  assert.equal(cleanLook({ theme: 'gone' }).theme, 'lux');
  assert.equal(cleanLook({ own: Array.from({ length: 50 }, (_, i) => ({ id: own(i), name: 'x', colors })) }).own.length, LOOK_LIMITS.themes);
  assert.equal(cleanColors({ ...colors, stars: 'url(x)' }), null);

  assert.deepEqual(unpackTheme(packTheme({ name: 'Moon', colors: { ...colors, stars: '#ffffff' }, id: own(1) })), { name: 'Moon', colors: { ...colors, stars: '#ffffff' } });
  for (const wrong of ['', '{', 'null', '[]', '{"type":"caelis-theme","name":"x"}', JSON.stringify({ name: 'x', colors }), JSON.stringify({ type: 'caelis-theme', name: '\u202e', colors })]) assert.equal(unpackTheme(wrong), null, wrong);

  assert.match(dress({ text: own(1), headings: null })['--font-display'], new RegExp(`^"caelis-${own(1)}", `));
  assert.match(dress({ text: null, headings: 'georgia' })['--font-display'], /^"Georgia", /);
  assert.equal(dress({ text: null, headings: null })['font-synthesis'], 'none');
  assert.equal(new Set(FONTS.map(({ id }) => id)).size, FONTS.length);
});

test('font files: the kind, the name, and the right one from a ZIP', async () => {
  assert.equal(fontKind(smallFont()), 'ttf');
  assert.equal(fontKind(smallFont('OTTO')), 'otf');
  const web = Buffer.alloc(60);
  web.write('wOF2');
  assert.equal(fontKind(web), null); // it has to say how long it is
  web.writeUInt32BE(60, 8);
  assert.equal(fontKind(web), 'woff2');
  assert.equal(fontKind(smallFont().subarray(0, 43)), null);
  const long = smallFont();
  long.writeUInt32BE(0xfffffff0, 24);
  assert.equal(fontKind(long), null);
  for (const wrong of ['ttcf', 'MZ\0\0', '<svg']) assert.equal(fontKind(smallFont(wrong)), null);

  for (const [file, name] of [['Inter-VariableFont_opsz,wght.ttf', 'Inter'], ['Lora[wght].ttf', 'Lora'], ['Open_Sans-Regular.woff2', 'Open Sans'], ['Roboto-Bold.ttf', 'Roboto Bold'], ['.ttf', 'My font']]) assert.equal(fontName(file), name);

  const font = (text) => Buffer.concat([smallFont(), Buffer.from(text)]);
  const files = [['OFL.txt', Buffer.from('licence')], ['static/Trial-Bold.ttf', font('bold')], ['static/Trial-Regular.ttf', font('regular'), false], ['Trial-Italic-VariableFont_wght.ttf', font('italic')], ['Trial-VariableFont_wght.ttf', font('all')]];
  const best = await fontFromZip(makeZip(files));
  assert.deepEqual([best.name, Buffer.from(best.bytes)], ['Trial-VariableFont_wght.ttf', font('all')]);
  assert.equal((await fontFromZip(makeZip(files.slice(0, 4)))).name, 'Trial-Regular.ttf');
  assert.deepEqual(Buffer.from((await fontFromZip(makeZip(files.slice(0, 3)))).bytes), font('regular'));
  assert.equal(await fontFromZip(makeZip(files.slice(0, 1))), null);
  assert.equal(await fontFromZip(new Uint8Array(30)), null);
  assert.equal(await fontFromZip(makeZip([['Bomb.ttf', Buffer.alloc(LOOK_LIMITS.fontBytes + 1)]])), null); // small in the ZIP, too big outside
  const cut = makeZip(files);
  cut.fill(255, cut.length - 6, cut.length - 2); // the list of files lies outside of the file
  assert.equal(await fontFromZip(cut), null);
});

test('themes and fonts are kept in a folder, and a damaged file is set aside', async (t) => {
  const folder = path.join(temporaryFolder(t), 'look');
  const told = [];
  const look = await createLook({ folder, tellWindow: (colors) => told.push(colors.bar) });
  assert.deepEqual(told, [STANDARD['--bar']]);
  assert.deepEqual(look.snapshot(), { theme: 'lux', own: [], text: null, headings: null, fonts: [] });
  const font = await look.addFont({ name: 'Trial', variable: true, bytes: smallFont() });
  await look.change({ theme: own(1), own: [{ id: own(1), name: 'Mine', colors: THEMES[6].colors }], text: font.id, headings: 'georgia' });
  assert.equal(told.at(-1), paint(THEMES[6].colors).window.bar);
  await assert.rejects(look.addFont({ name: 'x', variable: false, bytes: Buffer.from('no') }), /TTF, OTF/);

  const again = await createLook({ folder });
  assert.deepEqual(again.snapshot(), look.snapshot());
  assert.deepEqual(await again.font(font.id), { type: 'font/ttf', bytes: smallFont() });
  for (const wrong of ['look.json', `../look/${font.id}`, own(4), undefined]) assert.equal(await again.font(wrong), null);
  assert.match(again.css(), new RegExp(`color-scheme:light; .*--ink-1:${THEMES[6].colors.background};.*--font-ui:"caelis-${font.id}", `));
  assert.match(again.css(), new RegExp(`@font-face { font-family:"caelis-${font.id}"; src:url\\("/font/${font.id}"\\); font-display:block; font-weight:100 900; }`));

  await again.removeFont(font.id);
  assert.deepEqual([again.snapshot().text, again.snapshot().fonts, await again.font(font.id)], [null, [], null]);
  assert.deepEqual(readdirSync(folder), ['look.json']);
  for (let i = 0; i < LOOK_LIMITS.fonts; i++) await again.addFont({ name: '\u202e', variable: false, bytes: smallFont() });
  assert.equal(again.snapshot().fonts[0].name, 'My font');
  await assert.rejects(again.addFont({ name: 'One more', variable: false, bytes: smallFont() }), /Remove one first/);

  writeFileSync(path.join(folder, 'look.json'), '{"theme":');
  assert.equal((await createLook({ folder })).snapshot().theme, 'lux');
  assert.equal(readdirSync(folder).filter((name) => name.startsWith('look.json.unreadable-')).length, 1);

  // A drive that takes nothing: the look counts until the end, and people hear that it isn't saved.
  const blocked = path.join(temporaryFolder(t), 'file');
  writeFileSync(blocked, '');
  const unsaved = await createLook({ folder: blocked });
  await assert.rejects(unsaved.change({ theme: 'nox' }), /couldn’t be saved/);
  assert.equal(unsaved.snapshot().theme, 'nox');
});
