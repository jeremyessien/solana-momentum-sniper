import type { Clock } from '../infrastructure/clock/clock.js';
import type {
  CurveSnapshotObserved,
  CurveTrackingEnded,
  CurveTrackingEndReason,
} from '../shared/curveTracking.js';
import type { LaunchDetected, LaunchDetection } from '../shared/launchDetected.js';
import { blockOf, oldestWatchedBlock } from './creationBlocks.js';
import {
  type CurveAccount,
  type CurveAccountError,
  decodeCurveAccount,
  decodeZstdCurveSlice,
} from './curveAccount.js';
import { isMigrated } from './curveProgress.js';

export const TRACKING_WINDOW_MS = 30 * 60_000;
export const SWEEP_INTERVAL_MS = 5_000;
const BACKFILL_BATCH_SIZE = 100;

export type CurveTrackerEvent =
  | { readonly type: 'launch'; readonly launch: LaunchDetected }
  | { readonly type: 'snapshot'; readonly snapshot: CurveSnapshotObserved }
  | { readonly type: 'ended'; readonly ended: CurveTrackingEnded }
  | {
      readonly type: 'decode_failed';
      readonly curveAddress: string;
      readonly error: CurveAccountError;
      readonly bytes: number;
    };

export type CurveNotification = {
  readonly curveAddress: string;
  readonly slot: bigint;
  readonly dataBase64: string | null;
};

export type FetchedAccount = { readonly slot: bigint; readonly dataBase64: string | null };

// Must time out on its own: backfill reads go out one batch at a time.
export type FetchCurveAccounts = (
  addresses: readonly string[],
) => Promise<ReadonlyMap<string, FetchedAccount>>;

export type CurveTrackerStats = {
  readonly tracking: number;
  readonly launchesCreated: number;
  readonly launchesLate: number;
  readonly ignored: number;
  readonly decodeFailures: number;
  readonly readFailures: number;
  readonly consumerFailures: number;
};

export type CurveTrackerConfig = {
  readonly clock: Clock;
  readonly fetchAccounts: FetchCurveAccounts;
  readonly createInternalId: () => string;
  readonly emit: (event: CurveTrackerEvent) => void;
  readonly trackingWindowMs?: number;
};

export type CurveTracker = {
  readonly handleNotification: (notification: CurveNotification) => void;
  // After a reconnect, a block's curves are read once its subscription is confirmed again, so
  // whatever changed while the connection was down is caught up.
  readonly handleBlockSubscribed: (block: bigint) => void;
  // The blocks that must stay subscribed until their curves are done, however far behind they fall.
  readonly trackedBlocks: () => ReadonlySet<bigint>;
  readonly start: (signal: AbortSignal) => Promise<void>;
  readonly stats: () => CurveTrackerStats;
};

type TrackedCurve = {
  readonly curveAddress: string;
  readonly block: bigint;
  readonly startedAtMs: number;
  lastSlot: bigint;
  snapshots: number;
  decodeFailures: number;
};

export const createCurveTracker = (config: CurveTrackerConfig): CurveTracker => {
  const { clock, fetchAccounts, emit } = config;
  const windowMs = config.trackingWindowMs ?? TRACKING_WINDOW_MS;
  const byCurve = new Map<string, TrackedCurve>();
  // Ended curves keep trading while their block is still watched; this stops them being picked up
  // again as late launches. Each is kept, by its block, until that block is too old to qualify.
  const endedInBlock = new Map<string, bigint>();
  let latestSlot: bigint | undefined;
  const failedCurves = new Set<string>();
  const backfillQueue = new Set<bigint>();
  let backfilling = false;
  let launchesCreated = 0;
  let launchesLate = 0;
  let ignored = 0;
  let decodeFailures = 0;
  let readFailures = 0;
  let consumerFailures = 0;
  let stopped = false;
  let started = false;

  const send = (event: CurveTrackerEvent): void => {
    try {
      emit(event);
    } catch {
      consumerFailures += 1;
    }
  };

  const end = (curve: TrackedCurve, reason: CurveTrackingEndReason): void => {
    if (byCurve.get(curve.curveAddress) !== curve) return;
    byCurve.delete(curve.curveAddress);
    endedInBlock.set(curve.curveAddress, curve.block);
    send({
      type: 'ended',
      ended: {
        curveAddress: curve.curveAddress,
        reason,
        endedAt: clock.now(),
        snapshots: curve.snapshots,
        decodeFailures: curve.decodeFailures,
      },
    });
  };

  const record = (
    curve: TrackedCurve,
    slot: bigint,
    account: CurveAccount,
    source: CurveSnapshotObserved['source'],
  ): void => {
    if (slot <= curve.lastSlot) return;
    curve.lastSlot = slot;
    curve.snapshots += 1;
    send({
      type: 'snapshot',
      snapshot: {
        curveAddress: curve.curveAddress,
        slot,
        observedAt: clock.now(),
        source,
        state: account.state,
      },
    });
    if (isMigrated(account.state)) end(curve, 'migrated');
  };

  const failed = (
    curveAddress: string,
    curve: TrackedCurve | undefined,
    error: CurveAccountError,
    bytes: number,
  ): void => {
    decodeFailures += 1;
    if (curve !== undefined) curve.decodeFailures += 1;
    // Only the first per curve: an account that doesn't decode fails on every update.
    if (failedCurves.has(curveAddress)) return;
    failedCurves.add(curveAddress);
    send({ type: 'decode_failed', curveAddress, error, bytes });
  };

  // Late means created in a block the watcher would subscribe anyway. Older blocks stay subscribed
  // only for curves already tracked, so their other curves predate this run.
  const detectionOf = (slot: bigint, creationSlot: bigint): LaunchDetection | undefined => {
    if (creationSlot === 0n) return undefined;
    if (slot === creationSlot) return 'created';
    if (slot > creationSlot && blockOf(creationSlot) >= oldestWatchedBlock(slot)) return 'late';
    return undefined;
  };

  const handleNotification = (notification: CurveNotification): void => {
    if (stopped) return;
    const { curveAddress, slot, dataBase64 } = notification;
    if (latestSlot === undefined || slot > latestSlot) latestSlot = slot;
    const tracked = byCurve.get(curveAddress);
    if (tracked === undefined && endedInBlock.has(curveAddress)) return;
    if (dataBase64 === null) {
      failed(curveAddress, tracked, { kind: 'too_short', length: 0 }, 0);
      return;
    }
    const decoded = decodeZstdCurveSlice(dataBase64);
    if (decoded.kind === 'err') {
      failed(curveAddress, tracked, decoded.error, dataBase64.length);
      return;
    }
    if (tracked !== undefined) {
      record(tracked, slot, decoded.value, 'notification');
      return;
    }
    const { creationSlot, creator } = decoded.value;
    const detection = detectionOf(slot, creationSlot);
    if (detection === undefined) {
      ignored += 1;
      return;
    }
    if (detection === 'created') launchesCreated += 1;
    else launchesLate += 1;
    const curve: TrackedCurve = {
      curveAddress,
      block: blockOf(creationSlot),
      startedAtMs: clock.monotonicMs(),
      lastSlot: -1n,
      snapshots: 0,
      decodeFailures: 0,
    };
    byCurve.set(curveAddress, curve);
    send({
      type: 'launch',
      launch: {
        internalId: config.createInternalId(),
        curveAddress,
        creatorWallet: creator,
        creationSlot,
        detectedAt: clock.now(),
        detection,
      },
    });
    record(curve, slot, decoded.value, 'notification');
  };

  const backfill = async (): Promise<void> => {
    backfilling = true;
    try {
      while (backfillQueue.size > 0 && !stopped) {
        const blocks = new Set(backfillQueue);
        backfillQueue.clear();
        const curves = [...byCurve.values()].filter((curve) => blocks.has(curve.block));
        for (let i = 0; i < curves.length; i += BACKFILL_BATCH_SIZE) {
          const batch = curves.slice(i, i + BACKFILL_BATCH_SIZE);
          let accounts: ReadonlyMap<string, FetchedAccount>;
          try {
            accounts = await fetchAccounts(batch.map((curve) => curve.curveAddress));
          } catch {
            readFailures += 1;
            continue;
          }
          for (const curve of batch) {
            if (byCurve.get(curve.curveAddress) !== curve) continue;
            const account = accounts.get(curve.curveAddress);
            if (account === undefined || account.dataBase64 === null) continue;
            const data = new Uint8Array(Buffer.from(account.dataBase64, 'base64'));
            const decoded = decodeCurveAccount(data);
            if (decoded.kind === 'err')
              failed(curve.curveAddress, curve, decoded.error, data.length);
            else record(curve, account.slot, decoded.value, 'backfill');
          }
        }
      }
    } finally {
      backfilling = false;
    }
  };

  const handleBlockSubscribed = (block: bigint): void => {
    if (stopped) return;
    if (![...byCurve.values()].some((curve) => curve.block === block)) return;
    backfillQueue.add(block);
    if (!backfilling) {
      backfill().catch(() => {
        readFailures += 1;
      });
    }
  };

  const sweep = (): void => {
    const nowMs = clock.monotonicMs();
    for (const curve of [...byCurve.values()]) {
      if (nowMs - curve.startedAtMs >= windowMs) end(curve, 'window_elapsed');
    }
    if (latestSlot === undefined) return;
    const oldest = oldestWatchedBlock(latestSlot);
    for (const [curveAddress, block] of endedInBlock) {
      if (block < oldest) endedInBlock.delete(curveAddress);
    }
  };

  const start = async (signal: AbortSignal): Promise<void> => {
    if (started) throw new Error('curve tracker already started');
    started = true;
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
    handleNotification,
    handleBlockSubscribed,
    trackedBlocks: () => new Set([...byCurve.values()].map((curve) => curve.block)),
    start,
    stats: () => ({
      tracking: byCurve.size,
      launchesCreated,
      launchesLate,
      ignored,
      decodeFailures,
      readFailures,
      consumerFailures,
    }),
  };
};
