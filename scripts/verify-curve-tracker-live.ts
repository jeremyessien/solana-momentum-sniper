import { type Address, address, createSolanaRpc } from '@solana/kit';
import { curveAddressOf } from '../src/curveTracker/curveAddress.js';
import {
  checkQuoteInvariant,
  checkReserveInvariant,
  curveProgressBps,
} from '../src/curveTracker/curveProgress.js';
import {
  type CurveReadSource,
  createCurveTracker,
  type FetchCurveAccounts,
  type FetchedAccount,
} from '../src/curveTracker/curveTracker.js';
import {
  checkLaunchConstants,
  decodePumpGlobal,
  PUMP_GLOBAL_ADDRESS,
} from '../src/curveTracker/decodePumpGlobal.js';
import { routePumpPortalFrame } from '../src/detection/routePumpPortalFrame.js';
import { createSystemClock } from '../src/infrastructure/clock/clock.js';
import { loadConfig } from '../src/infrastructure/config/configLoader.js';
import { createLogger } from '../src/infrastructure/logger/logger.js';
import { createPumpPortalConnection } from '../src/infrastructure/pumpportal/pumpPortalConnection.js';
import {
  type AccountSubscriptionEvent,
  type ConnectRpcSocket,
  connectWebSocket,
  createAccountSubscriptionConnection,
  type RpcSocket,
} from '../src/infrastructure/solana/accountSubscriptionConnection.js';
import { heliusEndpoints, redactApiKey } from '../src/infrastructure/solana/heliusEndpoints.js';
import { classifyBondingCurve } from '../src/shared/bondingCurveState.js';
import type { CurveSnapshotObserved, CurveTrackingEnded } from '../src/shared/curveTracking.js';

const TRACKING_WINDOW_MS = 120_000;
const RPC_TIMEOUT_MS = 10_000;
const SHUTDOWN_GRACE_MS = 60_000;
const MIN_LAUNCHES = 10;
const MIN_SNAPSHOT_COVERAGE = 0.8;

function fail(reason: string): never {
  console.error(`verify failed before starting (${reason})`);
  process.exit(1);
}
const runSeconds = Number(process.env['RUN_SECONDS'] ?? 300);
if (!Number.isInteger(runSeconds) || runSeconds < 180) {
  fail('RUN_SECONDS must be a whole number of at least 180');
}
const RUN_MS = runSeconds * 1000;
const FORCED_DROP_AT_MS = Math.floor(RUN_MS / 2);
const describe = (value: unknown): string =>
  JSON.stringify(value, (_, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));

const config = loadConfig();
if (config.kind === 'err') fail(`config did not load: ${config.error.issues.join('; ')}`);
const endpoints = heliusEndpoints(config.value.HELIUS_API_KEY);
const rpc = createSolanaRpc(endpoints.http);
const clock = createSystemClock();
const restoredLogs: { gapMs?: number }[] = [];
const logger = createLogger(
  { level: 'info', isDevelopment: false },
  {
    write: (line: string) => {
      process.stderr.write(line);
      if (line.includes('"rpc subscription connection restored"')) {
        restoredLogs.push(JSON.parse(line) as { gapMs?: number });
      }
    },
  },
);

const globalInfo = await rpc
  .getAccountInfo(address(PUMP_GLOBAL_ADDRESS), { encoding: 'base64', commitment: 'confirmed' })
  .send({ abortSignal: AbortSignal.timeout(RPC_TIMEOUT_MS) })
  .catch((error: unknown) =>
    fail(`rpc: ${redactApiKey(error instanceof Error ? error.message : String(error))}`),
  );
if (globalInfo.value === null) fail('Global account not found');
const decodedGlobal = decodePumpGlobal(
  new Uint8Array(Buffer.from(globalInfo.value.data[0], 'base64')),
);
if (decodedGlobal.kind === 'err') fail(`Global did not decode: ${describe(decodedGlobal.error)}`);
const checkedGlobal = checkLaunchConstants(decodedGlobal.value);
if (checkedGlobal.kind === 'err')
  fail(`launch constants changed: ${describe(checkedGlobal.error)}`);
const constants = checkedGlobal.value;

const runStartedMs = clock.monotonicMs();
const elapsedMs = (): number => clock.monotonicMs() - runStartedMs;
const snapshots: CurveSnapshotObserved[] = [];
const snapshotAtMs: number[] = [];
const ended: CurveTrackingEnded[] = [];
const endedAtMs = new Map<string, number>();
const reconfirmedAtMs = new Map<string, number>();
const RECONFIRM_GRACE_MS = 30_000;
const launches = new Set<string>();
const launchedAtMs = new Map<string, number>();
const rawFrameByMint = new Map<string, string>();
const emptyFirstRead = new Set<string>();
const firstReadDone = new Set<string>();
const resubscribes: { atMs: number; addresses: readonly string[] }[] = [];
const completedReads: {
  startedAtMs: number;
  source: CurveReadSource;
  addresses: readonly string[];
}[] = [];
let droppedAtMs: number | undefined;
let liveSocket: RpcSocket | undefined;

const connectAndRemember: ConnectRpcSocket = (url) => {
  const socket = connectWebSocket(url);
  liveSocket = socket;
  return socket;
};

const readCurveAccounts = async (
  addresses: readonly string[],
): Promise<Map<string, FetchedAccount>> => {
  const response = await rpc
    .getMultipleAccounts(addresses as Address[], { encoding: 'base64', commitment: 'confirmed' })
    .send({ abortSignal: AbortSignal.timeout(RPC_TIMEOUT_MS) });
  const result = new Map<string, FetchedAccount>();
  addresses.forEach((curve, index) => {
    const value = response.value[index];
    const dataBase64 = value === null || value === undefined ? null : value.data[0];
    result.set(curve, { slot: response.context.slot, dataBase64 });
  });
  return result;
};

// Only the tracker's own reads are recorded; the end-of-run check reads through readCurveAccounts.
const fetchAccounts: FetchCurveAccounts = async (addresses, source) => {
  const startedAtMs = elapsedMs();
  const result = await readCurveAccounts(addresses);
  for (const curve of addresses) {
    if (firstReadDone.has(curve)) continue;
    firstReadDone.add(curve);
    if ((result.get(curve)?.dataBase64 ?? null) === null) emptyFirstRead.add(curve);
  }
  completedReads.push({ startedAtMs, source, addresses: [...addresses] });
  return result;
};

let onAccountEvent: (event: AccountSubscriptionEvent) => void = () => {};
const subscriptions = createAccountSubscriptionConnection({
  clock,
  logger,
  url: endpoints.ws,
  maxSubscriptions: 900,
  onEvent: (event) => onAccountEvent(event),
  connect: connectAndRemember,
});

const tracker = createCurveTracker({
  clock,
  subscriptions,
  fetchAccounts,
  trackingWindowMs: TRACKING_WINDOW_MS,
  emit: (event) => {
    if (event.type === 'snapshot') {
      snapshots.push(event.snapshot);
      snapshotAtMs.push(elapsedMs());
    } else {
      ended.push(event.ended);
      endedAtMs.set(event.ended.mint, elapsedMs());
    }
  },
});
onAccountEvent = (event) => {
  if (event.type === 'resubscribed') {
    resubscribes.push({ atMs: elapsedMs(), addresses: event.addresses });
  }
  // Recorded before the tracker sees it, so the read this confirmation queues starts at or after it.
  if (
    event.type === 'subscribed' &&
    droppedAtMs !== undefined &&
    !reconfirmedAtMs.has(event.address)
  ) {
    reconfirmedAtMs.set(event.address, elapsedMs());
  }
  tracker.handle(event);
};

let idCounter = 0;
const pumpPortal = createPumpPortalConnection({
  clock,
  logger,
  subscribeMessages: [JSON.stringify({ method: 'subscribeNewToken' })],
  onFrame: (raw) => {
    if (elapsedMs() > RUN_MS - TRACKING_WINDOW_MS) return;
    const routed = routePumpPortalFrame(raw, {
      receivedAt: clock.now(),
      createInternalId: () => `verify-${++idCounter}`,
    });
    if (routed.kind !== 'launch') return;
    launches.add(routed.launch.mint);
    launchedAtMs.set(routed.launch.mint, elapsedMs());
    rawFrameByMint.set(routed.launch.mint, raw);
    tracker.track(routed.launch).catch((err: unknown) => {
      console.error('track failed', err instanceof Error ? err.message : err);
    });
  },
});

const controller = new AbortController();
const running = Promise.all([
  subscriptions.start(controller.signal),
  tracker.start(controller.signal),
  pumpPortal.start(controller.signal),
]);

setTimeout(() => {
  droppedAtMs = elapsedMs();
  console.error(`forcing a Helius socket drop at ${Math.round(droppedAtMs / 1000)} s`);
  liveSocket?.close();
}, FORCED_DROP_AT_MS);

await new Promise((resolve) => setTimeout(resolve, RUN_MS));
const statsBeforeStop = tracker.stats();
const bytes = subscriptions.bytesReceived();
const measuredMs = elapsedMs();
controller.abort();
setTimeout(() => {
  console.error(`verify failed: shutdown did not finish within ${SHUTDOWN_GRACE_MS / 1000} s`);
  process.exit(1);
}, SHUTDOWN_GRACE_MS).unref();
await running;

const byMint = new Map<string, CurveSnapshotObserved[]>();
for (const snapshot of snapshots) {
  byMint.set(snapshot.mint, [...(byMint.get(snapshot.mint) ?? []), snapshot]);
}
const reserveViolations = snapshots.filter(
  (s) => checkReserveInvariant(s.state, constants).kind === 'violated',
);
const quoteResults = snapshots.map((s) => checkQuoteInvariant(s.state, constants));
const quoteViolations = quoteResults.filter((q) => q.kind === 'violated');
const progressErrors = snapshots.filter((s) => curveProgressBps(s.state, constants).kind === 'err');
const notifiedCurves = new Set(
  snapshots.filter((s) => s.source === 'notification').map((s) => s.curveAddress),
);
const readInBatches = async (curves: readonly string[]): Promise<Map<string, FetchedAccount>> => {
  const merged = new Map<string, FetchedAccount>();
  for (let i = 0; i < curves.length; i += 100) {
    for (const [curve, account] of await readCurveAccounts(curves.slice(i, i + 100))) {
      merged.set(curve, account);
    }
  }
  return merged;
};
const seenCurves = new Set(snapshots.map((s) => s.curveAddress));
const neverSeenCurves = [...emptyFirstRead].filter((c) => !seenCurves.has(c));
const stillMissingAtEnd =
  neverSeenCurves.length === 0
    ? new Set<string>()
    : await readInBatches(neverSeenCurves).then(
        (accounts) =>
          new Set(neverSeenCurves.filter((c) => (accounts.get(c)?.dataBase64 ?? null) === null)),
        () => undefined,
      );
const lateCurves = [...emptyFirstRead].filter((c) => !stillMissingAtEnd?.has(c));
const lateCurvesSeenByNotification = lateCurves.filter((c) => notifiedCurves.has(c));
const mintByCurve = new Map<string, string>();
const curveByMint = new Map<string, string>();
for (const mint of launches) {
  const curve = await curveAddressOf(mint);
  mintByCurve.set(curve, mint);
  curveByMint.set(mint, curve);
}
const reportedMintWithoutCurve = [...(stillMissingAtEnd ?? [])].map((curve) => {
  const mint = mintByCurve.get(curve) ?? 'unknown';
  return { mint, curve, frame: rawFrameByMint.get(mint) ?? null };
});
const reconnect = resubscribes.find((r) => droppedAtMs !== undefined && r.atMs >= droppedAtMs);
const reconnectAtMs = reconnect?.atMs ?? Number.POSITIVE_INFINITY;
const trackedAcrossDrop = [...launches].filter(
  (mint) =>
    droppedAtMs !== undefined &&
    (launchedAtMs.get(mint) ?? Number.POSITIVE_INFINITY) < droppedAtMs &&
    (endedAtMs.get(mint) ?? Number.POSITIVE_INFINITY) > reconnectAtMs,
);
const after = (index: number): boolean => (snapshotAtMs[index] ?? 0) > reconnectAtMs;
const resumedAcrossDrop = new Set(
  snapshots
    .filter((s, i) => s.source === 'notification' && after(i) && trackedAcrossDrop.includes(s.mint))
    .map((s) => s.mint),
);
const backfilledAfterDrop = snapshots.filter((s, i) => s.source === 'backfill' && after(i)).length;
// A catch-up read only covers the gap if it started once the coin's new subscription was live.
// Its source doesn't matter: a coin with no snapshot yet is read as initial_read.
const notReconfirmed = trackedAcrossDrop.filter(
  (mint) =>
    !reconfirmedAtMs.has(curveByMint.get(mint) ?? '') &&
    (endedAtMs.get(mint) ?? Number.POSITIVE_INFINITY) > reconnectAtMs + RECONFIRM_GRACE_MS,
);
const backfillReadMissing = trackedAcrossDrop.filter((mint) => {
  const curve = curveByMint.get(mint) ?? '';
  const confirmedAt = reconfirmedAtMs.get(curve);
  if (confirmedAt === undefined) return false;
  return !completedReads.some((r) => r.startedAtMs >= confirmedAt && r.addresses.includes(curve));
});
const slotOrderBreaks = [...byMint.values()].filter((list) =>
  list.some((s, i) => i > 0 && s.slot <= (list[i - 1]?.slot ?? -1n)),
).length;
const quoteEvaluated = quoteResults.filter((q) => q.kind !== 'not_applicable').length;
const notExercised = lateCurves.length === 0 ? ['lateCurvesSeenByNotification'] : [];
const classes: Record<string, number> = {};
for (const list of byMint.values()) {
  const first = list[0];
  if (first !== undefined) {
    const name = classifyBondingCurve(first.state);
    classes[name] = (classes[name] ?? 0) + 1;
  }
}
const endReasons: Record<string, number> = {};
for (const e of ended) endReasons[e.reason] = (endReasons[e.reason] ?? 0) + 1;

const NORMAL_ENDS = new Set(['window_elapsed', 'migrated', 'stopped']);
const checks = {
  enoughLaunches: launches.size >= MIN_LAUNCHES,
  everyLaunchEndedNormally:
    ended.length === launches.size && ended.every((e) => NORMAL_ENDS.has(e.reason)),
  snapshotCoverage:
    byMint.size / Math.max(1, launches.size - reportedMintWithoutCurve.length) >=
    MIN_SNAPSHOT_COVERAGE,
  noDecodeFailures: statsBeforeStop.decodeFailures === 0,
  noReadFailures: statsBeforeStop.readFailures === 0,
  noConsumerFailures: statsBeforeStop.consumerFailures === 0,
  noSubscribeFailures: statsBeforeStop.subscribeFailures === 0,
  reserveInvariantHolds: reserveViolations.length === 0,
  slotsIncreasePerCoin: slotOrderBreaks === 0,
  quoteInvariantHolds: quoteEvaluated > 0 && quoteViolations.length === 0,
  progressAlwaysComputes: progressErrors.length === 0,
  missingCurveCheckRan: stillMissingAtEnd !== undefined,
  reconnectResubscribedTrackedCoins:
    reconnect !== undefined &&
    trackedAcrossDrop.every((mint) => reconnect.addresses.includes(curveByMint.get(mint) ?? '')),
  reconnectGapLogged: restoredLogs.some((entry) => typeof entry.gapMs === 'number'),
  // The first connect plus the forced drop. More means the heartbeat or watchdog dropped a healthy socket.
  onlyTheForcedReconnect: resubscribes.length === 2 && restoredLogs.length === 1,
  notificationsResumedForCoinsTrackedAcrossDrop: resumedAcrossDrop.size > 0,
  reconnectConfirmedTrackedCoins: notReconfirmed.length === 0,
  backfillReadCoveredTrackedCoins: trackedAcrossDrop.length > 0 && backfillReadMissing.length === 0,
  windowEndedSomeCoins: (endReasons['window_elapsed'] ?? 0) > 0,
  ...(lateCurves.length > 0 && {
    lateCurvesSeenByNotification: lateCurvesSeenByNotification.length === lateCurves.length,
  }),
};
const passed = Object.values(checks).every(Boolean);

console.log(
  JSON.stringify(
    {
      passed,
      checks,
      notExercised,
      runSeconds: RUN_MS / 1000,
      launches: launches.size,
      coinsWithSnapshots: byMint.size,
      classes,
      snapshots: snapshots.length,
      snapshotSources: {
        notification: snapshots.filter((s) => s.source === 'notification').length,
        initial_read: snapshots.filter((s) => s.source === 'initial_read').length,
        backfill: snapshots.filter((s) => s.source === 'backfill').length,
      },
      notYetVisibleAtFirstRead: emptyFirstRead.size,
      lateCurves: lateCurves.length,
      lateCurvesSeenByNotification: lateCurvesSeenByNotification.length,
      slotOrderBreaks,
      reportedMintWithoutCurve,
      quoteInvariant: {
        holds: quoteResults.filter((q) => q.kind === 'holds').length,
        notApplicable: quoteResults.filter((q) => q.kind === 'not_applicable').length,
        evaluated: quoteEvaluated,
        violated: quoteViolations.length,
      },
      reserveViolations: reserveViolations
        .slice(0, 5)
        .map((s) => ({ mint: s.mint, slot: s.slot.toString() })),
      progressErrors: progressErrors.length,
      progressErrorCoins: [...new Map(progressErrors.map((s) => [s.mint, s])).values()].map(
        (s) => ({
          mint: s.mint,
          class: classifyBondingCurve(s.state),
          quoteMint: s.state.quoteMint,
          isMayhemMode: s.state.isMayhemMode,
          virtualTokenReserves: s.state.virtualTokenReserves.toString(),
          realTokenReserves: s.state.realTokenReserves.toString(),
          tokenTotalSupply: s.state.tokenTotalSupply.toString(),
          snapshots: progressErrors.filter((e) => e.mint === s.mint).length,
        }),
      ),
      endReasons,
      resubscribes: resubscribes.map((r) => ({
        atMs: Math.round(r.atMs),
        addresses: r.addresses.length,
      })),
      restoredLogs,
      droppedAtSeconds: droppedAtMs === undefined ? null : Math.round(droppedAtMs / 1000),
      trackedAcrossDrop: trackedAcrossDrop.length,
      resumedAcrossDrop: resumedAcrossDrop.size,
      backfilledAfterDrop,
      reconfirmedAcrossDrop: trackedAcrossDrop.filter((mint) =>
        reconfirmedAtMs.has(curveByMint.get(mint) ?? ''),
      ).length,
      notReconfirmed: notReconfirmed.length,
      backfillReadMissing: backfillReadMissing.length,
      bytesReceived: bytes,
      bytesPerMinute: Math.round(bytes / (measuredMs / 60_000)),
      trackerStats: statsBeforeStop,
    },
    null,
    2,
  ),
);
process.exitCode = passed ? 0 : 1;
