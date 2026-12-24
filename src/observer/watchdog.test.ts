import { describe, expect, test } from 'vitest';
import {
  BUDGET_WINDOW_MS,
  DATA_ERROR_REPEAT_MS,
  evaluateWatchdog,
  FEED_DOWN_MS,
  FREE_CREDITS_PER_MONTH,
  heliusCredits,
  initialWatchdogState,
  NO_LAUNCHES_MS,
  NO_NOTIFICATIONS_MS,
  type Observation,
  ON_BATTERY_MS,
  type Pause,
  projectedFreeTierShare,
  type WatchdogState,
} from './watchdog.js';

const healthy = (nowMs: number, overrides: Partial<Observation> = {}): Observation => ({
  nowMs,
  startedAtMs: 0,
  lastCreatedLaunchAtMs: nowMs,
  lastNotificationAtMs: nowMs,
  blocks: 23,
  heliusDownSinceMs: undefined,
  pauses: [],
  onBatterySinceMs: undefined,
  heliusBytes: 0,
  heliusCalls: 0,
  dataErrors: 0,
  refusedSubscriptions: 0,
  unansweredRequestDrops: 0,
  ...overrides,
});

const run = (observations: readonly Observation[]) => {
  let state: WatchdogState = initialWatchdogState;
  const messages: string[][] = [];
  for (const o of observations) {
    const result = evaluateWatchdog(state, o);
    state = result.state;
    messages.push([...result.messages]);
  }
  return messages;
};

const MIN = 60_000;

describe('no launches', () => {
  test('fires once after 10 quiet minutes, stays quiet while it lasts, clears on the next launch', () => {
    const messages = run([
      healthy(1 * MIN),
      healthy(NO_LAUNCHES_MS + 1 * MIN - 1, { lastCreatedLaunchAtMs: 1 * MIN }),
      healthy(NO_LAUNCHES_MS + 1 * MIN, { lastCreatedLaunchAtMs: 1 * MIN }),
      healthy(NO_LAUNCHES_MS + 5 * MIN, { lastCreatedLaunchAtMs: 1 * MIN }),
      healthy(NO_LAUNCHES_MS + 6 * MIN),
    ]);

    expect(messages).toEqual([
      [],
      [],
      ['🚨 no new curve seen in its creation slot for 10 min'],
      [],
      ['✅ new curves are coming in again (after 15 min)'],
    ]);
  });

  test('counts from start-up when nothing has launched yet', () => {
    expect(run([healthy(NO_LAUNCHES_MS, { lastCreatedLaunchAtMs: undefined })])).toEqual([
      ['🚨 no new curve seen in its creation slot for 10 min'],
    ]);
  });

  test('fires even when no creation block is subscribed, since that is never healthy', () => {
    expect(run([healthy(NO_LAUNCHES_MS, { lastCreatedLaunchAtMs: undefined, blocks: 0 })])).toEqual(
      [['🚨 no new curve seen in its creation slot for 10 min']],
    );
  });

  test('stays silent while Helius itself is down, since that alarm covers it', () => {
    const [messages] = run([
      healthy(NO_LAUNCHES_MS, { lastCreatedLaunchAtMs: 0, heliusDownSinceMs: NO_LAUNCHES_MS - 1 }),
    ]);

    expect(messages).toEqual([]);
  });
});

describe('no notifications', () => {
  test('fires after 3 quiet minutes while blocks are subscribed, and clears on the next update', () => {
    const messages = run([
      healthy(NO_NOTIFICATIONS_MS - 1, { lastNotificationAtMs: 0 }),
      healthy(NO_NOTIFICATIONS_MS, { lastNotificationAtMs: 0, blocks: 21 }),
      healthy(NO_NOTIFICATIONS_MS + MIN),
    ]);

    expect(messages).toEqual([
      [],
      ['🚨 21 creation blocks subscribed but no Helius update for 3 min'],
      ['✅ Helius curve updates are coming in again (after 4 min)'],
    ]);
  });

  test('fires when no block is subscribed, saying so', () => {
    expect(run([healthy(NO_NOTIFICATIONS_MS, { lastNotificationAtMs: 0, blocks: 0 })])).toEqual([
      ['🚨 0 creation blocks subscribed but no Helius update for 3 min'],
    ]);
  });
});

describe('after a pause', () => {
  const silentSinceStart = (nowMs: number, pauses: Pause[]) =>
    healthy(nowMs, { lastCreatedLaunchAtMs: 0, lastNotificationAtMs: 0, pauses });

  test('time paused does not count as quiet', () => {
    const pauses = [{ endedAtMs: 64 * MIN, lengthMs: 62 * MIN }];
    const messages = run([silentSinceStart(64 * MIN, pauses), silentSinceStart(65 * MIN, pauses)]);

    expect(messages).toEqual([
      [],
      ['🚨 23 creation blocks subscribed but no Helius update for 3 min'],
    ]);
  });

  test('only the paused time after the silence began, and none before it, is left out', () => {
    const silentSince = (nowMs: number) =>
      healthy(nowMs, {
        lastNotificationAtMs: 10 * MIN,
        pauses: [
          { endedAtMs: 2 * MIN, lengthMs: MIN },
          { endedAtMs: 12 * MIN, lengthMs: 5 * MIN },
        ],
      });
    const messages = run([silentSince(15 * MIN - 1), silentSince(15 * MIN)]);

    expect(messages).toEqual([
      [],
      ['🚨 23 creation blocks subscribed but no Helius update for 3 min'],
    ]);
  });

  test('a silence that runs across short sleeps still adds up to an alarm', () => {
    const p1 = { endedAtMs: 3 * MIN, lengthMs: 2 * MIN };
    const p2 = { endedAtMs: 6 * MIN, lengthMs: 2 * MIN };
    const messages = run([
      silentSinceStart(3 * MIN, [p1]),
      silentSinceStart(6 * MIN, [p1, p2]),
      silentSinceStart(7 * MIN, [p1, p2]),
    ]);

    expect(messages).toEqual([
      [],
      [],
      ['🚨 23 creation blocks subscribed but no Helius update for 3 min'],
    ]);
  });
});

describe('on battery', () => {
  test('fires after 2 minutes on battery, and clears on mains power saying how long it lasted', () => {
    const battery = (nowMs: number) => healthy(nowMs, { onBatterySinceMs: MIN });
    const messages = run([
      battery(MIN + ON_BATTERY_MS - 1),
      battery(MIN + ON_BATTERY_MS),
      battery(20 * MIN),
      healthy(21 * MIN),
      healthy(22 * MIN),
    ]);

    expect(messages).toEqual([
      [],
      ['🚨 running on battery power for 2 min; recording stops if the machine sleeps'],
      [],
      ['✅ back on mains power (after 20 min)'],
      [],
    ]);
  });
});

describe('Helius down', () => {
  test('fires after 2 minutes down and clears after 2 minutes back', () => {
    const label = 'Helius';
    const down = (nowMs: number) => healthy(nowMs, { heliusDownSinceMs: 0 });
    const messages = run([
      down(FEED_DOWN_MS - 1),
      down(FEED_DOWN_MS),
      healthy(FEED_DOWN_MS + MIN),
      down(FEED_DOWN_MS + MIN + 1),
      healthy(FEED_DOWN_MS + 2 * MIN),
      healthy(FEED_DOWN_MS + 2 * MIN + FEED_DOWN_MS - 1),
      healthy(FEED_DOWN_MS + 2 * MIN + FEED_DOWN_MS),
    ]);

    expect(messages).toEqual([
      [],
      [`🚨 ${label} connection down for 2 min`],
      [],
      [],
      [],
      [],
      [`✅ ${label} connection is back (after 4 min)`],
    ]);
  });
});

describe('credit budget', () => {
  const bytesPerMsAt = (share: number): number =>
    share / projectedFreeTierShare(heliusCredits(1, 0));

  test('the projection matches the design note: 0.389 MB/min is about 34% of the free tier', () => {
    expect(projectedFreeTierShare(heliusCredits(389_000, 0) / MIN)).toBeCloseTo(0.336, 3);
  });

  test('RPC calls count at a credit each, so calls alone can raise the alarm', () => {
    const callsPerHour = 0.8 * (FREE_CREDITS_PER_MONTH / (30 * 24));
    const messages = run([
      healthy(0, { heliusCalls: 0 }),
      healthy(BUDGET_WINDOW_MS, { heliusCalls: callsPerHour }),
    ]);

    expect(messages).toEqual([
      [],
      ['🚨 Helius usage projects to 80% of the free credits this month'],
    ]);
  });

  test('waits for a full hour of traffic before judging', () => {
    const rate = bytesPerMsAt(0.9);
    const messages = run([
      healthy(0, { heliusBytes: 0 }),
      healthy(BUDGET_WINDOW_MS - 1, { heliusBytes: rate * (BUDGET_WINDOW_MS - 1) }),
    ]);

    expect(messages).toEqual([[], []]);
  });

  test('fires above 70% over the last hour and clears after an hour back under', () => {
    const high = bytesPerMsAt(0.75);
    const low = bytesPerMsAt(0.5);
    const atHour = (hours: number, bytes: number) =>
      healthy(hours * BUDGET_WINDOW_MS, { heliusBytes: bytes });
    const h1 = high * BUDGET_WINDOW_MS;
    const messages = run([
      atHour(0, 0),
      atHour(1, h1),
      atHour(2, h1 + low * BUDGET_WINDOW_MS),
      atHour(2.5, h1 + low * 1.5 * BUDGET_WINDOW_MS),
      atHour(3, h1 + low * 2 * BUDGET_WINDOW_MS),
    ]);

    expect(messages).toEqual([
      [],
      ['🚨 Helius usage projects to 75% of the free credits this month'],
      [],
      [],
      ['✅ Helius usage is back under 70% of the free credits'],
    ]);
  });

  test('judges only the last hour, so a quiet start does not hide a busy hour', () => {
    const low = bytesPerMsAt(0.5);
    const high = bytesPerMsAt(0.9);
    const l1 = low * BUDGET_WINDOW_MS;
    const messages = run([
      healthy(0, { heliusBytes: 0 }),
      healthy(BUDGET_WINDOW_MS, { heliusBytes: l1 }),
      healthy(2 * BUDGET_WINDOW_MS, { heliusBytes: l1 + high * BUDGET_WINDOW_MS }),
    ]);

    expect(messages[2]).toEqual(['🚨 Helius usage projects to 90% of the free credits this month']);
  });

  test('fires just above 70%', () => {
    const rate = bytesPerMsAt(0.7 + 1e-6);
    expect(
      run([
        healthy(0, { heliusBytes: 0 }),
        healthy(BUDGET_WINDOW_MS, { heliusBytes: rate * BUDGET_WINDOW_MS }),
      ])[1],
    ).toEqual(['🚨 Helius usage projects to 70% of the free credits this month']);
  });

  test('stays quiet at 70% or below', () => {
    // Converting bytes to credits and back can land a rounding error above exactly 70%.
    const rate = bytesPerMsAt(0.7 - 1e-12);
    expect(
      run([
        healthy(0, { heliusBytes: 0 }),
        healthy(BUDGET_WINDOW_MS, { heliusBytes: rate * BUDGET_WINDOW_MS }),
      ]),
    ).toEqual([[], []]);
  });
});

describe('data errors', () => {
  test('reports new errors at most once an hour, with the count since the last report', () => {
    const messages = run([
      healthy(MIN, { dataErrors: 2 }),
      healthy(2 * MIN, { dataErrors: 5 }),
      healthy(MIN + DATA_ERROR_REPEAT_MS, { dataErrors: 6 }),
      healthy(2 * MIN + DATA_ERROR_REPEAT_MS, { dataErrors: 6 }),
    ]);

    expect(messages).toEqual([
      [
        '🚨 2 new data errors: decode failures, broken invariants or failed writes (check the logs)',
      ],
      [],
      [
        '🚨 4 new data errors: decode failures, broken invariants or failed writes (check the logs)',
      ],
      [],
    ]);
  });
});

describe('reconnects for an unanswered request', () => {
  test('are reported at most once an hour, with the count since the last report', () => {
    const messages = run([
      healthy(MIN, { unansweredRequestDrops: 1 }),
      healthy(2 * MIN, { unansweredRequestDrops: 2 }),
      healthy(MIN + DATA_ERROR_REPEAT_MS, { unansweredRequestDrops: 9 }),
    ]);

    expect(messages).toEqual([
      [
        '🚨 Helius left a request unanswered for 60 s; reconnected 1 more times for it (check the logs)',
      ],
      [],
      [
        '🚨 Helius left a request unanswered for 60 s; reconnected 8 more times for it (check the logs)',
      ],
    ]);
  });
});

describe('refused subscriptions', () => {
  test('refusals are reported at most once an hour, with the count since the last report', () => {
    const messages = run([
      healthy(MIN, { refusedSubscriptions: 3 }),
      healthy(2 * MIN, { refusedSubscriptions: 40 }),
      healthy(MIN + DATA_ERROR_REPEAT_MS, { refusedSubscriptions: 900 }),
    ]);

    expect(messages).toEqual([
      ['🚨 Helius refused 3 more creation block subscriptions (check the logs)'],
      [],
      ['🚨 Helius refused 897 more creation block subscriptions (check the logs)'],
    ]);
  });

  test('are counted apart from data errors, each with its own hourly limit', () => {
    const messages = run([
      healthy(MIN, { dataErrors: 1 }),
      healthy(2 * MIN, { dataErrors: 1, refusedSubscriptions: 2 }),
    ]);

    expect(messages).toEqual([
      [
        '🚨 1 new data errors: decode failures, broken invariants or failed writes (check the logs)',
      ],
      ['🚨 Helius refused 2 more creation block subscriptions (check the logs)'],
    ]);
  });
});

describe('when a check cannot be judged', () => {
  test('a Helius outage neither clears the launch alarm nor counts as silence afterwards', () => {
    const quiet = { lastCreatedLaunchAtMs: 0 };
    const messages = run([
      healthy(NO_LAUNCHES_MS + MIN, quiet),
      healthy(NO_LAUNCHES_MS + 2 * MIN, {
        ...quiet,
        heliusDownSinceMs: NO_LAUNCHES_MS + 2 * MIN,
      }),
      healthy(NO_LAUNCHES_MS + 30 * MIN, {
        ...quiet,
        heliusDownSinceMs: NO_LAUNCHES_MS + 2 * MIN,
      }),
      healthy(NO_LAUNCHES_MS + 31 * MIN, quiet),
      healthy(NO_LAUNCHES_MS + 32 * MIN, { lastCreatedLaunchAtMs: NO_LAUNCHES_MS + 32 * MIN }),
    ]);

    expect(messages.map((m) => m.filter((text) => !text.includes('Helius connection')))).toEqual([
      ['🚨 no new curve seen in its creation slot for 11 min'],
      [],
      [],
      [],
      ['✅ new curves are coming in again (after 42 min)'],
    ]);
  });

  test('after a long outage the quiet time starts again when the feed comes back', () => {
    const quiet = { lastCreatedLaunchAtMs: 0 };
    const back = 40 * MIN;
    const messages = run([
      healthy(MIN, { ...quiet, heliusDownSinceMs: MIN }),
      healthy(back - MIN, { ...quiet, heliusDownSinceMs: MIN }),
      healthy(back, quiet),
      healthy(back + NO_LAUNCHES_MS - 1, quiet),
      healthy(back + NO_LAUNCHES_MS, quiet),
    ]);

    const launchAlarms = messages.map((m) => m.filter((text) => text.includes('creation slot')));

    expect(launchAlarms.slice(2)).toEqual([
      [],
      [],
      ['🚨 no new curve seen in its creation slot for 10 min'],
    ]);
  });

  test('a Helius drop does not clear the update alarm', () => {
    const quiet = { lastNotificationAtMs: 0 };
    const messages = run([
      healthy(NO_NOTIFICATIONS_MS, quiet),
      healthy(NO_NOTIFICATIONS_MS + 30_000, { ...quiet, heliusDownSinceMs: NO_NOTIFICATIONS_MS }),
      healthy(NO_NOTIFICATIONS_MS + MIN, quiet),
      healthy(NO_NOTIFICATIONS_MS + 2 * MIN, {
        lastNotificationAtMs: NO_NOTIFICATIONS_MS + 2 * MIN,
      }),
    ]);

    expect(messages.slice(1)).toEqual([
      [],
      [],
      ['✅ Helius curve updates are coming in again (after 5 min)'],
    ]);
  });

  test('a Helius outage raises only the connection alarm, and the update wait restarts after it', () => {
    const quiet = { lastNotificationAtMs: 0 };
    const back = 10 * MIN;
    const messages = run([
      healthy(5 * MIN, { ...quiet, heliusDownSinceMs: 0 }),
      healthy(back, quiet),
      healthy(back + NO_NOTIFICATIONS_MS - 1, quiet),
    ]);

    expect(messages.flat().filter((text) => text.includes('update'))).toEqual([]);
  });

  test('a second long outage before the all-clear counts from the first', () => {
    const messages = run([
      healthy(2.5 * MIN, { heliusDownSinceMs: 0 }),
      healthy(3 * MIN),
      healthy(6.5 * MIN, { heliusDownSinceMs: 4 * MIN }),
      healthy(7 * MIN),
      healthy(7 * MIN + FEED_DOWN_MS),
    ]);

    expect(messages.flat().filter((text) => text.includes('Helius connection'))).toEqual([
      '🚨 Helius connection down for 3 min',
      '✅ Helius connection is back (after 7 min)',
    ]);
  });

  test('a feed that drops again before the all-clear restarts the wait', () => {
    const messages = run([
      healthy(2.5 * MIN, { heliusDownSinceMs: 0 }),
      healthy(3 * MIN),
      healthy(4 * MIN, { heliusDownSinceMs: 4 * MIN }),
      healthy(5 * MIN, { heliusDownSinceMs: 4 * MIN }),
      healthy(5.5 * MIN),
      healthy(5.5 * MIN + FEED_DOWN_MS - 1),
      healthy(5.5 * MIN + FEED_DOWN_MS),
    ]);

    expect(messages.map((m) => m.filter((text) => text.includes('Helius connection')))).toEqual([
      ['🚨 Helius connection down for 3 min'],
      [],
      [],
      [],
      [],
      [],
      ['✅ Helius connection is back (after 6 min)'],
    ]);
  });
});

describe('credit budget with real timer drift', () => {
  test('fires when ticks land a little later than 30 seconds apart', () => {
    const bytesPerMs = 0.9 / projectedFreeTierShare(heliusCredits(1, 0));
    const observations: Observation[] = [];
    for (let t = 0; t <= 2 * BUDGET_WINDOW_MS; t += 30_002.7) {
      observations.push(healthy(t, { heliusBytes: bytesPerMs * t }));
    }

    const fired = run(observations)
      .flat()
      .filter((text) => text.includes('free credits'));

    expect(fired).toEqual(['🚨 Helius usage projects to 90% of the free credits this month']);
  });

  test('keeps about an hour of samples, not the whole run', () => {
    let state: WatchdogState = initialWatchdogState;
    for (let t = 0; t <= 5 * BUDGET_WINDOW_MS; t += 30_002.7) {
      state = evaluateWatchdog(state, healthy(t)).state;
    }

    expect(state.usageSamples.length).toBeLessThanOrEqual(BUDGET_WINDOW_MS / 30_000 + 2);
  });
});
