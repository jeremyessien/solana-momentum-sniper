import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddressDecoder } from '@solana/kit';
import { describe, expect, test } from 'vitest';
import type { Clock } from '../infrastructure/clock/clock.js';
import type { SubscribeOutcome } from '../infrastructure/solana/accountSubscriptionConnection.js';
import type { CurveSnapshotObserved } from '../shared/curveTracking.js';
import type { LaunchDetected } from '../shared/launchDetected.js';
import { curveAddressOf } from './curveAddress.js';
import {
  type CurveReadSource,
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
    hangFetchAfter?: number;
    gateFetches?: boolean;
    throwOnceOn?: (snapshot: CurveSnapshotObserved) => boolean;
    throwOnEndedTimes?: number;
  } = {},
) => {
  let nowMs = 0;
  const events: CurveTrackerEvent[] = [];
  const subscribed: string[] = [];
  const unsubscribed: string[] = [];
  const fetchCalls: string[][] = [];
  const fetchSources: CurveReadSource[] = [];
  let thrown = false;
  let endedThrowsLeft = options.throwOnEndedTimes ?? 0;
  const sweepWaiters = new Set<() => void>();
  const heldFetches: Array<() => void> = [];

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
    fetchAccounts: async (addresses, source) => {
      fetchCalls.push([...addresses]);
      fetchSources.push(source);
      if (options.failFetch === true) throw new Error('rpc down');
      if (options.hangFetchAfter !== undefined && fetchCalls.length > options.hangFetchAfter) {
        return new Promise<Map<string, FetchedAccount>>(() => {});
      }
      if (options.gateFetches === true) {
        await new Promise<void>((resolve) => heldFetches.push(resolve));
      }
      return options.accounts?.(addresses) ?? new Map();
    },
    emit: (event) => {
      if (event.type === 'snapshot' && !thrown && options.throwOnceOn?.(event.snapshot)) {
        thrown = true;
        throw new Error('consumer');
      }
      events.push(event);
      if (event.type === 'ended' && endedThrowsLeft > 0) {
        endedThrowsLeft -= 1;
        throw new Error('consumer');
      }
    },
  });

  const controller = new AbortController();
  const running = tracker.start(controller.signal);
  const track = async (launch: LaunchDetected): Promise<void> => {
    const before = subscribed.length;
    await tracker.track(launch);
    for (const address of subscribed.slice(before)) tracker.handle({ type: 'subscribed', address });
    await flush();
  };
  return {
    tracker,
    track,
    events,
    subscribed,
    unsubscribed,
    fetchCalls,
    fetchSources,
    releaseFetch: async () => {
      heldFetches.shift()?.();
      await flush();
      await flush();
    },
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
    await harness.track(launchOf(live.mint));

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
    await harness.track(launchOf(fixture('standard_traded').mint));
    await harness.track(launchOf(fixture('standard_traded').mint));

    expect(harness.subscribed).toHaveLength(1);
    await harness.stop();
  });

  test('nothing is read until the server confirms the subscription', async () => {
    const live = fixture('standard_traded');
    const harness = setup({
      accounts: () => new Map([[live.curveAddress, { slot: 100n, dataBase64: live.dataBase64 }]]),
    });
    await harness.tracker.track(launchOf(live.mint));
    await flush();
    expect(harness.fetchCalls).toHaveLength(0);

    harness.tracker.handle({ type: 'subscribed', address: live.curveAddress });
    await flush();

    expect(harness.fetchCalls).toEqual([[live.curveAddress]]);
    expect(harness.fetchSources).toEqual(['initial_read']);
    expect(harness.snapshots().map((s) => s.source)).toEqual(['initial_read']);
    await harness.stop();
  });

  test('a confirmation always reads, as backfill once a snapshot is in; an untracked curve reads nothing', async () => {
    const untraded = fixture('standard_untraded');
    const harness = setup({
      accounts: () =>
        new Map([[untraded.curveAddress, { slot: 20n, dataBase64: untraded.dataBase64 }]]),
    });
    await harness.tracker.track(launchOf(untraded.mint));
    notifyWith(harness, 'standard_untraded', 9n);
    harness.tracker.handle({ type: 'subscribed', address: untraded.curveAddress });
    harness.tracker.handle({ type: 'subscribed', address: 'Unknown1' });
    await flush();

    expect(harness.fetchCalls).toEqual([[untraded.curveAddress]]);
    expect(harness.fetchSources).toEqual(['backfill']);
    expect(harness.snapshots().map((s) => [s.slot, s.source])).toEqual([
      [9n, 'notification'],
      [20n, 'backfill'],
    ]);
    await harness.stop();
  });

  test('the sweep does not read a curve the server has not confirmed yet', async () => {
    const harness = setup({
      accounts: (addresses) => new Map(addresses.map((a) => [a, { slot: 1n, dataBase64: null }])),
    });
    await harness.tracker.track(launchOf(fixture('standard_untraded').mint));
    for (let i = 0; i < 3; i += 1) await harness.sweep();
    expect(harness.fetchCalls).toHaveLength(0);

    harness.tracker.handle({
      type: 'subscribed',
      address: fixture('standard_untraded').curveAddress,
    });
    await flush();
    await harness.sweep();

    expect(harness.fetchCalls).toHaveLength(2);
    await harness.stop();
  });

  test('a curve not visible yet is read again on the next sweeps, three more times at most', async () => {
    const harness = setup({
      accounts: (addresses) => new Map(addresses.map((a) => [a, { slot: 1n, dataBase64: null }])),
    });
    await harness.track(launchOf(fixture('standard_untraded').mint));
    for (let i = 0; i < 5; i += 1) await harness.sweep();

    expect(harness.fetchCalls).toHaveLength(4);
    expect(harness.snapshots()).toHaveLength(0);
    notifyWith(harness, 'standard_untraded', 9n);
    expect(harness.snapshots()).toHaveLength(1);
    await harness.stop();
  });

  test('once a snapshot arrives, the retries stop', async () => {
    const harness = setup();
    await harness.track(launchOf(fixture('standard_untraded').mint));
    notifyWith(harness, 'standard_untraded', 9n);
    await harness.sweep();

    expect(harness.fetchCalls).toHaveLength(1);
    await harness.stop();
  });

  test('a refused subscription ends tracking at once without reading', async () => {
    const harness = setup({ capacity: 0 });
    await harness.track(launchOf(fixture('standard_traded').mint));

    expect(harness.ended()).toEqual([
      expect.objectContaining({ mint: fixture('standard_traded').mint, reason: 'at_capacity' }),
    ]);
    expect(harness.fetchCalls).toHaveLength(0);
    expect(harness.tracker.stats()).toMatchObject({ tracking: 0, refusedAtCapacity: 1 });
    await harness.stop();
  });

  test('a failed read is counted, not thrown', async () => {
    const harness = setup({ failFetch: true });
    await harness.track(launchOf(fixture('standard_traded').mint));

    expect(harness.tracker.stats().readFailures).toBe(1);
    await harness.stop();
  });
});

describe('notifications', () => {
  test('each newer slot becomes a decoded snapshot', async () => {
    const harness = setup();
    await harness.track(launchOf(fixture('mayhem_live').mint));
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
    await harness.track(launchOf(fixture('mayhem_live').mint));
    notifyWith(harness, 'mayhem_live', 10n);
    notifyWith(harness, 'mayhem_live', 10n);
    notifyWith(harness, 'mayhem_live', 9n);

    expect(harness.snapshots()).toHaveLength(1);
    await harness.stop();
  });

  test('a frame that does not decode is counted and does not move the slot', async () => {
    const harness = setup();
    await harness.track(launchOf(fixture('mayhem_live').mint));
    notifyWith(harness, 'mayhem_live', 10n, Buffer.from('not a curve').toString('base64'));
    notifyWith(harness, 'mayhem_live', 10n);

    expect(harness.snapshots()).toHaveLength(1);
    expect(harness.tracker.stats().decodeFailures).toBe(1);
    await harness.stop();
  });

  test('only the first decode failure of a coin is reported, with the error and the size', async () => {
    const harness = setup();
    await harness.track(launchOf(fixture('mayhem_live').mint));
    notifyWith(harness, 'mayhem_live', 10n, '');
    notifyWith(harness, 'mayhem_live', 11n, '');
    notifyWith(harness, 'mayhem_live', 12n, '');

    expect(harness.events.filter((e) => e.type === 'decode_failed')).toEqual([
      {
        type: 'decode_failed',
        mint: fixture('mayhem_live').mint,
        curveAddress: fixture('mayhem_live').curveAddress,
        error: { kind: 'too_short', length: 0 },
        bytes: 0,
      },
    ]);
    expect(harness.tracker.stats().decodeFailures).toBe(3);
    await harness.stop();
  });

  test('notifications for untracked curves or with no data are ignored', async () => {
    const harness = setup();
    await harness.track(launchOf(fixture('mayhem_live').mint));
    notifyWith(harness, 'standard_traded', 10n);
    notifyWith(harness, 'mayhem_live', 10n, null);

    expect(harness.snapshots()).toHaveLength(0);
    await harness.stop();
  });

  test('a migrated curve is recorded, then tracking ends and unsubscribes', async () => {
    const harness = setup();
    await harness.track(launchOf(fixture('mayhem_migrated').mint));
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
    await harness.track(launchOf(fixture('mayhem_live').mint));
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
    await harness.track(launchOf(fixture('standard_traded').mint));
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
    await harness.track(launchOf(fixture('standard_traded').mint));
    await harness.track(launchOf(fixture('mayhem_live').mint));
    await harness.stop();

    expect(harness.ended().map((e) => e.reason)).toEqual(['stopped', 'stopped']);
  });
});

describe('after a reconnect', () => {
  test('confirmations that arrive while a read is in flight share the next call, at most 100 each', async () => {
    const addressDecoder = getAddressDecoder();
    const mints = Array.from({ length: 150 }, (_, i) =>
      addressDecoder.decode(new Uint8Array(32).fill(i + 1)),
    );
    const harness = setup();
    for (const mint of mints) await harness.tracker.track(launchOf(mint));

    for (const address of harness.subscribed)
      harness.tracker.handle({ type: 'subscribed', address });
    for (let i = 0; i < 5; i += 1) await flush();

    expect(harness.fetchCalls.map((batch) => batch.length)).toEqual([1, 100, 49]);
    expect(new Set(harness.fetchCalls.flat()).size).toBe(150);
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
    await harness.track(launchOf(live.mint));
    harness.tracker.handle({ type: 'subscribed', address: live.curveAddress });
    await flush();

    expect(harness.snapshots().map((s) => s.source)).toEqual(['initial_read', 'backfill']);
    await harness.stop();
  });
});

describe('shutdown and failure paths', () => {
  test.each([
    ['the window ends', 'window'],
    ['tracking stops', 'stop'],
  ] as const)('a consumer that throws on an ended event does not stop the others when %s', async (_, how) => {
    const harness = setup({ throwOnEndedTimes: 1 });
    await harness.track(launchOf(fixture('standard_traded').mint));
    await harness.track(launchOf(fixture('mayhem_live').mint));
    if (how === 'window') {
      harness.advance(TRACKING_WINDOW_MS);
      await harness.sweep();
    }
    await harness.stop();

    expect(harness.ended().map((e) => e.reason)).toEqual(
      how === 'window' ? ['window_elapsed', 'window_elapsed'] : ['stopped', 'stopped'],
    );
    expect(harness.unsubscribed).toHaveLength(2);
    expect(harness.tracker.stats()).toMatchObject({ tracking: 0, consumerFailures: 1 });
  });

  test('a launch still being set up when tracking stops is never subscribed', async () => {
    const harness = setup();
    const pending = harness.tracker.track(launchOf(fixture('standard_traded').mint));
    await harness.stop();
    await pending;

    expect(harness.subscribed).toEqual([]);
    expect(harness.tracker.stats().tracking).toBe(0);
  });

  test('a launch after tracking stopped is ignored', async () => {
    const harness = setup();
    await harness.stop();
    await harness.track(launchOf(fixture('standard_traded').mint));

    expect(harness.subscribed).toEqual([]);
  });

  test('stopping unsubscribes every coin it ends', async () => {
    const harness = setup();
    await harness.track(launchOf(fixture('standard_traded').mint));
    await harness.stop();

    expect(harness.unsubscribed).toEqual([fixture('standard_traded').curveAddress]);
  });

  test('a subscribe failure unsubscribes and is counted', async () => {
    const harness = setup();
    await harness.track(launchOf(fixture('mayhem_live').mint));
    harness.tracker.handle({
      type: 'subscribe_failed',
      address: fixture('mayhem_live').curveAddress,
      reason: 'rate limited',
    });

    expect(harness.unsubscribed).toEqual([fixture('mayhem_live').curveAddress]);
    expect(harness.tracker.stats().subscribeFailures).toBe(1);
    await harness.stop();
  });

  test('a migrated curve seen on the first read ends tracking at once', async () => {
    const migrated = fixture('mayhem_migrated');
    const harness = setup({
      accounts: () =>
        new Map([[migrated.curveAddress, { slot: 7n, dataBase64: migrated.dataBase64 }]]),
    });
    await harness.track(launchOf(migrated.mint));

    expect(harness.ended()).toEqual([
      expect.objectContaining({ reason: 'migrated', snapshots: 1 }),
    ]);
    await harness.stop();
  });

  test('a backfill older than the last notification is dropped', async () => {
    const live = fixture('standard_traded');
    const harness = setup({
      accounts: () => new Map([[live.curveAddress, { slot: 9n, dataBase64: live.dataBase64 }]]),
    });
    await harness.track(launchOf(live.mint));
    notifyWith(harness, 'standard_traded', 20n);
    harness.tracker.handle({ type: 'subscribed', address: live.curveAddress });
    await flush();

    expect(harness.snapshots().map((s) => [s.slot, s.source])).toEqual([
      [9n, 'initial_read'],
      [20n, 'notification'],
    ]);
    await harness.stop();
  });

  test('a failed read still uses up one of the retries', async () => {
    const harness = setup({ failFetch: true });
    await harness.track(launchOf(fixture('standard_untraded').mint));
    for (let i = 0; i < 5; i += 1) await harness.sweep();

    expect(harness.fetchCalls).toHaveLength(4);
    expect(harness.tracker.stats().readFailures).toBe(4);
    await harness.stop();
  });

  test('a sweep retry waits for the read in flight instead of going out beside it', async () => {
    const harness = setup({ hangFetchAfter: 0 });
    await harness.track(launchOf(fixture('standard_untraded').mint));
    expect(harness.fetchCalls).toHaveLength(1);

    await harness.sweep();
    await harness.sweep();

    expect(harness.fetchCalls).toHaveLength(1);
    await harness.stop();
  });

  test('a read that never returns does not stop later sweeps from ending coins', async () => {
    const harness = setup({ hangFetchAfter: 1 });
    await harness.track(launchOf(fixture('standard_untraded').mint));
    await harness.sweep();
    harness.advance(TRACKING_WINDOW_MS);
    await harness.sweep();

    expect(harness.ended()).toEqual([expect.objectContaining({ reason: 'window_elapsed' })]);
    await harness.stop();
  });

  test('a consumer that throws is counted and does not cut the rest of a backfill short', async () => {
    const one = fixture('standard_traded');
    const two = fixture('mayhem_live');
    let slot = 0n;
    const harness = setup({
      throwOnceOn: (snapshot) => snapshot.source === 'backfill',
      accounts: (addresses) => {
        slot += 1n;
        return new Map(addresses.map((a) => [a, { slot, dataBase64: one.dataBase64 }]));
      },
    });
    await harness.track(launchOf(one.mint));
    await harness.track(launchOf(two.mint));
    harness.fetchCalls.length = 0;
    harness.tracker.handle({ type: 'subscribed', address: one.curveAddress });
    harness.tracker.handle({ type: 'subscribed', address: two.curveAddress });
    for (let i = 0; i < 3; i += 1) await flush();

    expect(harness.fetchCalls.flat()).toEqual([one.curveAddress, two.curveAddress]);

    expect(harness.tracker.stats()).toMatchObject({ readFailures: 0, consumerFailures: 1 });
    expect(harness.snapshots().filter((s) => s.source === 'backfill')).toHaveLength(1);
    expect(harness.snapshots().filter((s) => s.source === 'initial_read')).toHaveLength(2);
    await harness.stop();
  });

  test('no read goes out once the tracker has stopped', async () => {
    const one = fixture('standard_traded');
    const two = fixture('mayhem_live');
    const harness = setup({ gateFetches: true });
    await harness.track(launchOf(one.mint));
    await harness.track(launchOf(two.mint));
    expect(harness.fetchCalls).toEqual([[one.curveAddress]]);

    await harness.stop();
    await harness.releaseFetch();

    expect(harness.fetchCalls).toEqual([[one.curveAddress]]);
    expect(harness.snapshots()).toEqual([]);
  });

  test('a read for a coin that ended is not applied when the same mint is tracked again', async () => {
    const one = fixture('standard_traded');
    const harness = setup({
      gateFetches: true,
      accounts: (addresses) =>
        new Map(addresses.map((a) => [a, { slot: 7n, dataBase64: one.dataBase64 }])),
    });
    await harness.track(launchOf(one.mint));
    harness.tracker.handle({ type: 'subscribe_failed', address: one.curveAddress, reason: 'x' });
    await harness.tracker.track(launchOf(one.mint));
    expect(harness.tracker.stats().tracking).toBe(1);

    await harness.releaseFetch();

    expect(harness.snapshots()).toEqual([]);
    await harness.stop();
  });

  test('a migrated curve still ends tracking when the consumer throws on its snapshot', async () => {
    const harness = setup({ throwOnceOn: () => true });
    await harness.track(launchOf(fixture('mayhem_migrated').mint));
    notifyWith(harness, 'mayhem_migrated', 50n);

    expect(harness.ended()).toEqual([expect.objectContaining({ reason: 'migrated' })]);
    expect(harness.tracker.stats().consumerFailures).toBe(1);
    await harness.stop();
  });
});
