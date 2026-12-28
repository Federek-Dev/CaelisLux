import { BrowserWindow, app, session } from 'electron';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { allowPermission } from '../../desktop/policy.mjs';

// Electron's side of window.mjs: windows that nobody sees or hears. What happens in them comes from the test,
// as commands of the DevTools protocol. Nothing gets out: no other address, and no clipboard. The microphone isn't the one
// of this computer: it's a file, over and over, see makeSpeech() in window.mjs. Whoever shares a screen shows a page of its own,
// with a picture that moves, and nothing of what is on this computer's screen. Everything here is mute, so a test that wants to
// hear something from it makes a tone itself.

app.disableHardwareAcceleration();
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-file-for-fake-audio-capture', path.join(process.argv.at(-1), 'speech.wav'));
app.commandLine.appendSwitch('mute-audio');
app.setPath('userData', process.argv.at(-1));
app.on('window-all-closed', () => {});
process.on('disconnect', () => app.exit(0));

const windows = new Map();
const deaf = new Set(); // those that may not use the microphone
const shows = new Map(); // what each window can share
/** Four coloured corners, so that a test can see whether the picture is right, and a dot that moves. */
const SHOW = `<!doctype html><title>Show</title><body style="margin:0;background:#000"><canvas width="1280" height="720" style="display:block"></canvas><script>
  const paper = document.querySelector('canvas').getContext('2d');
  let step = 0;
  setInterval(() => {
    [['#e02020', 0, 0], ['#20c040', 640, 0], ['#2050e0', 0, 360], ['#e0c020', 640, 360]].forEach(([color, x, y]) => { paper.fillStyle = color; paper.fillRect(x, y, 640, 360); });
    paper.fillStyle = '#fff'; paper.beginPath(); paper.arc(640 + 200 * Math.sin(step++ / 15), 360, 40, 0, 7); paper.fill();
  }, 33);
</script>`;
const tell = (message) => { if (process.connected) process.send(message, () => {}); };

const actions = {
  async open({ url, width, height }) {
    const id = randomUUID();
    const own = session.fromPartition(id);
    const { origin } = new URL(url);
    // The same rules as in the app, but only for the microphone and screens.
    const allowed = (contents, permission, requester, isMainFrame, media) => (permission === 'display-capture' || (permission === 'media' && !deaf.has(id))) && allowPermission(permission, { ownWindow: contents === windows.get(id)?.webContents, isMainFrame, url: contents?.getURL(), requester, origin, media });
    own.setPermissionRequestHandler((contents, permission, answer, details) => answer(allowed(contents, permission, details.requestingUrl, details.isMainFrame, details.mediaTypes)));
    own.setPermissionCheckHandler((contents, permission, requester, details) => allowed(contents, permission, requester, details.isMainFrame, details.mediaType));
    own.setDisplayMediaRequestHandler(async (request, answer) => {
      if (!shows.has(id)) {
        const show = new BrowserWindow({ show: false, width: 1280, height: 720, useContentSize: true, webPreferences: { sandbox: true, backgroundThrottling: false, offscreen: true } });
        shows.set(id, show);
        await show.loadURL(`data:text/html,${encodeURIComponent(SHOW)}`);
      }
      const { mainFrame } = shows.get(id).webContents;
      answer({ video: mainFrame, ...request.audioRequested && { audio: mainFrame } });
    });
    own.webRequest.onBeforeRequest((request, answer) => {
      const cancel = !/^(?:data|blob):/.test(request.url) && new URL(request.url).origin.replace(/^ws/, 'http') !== origin;
      if (cancel) tell({ id, event: 'blocked', data: request.url });
      answer({ cancel });
    });
    const window = new BrowserWindow({ show: false, width, height, useContentSize: true, webPreferences: { session: own, sandbox: true, contextIsolation: true, backgroundThrottling: false, offscreen: true } });
    windows.set(id, window);
    const contents = window.webContents;
    contents.setAudioMuted(true);
    contents.setWindowOpenHandler(({ url: address }) => { tell({ id, event: 'browser', data: address }); return { action: 'deny' }; });
    await contents.loadURL('about:blank');
    contents.debugger.attach('1.3');
    contents.debugger.on('message', (_event, event, data) => tell({ id, event, data }));
    return id;
  },
  command: ({ id, method, parameters }) => windows.get(id).webContents.debugger.sendCommand(method, parameters),
  microphone: ({ id, on }) => { if (on) deaf.delete(id); else deaf.add(id); },
  /** The window that is shared goes away, as when a person closes it. */
  endShow({ id }) { shows.get(id)?.destroy(); shows.delete(id); },
  close({ id }) { actions.endShow({ id }); windows.get(id)?.destroy(); windows.delete(id); },
};

process.on('message', async ({ number, action, data }) => {
  try { tell({ number, result: await actions[action](data) }); } catch (error) { tell({ number, problem: error.message }); }
});
// Without await: Electron is only ready once this file has run to its end.
void app.whenReady().then(() => tell({ event: 'ready' }));
