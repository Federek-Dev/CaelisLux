import { createHash } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';

/**
 * Makes sure that only one copy of the app uses an account file: the window and the browser version have the same one,
 * and two at once would overwrite each other's changes. Resolves to a function that lets go of the file, or to null
 * when another copy has it.
 *
 * It takes a name that the system gives to one program at a time and frees when that program ends, also after a crash.
 */
export function holdFile(file, platform = process.platform) {
  const whole = path.resolve(file);
  const name = `caelislux-${createHash('sha256').update(platform === 'win32' ? whole.toLowerCase() : whole).digest('hex').slice(0, 32)}`;
  const address = platform === 'win32' ? `\\\\.\\pipe\\${name}` : platform === 'linux' ? `\0${name}` : null;
  if (!address) return Promise.resolve(async () => {}); // macOS has no such names
  const holder = net.createServer((socket) => socket.destroy());
  return new Promise((resolve, reject) => {
    holder.once('error', (error) => (error.code === 'EADDRINUSE' ? resolve(null) : reject(error)));
    holder.listen(address, () => {
      holder.unref();
      resolve(() => new Promise((done) => holder.close(done)));
    });
  });
}
