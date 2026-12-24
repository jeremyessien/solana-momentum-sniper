import type Database from 'better-sqlite3';
import { classifyBondingCurve } from '../../shared/bondingCurveState.js';
import type { CurveSnapshotObserved, CurveTrackingEnded } from '../../shared/curveTracking.js';
import type { LaunchDetected } from '../../shared/launchDetected.js';
import type { Clock } from '../clock/clock.js';
import type { Logger } from '../logger/logger.js';

export const FLUSH_INTERVAL_MS = 1_000;
export const MAX_BATCH_ROWS = 500;
const MAX_FLUSH_ATTEMPTS = 2;
const I64_MAX = 2n ** 63n - 1n;

export type Feed = 'helius';

export type CurveStoreStats = {
  readonly buffered: number;
  readonly snapshotsWritten: number;
  readonly snapshotsDropped: number;
  readonly snapshotsRefused: number;
  readonly snapshotsDuplicate: number;
  // Writes that failed in the database; each is logged.
  readonly writeFailures: number;
  readonly writesAfterEnd: number;
  readonly endsWithoutLaunch: number;
};

export type PeriodCounts = {
  readonly launchesByDetection: Readonly<Record<string, number>>;
  readonly migratedWhileTracked: number;
  readonly gaps: readonly {
    readonly feed: Feed;
    readonly count: number;
    readonly downMs: number;
  }[];
};

export type BlockGapReason = 'refused' | 'resubscribing';

export type CrashedSessionsClosed = { readonly sessions: number; readonly launches: number };

// Record methods never throw for a database error: they log it and count it in writeFailures, since
// a caller could do nothing else with it. Writing without a session is a bug, and still throws.
export type CurveStore = {
  // Closes any earlier session left open by a crash before opening a new one.
  readonly startSession: () => CrashedSessionsClosed;
  readonly endSession: (reason: string) => void;
  readonly recordLaunch: (launch: LaunchDetected) => void;
  readonly recordSnapshot: (snapshot: CurveSnapshotObserved) => void;
  readonly recordTrackingEnded: (ended: CurveTrackingEnded) => void;
  readonly recordFeedDropped: (feed: Feed, at: Date) => void;
  readonly recordFeedRestored: (feed: Feed, at: Date) => void;
  // A stretch the feed went unread while it looked connected, written already closed so it never
  // closes or is closed by an outage still open.
  readonly recordFeedPaused: (feed: Feed, from: Date, to: Date) => void;
  readonly recordBlocksWaiting: (
    blocks: readonly bigint[],
    reason: BlockGapReason,
    at: Date,
  ) => void;
  readonly recordBlockConfirmed: (block: bigint, at: Date) => void;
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
  const allSessions = db
    .prepare('SELECT id, started_at_ms, ended_at_ms FROM sessions ORDER BY started_at_ms, id')
    .safeIntegers(true);
  // The rule the simulator applies too: a crashed session's data ends at the last snapshot observed
  // before the next session started, or at its own start if it observed none.
  const lastObservedBetween = db
    .prepare(
      'SELECT max(observed_at_ms) AS t FROM curve_snapshots WHERE observed_at_ms >= ? AND observed_at_ms < ?',
    )
    .safeIntegers(true);
  const markSessionCrashed = db.prepare(
    "UPDATE sessions SET ended_at_ms = ?, end_reason = 'crashed' WHERE id = ?",
  );
  const stopOpenLaunches = db.prepare(
    "UPDATE launches SET ended_at_ms = ?, end_reason = 'stopped' WHERE session_id = ? AND ended_at_ms IS NULL",
  );
  const closeCrashedSessions = db.transaction((nowMs: number): CrashedSessionsClosed => {
    let sessions = 0;
    let launches = 0;
    const rows = allSessions.all() as {
      id: bigint;
      started_at_ms: bigint;
      ended_at_ms: bigint | null;
    }[];
    for (const [i, session] of rows.entries()) {
      if (session.ended_at_ms !== null) continue;
      // The newest one ends before the session about to start, as it will in the simulator.
      const nextStart = rows[i + 1]?.started_at_ms ?? BigInt(nowMs);
      const last = lastObservedBetween.get(session.started_at_ms, nextStart) as {
        t: bigint | null;
      };
      const endedAtMs = last.t ?? session.started_at_ms;
      markSessionCrashed.run(endedAtMs, session.id);
      launches += stopOpenLaunches.run(endedAtMs, session.id).changes;
      sessions += 1;
    }
    return { sessions, launches };
  });
  const closeSession = db.prepare(`
    UPDATE sessions
       SET ended_at_ms = ?, end_reason = ?,
           snapshots_written = ?, snapshots_dropped = ?, snapshots_refused = ?
     WHERE id = ?
  `);
  // A curve seen again after a restart keeps its first row, so its snapshots stay together.
  const insertLaunch = db.prepare(`
    INSERT INTO launches
      (curve_address, internal_id, creator_wallet, detected_at_ms, session_id, detection, creation_slot)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (curve_address) DO NOTHING
  `);
  const launchIdOf = db.prepare('SELECT id FROM launches WHERE curve_address = ?');
  const describeCurve = db.prepare(
    'UPDATE launches SET curve_class = ?, quote_mint = ? WHERE id = ?',
  );
  // A curve picked up again after a restart adds to its row; the restart itself shows in sessions.
  const endLaunch = db.prepare(`
    UPDATE launches
       SET ended_at_ms = ?, end_reason = ?,
           snapshots_emitted = coalesce(snapshots_emitted, 0) + ?,
           decode_failures = coalesce(decode_failures, 0) + ?
     WHERE curve_address = ?
  `);
  const insertSnapshot = db.prepare(`
    INSERT INTO curve_snapshots
      (launch_id, slot, observed_at_ms, source, virtual_token_reserves, virtual_quote_reserves,
       real_token_reserves, real_quote_reserves, token_total_supply, complete)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (launch_id, slot) DO NOTHING
  `);
  const openFeedGap = db.prepare(
    'INSERT INTO feed_gaps (session_id, feed, dropped_at_ms) VALUES (?, ?, ?)',
  );
  const insertClosedFeedGap = db.prepare(
    'INSERT INTO feed_gaps (session_id, feed, dropped_at_ms, restored_at_ms) VALUES (?, ?, ?, ?)',
  );
  const closeFeedGap = db.prepare(`
    UPDATE feed_gaps SET restored_at_ms = ?
     WHERE session_id = ? AND feed = ? AND restored_at_ms IS NULL
  `);

  const openBlockGap = db.prepare(`
    INSERT INTO block_gaps (session_id, block, reason, opened_at_ms)
    SELECT :session, :block, :reason, :at
     WHERE NOT EXISTS (SELECT 1 FROM block_gaps
                        WHERE session_id = :session AND block = :block AND confirmed_at_ms IS NULL)
  `);
  const openBlockGaps = db.transaction(
    (session: bigint, blocks: readonly bigint[], reason: BlockGapReason, at: number) => {
      for (const block of blocks) openBlockGap.run({ session, block, reason, at });
    },
  );
  const closeBlockGap = db.prepare(`
    UPDATE block_gaps SET confirmed_at_ms = ?
     WHERE session_id = ? AND block = ? AND confirmed_at_ms IS NULL
  `);

  const launchesByDetection = db.prepare(`
    SELECT detection, count(*) AS n FROM launches
     WHERE detected_at_ms >= ? AND detected_at_ms < ? GROUP BY 1
  `);
  const migratedCount = db.prepare(`
    SELECT count(*) AS n FROM launches
     WHERE end_reason = 'migrated' AND ended_at_ms >= ? AND ended_at_ms < ?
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
          describeCurve.run(classifyBondingCurve(state), state.quoteMint, launch.id);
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
  let snapshotsDuplicate = 0;
  let writeFailures = 0;
  let writesAfterEnd = 0;
  let endsWithoutLaunch = 0;
  let ended = false;

  const requireSession = (): bigint => {
    if (sessionId === undefined) throw new Error('curve store: no session started');
    return sessionId;
  };

  // Once the session has ended its counts are written, so a late row would sit outside them.
  const open = (what: string): boolean => {
    if (!ended) return true;
    writesAfterEnd += 1;
    if (writesAfterEnd === 1) logger.warn({ what }, 'write after the session ended; not recorded');
    return false;
  };

  const guarded = (what: string, write: () => void): void => {
    try {
      write();
    } catch (err) {
      writeFailures += 1;
      logger.error({ err, what }, 'store write failed');
    }
  };

  const flush = (): void => {
    if (buffer.length === 0) return;
    const batch = buffer;
    try {
      // Marked only once the transaction has committed: a failed COMMIT rolls the description back too.
      const { inserted, describedNow } = writeBatch(batch);
      for (const launch of describedNow) launch.described = true;
      snapshotsWritten += inserted;
      snapshotsDuplicate += batch.length - inserted;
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

  // A curve whose launch failed to write is refused on every snapshot until tracking ends, so only
  // its first refusal is logged.
  const refusedCurves = new Set<string>();
  const refuse = (snapshot: CurveSnapshotObserved, reason: string): void => {
    snapshotsRefused += 1;
    if (refusedCurves.has(snapshot.curveAddress)) return;
    refusedCurves.add(snapshot.curveAddress);
    logger.warn({ curveAddress: snapshot.curveAddress, reason }, 'snapshot refused');
  };

  let flushing = false;
  return {
    startSession: () => {
      if (sessionId !== undefined) throw new Error('curve store: session already started');
      const nowMs = clock.now().getTime();
      const closed = closeCrashedSessions(nowMs);
      sessionId = BigInt(insertSession.run(nowMs).lastInsertRowid);
      return closed;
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
      ended = true;
    },
    recordLaunch: (launch) => {
      const session = requireSession();
      if (!open('launch')) return;
      guarded('launch', () => {
        insertLaunch.run(
          launch.curveAddress,
          launch.internalId,
          launch.creatorWallet,
          launch.detectedAt.getTime(),
          session,
          launch.detection,
          launch.creationSlot,
        );
        const row = launchIdOf.get(launch.curveAddress) as { id: bigint };
        launches.set(launch.curveAddress, { id: row.id, described: false });
      });
    },
    recordSnapshot: (snapshot) => {
      if (!open('snapshot')) return;
      const launch = launches.get(snapshot.curveAddress);
      if (launch === undefined) return refuse(snapshot, 'no launch recorded for this curve');
      if (!fitsColumns(snapshot)) return refuse(snapshot, 'value outside 64-bit range');
      buffer.push({ launch, snapshot });
      if (buffer.length >= MAX_BATCH_ROWS && failedAttempts === 0) flush();
    },
    recordTrackingEnded: (trackingEnded) => {
      requireSession();
      if (!open('tracking ended')) return;
      launches.delete(trackingEnded.curveAddress);
      refusedCurves.delete(trackingEnded.curveAddress);
      guarded('tracking ended', () => {
        const { changes } = endLaunch.run(
          trackingEnded.endedAt.getTime(),
          trackingEnded.reason,
          trackingEnded.snapshots,
          trackingEnded.decodeFailures,
          trackingEnded.curveAddress,
        );
        if (changes === 0) {
          endsWithoutLaunch += 1;
          logger.warn(
            { curveAddress: trackingEnded.curveAddress, reason: trackingEnded.reason },
            'tracking ended for a curve with no launch row',
          );
        }
      });
    },
    recordFeedDropped: (feed, at) => {
      const session = requireSession();
      if (!open('feed dropped')) return;
      guarded('feed dropped', () => openFeedGap.run(session, feed, at.getTime()));
    },
    recordFeedRestored: (feed, at) => {
      const session = requireSession();
      if (!open('feed restored')) return;
      guarded('feed restored', () => closeFeedGap.run(at.getTime(), session, feed));
    },
    recordFeedPaused: (feed, from, to) => {
      const session = requireSession();
      if (!open('feed paused')) return;
      guarded('feed paused', () =>
        insertClosedFeedGap.run(session, feed, from.getTime(), to.getTime()),
      );
    },
    recordBlocksWaiting: (blocks, reason, at) => {
      const session = requireSession();
      if (!open('blocks waiting')) return;
      guarded('blocks waiting', () => openBlockGaps(session, blocks, reason, at.getTime()));
    },
    recordBlockConfirmed: (block, at) => {
      const session = requireSession();
      if (!open('block confirmed')) return;
      guarded('block confirmed', () => closeBlockGap.run(at.getTime(), session, block));
    },
    flush,
    start: async (signal) => {
      if (flushing) throw new Error('curve store already started');
      flushing = true;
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
      snapshotsDuplicate,
      writeFailures,
      writesAfterEnd,
      endsWithoutLaunch,
    }),
    countPeriod: (from, to) => {
      const range = [from.getTime(), to.getTime()] as const;
      const detections = launchesByDetection.all(...range) as { detection: string; n: bigint }[];
      const migrated = migratedCount.get(...range) as { n: bigint };
      const gaps = gapTotals.all({
        from: range[0],
        to: range[1],
        session: requireSession(),
      }) as { feed: Feed; n: bigint; down_ms: bigint }[];
      return {
        launchesByDetection: Object.fromEntries(
          detections.map((row) => [row.detection, Number(row.n)]),
        ),
        migratedWhileTracked: Number(migrated.n),
        gaps: gaps.map((row) => ({
          feed: row.feed,
          count: Number(row.n),
          downMs: Number(row.down_ms),
        })),
      };
    },
  };
};
