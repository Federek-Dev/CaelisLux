import dgram from 'node:dgram';
import { isIPv4 } from 'node:net';
import { fetchText } from '../../node/http.mjs';

/**
 * Asks the router at home to pass the server's port on, over UPnP (Internet Gateway Device). Many home routers do that
 * for programs in the home network, so hosts don't have to look for "port forwarding" in its settings.
 *
 * Whatever answers in the home network is untrusted: only a device with a home address counts, everything is fetched
 * from that same device, answers have a limit, and only a proper public number is taken as the address from outside.
 */

const EVERYONE = { address: '239.255.255.250', port: 1900 };
const SERVICE = /^urn:schemas-upnp-org:service:WAN(IP|PPP)Connection:[12]$/;
const LEASE = 3600; // seconds. When the server is gone for good, the router closes the port by itself.
const LABEL = 'CaelisLux';

/** True for numbers that only mean something inside a home or a provider's network. */
export function isInside(address) {
  const [a, b] = address.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || a >= 224;
}

const tag = (xml, name) => new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>\\s*([^<]*?)\\s*</(?:\\w+:)?${name}>`, 'i').exec(xml)?.[1] ?? null;
const plain = (text) => text?.replace(/&amp;/g, '&') ?? null;
const quoted = (value) => String(value).replace(/[<>&"']/g, (sign) => `&#${sign.charCodeAt(0)};`);

/** The addresses of descriptions from devices that say they are a router. */
function search({ target, wait }) {
  return new Promise((resolve) => {
    const found = new Set();
    const socket = dgram.createSocket('udp4');
    const done = () => { clearTimeout(timer); clearTimeout(again); socket.close(); resolve([...found]); };
    const timer = setTimeout(done, wait);
    const ask = () => {
      for (const kind of ['device:InternetGatewayDevice:1', 'device:InternetGatewayDevice:2', 'service:WANIPConnection:1', 'service:WANPPPConnection:1']) {
        socket.send(`M-SEARCH * HTTP/1.1\r\nHOST: ${EVERYONE.address}:${EVERYONE.port}\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: urn:schemas-upnp-org:${kind}\r\n\r\n`, target.port, target.address, () => {});
      }
    };
    const again = setTimeout(ask, wait / 3); // these messages can get lost
    socket.on('error', done);
    socket.on('message', (data, { address }) => {
      const location = /^location:\s*(\S+)/im.exec(data.toString('latin1'))?.[1];
      if (!location || !URL.canParse(location) || found.size >= 8 || !isInside(address)) return;
      const url = new URL(location);
      if (url.protocol === 'http:' && url.hostname === address) found.add(url.href);
    });
    socket.bind(0, () => { try { socket.setMulticastTTL(2); } catch { /* not everywhere */ } ask(); });
  });
}

/** What a router can be asked. `call` throws an error with the router's `code` when it says no. */
function control(url, service) {
  return async function call(action, values = {}) {
    const body = `<?xml version="1.0"?>\r\n<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${service}">${Object.entries(values).map(([name, value]) => `<${name}>${quoted(value)}</${name}>`).join('')}</u:${action}></s:Body></s:Envelope>`;
    const { status, text } = await fetchText(url, { method: 'POST', body, headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${service}#${action}"`, 'Content-Length': Buffer.byteLength(body) } });
    if (status !== 200) throw Object.assign(new Error(`the router answered ${tag(text, 'errorCode') ?? status}`), { code: Number(tag(text, 'errorCode')) || status });
    return text;
  };
}

/** Finds the router. Returns { call, own, address } or null: `own` is this computer's address, `address` the one from outside, if it's known. */
async function findRouter({ target = EVERYONE, wait = 3000 } = {}) {
  let first = null;
  for (const location of await search({ target, wait })) {
    try {
      const { status, text, from } = await fetchText(location);
      if (status !== 200) continue;
      for (const [part] of text.matchAll(/<service>[^]*?<\/service>/gi)) {
        const [kind, path] = [tag(part, 'serviceType'), plain(tag(part, 'controlURL'))];
        if (!SERVICE.test(kind ?? '') || !path || !URL.canParse(path, location)) continue;
        const url = new URL(path, location);
        if (url.hostname !== new URL(location).hostname || url.protocol !== 'http:') continue;
        const call = control(url, kind);
        const address = await call('GetExternalIPAddress').then((answer) => tag(answer, 'NewExternalIPAddress'), () => null);
        const router = { call, own: from.replace(/^::ffff:/, ''), address: address && isIPv4(address) && !address.startsWith('0.') ? address : null };
        if (router.address) return router; // some list a second connection that isn't in use
        first ??= router;
      }
    } catch { /* another one may work */ }
  }
  return first;
}

/** Opens the port once. Returns { state, address, close }, see keepPortOpen. */
async function openPort(port, options) {
  const router = await findRouter(options);
  if (!router) return { state: 'none' };
  const { call, own, address } = router;
  const which = { NewRemoteHost: '', NewExternalPort: port, NewProtocol: 'TCP' };
  const there = await call('GetSpecificPortMappingEntry', which).catch(() => null);
  const device = there && tag(there, 'NewInternalClient');
  if (device && device !== own) return { state: 'taken', address };
  const result = { state: address && isInside(address) ? 'shared' : 'open', address };
  if (device && tag(there, 'NewPortMappingDescription') !== LABEL) return result; // the host's own rule, which stays as it is
  const add = (lease) => call('AddPortMapping', { ...which, NewInternalPort: port, NewInternalClient: own, NewEnabled: 1, NewPortMappingDescription: LABEL, NewLeaseDuration: lease });
  try {
    await add(LEASE).catch((error) => (error.code === 725 || error.code === 402 ? add(0) : Promise.reject(error))); // some only know "forever"
  } catch (error) { return { state: error.code === 718 ? 'taken' : 'refused', address }; }
  return { ...result, close: () => call('DeletePortMapping', which) };
}

/**
 * Keeps the port open as long as the server runs, and closes it afterwards. `onResult` gets every new
 * { state, address }. The states:
 *   open      friends get in, at `address` if the router tells it
 *   shared    the port is open, but the provider shares one address between several homes, so nobody gets in
 *   taken     the router already passes this port on to another device
 *   refused   the router doesn't let programs open ports
 *   none      no router answered
 */
export function keepPortOpen({ port, onResult, target, wait, every = 10 * 60_000 }) {
  let last = '';
  let undo = null;
  let closed = false;
  const work = async () => {
    const { state, address = null, close = null } = await openPort(port, { target, wait }).catch(() => ({ state: 'none' }));
    undo = close ?? undo;
    if (closed || last === `${state} ${address}`) return;
    last = `${state} ${address}`;
    onResult({ state, address });
  };
  let running = work();
  const timer = setInterval(() => { running = running.then(work); }, every).unref();
  return {
    async close() {
      closed = true;
      clearInterval(timer);
      // Not longer than a moment: without an answer, the router closes it within the hour.
      const enough = new Promise((resolve) => { setTimeout(resolve, 2000).unref(); });
      await Promise.race([running.then(() => undo?.()).catch(() => {}), enough]);
    },
  };
}
