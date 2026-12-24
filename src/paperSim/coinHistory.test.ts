import type Database from 'better-sqlite3';
import { beforeEach, describe, expect, test } from 'vitest';
import { TRACKING_WINDOW_MS } from '../curveTracker/curveTracker.js';
import { createLogger } from '../infrastructure/logger/logger.js';
import { openDatabase } from '../infrastructure/store/openDatabase.js';
import {
  createCoinReader,
  listTradableCoins,
  readBlockHoles,
  readDataHoles,
} from './coinHistory.js';

const logger = createLogger({ level: 'error', isDevelopment: false }, { write: () => {} });
const T0 = 1_800_000_000_000;

let db: Database.Database;
let nextLaunch = 0;

const session = (id: number, startedAtMs: number, endedAtMs: number | null) =>
  db
    .prepare('INSERT INTO sessions (id, started_at_ms, ended_at_ms) VALUES (?, ?, ?)')
    .run(id, startedAtMs, endedAtMs);

const launch = (detection: string, detectedAtMs: number, curveClass = 'standard'): number => {
  nextLaunch++;
  const chain = detection !== 'pumpportal';
  db.prepare(
    `INSERT INTO launches (id, curve_address, mint, internal_id, creator_wallet, detected_at_ms,
       session_id, detection, creation_slot, curve_class)
     VALUES (?, ?, ?, ?, 'creator', ?, 1, ?, ?, ?)`,
  ).run(
    nextLaunch,
    `curve${nextLaunch}`,
    chain ? null : `mint${nextLaunch}`,
    `id${nextLaunch}`,
    detectedAtMs,
    detection,
    chain ? 100 : null,
    curveClass,
  );
  return nextLaunch;
};

const snapshot = (launchId: number, slot: number, observedAtMs: number, realTokens: bigint) =>
  db
    .prepare(
      `INSERT INTO curve_snapshots (launch_id, slot, observed_at_ms, source, virtual_token_reserves,
         virtual_quote_reserves, real_token_reserves, real_quote_reserves, token_total_supply, complete)
       VALUES (?, ?, ?, 'notification', ?, 30000000000, ?, 0, 1000000000000000, 0)`,
    )
    .run(launchId, slot, observedAtMs, realTokens + 279_900_000_000_000n, realTokens);

beforeEach(() => {
  db = openDatabase({ path: ':memory:', logger });
  nextLaunch = 0;
  session(1, T0 - 60_000, null);
});

describe('listTradableCoins', () => {
  test('keeps standard coins found at creation whose window is over, and counts the rest', () => {
    const kept = launch('created', T0);
    launch('late', T0);
    launch('pumpportal', T0);
    launch('created', T0, 'mayhem');
    const unfinished = launch('created', T0 + 1);
    snapshot(unfinished, 10, T0 + TRACKING_WINDOW_MS, 793_100_000_000_000n);
    expect(listTradableCoins(db)).toEqual({
      launchIds: [kept],
      dataEndMs: T0 + TRACKING_WINDOW_MS,
      excluded: { late: 1, pumpportal: 1, notStandard: 1, windowNotOver: 1 },
    });
  });
});

describe('createCoinReader', () => {
  test('reads snapshots in observed order as bigint reserves, cut at the window end', () => {
    const id = launch('created', T0);
    snapshot(id, 12, T0 + 2_000, 700_000_000_000_000n);
    snapshot(id, 11, T0 + 1_000, 790_000_000_000_000n);
    snapshot(id, 13, T0 + TRACKING_WINDOW_MS + 1, 1n);
    const result = createCoinReader(db)(id);
    if (result.kind === 'err') throw new Error(result.error.kind);
    const { snapshots, windowEndMs, detectedAtMs } = result.value;
    expect(detectedAtMs).toBe(T0);
    expect(result.value.creationBlock).toBe(0);
    expect(windowEndMs).toBe(T0 + TRACKING_WINDOW_MS);
    expect(snapshots.map((s) => s.slot)).toEqual([11, 12]);
    expect(snapshots[0]?.reserves.realTokenReserves).toBe(790_000_000_000_000n);
    expect(snapshots[0]?.reserves.virtualTokenReserves).toBe(1_069_900_000_000_000n);
    expect(snapshots[0]?.complete).toBe(false);
  });

  test('reports a coin with no snapshots and an unknown launch', () => {
    const id = launch('created', T0);
    const read = createCoinReader(db);
    expect(read(id)).toEqual({ kind: 'err', error: { kind: 'no_snapshots', launchId: id } });
    expect(read(99)).toEqual({ kind: 'err', error: { kind: 'unknown_launch', launchId: 99 } });
  });
});

describe('readDataHoles', () => {
  test('ends a gap never restored in a crashed session at the end of the data of that session', () => {
    session(2, T0 + 3_600_000, null);
    const id = launch('created', T0);
    snapshot(id, 1, T0 + 5_000, 793_000_000_000_000n);
    db.prepare(
      `INSERT INTO feed_gaps (session_id, feed, dropped_at_ms) VALUES (1, 'helius', ?), (2, 'helius', ?)`,
    ).run(T0 + 1_000, T0 + 4_000_000);
    expect(readDataHoles(db)).toEqual([
      { fromMs: T0 + 1_000, toMs: T0 + 5_000 },
      { fromMs: T0 + 5_000, toMs: T0 + 3_600_000 },
      { fromMs: T0 + 4_000_000, toMs: Number.MAX_SAFE_INTEGER },
    ]);
  });

  test('covers time between sessions, a crashed session after its last snapshot, and Helius gaps', () => {
    db.prepare('UPDATE sessions SET ended_at_ms = ? WHERE id = 1').run(T0);
    session(2, T0 + 10_000, null);
    session(3, T0 + 50_000, null);
    const id = launch('created', T0);
    snapshot(id, 1, T0 + 20_000, 793_000_000_000_000n);
    db.prepare(
      `INSERT INTO feed_gaps (session_id, feed, dropped_at_ms, restored_at_ms)
       VALUES (3, 'helius', ?, ?), (3, 'helius', ?, NULL), (3, 'pumpportal', ?, ?)`,
    ).run(T0 + 60_000, T0 + 62_000, T0 + 70_000, T0 + 1, T0 + 2);
    expect(readDataHoles(db)).toEqual([
      { fromMs: T0, toMs: T0 + 10_000 },
      { fromMs: T0 + 20_000, toMs: T0 + 50_000 },
      { fromMs: T0 + 60_000, toMs: T0 + 62_000 },
      { fromMs: T0 + 70_000, toMs: Number.MAX_SAFE_INTEGER },
    ]);
  });
});

describe('readBlockHoles', () => {
  test('groups block gaps by block, and ends an open one with the data of its session', () => {
    session(2, T0 + 3_600_000, null);
    const id = launch('created', T0);
    snapshot(id, 1, T0 + 5_000, 793_000_000_000_000n);
    db.prepare(
      `INSERT INTO block_gaps (session_id, block, reason, opened_at_ms, confirmed_at_ms) VALUES
         (1, 7, 'resubscribing', ?, ?), (1, 7, 'refused', ?, NULL), (2, 9, 'refused', ?, NULL)`,
    ).run(T0 + 1_000, T0 + 1_200, T0 + 2_000, T0 + 3_700_000);
    expect(readBlockHoles(db)).toEqual(
      new Map([
        [
          7,
          [
            { fromMs: T0 + 1_000, toMs: T0 + 1_200 },
            { fromMs: T0 + 2_000, toMs: T0 + 5_000 },
          ],
        ],
        [9, [{ fromMs: T0 + 3_700_000, toMs: Number.MAX_SAFE_INTEGER }]],
      ]),
    );
  });

  test('is empty on a database from before block gaps were recorded', () => {
    db.exec('DROP TABLE block_gaps');
    expect(readBlockHoles(db).size).toBe(0);
  });
});
