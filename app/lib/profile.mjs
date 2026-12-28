import { createHash } from 'node:crypto';
import { inspectPicture } from '../../node/media.mjs';
import { PICTURE_LIMITS } from '../../shared/files.mjs';
import { RefusedError } from '../../shared/protocol.mjs';
import { DESIGNS, cleanBio, cleanColor, cleanName, cleanUsername } from '../../shared/text.mjs';
import { withoutHiddenData } from './files.mjs';

export const hashOf = (bytes) => createHash('sha256').update(bytes).digest('hex');
const PICTURES = ['avatar', 'banner'];

/**
 * Your profile. It is kept in your account file, and every server you join gets a copy. `data` is what the account
 * file holds: { name, username, bio, color, design, avatar, banner }, the two pictures in Base64.
 */
export function createProfile(data) {
  const pictures = new Map(); // 'avatar' and 'banner' -> { id, bytes }
  const drafts = new Map(); // pictures that were chosen but not saved yet

  /** The checks of the server, so a mistake shows before anything is sent. */
  function check(part, bytes) {
    if (inspectPicture(bytes, PICTURE_LIMITS[part]) === null) throw new RefusedError('picture-not-allowed');
    return { id: hashOf(bytes), bytes };
  }
  for (const part of PICTURES) {
    if (typeof data[part] !== 'string') continue;
    // A damaged picture is left out. The rest of the profile still works.
    try { pictures.set(part, check(part, Buffer.from(data[part], 'base64'))); } catch { data[part] = null; }
  }

  const profile = {
    /** Empty until you choose one, which happens at the latest when you join your first server. */
    get name() { return cleanName(data.name) ?? ''; },
    /** Every server you join gets it and keeps it for good. Null until you choose one. */
    get username() { return cleanUsername(data.username); },
    get bio() { return cleanBio(data.bio) ?? ''; },
    get color() { return cleanColor(data.color); },
    get design() { return DESIGNS.includes(data.design) ? data.design : null; },
    get avatar() { return pictures.get('avatar')?.id ?? null; },
    get banner() { return pictures.get('banner')?.id ?? null; },
    /** What the page shows. */
    snapshot: () => ({ name: profile.name, username: profile.username, bio: profile.bio, color: profile.color, design: profile.design, avatar: profile.avatar, banner: profile.banner }),
    bytes: (id) => [...pictures.values(), ...drafts.values()].find((picture) => picture.id === id)?.bytes ?? null,
    /** Takes a new picture. It counts only once change() names it. */
    draft(part, bytes) {
      if (!PICTURES.includes(part)) throw new RefusedError('not-understood');
      const picture = check(part, withoutHiddenData(bytes, 'picture'));
      drafts.set(part, picture);
      return picture.id;
    },
    /** Changes what is given. The caller saves the account file. */
    change(wish) {
      const next = {};
      if (wish.name !== undefined) next.name = cleanName(wish.name) ?? (() => { throw new RefusedError('name-not-allowed'); })();
      if (wish.username !== undefined) next.username = cleanUsername(wish.username) ?? (() => { throw new RefusedError('username-not-allowed'); })();
      if (wish.bio !== undefined) next.bio = cleanBio(wish.bio) ?? (() => { throw new RefusedError('bio-not-allowed'); })();
      if (wish.color !== undefined) next.color = cleanColor(wish.color);
      if (wish.design !== undefined) next.design = DESIGNS.includes(wish.design) ? wish.design : null;
      for (const part of PICTURES) {
        if (wish[part] === undefined || wish[part] === profile[part]) continue;
        const picture = wish[part] === null ? null : drafts.get(part);
        if (picture === undefined || (picture && picture.id !== wish[part])) throw new RefusedError('picture-not-allowed');
        if (picture) pictures.set(part, picture);
        else pictures.delete(part);
        next[part] = picture ? picture.bytes.toString('base64') : null;
      }
      for (const part of PICTURES) if (wish[part] !== undefined) drafts.delete(part);
      Object.assign(data, next);
    },
  };
  return profile;
}
