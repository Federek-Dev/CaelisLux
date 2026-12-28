/** Limits that protect a host's machine from people (or broken programs) that send too much. */

/** Lets through a burst, then a steady rate per second. */
export class Allowance {
  #left;
  #at;
  constructor(burst, perSecond, now = Date.now) {
    Object.assign(this, { burst, perSecond, now });
    this.#left = burst;
    this.#at = now();
  }
  #refill() {
    const time = this.now();
    this.#left = Math.min(this.burst, this.#left + Math.max(0, time - this.#at) / 1000 * this.perSecond);
    this.#at = time;
  }
  take(amount = 1) {
    this.#refill();
    if (this.#left < amount) return false;
    this.#left -= amount;
    return true;
  }
  get full() {
    this.#refill();
    return this.#left >= this.burst;
  }
}

/** One allowance per key (an address, a member). Forgets the ones that are full again. */
export class Allowances {
  #map = new Map();
  constructor(burst, perSecond, now = Date.now) { Object.assign(this, { burst, perSecond, now }); }
  take(key, amount = 1) {
    if (this.#map.size > 1000) for (const [other, allowance] of this.#map) if (allowance.full) this.#map.delete(other);
    let allowance = this.#map.get(key);
    if (!allowance) this.#map.set(key, allowance = new Allowance(this.burst, this.perSecond, this.now));
    return allowance.take(amount);
  }
}

/** Counts what is open at the same time per key. */
export class Counter {
  #map = new Map();
  constructor(limit) { this.limit = limit; }
  add(key) {
    const count = this.#map.get(key) ?? 0;
    if (count >= this.limit) return false;
    this.#map.set(key, count + 1);
    return true;
  }
  remove(key) {
    const count = this.#map.get(key) ?? 0;
    if (count > 1) this.#map.set(key, count - 1);
    else this.#map.delete(key);
  }
}

/** One person usually has a whole /64 of IPv6 addresses, so those count together. */
export function addressKey(address = '') {
  const text = address.replace(/^::ffff:(?=\d+\.)/i, '').replace(/%.*$/, '');
  if (!text.includes(':')) return text;
  const [head, tail] = text.split('::');
  const start = head ? head.split(':') : [];
  const end = tail ? tail.split(':') : [];
  const groups = tail === undefined ? start : [...start, ...Array(Math.max(0, 8 - start.length - end.length)).fill('0'), ...end];
  return groups.slice(0, 4).map((group) => group.toLowerCase().replace(/^0+(?=.)/, '')).join(':');
}
