import { rm } from 'node:fs/promises';
import path from 'node:path';

/** The note in the folder of a deleted server. It comes first and goes last, so an interrupted deletion goes on later. */
export const DELETED = 'deleted';
/** The copy of server.db that the program makes for a backup, see app/lib/hosting.mjs. The app takes it away at once. */
export const COPY = 'copy.db';

/** Where backup.mjs works. Its folders are only there while the setup for Linux makes or restores a backup. */
export const MAKING = 'making-backup';
export const RESTORING = 'restoring-backup';

/** Erases a server that its owner deleted. Only what the server made itself: the folder may hold other things too. */
export async function eraseData(folder) {
  for (const name of ['server.db', 'server.db-wal', 'server.db-shm', 'mailboxes.db', 'mailboxes.db-wal', 'mailboxes.db-shm', 'files', 'server-key.json', 'server-key.json.new', COPY, MAKING, RESTORING, DELETED]) {
    await rm(path.join(folder, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
