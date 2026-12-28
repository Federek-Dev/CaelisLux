import dgram from 'node:dgram';
import http from 'node:http';
import { afterwards } from './world.mjs';

/** A stand-in for a home router with UPnP on 127.0.0.1. Its answers can be changed while it runs. */
export async function fakeRouter(t, { address = '203.0.113.7', ...more } = {}) {
  const router = { address, mappings: new Map(), asked: [], forever: false, refuses: false, conflict: false, location: null, ...more };
  const service = 'urn:schemas-upnp-org:service:WANPPPConnection:1';
  const web = http.createServer(async (request, response) => {
    if (request.url === '/igd.xml') {
      response.end(`<?xml version="1.0"?><root xmlns="urn:schemas-upnp-org:device-1-0"><device><serviceList><service><serviceType>urn:schemas-upnp-org:service:Layer3Forwarding:1</serviceType><controlURL>/other</controlURL></service></serviceList>
        <deviceList><device><serviceList><service>
          <serviceType>${service}</serviceType><controlURL> /control?a=1&amp;b=2 </controlURL></service></serviceList></device></deviceList></device></root>`);
      return;
    }
    let body = '';
    for await (const part of request) body += part;
    const action = request.headers.soapaction?.split('#')[1]?.replace('"', '');
    const value = (name) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(body)?.[1];
    router.asked.push(action);
    const no = (code) => { response.statusCode = 500; response.end(`<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>${code}</errorCode></UPnPError></detail></s:Fault></s:Body></s:Envelope>`); };
    const yes = (text = '') => response.end(`<s:Envelope><s:Body><u:${action}Response xmlns:u="${service}">${text}</u:${action}Response></s:Body></s:Envelope>`);
    if (request.url !== '/control?a=1&b=2') return no(401);
    if (action === 'GetExternalIPAddress') return yes(`<NewExternalIPAddress>${router.address}</NewExternalIPAddress>`);
    const port = value('NewExternalPort');
    const there = router.mappings.get(port);
    if (action === 'GetSpecificPortMappingEntry') return there ? yes(`<NewInternalPort>${port}</NewInternalPort><NewInternalClient>${there.client}</NewInternalClient><NewPortMappingDescription>${there.label}</NewPortMappingDescription>`) : no(714);
    if (router.refuses) return no(606);
    if (action === 'AddPortMapping') {
      if (router.conflict) return no(718);
      if (router.forever && value('NewLeaseDuration') !== '0') return no(725);
      router.mappings.set(port, { client: value('NewInternalClient'), label: value('NewPortMappingDescription'), lease: Number(value('NewLeaseDuration')) });
      return yes();
    }
    if (action === 'DeletePortMapping') { router.mappings.delete(port); return yes(); }
    return no(401);
  });
  await new Promise((resolve) => web.listen(0, '127.0.0.1', resolve));
  router.location = more.location ?? `http://127.0.0.1:${web.address().port}/igd.xml`;
  const search = dgram.createSocket('udp4');
  search.on('message', (data, from) => {
    if (/^M-SEARCH[^]*ssdp:discover/.test(data)) search.send(`HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=1800\r\nLocation: ${router.location}\r\nST: x\r\n\r\n`, from.port, from.address, () => {});
  });
  await new Promise((resolve) => search.bind(0, '127.0.0.1', resolve));
  router.target = { address: '127.0.0.1', port: search.address().port };
  afterwards(t, () => new Promise((resolve) => { search.close(); web.close(resolve); web.closeAllConnections(); }));
  return router;
}
