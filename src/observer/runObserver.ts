import type Database from 'better-sqlite3';
import { creationBlockSubscription } from '../curveTracker/creationBlocks.js';
import { createCreationBlockWatcher } from '../curveTracker/creationBlockWatcher.js';
import { checkQuoteInvariant, checkReserveInvariant } from '../curveTracker/curveProgress.js';
import { type CurveTrackerEvent, createCurveTracker } from '../curveTracker/curveTracker.js';
import {
  checkLaunchConstants,
  decodePumpGlobal,
  PUMP_GLOBAL_ADDRESS,
} from '../curveTracker/decodePumpGlobal.js';
import type { Clock } from '../infrastructure/clock/clock.js';
import type { ReadPowerSource } from '../infrastructure/host/powerSource.js';
import type { Logger } from '../infrastructure/logger/logger.js';
import type { ReadAccounts, ReadSlot } from '../infrastructure/solana/fetchAccounts.js';
import {
  type ConnectRpcSocket,
  createProgramSubscriptionConnection,
  type ProgramSubscriptionEvent,
  STABLE_CONNECTION_MS,
} from '../infrastructure/solana/programSubscriptionConnection.js';
import { createCurveStore } from '../infrastructure/store/curveStore.js';
import type { LaunchConstants } from '../shared/launchConstants.js';
import { err, ok, type Result } from '../shared/result.js';
import { formatDailySummary, msUntilNextUtcMidnight } from './dailySummary.js';
import {
  evaluateWatchdog,
  initialWatchdogState,
  type Pause,
  type WatchdogState,
} from './watchdog.js';

export const STATS_INTERVAL_MS = 10 * 60_000;
// A watchdog tick this late means the process was paused, by sleep or a freeze. The monotonic clock
// counts time asleep, so the gap shows in full.
export const PAUSE_LATE_MS = 30_000;

type Span = { readonly fromMs: number; readonly toMs: number };

// Enough to cover any quiet stretch the watchdog still judges; an older one only shortens what
// counts as paused, so an alarm can come early, never late.
const MAX_PAUSES_KEPT = 100;

// The parts of a span outside every cut, at least a second long. A cut that ends before it starts,
// from a wall clock stepped back, cuts nothing.
export const subtractSpans = (span: Span, cuts: readonly Span[]): Span[] => {
  let parts = [span];
  for (const cut of cuts) {
    parts = parts.flatMap((part) => {
      if (cut.toMs <= cut.fromMs || cut.toMs <= part.fromMs || cut.fromMs >= part.toMs) {
        return [part];
      }
      const left = { fromMs: part.fromMs, toMs: Math.min(cut.fromMs, part.toMs) };
      const right = { fromMs: Math.max(cut.toMs, part.fromMs), toMs: part.toMs };
      return [left, right].filter((p) => p.toMs > p.fromMs);
    });
  }
  return parts.filter((part) => part.toMs - part.fromMs >= 1_000);
};
export const WATCHDOG_INTERVAL_MS = 30_000;
export const GLOBAL_READ_ATTEMPTS = 3;
export const GLOBAL_RETRY_DELAY_MS = 2_000;

export type ObserverDeps = {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly db: Database.Database;
  readonly rpcWsUrl: string;
  readonly fetchAccounts: ReadAccounts;
  readonly fetchSlot: ReadSlot;
  readonly createInternalId: () => string;
  readonly notify: (text: string) => void;
  readonly signal: AbortSignal;
  readonly connectRpc?: ConnectRpcSocket;
  readonly readPowerSource?: ReadPowerSource;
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
  const crashed = store.startSession();
  if (crashed.sessions > 0) {
    logger.warn(crashed, 'closed sessions left open by a crash');
  }
  const startedAtMs = clock.monotonicMs();
  let lastCreatedLaunchAtMs: number | undefined;
  let lastNotificationAtMs: number | undefined;
  let heliusDownSinceMs: number | undefined;
  // A feed that drops again before it has stayed up keeps its outage's start, so a socket that
  // opens and closes straight away still counts as down and raises the alarm.
  let lastOutage: { readonly sinceMs: number; readonly restoredAtMs: number } | undefined;
  // When the open feed_gaps row began, so a pause records only what that row doesn't cover.
  let openGapFrom: Date | undefined;
  // Outages closed since the last watchdog tick, so a pause row never repeats one.
  let closedOutages: Span[] = [];
  let pauses: Pause[] = [];
  // The end of the latest pause, until the feed is heard, drops or is restored. The first drop after
  // it, with nothing heard in between, was dead from the wake.
  let unheardSinceWake: { readonly atMs: number; readonly at: Date } | undefined;

  const flaggedCurves = new Set<string>();
  let invariantViolations = 0;
  let refusedSubscriptions = 0;
  let gapWriteFailures = 0;
  // Gap rows are bookkeeping for later analysis. A failed write is logged and counted, never thrown:
  // these run inside socket handlers, where a throw would drop a frame or end the process.
  const recordGap = (what: string, write: () => void): void => {
    try {
      write();
    } catch (err) {
      gapWriteFailures += 1;
      logger.error({ err, what }, 'gap row not recorded');
    }
  };
  let heliusCalls = 0;
  const fetchAccounts: ReadAccounts = (addresses) => {
    heliusCalls += 1;
    return deps.fetchAccounts(addresses);
  };
  const fetchSlot: ReadSlot = () => {
    heliusCalls += 1;
    return deps.fetchSlot();
  };
  const heliusUsage = () => ({
    heliusBytes: subscriptions.bytesReceived(),
    heliusCalls: heliusCalls + subscriptions.socketsOpened(),
  });
  const checkSnapshot = (event: Extract<CurveTrackerEvent, { type: 'snapshot' }>): void => {
    const { snapshot } = event;
    const reserve = checkReserveInvariant(snapshot.state, constants.value);
    const quote = checkQuoteInvariant(snapshot.state, constants.value);
    if (reserve.kind !== 'violated' && quote.kind !== 'violated') return;
    invariantViolations += 1;
    if (flaggedCurves.has(snapshot.curveAddress)) return;
    flaggedCurves.add(snapshot.curveAddress);
    logger.warn(
      { curve: snapshot.curveAddress, slot: snapshot.slot.toString(), reserve, quote },
      'curve snapshot breaks an invariant',
    );
  };

  const handleSubscriptionEvent = (event: ProgramSubscriptionEvent): void => {
    switch (event.type) {
      case 'notification':
        unheardSinceWake = undefined;
        lastNotificationAtMs = clock.monotonicMs();
        watcher.observeSlot(event.slot);
        tracker.handleNotification({
          curveAddress: event.account,
          slot: event.slot,
          dataBase64: event.dataBase64,
        });
        return;
      case 'subscribed':
        tracker.handleBlockSubscribed(event.key);
        recordGap('block confirmed', () => store.recordBlockConfirmed(event.key, clock.now()));
        return;
      case 'resubscribed':
        recordGap('blocks resubscribing', () =>
          store.recordBlocksWaiting(event.keys, 'resubscribing', clock.now()),
        );
        return;
      case 'subscribe_failed':
        refusedSubscriptions += 1;
        recordGap('block refused', () =>
          store.recordBlocksWaiting([event.key], 'refused', clock.now()),
        );
        logger.warn(
          { block: event.key.toString(), reason: event.reason },
          'creation block subscription refused',
        );
        return;
      default:
        event satisfies never;
    }
  };

  const subscriptions = createProgramSubscriptionConnection({
    clock,
    logger,
    url: deps.rpcWsUrl,
    paramsFor: creationBlockSubscription,
    onEvent: handleSubscriptionEvent,
    onDropped: (at) => {
      const nowMs = clock.monotonicMs();
      heliusDownSinceMs =
        lastOutage !== undefined && nowMs - lastOutage.restoredAtMs < STABLE_CONNECTION_MS
          ? lastOutage.sinceMs
          : nowMs;
      const wake = unheardSinceWake;
      unheardSinceWake = undefined;
      const from = wake !== undefined && nowMs - wake.atMs < PAUSE_LATE_MS ? wake.at : at;
      openGapFrom = from;
      recordGap('feed dropped', () => store.recordFeedDropped('helius', from));
    },
    onRestored: (at) => {
      if (heliusDownSinceMs !== undefined) {
        lastOutage = { sinceMs: heliusDownSinceMs, restoredAtMs: clock.monotonicMs() };
      }
      heliusDownSinceMs = undefined;
      unheardSinceWake = undefined;
      if (openGapFrom !== undefined) {
        closedOutages.push({ fromMs: openGapFrom.getTime(), toMs: at.getTime() });
      }
      openGapFrom = undefined;
      recordGap('feed restored', () => store.recordFeedRestored('helius', at));
    },
    ...(deps.connectRpc === undefined ? {} : { connect: deps.connectRpc }),
  });

  const watcher = createCreationBlockWatcher({
    clock,
    subscriptions,
    keepBlocks: () => tracker.trackedBlocks(),
    fetchSlot,
  });

  const tracker = createCurveTracker({
    clock,
    fetchAccounts,
    createInternalId: deps.createInternalId,
    emit: (event) => {
      switch (event.type) {
        case 'launch':
          if (event.launch.detection === 'created') lastCreatedLaunchAtMs = clock.monotonicMs();
          store.recordLaunch(event.launch);
          return;
        case 'snapshot':
          checkSnapshot(event);
          store.recordSnapshot(event.snapshot);
          return;
        case 'ended':
          flaggedCurves.delete(event.ended.curveAddress);
          store.recordTrackingEnded(event.ended);
          return;
        case 'decode_failed':
          logger.warn(
            { curve: event.curveAddress, error: event.error, bytes: event.bytes },
            'curve account did not decode',
          );
          return;
        default:
          return event satisfies never;
      }
    },
  });

  const logStats = (): void => {
    const blocks = watcher.stats();
    logger.info(
      {
        tracker: tracker.stats(),
        blocks: { ...blocks, currentSlot: blocks.currentSlot?.toString() },
        store: store.stats(),
        ...heliusUsage(),
        invariantViolations,
        refusedSubscriptions,
        gapWriteFailures,
        failedUnsubscribes: subscriptions.failedUnsubscribes(),
        socketsOpened: subscriptions.socketsOpened(),
        unansweredRequestDrops: subscriptions.unansweredRequestDrops(),
      },
      'observer stats',
    );
  };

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

  let onBatterySinceMs: number | undefined;
  let readingPower = false;
  // Read in the background so a slow pmset never delays the watchdog. An unreadable answer keeps
  // the last known state.
  const refreshPowerSource = (): void => {
    const read = deps.readPowerSource;
    if (read === undefined || readingPower) return;
    readingPower = true;
    const askedAtMs = clock.monotonicMs();
    void read()
      .then((source) => {
        if (source === 'battery' && onBatterySinceMs === undefined) {
          onBatterySinceMs = askedAtMs;
          logger.warn('running on battery power');
        } else if (source === 'ac' && onBatterySinceMs !== undefined) {
          onBatterySinceMs = undefined;
          logger.info('back on mains power');
        }
      })
      .catch((error: unknown) =>
        logger.warn({ err: describeError(error) }, 'power source read failed'),
      )
      .finally(() => {
        readingPower = false;
      });
  };

  // A socket can outlive a sleep, or be found dead only after the wake, so the feed's own drop and
  // restore would mark the sleep as live data in which nothing traded.
  const recordPause = (pausedMs: number, nowMs: number): void => {
    const nowAt = clock.now();
    const covered = [...closedOutages];
    if (openGapFrom !== undefined) covered.push({ fromMs: openGapFrom.getTime(), toMs: Infinity });
    for (const part of subtractSpans(
      { fromMs: nowAt.getTime() - pausedMs, toMs: nowAt.getTime() },
      covered,
    )) {
      recordGap('pause', () =>
        store.recordFeedPaused('helius', new Date(part.fromMs), new Date(part.toMs)),
      );
    }
    unheardSinceWake = { atMs: nowMs, at: nowAt };
    pauses = [...pauses, { endedAtMs: nowMs, lengthMs: pausedMs }].slice(-MAX_PAUSES_KEPT);
    logger.warn({ pausedMs }, 'observer was paused');
    const length =
      pausedMs < 2 * 60_000
        ? `${Math.round(pausedMs / 1_000)} s`
        : `${Math.round(pausedMs / 60_000)} min`;
    deps.notify(
      `⚠️ the observer was paused for ${length}, most likely by the machine sleeping; that stretch is marked as a gap in the data`,
    );
  };

  let watchdog: WatchdogState = initialWatchdogState;
  const runWatchdog = async (): Promise<void> => {
    let lastTickAtMs = clock.monotonicMs();
    while (!statsStop.signal.aborted) {
      try {
        await clock.sleep(WATCHDOG_INTERVAL_MS, { signal: statsStop.signal });
      } catch {
        return;
      }
      const nowMs = clock.monotonicMs();
      const sinceLastTickMs = nowMs - lastTickAtMs;
      lastTickAtMs = nowMs;
      if (sinceLastTickMs - WATCHDOG_INTERVAL_MS >= PAUSE_LATE_MS) {
        recordPause(sinceLastTickMs, nowMs);
      }
      closedOutages = [];
      refreshPowerSource();
      const result = evaluateWatchdog(watchdog, {
        nowMs,
        startedAtMs,
        lastCreatedLaunchAtMs,
        lastNotificationAtMs,
        blocks: subscriptions.subscribed().length,
        heliusDownSinceMs,
        pauses,
        onBatterySinceMs,
        ...heliusUsage(),
        dataErrors:
          tracker.stats().decodeFailures +
          tracker.stats().consumerFailures +
          invariantViolations +
          store.stats().writeFailures +
          store.stats().snapshotsDropped,
        refusedSubscriptions,
        unansweredRequestDrops: subscriptions.unansweredRequestDrops(),
      });
      watchdog = result.state;
      for (const message of result.messages) {
        logger.warn({ alarm: message }, 'watchdog');
        deps.notify(message);
      }
    }
  };

  const usageNow = () => ({ ...store.stats(), ...heliusUsage() });
  // Taken before anything starts, so the first day counts the calls made while starting.
  const runDailySummary = async (
    startedAt: Date,
    baseline: ReturnType<typeof usageNow>,
  ): Promise<void> => {
    let from = startedAt;
    let previous = baseline;
    while (!statsStop.signal.aborted) {
      try {
        await clock.sleep(msUntilNextUtcMidnight(clock.now()), { signal: statsStop.signal });
      } catch {
        return;
      }
      const to = clock.now();
      store.flush();
      const current = usageNow();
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
        }),
      );
      from = to;
      previous = current;
    }
  };

  const summaryFrom = clock.now();
  const summaryBaseline = usageNow();
  const stopWatcher = new AbortController();
  const stopTracker = new AbortController();
  const stopSubscriptions = new AbortController();
  const stopStore = new AbortController();
  const running = {
    store: store.start(stopStore.signal),
    subscriptions: subscriptions.start(stopSubscriptions.signal),
    tracker: tracker.start(stopTracker.signal),
    watcher: watcher.start(stopWatcher.signal),
    stats: runStats(),
    watchdog: runWatchdog(),
    summary: runDailySummary(summaryFrom, summaryBaseline),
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
  stopWatcher.abort();
  await settle(running.watcher);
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
