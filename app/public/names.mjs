import { nameKey } from '/shared/text.mjs';

/** Names may repeat on a server, usernames can't. Where a name repeats, the page shows the username with it. */

export const fullName = ({ name, username }) => (username ? `${name} (@${username})` : name);

/** Someone's ID on a server. In two halves it's easier to read and to remember. */
export const showNumber = (number) => `${String(number).slice(0, 3)} ${String(number).slice(3)}`;

/** Someone's roles on a server, the most important one first. */
export const rolesOf = (server, { roles = [] }) => server.roles?.filter(({ id }) => roles.includes(id)) ?? [];
/** The colour that a role gives to someone's name, or null. */
export const roleColor = (server, person) => rolesOf(server, person).find(({ color }) => color)?.color ?? null;

const counted = new WeakMap(); // server -> how many people have a name. Every change brings a new server object.

/** Whether someone else on the server has this name, or one that looks the same. People who left count too. */
export function sharesName(server, { name }) {
  let counts = counted.get(server);
  if (!counts) {
    counted.set(server, counts = new Map());
    for (const person of [...server.members, ...server.former]) counts.set(nameKey(person.name), (counts.get(nameKey(person.name)) ?? 0) + 1);
  }
  return counts.get(nameKey(name)) > 1;
}
