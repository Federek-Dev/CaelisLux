/**
 * The order of channels and categories, as [{ category, channels }]. The first group holds the channels without a category
 * and is always there. Every function gives a new order and leaves the old one as it is.
 */

export function groupsOf({ channels, categories }) {
  const groups = [{ category: null, channels: [] }, ...categories.map((category) => ({ category, channels: [] }))];
  for (const channel of channels) (groups.find(({ category }) => category?.id === channel.category) ?? groups[0]).channels.push(channel);
  return groups;
}

/** What the server is asked for. */
export const orderOf = (groups) => groups.map(({ category, channels }) => ({ category: category?.id ?? null, channels: channels.map(({ id }) => id) }));
export const sameOrder = (a, b) => JSON.stringify(orderOf(a)) === JSON.stringify(orderOf(b));

const numberOf = (groups, categoryId) => groups.findIndex(({ category }) => (category?.id ?? null) === categoryId);

/** Puts a channel into a category (null: none), in front of the one with this place there. */
export function putChannel(groups, id, categoryId, place) {
  const channel = groups.flatMap(({ channels }) => channels).find((one) => one.id === id);
  const target = numberOf(groups, categoryId);
  return groups.map(({ category, channels }, index) => {
    const before = channels.findIndex((one) => one.id === id);
    const rest = channels.filter((one) => one.id !== id);
    if (index === target) rest.splice(before >= 0 && before < place ? place - 1 : place, 0, channel);
    return { category, channels: rest };
  });
}

/** Puts a category, with its channels, in front of the group with this place. The first group stays the first. */
export function putCategory(groups, id, place) {
  const from = numberOf(groups, id);
  const rest = groups.filter((_, index) => index !== from);
  rest.splice(Math.max(1, from < place ? place - 1 : place), 0, groups[from]);
  return rest;
}

/** One step up (-1) or down (1), or null at the end. A channel moves on into the next category. */
export function stepChannel(groups, id, step) {
  const at = groups.findIndex(({ channels }) => channels.some((one) => one.id === id));
  const place = groups[at].channels.findIndex((one) => one.id === id);
  const next = place + step;
  if (next >= 0 && next < groups[at].channels.length) return putChannel(groups, id, groups[at].category?.id ?? null, step < 0 ? next : next + 1);
  const other = groups[at + step];
  return other ? putChannel(groups, id, other.category?.id ?? null, step < 0 ? other.channels.length : 0) : null;
}
export function stepCategory(groups, id, step) {
  const at = numberOf(groups, id);
  return at + step < 1 || at + step >= groups.length ? null : putCategory(groups, id, step < 0 ? at - 1 : at + 2);
}
