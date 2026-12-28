import { LIMITS } from './text.mjs';

/**
 * Looking for words in messages: on a server, in private chats, and on the page, which marks them. Capitals and accents
 * don't matter, so "zolw" also finds "Żółw". Every word has to be there, anywhere in the text.
 */

const LETTERS = new Map([...'łđøæœßıς‘’ʼ“”„'].map((letter, index) => [letter, ['l', 'd', 'o', 'ae', 'oe', 'ss', 'i', 'σ', "'", "'", "'", '"', '"', '"'][index]]));
const SPECIAL = new RegExp(`[${[...LETTERS.keys()].join('')}]`, 'g');
const PLAIN = /^[\x20-\x7e\s]*$/; // most messages. This way they take a fraction of the time

function fold(text) {
  if (PLAIN.test(text)) return text.toLowerCase();
  return text.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(SPECIAL, (letter) => LETTERS.get(letter));
}

/** What to look for, as a list of words, or null when there is nothing that can be found. */
export function readWords(value) {
  if (typeof value !== 'string' || value.length > LIMITS.search || !value.isWellFormed()) return null;
  const words = [...new Set(fold(value).split(/\s+/).filter(Boolean))];
  return words.length ? words : null;
}

/** Tells whether a text has all the words, or null when there is nothing to look for. */
export function createFinder(value) {
  const words = readWords(value);
  return words && ((text) => { const folded = fold(text); return words.every((word) => folded.includes(word)); });
}

/** Where the words are in a text: [[start, end], …], in order and without overlaps. */
export function findPlaces(text, value) {
  const words = readWords(value) ?? [];
  let folded = '';
  const from = []; // for each unit of the folded text: where its letter begins in the real one
  let at = 0;
  for (const letter of text) {
    const plain = fold(letter);
    for (let i = 0; i < plain.length; i++) from.push(at);
    folded += plain;
    at += letter.length;
  }
  from.push(at);
  const places = words.flatMap((word) => {
    const list = [];
    for (let index = folded.indexOf(word); index >= 0; index = folded.indexOf(word, index + word.length)) list.push([from[index], endOf(index + word.length)]);
    return list;
  }).sort((a, b) => a[0] - b[0]);
  /** The end of the letter before `index`, together with the marks on it. */
  function endOf(index) {
    const start = from[index - 1];
    while (from[index] === start) index++;
    return from[index];
  }
  const merged = [];
  for (const place of places) {
    if (merged.length && place[0] <= merged.at(-1)[1]) merged.at(-1)[1] = Math.max(merged.at(-1)[1], place[1]);
    else merged.push(place);
  }
  return merged;
}
