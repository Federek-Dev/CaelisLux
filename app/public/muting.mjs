import { ask } from './api.mjs';
import { clock, say } from './dom.mjs';

/** Servers that stay quiet: no sound for their messages, and they don't count in the taskbar and in notifications. */

const HOUR = 60 * 60 * 1000;
/** How long, with null for good. */
export const MUTES = [['For 1 hour', HOUR], ['For 8 hours', 8 * HOUR], ['Until I unmute it', null]];

/** `muted` of a server is a time, true for good, or null. */
export const isMuted = ({ muted }) => muted === true || muted > Date.now();
export const describeMute = ({ muted }) => (muted === true ? 'Muted' : `Muted until ${clock(muted)}`);

export async function mute(server, duration) {
  const until = duration === null ? true : Date.now() + duration;
  await ask('server/mute', { server: server.id, until });
  say(`“${server.name}” is muted${until === true ? '' : ` until ${clock(until)}`}.`);
}
export async function unmute(server) {
  await ask('server/mute', { server: server.id, until: null });
  say(`“${server.name}” isn’t muted any more.`);
}
