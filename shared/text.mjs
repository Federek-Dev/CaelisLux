/**
 * What people may type: names, channel names and messages. The app and the server use the same rules. The server
 * always checks for itself, because a changed app could skip them.
 */

export const LIMITS = Object.freeze({
  nameMin: 2,
  nameMax: 32,
  usernameMin: 2,
  usernameMax: 20,
  channelMax: 32,
  topicMax: 200,
  serverNameMax: 40,
  message: 4000, // characters
  bio: 300,
  bioLines: 8,
  history: 100, // messages in one answer
  channels: 100,
  invites: 50, // open invite links per server
  invitesEach: 5, // for someone who may invite people because of a role
  invitesKept: 10, // places for links that only the owner and admins can use
  roles: 50, // per server
  categories: 50,
  waiting: 100, // people who want to be let in, per server
  search: 100, // characters to look for
});

// Control characters, invisible and text-flipping ones, and code points without a meaning.
const FORBIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\u2028\u2029\u2800]/u;
// More characters that draw nothing, except the variation selectors that some emoji need.
const INVISIBLE = /(?![\uFE00-\uFE0F])\p{Default_Ignorable_Code_Point}/u;
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;
// Letters with a tower of marks on them spill over the lines around them.
const TOWER = /\p{M}{4,}/u;

export function countCharacters(text) {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

/** One line of text, tidied up, or null when it isn't allowed. */
function cleanLine(value, min, max) {
  if (typeof value !== 'string' || value.length > max * 8 || !value.isWellFormed()) return null;
  const text = value.normalize('NFC').replace(/[\p{Zs}\t]+/gu, ' ').trim();
  if (FORBIDDEN.test(text) || INVISIBLE.test(text) || TOWER.test(text)) return null;
  const count = countCharacters(text);
  if (count < min || count > max) return null;
  if (min > 0 && !VISIBLE.test(text)) return null;
  return text;
}

/** What people are called. No @, so nobody can write someone else's username into their name. */
export function cleanName(value) {
  const text = cleanLine(value, LIMITS.nameMin, LIMITS.nameMax);
  return text === null || /[@\uFE6B\uFF20]/u.test(text) ? null : text;
}

/**
 * A username: small Latin letters and digits, with single dots or underscores between them. It is unique on a server, so
 * it tells people with the same name apart. Null when it isn't allowed.
 */
export function cleanUsername(value) {
  if (typeof value !== 'string' || value.length > 100) return null;
  const text = value.trim().replace(/^@/, '').toLowerCase();
  return text.length >= LIMITS.usernameMin && text.length <= LIMITS.usernameMax && /^[a-z0-9]+(?:[._][a-z0-9]+)*$/.test(text) ? text : null;
}

/** Usernames that look almost the same give the same key, and a server takes only one of them. */
export const usernameKey = (username) => username.replace(/[._]/g, '').replace(/0/g, 'o').replace(/1/g, 'l');

/** The username with a number, for a server where someone else has it: mira2, or mira2_3 when it ends in a digit already. */
export function numberedUsername(username, number) {
  const end = /\d$/.test(username) ? `_${number}` : String(number);
  return username.slice(0, LIMITS.usernameMax - end.length).replace(/[._]$/, '') + end;
}
/** Whether `username` is `wanted`, or that with a number. */
export const comesFrom = (username, wanted) => username === wanted || username === numberedUsername(wanted, Number(/\d*$/.exec(username)[0]));

/** A username that fits to a name, or '' when there is none. */
export function suggestUsername(name) {
  const plain = name.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/ł/g, 'l').replace(/ß/g, 'ss').replace(/[^a-z0-9]+/g, '_');
  return cleanUsername(plain.replace(/^_/, '').slice(0, LIMITS.usernameMax).replace(/_$/, '')) ?? '';
}

export const cleanChannelName = (value) => cleanLine(value, 1, LIMITS.channelMax);
export const cleanRoleName = cleanChannelName;
export const cleanCategoryName = cleanChannelName;
export const cleanServerName = (value) => cleanLine(value, 1, LIMITS.serverNameMax);
export const cleanTopic = (value) => cleanLine(value, 0, LIMITS.topicMax);

// Cyrillic and Greek letters that look like Latin ones.
const LOOKALIKES = new Map([...'аеорсхуіјѕԁһӏοανικρυτ'].map((letter, index) => [letter, [...'aeopcxyijsdhloavikput'][index]]));

/**
 * Names that differ only in case, spaces or lookalike letters give the same key. Channels need different ones. People
 * may have the same, and then the app shows their usernames too, so nobody can easily pose as someone else.
 */
export function nameKey(name) {
  const plain = name.normalize('NFKC').toLowerCase().replace(/[\s\uFE00-\uFE0F]+/gu, '');
  return Array.from(plain, (letter) => LOOKALIKES.get(letter) ?? letter).join('');
}

/** Several lines of text: line breaks are fine, other control characters aren't. Null when it's too long. */
function cleanLines(value, max) {
  if (typeof value !== 'string' || value.length > max * 2 + 100 || !value.isWellFormed()) return null;
  const text = value.replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n\t]/gu, '').replace(/^\n+|\s+$/g, '');
  return countCharacters(text) > max ? null : text;
}

/** Null when it's empty or too long. */
export const cleanMessage = (value) => cleanLines(value, LIMITS.message) || null;

/** What people write about themselves. It may be empty. */
export function cleanBio(value) {
  const text = cleanLines(value, LIMITS.bio);
  return text === null || text.split('\n').length > LIMITS.bioLines || TOWER.test(text) ? null : text;
}

/** A colour like #7a37cf, or null. */
export const cleanColor = (value) => (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null);

/** The looks a profile can have behind the name when there is no banner picture. */
export const DESIGNS = Object.freeze(['glow', 'dusk', 'stars', 'waves', 'plain']);

/** Whether someone typed this server's name. Names can have typographic marks, such as the ’ in “Mira’s server”, and keyboards don't. */
export function isServerName(typed, name) {
  const plain = (text) => (typeof text !== 'string' ? '' : text.slice(0, 500).normalize('NFKC').replace(/[‘’‚‛`´′]/g, "'").replace(/[“”„‟″]/g, '"').replace(/[‐‑‒–—−]/g, '-').replace(/\s+/g, ' ').trim());
  return plain(typed) !== '' && plain(typed) === plain(name);
}

/** The start of a longer text on one line, for quotes. */
export function shorten(text, max) {
  const letters = Array.from(text.replace(/\s+/g, ' ').trim());
  return letters.length > max ? `${letters.slice(0, max - 1).join('').trimEnd()}…` : letters.join('');
}
