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

export type PeriodCounts = {
  readonly launchesByClass: Readonly<Record<string, number>>;
  readonly migratedWhileTracked: number;
  readonly migrationsReported: number;
  readonly gaps: readonly {
    readonly feed: Feed;
    readonly count: number;
    readonly downMs: number;
  }[];
};

export type CurveStore = {
  readonly startSession: () => void;
  readonly endSession: (reason: string) => void;
  readonly recordLaunch: (launch: LaunchDetected) => void;
  readonly recordSnapshot: (snapshot: CurveSnapshotObserved) => void;
  readonly recordTrackingEnded: (ended: CurveTrackingEnded) => void;
  readonly recordMigration: (migration: MigrationReported) => void;
  readonly recordFeedDropped: (feed: Feed, at: Date) => void;
  readonly recordFeedRestored: (feed: Feed, at: Date) => void;
  readonly flush: () => void;
  readonly start: (signal: AbortSignal) => Promise<void>;
  readonly stats: () => CurveStoreStats;
  readonly countPeriod: (from: Date, to: Date) => PeriodCounts;
};

export type CurveStoreConfig = {
  readonly db: Database.Database;
  readonly clock: Clock;
  readonly logger: Logger;
};

type Launch = { readonly id: bigint; described: boolean };
type Pending = { readonly launch: Launch; readonly snapshot: CurveSnapshotObserved };

const inI64 = (value: bigint): boolean => value >= 0n && value <= I64_MAX;

const fitsColumns = (snapshot: CurveSnapshotObserved): boolean => {
  const { state } = snapshot;
  return (
    Number.isFinite(snapshot.observedAt.getTime()) &&
    [
      snapshot.slot,
      state.virtualTokenReserves,
      state.virtualQuoteReserves,
      state.realTokenReserves,
      state.realQuoteReserves,
      state.tokenTotalSupply,
    ].every(inI64)
  );
};

export const createCurveStore = (config: CurveStoreConfig): CurveStore => {
  const { db, clock, logger } = config;

  const insertSession = db.prepare('INSERT INTO sessions (started_at_ms) VALUES (?)');
  const closeSession = db.prepare(`
    UPDATE sessions
       SET ended_at_ms = ?, end_reason = ?,
           snapshots_written = ?, snapshots_dropped = ?, snapshots_refused = ?
     WHERE id = ?
  `);
  const insertLaunch = db.prepare(`
    INSERT INTO launches (mint, internal_id, creator_wallet, detected_at_ms, session_id)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (mint) DO NOTHING
  `);
  const launchIdOf = db.prepare('SELECT id FROM launches WHERE mint = ?');
  const describeCurve = db.prepare(
    'UPDATE launches SET curve_address = ?, curve_class = ?, quote_mint = ? WHERE id = ?',
  );
  const endLaunch = db.prepare(`
    UPDATE launches
       SET curve_address = ?, ended_at_ms = ?, end_reason = ?,
           snapshots_emitted = ?, decode_failures = ?
     WHERE mint = ?
  `);
  const insertSnapshot = db.prepare(`
    INSERT INTO curve_snapshots
      (launch_id, slot, observed_at_ms, source, virtual_token_reserves, virtual_quote_reserves,
       real_token_reserves, real_quote_reserves, token_total_supply, complete)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (launch_id, slot) DO NOTHING
  `);
  const insertMigration = db.prepare(`
    INSERT INTO pump_migrations (mint, signature, reported_at_ms) VALUES (?, ?, ?)
    ON CONFLICT (mint, signature) DO NOTHING
  `);
  const openFeedGap = db.prepare(
    'INSERT INTO feed_gaps (session_id, feed, dropped_at_ms) VALUES (?, ?, ?)',
  );
  const closeFeedGap = db.prepare(`
    UPDATE feed_gaps SET restored_at_ms = ?
     WHERE session_id = ? AND feed = ? AND restored_at_ms IS NULL
  `);

  const launchesByClass = db.prepare(`
    SELECT coalesce(curve_class, 'unknown') AS class, count(*) AS n FROM launches
     WHERE detected_at_ms >= ? AND detected_at_ms < ? GROUP BY 1
  `);
  const migratedCount = db.prepare(`
    SELECT count(*) AS n FROM launches
     WHERE end_reason = 'migrated' AND ended_at_ms >= ? AND ended_at_ms < ?
  `);
  const migrationsReported = db.prepare(`
    SELECT count(*) AS n FROM pump_migrations WHERE reported_at_ms >= ? AND reported_at_ms < ?
  `);
  const gapTotals = db.prepare(`
    SELECT feed, count(*) AS n,
           sum(min(coalesce(restored_at_ms, :to), :to) - max(dropped_at_ms, :from)) AS down_ms
      FROM feed_gaps
     WHERE session_id = :session AND dropped_at_ms < :to AND coalesce(restored_at_ms, :to) > :from
     GROUP BY feed ORDER BY feed
  `);

  const writeBatch = db.transaction(
    (batch: readonly Pending[]): { inserted: number; describedNow: ReadonlySet<Launch> } => {
      const describedNow = new Set<Launch>();
      let inserted = 0;
      for (const { launch, snapshot } of batch) {
        const { state } = snapshot;
        if (!launch.described && !describedNow.has(launch)) {
          describedNow.add(launch);
          describeCurve.run(
            snapshot.curveAddress,
            classifyBondingCurve(state),
            state.quoteMint,
            launch.id,
          );
        }
        inserted += insertSnapshot.run(
          launch.id,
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
      return { inserted, describedNow };
    },
  );

  let sessionId: bigint | undefined;
  const launches = new Map<string, Launch>();
  let buffer: Pending[] = [];
  let failedAttempts = 0;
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
      // Marked only once the transaction has committed: a failed COMMIT rolls the description back too.
      const { inserted, describedNow } = writeBatch(batch);
      for (const launch of describedNow) launch.described = true;
      snapshotsWritten += inserted;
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

  const refuse = (snapshot: CurveSnapshotObserved, reason: string): void => {
    snapshotsRefused += 1;
    logger.warn({ mint: snapshot.mint, reason }, 'snapshot refused');
  };

  return {
    startSession: () => {
      if (sessionId !== undefined) throw new Error('curve store: session already started');
      sessionId = BigInt(insertSession.run(clock.now().getTime()).lastInsertRowid);
    },
    endSession: (reason) => {
      const id = requireSession();
      flush();
      flush();
      closeSession.run(
        clock.now().getTime(),
        reason,
        snapshotsWritten,
        snapshotsDropped,
        snapshotsRefused,
        id,
      );
    },
    recordLaunch: (launch) => {
      insertLaunch.run(
        launch.mint,
        launch.internalId,
        launch.creatorWallet,
        launch.detectedAt.getTime(),
        requireSession(),
      );
      const row = launchIdOf.get(launch.mint) as { id: bigint };
      launches.set(launch.mint, { id: row.id, described: false });
    },
    recordSnapshot: (snapshot) => {
      const launch = launches.get(snapshot.mint);
      if (launch === undefined) return refuse(snapshot, 'no launch recorded for this mint');
      if (!fitsColumns(snapshot)) return refuse(snapshot, 'value outside 64-bit range');
      buffer.push({ launch, snapshot });
      if (buffer.length >= MAX_BATCH_ROWS && failedAttempts === 0) flush();
    },
    recordTrackingEnded: (ended) => {
      launches.delete(ended.mint);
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
    recordFeedDropped: (feed, at) => {
      openFeedGap.run(requireSession(), feed, at.getTime());
    },
    recordFeedRestored: (feed, at) => {
      closeFeedGap.run(at.getTime(), requireSession(), feed);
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
    countPeriod: (from, to) => {
      const range = [from.getTime(), to.getTime()] as const;
      const classes = launchesByClass.all(...range) as { class: string; n: bigint }[];
      const migrated = migratedCount.get(...range) as { n: bigint };
      const reported = migrationsReported.get(...range) as { n: bigint };
      const gaps = gapTotals.all({
        from: range[0],
        to: range[1],
        session: requireSession(),
      }) as { feed: Feed; n: bigint; down_ms: bigint }[];
      return {
        launchesByClass: Object.fromEntries(classes.map((row) => [row.class, Number(row.n)])),
        migratedWhileTracked: Number(migrated.n),
        migrationsReported: Number(reported.n),
        gaps: gaps.map((row) => ({
          feed: row.feed,
          count: Number(row.n),
          downMs: Number(row.down_ms),
        })),
      };
    },
  };
};
