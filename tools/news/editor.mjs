import { $, button, el, setText } from './dom.mjs';
import { newsCard } from './news-card.mjs';

/** The page for writing a message to everyone, see tools/news.mjs. What is written is kept there after every change. */

const key = location.hash.slice(1);
const [title, text, days, send, result] = ['title', 'text', 'days', 'send', 'result'].map($);
async function ask(address, body) {
  const answer = await fetch(address, { method: body ? 'POST' : 'GET', headers: { 'X-Key': key, ...body && { 'Content-Type': 'application/json' } }, body: body && JSON.stringify(body) })
    .catch(() => { throw new Error('The black window was closed. Start “Send a message” again. Your message is kept.'); });
  const value = await answer.json().catch(() => ({ problem: 'Start “Send a message” again.' }));
  if (value.problem) throw new Error(value.problem);
  return value;
}
const state = await ask('/state');
const day = (at) => new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });

// ---- Writing ----

const kindOf = () => document.querySelector('[name="kind"]:checked').value;
const draft = () => ({ kind: kindOf(), title: title.value, text: text.value, days: Number(days.value) });

/** Puts words in place of the selection. This way, Ctrl+Z still works. */
function write(words, from, to) {
  text.focus();
  if (from !== undefined) text.setSelectionRange(from, to);
  document.execCommand('insertText', false, words);
}
/** Puts signs around the selection, or around an example that is selected then. */
function around(before, after, example) {
  const { selectionStart: from, selectionEnd: to, value } = text;
  const words = value.slice(from, to) || example;
  write(before + words + after);
  text.setSelectionRange(from + before.length, from + before.length + words.length);
}
/** Puts signs at the beginning of every selected line. */
function ahead(sign) {
  const { selectionStart, selectionEnd, value } = text;
  const from = value.lastIndexOf('\n', selectionStart - 1) + 1;
  const end = value.indexOf('\n', selectionEnd);
  const to = end < 0 ? value.length : end;
  write(value.slice(from, to).split('\n').map((line, index) => `${typeof sign === 'function' ? sign(index) : sign}${line}`).join('\n'), from, to);
}
const TOOLS = [
  ['B', 'Bold (Ctrl+B)', () => around('**', '**', 'bold')], ['I', 'Slanted (Ctrl+I)', () => around('*', '*', 'slanted')], ['Mark', 'Marked words', () => around('==', '==', 'marked')],
  ['Title', 'A big heading', () => ahead('# ')], ['Subtitle', 'A smaller heading', () => ahead('## ')], ['• List', 'A list', () => ahead('- ')], ['1. List', 'A list with numbers', () => ahead((index) => `${index + 1}. `)],
  ['Box', 'A box around some lines', () => ahead('> ')], ['Link', 'Words that lead to a website', () => around('[', '](https://example.org)', 'words')], ['Line', 'A line across', () => write('\n---\n')],
];
$('tools').append(...TOOLS.map(([label, about, run]) => { const node = button('', label, run); node.title = about; return node; }));
text.addEventListener('keydown', (event) => {
  const run = event.ctrlKey && !event.altKey && { b: TOOLS[0][2], i: TOOLS[1][2] }[event.key.toLowerCase()];
  if (run) { event.preventDefault(); run(); }
});

// ---- The preview ----

let keeping = null;
function show() {
  const { kind, title: name, text: words } = draft();
  $('preview').replaceChildren(newsCard({ kind, title: name.trim() || 'Your title', parts: [{ text: words.trim() || 'Your message' }], note: `From the people who make CaelisLux, ${day(Date.now())}`, close() {}, onLink: (href) => { result.className = 'writer-result'; setText(result, `This link leads to ${href}`); } }));
  setText($('count'), `${text.value.length} of ${state.limits.text} characters. For emojis, press Windows + . (full stop).`);
}
function changed() {
  setText(result, '');
  show();
  clearTimeout(keeping);
  keeping = setTimeout(() => { ask('/draft', draft()).catch(() => {}); }, 400);
}

// ---- Sending ----

async function choose(choice, waiting) {
  for (const node of document.querySelectorAll('button')) node.disabled = true;
  clearTimeout(keeping);
  result.className = 'writer-result';
  setText(result, waiting);
  try {
    const { done, news } = await ask('/choose', choice);
    if (choice.send) for (const field of [title, text]) field.value = '';
    state.news = news;
    result.className = 'writer-result good';
    setText(result, done);
  } catch (error) {
    result.className = 'writer-result bad';
    setText(result, error.message);
  } finally {
    for (const node of document.querySelectorAll('button')) node.disabled = false;
    showSent();
    show();
  }
}
function showSent() {
  $('sent').hidden = !state.news.length;
  $('sent-list').replaceChildren(...state.news.map(({ id, title: name, until }) => el('li', '', el('span', '', `${name} (until ${day(until)})`),
    button('button button-secondary', 'Take back', () => { void choose({ remove: id }, 'Now type your password in the black window to take it back.'); }))));
}
send.addEventListener('click', () => { void choose({ send: draft() }, 'Almost there: type your password in the black window. That’s what sends it.'); });

days.append(...state.days.map((count) => Object.assign(el('option', '', count === 1 ? 'one day' : count === 7 ? 'a week' : count === 30 ? 'a month' : `${count} days`), { value: count })));
days.value = String(state.draft?.days ?? 30);
if (!days.value) days.value = '30';
title.maxLength = state.limits.title;
text.maxLength = state.limits.text;
title.value = state.draft?.title ?? '';
text.value = state.draft?.text ?? '';
const kind = [...document.querySelectorAll('[name="kind"]')].find(({ value }) => value === state.draft?.kind);
if (kind) kind.checked = true;
setText($('about'), state.ready ? `Everyone with CaelisLux ${state.first} or later gets it. It’s signed with your key, so they know that it’s from you.`
  : `You can already try this out. Sending works once CaelisLux ${state.first} is on GitHub: the version there now, ${state.version}, can’t show messages.`);
for (const node of [title, text, days, ...document.querySelectorAll('[name="kind"]')]) node.addEventListener('input', changed);
showSent();
show();
