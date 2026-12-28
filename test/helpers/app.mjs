import { createApp } from '../../app/server.mjs';
import { afterwards } from './world.mjs';

export const TAB = 'test-tab-0123456789';

/** The app's local part, with a stand-in for the page: `events` collects what the page would receive. */
export async function testApp(t, options = {}) {
  const app = await createApp({ version: '1.2.3', ...options });
  afterwards(t, () => app.close());
  await app.opened;
  const html = await (await fetch(app.origin)).text();
  const token = /name="local-token" content="([0-9a-f]{64})"/.exec(html)[1];
  const headers = (tab = TAB) => ({ 'X-Local-Token': token, 'X-Tab': tab });
  const events = [];
  // An app that was fast is connected before anyone listens. Its servers are only in the state then, and like the real page, a test has to look there too.
  const hear = (kind, value) => { events.push([kind, value]); if (kind === 'state') for (const server of value.servers ?? []) events.push(['server', server]); };
  const listen = async (tab = TAB) => {
    const response = await fetch(`${app.origin}/api/events`, { headers: headers(tab) });
    if (!response.ok) return { status: response.status, ...await response.json() };
    const stream = response.body.pipeThrough(new TextDecoderStream()).getReader();
    void (async () => {
      let text = '';
      for (;;) {
        const { value, done } = await stream.read().catch(() => ({ done: true }));
        if (done) return;
        text += value;
        const parts = text.split('\n\n');
        text = parts.pop();
        for (const part of parts) { const found = /^event: (\w+)\ndata: (.*)$/.exec(part); if (found) hear(found[1], JSON.parse(found[2])); }
      }
    })();
    return { status: 200, stop: () => stream.cancel() };
  };
  const ask = async (action, data = {}, tab = TAB) => {
    const response = await fetch(`${app.origin}/api/${action}`, { method: 'POST', headers: { ...headers(tab), 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    return { status: response.status, ...await response.json() };
  };
  const last = (kind) => events.findLast((event) => event[0] === kind)?.[1];
  return { app, vault: options.vault, token, headers, events, listen, ask, last };
}
