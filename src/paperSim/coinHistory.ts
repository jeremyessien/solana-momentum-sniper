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
  readonly creationBlock: number;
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

type SessionSpan = {
  readonly id: number;
  readonly startedAtMs: number;
  readonly dataEndMs: number;
};

// A session that crashed has no end time, so its data is taken to end at the last snapshot observed
// before the next session started. The last session may still be running.
const readSessionSpans = (db: Database.Database): readonly SessionSpan[] => {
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
  return sessions.map((session, i) => {
    const next = sessions[i + 1];
    let dataEndMs = session.endedAtMs;
    if (dataEndMs === undefined) {
      if (next === undefined) dataEndMs = Number.MAX_SAFE_INTEGER;
      else {
        const row = lastObserved.get(session.startedAtMs, next.startedAtMs) as { t: bigint | null };
        dataEndMs = optionalNumber(row.t) ?? session.startedAtMs;
      }
    }
    return { id: session.id, startedAtMs: session.startedAtMs, dataEndMs };
  });
};

// A gap never closed lasts until its session's data ends; after that, the hole between sessions
// takes over.
const capOpenGap = (
  spans: readonly SessionSpan[],
  sessionId: number,
  fromMs: number,
  closedAtMs: number | undefined,
): TimeInterval => {
  const toMs =
    closedAtMs ?? spans.find((s) => s.id === sessionId)?.dataEndMs ?? Number.MAX_SAFE_INTEGER;
  return { fromMs, toMs: Math.max(fromMs, toMs) };
};

// Holes every coin shares: the times no session was recording, and Helius gaps within a session.
export const readDataHoles = (db: Database.Database): readonly TimeInterval[] => {
  const spans = readSessionSpans(db);
  const holes: TimeInterval[] = [];
  for (const [i, span] of spans.entries()) {
    const next = spans[i + 1];
    if (next !== undefined && next.startedAtMs > span.dataEndMs) {
      holes.push({ fromMs: span.dataEndMs, toMs: next.startedAtMs });
    }
  }
  const gaps = db
    .prepare(
      `SELECT session_id, dropped_at_ms, restored_at_ms FROM feed_gaps WHERE feed = 'helius'`,
    )
    .safeIntegers(true)
    .all() as { session_id: bigint; dropped_at_ms: bigint; restored_at_ms: bigint | null }[];
  for (const gap of gaps) {
    holes.push(
      capOpenGap(
        spans,
        asNumber(gap.session_id),
        asNumber(gap.dropped_at_ms),
        optionalNumber(gap.restored_at_ms),
      ),
    );
  }
  return holes.sort((a, b) => a.fromMs - b.fromMs);
};

// Holes only the coins created in one block share: the block was refused, or was waiting for its
// subscription to be confirmed again after a reconnect. Databases before schema 4 have none.
export const readBlockHoles = (
  db: Database.Database,
): ReadonlyMap<number, readonly TimeInterval[]> => {
  const byBlock = new Map<number, TimeInterval[]>();
  const table = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'block_gaps'")
    .get();
  if (table === undefined) return byBlock;
  const spans = readSessionSpans(db);
  const rows = db
    .prepare('SELECT session_id, block, opened_at_ms, confirmed_at_ms FROM block_gaps')
    .safeIntegers(true)
    .all() as {
    session_id: bigint;
    block: bigint;
    opened_at_ms: bigint;
    confirmed_at_ms: bigint | null;
  }[];
  for (const row of rows) {
    const block = asNumber(row.block);
    const hole = capOpenGap(
      spans,
      asNumber(row.session_id),
      asNumber(row.opened_at_ms),
      optionalNumber(row.confirmed_at_ms),
    );
    byBlock.set(block, [...(byBlock.get(block) ?? []), hole]);
  }
  return byBlock;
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
  const launch = db
    .prepare('SELECT detected_at_ms, creation_slot FROM launches WHERE id = ?')
    .safeIntegers(true);
  const snapshots = db
    .prepare(
      `SELECT slot, observed_at_ms, virtual_token_reserves, virtual_quote_reserves,
              real_token_reserves, real_quote_reserves, complete
       FROM curve_snapshots WHERE launch_id = ? AND observed_at_ms <= ?
       ORDER BY observed_at_ms, id`,
    )
    .safeIntegers(true);

  return (launchId: number): Result<CoinHistory, ReadError> => {
    const row = launch.get(launchId) as
      | { detected_at_ms: bigint; creation_slot: bigint | null }
      | undefined;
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
    const creationBlock = row.creation_slot === null ? -1 : asNumber(row.creation_slot >> 8n);
    return ok({ launchId, detectedAtMs, creationBlock, windowEndMs, snapshots: out });
  };
};
