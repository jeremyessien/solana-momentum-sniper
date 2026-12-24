import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { getAddressDecoder } from '@solana/kit';
import { describe, expect, test } from 'vitest';
import type { Clock } from '../infrastructure/clock/clock.js';
import { BLOCKS_BEHIND, blockOf } from './creationBlocks.js';
import { CURVE_SLICE } from './curveAccount.js';
import {
  type CurveTrackerEvent,
  createCurveTracker,
  type FetchCurveAccounts,
  SWEEP_INTERVAL_MS,
  TRACKING_WINDOW_MS,
} from './curveTracker.js';

const CURVE_A = 'EKcQyNjUDAqyKNhyA5NxP3HeorLfN9TRQFD9PcF7Wjd6';
const CURVE_B = 'Do5ZfrSh81xwmMvf4Uu9eu92ct1D4MHhodRoXqMDFbHP';
const CREATED = 485_416_000n;
// The last slot at which a curve created at CREATED still counts as late, and the first at which it doesn't.
const LAST_LATE = ((blockOf(CREATED) + BLOCKS_BEHIND) << 8n) + 255n;
const TOO_OLD = LAST_LATE + 1n;

const untraded = (
  JSON.parse(
    readFileSync(
      path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '../../tests/fixtures/bonding-curve-accounts.json',
      ),
      'utf-8',
    ),
  ) as { name: string; dataBase64: string }[]
).find((f) => f.name === 'standard_untraded');
if (untraded === undefined) throw new Error('missing fixture');

type Curve = { creationSlot?: bigint; realTokens?: bigint; migrated?: boolean };

const CREATOR = getAddressDecoder().decode(
  new Uint8Array(Buffer.from(untraded.dataBase64, 'base64')).subarray(49, 81),
);

const account = (curve: Curve = {}): Uint8Array => {
  const data = new Uint8Array(Buffer.from(untraded.dataBase64, 'base64'));
  const view = new DataView(data.buffer);
  view.setBigUint64(166, curve.creationSlot ?? CREATED, true);
  view.setBigUint64(24, curve.realTokens ?? 793_100_000_000_000n, true);
  if (curve.migrated === true) {
    for (const offset of [8, 16, 24, 32]) view.setBigUint64(offset, 0n, true);
    data[48] = 1;
  }
  return data;
};

const slice = (curve: Curve = {}): string =>
  zstdCompressSync(
    account(curve).subarray(CURVE_SLICE.offset, CURVE_SLICE.offset + CURVE_SLICE.length),
  ).toString('base64');

const setup = (options: { fetchAccounts?: FetchCurveAccounts; throwOn?: string } = {}) => {
  let nowMs = 0;
  const sleepers = new Set<() => void>();
  const clock: Clock = {
    now: () => new Date(Date.UTC(2026, 11, 24) + nowMs),
    monotonicMs: () => nowMs,
    sleep: (_ms, sleepOptions) =>
      new Promise<void>((resolve, reject) => {
        const wake = (): void => {
          sleepers.delete(wake);
          resolve();
        };
        sleepers.add(wake);
        sleepOptions?.signal?.addEventListener(
          'abort',
          () => {
            sleepers.delete(wake);
            reject(new Error('aborted'));
          },
          { once: true },
        );
      }),
  };
  const events: CurveTrackerEvent[] = [];
  const reads: string[][] = [];
  let ids = 0;
  const tracker = createCurveTracker({
    clock,
    createInternalId: () => `id-${++ids}`,
    fetchAccounts:
      options.fetchAccounts ??
      (async (addresses) => {
        reads.push([...addresses]);
        return new Map();
      }),
    emit: (event) => {
      if (event.type === options.throwOn) throw new Error('consumer failed');
      events.push(event);
    },
  });
  const controller = new AbortController();
  const running = tracker.start(controller.signal);
  const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  return {
    tracker,
    events,
    reads,
    of: <T extends CurveTrackerEvent['type']>(type: T) =>
      events.filter((e): e is Extract<CurveTrackerEvent, { type: T }> => e.type === type),
    advance: async (ms: number) => {
      nowMs += ms;
      for (const wake of [...sleepers]) wake();
      await flush();
    },
    flush,
    stop: async () => {
      controller.abort();
      await running;
    },
  };
};

describe('starting', () => {
  test('a second start is refused, and the first keeps tracking', async () => {
    const h = setup();
    await expect(h.tracker.start(new AbortController().signal)).rejects.toThrow(
      'curve tracker already started',
    );
    h.tracker.handleNotification({ curveAddress: CURVE_A, slot: CREATED, dataBase64: slice() });
    expect(h.events.map((e) => e.type)).toEqual(['launch', 'snapshot']);
    await h.stop();
    expect(h.of('ended').map((e) => e.ended.reason)).toEqual(['stopped']);
  });
});

describe('detecting launches', () => {
  test('a curve seen in its creation slot is a launch detected at creation, with its first snapshot', async () => {
    const h = setup();
    h.tracker.handleNotification({ curveAddress: CURVE_A, slot: CREATED, dataBase64: slice() });

    expect(h.events.map((e) => e.type)).toEqual(['launch', 'snapshot']);
    expect(h.of('launch')[0]?.launch).toEqual({
      internalId: 'id-1',
      curveAddress: CURVE_A,
      creatorWallet: CREATOR,
      creationSlot: CREATED,
      detectedAt: new Date(Date.UTC(2026, 11, 24)),
      detection: 'created',
    });
    expect(h.of('snapshot')[0]?.snapshot).toMatchObject({
      curveAddress: CURVE_A,
      slot: CREATED,
      source: 'notification',
      state: { realTokenReserves: 793_100_000_000_000n, complete: false },
    });
    expect(h.tracker.stats()).toMatchObject({ tracking: 1, launchesCreated: 1, launchesLate: 0 });
    await h.stop();
  });

  test('a curve first seen after its creation slot, within the watched blocks, is a late launch', async () => {
    const h = setup();
    h.tracker.handleNotification({
      curveAddress: CURVE_A,
      slot: LAST_LATE,
      dataBase64: slice(),
    });

    expect(h.of('launch')[0]?.launch.detection).toBe('late');
    expect(h.tracker.stats()).toMatchObject({ tracking: 1, launchesLate: 1 });
    await h.stop();
  });

  test('older curves, curves without a creation slot and slots before creation are ignored', async () => {
    const h = setup();
    h.tracker.handleNotification({
      curveAddress: CURVE_A,
      slot: TOO_OLD,
      dataBase64: slice(),
    });
    h.tracker.handleNotification({
      curveAddress: CURVE_B,
      slot: CREATED,
      dataBase64: slice({ creationSlot: 0n }),
    });
    h.tracker.handleNotification({
      curveAddress: CURVE_B,
      slot: CREATED - 1n,
      dataBase64: slice(),
    });

    expect(h.events).toEqual([]);
    expect(h.tracker.stats()).toMatchObject({ tracking: 0, ignored: 3 });
    await h.stop();
  });
});

describe('tracking', () => {
  test('later updates are snapshots; a slot already seen is skipped', async () => {
    const h = setup();
    h.tracker.handleNotification({ curveAddress: CURVE_A, slot: CREATED, dataBase64: slice() });
    h.tracker.handleNotification({
      curveAddress: CURVE_A,
      slot: CREATED + 3n,
      dataBase64: slice({ realTokens: 700_000_000_000_000n }),
    });
    h.tracker.handleNotification({
      curveAddress: CURVE_A,
      slot: CREATED + 3n,
      dataBase64: slice(),
    });
    h.tracker.handleNotification({
      curveAddress: CURVE_A,
      slot: CREATED + 2n,
      dataBase64: slice(),
    });

    expect(h.of('launch')).toHaveLength(1);
    expect(
      h.of('snapshot').map((e) => [e.snapshot.slot, e.snapshot.state.realTokenReserves]),
    ).toEqual([
      [CREATED, 793_100_000_000_000n],
      [CREATED + 3n, 700_000_000_000_000n],
    ]);
    await h.stop();
  });

  test('a migrated curve is recorded and ended, and its later updates are not a new launch', async () => {
    const h = setup();
    h.tracker.handleNotification({ curveAddress: CURVE_A, slot: CREATED, dataBase64: slice() });
    h.tracker.handleNotification({
      curveAddress: CURVE_A,
      slot: CREATED + 10n,
      dataBase64: slice({ migrated: true }),
    });
    h.tracker.handleNotification({
      curveAddress: CURVE_A,
      slot: CREATED + 11n,
      dataBase64: slice(),
    });

    expect(h.events.map((e) => e.type)).toEqual(['launch', 'snapshot', 'snapshot', 'ended']);
    expect(h.of('ended')[0]?.ended).toMatchObject({
      curveAddress: CURVE_A,
      reason: 'migrated',
      snapshots: 2,
    });
    expect(h.tracker.stats().tracking).toBe(0);
    await h.stop();
  });

  test('tracking ends after the window, and the curve is not picked up again while it trades', async () => {
    const h = setup();
    h.tracker.handleNotification({ curveAddress: CURVE_A, slot: CREATED, dataBase64: slice() });
    await h.advance(TRACKING_WINDOW_MS - 1);
    expect(h.of('ended')).toHaveLength(0);
    await h.advance(SWEEP_INTERVAL_MS);

    expect(h.of('ended')[0]?.ended.reason).toBe('window_elapsed');
    h.tracker.handleNotification({
      curveAddress: CURVE_A,
      slot: CREATED + 100n,
      dataBase64: slice(),
    });
    expect(h.of('launch')).toHaveLength(1);
    await h.stop();
  });

  test('an ended curve is not a new launch while its block is watched, however long ago it ended', async () => {
    const h = setup();
    h.tracker.handleNotification({ curveAddress: CURVE_A, slot: CREATED, dataBase64: slice() });
    await h.advance(TRACKING_WINDOW_MS);
    await h.advance(3 * TRACKING_WINDOW_MS);
    h.tracker.handleNotification({ curveAddress: CURVE_A, slot: LAST_LATE, dataBase64: slice() });
    await h.advance(SWEEP_INTERVAL_MS);
    h.tracker.handleNotification({ curveAddress: CURVE_A, slot: TOO_OLD, dataBase64: slice() });
    expect(h.tracker.stats().ignored).toBe(0);
    // Once its block is too old, the next sweep forgets it, and it's ignored as any old curve is.
    await h.advance(SWEEP_INTERVAL_MS);
    h.tracker.handleNotification({
      curveAddress: CURVE_A,
      slot: TOO_OLD + 1n,
      dataBase64: slice(),
    });

    expect(h.of('launch')).toHaveLength(1);
    expect(h.tracker.stats().ignored).toBe(1);
    await h.stop();
  });

  test('stopping ends every tracked curve as stopped and ignores anything after', async () => {
    const h = setup();
    h.tracker.handleNotification({ curveAddress: CURVE_A, slot: CREATED, dataBase64: slice() });
    h.tracker.handleNotification({ curveAddress: CURVE_B, slot: CREATED, dataBase64: slice() });
    await h.stop();

    expect(h.of('ended').map((e) => [e.ended.curveAddress, e.ended.reason])).toEqual([
      [CURVE_A, 'stopped'],
      [CURVE_B, 'stopped'],
    ]);
    h.tracker.handleNotification({
      curveAddress: CURVE_A,
      slot: CREATED + 1n,
      dataBase64: slice(),
    });
    expect(h.of('snapshot')).toHaveLength(2);
  });
});

describe('decode failures', () => {
  test('each failing curve is reported once, but every failure is counted', async () => {
    const h = setup();
    h.tracker.handleNotification({ curveAddress: CURVE_A, slot: CREATED, dataBase64: 'AAAA' });
    h.tracker.handleNotification({ curveAddress: CURVE_A, slot: CREATED + 1n, dataBase64: 'AAAA' });
    h.tracker.handleNotification({ curveAddress: CURVE_B, slot: CREATED, dataBase64: null });

    expect(h.of('decode_failed').map((e) => [e.curveAddress, e.error.kind, e.bytes])).toEqual([
      [CURVE_A, 'not_zstd', 4],
      [CURVE_B, 'too_short', 0],
    ]);
    expect(h.tracker.stats().decodeFailures).toBe(3);
    await h.stop();
  });

  test('a failure on a tracked curve counts against it', async () => {
    const h = setup();
    h.tracker.handleNotification({ curveAddress: CURVE_A, slot: CREATED, dataBase64: slice() });
    h.tracker.handleNotification({ curveAddress: CURVE_A, slot: CREATED + 1n, dataBase64: 'AAAA' });
    await h.stop();

    expect(h.of('ended')[0]?.ended).toMatchObject({ snapshots: 1, decodeFailures: 1 });
  });
});

describe('catching up after a reconnect', () => {
  test('a resubscribed block reads its tracked curves once, as backfill', async () => {
    const reads: string[][] = [];
    const h = setup({
      fetchAccounts: async (addresses) => {
        reads.push([...addresses]);
        return new Map(
          addresses.map((address) => [
            address,
            {
              slot: CREATED + 50n,
              dataBase64: Buffer.from(account({ realTokens: 600_000_000_000_000n })).toString(
                'base64',
              ),
            },
          ]),
        );
      },
    });
    h.tracker.handleNotification({ curveAddress: CURVE_A, slot: CREATED, dataBase64: slice() });
    h.tracker.handleNotification({
      curveAddress: CURVE_B,
      slot: CREATED + 1_000n,
      dataBase64: slice({ creationSlot: CREATED + 1_000n }),
    });
    h.tracker.handleBlockSubscribed(CREATED >> 8n);
    await h.flush();

    expect(reads).toEqual([[CURVE_A]]);
    expect(h.of('snapshot').at(-1)?.snapshot).toMatchObject({
      curveAddress: CURVE_A,
      slot: CREATED + 50n,
      source: 'backfill',
      state: { realTokenReserves: 600_000_000_000_000n },
    });
    await h.stop();
  });

  test('a block with no tracked curves reads nothing, and a failed read is counted', async () => {
    const h = setup({
      fetchAccounts: async () => {
        throw new Error('timeout');
      },
    });
    h.tracker.handleBlockSubscribed(CREATED >> 8n);
    await h.flush();
    expect(h.tracker.stats().readFailures).toBe(0);

    h.tracker.handleNotification({ curveAddress: CURVE_A, slot: CREATED, dataBase64: slice() });
    h.tracker.handleBlockSubscribed(CREATED >> 8n);
    await h.flush();
    expect(h.tracker.stats().readFailures).toBe(1);
    await h.stop();
  });

  test('a backfill older than what was already seen is skipped', async () => {
    const h = setup({
      fetchAccounts: async (addresses) =>
        new Map(
          addresses.map((address) => [
            address,
            { slot: CREATED, dataBase64: Buffer.from(account()).toString('base64') },
          ]),
        ),
    });
    h.tracker.handleNotification({
      curveAddress: CURVE_A,
      slot: CREATED + 5n,
      dataBase64: slice(),
    });
    h.tracker.handleBlockSubscribed(CREATED >> 8n);
    await h.flush();

    expect(h.of('snapshot')).toHaveLength(1);
    await h.stop();
  });
});

test('a consumer that throws is counted and tracking carries on', async () => {
  const h = setup({ throwOn: 'launch' });
  h.tracker.handleNotification({ curveAddress: CURVE_A, slot: CREATED, dataBase64: slice() });
  h.tracker.handleNotification({ curveAddress: CURVE_A, slot: CREATED + 1n, dataBase64: slice() });

  expect(h.of('snapshot')).toHaveLength(2);
  expect(h.tracker.stats()).toMatchObject({ tracking: 1, consumerFailures: 1 });
  await h.stop();
});

test('tracked blocks are the blocks of the curves still tracked', async () => {
  const h = setup();
  const later = CREATED + 1_000n;
  h.tracker.handleNotification({ curveAddress: CURVE_A, slot: CREATED, dataBase64: slice() });
  h.tracker.handleNotification({
    curveAddress: CURVE_B,
    slot: later,
    dataBase64: slice({ creationSlot: later }),
  });
  expect(h.tracker.trackedBlocks()).toEqual(new Set([blockOf(CREATED), blockOf(later)]));

  h.tracker.handleNotification({
    curveAddress: CURVE_A,
    slot: CREATED + 1n,
    dataBase64: slice({ migrated: true }),
  });
  expect(h.tracker.trackedBlocks()).toEqual(new Set([blockOf(later)]));
  await h.stop();
});
