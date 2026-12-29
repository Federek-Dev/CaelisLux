/**
 * Messages from the people who make CaelisLux to everyone who uses it, see "Messages from us" in SECURITY.md. They stand
 * in the signed list of versions (updates.mjs), so they need no request of their own, and nobody without the key can write one.
 *
 *   { id, kind, title, text, until }   `id` is when it was sent, in ms, so a later one has a higher number. `text` can be
 *                                      formatted, see public/rich-text.mjs. After `until`, nobody sees it any more.
 */

/** 'warning' is for what people should read soon. The page shows an unknown kind of a later version as 'news'. */
export const KINDS = ['news', 'warning', 'party'];
export const NEWS_LIMITS = { count: 3, title: 80, text: 4000 };

const isTime = (value) => Number.isSafeInteger(value) && value > 0;
const isText = (value, most) => typeof value === 'string' && value.trim() !== '' && value.length <= most;

/** The messages in a list that has the right signature, the newest first. One that isn't as expected is left out, because it must never be in the way of an update. */
export function readNews(value, now = Date.now()) {
  return (Array.isArray(value) ? value : [])
    .filter((one) => isTime(one?.id) && isTime(one.until) && one.until > now && isText(one.title, NEWS_LIMITS.title) && isText(one.text, NEWS_LIMITS.text))
    .map(({ id, kind, title, text, until }) => ({ id, kind: KINDS.includes(kind) ? kind : 'news', title, text, until }))
    .sort((a, b) => b.id - a.id).slice(0, NEWS_LIMITS.count);
}

/**
 * What someone has seen, in their account: { version, message }. `version`: up to which one they know what's new. Null is
 * for accounts from before 1.0.1. `message`: the last one they've read. Null means that they are new here, so whatever was
 * sent before the first look isn't for them.
 */
export const newcomer = (version) => ({ version, message: null });
export const readSeen = (value) => ({ version: typeof value?.version === 'string' ? value.version : null, message: value?.message === null || isTime(value?.message) ? value.message : 0 });
