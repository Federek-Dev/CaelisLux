/**
 * Web addresses in messages: which parts of a text are one, and where they really lead. Nothing in here loads or opens
 * anything. The question before a link is opened is linkDialog() in dialogs.mjs, and trusted.mjs decides whether it comes.
 */

const LONGEST = 2000; // Windows doesn't pass on longer ones
// Ends at spaces, quotes, angle brackets, and invisible or text-flipping characters.
const FOUND = /(?<![\p{L}\p{N}@/.-])(?:https?:\/\/|www\.)[^\s<>"“”„«»\p{Cc}\p{Cf}]+/giu;
const PAIRS = { ')': '(', ']': '[', '}': '{' };

/**
 * The address a link leads to, in the way a browser reads it, or null. Only the web: no other programs, and nothing
 * with a name in front of an @, because "https://bank.example@other.example" leads to other.example.
 */
export function webAddress(value) {
  if (typeof value !== 'string' || value.length > LONGEST) return null;
  try {
    const url = new URL(value);
    const fine = (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && !/^\.|\.\./.test(url.hostname) && url.href.length <= LONGEST;
    return fine ? url.href : null;
  } catch { return null; }
}

/** What ends a sentence doesn't belong to the address. A closing bracket does when it was opened inside. */
function withoutEnd(text) {
  const open = {};
  for (const [close, start] of Object.entries(PAIRS)) open[close] = text.split(close).length - text.split(start).length; // so many too many
  let end = text.length;
  for (; end > 0; end--) {
    const last = text[end - 1];
    if (open[last] > 0) open[last]--;
    else if (!/[.,;:!?'’‘*_~…。，、！？]/.test(last)) break;
  }
  return text.slice(0, end);
}

/** The parts of a text, in order: plain ones as strings, web addresses as { text, href }. Together they are the text again. */
export function splitLinks(text) {
  const parts = [];
  let at = 0;
  for (const { 0: found, index } of text.matchAll(FOUND)) {
    const shown = withoutEnd(found);
    // "www.example.org" is one too, but "www." alone or "www.what" isn't.
    const bare = /^www\./i.test(shown);
    const href = bare && !/^www\.[^./?#]+\.[^./?#]/i.test(shown) ? null : webAddress(bare ? `https://${shown}` : shown);
    if (!href) continue;
    if (index > at) parts.push(text.slice(at, index));
    parts.push({ text: shown, href });
    at = index + shown.length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}

/** Whether an address leads to this PC or to a device in the home network, such as a router, and not to the Internet. */
export function isNearby(href) {
  const name = new URL(href).hostname.replace(/\.$/, '');
  if (name.startsWith('[')) return /^\[(?:::1?\]|::ffff:|f[cd]|fe[89ab])/.test(name);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(name)) return /^(?:0|10|127|169\.254|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./.test(name);
  return !name.includes('.') || /\.(?:localhost|local|lan|home|internal|home\.arpa|fritz\.box)$/.test(name) || name === 'fritz.box';
}

/** Whether the name of the site has letters from other alphabets. Some look like a to z, so the name can fool people. */
export const hasOddLetters = (href) => /(?:^|\.)xn--/.test(new URL(href).hostname);

// ---- Websites you trust ----

export const MOST_SITES = 200;
/** The name of a website as it stands in the list of trusted ones: a usual name without "www.", see siteOf(). */
export const isSite = (value) => typeof value === 'string' && value.length <= 253 && /^(?:[a-z0-9_-]{1,63}\.)+[a-z][a-z0-9-]{0,62}$/.test(value)
  && !/(?:^|\.)xn--/.test(value) && !isNearby(`https://${value}/`);
/** What the account file or the page says about them, without what can't be right. */
export const cleanSites = (value) => [...new Set((Array.isArray(value) ? value : []).filter(isSite))].sort().slice(0, MOST_SITES);
/**
 * The name that a link's website can be trusted by, or null if such a link always has to ask. Only https counts, because other
 * pages can be changed on their way. "www." belongs to the same owner as the name behind it. Any other part in front may not:
 * on many sites, everyone can have their own. So `vm.example.com` is another website than `example.com`.
 */
export function siteOf(href) {
  const { protocol, hostname, port } = new URL(href);
  const site = hostname.replace(/^www\.(?=[^.]+\.)/, '');
  return protocol === 'https:' && !port && isSite(site) ? site : null;
}
/** The same for what someone types or pastes: { site }, or { reason } for people. */
export function siteFrom(typed) {
  const words = typed.trim();
  const href = words && webAddress(`https://${words.replace(/^https?:\/\//i, '')}`);
  if (!href || !new URL(href).hostname.includes('.')) return { reason: 'Type the address of a website, such as tiktok.com.' };
  if (hasOddLetters(href)) return { reason: 'This name has special letters. Links to such sites always ask, because fake ones can look the same.' };
  const site = siteOf(href);
  return site ? { site } : { reason: 'Links to this address always ask.' };
}
