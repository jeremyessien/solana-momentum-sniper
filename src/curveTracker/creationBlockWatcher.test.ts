import { describe, expect, test } from 'vitest';
import type { Clock } from '../infrastructure/clock/clock.js';
import { BLOCKS_AHEAD, BLOCKS_BEHIND } from './creationBlocks.js';
import {
  CHECK_INTERVAL_MS,
  createCreationBlockWatcher,
  SLOT_QUIET_MS,
} from './creationBlockWatcher.js';

const SLOT = 1_000n * 256n + 10n;

const setup = (fetchSlot: () => Promise<bigint>, keep: bigint[] = []) => {
  let nowMs = 0;
  const sleepers = new Set<() => void>();
  const clock: Clock = {
    now: () => new Date(nowMs),
    monotonicMs: () => nowMs,
    sleep: (_ms, options) =>
      new Promise<void>((resolve, reject) => {
        const wake = (): void => {
          sleepers.delete(wake);
          resolve();
        };
        sleepers.add(wake);
        options?.signal?.addEventListener(
          'abort',
          () => {
            sleepers.delete(wake);
            reject(new Error('aborted'));
          },
          { once: true },
        );
      }),
  };
  const subscribed = new Set<bigint>();
  const log: string[] = [];
  const watcher = createCreationBlockWatcher({
    clock,
    fetchSlot,
    keepBlocks: () => keep,
    subscriptions: {
      subscribe: (block) => {
        if (!subscribed.has(block)) log.push(`+${block}`);
        subscribed.add(block);
      },
      unsubscribe: (block) => {
        subscribed.delete(block);
        log.push(`-${block}`);
      },
      subscribed: () => [...subscribed],
    },
  });
  const controller = new AbortController();
  const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const running = watcher.start(controller.signal);
  return {
    watcher,
    subscribed,
    log,
    flush,
    tick: async (ms = CHECK_INTERVAL_MS) => {
      nowMs += ms;
      for (const wake of [...sleepers]) wake();
      await flush();
      await flush();
    },
    stop: async () => {
      controller.abort();
      await running;
    },
  };
};

const range = (from: bigint, to: bigint): bigint[] => {
  const out: bigint[] = [];
  for (let b = from; b <= to; b += 1n) out.push(b);
  return out;
};

describe('creation block watcher', () => {
  test('a second start is refused, and the first keeps running', async () => {
    const h = setup(async () => SLOT);
    await expect(h.watcher.start(new AbortController().signal)).rejects.toThrow(
      'creation block watcher already started',
    );
    await h.flush();
    expect(h.watcher.stats().slotReads).toBe(1);

    await h.tick(SLOT_QUIET_MS);
    expect(h.watcher.stats().slotReads).toBe(2);
    await h.stop();
  });

  test('on start it reads the slot once and subscribes the blocks around it', async () => {
    let reads = 0;
    const h = setup(async () => {
      reads += 1;
      return SLOT;
    });
    await h.flush();

    expect(reads).toBe(1);
    expect([...h.subscribed].sort((a, b) => (a < b ? -1 : 1))).toEqual(
      range(1_000n - BLOCKS_BEHIND, 1_000n + BLOCKS_AHEAD),
    );
    expect(h.watcher.stats()).toMatchObject({ currentSlot: SLOT, slotReads: 1 });
    await h.stop();
  });

  test('a notification slot in the next block moves the window by one', async () => {
    const h = setup(async () => SLOT);
    await h.flush();
    h.log.length = 0;
    h.watcher.observeSlot(SLOT + 200n);
    expect(h.log).toEqual([]);
    h.watcher.observeSlot(1_001n * 256n);

    expect(h.log).toEqual([`-${1_000n - BLOCKS_BEHIND}`, `+${1_001n + BLOCKS_AHEAD}`]);
    await h.stop();
  });

  test('an older slot is ignored', async () => {
    const h = setup(async () => SLOT);
    await h.flush();
    h.watcher.observeSlot(SLOT - 5_000n);

    expect(h.watcher.stats().currentSlot).toBe(SLOT);
    await h.stop();
  });

  test('it reads the slot again only after a quiet minute', async () => {
    let reads = 0;
    const h = setup(async () => {
      reads += 1;
      return SLOT + BigInt(reads) * 256n;
    });
    await h.flush();
    for (let ms = 0; ms < SLOT_QUIET_MS - CHECK_INTERVAL_MS; ms += CHECK_INTERVAL_MS) {
      await h.tick();
      h.watcher.observeSlot(SLOT + 1n);
    }
    expect(reads).toBe(1);
    await h.tick(SLOT_QUIET_MS);

    expect(reads).toBe(2);
    expect(h.watcher.stats().currentSlot).toBe(SLOT + 512n);
    await h.stop();
  });

  test('a failed first read is counted and retried on the next quiet check', async () => {
    let reads = 0;
    const h = setup(async () => {
      reads += 1;
      if (reads === 1) throw new Error('timeout');
      return SLOT;
    });
    await h.flush();
    expect(h.subscribed.size).toBe(0);
    await h.tick();

    expect(h.watcher.stats()).toMatchObject({
      slotReads: 2,
      slotReadFailures: 1,
      currentSlot: SLOT,
    });
    expect(h.subscribed.size).toBe(Number(BLOCKS_BEHIND + BLOCKS_AHEAD + 1n));
    await h.stop();
  });

  test('a block that still holds tracked curves stays subscribed after it falls behind', async () => {
    const keep = [1_000n - BLOCKS_BEHIND];
    const h = setup(async () => SLOT, keep);
    await h.flush();
    h.log.length = 0;
    h.watcher.observeSlot(1_001n * 256n);
    expect(h.log).toEqual([`+${1_001n + BLOCKS_AHEAD}`]);

    keep.length = 0;
    await h.tick();
    expect(h.log).toEqual([`+${1_001n + BLOCKS_AHEAD}`, `-${1_000n - BLOCKS_BEHIND}`]);
    await h.stop();
  });

  test('a block the server dropped is subscribed again on the next check', async () => {
    const h = setup(async () => SLOT);
    await h.flush();
    h.subscribed.delete(1_000n);
    h.log.length = 0;
    await h.tick();

    expect(h.log).toEqual(['+1000']);
    await h.stop();
  });
});
