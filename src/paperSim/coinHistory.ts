import type Database from 'better-sqlite3';
import { TRACKING_WINDOW_MS } from '../curveTracker/curveTracker.js';
import { err, ok, type Result } from '../shared/result.js';
import type { CurveReserves } from './curveQuote.js';

export type CurveSnapshot = {
  readonly slot: number;
  readonly observedAtMs: number;
  readonly reserves: CurveReserves;
  readonly complete: boolean;
};

export type CoinHistory = {
  readonly launchId: number;
  readonly detectedAtMs: number;
  readonly windowEndMs: number;
  // In observed order, which within a coin is also slot order.
  readonly snapshots: readonly CurveSnapshot[];
};

export type TimeInterval = { readonly fromMs: number; readonly toMs: number };

export type TradableCoins = {
  readonly launchIds: readonly number[];
  readonly dataEndMs: number;
  readonly excluded: {
    readonly late: number;
    readonly pumpportal: number;
    readonly notStandard: number;
    readonly windowNotOver: number;
  };
};

export type ReadError =
  | { readonly kind: 'unknown_launch'; readonly launchId: number }
  | { readonly kind: 'no_snapshots'; readonly launchId: number };

// Every statement asks for bigint whatever the handle's default, and times and ids are narrowed
// here. Past 2^53 in those means a corrupt file, not a case to handle.
const asNumber = (value: bigint): number => {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new RangeError(`${value} is not a safe integer`);
  return n;
};

const optionalNumber = (value: bigint | null): number | undefined =>
  value === null ? undefined : asNumber(value);

export const listTradableCoins = (db: Database.Database): TradableCoins => {
  const end = db
    .prepare('SELECT max(observed_at_ms) AS t FROM curve_snapshots')
    .safeIntegers(true)
    .get() as { t: bigint | null };
  const dataEndMs = optionalNumber(end.t) ?? 0;
  const rows = db
    .prepare(
      'SELECT id, detection, curve_class, detected_at_ms FROM launches ORDER BY detected_at_ms, id',
    )
    .safeIntegers(true)
    .all() as {
    id: bigint;
    detection: string;
    curve_class: string | null;
    detected_at_ms: bigint;
  }[];
  const launchIds: number[] = [];
  const excluded = { late: 0, pumpportal: 0, notStandard: 0, windowNotOver: 0 };
  for (const row of rows) {
    if (row.detection === 'late') excluded.late++;
    else if (row.detection !== 'created') excluded.pumpportal++;
    else if (row.curve_class !== 'standard') excluded.notStandard++;
    else if (asNumber(row.detected_at_ms) + TRACKING_WINDOW_MS > dataEndMs)
      excluded.windowNotOver++;
    else launchIds.push(asNumber(row.id));
  }
  return { launchIds, dataEndMs, excluded };
};

// Holes are the times no session was recording, and Helius gaps within a session. A session that
// crashed has no end time, so its data is taken to end at the last snapshot observed before the next
// session started.
export const readDataHoles = (db: Database.Database): readonly TimeInterval[] => {
  const sessions = (
    db
      .prepare('SELECT id, started_at_ms, ended_at_ms FROM sessions ORDER BY started_at_ms, id')
      .safeIntegers(true)
      .all() as { id: bigint; started_at_ms: bigint; ended_at_ms: bigint | null }[]
  ).map((row) => ({
    id: asNumber(row.id),
    startedAtMs: asNumber(row.started_at_ms),
    endedAtMs: optionalNumber(row.ended_at_ms),
  }));
  const lastObserved = db
    .prepare(
      'SELECT max(observed_at_ms) AS t FROM curve_snapshots WHERE observed_at_ms >= ? AND observed_at_ms < ?',
    )
    .safeIntegers(true);
  const holes: TimeInterval[] = [];
  // Where each session's data ends; the last session may still be running.
  const dataEndBySession = new Map<number, number>();
  for (const [i, session] of sessions.entries()) {
    const next = sessions[i + 1];
    if (next === undefined) {
      dataEndBySession.set(session.id, session.endedAtMs ?? Number.MAX_SAFE_INTEGER);
      break;
    }
    let endMs = session.endedAtMs;
    if (endMs === undefined) {
      const row = lastObserved.get(session.startedAtMs, next.startedAtMs) as { t: bigint | null };
      endMs = optionalNumber(row.t) ?? session.startedAtMs;
    }
    dataEndBySession.set(session.id, endMs);
    if (next.startedAtMs > endMs) holes.push({ fromMs: endMs, toMs: next.startedAtMs });
  }
  const gaps = db
    .prepare(
      `SELECT session_id, dropped_at_ms, restored_at_ms FROM feed_gaps WHERE feed = 'helius'`,
    )
    .safeIntegers(true)
    .all() as { session_id: bigint; dropped_at_ms: bigint; restored_at_ms: bigint | null }[];
  for (const gap of gaps) {
    const fromMs = asNumber(gap.dropped_at_ms);
    // A gap never restored lasts until its session's data ends; after that, the hole between
    // sessions takes over.
    const toMs =
      optionalNumber(gap.restored_at_ms) ??
      dataEndBySession.get(asNumber(gap.session_id)) ??
      Number.MAX_SAFE_INTEGER;
    holes.push({ fromMs, toMs: Math.max(fromMs, toMs) });
  }
  return holes.sort((a, b) => a.fromMs - b.fromMs);
};

type SnapshotRow = {
  slot: bigint;
  observed_at_ms: bigint;
  virtual_token_reserves: bigint;
  virtual_quote_reserves: bigint;
  real_token_reserves: bigint;
  real_quote_reserves: bigint;
  complete: bigint;
};

export const createCoinReader = (db: Database.Database) => {
  const launch = db.prepare('SELECT detected_at_ms FROM launches WHERE id = ?').safeIntegers(true);
  const snapshots = db
    .prepare(
      `SELECT slot, observed_at_ms, virtual_token_reserves, virtual_quote_reserves,
              real_token_reserves, real_quote_reserves, complete
       FROM curve_snapshots WHERE launch_id = ? AND observed_at_ms <= ?
       ORDER BY observed_at_ms, id`,
    )
    .safeIntegers(true);

  return (launchId: number): Result<CoinHistory, ReadError> => {
    const row = launch.get(launchId) as { detected_at_ms: bigint } | undefined;
    if (row === undefined) return err({ kind: 'unknown_launch', launchId });
    const detectedAtMs = asNumber(row.detected_at_ms);
    const windowEndMs = detectedAtMs + TRACKING_WINDOW_MS;
    const rows = snapshots.all(launchId, windowEndMs) as SnapshotRow[];
    if (rows.length === 0) return err({ kind: 'no_snapshots', launchId });
    const out: CurveSnapshot[] = rows.map((r) => ({
      slot: asNumber(r.slot),
      observedAtMs: asNumber(r.observed_at_ms),
      reserves: {
        virtualTokenReserves: r.virtual_token_reserves,
        virtualQuoteReserves: r.virtual_quote_reserves,
        realTokenReserves: r.real_token_reserves,
        realQuoteReserves: r.real_quote_reserves,
      },
      complete: r.complete === 1n,
    }));
    return ok({ launchId, detectedAtMs, windowEndMs, snapshots: out });
  };
};
