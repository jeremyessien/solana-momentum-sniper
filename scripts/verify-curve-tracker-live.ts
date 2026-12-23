import { type Address, address, createSolanaRpc } from '@solana/kit';
import {
  checkQuoteInvariant,
  checkReserveInvariant,
  curveProgressBps,
} from '../src/curveTracker/curveProgress.js';
import {
  type CurveSnapshotObserved,
  type CurveTrackingEnded,
  createCurveTracker,
  type FetchedAccount,
} from '../src/curveTracker/curveTracker.js';
import { classifyBondingCurve } from '../src/curveTracker/decodeBondingCurve.js';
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
  createAccountSubscriptionConnection,
  type RpcSocketEvent,
  type RpcSocketListener,
} from '../src/infrastructure/solana/accountSubscriptionConnection.js';

const RUN_MS = Number(process.env['RUN_SECONDS'] ?? 300) * 1000;
const TRACKING_WINDOW_MS = 120_000;
const FORCED_DROP_AT_MS = Math.floor(RUN_MS / 2);
const MIN_LAUNCHES = 10;
const MIN_SNAPSHOT_COVERAGE = 0.8;

function fail(reason: string): never {
  console.error(`verify failed before starting (${reason})`);
  process.exit(1);
}
const redact = (text: string): string => text.replace(/api-key=[^&\s"']+/g, 'api-key=REDACTED');
const describe = (value: unknown): string =>
  JSON.stringify(value, (_, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));

const config = loadConfig();
if (config.kind === 'err') fail(`config did not load: ${config.error.issues.join('; ')}`);
const key = config.value.HELIUS_API_KEY;
const rpc = createSolanaRpc(`https://mainnet.helius-rpc.com/?api-key=${key}`);
const clock = createSystemClock();
const logger = createLogger({ level: 'warn', isDevelopment: false }, process.stderr);

const globalInfo = await rpc
  .getAccountInfo(address(PUMP_GLOBAL_ADDRESS), { encoding: 'base64', commitment: 'confirmed' })
  .send()
  .catch((error: unknown) =>
    fail(`rpc: ${redact(error instanceof Error ? error.message : String(error))}`),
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
const launches = new Set<string>();
const emptyFirstRead = new Set<string>();
const firstReadDone = new Set<string>();
const resubscribes: { atMs: number; addresses: number; tracking: number }[] = [];
let fetchCallsAfterDrop = 0;
let droppedAtMs: number | undefined;
let liveSocket: WebSocket | undefined;

const connectWebSocket: ConnectRpcSocket = (url) => {
  const ws = new WebSocket(url);
  liveSocket = ws;
  const listeners = new Set<RpcSocketListener>();
  const emitSocket = (event: RpcSocketEvent): void => {
    for (const listener of [...listeners]) listener(event);
  };
  ws.addEventListener('open', () => emitSocket({ type: 'open' }));
  ws.addEventListener('message', (event) =>
    emitSocket({ type: 'message', data: String(event.data) }),
  );
  ws.addEventListener('close', () => emitSocket({ type: 'close' }));
  ws.addEventListener('error', () => emitSocket({ type: 'error', error: new Error('ws error') }));
  return {
    send: (data) => ws.send(data),
    close: () => ws.close(),
    on: (listener) => listeners.add(listener),
    off: (listener) => listeners.delete(listener),
  };
};

const fetchAccounts = async (
  addresses: readonly string[],
): Promise<Map<string, FetchedAccount>> => {
  if (droppedAtMs !== undefined) fetchCallsAfterDrop += 1;
  const response = await rpc
    .getMultipleAccounts(addresses as Address[], { encoding: 'base64', commitment: 'confirmed' })
    .send();
  const result = new Map<string, FetchedAccount>();
  addresses.forEach((curve, index) => {
    const value = response.value[index];
    const dataBase64 = value === null || value === undefined ? null : value.data[0];
    if (!firstReadDone.has(curve)) {
      firstReadDone.add(curve);
      if (dataBase64 === null) emptyFirstRead.add(curve);
    }
    result.set(curve, { slot: response.context.slot, dataBase64 });
  });
  return result;
};

let onAccountEvent: (event: AccountSubscriptionEvent) => void = () => {};
const subscriptions = createAccountSubscriptionConnection({
  clock,
  logger,
  url: `wss://mainnet.helius-rpc.com/?api-key=${key}`,
  maxSubscriptions: 900,
  onEvent: (event) => onAccountEvent(event),
  connect: connectWebSocket,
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
    } else ended.push(event.ended);
  },
});
onAccountEvent = (event) => {
  if (event.type === 'resubscribed') {
    resubscribes.push({
      atMs: elapsedMs(),
      addresses: event.addresses.length,
      tracking: tracker.stats().tracking,
    });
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
controller.abort();
await running;

const byMint = new Map<string, CurveSnapshotObserved[]>();
for (const snapshot of snapshots) {
  byMint.set(snapshot.mint, [...(byMint.get(snapshot.mint) ?? []), snapshot]);
}
let slotOrderViolations = 0;
for (const list of byMint.values()) {
  for (let i = 1; i < list.length; i += 1) {
    const previous = list[i - 1];
    const current = list[i];
    if (previous !== undefined && current !== undefined && current.slot <= previous.slot) {
      slotOrderViolations += 1;
    }
  }
}
const reserveViolations = snapshots.filter(
  (s) => checkReserveInvariant(s.state, constants).kind === 'violated',
);
const quoteResults = snapshots.map((s) => checkQuoteInvariant(s.state, constants));
const quoteViolations = quoteResults.filter((q) => q.kind === 'violated');
const progressErrors = snapshots.filter((s) => curveProgressBps(s.state, constants).kind === 'err');
const curvesByMint = new Map(snapshots.map((s) => [s.curveAddress, s.mint]));
const notYetVisibleThenSeen = [...emptyFirstRead].filter((curve) => curvesByMint.has(curve)).length;
const dropReconnect = resubscribes.find((r) => droppedAtMs !== undefined && r.atMs >= droppedAtMs);
const notificationsAfterDrop = snapshots.filter(
  (s, index) =>
    s.source === 'notification' &&
    dropReconnect !== undefined &&
    (snapshotAtMs[index] ?? 0) > dropReconnect.atMs,
).length;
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

const checks = {
  enoughLaunches: launches.size >= MIN_LAUNCHES,
  everyLaunchTracked: ended.length === launches.size && (endReasons['at_capacity'] ?? 0) === 0,
  snapshotCoverage: byMint.size / Math.max(1, launches.size) >= MIN_SNAPSHOT_COVERAGE,
  noDecodeFailures: statsBeforeStop.decodeFailures === 0,
  noFetchFailures: statsBeforeStop.fetchFailures === 0,
  slotsStrictlyIncrease: slotOrderViolations === 0,
  reserveInvariantHolds: reserveViolations.length === 0,
  quoteInvariantHolds: quoteViolations.length === 0,
  progressAlwaysComputes: progressErrors.length === 0,
  bytesCounted: bytes > 0,
  dropResubscribedEverything:
    dropReconnect !== undefined && dropReconnect.addresses === dropReconnect.tracking,
  backfillAfterDrop: fetchCallsAfterDrop > 0,
  notificationsResumedAfterDrop: notificationsAfterDrop > 0,
  windowEndedSomeCoins: (endReasons['window_elapsed'] ?? 0) > 0,
  allUnsubscribedAtEnd: subscriptions.subscribedCount() === 0,
};
const passed = Object.values(checks).every(Boolean);

console.log(
  JSON.stringify(
    {
      passed,
      checks,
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
      notYetVisibleThenSeen,
      neverSeenMints: [...launches].filter((mint) => !byMint.has(mint)),
      quoteInvariant: {
        holds: quoteResults.filter((q) => q.kind === 'holds').length,
        notApplicable: quoteResults.filter((q) => q.kind === 'not_applicable').length,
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
      slotOrderViolations,
      endReasons,
      resubscribes,
      droppedAtSeconds: droppedAtMs === undefined ? null : Math.round(droppedAtMs / 1000),
      fetchCallsAfterDrop,
      notificationsAfterDrop,
      bytesReceived: bytes,
      bytesPerMinute: Math.round(bytes / (RUN_MS / 60_000)),
      trackerStats: statsBeforeStop,
    },
    null,
    2,
  ),
);
process.exitCode = passed ? 0 : 1;
