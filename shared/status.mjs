/** What people choose for the others to see. `hidden` looks offline to them, although everything goes on as usual. */
export const STATUSES = Object.freeze(['online', 'away', 'busy', 'hidden']);

export const isStatus = (value) => STATUSES.includes(value);

/** The status of someone who is there, from a value that could be anything. */
export const readStatus = (value) => (['away', 'busy'].includes(value) ? value : 'online');
