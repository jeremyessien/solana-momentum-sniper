import { afterEach, describe, expect, test } from 'vitest';
import type { Clock } from '../clock/clock.js';
import { createLogger } from '../logger/logger.js';
import {
  ALERT_ATTEMPT_TIMEOUT_MS,
  ALERT_QUEUE_LIMIT,
  ALERT_RETRY_MS,
  createAlertOutbox,
} from './alertOutbox.js';
import type { SendOutcome } from './telegramClient.js';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

const setup = () => {
  let nowMs = 0;
  const sleeps: { ms: number; resolve: () => void }[] = [];
  const clock: Clock = {
    now: () => new Date(nowMs),
    monotonicMs: () => nowMs,
    sleep: (ms, options) =>
      new Promise<void>((resolve, reject) => {
        sleeps.push({ ms, resolve });
        options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
      }),
  };
  const logLines: string[] = [];
  const logger = createLogger(
    { level: 'info', isDevelopment: false },
    { write: (line: string) => logLines.push(line) },
  );
  const sent: string[] = [];
  const outcomes: (SendOutcome | 'hang')[] = [];
  const timeouts: number[] = [];
  const attemptTimers: AbortController[] = [];
  const outbox = createAlertOutbox({
    send: async (text) => {
      sent.push(text);
      const outcome = outcomes.shift() ?? 'sent';
      if (outcome === 'hang') return new Promise<SendOutcome>(() => {});
      return outcome;
    },
    clock,
    logger,
    timeoutSignal: (ms) => {
      timeouts.push(ms);
      const timer = new AbortController();
      attemptTimers.push(timer);
      return timer.signal;
    },
  });
  const controller = new AbortController();
  const done = outbox.start(controller.signal);
  return {
    outbox,
    sent,
    outcomes,
    timeouts,
    sleeps,
    signal: controller.signal,
    timeOutAttempt: async () => {
      attemptTimers.at(-1)?.abort();
      await flush();
    },
    logLines,
    advance: (ms: number) => {
      nowMs += ms;
    },
    retry: async () => {
      sleeps.shift()?.resolve();
      await flush();
    },
    stop: async () => {
      controller.abort();
      await done;
    },
  };
};

let running: ReturnType<typeof setup> | undefined;
afterEach(async () => {
  await running?.stop();
  running = undefined;
});

describe('alert outbox', () => {
  test('a second start is refused, and the first keeps delivering', async () => {
    const h = setup();
    running = h;
    await expect(h.outbox.start(new AbortController().signal)).rejects.toThrow(
      'alert outbox already started',
    );
    h.outbox.notify('one');
    await flush();

    expect(h.sent).toEqual(['one']);
  });

  test('a message goes out at once, each attempt with its own timeout', async () => {
    const h = setup();
    running = h;
    h.outbox.notify('one');
    await flush();

    expect(h.sent).toEqual(['one']);
    expect(h.timeouts).toEqual([ALERT_ATTEMPT_TIMEOUT_MS]);
    expect(h.outbox.stats()).toEqual({ queued: 0, dropped: 0 });
  });

  test('a failed message waits and is tried again, and later ones wait behind it', async () => {
    const h = setup();
    running = h;
    h.outcomes.push('failed', 'failed');
    h.outbox.notify('down');
    await flush();
    h.outbox.notify('back');
    await flush();
    expect(h.sent).toEqual(['down']);
    expect(h.sleeps.map((s) => s.ms)).toEqual([ALERT_RETRY_MS]);

    await h.retry();
    expect(h.sent).toEqual(['down', 'down']);
    await h.retry();
    expect(h.sent).toEqual(['down', 'down', 'down', 'back']);
    expect(h.outbox.stats().queued).toBe(0);
  });

  test('a message delivered over a minute late says how long ago it was raised', async () => {
    const h = setup();
    running = h;
    h.outcomes.push('failed');
    h.outbox.notify('🚨 Helius connection down for 2 min');
    await flush();
    h.advance(61 * 60_000);
    await h.retry();

    expect(h.sent.at(-1)).toBe('🚨 Helius connection down for 2 min\n(raised 61 min ago)');
  });

  test('a refused message is not tried again', async () => {
    const h = setup();
    running = h;
    h.outcomes.push('refused');
    h.outbox.notify('bad');
    h.outbox.notify('good');
    await flush();

    expect(h.sent).toEqual(['bad', 'good']);
    expect(h.sleeps).toHaveLength(0);
  });

  test('past the limit the oldest message is dropped and counted', async () => {
    const h = setup();
    running = h;
    h.outcomes.push('failed');
    for (let i = 0; i <= ALERT_QUEUE_LIMIT + 1; i++) h.outbox.notify(`m${i}`);
    await flush();
    expect(h.outbox.stats()).toEqual({ queued: ALERT_QUEUE_LIMIT, dropped: 2 });

    await h.retry();
    expect(h.sent[1]).toBe('m2');
  });

  test('a send that never returns is given up when its attempt times out, and tried again', async () => {
    const h = setup();
    running = h;
    h.outcomes.push('hang');
    h.outbox.notify('stuck');
    await flush();
    expect(h.sleeps).toHaveLength(0);

    await h.timeOutAttempt();
    expect(h.sleeps.map((s) => s.ms)).toEqual([ALERT_RETRY_MS]);
    await h.retry();
    expect(h.sent).toEqual(['stuck', 'stuck']);
    expect(h.outbox.stats().queued).toBe(0);
  });

  test('shutdown ends the loop even while a send never returns', async () => {
    const h = setup();
    h.outcomes.push('hang');
    h.outbox.notify('stuck');
    await flush();
    await h.stop();

    expect(h.logLines.some((l) => l.includes('alerts left undelivered at shutdown'))).toBe(true);
  });

  test('waiting for messages leaves no listener behind on the shutdown signal', async () => {
    const h = setup();
    running = h;
    const added: unknown[] = [];
    const add = h.signal.addEventListener.bind(h.signal);
    const remove = h.signal.removeEventListener.bind(h.signal);
    h.signal.addEventListener = ((type: string, listener: unknown, options?: unknown) => {
      added.push(listener);
      add(type as 'abort', listener as EventListener, options as AddEventListenerOptions);
    }) as typeof h.signal.addEventListener;
    h.signal.removeEventListener = ((type: string, listener: unknown) => {
      const at = added.indexOf(listener);
      if (at >= 0) added.splice(at, 1);
      remove(type as 'abort', listener as EventListener);
    }) as typeof h.signal.removeEventListener;
    for (let i = 0; i < 20; i++) {
      h.outbox.notify(`m${i}`);
      await flush();
    }

    expect(h.sent).toHaveLength(20);
    expect(added.length).toBeLessThanOrEqual(1);
  });

  test('at shutdown the loop ends, and undelivered messages are logged', async () => {
    const h = setup();
    h.outcomes.push('failed');
    h.outbox.notify('lost');
    await flush();
    await h.stop();

    expect(h.logLines.some((l) => l.includes('alerts left undelivered at shutdown'))).toBe(true);
  });
});
