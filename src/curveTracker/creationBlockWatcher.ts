import type { Clock } from '../infrastructure/clock/clock.js';
import { blockOf, watchedBlocks } from './creationBlocks.js';

// Blocks move on notification slots; this check only retries refused blocks and spots a quiet feed.
export const CHECK_INTERVAL_MS = 30_000;
// Notifications carry the slot several times a second; only a quiet minute needs asking for it.
export const SLOT_QUIET_MS = 60_000;

export type BlockSubscriptions = {
  readonly subscribe: (block: bigint) => void;
  readonly unsubscribe: (block: bigint) => void;
  readonly subscribed: () => readonly bigint[];
};

export type CreationBlockWatcherStats = {
  readonly currentSlot: bigint | undefined;
  readonly blocks: number;
  readonly slotReads: number;
  readonly slotReadFailures: number;
};

export type CreationBlockWatcherConfig = {
  readonly clock: Clock;
  readonly subscriptions: BlockSubscriptions;
  readonly keepBlocks: () => Iterable<bigint>;
  // Must time out on its own.
  readonly fetchSlot: () => Promise<bigint>;
};

export type CreationBlockWatcher = {
  readonly observeSlot: (slot: bigint) => void;
  readonly start: (signal: AbortSignal) => Promise<void>;
  readonly stats: () => CreationBlockWatcherStats;
};

export const createCreationBlockWatcher = (
  config: CreationBlockWatcherConfig,
): CreationBlockWatcher => {
  const { clock, subscriptions, keepBlocks, fetchSlot } = config;
  let currentSlot: bigint | undefined;
  let observedAtMs: number | undefined;
  let slotReads = 0;
  let slotReadFailures = 0;

  const observeSlot = (slot: bigint): void => {
    if (currentSlot !== undefined && slot <= currentSlot) return;
    const movedBlock = currentSlot === undefined || blockOf(slot) !== blockOf(currentSlot);
    currentSlot = slot;
    observedAtMs = clock.monotonicMs();
    if (movedBlock) reconcile();
  };

  const reconcile = (): void => {
    if (currentSlot === undefined) return;
    const wanted = new Set([...watchedBlocks(currentSlot), ...keepBlocks()]);
    for (const block of subscriptions.subscribed()) {
      if (!wanted.has(block)) subscriptions.unsubscribe(block);
    }
    // Subscribing again is a no-op for a live block and a retry for one the server refused.
    for (const block of wanted) subscriptions.subscribe(block);
  };

  const readSlot = async (): Promise<void> => {
    slotReads += 1;
    try {
      const slot = await fetchSlot();
      // Counted as seen now, so a stale read doesn't trigger another one straight away.
      if (currentSlot === undefined || slot > currentSlot) observeSlot(slot);
      else observedAtMs = clock.monotonicMs();
    } catch {
      slotReadFailures += 1;
    }
  };

  let started = false;
  const start = async (signal: AbortSignal): Promise<void> => {
    if (started) throw new Error('creation block watcher already started');
    started = true;
    await readSlot();
    while (!signal.aborted) {
      try {
        await clock.sleep(CHECK_INTERVAL_MS, { signal });
      } catch {
        return;
      }
      const quiet =
        observedAtMs === undefined || clock.monotonicMs() - observedAtMs >= SLOT_QUIET_MS;
      if (quiet) await readSlot();
      reconcile();
    }
  };

  return {
    observeSlot,
    start,
    stats: () => ({
      currentSlot,
      blocks: subscriptions.subscribed().length,
      slotReads,
      slotReadFailures,
    }),
  };
};
