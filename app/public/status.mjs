/** The status that people choose, and how it looks: a dot, a crescent for "be right back", and a bar for "do not disturb". */

const LABELS = { online: 'Online', away: 'Be right back', busy: 'Do not disturb', offline: 'Offline', unknown: 'Status unknown' };

/** What to show for someone: 'online', 'away', 'busy' or 'offline', or 'unknown' for a friend while you look offline. */
const shown = ({ online, status }) => (online ? status ?? 'online' : isUnseen({ status }) ? 'unknown' : 'offline');
/** Whoever looks offline can't see their friends either, see friends.mjs. */
export const isUnseen = ({ status }) => status === 'unknown';
export const UNSEEN = 'You look offline, so you can’t see which friends are online.';
export const statusText = (person) => LABELS[shown(person)];

/** Marks a line in a list, so that the face in it gets the right dot. */
export function markStatus(node, person) {
  node.classList.toggle('online', person.online);
  node.classList.toggle('offline', !person.online);
  node.dataset.status = shown(person);
}

/** What you can choose, with what it does. `hidden` is only for yourself: the others see "Offline". */
export const CHOICES = [
  ['online', 'Online', 'Others see that you’re here.'],
  ['away', 'Be right back', 'Others see that you’re away for a moment. It ends when you start CaelisLux again.'],
  ['busy', 'Do not disturb', 'Messages and calls stay silent, without notifications. Others see that you don’t want to be disturbed.'],
  ['hidden', 'Look offline', 'Everyone sees you as offline, but they still notice when you write. With friends, messages go through mailboxes, and you can’t see who’s online. The host of a server could find out.'],
];
/** Your own status, as the corner at the bottom left says it. */
export const ownStatus = (status) => (status === 'hidden' ? { online: false, text: 'You look offline' } : { online: true, status, text: LABELS[status] });
