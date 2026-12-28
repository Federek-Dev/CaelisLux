import { spawn } from 'node:child_process';
import { mkdir, open, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspectPicture, inspectVideo, pictureType } from '../../node/media.mjs';
import { MetadataError, cleanPicture, cleanVideo } from '../../node/metadata.mjs';
import { cleanFileName, honestName, isProgram, isTrap } from '../../shared/files.mjs';

/** Something about a file that people can do something about. The message is shown as it is. */
export class FileError extends Error {
  constructor(message, code = 'file') { super(message); this.code = code; }
}

/** Takes location, camera and other hidden data out of a picture or video. Other files stay as they are. */
export function withoutHiddenData(bytes, name) {
  try {
    if (pictureType(bytes)) return cleanPicture(bytes).bytes;
    if (inspectVideo(bytes)) return cleanVideo(bytes).bytes;
    return bytes;
  } catch (error) {
    if (!(error instanceof MetadataError)) throw error;
    throw new FileError(`CaelisLux couldn’t remove the hidden data from “${cleanFileName(name)}”, so it wasn’t sent. You can turn this off in the settings under Chat.`);
  }
}

/** What the page may show directly: 'image/…' or 'video/…', found out from the contents. Null for everything else. */
export const shownAs = (bytes) => inspectPicture(bytes)?.mime ?? inspectVideo(bytes)?.mime ?? null;

/**
 * Files that were already fetched, in memory only. What wasn't used for the longest time goes first. Two requests for
 * the same file share one download.
 */
export function createFileCache({ limit = 200 * 1024 ** 2 } = {}) {
  const files = new Map(); // hash -> bytes, the most recently used last
  const running = new Map(); // hash -> promise
  let size = 0;
  return {
    get(hash, load) {
      const known = files.get(hash);
      if (known) {
        files.delete(hash);
        files.set(hash, known);
        return Promise.resolve(known);
      }
      if (!running.has(hash)) {
        running.set(hash, load().then((bytes) => {
          files.set(hash, bytes);
          size += bytes.length;
          for (const [other, old] of files) {
            if (size <= limit || other === hash) break;
            files.delete(other);
            size -= old.length;
          }
          return bytes;
        }).finally(() => running.delete(hash)));
      }
      return running.get(hash);
    },
  };
}

/** Lets only a few pieces of work run at the same time. The others wait for their turn. */
export function createQueue(most) {
  const waiting = [];
  let running = 0;
  return async (work) => {
    if (running >= most) await new Promise((resolve) => waiting.push(resolve));
    running++;
    try { return await work(); } finally {
      running--;
      waiting.shift()?.();
    }
  };
}

// ---- Saving, taken over from an earlier app ----

export const defaultDownloads = (home = os.homedir()) => path.join(home, 'Downloads', 'CaelisLux');

/** Tells Windows that a file comes from the Internet (zone 3). */
const markAsDownloaded = (file) => writeFile(`${file}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');

/**
 * Writes a received file into the downloads folder, only when someone chooses "Save". It never overwrites a file and
 * never opens one. Windows is told that it comes from the Internet, so it warns before opening programs and Office
 * opens documents in Protected View. A program is only saved when `sure` says that the person was asked. Returns the path.
 */
export async function saveFile({ folder, name, bytes, sure = false, platform = process.platform, mark = markAsDownloaded }) {
  // Decided here and not on the page, by the real contents and the name it will really have.
  const clean = honestName(name, shownAs(bytes));
  if (isTrap(clean)) throw new FileError(`“${clean}” can harm your PC as soon as its folder is opened, so CaelisLux doesn’t save it.`);
  const program = isProgram(clean);
  if (program && !sure) throw new FileError(`“${clean}” can run code on your PC, so CaelisLux didn’t just save it.`, 'program');
  await mkdir(folder, { recursive: true });
  const { name: base, ext } = path.parse(clean);
  for (let copy = 0; copy < 1000; copy++) {
    const file = path.join(folder, copy ? `${base} (${copy})${ext}` : clean);
    let handle;
    try { handle = await open(file, 'wx', 0o600); } catch (error) {
      if (error.code === 'EEXIST') continue;
      throw error;
    }
    try {
      // The mark comes first, so the file is never there without it. Drives without NTFS can't store it: then
      // programs aren't saved, and everything else is.
      if (platform === 'win32') {
        await mark(file).catch(() => {
          if (program) throw new FileError(`Windows couldn’t mark “${clean}” as downloaded, and without that it wouldn’t warn you. So it wasn’t saved.`);
        });
      }
      await handle.writeFile(bytes);
      await handle.close();
    } catch (error) {
      await handle.close().catch(() => {});
      await unlink(file).catch(() => {}); // only half of it is there
      throw error;
    }
    return file;
  }
  throw new FileError('There are too many files with this name in your downloads folder.');
}

/** Opens the folder of a saved file, on Windows with the file selected. */
export function showInFolder(file, { platform = process.platform, env = process.env, run = spawn } = {}) {
  // A Windows path can't contain a double quote, so quoting it like this is safe.
  const [command, args] = platform === 'win32' ? [path.join(env.SystemRoot || 'C:\\Windows', 'explorer.exe'), [`/select,"${file}"`]]
    : [platform === 'darwin' ? 'open' : 'xdg-open', [path.dirname(file)]];
  const child = run(command, args, { windowsVerbatimArguments: true, detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}
