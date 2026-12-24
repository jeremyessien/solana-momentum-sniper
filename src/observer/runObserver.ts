import type Database from 'better-sqlite3';
import { checkQuoteInvariant, checkReserveInvariant } from '../curveTracker/curveProgress.js';
import { type CurveTrackerEvent, createCurveTracker } from '../curveTracker/curveTracker.js';
import {
  checkLaunchConstants,
  decodePumpGlobal,
  PUMP_GLOBAL_ADDRESS,
} from '../curveTracker/decodePumpGlobal.js';
import { routePumpPortalFrame } from '../detection/routePumpPortalFrame.js';
import type { Clock } from '../infrastructure/clock/clock.js';
import type { Logger } from '../infrastructure/logger/logger.js';
import {
  type ConnectPumpPortal,
  createPumpPortalConnection,
} from '../infrastructure/pumpportal/pumpPortalConnection.js';
import {
  type ConnectRpcSocket,
  createAccountSubscriptionConnection,
} from '../infrastructure/solana/accountSubscriptionConnection.js';
import type { ReadAccounts } from '../infrastructure/solana/fetchAccounts.js';
import { createCurveStore } from '../infrastructure/store/curveStore.js';
import type { LaunchConstants } from '../shared/launchConstants.js';
import { err, ok, type Result } from '../shared/result.js';
import { formatDailySummary, msUntilNextUtcMidnight } from './dailySummary.js';
import { evaluateWatchdog, initialWatchdogState, type WatchdogState } from './watchdog.js';

export const MAX_SUBSCRIPTIONS = 900;
export const STATS_INTERVAL_MS = 10 * 60_000;
export const WATCHDOG_INTERVAL_MS = 30_000;
// Mayhem coins are about 70% of launches and of Helius traffic; tracking them does not fit the
// free plan (#56).
export const TRACK_MAYHEM_COINS = false;
export const GLOBAL_READ_ATTEMPTS = 3;
export const GLOBAL_RETRY_DELAY_MS = 2_000;
export const PUMPPORTAL_SUBSCRIPTIONS = [
  JSON.stringify({ method: 'subscribeNewToken' }),
  JSON.stringify({ method: 'subscribeMigration' }),
];

export type ObserverDeps = {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly db: Database.Database;
  readonly rpcWsUrl: string;
  readonly fetchAccounts: ReadAccounts;
  readonly createInternalId: () => string;
  readonly notify: (text: string) => void;
  readonly signal: AbortSignal;
  readonly connectRpc?: ConnectRpcSocket;
  readonly connectPumpPortal?: ConnectPumpPortal;
  readonly pumpPortalUrl?: string;
};

export type ObserverOutcome =
  | { readonly kind: 'stopped'; readonly reason: 'signal' | 'component_exited' }
  | { readonly kind: 'refused_to_start'; readonly reason: string };

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

type GlobalReadFailure =
  | { readonly kind: 'stopped' }
  | { readonly kind: 'refused'; readonly reason: string };

const refused = (reason: string): Result<never, GlobalReadFailure> =>
  err({ kind: 'refused', reason });

const readLaunchConstants = async (
  deps: ObserverDeps,
): Promise<Result<LaunchConstants, GlobalReadFailure>> => {
  let lastError = 'no attempt made';
  for (let attempt = 1; attempt <= GLOBAL_READ_ATTEMPTS; attempt += 1) {
    try {
      const account = (await deps.fetchAccounts([PUMP_GLOBAL_ADDRESS])).get(PUMP_GLOBAL_ADDRESS);
      if (account === undefined || account.dataBase64 === null) {
        return refused('Pump.fun Global account not found');
      }
      const decoded = decodePumpGlobal(new Uint8Array(Buffer.from(account.dataBase64, 'base64')));
      if (decoded.kind === 'err')
        return refused(`Global account did not decode: ${decoded.error.kind}`);
      const checked = checkLaunchConstants(decoded.value);
      if (checked.kind === 'err') {
        const fields = checked.error.fields.map(
          (f) => `${f.field} is ${f.actual}, expected ${f.expected}`,
        );
        return refused(`launch constants changed: ${fields.join('; ')}`);
      }
      return ok(checked.value);
    } catch (error) {
      if (deps.signal.aborted) return err({ kind: 'stopped' });
      lastError = describeError(error);
      deps.logger.warn({ attempt, err: lastError }, 'reading the Global account failed');
      if (attempt < GLOBAL_READ_ATTEMPTS) {
        try {
          await deps.clock.sleep(GLOBAL_RETRY_DELAY_MS, { signal: deps.signal });
        } catch {
          return err({ kind: 'stopped' });
        }
      }
    }
  }
  return refused(`could not read the Global account: ${lastError}`);
};

export const runObserver = async (deps: ObserverDeps): Promise<ObserverOutcome> => {
  const { clock, logger, db } = deps;

  const constants = await readLaunchConstants(deps);
  if (constants.kind === 'err') {
    return constants.error.kind === 'stopped'
      ? { kind: 'stopped', reason: 'signal' }
      : { kind: 'refused_to_start', reason: constants.error.reason };
  }
  if (deps.signal.aborted) return { kind: 'stopped', reason: 'signal' };

  const store = createCurveStore({ db, clock, logger });
  store.startSession();
  const startedAtMs = clock.monotonicMs();
  let lastLaunchAtMs: number | undefined;
  let lastNotificationAtMs: number | undefined;
  let heliusDownSinceMs: number | undefined;
  let pumpPortalDownSinceMs: number | undefined;

  const flaggedMints = new Set<string>();
  let invariantViolations = 0;
  let trackCallFailures = 0;
  let heliusCalls = 0;
  const fetchAccounts: ReadAccounts = (addresses) => {
    heliusCalls += 1;
    return deps.fetchAccounts(addresses);
  };
  const heliusUsage = () => ({ heliusBytes: subscriptions.bytesReceived(), heliusCalls });
  let mayhemSkipped = 0;
  const checkSnapshot = (event: Extract<CurveTrackerEvent, { type: 'snapshot' }>): void => {
    const { snapshot } = event;
    const reserve = checkReserveInvariant(snapshot.state, constants.value);
    const quote = checkQuoteInvariant(snapshot.state, constants.value);
    if (reserve.kind !== 'violated' && quote.kind !== 'violated') return;
    invariantViolations += 1;
    if (flaggedMints.has(snapshot.mint)) return;
    flaggedMints.add(snapshot.mint);
    logger.warn(
      { mint: snapshot.mint, slot: snapshot.slot.toString(), reserve, quote },
      'curve snapshot breaks an invariant',
    );
  };

  const subscriptions = createAccountSubscriptionConnection({
    clock,
    logger,
    url: deps.rpcWsUrl,
    maxSubscriptions: MAX_SUBSCRIPTIONS,
    onEvent: (event) => tracker.handle(event),
    onDropped: (at) => {
      heliusDownSinceMs = clock.monotonicMs();
      store.recordFeedDropped('helius', at);
    },
    onRestored: (at) => {
      heliusDownSinceMs = undefined;
      store.recordFeedRestored('helius', at);
    },
    ...(deps.connectRpc === undefined ? {} : { connect: deps.connectRpc }),
  });

  const tracker = createCurveTracker({
    clock,
    subscriptions,
    fetchAccounts,
    emit: (event) => {
      switch (event.type) {
        case 'snapshot':
          if (event.snapshot.source === 'notification') lastNotificationAtMs = clock.monotonicMs();
          checkSnapshot(event);
          store.recordSnapshot(event.snapshot);
          return;
        case 'ended':
          flaggedMints.delete(event.ended.mint);
          store.recordTrackingEnded(event.ended);
          return;
        case 'decode_failed':
          logger.warn(
            {
              mint: event.mint,
              curve: event.curveAddress,
              error: event.error,
              bytes: event.bytes,
            },
            'curve account did not decode',
          );
          return;
        default:
          return event satisfies never;
      }
    },
  });

  const pumpPortal = createPumpPortalConnection({
    clock,
    logger,
    subscribeMessages: PUMPPORTAL_SUBSCRIPTIONS,
    onFrame: (raw) => {
      const routed = routePumpPortalFrame(raw, {
        receivedAt: clock.now(),
        createInternalId: deps.createInternalId,
      });
      if (routed.kind === 'migration') store.recordMigration(routed.migration);
      if (routed.kind !== 'launch') return;
      lastLaunchAtMs = clock.monotonicMs();
      if (!TRACK_MAYHEM_COINS && routed.launch.isMayhemMode === true) {
        mayhemSkipped += 1;
        return;
      }
      store.recordLaunch(routed.launch);
      tracker.track(routed.launch).catch((error: unknown) => {
        trackCallFailures += 1;
        logger.error({ mint: routed.launch.mint, err: describeError(error) }, 'tracking failed');
      });
    },
    onDropped: (at) => {
      pumpPortalDownSinceMs = clock.monotonicMs();
      store.recordFeedDropped('pumpportal', at);
    },
    onRestored: (at) => {
      pumpPortalDownSinceMs = undefined;
      store.recordFeedRestored('pumpportal', at);
    },
    ...(deps.connectPumpPortal === undefined ? {} : { connect: deps.connectPumpPortal }),
    ...(deps.pumpPortalUrl === undefined ? {} : { url: deps.pumpPortalUrl }),
  });

  const logStats = (): void =>
    logger.info(
      {
        tracker: tracker.stats(),
        store: store.stats(),
        ...heliusUsage(),
        invariantViolations,
        mayhemSkipped,
      },
      'observer stats',
    );

  const statsStop = new AbortController();
  const runStats = async (): Promise<void> => {
    while (!statsStop.signal.aborted) {
      try {
        await clock.sleep(STATS_INTERVAL_MS, { signal: statsStop.signal });
      } catch {
        return;
      }
      logStats();
    }
  };

  let watchdog: WatchdogState = initialWatchdogState;
  const runWatchdog = async (): Promise<void> => {
    while (!statsStop.signal.aborted) {
      try {
        await clock.sleep(WATCHDOG_INTERVAL_MS, { signal: statsStop.signal });
      } catch {
        return;
      }
      const result = evaluateWatchdog(watchdog, {
        nowMs: clock.monotonicMs(),
        startedAtMs,
        lastLaunchAtMs,
        lastNotificationAtMs,
        tracking: tracker.stats().tracking,
        heliusDownSinceMs,
        pumpPortalDownSinceMs,
        ...heliusUsage(),
        dataErrors: tracker.stats().decodeFailures + invariantViolations,
        trackingFailures: tracker.stats().subscribeFailures + trackCallFailures,
      });
      watchdog = result.state;
      for (const message of result.messages) {
        logger.warn({ alarm: message }, 'watchdog');
        deps.notify(message);
      }
    }
  };

  const runDailySummary = async (): Promise<void> => {
    let from = clock.now();
    let previous = { ...store.stats(), ...heliusUsage(), mayhemSkipped };
    while (!statsStop.signal.aborted) {
      try {
        await clock.sleep(msUntilNextUtcMidnight(clock.now()), { signal: statsStop.signal });
      } catch {
        return;
      }
      const to = clock.now();
      store.flush();
      const current = { ...store.stats(), ...heliusUsage(), mayhemSkipped };
      deps.notify(
        formatDailySummary({
          from,
          to,
          counts: store.countPeriod(from, to),
          snapshots: {
            written: current.snapshotsWritten - previous.snapshotsWritten,
            dropped: current.snapshotsDropped - previous.snapshotsDropped,
            refused: current.snapshotsRefused - previous.snapshotsRefused,
          },
          heliusBytes: current.heliusBytes - previous.heliusBytes,
          heliusCalls: current.heliusCalls - previous.heliusCalls,
          mayhemSkipped: current.mayhemSkipped - previous.mayhemSkipped,
        }),
      );
      from = to;
      previous = current;
    }
  };

  const stopPumpPortal = new AbortController();
  const stopTracker = new AbortController();
  const stopSubscriptions = new AbortController();
  const stopStore = new AbortController();
  const running = {
    store: store.start(stopStore.signal),
    subscriptions: subscriptions.start(stopSubscriptions.signal),
    tracker: tracker.start(stopTracker.signal),
    pumpPortal: pumpPortal.start(stopPumpPortal.signal),
    stats: runStats(),
    watchdog: runWatchdog(),
    summary: runDailySummary(),
  };
  logger.info('observer running');

  const exited = Object.entries(running).map(([name, promise]) =>
    promise.then(
      () => name,
      (error: unknown) => {
        logger.error({ component: name, err: describeError(error) }, 'observer component failed');
        return name;
      },
    ),
  );
  const signalled = new Promise<'signal'>((resolve) => {
    if (deps.signal.aborted) resolve('signal');
    deps.signal.addEventListener('abort', () => resolve('signal'), { once: true });
  });
  const first = await Promise.race([signalled, ...exited]);
  const reason = first === 'signal' ? 'signal' : 'component_exited';
  if (reason === 'component_exited')
    logger.error({ component: first }, 'observer component exited');

  const settle = (promise: Promise<unknown>): Promise<unknown> => promise.catch(() => undefined);
  stopPumpPortal.abort();
  await settle(running.pumpPortal);
  stopTracker.abort();
  await settle(running.tracker);
  stopSubscriptions.abort();
  await settle(running.subscriptions);
  statsStop.abort();
  await settle(running.stats);
  await settle(running.watchdog);
  await settle(running.summary);
  stopStore.abort();
  await settle(running.store);
  logStats();
  store.endSession(reason);
  return { kind: 'stopped', reason };
};
