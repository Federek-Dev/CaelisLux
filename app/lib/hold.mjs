import { spawn as start } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TALK, forHelper } from '../../shared/shortcuts.mjs';

/**
 * Push to talk in other programs, and shortcuts with keys that you also type with. Windows doesn't tell when a shortcut is let
 * go, and takes its keys away from other programs. So a small program of our own asks about these keys all the time, see
 * tools/push-to-talk. It runs only while they count.
 *
 * `onChange(down)` is for push to talk, `onPress(action)` for the others, and `onLost()` tells that it doesn't work any more. If
 * anything goes wrong, the key for push to talk counts as let go: then nobody hears something that they shouldn't.
 */
const TRIES = 3;

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
/** In the installed app it's beside Tor, otherwise tools/push-to-talk/build.ps1 has made it. If it's missing, starting it fails, and you're told. */
export function findHolder({ root = ROOT } = {}) {
  const parts = ['push-to-talk', 'push-to-talk.exe'];
  const installed = path.join(root, '..', ...parts);
  return [installed, path.join(root, 'runtime', ...parts)].find((file) => existsSync(file)) ?? installed;
}

export function createHold({ executable, spawn = start, pause = 1000, onChange, onPress, onLost }) {
  let watched = []; // [action, what the helper calls its keys]
  let child = null;
  let down = false;
  let tries = 0;
  let timer = null;

  function tell(on) {
    if (on === down) return;
    down = on;
    onChange(on);
  }
  function hear(byte) {
    const [action] = watched[(byte | 0x20) - 0x61] ?? []; // "A" or "a" is the first one
    const on = byte < 0x61;
    if (action === TALK) tell(on);
    else if (action && on) onPress(action);
  }
  function run() {
    const mine = child = spawn(executable, watched.map(([, name]) => name), { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const end = () => {
      if (child !== mine) return;
      child = null;
      tell(false);
      if (++tries >= TRIES) return onLost();
      timer = setTimeout(run, pause);
      timer.unref();
    };
    mine.on('error', end);
    mine.on('exit', end);
    mine.stdin.on('error', () => {});
    mine.stdout.on('error', () => {});
    mine.stdout.on('data', (news) => { for (const byte of news) if (child === mine) hear(byte); });
  }
  return {
    /** The shortcuts that count now. Those that Windows takes care of are left out. */
    set(shortcuts = {}) {
      const next = Object.entries(shortcuts).map(([action, keys]) => [action, forHelper(action, keys)]).filter(([, name]) => name !== null);
      if (JSON.stringify(next) === JSON.stringify(watched)) return;
      watched = next;
      clearTimeout(timer);
      const before = child;
      child = null;
      before?.kill();
      tell(false);
      tries = 0;
      if (watched.length) run();
    },
  };
}
