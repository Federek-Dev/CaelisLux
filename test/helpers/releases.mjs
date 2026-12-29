import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { LIST_NAME, RELEASES, SIGNED_AS, setupName } from '../../app/lib/updates.mjs';

/** A stand-in for the releases on GitHub, with a key of its own. Like there, files are at another address. */
export function fakeReleases({ app = '1.2.4', server = app, setup = Buffer.from('a new setup file'), hops = 1, news = null } = {}) {
  const pair = generateKeyPairSync('ed25519');
  const key = pair.publicKey.export({ format: 'jwk' }).x;
  const signed = (list, privateKey = pair.privateKey, context = SIGNED_AS) => {
    const text = typeof list === 'string' ? list : JSON.stringify(list);
    return Buffer.from(JSON.stringify({ list: text, signature: sign(null, Buffer.from(context + text), privateKey).toString('base64url') }));
  };
  const makeList = (more = {}) => ({ app: { version: app, size: setup.length, sha256: createHash('sha256').update(setup).digest('hex'), ...more }, server: { version: server }, ...news && { news } });
  const files = new Map([[`${RELEASES}/latest/download/${LIST_NAME}`, signed(makeList())], [`${RELEASES}/download/v${app}/${setupName(app)}`, setup]]);
  const asked = [];
  const fetchFn = async (url, { redirect, signal }) => {
    asked.push(String(url));
    signal.throwIfAborted();
    if (redirect !== 'manual') throw new Error('It has to look at every address itself.');
    const [address, hop = 0] = String(url).startsWith(RELEASES) ? [String(url)] : [Buffer.from(url.pathname.split('/')[2], 'base64url').toString(), Number(url.pathname.split('/')[1])];
    const file = files.get(address);
    if (!file) return new Response('Not Found', { status: 404 });
    if (file instanceof Response || typeof file === 'function') return typeof file === 'function' ? file(signal) : file.clone();
    if (hop < hops) return new Response(null, { status: 302, headers: { location: `https://release-assets.githubusercontent.com/${Number(hop) + 1}/${Buffer.from(address).toString('base64url')}` } });
    return new Response(file);
  };
  return { key, keys: [key], pair, signed, makeList, files, asked, fetchFn, setup, list: `${RELEASES}/latest/download/${LIST_NAME}`, file: `${RELEASES}/download/v${app}/${setupName(app)}` };
}
