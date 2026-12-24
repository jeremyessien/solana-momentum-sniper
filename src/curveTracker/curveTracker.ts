import type { Clock } from '../infrastructure/clock/clock.js';
import type {
  AccountSubscriptionEvent,
  SubscribeOutcome,
} from '../infrastructure/solana/accountSubscriptionConnection.js';
import type { BondingCurveDecodeError } from '../shared/bondingCurveState.js';
import type {
  CurveSnapshotObserved,
  CurveTrackingEnded,
  CurveTrackingEndReason,
} from '../shared/curveTracking.js';
import type { LaunchDetected } from '../shared/launchDetected.js';
import { curveAddressOf } from './curveAddress.js';
import { isMigrated } from './curveProgress.js';
import { decodeBondingCurve } from './decodeBondingCurve.js';

export const TRACKING_WINDOW_MS = 30 * 60_000;
export const SWEEP_INTERVAL_MS = 5_000;
const INITIAL_READ_ATTEMPTS = 4;
const BACKFILL_BATCH_SIZE = 100;

export type CurveTrackerEvent =
  | { readonly type: 'snapshot'; readonly snapshot: CurveSnapshotObserved }
  | { readonly type: 'ended'; readonly ended: CurveTrackingEnded }
  | {
      readonly type: 'decode_failed';
      readonly mint: string;
      readonly curveAddress: string;
      readonly error: BondingCurveDecodeError;
      readonly bytes: number;
    };

export type CurveSubscriptions = {
  readonly subscribe: (address: string) => SubscribeOutcome;
  readonly unsubscribe: (address: string) => void;
};

export type FetchedAccount = { readonly slot: bigint; readonly dataBase64: string | null };

export type CurveReadSource = 'initial_read' | 'backfill';

// Must time out on its own: reads go out one at a time, so a read that never settles holds up the rest.
export type FetchCurveAccounts = (
  addresses: readonly string[],
  source: CurveReadSource,
) => Promise<ReadonlyMap<string, FetchedAccount>>;

export type CurveTrackerStats = {
  readonly tracking: number;
  readonly decodeFailures: number;
  readonly refusedAtCapacity: number;
  readonly subscribeFailures: number;
  readonly readFailures: number;
  readonly consumerFailures: number;
};

export type CurveTrackerConfig = {
  readonly clock: Clock;
  readonly subscriptions: CurveSubscriptions;
  readonly fetchAccounts: FetchCurveAccounts;
  readonly emit: (event: CurveTrackerEvent) => void;
  readonly trackingWindowMs?: number;
};

export type CurveTracker = {
  readonly track: (launch: LaunchDetected) => Promise<void>;
  readonly handle: (event: AccountSubscriptionEvent) => void;
  readonly start: (signal: AbortSignal) => Promise<void>;
  readonly stats: () => CurveTrackerStats;
};

type TrackedCurve = {
  readonly mint: string;
  readonly curveAddress: string;
  readonly startedAtMs: number;
  lastSlot: bigint;
  snapshots: number;
  decodeFailures: number;
  initialReadsLeft: number;
  confirmed: boolean;
};

export const createCurveTracker = (config: CurveTrackerConfig): CurveTracker => {
  const { clock, subscriptions, fetchAccounts, emit } = config;
  const windowMs = config.trackingWindowMs ?? TRACKING_WINDOW_MS;
  const byCurve = new Map<string, TrackedCurve>();
  const trackedMints = new Set<string>();
  let decodeFailures = 0;
  let refusedAtCapacity = 0;
  let subscribeFailures = 0;
  let readFailures = 0;
  let consumerFailures = 0;
  let stopped = false;

  const end = (curve: TrackedCurve, reason: CurveTrackingEndReason): void => {
    if (byCurve.get(curve.curveAddress) !== curve) return;
    byCurve.delete(curve.curveAddress);
    trackedMints.delete(curve.mint);
    subscriptions.unsubscribe(curve.curveAddress);
    try {
      emit({
        type: 'ended',
        ended: {
          mint: curve.mint,
          curveAddress: curve.curveAddress,
          reason,
          endedAt: clock.now(),
          snapshots: curve.snapshots,
          decodeFailures: curve.decodeFailures,
        },
      });
    } catch {
      consumerFailures += 1;
    }
  };

  const accept = (
    curve: TrackedCurve,
    slot: bigint,
    dataBase64: string | null,
    source: CurveSnapshotObserved['source'],
  ): void => {
    if (
      byCurve.get(curve.curveAddress) !== curve ||
      dataBase64 === null ||
      slot <= curve.lastSlot
    ) {
      return;
    }
    const data = new Uint8Array(Buffer.from(dataBase64, 'base64'));
    const decoded = decodeBondingCurve(data);
    if (decoded.kind === 'err') {
      curve.decodeFailures += 1;
      decodeFailures += 1;
      // Only the first per coin: an account that isn't a curve fails on every read.
      if (curve.decodeFailures === 1) {
        try {
          emit({
            type: 'decode_failed',
            mint: curve.mint,
            curveAddress: curve.curveAddress,
            error: decoded.error,
            bytes: data.length,
          });
        } catch {
          consumerFailures += 1;
        }
      }
      return;
    }
    curve.lastSlot = slot;
    curve.snapshots += 1;
    try {
      emit({
        type: 'snapshot',
        snapshot: {
          mint: curve.mint,
          curveAddress: curve.curveAddress,
          slot,
          observedAt: clock.now(),
          source,
          state: decoded.value,
        },
      });
    } catch {
      consumerFailures += 1;
    } finally {
      if (isMigrated(decoded.value)) end(curve, 'migrated');
    }
  };

  const isCurrent = (curve: TrackedCurve): boolean => byCurve.get(curve.curveAddress) === curve;

  const readAccounts = async (
    curves: readonly TrackedCurve[],
    source: CurveReadSource,
  ): Promise<void> => {
    for (let i = 0; i < curves.length; i += BACKFILL_BATCH_SIZE) {
      const batch = curves.slice(i, i + BACKFILL_BATCH_SIZE).filter(isCurrent);
      if (batch.length === 0) continue;
      let accounts: ReadonlyMap<string, FetchedAccount>;
      try {
        accounts = await fetchAccounts(
          batch.map((curve) => curve.curveAddress),
          source,
        );
      } catch {
        readFailures += 1;
        continue;
      }
      for (const curve of batch) {
        const account = accounts.get(curve.curveAddress);
        if (account !== undefined) accept(curve, account.slot, account.dataBase64, source);
      }
    }
  };

  // Every read goes through here, one call in flight at a time: whatever is queued meanwhile shares
  // the next call, which keeps a reconnect burst far below the provider's request rate limit.
  const queuedReads = new Map<string, { curve: TrackedCurve; source: CurveReadSource }>();
  let draining = false;
  const drainReads = async (): Promise<void> => {
    draining = true;
    try {
      while (queuedReads.size > 0) {
        const batch = [...queuedReads.values()];
        queuedReads.clear();
        for (const source of ['initial_read', 'backfill'] as const) {
          const curves = batch.filter((read) => read.source === source).map((read) => read.curve);
          if (curves.length > 0) await readAccounts(curves, source);
        }
      }
    } finally {
      draining = false;
    }
  };
  const queueRead = (curve: TrackedCurve): void => {
    queuedReads.set(curve.curveAddress, {
      curve,
      source: curve.snapshots === 0 ? 'initial_read' : 'backfill',
    });
    if (!draining) {
      drainReads().catch(() => {
        readFailures += 1;
      });
    }
  };

  const track = async (launch: LaunchDetected): Promise<void> => {
    if (trackedMints.has(launch.mint)) return;
    trackedMints.add(launch.mint);
    let curveAddress: string;
    try {
      curveAddress = await curveAddressOf(launch.mint);
    } catch (err) {
      trackedMints.delete(launch.mint);
      throw err;
    }
    if (stopped) {
      trackedMints.delete(launch.mint);
      return;
    }
    const curve: TrackedCurve = {
      mint: launch.mint,
      curveAddress,
      startedAtMs: clock.monotonicMs(),
      lastSlot: -1n,
      snapshots: 0,
      decodeFailures: 0,
      initialReadsLeft: INITIAL_READ_ATTEMPTS,
      confirmed: false,
    };
    byCurve.set(curveAddress, curve);
    const outcome = subscriptions.subscribe(curveAddress);
    if (outcome === 'at_capacity') {
      refusedAtCapacity += 1;
      end(curve, 'at_capacity');
    }
  };

  const sweep = (): void => {
    const nowMs = clock.monotonicMs();
    for (const curve of [...byCurve.values()]) {
      if (nowMs - curve.startedAtMs >= windowMs) {
        end(curve, 'window_elapsed');
      } else if (curve.confirmed && curve.snapshots === 0 && curve.initialReadsLeft > 0) {
        curve.initialReadsLeft -= 1;
        queueRead(curve);
      }
    }
  };

  const handle = (event: AccountSubscriptionEvent): void => {
    switch (event.type) {
      case 'notification': {
        const curve = byCurve.get(event.address);
        if (curve !== undefined) accept(curve, event.slot, event.dataBase64, 'notification');
        break;
      }
      case 'subscribed': {
        const curve = byCurve.get(event.address);
        if (curve === undefined) break;
        curve.confirmed = true;
        if (curve.snapshots === 0 && curve.initialReadsLeft > 0) curve.initialReadsLeft -= 1;
        queueRead(curve);
        break;
      }
      case 'resubscribed':
        break;
      case 'subscribe_failed': {
        const curve = byCurve.get(event.address);
        if (curve === undefined) break;
        subscribeFailures += 1;
        end(curve, 'subscribe_failed');
        break;
      }
    }
  };

  const start = async (signal: AbortSignal): Promise<void> => {
    while (!signal.aborted) {
      try {
        await clock.sleep(SWEEP_INTERVAL_MS, { signal });
      } catch {
        break;
      }
      sweep();
    }
    stopped = true;
    for (const curve of [...byCurve.values()]) end(curve, 'stopped');
  };

  return {
    track,
    handle,
    start,
    stats: () => ({
      tracking: byCurve.size,
      decodeFailures,
      refusedAtCapacity,
      subscribeFailures,
      readFailures,
      consumerFailures,
    }),
  };
};
