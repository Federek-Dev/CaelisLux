import { fromBase64Url } from '../../shared/crypto.mjs';
import { cleanName } from '../../shared/text.mjs';
import { keyOfAddress } from './friends/keys.mjs';

/**
 * The people you've blocked, in `account.blocked`. Only this device knows them, SECURITY.md describes what that means.
 *
 * Someone has a Tor `address` if you were friends, and `places`, the servers where you know them from: { server, member }.
 * A server gives everyone other keys, so one person can't be recognised on another server. Places stay when you leave a
 * server, because its members keep their numbers.
 */

const MOST = 1000;
const isId = (id) => Number.isSafeInteger(id) && id > 0;
const isPlace = (place) => Boolean(fromBase64Url(place?.server, 32)) && isId(place.member);
const same = (a) => (b) => a.server === b.server && a.member === b.member;

export class BlockError extends Error {}

/** Leaves out what can't be right, so a damaged entry doesn't stop the app. */
export function readBlocks(list) {
  const ids = new Set();
  return (Array.isArray(list) ? list : []).filter((entry) => isId(entry?.id) && !ids.has(entry.id) && ids.add(entry.id)).map((entry) => ({ ...entry, name: cleanName(entry.name) ?? 'Someone',
    at: Number.isFinite(entry.at) ? entry.at : 0, address: keyOfAddress(entry.address) ? entry.address : null, places: (Array.isArray(entry.places) ? entry.places : []).filter(isPlace).map(({ server, member }) => ({ server, member })) }))
    .filter(({ address, places }) => address || places.length);
}

export function createBlocks({ account, save, onChange = () => {} }) {
  account.blocked = readBlocks(account.blocked);

  /** Changes the list, and does `work` with it, which saves both. If that fails, nothing has changed. */
  async function change(list, work) {
    const before = account.blocked;
    account.blocked = list;
    try { await work(); } catch (error) {
      account.blocked = before;
      throw error;
    }
    onChange(account.blocked);
  }

  return {
    /** For the page. It doesn't need the addresses, only whether you were friends. */
    list: () => account.blocked.map(({ id, name, at, address, places }) => ({ id, name, at, friend: Boolean(address), places })),
    byAddress: (address) => account.blocked.find((entry) => entry.address === address) ?? null,
    has: (server, member) => account.blocked.some(({ places }) => places.some(same({ server, member }))),
    /** Whether there is anyone on this server. */
    any: (server) => account.blocked.some(({ places }) => places.some((place) => place.server === server)),
    /** `work` is what has to happen with it, such as ending a friendship. It has to save the account. */
    async add({ name, address = null, places = [] }, work = save) {
      const known = account.blocked.filter((entry) => (address && entry.address === address) || entry.places.some((place) => places.some(same(place))));
      const others = account.blocked.filter((entry) => !known.includes(entry));
      if (others.length >= MOST) throw new BlockError(`You can block up to ${MOST} people.`);
      const all = [...known.flatMap((entry) => entry.places), ...places].filter(isPlace);
      const id = 1 + Math.max(0, ...account.blocked.map((entry) => entry.id));
      await change([...others, { id, name: cleanName(name) ?? 'Someone', at: Date.now(), address: address ?? known.find((entry) => entry.address)?.address ?? null,
        places: all.filter((place, index) => all.findIndex(same(place)) === index).map(({ server, member }) => ({ server, member })) }], work);
    },
    async remove(id) {
      if (account.blocked.some((entry) => entry.id === id)) await change(account.blocked.filter((entry) => entry.id !== id), save);
    },
  };
}
