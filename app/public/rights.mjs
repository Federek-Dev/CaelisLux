import { helpsRun } from '/shared/access.mjs';
import { rolesOf } from './names.mjs';

/**
 * What you can do with other people on a server, so that the page only offers what works. The server checks it again.
 * What you can do in channels comes with the channels.
 */

const RANK = { owner: 2, admin: 1 };
const find = (server, id) => server.members.find((member) => member.id === id);
const rank = (server, id) => RANK[find(server, id)?.role] ?? 0;

/** Whether it's in the list on the left. One that is only for calls has nothing to look at: it's in the settings, and stays quiet. */
export const isListed = (server) => !server.only;

/** Whether the server is yours. Only then you decide who is an admin. */
export const isOwner = (server) => rank(server, server.you) === 2;
/** Whether you run a server, as its owner or as an admin, also while it's offline. */
export const runs = (server) => rank(server, server.you) > 0;
/** The same, but only while it's online: before that, you can't do anything about it. */
export const isAdmin = (server) => server.state === 'online' && rank(server, server.you) > 0;
/** Whether you may `invite`, `kick` or `ban`: as the owner or an admin, or since 0.23.0 because of a role. */
export const may = (server, what) => isAdmin(server) || (server.state === 'online' && Boolean(server.powers?.yours.includes(what)));
/** Whether that also counts for this member. The owner is above the admins, and they are above everyone else. */
export function outranks(server, member) {
  if (server.state !== 'online' || member.id === server.you || !find(server, server.you)) return false;
  const [mine, theirs] = [rank(server, server.you), RANK[member.role] ?? 0];
  return mine > theirs || (mine === 0 && theirs === 0 && !helpsRun(rolesOf(server, member)));
}
