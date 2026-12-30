import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTyping, makeVoice } from './sounds.mjs';

/**
 * The page in a real window of Electron, for tests that click and type like a person. The window is invisible and muted.
 * Clicks go through the same way as those of a mouse, so a button that is hidden or covered can't be clicked here either.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(HERE, '..', '..', 'node_modules', 'electron');
const EXECUTABLE = existsSync(path.join(DIST, 'path.txt')) ? path.join(DIST, 'dist', readFileSync(path.join(DIST, 'path.txt'), 'utf8')) : null;
/** False, or why tests with a window can't run here. */
export const NO_WINDOW = EXECUTABLE && existsSync(EXECUTABLE) ? false : 'Electron isn’t here yet. “Build installer.cmd” gets it.';
const LIMIT = 30_000; // ms. Only for what never happens, see until() in world.mjs

/** What the stand-in for a microphone hears: a voice for a second, then someone types for a second. */
function makeSpeech() {
  const rate = 48_000;
  const data = Buffer.alloc(rate * 2 * 2);
  const sound = [...makeVoice(1, rate), ...makeTyping(1, rate)];
  sound.forEach((value, i) => data.writeInt16LE(Math.round(value * 32_767), i * 2));
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8);
  for (const [at, value] of [[16, 16], [24, rate], [28, rate * 2], [40, data.length]]) head.writeUInt32LE(value, at);
  for (const [at, value] of [[20, 1], [22, 1], [32, 2], [34, 16]]) head.writeUInt16LE(value, at);
  head.write('data', 36);
  return Buffer.concat([head, data]);
}

/** Starts Electron, once for a test file: { open(url, size), close() }. */
export async function startWindows() {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'caelislux-test-'));
  writeFileSync(path.join(folder, 'speech.wav'), makeSpeech());
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(EXECUTABLE, [path.join(HERE, 'window-main.mjs'), folder], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, env });
  const gone = new Promise((resolve) => child.once('exit', resolve));
  const waiting = new Map();
  const pages = new Map();
  let numbers = 0;
  const ready = new Promise((resolve, reject) => {
    child.once('exit', () => { reject(new Error('Electron stopped.')); for (const { reject: fail } of waiting.values()) fail(new Error('Electron stopped.')); });
    child.on('message', ({ number, result, problem, id, event, data }) => {
      if (event === 'ready') return resolve();
      if (event) return pages.get(id)?.happened(event, data);
      const one = waiting.get(number);
      waiting.delete(number);
      return problem ? one.reject(new Error(problem)) : one.resolve(result);
    });
  });
  const ask = (action, data) => new Promise((resolve, reject) => {
    const number = ++numbers;
    waiting.set(number, { resolve, reject });
    child.send({ number, action, data });
  });
  const timer = setTimeout(() => child.kill(), 30_000);
  await ready;
  clearTimeout(timer);
  return {
    async open(url, { width = 1280, height = 800, reducedMotion = true } = {}) {
      const id = await ask('open', { url, width, height });
      const page = createPage((method, parameters = {}) => ask('command', { id, method, parameters }), () => { pages.delete(id); return ask('close', { id }); });
      page.microphone = (on) => ask('microphone', { id, on });
      page.endShow = () => ask('endShow', { id });
      pages.set(id, page);
      await page.start(url, reducedMotion);
      return page;
    },
    async close() {
      child.disconnect();
      await gone;
      await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

// ---- What runs in the page ----

/** Set up before the page's own scripts: `look` finds what a person would see. */
function helpers() {
  // Whatever the page copies stays here, so the clipboard of this computer isn't touched.
  navigator.clipboard.writeText = async (text) => { window.copied = text; };
  navigator.clipboard.write = async ([item]) => { window.copied = await item.getType('image/png'); };
  const tidy = (text) => text.replace(/\s+/g, ' ').trim();
  const isVisible = (node) => node.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && node.getClientRects().length > 0;
  const USABLE = 'button, a[href], input, textarea, select, summary, label, [role="tab"], [role="switch"], [role="menuitem"], [role="slider"], [role="separator"]';
  // The page doesn't tell which window lies on top: it's the one that opened last.
  let openings = 0;
  const { showModal } = HTMLDialogElement.prototype;
  HTMLDialogElement.prototype.showModal = function show() { showModal.call(this); this.opening = ++openings; };
  /** Where a person can click now: the window or menu on top, or else the page. */
  const front = () => [...document.querySelectorAll('.menu, [role="menu"], :popover-open')].filter(isVisible).at(-1) ?? [...document.querySelectorAll('dialog[open]')].filter(isVisible).sort((a, b) => a.opening - b.opening).at(-1) ?? document.body;
  const nameOf = (node) => tidy(node.ariaLabel || node.labels?.[0]?.textContent || node.textContent || node.title || node.placeholder || '');
  window.look = {
    tidy, isVisible, front, nameOf, USABLE,
    /** The one visible element with this selector (starting with #, . or [) or this name. `within`: only in the smallest part around this text. */
    find(what, { within = null, anywhere = false } = {}) {
      const top = anywhere ? document.body : front();
      let list = /^[#.[]/.test(what) ? [...top.querySelectorAll(what)] : [...top.querySelectorAll(USABLE)].filter((node) => nameOf(node) === what);
      list = list.filter(isVisible);
      if (within) {
        const around = (node) => { for (let part = node; part && part !== document; part = part.parentElement) if (tidy(part.textContent).includes(within)) return part; return null; };
        const parts = list.map((node) => ({ node, size: around(node)?.querySelectorAll('*').length ?? Infinity }));
        const least = Math.min(...parts.map(({ size }) => size));
        list = parts.filter(({ size }) => size === least && size < Infinity).map(({ node }) => node);
      }
      // A label and what it belongs to have the same name.
      const fields = list.filter((node) => node.tagName !== 'LABEL');
      return fields.length ? fields : list;
    },
    /** Where to click it, or why that isn't possible: { x, y } or { problem }. */
    aim(what, options) {
      const list = this.find(what, options);
      if (list.length !== 1) return { problem: list.length ? `There are ${list.length} of them.` : `It isn’t there. There is: ${[...new Set([...front().querySelectorAll(USABLE)].filter(isVisible).map(nameOf))].join(' | ')}` };
      const [node] = list;
      if (node.disabled) return { problem: 'It’s disabled.' };
      node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const box = node.getClientRects()[0];
      const [x, y] = [box.left + box.width / 2, box.top + box.height / 2];
      const hit = document.elementFromPoint(x, y);
      if (!hit || !(node.contains(hit) || hit.contains(node) || [...node.labels ?? []].some((label) => label.contains(hit)))) return { problem: `Something is in front of it: ${hit?.outerHTML.slice(0, 120)}` };
      return { x, y };
    },
    /** Everything a person can read now, in the window on top or, with `anywhere`, on the whole page. */
    text(anywhere) { return tidy((anywhere ? document.body : front())?.innerText ?? ''); }, // there is no body for a moment while the page loads
    /** What looks wrong: cut-off words on buttons, and things that stick out of the window or lie on each other. */
    flaws() {
      const list = [];
      const usable = [...front().querySelectorAll('button, input, textarea, select, [role="tab"]')].filter(isVisible);
      for (const node of usable) {
        const box = node.getBoundingClientRect();
        const name = nameOf(node) || node.id || node.className;
        if ((box.left < -1 || box.right > innerWidth + 1) && !scrolls(node, 'overflowX')) list.push(`“${name}” sticks out of the window.`);
        if (node.matches('button') && node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflowX === 'visible' && !node.querySelector('.unread') && !node.matches('.busy')) list.push(`“${name}” is too long for its button.`);
      }
      for (const text of front().querySelectorAll('h2, h3, p, label, .manage-name, .manage-detail, .setting-name')) {
        if (isVisible(text) && text.scrollWidth > text.clientWidth + 1 && !['hidden', 'clip'].includes(getComputedStyle(text).overflowX) && getComputedStyle(text).display !== 'inline') list.push(`The text “${tidy(text.textContent).slice(0, 60)}” is wider than its place.`);
      }
      const boxes = usable.filter((node) => node.matches('button') && !node.disabled).map((node) => [node, seenPart(node)]);
      for (const [i, [a, one]] of boxes.entries()) for (const [b, other] of boxes.slice(i + 1)) {
        if (a.contains(b) || b.contains(a)) continue;
        if (a.matches('.voice-card') && b.matches('.voice-live')) continue; // the symbol in the corner of a card belongs there
        const [w, h] = [Math.min(one.right, other.right) - Math.max(one.left, other.left), Math.min(one.bottom, other.bottom) - Math.max(one.top, other.top)];
        if (w > 2 && h > 2 && isOnTop(a, one) && isOnTop(b, other)) list.push(`“${nameOf(a)}” and “${nameOf(b)}” lie on each other.`);
      }
      return list;
    },
  };
  /** Whether it's in something that can be moved, like the categories of the settings in a narrow window. */
  const scrolls = (node, way) => { for (let part = node.parentElement; part; part = part.parentElement) if (['auto', 'scroll'].includes(getComputedStyle(part)[way])) return true; return false; };
  /** Where it is, without what is scrolled out of sight. */
  const seenPart = (node) => {
    const box = node.getBoundingClientRect();
    const seen = { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
    for (let part = node.parentElement; part && part !== document.body; part = part.parentElement) {
      if (getComputedStyle(part).overflowY === 'visible') continue;
      const around = part.getBoundingClientRect();
      Object.assign(seen, { left: Math.max(seen.left, around.left), top: Math.max(seen.top, around.top), right: Math.min(seen.right, around.right), bottom: Math.min(seen.bottom, around.bottom) });
    }
    return new DOMRect(seen.left, seen.top, Math.max(0, seen.right - seen.left), Math.max(0, seen.bottom - seen.top));
  };
  const isOnTop = (node, box) => { const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2); return Boolean(hit) && node.contains(hit); };
}

// ---- What a test can do ----

const KEYS = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, F8: 119, F9: 120, '}': 221, ']': 221 };

function createPage(command, close) {
  const errors = [];
  // Chromium looks for a camera too when a page asks for a screen, and says so. It stays off.
  const EXPECTED = 'Permissions policy violation: camera is not allowed in this document.';
  const opened = []; // web addresses that would have opened in the browser
  let chooser = null;
  const page = {
    errors, opened, close, command,
    happened(event, data) {
      if (event === 'browser') opened.push(data);
      else if (event === 'blocked') errors.push(`Something tried to load ${data}.`);
      else if (event === 'Runtime.exceptionThrown') errors.push(data.exceptionDetails.exception?.description ?? data.exceptionDetails.text);
      else if (event === 'Runtime.consoleAPICalled' && ['error', 'warning', 'assert'].includes(data.type)) errors.push(data.args.map(({ value, description }) => value ?? description).join(' '));
      // Refused requests are answers like any other. What the page does with them is seen on the page.
      else if (event === 'Log.entryAdded' && data.entry.level === 'error' && data.entry.source !== 'network' && data.entry.text !== EXPECTED) errors.push(data.entry.text);
      else if (event === 'Page.fileChooserOpened') chooser?.(data);
    },
    async start(url, reducedMotion) {
      for (const name of ['Runtime', 'Log', 'Page', 'DOM']) await command(`${name}.enable`);
      await command('Emulation.setFocusEmulationEnabled', { enabled: true });
      if (reducedMotion) await command('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      await command('Page.setInterceptFileChooserDialog', { enabled: true });
      await command('Page.addScriptToEvaluateOnNewDocument', { source: `(${helpers})()` });
      await command('Page.navigate', { url });
      await page.until(() => document.readyState === 'complete' && Boolean(window.look), 'the page');
      await page.run(() => document.querySelector('#splash')?.click()); // or its animation would play first
    },
    /** Runs a function in the page and gives its result. */
    async run(work, ...values) {
      const { result, exceptionDetails } = await command('Runtime.evaluate', { expression: `(${work})(...${JSON.stringify(values)})`, awaitPromise: true, returnByValue: true, userGesture: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    },
    async until(check, what, ...values) {
      const end = Date.now() + LIMIT;
      for (;;) {
        const result = await page.run(check, ...values).catch((error) => { if (!/context|navigat|look/i.test(error.message)) throw error; });
        if (result) return result;
        if (Date.now() > end) throw new Error(`Waited too long for ${what}. The page shows: ${await page.text().catch(() => '?')}${errors.length ? ` Errors: ${errors.join(' / ')}` : ''}`);
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    },
    /** Waits until this can be read in the window on top (or anywhere with { anywhere: true }). */
    see: (text, { anywhere = false } = {}) => page.until((words, all) => window.look.text(all).toLowerCase().includes(words.toLowerCase()), `“${text}”`, text, anywhere),
    /** Waits until this can't be read any more. */
    gone: (text, { anywhere = false } = {}) => page.until((words, all) => !window.look.text(all).toLowerCase().includes(words.toLowerCase()), `“${text}” to go`, text, anywhere),
    text: (anywhere = false) => page.run((all) => window.look.text(all), anywhere),
    async click(what, { right = false, ...options } = {}) {
      const end = Date.now() + LIMIT;
      let place;
      for (;;) {
        place = await page.run((name, more) => window.look.aim(name, more), what, options);
        if (!place.problem) {
          // Not while it still moves.
          await new Promise((resolve) => setTimeout(resolve, 20));
          const again = await page.run((name, more) => window.look.aim(name, more), what, options);
          if (again.x === place.x && again.y === place.y) break;
        }
        if (Date.now() > end) throw new Error(`“${what}” can’t be clicked. ${place.problem ?? 'It keeps moving.'}`);
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      const { x, y } = place;
      const button = right ? 'right' : 'left';
      await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      for (const type of ['mousePressed', 'mouseReleased']) await command('Input.dispatchMouseEvent', { type, x, y, button, buttons: type === 'mousePressed' ? (right ? 2 : 1) : 0, clickCount: 1 });
    },
    /** Moves something with the mouse, to the upper or (`below`) the lower half of something else. With `drop: false`, the button stays down. */
    async drag(what, onto, { below = false, drop = true } = {}) {
      const aim = async (name) => { const place = await page.run((one) => window.look.aim(one), name); if (place.problem) throw new Error(`“${name}” can’t be moved. ${place.problem}`); return place; };
      const [from, to] = [await aim(what), await aim(onto)];
      to.y += below ? 8 : -8;
      const move = (x, y, buttons = 1) => command('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: buttons ? 'left' : 'none', buttons });
      await move(from.x, from.y, 0);
      await command('Input.dispatchMouseEvent', { type: 'mousePressed', ...from, button: 'left', buttons: 1, clickCount: 1 });
      for (let i = 1; i <= 6; i++) await move(from.x + (to.x - from.x) * i / 6, from.y + (to.y - from.y) * i / 6);
      if (drop) await command('Input.dispatchMouseEvent', { type: 'mouseReleased', ...to, button: 'left', buttons: 0, clickCount: 1 });
    },
    /** Clicks into a field and types. What was there before is replaced. */
    async type(what, text, options) {
      await page.click(what, options);
      await page.run(() => document.activeElement.select?.());
      if (text) await command('Input.insertText', { text });
      else await page.key('Delete');
    },
    /** `only`: 'keyDown' or 'keyUp', to hold a key. */
    async key(key, { shift = false, ctrl = false, alt = false, only = null, write = false } = {}) {
      const data = { key, code: key, windowsVirtualKeyCode: KEYS[key] ?? key.toUpperCase().charCodeAt(0), ...write && { text: key }, modifiers: (shift ? 8 : 0) + (ctrl ? 2 : 0) + (alt ? 1 : 0), ...key === 'Enter' && { text: '\r' } };
      for (const type of only ? [only] : ['keyDown', 'keyUp']) await command('Input.dispatchKeyEvent', { type, ...data });
    },
    /** Clicks something that asks for a file, and chooses these. */
    async choose(what, files, options) {
      const asked = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`“${what}” didn’t ask for a file.`)), LIMIT);
        chooser = (data) => { clearTimeout(timer); resolve(data); };
      });
      await page.click(what, options);
      const { backendNodeId } = await asked;
      await command('DOM.setFileInputFiles', { files: [files].flat(), backendNodeId });
    },
    size: (width, height) => command('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }),
    flaws: () => page.run(() => window.look.flaws()),
    /** What it looks like, as a PNG. */
    async picture() { return Buffer.from((await command('Page.captureScreenshot', { format: 'png' })).data, 'base64'); },
  };
  return page;
}
