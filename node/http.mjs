import http from 'node:http';
import https from 'node:https';

/** One small request to a service or the router. Gives { status, text, from }: `from` is this computer's address on the way there. */
export function fetchText(address, { method = 'GET', headers = {}, body, limit = 256 * 1024, timeout = 10_000 } = {}) {
  const url = new URL(address);
  return new Promise((resolve, reject) => {
    // IPv4, because homes are reached through that, and services such as DuckDNS only notice such addresses by themselves.
    const request = (url.protocol === 'http:' ? http : https).request(url, { method, headers, family: 4, agent: false }, (response) => {
      const from = response.socket.localAddress;
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (more) => {
        text += more;
        if (text.length > limit) request.destroy(new Error('the answer is too long'));
      });
      response.on('end', () => { clearTimeout(timer); resolve({ status: response.statusCode, text, from }); });
      response.on('error', reject);
    });
    const timer = setTimeout(() => request.destroy(new Error('no answer')), timeout); // for the whole answer, not only the start
    request.on('error', (error) => { clearTimeout(timer); reject(error); });
    request.end(body);
  });
}
