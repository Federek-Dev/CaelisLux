/**
 * Versions such as 0.24.1. The third number is for changes that need only one side, so an app and a server that differ just
 * there have everything in common. If the first or the second number differs, the older one lacks something.
 * 1.0.0-pre.1 and 1.0.0-pre.2 are pre-releases of 1.0.0. They come before it, and each one may have something new for both sides.
 * 1.0.0-pre.2.1 is a small change to the second one that only one side needs, like the third number of a finished version.
 */
const VERSION = /^(?:0|[1-9]\d{0,3})(?:\.(?:0|[1-9]\d{0,3})){2}(?:-pre\.[1-9]\d{0,2}(?:\.[1-9]\d{0,2})?)?$/;

/** What someone else says is their version, or null when it isn't one. */
export const cleanVersion = (value) => (typeof value === 'string' && VERSION.test(value) ? value : null);

/** Its three numbers and the two of the pre-release. A finished version comes after all of its pre-releases. */
function numbersOf(version) {
  const [numbers, pre = 'Infinity'] = version.split('-pre.');
  const [one, small = 0] = pre.split('.');
  return [...numbers.split('.'), one, small].map(Number);
}

/** Whether `version` came after `than`. False when one isn't known. */
export function isNewer(version, than) {
  if (!cleanVersion(version) || !cleanVersion(than)) return false;
  const [ours, theirs] = [version, than].map(numbersOf);
  const at = ours.findIndex((number, index) => number !== theirs[index]);
  return at >= 0 && ours[at] > theirs[at];
}

/** How `mine` compares to `other`: 'same', 'close' (only the number for small changes differs), 'older' or 'newer'. Null when one isn't known. */
export function compareVersions(mine, other) {
  if (!cleanVersion(mine) || !cleanVersion(other)) return null;
  if (mine === other) return 'same';
  const [ours, theirs] = [mine, other].map(numbersOf);
  const at = ours.findIndex((number, index) => number !== theirs[index]);
  return at === 4 || (at === 2 && [ours, theirs].every(([, , , pre]) => pre === Infinity)) ? 'close' : ours[at] < theirs[at] ? 'older' : 'newer';
}
