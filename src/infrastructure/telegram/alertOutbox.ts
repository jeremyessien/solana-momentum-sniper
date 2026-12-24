import type { Clock } from '../clock/clock.js';
import type { Logger } from '../logger/logger.js';
import type { SendOutcome } from './telegramClient.js';

export const ALERT_RETRY_MS = 30_000;
export const ALERT_ATTEMPT_TIMEOUT_MS = 10_000;
export const ALERT_QUEUE_LIMIT = 50;
// A message this late says when it was raised, so an outage reported afterwards reads as such.
const LATE_AFTER_MS = 60_000;

export type AlertOutbox = {
  readonly notify: (text: string) => void;
  readonly start: (signal: AbortSignal) => Promise<void>;
  readonly stats: () => { readonly queued: number; readonly dropped: number };
};

export type AlertOutboxConfig = {
  readonly send: (text: string, signal: AbortSignal) => Promise<SendOutcome>;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly timeoutSignal?: (ms: number) => AbortSignal;
};

type Queued = { readonly text: string; readonly raisedAtMs: number };

// Alarms matter most when the network is down, which is when sending them fails. They wait here
// and go out in order once Telegram can be reached again.
export const createAlertOutbox = (config: AlertOutboxConfig): AlertOutbox => {
  const { clock, logger } = config;
  const timeoutSignal = config.timeoutSignal ?? ((ms) => AbortSignal.timeout(ms));
  const queue: Queued[] = [];
  let dropped = 0;
  let wake: (() => void) | undefined;

  const withAge = (message: Queued): string => {
    const ageMs = clock.monotonicMs() - message.raisedAtMs;
    if (ageMs < LATE_AFTER_MS) return message.text;
    return `${message.text}\n(raised ${Math.round(ageMs / 60_000)} min ago)`;
  };

  const waitForMessage = (signal: AbortSignal): Promise<void> =>
    new Promise<void>((resolve) => {
      const done = (): void => {
        signal.removeEventListener('abort', done);
        wake = undefined;
        resolve();
      };
      wake = done;
      signal.addEventListener('abort', done, { once: true });
    });

  // The transport may not honour the abort (grammy's throttler can't cancel a queued job), so the
  // loop stops waiting on its own once the attempt's time is up.
  const sendWithin = async (text: string, attempt: AbortSignal): Promise<SendOutcome> => {
    let stopWaiting = (): void => {};
    const timedOut = new Promise<SendOutcome>((resolve) => {
      const onAbort = (): void => resolve('failed');
      attempt.addEventListener('abort', onAbort, { once: true });
      stopWaiting = () => attempt.removeEventListener('abort', onAbort);
    });
    try {
      return await Promise.race([config.send(text, attempt), timedOut]);
    } finally {
      stopWaiting();
    }
  };

  let started = false;
  return {
    notify: (text) => {
      queue.push({ text, raisedAtMs: clock.monotonicMs() });
      if (queue.length > ALERT_QUEUE_LIMIT) {
        queue.shift();
        dropped += 1;
      }
      wake?.();
    },
    start: async (signal) => {
      if (started) throw new Error('alert outbox already started');
      started = true;
      while (!signal.aborted) {
        const head = queue[0];
        if (head === undefined) {
          await waitForMessage(signal);
          continue;
        }
        const attempt = AbortSignal.any([signal, timeoutSignal(ALERT_ATTEMPT_TIMEOUT_MS)]);
        const outcome = await sendWithin(withAge(head), attempt);
        if (signal.aborted) break;
        if (outcome !== 'failed') {
          if (queue[0] === head) queue.shift();
          continue;
        }
        try {
          await clock.sleep(ALERT_RETRY_MS, { signal });
        } catch {
          break;
        }
      }
      if (queue.length > 0) {
        logger.warn({ undelivered: queue.length }, 'alerts left undelivered at shutdown');
      }
    },
    stats: () => ({ queued: queue.length, dropped }),
  };
};
