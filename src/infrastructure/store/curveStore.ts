import type Database from 'better-sqlite3';
import { classifyBondingCurve } from '../../shared/bondingCurveState.js';
import type { CurveSnapshotObserved, CurveTrackingEnded } from '../../shared/curveTracking.js';
import type { LaunchDetected } from '../../shared/launchDetected.js';
import type { MigrationReported } from '../../shared/migrationReported.js';
import type { Clock } from '../clock/clock.js';
import type { Logger } from '../logger/logger.js';

export const FLUSH_INTERVAL_MS = 1_000;
export const MAX_BATCH_ROWS = 500;
const MAX_FLUSH_ATTEMPTS = 2;
const I64_MAX = 2n ** 63n - 1n;

export type Feed = 'helius' | 'pumpportal';

export type CurveStoreStats = {
  readonly buffered: number;
  readonly snapshotsWritten: number;
  readonly snapshotsDropped: number;
  readonly snapshotsRefused: number;
};

export type CurveStore = {
  readonly startSession: () => void;
  readonly endSession: (reason: string) => void;
  readonly recordLaunch: (launch: LaunchDetected) => void;
  readonly recordSnapshot: (snapshot: CurveSnapshotObserved) => void;
  readonly recordTrackingEnded: (ended: CurveTrackingEnded) => void;
  readonly recordMigration: (migration: MigrationReported) => void;
  readonly recordFeedGap: (feed: Feed, droppedAt: Date, restoredAt: Date) => void;
  readonly flush: () => void;
  readonly start: (signal: AbortSignal) => Promise<void>;
  readonly stats: () => CurveStoreStats;
};

export type CurveStoreConfig = {
  readonly db: Database.Database;
  readonly clock: Clock;
  readonly logger: Logger;
};

const fitsI64 = (state: CurveSnapshotObserved['state']): boolean =>
  [
    state.virtualTokenReserves,
    state.virtualQuoteReserves,
    state.realTokenReserves,
    state.realQuoteReserves,
    state.tokenTotalSupply,
  ].every((value) => value >= 0n && value <= I64_MAX);

export const createCurveStore = (config: CurveStoreConfig): CurveStore => {
  const { db, clock, logger } = config;

  const insertSession = db.prepare('INSERT INTO sessions (started_at_ms) VALUES (?)');
  const closeSession = db.prepare(
    'UPDATE sessions SET ended_at_ms = ?, end_reason = ? WHERE id = ?',
  );
  const insertLaunch = db.prepare(`
    INSERT INTO launches (mint, internal_id, creator_wallet, detected_at_ms, session_id)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (mint) DO NOTHING
  `);
  const describeCurve = db.prepare(`
    UPDATE launches SET curve_address = ?, curve_class = ?, quote_mint = ?
     WHERE mint = ?
  `);
  const endLaunch = db.prepare(`
    UPDATE launches
       SET curve_address = ?, ended_at_ms = ?, end_reason = ?, snapshots = ?, decode_failures = ?
     WHERE mint = ?
  `);
  const insertSnapshot = db.prepare(`
    INSERT INTO curve_snapshots
      (mint, slot, observed_at_ms, source, virtual_token_reserves, virtual_quote_reserves,
       real_token_reserves, real_quote_reserves, token_total_supply, complete)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (mint, slot) DO NOTHING
  `);
  const insertMigration = db.prepare(`
    INSERT INTO migrations (mint, signature, reported_at_ms) VALUES (?, ?, ?)
    ON CONFLICT (mint, signature) DO NOTHING
  `);
  const insertFeedGap = db.prepare(`
    INSERT INTO feed_gaps (session_id, feed, dropped_at_ms, restored_at_ms) VALUES (?, ?, ?, ?)
  `);

  const writeBatch = db.transaction((batch: readonly CurveSnapshotObserved[]): number => {
    let inserted = 0;
    for (const snapshot of batch) {
      const { state } = snapshot;
      inserted += insertSnapshot.run(
        snapshot.mint,
        snapshot.slot,
        snapshot.observedAt.getTime(),
        snapshot.source,
        state.virtualTokenReserves,
        state.virtualQuoteReserves,
        state.realTokenReserves,
        state.realQuoteReserves,
        state.tokenTotalSupply,
        state.complete ? 1 : 0,
      ).changes;
    }
    return inserted;
  });

  let sessionId: bigint | undefined;
  let buffer: CurveSnapshotObserved[] = [];
  let failedAttempts = 0;
  const described = new Set<string>();
  let snapshotsWritten = 0;
  let snapshotsDropped = 0;
  let snapshotsRefused = 0;

  const requireSession = (): bigint => {
    if (sessionId === undefined) throw new Error('curve store: no session started');
    return sessionId;
  };

  const flush = (): void => {
    if (buffer.length === 0) return;
    const batch = buffer;
    try {
      snapshotsWritten += writeBatch(batch);
      buffer = [];
      failedAttempts = 0;
    } catch (err) {
      failedAttempts += 1;
      if (failedAttempts >= MAX_FLUSH_ATTEMPTS) {
        buffer = [];
        snapshotsDropped += batch.length;
        failedAttempts = 0;
        logger.error({ err, rows: batch.length }, 'snapshot batch could not be written; dropped');
      } else {
        logger.warn({ err, rows: batch.length }, 'snapshot batch write failed; will retry');
      }
    }
  };

  return {
    startSession: () => {
      if (sessionId !== undefined) throw new Error('curve store: session already started');
      sessionId = BigInt(insertSession.run(clock.now().getTime()).lastInsertRowid);
    },
    endSession: (reason) => {
      flush();
      closeSession.run(clock.now().getTime(), reason, requireSession());
    },
    recordLaunch: (launch) => {
      insertLaunch.run(
        launch.mint,
        launch.internalId,
        launch.creatorWallet,
        launch.detectedAt.getTime(),
        requireSession(),
      );
    },
    recordSnapshot: (snapshot) => {
      if (!fitsI64(snapshot.state)) {
        snapshotsRefused += 1;
        logger.warn({ mint: snapshot.mint }, 'snapshot reserve outside 64-bit range; refused');
        return;
      }
      if (!described.has(snapshot.mint)) {
        described.add(snapshot.mint);
        describeCurve.run(
          snapshot.curveAddress,
          classifyBondingCurve(snapshot.state),
          snapshot.state.quoteMint,
          snapshot.mint,
        );
      }
      buffer.push(snapshot);
      if (buffer.length >= MAX_BATCH_ROWS) flush();
    },
    recordTrackingEnded: (ended) => {
      described.delete(ended.mint);
      endLaunch.run(
        ended.curveAddress,
        ended.endedAt.getTime(),
        ended.reason,
        ended.snapshots,
        ended.decodeFailures,
        ended.mint,
      );
    },
    recordMigration: (migration) => {
      insertMigration.run(migration.mint, migration.signature, migration.reportedAt.getTime());
    },
    recordFeedGap: (feed, droppedAt, restoredAt) => {
      insertFeedGap.run(requireSession(), feed, droppedAt.getTime(), restoredAt.getTime());
    },
    flush,
    start: async (signal) => {
      while (!signal.aborted) {
        try {
          await clock.sleep(FLUSH_INTERVAL_MS, { signal });
        } catch {
          break;
        }
        flush();
      }
      flush();
    },
    stats: () => ({
      buffered: buffer.length,
      snapshotsWritten,
      snapshotsDropped,
      snapshotsRefused,
    }),
  };
};
