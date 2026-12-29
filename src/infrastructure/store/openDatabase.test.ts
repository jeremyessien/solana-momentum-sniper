import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, test, vi } from 'vitest';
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
  test('a migration that fails closes the connection before the error is passed on', () => {
    const migrationsDir = mkdtempSync(join(tmpdir(), 'moonscout-migrations-'));
    dirs.push(migrationsDir);
    writeFileSync(join(migrationsDir, '0001_broken.sql'), 'CREATE TABLE (;');
    const close = vi.spyOn(Database.prototype, 'close');
    try {
      expect(() => openDatabase({ path: freshPath(), logger, migrationsDir })).toThrow();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      close.mockRestore();
    }
  });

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

    expect(upgraded.pragma('user_version', { simple: true })).toBe(4n);
    expect(upgraded.prepare('SELECT count(*) AS n FROM lifecycle_events').get()).toEqual({ n: 1n });
    expect(upgraded.prepare('SELECT count(*) AS n FROM curve_snapshots').get()).toEqual({ n: 0n });
    upgraded.close();
  });

  test('a v2 database keeps every launch and snapshot, marked as found by PumpPortal', () => {
    const path = freshPath();
    const v2Only = join(dirname(path), 'v2-migrations');
    mkdirSync(v2Only);
    for (const file of ['0001_initial.sql', '0002_curve_observer.sql']) {
      copyFileSync(
        join(dirname(fileURLToPath(import.meta.url)), 'migrations', file),
        join(v2Only, file),
      );
    }
    const v2 = openDatabase({ path, logger, migrationsDir: v2Only });
    v2.exec(`
      INSERT INTO sessions (id, started_at_ms) VALUES (1, 0);
      INSERT INTO launches (id, mint, internal_id, creator_wallet, detected_at_ms, session_id,
                            curve_address, curve_class, quote_mint, ended_at_ms, end_reason)
        VALUES (7, 'MINT_A', 'a', 'w', 10, 1, 'CURVE_A', 'standard', 'Q', 20, 'window_elapsed');
      -- Not yet described: the old code only learnt the curve at the first snapshot.
      INSERT INTO launches (id, mint, internal_id, creator_wallet, detected_at_ms, session_id)
        VALUES (8, 'MINT_B', 'b', 'w', 11, 1);
      INSERT INTO curve_snapshots (launch_id, slot, observed_at_ms, source, virtual_token_reserves,
        virtual_quote_reserves, real_token_reserves, real_quote_reserves, token_total_supply, complete)
        VALUES (7, 5, 10, 'initial_read', 1, 2, 3, 4, 5, 0);
    `);
    v2.close();

    const upgraded = openDatabase({ path, logger });

    expect(upgraded.pragma('user_version', { simple: true })).toBe(4n);
    expect(upgraded.pragma('foreign_keys', { simple: true })).toBe(1n);
    expect(
      upgraded
        .prepare(
          'SELECT id, mint, curve_address, detection, creation_slot, end_reason FROM launches ORDER BY id',
        )
        .all(),
    ).toEqual([
      {
        id: 7n,
        mint: 'MINT_A',
        curve_address: 'CURVE_A',
        detection: 'pumpportal',
        creation_slot: null,
        end_reason: 'window_elapsed',
      },
      {
        id: 8n,
        mint: 'MINT_B',
        curve_address: null,
        detection: 'pumpportal',
        creation_slot: null,
        end_reason: null,
      },
    ]);
    expect(
      upgraded
        .prepare('SELECT l.mint FROM curve_snapshots s JOIN launches l ON l.id = s.launch_id')
        .all(),
    ).toEqual([{ mint: 'MINT_A' }]);
    expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    upgraded.close();
  });

  test('a missing file is made by default and refused when it must already exist', () => {
    const path = freshPath();
    expect(() => openDatabase({ path, logger, fileMustExist: true })).toThrow(
      /unable to open database file/,
    );
    expect(existsSync(path)).toBe(false);
    openDatabase({ path, logger }).close();
    expect(existsSync(path)).toBe(true);
    openDatabase({ path, logger, fileMustExist: true }).close();
  });

  test('a file the inspection refuses is closed and not written to', () => {
    const path = freshPath();
    const theirs = new Database(path);
    theirs.exec('CREATE TABLE theirs (x)');
    theirs.close();
    const before = readFileSync(path);
    const close = vi.spyOn(Database.prototype, 'close');
    try {
      expect(() =>
        openDatabase({
          path,
          logger,
          inspect: () => {
            throw new Error('not ours');
          },
        }),
      ).toThrow('not ours');
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      close.mockRestore();
    }
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  test('the inspection sees the file before the journal mode is changed', () => {
    const path = freshPath();
    const theirs = new Database(path);
    theirs.exec('CREATE TABLE theirs (x)');
    theirs.close();
    let seen: unknown;
    const db = openDatabase({
      path,
      logger,
      inspect: (opened) => {
        seen = opened.pragma('journal_mode', { simple: true });
      },
    });
    expect(seen).toBe('delete');
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    db.close();
  });

  test('integers come back as bigint', () => {
    const db = openDatabase({ path: freshPath(), logger });

    expect(db.prepare('SELECT 9007199254740993 AS n').get()).toEqual({ n: 9007199254740993n });
    db.close();
  });
});
