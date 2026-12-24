import type { Clock } from '../infrastructure/clock/clock.js';
import type {
  AccountSubscriptionEvent,
  SubscribeOutcome,
} from '../infrastructure/solana/accountSubscriptionConnection.js';
import type { BondingCurveState } from '../shared/bondingCurveState.js';
import type { LaunchDetected } from '../shared/launchDetected.js';
import { curveAddressOf } from './curveAddress.js';
import { isMigrated } from './curveProgress.js';
import { decodeBondingCurve } from './decodeBondingCurve.js';

export const TRACKING_WINDOW_MS = 30 * 60_000;
export const SWEEP_INTERVAL_MS = 5_000;
const INITIAL_READ_ATTEMPTS = 4;
const BACKFILL_BATCH_SIZE = 100;

export type CurveSnapshotObserved = {
  readonly mint: string;
  readonly curveAddress: string;
  readonly slot: bigint;
  readonly observedAt: Date;
  readonly source: 'notification' | 'initial_read' | 'backfill';
  readonly state: BondingCurveState;
};

export type CurveTrackingEndReason =
  | 'window_elapsed'
  | 'migrated'
  | 'subscribe_failed'
  | 'at_capacity'
  | 'stopped';

export type CurveTrackingEnded = {
  readonly mint: string;
  readonly curveAddress: string;
  readonly reason: CurveTrackingEndReason;
  readonly endedAt: Date;
  readonly snapshots: number;
  readonly decodeFailures: number;
};

export type CurveTrackerEvent =
  | { readonly type: 'snapshot'; readonly snapshot: CurveSnapshotObserved }
  | { readonly type: 'ended'; readonly ended: CurveTrackingEnded };

export type CurveSubscriptions = {
  readonly subscribe: (address: string) => SubscribeOutcome;
  readonly unsubscribe: (address: string) => void;
};

export type FetchedAccount = { readonly slot: bigint; readonly dataBase64: string | null };

// Must time out on its own: a read that never settles holds up that coin's first read.
export type FetchCurveAccounts = (
  addresses: readonly string[],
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
    curveAddress: string,
    slot: bigint,
    dataBase64: string | null,
    source: CurveSnapshotObserved['source'],
  ): void => {
    const curve = byCurve.get(curveAddress);
    if (curve === undefined || dataBase64 === null || slot <= curve.lastSlot) return;
    const decoded = decodeBondingCurve(new Uint8Array(Buffer.from(dataBase64, 'base64')));
    if (decoded.kind === 'err') {
      curve.decodeFailures += 1;
      decodeFailures += 1;
      return;
    }
    curve.lastSlot = slot;
    curve.snapshots += 1;
    try {
      emit({
        type: 'snapshot',
        snapshot: {
          mint: curve.mint,
          curveAddress,
          slot,
          observedAt: clock.now(),
          source,
          state: decoded.value,
        },
      });
    } finally {
      if (isMigrated(decoded.value)) end(curve, 'migrated');
    }
  };

  const readAccounts = async (
    addresses: readonly string[],
    source: 'initial_read' | 'backfill',
  ): Promise<void> => {
    for (let i = 0; i < addresses.length; i += BACKFILL_BATCH_SIZE) {
      const batch = addresses.slice(i, i + BACKFILL_BATCH_SIZE);
      let accounts: ReadonlyMap<string, FetchedAccount>;
      try {
        accounts = await fetchAccounts(batch);
      } catch {
        readFailures += 1;
        continue;
      }
      for (const address of batch) {
        const account = accounts.get(address);
        if (account === undefined) continue;
        try {
          accept(address, account.slot, account.dataBase64, source);
        } catch {
          readFailures += 1;
        }
      }
    }
  };

  const readInBackground = (addresses: readonly string[], source: 'initial_read' | 'backfill') => {
    readAccounts(addresses, source).catch(() => {
      readFailures += 1;
    });
  };

  // One read in flight at a time: confirmations that arrive meanwhile share the next call, which
  // keeps a reconnect burst far below the provider's request rate limit.
  const queuedReads = new Map<string, 'initial_read' | 'backfill'>();
  let draining = false;
  const drainReads = async (): Promise<void> => {
    draining = true;
    try {
      while (queuedReads.size > 0) {
        const batch = [...queuedReads];
        queuedReads.clear();
        for (const source of ['initial_read', 'backfill'] as const) {
          const addresses = batch.filter(([, s]) => s === source).map(([address]) => address);
          if (addresses.length > 0) await readAccounts(addresses, source);
        }
      }
    } finally {
      draining = false;
    }
  };
  const queueRead = (curve: TrackedCurve): void => {
    queuedReads.set(curve.curveAddress, curve.snapshots === 0 ? 'initial_read' : 'backfill');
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
    const retries: string[] = [];
    for (const curve of [...byCurve.values()]) {
      if (nowMs - curve.startedAtMs >= windowMs) {
        end(curve, 'window_elapsed');
      } else if (curve.confirmed && curve.snapshots === 0 && curve.initialReadsLeft > 0) {
        curve.initialReadsLeft -= 1;
        retries.push(curve.curveAddress);
      }
    }
    if (retries.length > 0) readInBackground(retries, 'initial_read');
  };

  const handle = (event: AccountSubscriptionEvent): void => {
    switch (event.type) {
      case 'notification':
        accept(event.address, event.slot, event.dataBase64, 'notification');
        break;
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
