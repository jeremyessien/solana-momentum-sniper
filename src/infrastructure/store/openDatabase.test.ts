import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { createLogger } from '../logger/logger.js';
import { openDatabase } from './openDatabase.js';

const logger = createLogger({ level: 'error', isDevelopment: false }, { write: () => {} });
const dirs: string[] = [];
const freshPath = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'moonscout-db-'));
  dirs.push(dir);
  return join(dir, 'test.db');
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('openDatabase', () => {
  test('a new file database gets incremental auto_vacuum and WAL, read back from SQLite', () => {
    const db = openDatabase({ path: freshPath(), logger });

    expect(db.pragma('auto_vacuum', { simple: true })).toBe(2n);
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1n);
    db.close();
  });

  test('reopening keeps both settings and does not reapply migrations', () => {
    const path = freshPath();
    const first = openDatabase({ path, logger });
    const version = first.pragma('user_version', { simple: true });
    first.close();
    const second = openDatabase({ path, logger });

    expect(second.pragma('auto_vacuum', { simple: true })).toBe(2n);
    expect(second.pragma('user_version', { simple: true })).toBe(version);
    second.close();
  });

  test('an existing v1 database gets the observer tables and keeps its rows', () => {
    const path = freshPath();
    const v1Only = join(dirname(path), 'v1-migrations');
    mkdirSync(v1Only);
    copyFileSync(
      join(dirname(fileURLToPath(import.meta.url)), 'migrations', '0001_initial.sql'),
      join(v1Only, '0001_initial.sql'),
    );
    const v1 = openDatabase({ path, logger, migrationsDir: v1Only });
    v1.prepare(
      `INSERT INTO lifecycle_events (occurred_at_ms, event_type, token_internal_id, payload)
       VALUES (1, 'newTokenLaunchDetected', 't', '{}')`,
    ).run();
    v1.close();

    const upgraded = openDatabase({ path, logger });

    expect(upgraded.pragma('user_version', { simple: true })).toBe(2n);
    expect(upgraded.prepare('SELECT count(*) AS n FROM lifecycle_events').get()).toEqual({ n: 1n });
    expect(upgraded.prepare('SELECT count(*) AS n FROM curve_snapshots').get()).toEqual({ n: 0n });
    upgraded.close();
  });

  test('integers come back as bigint', () => {
    const db = openDatabase({ path: freshPath(), logger });

    expect(db.prepare('SELECT 9007199254740993 AS n').get()).toEqual({ n: 9007199254740993n });
    db.close();
  });
});
