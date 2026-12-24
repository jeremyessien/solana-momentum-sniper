import { existsSync } from 'node:fs';
import Database from 'better-sqlite3';
import { err, ok, type Result } from '../../shared/result.js';

export type ProcessLock = { readonly release: () => void };

const ATTEMPTS = 8;

// better-sqlite3 closes a connection once its object is garbage-collected, and the lock would go with it,
// so held locks stay reachable from here until released.
const held = new Set<Database.Database>();

const pause = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

// The operating system holds this lock for us and drops it when the process dies, however it
// dies, so there is no stale lock to detect and no pid to trust. The file stays on disk:
// deleting it while held would let a second process lock a new file at the same path.
// Contenders that open together can each hold the shared lock SQLite takes on the way to an
// exclusive one, and refuse each other; closing and trying again after a random pause clears that.
export const acquireProcessLock = (path: string): Result<ProcessLock, string> => {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    let db: Database.Database;
    try {
      db = new Database(path, { timeout: 0 });
    } catch (error) {
      return err(`could not open ${path}: ${(error as Error).message}`);
    }
    try {
      db.exec('BEGIN EXCLUSIVE');
      held.add(db);
      return ok({
        release: () => {
          held.delete(db);
          db.close();
        },
      });
    } catch (error) {
      db.close();
      if ((error as { code?: string }).code !== 'SQLITE_BUSY') {
        return err(`could not lock ${path}: ${(error as Error).message}`);
      }
    }
    if (attempt < ATTEMPTS) pause(20 + Math.floor(Math.random() * 80));
  }
  // Both of these read as a holder. On macOS, where fcntl locks fail SQLite falls back to a
  // <path>.lock folder, which outlives a killed process. On any unix it reports a lock the
  // filesystem refuses (ENOLCK and the like) as busy. Worse and not caught here: on a macOS WebDAV
  // or read-only mount SQLite takes no lock at all, so keep the data folder on a local disk.
  if (existsSync(`${path}.lock`)) {
    return err(
      `another process holds ${path}, or ${path}.lock is left from a filesystem without file locks`,
    );
  }
  return err(
    `another process holds ${path} (if none is running, its filesystem may not support file locks)`,
  );
};
