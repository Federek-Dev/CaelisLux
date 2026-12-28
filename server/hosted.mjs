import { startServer } from './lib/server.mjs';
import { StoreError } from './lib/store.mjs';

/**
 * A server that runs inside the CaelisLux app ("Host a server"). app/lib/hosting.mjs starts it as a program of its own,
 * with Node's permission system: it can only use its own folder, which is the one argument. So it gets nothing that
 * only the app should know, such as the token of a name service.
 *
 * The first message says how to run: { port, name, onlyCalls, addresses, local, openPort, newOwnerLink, router }. Later, "copy" asks
 * for a copy of the database for a backup, and any other one stops it, like the end of the app. What it tells the app,
 * see readNews() in app/lib/hosting.mjs.
 */
if (!process.send || !process.connected) process.exit(1);

const tell = (message) => new Promise((resolve) => { if (process.connected) process.send(message, resolve); else resolve(); });
let server = null;
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(0), 3500).unref();
  try { await server?.close(); } finally { process.exit(0); }
}
process.on('disconnect', stop);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop);

/** The app takes the copy out of the folder. */
function copy() {
  let ok = true;
  try { server.copy(); } catch (error) { ok = false; console.error(error); }
  return tell({ type: 'copied', ok });
}

process.once('message', async (options) => {
  process.on('message', (message) => (message?.type === 'copy' && server ? copy() : stop()));
  try {
    server = await startServer({ ...options, folder: process.argv[2], onRouter: ({ state, address }) => void tell({ type: 'router', state, address }) });
  } catch (error) {
    if (!(error instanceof StoreError)) console.error(error);
    await tell({ type: 'failed', code: error.code === 'port' ? 'port' : 'data', message: error instanceof StoreError ? error.message : 'The server couldn’t start.' });
    process.exit(1);
  }
  if (stopping) return server.close();
  // If something couldn't be erased yet, the next server in this folder does it first.
  server.deleted.catch((error) => console.error(error.message)).then(() => tell({ type: 'deleted' })).finally(() => process.exit(0));
  const { id, port, name, link, fingerprint } = server;
  return tell({ type: 'running', id, port, name, link, fingerprint });
});
