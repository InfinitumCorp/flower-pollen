/**
 * One owner per database file: the server and the offline key rotation hold this while they work.
 * The lock is SQLite's own exclusive file lock on `<database>.lock`, so the operating system drops it
 * when the process dies and there is no stale state to clean up. The empty file itself stays on disk;
 * deleting it while a process holds it would let a second one in.
 */
import { closeSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

/** Keeps held handles reachable: a garbage-collected handle would silently release its lock. */
const held = new Set<DatabaseSync>();

/**
 * Takes the lock for `path` or throws at once if it is already held. Returns a function that releases it;
 * process exit releases it too.
 */
export function lockDb(path: string): () => void {
  if (path === ':memory:') return () => {};
  const file = `${path}.lock`;
  try {
    closeSync(openSync(file, 'wx', 0o600));
  } catch (err) {
    // Existing files are not reopened here: closing any descriptor drops this process's POSIX locks.
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  const handle = new DatabaseSync(file);
  try {
    // Nothing is ever written, so keep the journal in memory rather than leave a -journal file behind.
    handle.exec('PRAGMA busy_timeout = 0; PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE');
  } catch (err) {
    handle.close();
    const busy = ((err as { errcode?: number }).errcode ?? 0) % 256 === 5; // SQLITE_BUSY
    throw new Error(busy
      ? `${path} is in use by another process (lock held on ${file})`
      : `cannot lock ${file}: ${(err as Error).message}`);
  }
  held.add(handle);
  return () => {
    if (held.delete(handle)) handle.close();
  };
}
