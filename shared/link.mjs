import { fromBase64Url, toBase64Url, utf8 } from './crypto.mjs';
import { ONLY_CALLS } from './protocol.mjs';
import { cleanServerName } from './text.mjs';

/**
 * Invite links: caelislux://join/<code>/<about>. The code holds
 *  - the server's ID (a hash of its public key), so the app knows it reached the right server,
 *  - the addresses where the server can be reached, tried in turn,
 *  - the invite code itself, which the server checks.
 *
 * The second part is there since 0.28.0. It's what the card in a chat shows, see app/public/invites.mjs: the server's name,
 * its kind, and until when the link works. **All of that is only what the link says.** Without it, or when it's broken, the link
 * works as well, and older versions stop reading before it.
 */

const LINK = /caelislux:\/\/join\/([A-Za-z0-9_-]{40,2400})(?![A-Za-z0-9_-])(?:\/([A-Za-z0-9_-]{4,600}))?/;
export const DEFAULT_PORT = 47480;
export const MAX_ADDRESSES = 8;

export class LinkError extends Error {}

function isIPv4(host) {
  const parts = host.split('.');
  return parts.length === 4 && parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

function isHostName(host) {
  // The last part may not be a number: "1.2.3" or "10.0.0.999" is a mistyped IP address, not a name.
  return host.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host);
}

function isIPv6(host) {
  if (!/^[0-9a-f:.]{2,45}$/.test(host) || !host.includes(':')) return false;
  try { return new URL(`http://[${host}]/`).hostname.length > 2; } catch { return false; }
}

/** "host:port", "[ipv6]:port", or a host alone (the usual port). Returns { host, port, text } or null. */
export function parseAddress(value) {
  if (typeof value !== 'string' || value.length > 270) return null;
  const match = /^(?:\[([^\]]+)\]|([^:[\]]+))(?::(\d{1,5}))?$/.exec(value.trim().toLowerCase());
  if (!match) return null;
  const host = match[1] ?? match[2];
  const port = match[3] === undefined ? DEFAULT_PORT : Number(match[3]);
  if (port < 1 || port > 65535) return null;
  if (match[1] !== undefined ? !isIPv6(host) : !isIPv4(host) && !isHostName(host)) return null;
  return { host, port, text: match[1] !== undefined ? `[${host}]:${port}` : `${host}:${port}` };
}

/** Whether an address can be reached over the Internet, as far as it tells: not one of a home network or this computer. */
export function isOutside(address) {
  const { host } = parseAddress(address) ?? {};
  if (!host) return false;
  if (isIPv4(host)) {
    const [a, b] = host.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168));
  }
  if (host.includes(':')) return /^[23][0-9a-f]{3}:/.test(new URL(`http://[${host}]/`).hostname.slice(1));
  return host.includes('.') && !/\.(?:local|localhost|lan|home|internal|intranet|arpa|test|invalid)$/.test(host);
}

/** `about` is { name, only, expires }, see readAbout(). */
export function makeInviteLink({ serverId, addresses, code, about = null }) {
  const clean = addresses.map((address) => parseAddress(address)?.text);
  if (!clean.length || clean.length > MAX_ADDRESSES || clean.includes(undefined)) throw new LinkError('An invite link needs one to eight valid addresses.');
  if (!fromBase64Url(serverId, 32) || !fromBase64Url(code, 16)) throw new LinkError('This invite can’t be turned into a link.');
  const more = about && `/${pack([about.name, about.only ?? null, about.expires ? Math.floor(about.expires / 1000) : null])}`;
  return `caelislux://join/${pack([1, serverId, clean, code])}${more ?? ''}`;
}

const pack = (value) => toBase64Url(utf8(JSON.stringify(value)));
function unpack(text) {
  const bytes = text === undefined ? null : fromBase64Url(text);
  try { return bytes && JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return null; }
}
const decode = (text) => unpack(LINK.exec(text)?.[1]);
/** What a link says about its server: { name, only, expires }, or null. `only` is ONLY_CALLS or null, see protocol.mjs, and `expires` a time or null. */
function readAbout(text) {
  const about = unpack(LINK.exec(text)?.[2]);
  const name = Array.isArray(about) && cleanServerName(about[0]);
  return name ? { name, only: about[1] === ONLY_CALLS ? ONLY_CALLS : null, expires: Number.isSafeInteger(about[2]) && about[2] > 0 && about[2] < 1e11 ? about[2] * 1000 : null } : null;
}

/** Finds the invite link in what someone pasted: with text around it, or broken into lines by a mail program. */
export function parseInviteLink(value) {
  const broken = new LinkError('This isn’t a complete CaelisLux invite link. Copy the whole link and paste it again.');
  if (typeof value !== 'string' || value.length > 8000) throw broken;
  // Together again if a mail program has broken it into lines. The rest of such a text can stick to it, but then it isn't readable.
  const whole = value.replace(/\s+/g, '');
  const data = decode(value) ?? decode(whole);
  if (!Array.isArray(data) || !Number.isSafeInteger(data[0])) throw broken;
  if (data[0] !== 1) throw new LinkError('This invite link was made by a newer version. Update CaelisLux to use it.');
  const [, serverId, addresses, code] = data;
  if (data.length !== 4 || !fromBase64Url(serverId, 32) || !fromBase64Url(code, 16) || !Array.isArray(addresses) ||
      !addresses.length || addresses.length > MAX_ADDRESSES) throw broken;
  const clean = addresses.map((address) => parseAddress(address)?.text);
  if (clean.includes(undefined)) throw broken;
  return { serverId, addresses: [...new Set(clean)], code, about: readAbout(value) ?? readAbout(whole) };
}

/** The complete invite links in a text, in their order: [{ index, link, invite }]. */
export function findInvites(text) {
  const found = [];
  for (const { 0: link, index } of text.matchAll(new RegExp(LINK, 'g'))) {
    try { found.push({ index, link, invite: parseInviteLink(link) }); } catch { /* It stays a text. */ }
  }
  return found;
}
