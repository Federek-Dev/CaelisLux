import { LIMITS, shorten } from '/shared/text.mjs';
import { findPlaces, readWords } from '/shared/search.mjs';
import { ask } from './api.mjs';
import { describeFile } from './attachments.mjs';
import { $, clock, dayName, el, icon, setText, sync } from './dom.mjs';
import { plainInvites } from './invites.mjs';

const input = $('search-input');
const WAIT_MS = 350; // after the last letter
const BEFORE = 36; // characters of a long message that stay before the first word that was found

/** The part of a text where the words are, as [text, whether it's one of them], …. */
export function snippet(text, words) {
  const flat = text.replace(/\s+/g, ' ').trim();
  const [first] = findPlaces(flat, words);
  let from = first && first[0] > BEFORE * 2 ? flat.lastIndexOf(' ', first[0] - BEFORE) + 1 : 0;
  if (first && first[0] - from > BEFORE * 2) from = first[0] - BEFORE; // no space for a while
  const shown = `${from ? '…' : ''}${shorten(flat.slice(from), 240)}`;
  const parts = [];
  let at = 0;
  for (const [start, end] of findPlaces(shown, words)) {
    if (start > at) parts.push([shown.slice(at, start), false]);
    parts.push([shown.slice(start, end), true]);
    at = end;
  }
  if (at < shown.length) parts.push([shown.slice(at), false]);
  return parts;
}

/**
 * The search, in place of the member list. `place()` tells where you are: { server, channel, private }, or null where nothing can be
 * searched. `person(id)` is from main.mjs, `nameOf(channel)` gives a channel's or a friend's name, `goTo(channel, message)` shows a
 * message in its place, and `onChange()` is called after the panel has opened or closed.
 */
export function createSearchPanel({ place, person, nameOf, goTo, onChange }) {
  let open = false;
  let everywhere = false;
  let results = []; // [{ channel, message }]
  let next = null; // where to go on
  let searched = null; // { key, words } that the results belong to
  let turn = 0;
  let timer = null;

  const keyOf = (here) => (here ? `${here.server}/${everywhere ? '' : here.channel}` : null);

  function render() {
    const here = place();
    const chosen = $(everywhere ? 'search-all' : 'search-here');
    for (const node of [$('search-here'), $('search-all')]) {
      node.classList.toggle('active', node === chosen);
      node.setAttribute('aria-checked', String(node === chosen));
      node.tabIndex = node === chosen ? 0 : -1;
    }
    setText($('search-here'), here?.private ? 'This chat' : 'This channel');
    setText($('search-all'), here?.private ? 'All chats' : 'All channels');
    sync($('search-results'), results, {
      key: ({ channel, message }) => `${channel}/${message.id}`,
      make({ channel, message }) {
        const node = el('button', 'search-result', el('span', 'search-meta', el('span', 'search-author'), el('span', 'search-place'), el('time')), el('span', 'search-text'), el('span', 'search-files'));
        node.type = 'button';
        node.addEventListener('click', () => goTo(channel, message.id));
        return el('li', '', node);
      },
      update(item, { channel, message }) {
        const who = person(message.from);
        setText(item.querySelector('.search-author'), who.own ? 'You' : who.label);
        setText(item.querySelector('.search-place'), !everywhere ? '' : here?.private ? nameOf(channel) : `# ${nameOf(channel)}`);
        const time = item.querySelector('time');
        setText(time, `${dayName(message.at)}, ${clock(message.at)}`);
        time.dateTime = new Date(message.at).toISOString();
        const mark = `${message.edited ?? ''} ${searched?.words}`;
        if (item.dataset.shows === mark) return;
        item.dataset.shows = mark;
        const fill = (node, text) => node.replaceChildren(...snippet(text, searched?.words ?? '').map(([part, found]) => (found ? el('mark', '', part) : part)));
        fill(item.querySelector('.search-text'), plainInvites(message.text));
        item.querySelector('.search-files').replaceChildren(...(message.files ?? []).map((file) => {
          const name = el('span');
          fill(name, file.name || describeFile(file));
          return el('span', 'search-file', icon(file.kind === 'picture' ? 'image' : file.kind === 'video' ? 'video' : 'file'), name);
        }));
      },
    });
  }

  function clear(status = '') {
    turn++;
    results = [];
    next = null;
    searched = null;
    $('search-more').hidden = true;
    setText($('search-status'), status);
    render();
  }

  /** Starts anew, or goes on further back. */
  async function run({ on = false } = {}) {
    clearTimeout(timer);
    const here = place();
    const words = input.value.trim();
    if (!here || !readWords(words)) return clear();
    if (!on) {
      results = [];
      next = null;
    }
    const mine = ++turn;
    searched = { key: keyOf(here), words };
    $('search-more').hidden = true;
    setText($('search-status'), 'Searching…');
    if (!on) render();
    try {
      const page = await ask('search', { server: here.server, words, channel: everywhere ? null : here.channel, before: next });
      if (mine !== turn) return;
      results = [...results, ...page.found];
      next = page.next;
      setText($('search-status'), results.length ? '' : next === null ? 'Nothing found.' : 'Nothing found so far.');
    } catch (error) {
      if (mine !== turn) return;
      setText($('search-status'), error.message);
    }
    $('search-more').hidden = next === null;
    render();
  }

  function set(on) {
    if (on === open) return;
    open = on;
    document.body.dataset.search = on ? 'on' : 'off';
    $('search-button').setAttribute('aria-expanded', String(on));
    onChange();
  }
  function choose(all) {
    if (everywhere === all) return;
    everywhere = all;
    render();
    void run();
  }

  input.maxLength = LIMITS.search;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    if (!input.value.trim()) clear();
    else timer = setTimeout(run, WAIT_MS);
  });
  $('search-form').addEventListener('submit', (event) => { event.preventDefault(); void run(); });
  $('search-more').addEventListener('click', () => { void run({ on: true }); });
  $('search-here').addEventListener('click', () => choose(false));
  $('search-all').addEventListener('click', () => choose(true));
  $('search-where').addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    choose(!everywhere);
    $(everywhere ? 'search-all' : 'search-here').focus();
  });

  return {
    get isOpen() { return open; },
    open() {
      if (!place()) return;
      set(true);
      render();
      input.focus();
      input.select();
    },
    close() { set(false); },
    /** You may be somewhere else now. What was found there stays only as long as it belongs to what you see. */
    moved() {
      const here = place();
      $('search-button').hidden = !here;
      if (!here) { clear(); return set(false); }
      if (!open) return;
      render();
      if (searched && searched.key !== keyOf(here)) void run();
    },
    /** Messages were deleted, or one has a new text. */
    forget(isGone) {
      if (!results.some(isGone)) return;
      results = results.filter((one) => !isGone(one));
      render();
    },
    changed(channel, message) {
      const known = results.find((one) => one.channel === channel && one.message.id === message.id);
      if (!known) return;
      known.message = message;
      render();
    },
  };
}
