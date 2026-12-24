import { describe, expect, test } from 'vitest';
import type { Clock } from '../clock/clock.js';
import { createLogger } from '../logger/logger.js';
import {
  type ConnectPumpPortal,
  createPumpPortalConnection,
  type PumpPortalListener,
  type PumpPortalSocketEvent,
  WATCHDOG_INTERVAL_MS,
} from './pumpPortalConnection.js';

const SUBSCRIBE_NEW_TOKEN = JSON.stringify({ method: 'subscribeNewToken' });
const SUBSCRIBE_MIGRATION = JSON.stringify({ method: 'subscribeMigration' });
const CONFIRMATION = JSON.stringify({ message: "Subscribed to 'migration' events." });

type FakeSocket = {
  emit: (event: PumpPortalSocketEvent) => void;
  sent: string[];
  closeCount: () => number;
  listenerCount: () => number;
};

type Harness = {
  start: (signal: AbortSignal) => Promise<void>;
  sockets: FakeSocket[];
  frames: string[];
  sleepCalls: number[];
  logLines: string[];
  feed: string[];
  advance: (ms: number) => void;
  tickWatchdog: () => Promise<void>;
  pendingWatchdogs: () => number;
};

const setup = (
  options: {
    onFrame?: (raw: string) => void;
    failSend?: boolean;
    sleepUntilAborted?: boolean;
  } = {},
): Harness => {
  const sockets: FakeSocket[] = [];
  const frames: string[] = [];
  const sleepCalls: number[] = [];
  const logLines: string[] = [];
  const feed: string[] = [];
  const at = (date: Date): number => date.getTime() - Date.UTC(2026, 11, 21);
  let nowMs = 0;
  const watchdogWaiters = new Set<{ resolve: () => void }>();

  const clock: Clock = {
    now: () => new Date(Date.UTC(2026, 11, 21) + nowMs),
    monotonicMs: () => nowMs,
    sleep: (ms, sleepOptions) => {
      if (ms === WATCHDOG_INTERVAL_MS) {
        return new Promise<void>((resolve, reject) => {
          const waiter = { resolve };
          watchdogWaiters.add(waiter);
          sleepOptions?.signal?.addEventListener(
            'abort',
            () => {
              watchdogWaiters.delete(waiter);
              reject(new Error('aborted'));
            },
            { once: true },
          );
        });
      }
      sleepCalls.push(ms);
      if (options.sleepUntilAborted !== true) {
        return new Promise<void>((resolve) => setImmediate(resolve));
      }
      return new Promise<void>((_resolve, reject) => {
        sleepOptions?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
      });
    },
  };

  const connect: ConnectPumpPortal = () => {
    const listeners = new Set<PumpPortalListener>();
    const sent: string[] = [];
    let closes = 0;
    sockets.push({
      emit: (event) => {
        for (const listener of [...listeners]) listener(event);
      },
      sent,
      closeCount: () => closes,
      listenerCount: () => listeners.size,
    });
    return {
      send: (data) => {
        if (options.failSend === true) throw new Error('send failed');
        sent.push(data);
      },
      close: () => {
        closes += 1;
      },
      on: (listener) => {
        listeners.add(listener);
      },
      off: (listener) => {
        listeners.delete(listener);
      },
    };
  };

  const connection = createPumpPortalConnection({
    clock,
    logger: createLogger(
      { level: 'warn', isDevelopment: false },
      { write: (line: string) => logLines.push(line) },
    ),
    subscribeMessages: [SUBSCRIBE_NEW_TOKEN, SUBSCRIBE_MIGRATION],
    onFrame: options.onFrame ?? ((raw) => frames.push(raw)),
    onDropped: (date) => feed.push(`dropped ${at(date)}`),
    onRestored: (date) => feed.push(`restored ${at(date)}`),
    connect,
  });

  return {
    start: connection.start,
    sockets,
    frames,
    sleepCalls,
    logLines,
    feed,
    advance: (ms) => {
      nowMs += ms;
    },
    tickWatchdog: async () => {
      const waiters = [...watchdogWaiters];
      watchdogWaiters.clear();
      for (const waiter of waiters) waiter.resolve();
      await flush();
    },
    pendingWatchdogs: () => watchdogWaiters.size,
  };
};

const flush = async (): Promise<void> => {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
};

const run = (harness: Harness): { stop: () => Promise<void> } => {
  const ctrl = new AbortController();
  const running = harness.start(ctrl.signal);
  return {
    stop: async () => {
      ctrl.abort();
      await running;
    },
  };
};

describe('createPumpPortalConnection', () => {
  test('sends every subscription, in order, on one socket when it opens', async () => {
    const harness = setup();
    const { stop } = run(harness);

    harness.sockets[0]?.emit({ type: 'open' });

    expect(harness.sockets).toHaveLength(1);
    expect(harness.sockets[0]?.sent).toEqual([SUBSCRIBE_NEW_TOKEN, SUBSCRIBE_MIGRATION]);
    await stop();
  });

  test('re-sends every subscription after a reconnect', async () => {
    const harness = setup();
    const { stop } = run(harness);

    harness.sockets[0]?.emit({ type: 'open' });
    harness.sockets[0]?.emit({ type: 'close' });
    await flush();
    harness.sockets[1]?.emit({ type: 'open' });

    expect(harness.sockets[1]?.sent).toEqual([SUBSCRIBE_NEW_TOKEN, SUBSCRIBE_MIGRATION]);
    await stop();
  });

  test('reports one gap per outage, from the first drop to the next open', async () => {
    const harness = setup();
    const { stop } = run(harness);
    harness.sockets[0]?.emit({ type: 'open' });
    harness.advance(5_000);
    harness.sockets[0]?.emit({ type: 'close' });
    await flush();
    harness.advance(1_000);
    harness.sockets[1]?.emit({ type: 'error', error: new Error('refused') });
    await flush();
    harness.advance(2_000);
    harness.sockets[2]?.emit({ type: 'open' });

    expect(harness.feed).toEqual(['dropped 5000', 'restored 8000']);
    await stop();
  });

  test('two separate outages are two gaps', async () => {
    const harness = setup();
    const { stop } = run(harness);
    harness.sockets[0]?.emit({ type: 'open' });
    harness.sockets[0]?.emit({ type: 'close' });
    await flush();
    harness.sockets[1]?.emit({ type: 'open' });
    harness.advance(60_000);
    harness.sockets[1]?.emit({ type: 'close' });
    await flush();
    harness.sockets[2]?.emit({ type: 'open' });

    expect(harness.feed).toEqual(['dropped 0', 'restored 0', 'dropped 60000', 'restored 60000']);
    await stop();
  });

  test('the first connection is not reported as a gap', async () => {
    const harness = setup();
    const { stop } = run(harness);
    harness.sockets[0]?.emit({ type: 'open' });

    expect(harness.feed).toEqual([]);
    await stop();
  });

  test('hands every raw frame to onFrame unchanged, confirmations included', async () => {
    const harness = setup();
    const { stop } = run(harness);

    harness.sockets[0]?.emit({ type: 'open' });
    harness.sockets[0]?.emit({ type: 'message', data: CONFIRMATION });
    harness.sockets[0]?.emit({ type: 'message', data: 'not json' });

    expect(harness.frames).toEqual([CONFIRMATION, 'not json']);
    await stop();
  });

  test('a throwing frame handler is logged and the connection keeps running', async () => {
    const delivered: string[] = [];
    const harness = setup({
      onFrame: (raw) => {
        delivered.push(raw);
        if (raw === 'bad') throw new Error('handler bug');
      },
    });
    const { stop } = run(harness);

    harness.sockets[0]?.emit({ type: 'open' });
    harness.sockets[0]?.emit({ type: 'message', data: 'bad' });
    harness.sockets[0]?.emit({ type: 'message', data: 'good' });
    await flush();

    expect(delivered).toEqual(['bad', 'good']);
    expect(harness.sockets).toHaveLength(1);
    expect(harness.logLines.some((line) => line.includes('frame handler threw'))).toBe(true);
    await stop();
  });

  test('doubles backoff and caps at 60s across repeated closes', async () => {
    const harness = setup();
    const { stop } = run(harness);

    for (let i = 0; i < 7; i += 1) {
      harness.sockets[i]?.emit({ type: 'close' });
      await flush();
    }

    expect(harness.sleepCalls).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000]);
    await stop();
  });

  test('a message on a short-lived connection does not reset backoff', async () => {
    const harness = setup();
    const { stop } = run(harness);

    for (let i = 0; i < 2; i += 1) {
      harness.sockets[i]?.emit({ type: 'open' });
      harness.sockets[i]?.emit({ type: 'message', data: CONFIRMATION });
      harness.sockets[i]?.emit({ type: 'close' });
      await flush();
    }

    expect(harness.sleepCalls).toEqual([1_000, 2_000]);
    await stop();
  });

  test('a connection that stayed open 30s resets backoff', async () => {
    const harness = setup();
    const { stop } = run(harness);

    harness.sockets[0]?.emit({ type: 'close' });
    await flush();
    harness.sockets[1]?.emit({ type: 'close' });
    await flush();
    harness.sockets[2]?.emit({ type: 'open' });
    harness.advance(30_000);
    harness.sockets[2]?.emit({ type: 'close' });
    await flush();

    expect(harness.sleepCalls).toEqual([1_000, 2_000, 1_000]);
    await stop();
  });

  test('a connection open just under 30s does not reset backoff', async () => {
    const harness = setup();
    const { stop } = run(harness);

    harness.sockets[0]?.emit({ type: 'close' });
    await flush();
    harness.sockets[1]?.emit({ type: 'open' });
    harness.advance(29_999);
    harness.sockets[1]?.emit({ type: 'close' });
    await flush();

    expect(harness.sleepCalls).toEqual([1_000, 2_000]);
    await stop();
  });

  test('reconnects after an error event', async () => {
    const harness = setup();
    const { stop } = run(harness);

    harness.sockets[0]?.emit({ type: 'error', error: new Error('boom') });
    await flush();

    expect(harness.sockets).toHaveLength(2);
    expect(harness.sleepCalls).toEqual([1_000]);
    await stop();
  });

  test('reconnects when sending a subscription fails', async () => {
    const harness = setup({ failSend: true });
    const { stop } = run(harness);

    harness.sockets[0]?.emit({ type: 'open' });
    await flush();

    expect(harness.sockets[0]?.closeCount()).toBe(1);
    expect(harness.sockets).toHaveLength(2);
    await stop();
  });

  test('abort during a backoff wait stops promptly', async () => {
    const harness = setup({ sleepUntilAborted: true });
    const { stop } = run(harness);

    harness.sockets[0]?.emit({ type: 'close' });
    await flush();
    expect(harness.sleepCalls).toEqual([1_000]);

    await stop();
    expect(harness.sockets).toHaveLength(1);
  });

  test.each([
    { type: 'close' } as const,
    { type: 'error', error: new Error('boom') } as const,
  ])('after a $type event the old socket is closed and detached', async (event) => {
    const harness = setup();
    const { stop } = run(harness);

    harness.sockets[0]?.emit({ type: 'open' });
    harness.sockets[0]?.emit(event);
    await flush();
    harness.sockets[0]?.emit({ type: 'message', data: 'late frame' });

    expect(harness.sockets[0]?.closeCount()).toBe(1);
    expect(harness.sockets[0]?.listenerCount()).toBe(0);
    expect(harness.frames).toEqual([]);
    await stop();
  });

  test('a connection that hung 30s without ever opening does not reset backoff', async () => {
    const harness = setup();
    const { stop } = run(harness);

    harness.sockets[0]?.emit({ type: 'close' });
    await flush();
    harness.advance(30_000);
    harness.sockets[1]?.emit({ type: 'close' });
    await flush();

    expect(harness.sleepCalls).toEqual([1_000, 2_000]);
    await stop();
  });

  test('refuses a second start while running, keeping a single socket', async () => {
    const harness = setup();
    const { stop } = run(harness);

    await expect(harness.start(new AbortController().signal)).rejects.toThrow('already started');
    expect(harness.sockets).toHaveLength(1);
    await stop();
  });

  test('can start again after a clean stop', async () => {
    const harness = setup();
    await run(harness).stop();
    const second = run(harness);

    expect(harness.sockets).toHaveLength(2);
    await second.stop();
  });

  test('a socket that never opens is abandoned after 15s and redialled', async () => {
    const harness = setup();
    const { stop } = run(harness);

    harness.advance(15_000);
    await harness.tickWatchdog();

    expect(harness.sockets[0]?.closeCount()).toBe(1);
    expect(harness.sockets).toHaveLength(2);
    expect(harness.sleepCalls).toEqual([1_000]);
    await stop();
  });

  test('a socket still opening at 14.999s is left alone', async () => {
    const harness = setup();
    const { stop } = run(harness);

    harness.advance(14_999);
    await harness.tickWatchdog();

    expect(harness.sockets).toHaveLength(1);
    expect(harness.sockets[0]?.closeCount()).toBe(0);
    await stop();
  });

  test('an open socket silent for 2 minutes is abandoned and redialled', async () => {
    const harness = setup();
    const { stop } = run(harness);

    harness.sockets[0]?.emit({ type: 'open' });
    harness.advance(120_000);
    await harness.tickWatchdog();

    expect(harness.sockets[0]?.closeCount()).toBe(1);
    expect(harness.sockets).toHaveLength(2);
    await stop();
  });

  test('a frame received in time keeps an open socket alive', async () => {
    const harness = setup();
    const { stop } = run(harness);

    harness.sockets[0]?.emit({ type: 'open' });
    harness.advance(100_000);
    harness.sockets[0]?.emit({ type: 'message', data: CONFIRMATION });
    harness.advance(100_000);
    await harness.tickWatchdog();

    expect(harness.sockets).toHaveLength(1);
    expect(harness.sockets[0]?.closeCount()).toBe(0);
    await stop();
  });

  test('an open socket silent for just under 2 minutes is left alone', async () => {
    const harness = setup();
    const { stop } = run(harness);

    harness.sockets[0]?.emit({ type: 'open' });
    harness.advance(119_999);
    await harness.tickWatchdog();

    expect(harness.sockets).toHaveLength(1);
    await stop();
  });

  test('a dropped connection stops its own watchdog before the next one starts', async () => {
    const harness = setup();
    const { stop } = run(harness);

    harness.sockets[0]?.emit({ type: 'open' });
    harness.sockets[0]?.emit({ type: 'close' });
    await flush();

    expect(harness.sockets).toHaveLength(2);
    expect(harness.pendingWatchdogs()).toBe(1);
    await stop();
  });

  test('the watchdog stops with its connection', async () => {
    const harness = setup();
    const { stop } = run(harness);

    harness.sockets[0]?.emit({ type: 'open' });
    await flush();
    expect(harness.pendingWatchdogs()).toBe(1);

    await stop();
    expect(harness.pendingWatchdogs()).toBe(0);
  });

  test('closes the socket and removes listeners on abort', async () => {
    const harness = setup();
    const { stop } = run(harness);

    harness.sockets[0]?.emit({ type: 'open' });
    await stop();

    expect(harness.sockets[0]?.closeCount()).toBe(1);
    expect(harness.sockets[0]?.listenerCount()).toBe(0);
  });
});
