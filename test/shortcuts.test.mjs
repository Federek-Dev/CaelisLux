import assert from 'node:assert/strict';
import { spawn as spawnHelper } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createHold, findHolder } from '../app/lib/hold.mjs';
import { createVault, filePermissionProtector } from '../app/lib/vault.mjs';
import { isShortcuts, parseBackendMessage } from '../desktop/policy.mjs';
import { createPress, createShortcuts } from '../desktop/shortcuts.mjs';
import { ACTIONS, TALK, forHelper, heldBy, holdCode, isSame, partsOf, pressed, problemWith, readShortcuts, writes } from '../shared/shortcuts.mjs';
import { testApp } from './helpers/app.mjs';
import { temporaryFolder, until } from './helpers/world.mjs';

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

test('which keys can be a shortcut, and the window has the same rule', () => {
  for (const right of ['Ctrl+Shift+M', 'Ctrl+M', 'Alt+D', 'Ctrl+Alt+Shift+9', 'F8', 'F1', 'F24', 'Shift+F5', 'Alt+F5', 'ScrollLock', 'Ctrl+Num5', 'Ctrl+Alt+Num0', 'Ctrl+Shift+C']) assert.equal(problemWith(right), null, right);
  // Keys that you type with go to our helper, so other programs keep them. But that one doesn't run all the time.
  for (const typing of ['M', '5', 'Shift+M', 'Num5', 'Shift+Num5']) { assert.equal(problemWith(typing), null, typing); assert.equal(problemWith(typing, 'open'), 'alone', typing); }
  for (const needed of ['Ctrl+C', 'Ctrl+V', 'Ctrl+Z', 'Ctrl+S', 'Alt+F4', 'Alt+Num1']) assert.equal(problemWith(needed), 'taken', needed);
  for (const wrong of ['', 'Ctrl', 'Ctrl+', 'Shift+Ctrl+M', 'Ctrl+m', 'F0', 'F25', 'Ctrl+Tab', 'Escape', 'Ctrl+Ctrl+M', 'Super+M', 'Ctrl+Shift+M\n', 'MediaPlayPause', null, 5, ['F8'], {}]) assert.equal(problemWith(wrong), 'key', String(wrong));
  // desktop/policy.mjs is sealed and can't use the shared file.
  const keys = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', ...Array.from({ length: 27 }, (_, i) => `F${i}`), ...Array.from({ length: 11 }, (_, i) => `Num${i}`), 'ScrollLock', 'Tab', ''];
  let tried = 0;
  for (const control of ['', 'Ctrl+']) for (const alt of ['', 'Alt+']) for (const shift of ['', 'Shift+']) for (const key of keys) {
    const text = control + alt + shift + key;
    const isForWindow = problemWith(text) === null && forHelper('mute', text) === null;
    assert.equal(isShortcuts({ mute: text }), isForWindow, text);
    assert.equal(problemWith(text, 'open') === null, isForWindow, text); // this one always goes through Windows
    tried++;
  }
  assert.ok(tried > 600);
  for (const action of ACTIONS) assert.equal(isShortcuts({ [action]: 'F8' }), true, action);
  for (const wrong of [null, [], 'F8', { join: 'F8' }, { mute: null }, { mute: 5 }, { mute: ['F8'] }]) assert.equal(isShortcuts(wrong), false);
  assert.deepEqual(parseBackendMessage({ type: 'shortcuts', id: 1, keys: { mute: 'F8' } }), { type: 'shortcuts', id: 1, keys: { mute: 'F8' } });
  assert.deepEqual(parseBackendMessage({ type: 'recording', on: true }), { type: 'recording', on: true });
  for (const wrong of [{ type: 'shortcuts', keys: {} }, { type: 'shortcuts', id: 1, keys: { mute: 'A' } }, { type: 'shortcuts', id: '1', keys: {} }, { type: 'recording' }, { type: 'recording', on: null }]) assert.equal(parseBackendMessage(wrong), null);
});

test('what was saved is checked, and keys get their names from what is pressed', () => {
  assert.deepEqual(readShortcuts({ mute: 'F8', deafen: 'F8', leave: 'Tab', open: 'A', share: 'Ctrl+Shift+S', other: 'F9' }), { mute: 'F8', share: 'Ctrl+Shift+S' });
  for (const nothing of [undefined, null, 5, 'F8', []]) assert.deepEqual(readShortcuts(nothing), {});
  const event = (keyCode, more = {}) => pressed({ keyCode, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...more }).keys;
  assert.equal(event(77, { ctrlKey: true, shiftKey: true }), 'Ctrl+Shift+M');
  assert.equal(event(119), 'F8');
  assert.equal(event(135), 'F24');
  assert.equal(event(101, { altKey: true, ctrlKey: true }), 'Ctrl+Alt+Num5');
  assert.equal(event(145), 'ScrollLock');
  assert.equal(event(48, { ctrlKey: true }), 'Ctrl+0');
  for (const none of [17, 16, 18, 27, 13, 9, 32, 186, 0]) assert.equal(event(none, { ctrlKey: true }), null, String(none));
  assert.equal(event(77, { ctrlKey: true, metaKey: true }), null);
  assert.deepEqual(pressed({ keyCode: 17, ctrlKey: true, shiftKey: true }), { held: ['Ctrl', 'Shift'], keys: null });
  assert.deepEqual(partsOf('Ctrl+Alt+Num5'), ['Ctrl', 'Alt', 'Num 5']);
  assert.deepEqual(partsOf('ScrollLock'), ['Scroll Lock']);
});

test('a key that is held counts once, and pressing twice counts twice', async () => {
  let [time, count] = [0, 0];
  const press = createPress(() => { count++; }, { now: () => time });
  const at = async (ms) => { time = ms; press(); await wait(1); };
  await at(2000);
  assert.equal(count, 1); // at once
  for (const ms of [2500, 2533, 2566, 2600, 2633]) await at(ms); // held, as Windows tells it
  await wait(200);
  assert.equal(count, 1);
  await at(3000); // again, soon after
  await wait(200);
  assert.equal(count, 2);
  await at(3300);
  await wait(200);
  assert.equal(count, 3);
  await at(9000);
  assert.equal(count, 4);
  // The keys have just been chosen, and are still held.
  const fresh = createPress(() => { count++; }, { now: () => time });
  for (const ms of [9400, 9433, 9466]) { time = ms; fresh(); }
  await wait(200);
  assert.equal(count, 4);
});

test('shortcuts of the window: they count only in a voice channel, and not while new keys are chosen', () => {
  const [known, others, told] = [new Map(), new Set(['F9']), []];
  const windows = { register(keys, act) { if (keys === 'Ctrl+num7') throw new TypeError('no'); if (known.has(keys) || others.has(keys)) return false; known.set(keys, act); return true; }, unregister: (keys) => known.delete(keys) };
  const shortcuts = createShortcuts(windows, { press: (action) => told.push(action), lost: (list) => told.push(`lost ${list}`) });
  assert.deepEqual(shortcuts.set({ mute: 'Ctrl+Num5', deafen: 'F9', leave: 'Ctrl+Num7', open: 'ScrollLock' }), ['deafen', 'leave']);
  assert.deepEqual([...known.keys()], ['Scrolllock']);
  shortcuts.setTalking(true);
  assert.deepEqual(told, ['lost deafen,leave']);
  assert.deepEqual([...known.keys()], ['Ctrl+num5', 'Scrolllock']);
  others.delete('F9');
  assert.deepEqual(shortcuts.set({ mute: 'Ctrl+Num5', deafen: 'F9' }), []);
  assert.deepEqual([...known.keys()], ['Ctrl+num5', 'F9']);
  shortcuts.setRecording(true);
  assert.equal(known.size, 0);
  shortcuts.setTalking(false); // the channel ends meanwhile
  shortcuts.setRecording(false);
  assert.equal(known.size, 0);
  shortcuts.setTalking(true);
  assert.equal(known.size, 2);
  shortcuts.close();
  assert.equal(known.size, 0);
  assert.equal(told.length, 1);
});

test('the app: keys are saved, nothing is used twice, and Windows has the last word', async (t) => {
  const file = path.join(temporaryFolder(t), 'account.vault');
  const vault = () => createVault({ file, protector: filePermissionProtector() });
  const told = [];
  const desktop = { background() {}, colors() {}, startup: async () => null, recording: (on) => told.push(on), shortcuts: async (keys) => { told.push(keys); return Object.keys(keys).filter((action) => keys[action] === 'F9'); } };
  const app = await testApp(t, { vault: vault(), desktop });
  await app.listen();
  await until(() => app.last('state'));
  assert.deepEqual(app.last('state').shortcuts, {});
  assert.deepEqual(told, [{}, false]);
  assert.deepEqual(await app.ask('shortcuts/set', { action: 'mute', keys: 'Ctrl+Shift+M' }), { status: 200, shortcuts: { mute: 'Ctrl+Shift+M' } });
  for (const [wish, status] of [[{ action: 'deafen', keys: 'Ctrl+Shift+M' }, 409], [{ action: 'deafen', keys: 'F9' }, 409], [{ action: 'deafen', keys: 'Ctrl+C' }, 400], [{ action: 'join', keys: 'F8' }, 400], [{ action: 'mute' }, 400], [{ action: 'mute', keys: 5 }, 400]]) assert.equal((await app.ask('shortcuts/set', wish)).status, status, JSON.stringify(wish));
  assert.deepEqual(told.at(-1), { mute: 'Ctrl+Shift+M' }); // the window has the old ones again
  assert.deepEqual(await app.ask('shortcuts/set', { action: 'mute', keys: 'Ctrl+Shift+M' }), { status: 200, shortcuts: { mute: 'Ctrl+Shift+M' } });
  await app.ask('shortcuts/set', { action: 'open', keys: 'F7' });
  assert.deepEqual(await app.ask('shortcuts/check', {}), { status: 200, taken: [] });
  await app.ask('shortcuts/record', { on: true });
  assert.equal(told.at(-1), true);
  await app.ask('shortcuts/record', { on: false });
  app.app.useShortcut('mute');
  app.app.useShortcut('format');
  app.app.loseShortcuts(['mute', 'deafen']);
  await wait(50);
  assert.deepEqual(app.last('shortcut'), { action: 'mute' });
  assert.deepEqual(app.last('lost'), { shortcuts: ['Ctrl+Shift+M'] });
  assert.deepEqual(await app.ask('shortcuts/set', { action: 'mute', keys: null }), { status: 200, shortcuts: { open: 'F7' } });
  await app.app.close();
  const again = await testApp(t, { vault: vault(), desktop });
  await again.listen();
  await until(() => again.last('state'));
  assert.deepEqual(again.last('state').shortcuts, { open: 'F7' });
  assert.deepEqual(told.at(-2), { open: 'F7' });
});

test('keys with a sign: they count by their number, whatever is printed on them', () => {
  const key = (keyCode, sign, more = {}) => ({ type: 'keydown', code: '', keyCode, key: sign, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...more });
  assert.equal(pressed(key(221, '}', { shiftKey: true })).keys, 'Shift+Sign221}');
  assert.equal(pressed(key(187, '+', { ctrlKey: true })).keys, 'Ctrl+Sign187+');
  assert.equal(pressed(key(192, 'ö')).keys, 'Sign192Ö');
  assert.equal(pressed(key(219, 'ß')).keys, 'Sign219ß');
  assert.equal(pressed(key(107, '+')).keys, 'Sign107+');
  assert.equal(pressed(key(220, 'Dead')).keys, null); // it writes nothing until the next key
  assert.equal(pressed(key(13, 'Enter')).keys, null);
  assert.equal(heldBy(key(221, ']')), 'Sign221]');
  for (const right of ['Shift+Sign221}', 'Sign221]', 'Ctrl+Sign187+', 'Ctrl+Alt+Shift+Sign226>', 'Sign111/', 'Sign192Ö']) { assert.equal(problemWith(right), null, right); assert.equal(problemWith(right, 'open'), 'key', right); assert.equal(isShortcuts({ mute: right }), false, right); }
  for (const wrong of ['Sign221', 'Sign221]]', 'Sign221 ', 'Sign221\n', 'Sign013x', 'Sign108x', 'Sign65A', '}', 'Shift+}']) assert.equal(problemWith(wrong), 'key', wrong.trim());
  assert.deepEqual(['Shift+Sign221}', 'Ctrl+Shift+Sign187+', 'Sign107+', 'Sign186;', 'Ctrl+Num5'].map((keys) => partsOf(keys).join(' + ')), ['Shift + }', 'Ctrl + Shift + +', 'Num +', ';', 'Ctrl + Num 5']);
  assert.equal(isSame('Sign221]', 'Sign221}'), true);
  assert.equal(isSame('Sign221]', 'Shift+Sign221}'), false);
  assert.equal(isSame('Shift+Sign221}', undefined), false);
  assert.deepEqual(readShortcuts({ talk: 'Sign221]', mute: 'Sign221}', deafen: 'Shift+Sign221}', open: 'Shift+M', leave: 'Shift+M' }), { talk: 'Sign221]', deafen: 'Shift+Sign221}', leave: 'Shift+M' });
  assert.deepEqual([forHelper('mute', 'Shift+Sign221}'), forHelper('mute', 'M'), forHelper('mute', 'Ctrl+Alt+Sign188,'), forHelper(TALK, 'Sign221]'), forHelper('mute', 'F8'), forHelper('mute', 'Ctrl+Shift+M')], ['Shift+221', '+77', 'Ctrl+Alt+188', '221', null, null]);
  for (const keys of ['Shift+Sign221}', 'Sign186;', 'M', 'Shift+M', 'Num5']) assert.equal(writes(keys), true, keys);
  for (const keys of ['Ctrl+Sign221]', 'Ctrl+M', 'F8', 'Shift+F8']) assert.equal(writes(keys), false, keys);
});

test('push to talk: which keys can be held', () => {
  for (const [name, code] of [['V', 86], ['5', 53], ['Space', 32], ['F24', 135], ['Num0', 96], ['LeftShift', 160], ['CapsLock', 20], ['Mouse4', 5]]) {
    assert.equal(holdCode(name), code);
    assert.equal(problemWith(name, TALK), null, name);
  }
  for (const wrong of ['', 'v', 'Ctrl+V', 'Escape', 'Enter', 'Mouse1', 'Mouse2', 'toString', '__proto__', null, 86, ['V']]) { assert.equal(holdCode(wrong), null, String(wrong)); assert.equal(problemWith(wrong, TALK), 'key'); }
  assert.deepEqual(readShortcuts({ talk: 'V', mute: 'Ctrl+Shift+V', deafen: 'V' }), { talk: 'V', mute: 'Ctrl+Shift+V' });
  assert.deepEqual(readShortcuts({ talk: 'Ctrl+V', mute: 'F8' }), { mute: 'F8' });
  assert.deepEqual(readShortcuts({ talk: 'F8', mute: 'F8' }), { talk: 'F8' });
  assert.equal(isShortcuts({ talk: 'F8' }), false); // the window never gets it
  assert.equal(heldBy({ type: 'keydown', code: 'KeyV', keyCode: 86 }), 'V');
  assert.equal(heldBy({ type: 'keydown', code: 'ShiftRight', keyCode: 16 }), 'RightShift');
  assert.equal(heldBy({ type: 'keyup', code: 'AltRight', keyCode: 18 }), null);
  assert.equal(heldBy({ type: 'keydown', code: 'Escape', keyCode: 27 }), null);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((button) => heldBy({ type: 'mousedown', button })), [null, 'Mouse3', null, 'Mouse4', 'Mouse5', null]);
  for (const name of ['V', '5', 'Num5', 'Space', 'Delete']) assert.equal(writes(name), true, name);
  for (const name of ['F5', 'LeftShift', 'Mouse4', 'CapsLock', 'Home', undefined]) assert.equal(writes(name), false, String(name));
  assert.deepEqual(['LeftShift', 'Mouse4', 'PageUp', 'CapsLock', 'Num5', 'F12'].map((name) => partsOf(name)[0]), ['Left Shift', 'Mouse 4', 'Page Up', 'Caps Lock', 'Num 5', 'F12']);
});

/** A stand-in for push-to-talk.exe. */
function helpers() {
  const all = [];
  const spawn = (file, given, options) => {
    const child = Object.assign(new EventEmitter(), { file, given, options, stdin: new EventEmitter(), stdout: new EventEmitter(), killed: false, kill() { child.killed = true; }, say: (text) => child.stdout.emit('data', Buffer.from(text)) });
    all.push(child);
    return child;
  };
  return { all, spawn };
}

test('push to talk: the helper runs only while a key counts, and without it the key is let go', async () => {
  const { all, spawn } = helpers();
  const told = [];
  const hold = createHold({ executable: 'helper.exe', spawn, pause: 5, onChange: (on) => told.push(on), onPress: (action) => told.push(action), onLost: () => told.push('lost') });
  hold.set({});
  hold.set({ mute: 'F8', leave: 'Ctrl+Shift+L' }); // Windows takes care of these
  assert.equal(all.length, 0);
  hold.set({ talk: 'V' });
  hold.set({ talk: 'V', mute: 'F8' });
  assert.equal(all.length, 1);
  assert.deepEqual([all[0].file, all[0].given], ['helper.exe', ['86']]);
  all[0].say('A');
  all[0].say('AaA');
  all[0].say('Bb?1');
  all[0].say('a');
  assert.deepEqual(told.splice(0), [true, false, true, false]);
  all[0].say('A');
  hold.set({ talk: 'F9' }); // another key. The first helper has nothing to say any more
  assert.equal(all[0].killed, true);
  all[0].say('aA');
  all[0].emit('exit', 0);
  assert.deepEqual(told.splice(0), [true, false]);
  assert.equal(all.length, 2);
  // It ends by itself: the key is let go, and it gets two more tries.
  all[1].say('A');
  all[1].emit('exit', 1);
  assert.deepEqual(told.splice(0), [true, false]);
  await until(() => all.length === 3);
  all[2].emit('error', new Error('gone'));
  all[2].emit('exit', 1);
  await until(() => all.length === 4);
  all[3].emit('error', new Error('gone'));
  assert.deepEqual(told.splice(0), ['lost']);
  await wait(30);
  assert.equal(all.length, 4);
  // Later it gets another chance. And while it waits for the next try, it can be switched off.
  hold.set({});
  hold.set({ talk: 'F9' });
  assert.equal(all.length, 5);
  all[4].emit('exit', 1);
  hold.set();
  await wait(30);
  assert.equal(all.length, 5);
  assert.deepEqual(told, []);
  // Shortcuts with keys that you type with are there as well, and only a press counts.
  hold.set({ mute: 'Shift+Sign221}', deafen: 'F8', talk: 'V', leave: 'Num5' });
  assert.deepEqual(all[5].given, ['Shift+221', '86', '+101']);
  all[5].say('ABbCaA');
  assert.deepEqual(told.splice(0), ['mute', true, false, 'leave', 'mute']);
  all[5].say('B');
  hold.set({ mute: 'Shift+Sign221}' });
  assert.deepEqual(told, [true, false]);
  hold.set({});
});

test('push to talk: the real helper knows only its key and ends with CaelisLux', { skip: process.platform !== 'win32' || !existsSync(findHolder()) }, async (t) => {
  // F24 is asked for here, but nobody presses it.
  const child = spawnHelper(findHolder(), ['135', '+135', 'Ctrl+Alt+Shift+135'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  t.after(() => child.kill());
  let said = '';
  child.stdout.on('data', (news) => { said += news; });
  const ended = new Promise((resolve) => { child.on('exit', resolve); });
  await wait(300);
  assert.equal(child.exitCode, null);
  child.stdin.end();
  assert.equal(await ended, 0);
  assert.equal(said, '');
  for (const wrong of [[], ['0'], ['255'], ['V'], ['135', 'V'], ['Shift+'], ['Win+135'], ['+Shift+135'], ['+ 135'], ['-135'], Array(9).fill('135')]) assert.equal(await new Promise((resolve) => { spawnHelper(findHolder(), wrong, { stdio: 'ignore', windowsHide: true }).on('exit', resolve); }), 2, String(wrong));
});
