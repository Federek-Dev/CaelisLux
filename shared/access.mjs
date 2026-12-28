/**
 * What people can do in a channel. The server decides with these rules, and the page explains them.
 *
 * Rules are { everyone: { yes, no }, roles: [{ role, yes, no }] }, with lists of permissions. What is in neither of the
 * two is open: then something else decides. A channel has rules, and so has its category. The channel counts first. There,
 * one role that allows something is enough, then comes a role's no, and then what is set for everyone. If all that is
 * open, the category is asked in the same way, and at last the rules for the whole server. There, a role has no no, and
 * for everyone nothing is open. Such a list of rules, the ones that count first at the front, is called `levels` here.
 *
 * The owner, the admins, and people with a role that `manages` channels can always do everything.
 * A role can also make its people admins, see ADMIN.
 *
 * What people can do with other people has nothing to do with channels. That's the `powers` of a role, further below.
 */

/**
 * see: the channel and everything in it, and listening in a voice channel. write: also change and answer. files: send some.
 * moderate: delete what others wrote. speak: talk in a voice channel (since 0.25.0). share: also show their screen there
 * (since 0.26.0).
 */
export const PERMISSIONS = Object.freeze(['see', 'write', 'files', 'moderate', 'speak', 'share']);
/**
 * What a role can allow besides, always for the whole server (since 0.23.0). invite: make links. kick: remove someone, who
 * can come back with a link. ban: keep someone out, and lift bans. mute: in voice channels, mute someone for everyone,
 * disconnect them (since 0.25.0), or stop their screen (since 0.26.0). The owner and admins have all of them.
 */
export const POWERS = Object.freeze(['invite', 'kick', 'ban', 'mute']);
/** The other word that a role can have in its `powers` (since 0.24.0): its people are admins. Only the owner decides that. */
export const ADMIN = 'admin';
/** Whether a role makes its people admins, so that they can do everything. */
export const givesAll = ({ powers = [] }) => powers.includes(ADMIN);
/** Those that can be switched on for everyone. With the others, everyone could remove everyone. */
export const OPEN_POWERS = Object.freeze(['invite']);
/**
 * Whether someone with these roles helps to run the server. Then nobody can kick or ban them because of a role. Only the
 * owner and admins can. The app uses that too, so that it doesn't offer what the server refuses.
 */
export const helpsRun = (roles) => roles.some(({ manages, powers = [] }) => manages || powers.some((what) => !OPEN_POWERS.includes(what)));

/** What everyone can do on a new server, and on one from before 0.22.0, which has no rules for the whole server. */
export const USUAL = Object.freeze(['see', 'write', 'files', 'speak', 'share']);
/** Rules that leave everything open. */
export const NOTHING = Object.freeze({ everyone: Object.freeze({ yes: Object.freeze([]), no: Object.freeze([]) }), roles: Object.freeze([]) });

const WORD = /^[a-z]{1,20}$/;
const isId = (value) => Number.isSafeInteger(value) && value > 0;
/** Whether this can be a list of permissions. A newer server may have some that nobody knows here. */
export const areWords = (list) => Array.isArray(list) && list.length <= 20 && list.every((word) => typeof word === 'string' && WORD.test(word));
const isSetting = (one) => areWords(one?.yes) && areWords(one.no) && !one.yes.some((word) => one.no.includes(word));
const rank = (word) => (PERMISSIONS.includes(word) ? PERMISSIONS.indexOf(word) : PERMISSIONS.length);
const inOrder = (words) => [...new Set(words)].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));

/**
 * Tidies up rules that came from outside, so that the same rules always look the same. Gives undefined when they aren't
 * rules. Permissions that nobody knows here stay in them: a newer server may have more. The server itself checks for that.
 */
export function readRules(value) {
  if (!isSetting(value?.everyone) || !Array.isArray(value.roles) || value.roles.length > 200) return undefined;
  if (!value.roles.every((one) => isId(one?.role) && isSetting(one))) return undefined;
  if (new Set(value.roles.map(({ role }) => role)).size !== value.roles.length) return undefined;
  const tidy = ({ yes, no }) => ({ yes: inOrder(yes), no: inOrder(no) });
  return { everyone: tidy(value.everyone), roles: value.roles.filter(({ yes, no }) => yes.length + no.length).map((one) => ({ role: one.role, ...tidy(one) })).sort((a, b) => a.role - b.role) };
}

/** The rules that count for a channel, or for a category without a channel (null). `everywhere`: those for the whole server. */
export const levelsOf = (channel, category = null, everywhere = null) => [channel?.rules, category?.rules, everywhere].filter(Boolean);
/** The setting for everyone on the whole server, from the list of what they can do. The rest is a no. */
export const forEveryone = (can) => ({ yes: inOrder(can), no: PERMISSIONS.filter((what) => !can.includes(what)) });

/** What one level says about someone with these roles: { setting: 'yes' or 'no', by: a role or null for everyone }, or null when it's open there. */
function askLevel(rules, roles, what) {
  for (const setting of ['yes', 'no']) {
    const one = rules.roles.find((entry) => roles.includes(entry.role) && entry[setting].includes(what));
    if (one) return { setting, by: one.role };
  }
  const setting = ['yes', 'no'].find((name) => rules.everyone[name].includes(what));
  return setting ? { setting, by: null } : null;
}
/** Who decides whether someone with these roles can do something: { setting, by, level }. `level` is null when nobody has set anything. */
export function decide(levels, roles, what) {
  for (const [level, rules] of levels.entries()) {
    const found = askLevel(rules, roles, what);
    if (found) return { ...found, level };
  }
  return { setting: USUAL.includes(what) ? 'yes' : 'no', by: null, level: null };
}
/** Whether not everyone can see it. */
export const isPrivate = (levels) => decide(levels, [], 'see').setting === 'no';

const EVERYTHING = Object.freeze({ see: true, write: true, files: true, moderate: true, speak: true, share: true });
/** What someone with these roles can do. */
export function accessTo(levels, { manages = false, roles = [] } = {}) {
  if (manages) return EVERYTHING;
  const can = (what) => decide(levels, roles, what).setting === 'yes';
  const see = can('see');
  const write = see && can('write');
  const speak = see && can('speak');
  return Object.freeze({ see, write, files: write && can('files'), moderate: see && can('moderate'), speak, share: speak && can('share') });
}

/** Whether new rules can let someone in whom the old ones kept out. Both are levels. */
export function letsMoreIn(before, after) {
  // Two roles are enough to find someone: one that kept them out, and one that lets them in.
  const ids = [...new Set([...before, ...after].flatMap(({ roles }) => roles.map(({ role }) => role)))];
  const people = [[], ...ids.map((id) => [id]), ...ids.flatMap((id, index) => ids.slice(index + 1).map((other) => [id, other]))];
  return people.some((roles) => accessTo(after, { roles }).see && !accessTo(before, { roles }).see);
}

/** What is set for a role, or for everyone (null): 'yes', 'no', or null when it's open. */
export function settingOf(rules, role, what) {
  const own = role === null ? rules.everyone : rules.roles.find((one) => one.role === role);
  return own?.yes.includes(what) ? 'yes' : own?.no.includes(what) ? 'no' : null;
}
/** Gives new rules with one setting changed. */
export function withSetting(rules, role, what, setting) {
  const own = (role === null ? rules.everyone : rules.roles.find((one) => one.role === role)) ?? { yes: [], no: [] };
  const next = Object.fromEntries(['yes', 'no'].map((name) => [name, [...own[name].filter((word) => word !== what), ...name === setting ? [what] : []]]));
  return readRules(role === null ? { ...rules, everyone: next } : { ...rules, roles: [...rules.roles.filter((one) => one !== own), { role, ...next }] });
}
/** Gives new rules without a role that is gone. */
export const withoutRole = (rules, role) => ({ ...rules, roles: rules.roles.filter((one) => one.role !== role) });

/**
 * Puts the rules of a channel and its category into one, for a channel that loses its category. Nobody can do more than
 * before. Where a no in the channel and a yes in the category are for different roles, one level can't say both, and
 * someone may have both roles. So the no stays, and the yes goes.
 */
export function mergeRules(channel, category) {
  let merged = channel;
  for (const what of PERMISSIONS) {
    if (settingOf(channel, null, what)) continue; // the category isn't asked at all
    const forbids = channel.roles.some(({ no }) => no.includes(what));
    for (const { role } of category.roles) {
      const setting = settingOf(category, role, what);
      if (setting && !settingOf(channel, role, what) && !(setting === 'yes' && forbids)) merged = withSetting(merged, role, what, setting);
    }
    merged = withSetting(merged, null, what, settingOf(category, null, what));
  }
  return merged;
}
