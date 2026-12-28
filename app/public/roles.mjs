import { givesAll } from '/shared/access.mjs';
import { el } from './dom.mjs';
import { isOwner } from './rights.mjs';

/** Words and small parts for roles that several windows need. The windows themselves are in roles-panel.mjs. */

/** What each permission is called. */
export const WORDS = {
  see: ['See the channel', 'With everything that was written there'],
  write: ['Write messages', 'And change their own'],
  files: ['Send pictures and files', 'Only if they can write'],
  moderate: ['Delete others’ messages', 'Everyone can delete their own'],
  speak: ['Talk in voice channels', 'Without this, they can still listen'],
  share: ['Share their screen', 'In voice channels where they can talk'],
};

/** What people can do with others, for a role or for everyone: "User moderation". */
export const PEOPLE = {
  invite: ['Invite people', 'With links they make, up to five at a time'],
  kick: ['Kick members', 'Whoever is kicked can come back with a new link'],
  ban: ['Ban members', 'And lift bans again'],
  mute: ['Mute in voice channels', 'For everyone, stop screens and disconnect people'],
};

/** What a role allows besides, in a few words. */
export function describePowers({ manages, powers = [] }) {
  if (givesAll({ powers })) return ' · administrators';
  const words = [manages && 'manage channels', ...[['invite', 'invite'], ['kick', 'kick'], ['ban', 'ban'], ['mute', 'mute']].map(([what, word]) => powers.includes(what) && word)].filter(Boolean);
  const people = words.at(-1) !== 'manage channels' && words.length ? ' people' : '';
  return words.length ? ` · can ${words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words[0]}${people}` : '';
}

/** The coloured dot of a role. */
export function dot(role) {
  const node = el('span', 'role-dot');
  if (role.color) node.style.backgroundColor = role.color;
  return node;
}

/** Whether its people can do everything in all channels, so that there is nothing to choose for a channel. */
export const runsChannels = (role) => role.manages || givesAll(role);

/** Whether you can change the roles of a member: as an admin yours and those of members. */
export function canGive(server, member) {
  const role = server.members.find(({ id }) => id === server.you)?.role;
  return server.state === 'online' && server.arranges && (role === 'owner' || (role === 'admin' && (member.role === 'member' || member.id === server.you)));
}

/** Whether you can also give them this role, or take it away. Only the owner makes admins. */
export const canGiveRole = (server, member, role) => canGive(server, member) && (!givesAll(role) || isOwner(server));
