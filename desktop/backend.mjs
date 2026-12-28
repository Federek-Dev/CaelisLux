import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createTor, findTor } from '../app/lib/friends/builtin-tor.mjs';
import { findHolder } from '../app/lib/hold.mjs';
import { holdFile } from '../app/lib/lock.mjs';
import { UPDATE_KEYS } from '../app/lib/update-key.mjs';
import { createVault, defaultDataFolder } from '../app/lib/vault.mjs';
import { createApp } from '../app/server.mjs';

// The part of the desktop app that talks to servers. main.mjs starts it with the Node that comes with CaelisLux, not
// inside Electron. It ends together with the window. An argument names another data folder, for trials.
if (!process.send || !process.connected) process.exit(1);

let app;
let stopping = false;
/** `quit`: a person has quit CaelisLux. Otherwise Windows is shutting down, or a setup file is at work already. */
async function stop({ quit = false } = {}) {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(1), 4000).unref();
  try {
    await app?.close();
    if (quit) await app?.finishUpdate();
  } finally { process.exit(0); }
}
// Questions to the window, see parseBackendMessage() in policy.mjs.
const tell = (message) => { if (process.connected) process.send(message, () => {}); };
const waiting = new Map();
let lastQuestion = 0;
const question = (message) => new Promise((resolve) => { waiting.set(++lastQuestion, resolve); tell({ ...message, id: lastQuestion }); });
function answer(id, value) {
  waiting.get(id)?.(value);
  waiting.delete(id);
}
process.on('message', (message) => {
  if (message?.type === 'stop') void stop({ quit: message.quit === true });
  else if (message?.type === 'background') void app?.setBackground(message.on === true);
  else if (message?.type === 'leave') app?.leaveVoice();
  else if (message?.type === 'stop-sharing') app?.stopSharing();
  else if (message?.type === 'startup') answer(message.id, message.on);
  else if (message?.type === 'sources' || message?.type === 'shortcuts') answer(message.id, message.list);
  else if (message?.type === 'shortcut') app?.useShortcut(message.action);
  else if (message?.type === 'shortcuts-lost') app?.loseShortcuts(message.list);
});
const desktop = {
  background: (on) => tell({ type: 'background', on }),
  request: () => tell({ type: 'request' }),
  knock: () => tell({ type: 'knock' }),
  call: (on) => tell({ type: 'call', on }),
  voice: (on, call) => tell({ type: 'voice', on, call }),
  sharing: (on) => tell({ type: 'sharing', on }),
  sources: () => question({ type: 'sources' }),
  choose: (source, sound) => tell({ type: 'choose', source, sound }),
  shortcuts: (keys) => question({ type: 'shortcuts', keys }),
  recording: (on) => tell({ type: 'recording', on }),
  holder: { executable: findHolder() },
  colors: ({ bar, symbols }) => tell({ type: 'colors', bar, symbols }),
  startup: (on) => question({ type: 'startup', on }),
};
process.on('disconnect', () => void stop());
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void stop());

try {
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const folder = process.argv[2] ? path.resolve(process.argv[2]) : defaultDataFolder();
  const file = path.join(folder, 'account.vault');
  if (!await holdFile(file)) process.send({ type: 'busy' }, () => void stop());
  else {
    const executable = findTor();
    // Only the installed app updates itself. A trial would replace the one that is installed.
    const installed = !process.argv[2] && import.meta.url.includes('/app.asar.unpacked/');
    app = await createApp({ port: 0, version, desktop, data: folder, vault: createVault({ file }), look: path.join(folder, 'look'),
      hosting: { folder: path.join(folder, 'server') },
      updates: installed && UPDATE_KEYS.length ? { folder: path.join(folder, 'updates') } : null,
      friends: { folder: path.join(folder, 'private'), tor: executable && createTor({ executable, dataDir: path.join(folder, 'tor') }) } });
    if (stopping || !process.connected) await app.close().finally(() => process.exit(0));
    else process.send({ type: 'ready', origin: app.origin });
  }
} catch { await stop(); }
