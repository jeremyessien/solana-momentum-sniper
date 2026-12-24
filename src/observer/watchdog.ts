export const NO_LAUNCHES_MS = 10 * 60_000;
export const NO_NOTIFICATIONS_MS = 3 * 60_000;
export const FEED_DOWN_MS = 2 * 60_000;
export const DATA_ERROR_REPEAT_MS = 60 * 60_000;
export const BUDGET_WINDOW_MS = 60 * 60_000;
export const BUDGET_ALARM_SHARE = 0.7;
// Helius meters WebSocket traffic at 20 credits per MB (2 per 0.1 MB) and ordinary RPC calls at 1
// credit each; the free plan has 1M credits a month (helius.dev/docs/billing/credits, 24 Dec 2026).
export const CREDITS_PER_MB = 20;
export const CREDITS_PER_CALL = 1;
export const FREE_CREDITS_PER_MONTH = 1_000_000;
const MONTH_MS = 30 * 24 * 60 * 60_000;

export type Observation = {
  readonly nowMs: number;
  readonly startedAtMs: number;
  readonly lastLaunchAtMs: number | undefined;
  readonly lastNotificationAtMs: number | undefined;
  readonly tracking: number;
  readonly heliusDownSinceMs: number | undefined;
  readonly pumpPortalDownSinceMs: number | undefined;
  readonly heliusBytes: number;
  readonly heliusCalls: number;
  readonly dataErrors: number;
  readonly trackingFailures: number;
};

type AlarmName = 'no_launches' | 'no_notifications' | 'helius_down' | 'pumpportal_down' | 'budget';

type AlarmState = { readonly on: boolean; readonly fineSinceMs: number | undefined };

type Watch = { readonly sinceMs: number | undefined; readonly suppressed: boolean };

export type WatchdogState = {
  readonly alarms: Readonly<Record<AlarmName, AlarmState>>;
  readonly launchWatch: Watch;
  readonly notificationWatch: Watch;
  readonly usageSamples: readonly { readonly atMs: number; readonly credits: number }[];
  readonly dataErrors: Reported;
  readonly trackingFailures: Reported;
};

type Reported = { readonly count: number; readonly atMs: number | undefined };

const OFF: AlarmState = { on: false, fineSinceMs: undefined };
const WATCHING: Watch = { sinceMs: undefined, suppressed: false };

export const initialWatchdogState: WatchdogState = {
  alarms: {
    no_launches: OFF,
    no_notifications: OFF,
    helius_down: OFF,
    pumpportal_down: OFF,
    budget: OFF,
  },
  launchWatch: WATCHING,
  notificationWatch: WATCHING,
  usageSamples: [],
  dataErrors: { count: 0, atMs: undefined },
  trackingFailures: { count: 0, atMs: undefined },
};

export const heliusCredits = (bytes: number, calls: number): number =>
  (bytes / 1_000_000) * CREDITS_PER_MB + calls * CREDITS_PER_CALL;

export const projectedFreeTierShare = (creditsPerMs: number): number =>
  (creditsPerMs * MONTH_MS) / FREE_CREDITS_PER_MONTH;

const minutes = (ms: number): number => Math.round(ms / 60_000);
const percent = (share: number): string => `${Math.round(share * 100)}%`;

type Status = 'bad' | 'fine' | 'unsure';

type Check = {
  readonly status: Status;
  readonly clearAfterMs: number;
  readonly raised: () => string;
  readonly cleared: string;
};

// While a check can't be judged (its feed is down, nothing is tracked) the quiet time restarts
// once it can be judged again, so an outage doesn't count as silence.
const nextWatch = (previous: Watch, suppressed: boolean, nowMs: number): Watch => {
  if (suppressed) return { sinceMs: undefined, suppressed: true };
  if (previous.suppressed) return { sinceMs: nowMs, suppressed: false };
  return previous;
};

// A count that only goes up is reported when it grows, at most once an hour, with how much it grew
// since the last report.
const reportGrowth = (
  previous: Reported,
  count: number,
  nowMs: number,
  describe: (added: number) => string,
  messages: string[],
): Reported => {
  const added = count - previous.count;
  const canReport = previous.atMs === undefined || nowMs - previous.atMs >= DATA_ERROR_REPEAT_MS;
  if (added <= 0 || !canReport) return previous;
  messages.push(`🚨 ${describe(added)}`);
  return { count, atMs: nowMs };
};

const statusOf = (bad: boolean, fine: boolean): Status => (bad ? 'bad' : fine ? 'fine' : 'unsure');

export const evaluateWatchdog = (
  state: WatchdogState,
  o: Observation,
): { readonly state: WatchdogState; readonly messages: readonly string[] } => {
  const messages: string[] = [];

  const credits = heliusCredits(o.heliusBytes, o.heliusCalls);
  const withNew = [...state.usageSamples, { atMs: o.nowMs, credits }];
  let firstKept = 0;
  while (
    firstKept + 1 < withNew.length &&
    o.nowMs - (withNew[firstKept + 1]?.atMs ?? o.nowMs) >= BUDGET_WINDOW_MS
  ) {
    firstKept += 1;
  }
  const usageSamples = withNew.slice(firstKept);
  const oldest = usageSamples[0];
  const windowMs = oldest === undefined ? 0 : o.nowMs - oldest.atMs;
  const share =
    oldest !== undefined && windowMs >= BUDGET_WINDOW_MS
      ? projectedFreeTierShare((credits - oldest.credits) / windowMs)
      : undefined;

  const launchWatch = nextWatch(state.launchWatch, o.pumpPortalDownSinceMs !== undefined, o.nowMs);
  const notificationWatch = nextWatch(
    state.notificationWatch,
    o.heliusDownSinceMs !== undefined || o.tracking === 0,
    o.nowMs,
  );
  const quietFor = (lastAtMs: number | undefined, watch: Watch): number =>
    o.nowMs - Math.max(lastAtMs ?? o.startedAtMs, watch.sinceMs ?? o.startedAtMs);
  const recent = (lastAtMs: number | undefined, withinMs: number): boolean =>
    lastAtMs !== undefined && o.nowMs - lastAtMs < withinMs;
  const downFor = (sinceMs: number | undefined): number =>
    sinceMs === undefined ? 0 : o.nowMs - sinceMs;
  const launchQuietMs = quietFor(o.lastLaunchAtMs, launchWatch);
  const notificationQuietMs = quietFor(o.lastNotificationAtMs, notificationWatch);

  const checks: Record<AlarmName, Check> = {
    no_launches: {
      status: launchWatch.suppressed
        ? 'unsure'
        : statusOf(launchQuietMs >= NO_LAUNCHES_MS, recent(o.lastLaunchAtMs, NO_LAUNCHES_MS)),
      clearAfterMs: 0,
      raised: () => `no launches from PumpPortal for ${minutes(launchQuietMs)} min`,
      cleared: 'launches are coming in again',
    },
    no_notifications: {
      status: notificationWatch.suppressed
        ? 'unsure'
        : statusOf(
            notificationQuietMs >= NO_NOTIFICATIONS_MS,
            recent(o.lastNotificationAtMs, NO_NOTIFICATIONS_MS),
          ),
      clearAfterMs: 0,
      raised: () =>
        `tracking ${o.tracking} curves but no Helius update for ${minutes(notificationQuietMs)} min`,
      cleared: 'Helius curve updates are coming in again',
    },
    helius_down: {
      status: statusOf(
        downFor(o.heliusDownSinceMs) >= FEED_DOWN_MS,
        o.heliusDownSinceMs === undefined,
      ),
      clearAfterMs: FEED_DOWN_MS,
      raised: () => `Helius connection down for ${minutes(downFor(o.heliusDownSinceMs))} min`,
      cleared: 'Helius connection is back',
    },
    pumpportal_down: {
      status: statusOf(
        downFor(o.pumpPortalDownSinceMs) >= FEED_DOWN_MS,
        o.pumpPortalDownSinceMs === undefined,
      ),
      clearAfterMs: FEED_DOWN_MS,
      raised: () =>
        `PumpPortal connection down for ${minutes(downFor(o.pumpPortalDownSinceMs))} min`,
      cleared: 'PumpPortal connection is back',
    },
    budget: {
      status: share === undefined ? 'unsure' : statusOf(share > BUDGET_ALARM_SHARE, true),
      clearAfterMs: BUDGET_WINDOW_MS,
      raised: () =>
        `Helius usage projects to ${percent(share ?? 0)} of the free credits this month`,
      cleared: `Helius usage is back under ${percent(BUDGET_ALARM_SHARE)} of the free credits`,
    },
  };

  const alarms = { ...state.alarms };
  for (const name of Object.keys(checks) as AlarmName[]) {
    const check = checks[name];
    const current = state.alarms[name];
    if (check.status === 'bad') {
      if (!current.on) messages.push(`🚨 ${check.raised()}`);
      alarms[name] = { on: true, fineSinceMs: undefined };
    } else if (!current.on) {
    } else if (check.status === 'unsure') {
      alarms[name] = { on: true, fineSinceMs: undefined };
    } else {
      const fineSinceMs = current.fineSinceMs ?? o.nowMs;
      if (o.nowMs - fineSinceMs >= check.clearAfterMs) {
        messages.push(`✅ ${check.cleared}`);
        alarms[name] = OFF;
      } else {
        alarms[name] = { on: true, fineSinceMs };
      }
    }
  }

  const dataErrors = reportGrowth(
    state.dataErrors,
    o.dataErrors,
    o.nowMs,
    (added) => `${added} new decode failures or invariant violations (check the logs)`,
    messages,
  );
  // A curve that can't be tracked is ended at once, so it never shows up as a quiet tracked curve.
  const trackingFailures = reportGrowth(
    state.trackingFailures,
    o.trackingFailures,
    o.nowMs,
    (added) => `Helius refused to track ${added} more coins (check the logs)`,
    messages,
  );

  return {
    state: {
      alarms,
      launchWatch,
      notificationWatch,
      usageSamples,
      dataErrors,
      trackingFailures,
    },
    messages,
  };
};
