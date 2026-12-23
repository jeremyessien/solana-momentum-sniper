import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddressDecoder } from '@solana/kit';
import { describe, expect, test } from 'vitest';
import type { Clock } from '../infrastructure/clock/clock.js';
import type { SubscribeOutcome } from '../infrastructure/solana/accountSubscriptionConnection.js';
import type { LaunchDetected } from '../shared/launchDetected.js';
import { curveAddressOf } from './curveAddress.js';
import {
  type CurveTrackerEvent,
  createCurveTracker,
  type FetchedAccount,
  SWEEP_INTERVAL_MS,
  TRACKING_WINDOW_MS,
} from './curveTracker.js';

type CurveFixture = { name: string; mint: string; curveAddress: string; dataBase64: string };

const fixtures = JSON.parse(
  readFileSync(
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../tests/fixtures/bonding-curve-accounts.json',
    ),
    'utf-8',
  ),
) as readonly CurveFixture[];

const fixture = (name: string): CurveFixture => {
  const found = fixtures.find((f) => f.name === name);
  if (found === undefined) throw new Error(`missing fixture ${name}`);
  return found;
};

const launchOf = (mint: string): LaunchDetected => ({
  internalId: `id-${mint}`,
  mint,
  creatorWallet: '11111111111111111111111111111111',
  detectedAt: new Date('2026-12-23T00:00:00Z'),
});

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const setup = (
  options: {
    capacity?: number;
    accounts?: (addresses: readonly string[]) => Map<string, FetchedAccount>;
    failFetch?: boolean;
  } = {},
) => {
  let nowMs = 0;
  const events: CurveTrackerEvent[] = [];
  const subscribed: string[] = [];
  const unsubscribed: string[] = [];
  const fetchCalls: string[][] = [];
  const sweepWaiters = new Set<() => void>();

  const clock: Clock = {
    now: () => new Date(Date.UTC(2026, 11, 23) + nowMs),
    monotonicMs: () => nowMs,
    sleep: (ms, sleepOptions) =>
      new Promise<void>((resolve, reject) => {
        if (ms !== SWEEP_INTERVAL_MS) throw new Error(`unexpected sleep ${ms}`);
        sweepWaiters.add(resolve);
        sleepOptions?.signal?.addEventListener(
          'abort',
          () => {
            sweepWaiters.delete(resolve);
            reject(new Error('aborted'));
          },
          { once: true },
        );
      }),
  };

  const tracker = createCurveTracker({
    clock,
    subscriptions: {
      subscribe: (address): SubscribeOutcome => {
        if (subscribed.length >= (options.capacity ?? Number.POSITIVE_INFINITY)) {
          return 'at_capacity';
        }
        subscribed.push(address);
        return 'subscribed';
      },
      unsubscribe: (address) => unsubscribed.push(address),
    },
    fetchAccounts: async (addresses) => {
      fetchCalls.push([...addresses]);
      if (options.failFetch === true) throw new Error('rpc down');
      return options.accounts?.(addresses) ?? new Map();
    },
    emit: (event) => events.push(event),
  });

  const controller = new AbortController();
  const running = tracker.start(controller.signal);
  return {
    tracker,
    events,
    subscribed,
    unsubscribed,
    fetchCalls,
    advance: (ms: number) => {
      nowMs += ms;
    },
    sweep: async () => {
      const waiters = [...sweepWaiters];
      sweepWaiters.clear();
      for (const resolve of waiters) resolve();
      await flush();
      await flush();
    },
    stop: async () => {
      controller.abort();
      await running;
    },
    snapshots: () => events.flatMap((e) => (e.type === 'snapshot' ? [e.snapshot] : [])),
    ended: () => events.flatMap((e) => (e.type === 'ended' ? [e.ended] : [])),
  };
};

const notifyWith = (
  harness: ReturnType<typeof setup>,
  name: string,
  slot: bigint,
  dataBase64: string | null = fixture(name).dataBase64,
): void =>
  harness.tracker.handle({
    type: 'notification',
    address: fixture(name).curveAddress,
    slot,
    dataBase64,
  });

describe('curveAddressOf', () => {
  test.each(
    fixtures.map((f) => f.name),
  )('%s derives the curve address seen on-chain', async (name) => {
    expect(await curveAddressOf(fixture(name).mint)).toBe(fixture(name).curveAddress);
  });
});

describe('tracking a launch', () => {
  test('subscribes the derived curve and reads its current state once', async () => {
    const live = fixture('standard_traded');
    const harness = setup({
      accounts: () => new Map([[live.curveAddress, { slot: 100n, dataBase64: live.dataBase64 }]]),
    });
    await harness.tracker.track(launchOf(live.mint));

    expect(harness.subscribed).toEqual([live.curveAddress]);
    expect(harness.snapshots()).toEqual([
      expect.objectContaining({
        mint: live.mint,
        curveAddress: live.curveAddress,
        slot: 100n,
        source: 'initial_read',
      }),
    ]);
    await harness.stop();
  });

  test('tracking the same mint twice subscribes once', async () => {
    const harness = setup();
    await harness.tracker.track(launchOf(fixture('standard_traded').mint));
    await harness.tracker.track(launchOf(fixture('standard_traded').mint));

    expect(harness.subscribed).toHaveLength(1);
    await harness.stop();
  });

  test('a curve not visible yet is read again on the next sweeps, three more times at most', async () => {
    const harness = setup({
      accounts: (addresses) => new Map(addresses.map((a) => [a, { slot: 1n, dataBase64: null }])),
    });
    await harness.tracker.track(launchOf(fixture('standard_untraded').mint));
    for (let i = 0; i < 5; i += 1) await harness.sweep();

    expect(harness.fetchCalls).toHaveLength(4);
    expect(harness.snapshots()).toHaveLength(0);
    notifyWith(harness, 'standard_untraded', 9n);
    expect(harness.snapshots()).toHaveLength(1);
    await harness.stop();
  });

  test('once a snapshot arrives, the retries stop', async () => {
    const harness = setup();
    await harness.tracker.track(launchOf(fixture('standard_untraded').mint));
    notifyWith(harness, 'standard_untraded', 9n);
    await harness.sweep();

    expect(harness.fetchCalls).toHaveLength(1);
    await harness.stop();
  });

  test('a refused subscription ends tracking at once without reading', async () => {
    const harness = setup({ capacity: 0 });
    await harness.tracker.track(launchOf(fixture('standard_traded').mint));

    expect(harness.ended()).toEqual([
      expect.objectContaining({ mint: fixture('standard_traded').mint, reason: 'at_capacity' }),
    ]);
    expect(harness.fetchCalls).toHaveLength(0);
    expect(harness.tracker.stats()).toMatchObject({ tracking: 0, refusedAtCapacity: 1 });
    await harness.stop();
  });

  test('a failed read is counted, not thrown', async () => {
    const harness = setup({ failFetch: true });
    await harness.tracker.track(launchOf(fixture('standard_traded').mint));

    expect(harness.tracker.stats().fetchFailures).toBe(1);
    await harness.stop();
  });
});

describe('notifications', () => {
  test('each newer slot becomes a decoded snapshot', async () => {
    const harness = setup();
    await harness.tracker.track(launchOf(fixture('mayhem_live').mint));
    notifyWith(harness, 'mayhem_live', 10n);
    notifyWith(harness, 'mayhem_live', 11n);

    expect(harness.snapshots().map((s) => [s.slot, s.source, s.state.isMayhemMode])).toEqual([
      [10n, 'notification', true],
      [11n, 'notification', true],
    ]);
    await harness.stop();
  });

  test('a duplicate or older slot is dropped', async () => {
    const harness = setup();
    await harness.tracker.track(launchOf(fixture('mayhem_live').mint));
    notifyWith(harness, 'mayhem_live', 10n);
    notifyWith(harness, 'mayhem_live', 10n);
    notifyWith(harness, 'mayhem_live', 9n);

    expect(harness.snapshots()).toHaveLength(1);
    await harness.stop();
  });

  test('a frame that does not decode is counted and does not move the slot', async () => {
    const harness = setup();
    await harness.tracker.track(launchOf(fixture('mayhem_live').mint));
    notifyWith(harness, 'mayhem_live', 10n, Buffer.from('not a curve').toString('base64'));
    notifyWith(harness, 'mayhem_live', 10n);

    expect(harness.snapshots()).toHaveLength(1);
    expect(harness.tracker.stats().decodeFailures).toBe(1);
    await harness.stop();
  });

  test('notifications for untracked curves or with no data are ignored', async () => {
    const harness = setup();
    await harness.tracker.track(launchOf(fixture('mayhem_live').mint));
    notifyWith(harness, 'standard_traded', 10n);
    notifyWith(harness, 'mayhem_live', 10n, null);

    expect(harness.snapshots()).toHaveLength(0);
    await harness.stop();
  });

  test('a migrated curve is recorded, then tracking ends and unsubscribes', async () => {
    const harness = setup();
    await harness.tracker.track(launchOf(fixture('mayhem_migrated').mint));
    notifyWith(harness, 'mayhem_migrated', 50n);

    expect(harness.snapshots()).toHaveLength(1);
    expect(harness.ended()).toEqual([
      expect.objectContaining({ reason: 'migrated', snapshots: 1, decodeFailures: 0 }),
    ]);
    expect(harness.unsubscribed).toEqual([fixture('mayhem_migrated').curveAddress]);
    await harness.stop();
  });

  test('a subscribe failure ends tracking for that coin', async () => {
    const harness = setup();
    await harness.tracker.track(launchOf(fixture('mayhem_live').mint));
    harness.tracker.handle({
      type: 'subscribe_failed',
      address: fixture('mayhem_live').curveAddress,
      reason: 'rate limited',
    });

    expect(harness.ended()).toEqual([expect.objectContaining({ reason: 'subscribe_failed' })]);
    await harness.stop();
  });
});

describe('the 30-minute window', () => {
  test('a coin is kept until 30 minutes have passed, then ended and unsubscribed', async () => {
    const harness = setup();
    await harness.tracker.track(launchOf(fixture('standard_traded').mint));
    harness.advance(TRACKING_WINDOW_MS - 1);
    await harness.sweep();
    expect(harness.ended()).toHaveLength(0);

    harness.advance(1);
    await harness.sweep();
    expect(harness.ended()).toEqual([expect.objectContaining({ reason: 'window_elapsed' })]);
    expect(harness.unsubscribed).toEqual([fixture('standard_traded').curveAddress]);
    expect(harness.tracker.stats().tracking).toBe(0);
    await harness.stop();
  });

  test('stopping ends every coin still tracked', async () => {
    const harness = setup();
    await harness.tracker.track(launchOf(fixture('standard_traded').mint));
    await harness.tracker.track(launchOf(fixture('mayhem_live').mint));
    await harness.stop();

    expect(harness.ended().map((e) => e.reason)).toEqual(['stopped', 'stopped']);
  });
});

describe('after a reconnect', () => {
  test('tracked curves are backfilled in batches of 100; untracked addresses are skipped', async () => {
    const addressDecoder = getAddressDecoder();
    const mints = Array.from({ length: 150 }, (_, i) =>
      addressDecoder.decode(new Uint8Array(32).fill(i + 1)),
    );
    const harness = setup();
    for (const mint of mints) await harness.tracker.track(launchOf(mint));
    harness.fetchCalls.length = 0;

    harness.tracker.handle({
      type: 'resubscribed',
      addresses: [...harness.subscribed, 'Unknown1'],
    });
    await flush();
    await flush();

    expect(harness.fetchCalls.map((batch) => batch.length)).toEqual([100, 50]);
    expect(harness.fetchCalls.flat()).not.toContain('Unknown1');
    await harness.stop();
  });

  test('backfilled state is marked as backfill', async () => {
    const live = fixture('standard_traded');
    let reads = 0;
    const harness = setup({
      accounts: () =>
        new Map([
          [live.curveAddress, { slot: reads++ === 0 ? 5n : 6n, dataBase64: live.dataBase64 }],
        ]),
    });
    await harness.tracker.track(launchOf(live.mint));
    harness.tracker.handle({ type: 'resubscribed', addresses: [live.curveAddress] });
    await flush();

    expect(harness.snapshots().map((s) => s.source)).toEqual(['initial_read', 'backfill']);
    await harness.stop();
  });
});
