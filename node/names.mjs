import { isIPv4 } from 'node:net';
import { fetchText } from './http.mjs';

/**
 * Names such as my-server.freemyip.com that always lead to someone's home, although its address changes now and then.
 * Something has to tell the service the present address regularly: server/name.mjs on Linux, and app/lib/hosting.mjs for
 * a server that runs in the app.
 *
 * The service sees from where it is asked, so nothing else has to find out the address. Its answers may repeat the
 * token, so they are never shown. See www.duckdns.org/spec.jsp and freemyip.com/help.
 */
export const SERVICES = {
  duckdns: {
    title: 'DuckDNS', host: 'www.duckdns.org', domain: 'duckdns.org', token: /^[0-9a-f-]{36}$/i,
    ask: ({ name, token }) => ({ domains: name, token, verbose: 'true' }), no: 'KO', news: /^UPDATED$/m,
  },
  freemyip: {
    title: 'freemyip.com', host: 'freemyip.com', domain: 'freemyip.com', token: /^[\w-]{8,128}$/,
    ask: ({ name, token }) => ({ token, domain: `${name}.freemyip.com`, verbose: 'yes' }), no: 'ERROR', news: null,
  },
};

/** `code`: 'refused' won't get better by itself, 'away' may. */
export class NameError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

export const isLabel = (name) => typeof name === 'string' && /^[a-z0-9-]{1,63}$/.test(name);
export const isNamed = (value) => Object.hasOwn(SERVICES, value?.service ?? '') && isLabel(value.name) && typeof value.token === 'string' && SERVICES[value.service].token.test(value.token);
export const hostOf = ({ service, name }) => `${name}.${SERVICES[service].domain}`;

/**
 * Reads what someone copied from the page of a service: { service, name, token }, or null. Usually it's the whole link
 * with "update?token=" in it. `name` is null if it isn't in there.
 */
export function readNameLink(text) {
  const [, domain, query] = /(duckdns\.org|freemyip\.com)\/+update\?([^\s"<>]+)/i.exec(String(text).replaceAll('&amp;', '&')) ?? [];
  if (!domain) return null;
  const service = Object.keys(SERVICES).find((key) => SERVICES[key].domain === domain.toLowerCase());
  const values = new URLSearchParams(query);
  const token = values.get('token');
  const [first] = (values.get('domain') ?? values.get('domains') ?? '').toLowerCase().split(',');
  const name = first.endsWith(`.${SERVICES[service].domain}`) ? first.slice(0, -SERVICES[service].domain.length - 1) : first;
  return token && SERVICES[service].token.test(token) ? { service, name: isLabel(name) ? name : null, token } : null;
}

/** Tells the service the present address of this network: { address, changed }. `address` is null when it doesn't say. `at` is for the tests. */
export async function updateName(named, at = null) {
  if (!isNamed(named)) throw new NameError(`The name or token for ${SERVICES[named.service].title} can’t be right.`, 'refused');
  const service = SERVICES[named.service];
  const url = new URL('/update', at ?? `https://${service.host}`);
  url.search = new URLSearchParams(service.ask(named));
  const answer = await fetchText(url, { limit: 4096, timeout: 15_000 }).catch((error) => ({ problem: error.message })); // never the URL: the token is in it
  if (answer.problem || answer.status !== 200) throw new NameError(`${service.title} can’t be reached right now (${answer.problem ?? `answer ${answer.status}`}).`, 'away');
  const [first] = answer.text.trim().split(/\s/);
  if (first === service.no) throw new NameError(`${service.title} doesn’t accept this. Check that the name “${named.name}” is yours, and the token.`, 'refused');
  if (first !== 'OK') throw new NameError(`${service.title} gave an unexpected answer.`, 'away');
  return { address: answer.text.match(/\d+\.\d+\.\d+\.\d+/g)?.find(isIPv4) ?? null, changed: service.news?.test(answer.text) === true };
}
