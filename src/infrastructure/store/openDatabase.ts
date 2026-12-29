import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import type { Logger } from '../logger/logger.js';
import { applyMigrations } from './migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

export const openDatabase = (deps: {
  readonly path: string;
  readonly logger: Logger;
  readonly migrationsDir?: string;
  // Fail when the file is missing, instead of creating it.
  readonly fileMustExist?: boolean;
  // Runs before anything is written to the file. Throw to refuse it.
  readonly inspect?: (db: Database.Database) => void;
}): Database.Database => {
  const db = new Database(deps.path, { fileMustExist: deps.fileMustExist === true });
  try {
    deps.inspect?.(db);
    // auto_vacuum only takes effect if set before WAL mode and before any table exists.
    db.pragma('auto_vacuum = INCREMENTAL');
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('busy_timeout = 5000');
    db.pragma('foreign_keys = ON');
    db.pragma('cache_size = -20000');
    db.defaultSafeIntegers(true);
    applyMigrations({
      db,
      migrationsDir: deps.migrationsDir ?? MIGRATIONS_DIR,
      logger: deps.logger,
    });
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
};
