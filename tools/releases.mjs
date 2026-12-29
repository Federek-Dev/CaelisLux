import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * The app and the server are separate releases, because an update is often only for one of them. Their setup files are in
 * releases/<version> and releases/server-<version>. On GitHub, the tags are v<version> and server-v<version>. Only
 * releases of the app are "latest" there, because apps look for updates.json in that one.
 */

export const appTag = (version) => `v${version}`;
export const serverTag = (version) => `server-v${version}`;
export const serverFolder = (version) => `server-${version}`;
/** In releases/: the last list with messages to everyone, and a draft, see news.mjs. */
export const newsFolder = 'news';
export const serverSetupName = (version) => `CaelisLux-${version}-Server-Setup.sh`;

/** Whether git knows this tag. Such a version is out, and must never change: updates.json has the hash of its setup file. */
export function isOut(tag, root = fileURLToPath(new URL('../', import.meta.url))) {
  return spawnSync('git', ['tag', '--list', tag], { cwd: root, encoding: 'utf8', windowsHide: true }).stdout?.trim() === tag;
}
