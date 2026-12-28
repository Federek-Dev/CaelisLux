import { createHash, randomInt } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statfsSync, writeSync } from 'node:fs';
import path from 'node:path';
import { inspectPicture, inspectVideo } from '../../node/media.mjs';
import { FILE_LIMITS, PICTURE_LIMITS } from '../../shared/files.mjs';
import { RefusedError } from '../../shared/protocol.mjs';

const refuse = (code) => { throw new RefusedError(code); };
const GB = 1024 ** 3;

/**
 * The pictures and files on a server's drive. Uploads arrive piece by piece in files/incoming. Once a message or a
 * profile uses one, it moves to files/ab/abcd… and is named by the SHA-256 of its contents, so the same file is
 * stored only once. Which files exist and who used them is in the database, see store.mjs.
 *
 * Nothing here is ever run or unpacked, and names from people never become file names. `spare` is what stays free on
 * the drive, so that messages keep working when files don't fit any more.
 */
export function openFiles(folder, { spare = GB } = {}) {
  const incoming = path.join(folder, 'incoming');
  rmSync(incoming, { recursive: true, force: true }); // uploads that a stop interrupted
  mkdirSync(incoming, { recursive: true, mode: 0o700 });
  const uploads = new Map(); // number -> upload
  // Starts anywhere, so a number from before a restart doesn't mean another file afterwards.
  let last = randomInt(2 ** 31);

  const place = (hash) => path.join(folder, hash.slice(0, 2), hash);
  const own = (owner, number) => {
    const upload = uploads.get(number);
    return upload?.owner === owner ? upload : refuse('upload-unknown');
  };

  function discard(upload) {
    uploads.delete(upload.number);
    if (upload.handle !== null) closeSync(upload.handle);
    upload.handle = null;
    rmSync(upload.file, { force: true });
  }

  /** The drive says no: it is full, or something is wrong with it. The host sees the reason. */
  function onDrive(work) {
    try { return work(); } catch (error) {
      if (['ENOSPC', 'EDQUOT'].includes(error.code)) refuse('storage-full');
      throw error;
    }
  }

  return {
    /** Bytes that running uploads will need. With an owner: only theirs. */
    pending(owner = null) {
      let sum = 0;
      for (const upload of uploads.values()) if (owner === null || upload.owner === owner) sum += upload.size;
      return sum;
    },
    /** Starts an upload for a connection and returns its number. */
    begin(owner, size) {
      if ([...uploads.values()].filter((upload) => upload.owner === owner).length >= FILE_LIMITS.perMessage) refuse('too-many-files');
      const { bavail, bsize } = statfsSync(incoming);
      if (bavail * bsize - this.pending() - size < spare) refuse('storage-full');
      const number = ++last;
      const file = path.join(incoming, String(number));
      uploads.set(number, { number, owner, size, file, handle: onDrive(() => openSync(file, 'wx+', 0o600)), received: 0, sum: createHash('sha256'), hash: null });
      return number;
    },
    /** The next piece. All but the last have the full length, so nobody can keep the server busy with crumbs. */
    write(owner, number, bytes) {
      const upload = own(owner, number);
      try {
        if (upload.hash || bytes.length !== Math.min(FILE_LIMITS.sendPart, upload.size - upload.received)) refuse('upload-unknown');
        onDrive(() => { for (let done = 0; done < bytes.length;) done += writeSync(upload.handle, bytes, done); });
      } catch (error) {
        discard(upload);
        throw error;
      }
      upload.sum.update(bytes);
      upload.received += bytes.length;
      if (upload.received < upload.size) return;
      closeSync(upload.handle);
      upload.handle = null;
      upload.hash = upload.sum.digest('hex');
    },
    /** What a finished upload is, found out from its contents: { hash, size, kind, mime, width, height }. */
    inspect(owner, number, limits = PICTURE_LIMITS.chat) {
      const upload = own(owner, number);
      if (!upload.hash) refuse('upload-unknown');
      const { hash, size, file } = upload;
      const most = Math.max(limits.bytes, limits.animatedBytes ?? 0);
      const picture = size <= most ? inspectPicture(readFileSync(file), limits) : null;
      if (picture) return { hash, size, kind: 'picture', mime: picture.mime, width: picture.width, height: picture.height };
      const start = Buffer.alloc(Math.min(size, 4096));
      const handle = openSync(file, 'r');
      try { readSync(handle, start, 0, start.length, 0); } finally { closeSync(handle); }
      const video = inspectVideo(start);
      return { hash, size, kind: video ? 'video' : 'file', mime: video?.mime ?? 'application/octet-stream', width: null, height: null };
    },
    /** Moves a finished upload to its final place. */
    keep(owner, number) {
      const upload = own(owner, number);
      if (!upload.hash) refuse('upload-unknown');
      const target = place(upload.hash);
      onDrive(() => {
        mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        if (!existsSync(target)) renameSync(upload.file, target);
      });
      discard(upload);
    },
    cancel(owner, number) {
      const upload = uploads.get(number);
      if (upload?.owner === owner) discard(upload);
    },
    /** When a connection ends, so do its uploads. */
    forget(owner) { for (const upload of [...uploads.values()]) if (upload.owner === owner) discard(upload); },
    read(hash, offset, length) {
      let handle;
      try { handle = openSync(place(hash), 'r'); } catch (error) {
        if (error.code === 'ENOENT') refuse('file-unknown');
        throw error;
      }
      try {
        const bytes = Buffer.alloc(length);
        const count = readSync(handle, bytes, 0, length, offset);
        return bytes.subarray(0, count);
      } finally { closeSync(handle); }
    },
    remove(hashes) { for (const hash of hashes) rmSync(place(hash), { force: true }); },
    close() { for (const upload of [...uploads.values()]) discard(upload); },
  };
}
