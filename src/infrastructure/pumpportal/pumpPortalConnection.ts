import type { Clock } from '../clock/clock.js';
import type { Logger } from '../logger/logger.js';

const DEFAULT_URL = 'wss://pumpportal.fun/api/data';
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
const STABLE_CONNECTION_MS = 30_000;
const OPEN_TIMEOUT_MS = 15_000;
const IDLE_TIMEOUT_MS = 120_000;
export const WATCHDOG_INTERVAL_MS = 5_000;

export type PumpPortalSocketEvent =
  | { readonly type: 'open' }
  | { readonly type: 'message'; readonly data: string }
  | { readonly type: 'close' }
  | { readonly type: 'error'; readonly error: unknown };

export type PumpPortalListener = (event: PumpPortalSocketEvent) => void;

export type PumpPortalSocket = {
  readonly send: (data: string) => void;
  readonly close: () => void;
  readonly on: (listener: PumpPortalListener) => void;
  readonly off: (listener: PumpPortalListener) => void;
};

export type ConnectPumpPortal = (url: string) => PumpPortalSocket;

export type PumpPortalConnectionConfig = {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly subscribeMessages: readonly string[];
  readonly onFrame: (raw: string) => void;
  readonly onDropped?: (at: Date) => void;
  readonly onRestored?: (at: Date) => void;
  readonly url?: string;
  readonly connect?: ConnectPumpPortal;
};

export type PumpPortalConnection = {
  readonly start: (signal: AbortSignal) => Promise<void>;
};

const defaultConnect: ConnectPumpPortal = (url) => {
  const ws = new WebSocket(url);
  const listeners = new Set<PumpPortalListener>();
  const emit = (event: PumpPortalSocketEvent): void => {
    for (const listener of [...listeners]) listener(event);
  };
  ws.addEventListener('open', () => emit({ type: 'open' }));
  ws.addEventListener('message', (event) => {
    const data = typeof event.data === 'string' ? event.data : String(event.data);
    emit({ type: 'message', data });
  });
  ws.addEventListener('close', () => emit({ type: 'close' }));
  ws.addEventListener('error', () => emit({ type: 'error', error: new Error('websocket error') }));
  return {
    send: (data) => ws.send(data),
    close: () => ws.close(),
    on: (listener) => listeners.add(listener),
    off: (listener) => listeners.delete(listener),
  };
};

export const createPumpPortalConnection = (
  config: PumpPortalConnectionConfig,
): PumpPortalConnection => {
  const { clock, logger, subscribeMessages, onFrame } = config;
  const url = config.url ?? DEFAULT_URL;
  const connect = config.connect ?? defaultConnect;

  const runConnection = (signal: AbortSignal, onOpen: () => void): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      let settled = false;
      let cleanup = (): void => {};
      const startedAtMs = clock.monotonicMs();
      let openedAtMs: number | undefined;
      let lastActivityMs = startedAtMs;
      const watchdogStop = new AbortController();
      const socket = connect(url);

      const finish = (complete: () => void): void => {
        if (settled) return;
        settled = true;
        watchdogStop.abort();
        cleanup();
        socket.close();
        complete();
      };

      const runWatchdog = async (): Promise<void> => {
        while (!settled) {
          try {
            await clock.sleep(WATCHDOG_INTERVAL_MS, { signal: watchdogStop.signal });
          } catch {
            return;
          }
          const nowMs = clock.monotonicMs();
          if (openedAtMs === undefined && nowMs - startedAtMs >= OPEN_TIMEOUT_MS) {
            finish(() => reject(new Error('pumpportal socket did not open in time')));
          } else if (openedAtMs !== undefined && nowMs - lastActivityMs >= IDLE_TIMEOUT_MS) {
            finish(() => reject(new Error('pumpportal socket silent for too long')));
          }
        }
      };

      const onAbort = (): void => finish(resolve);

      const listener: PumpPortalListener = (event) => {
        switch (event.type) {
          case 'open':
            openedAtMs = clock.monotonicMs();
            lastActivityMs = openedAtMs;
            onOpen();
            try {
              for (const message of subscribeMessages) socket.send(message);
            } catch (err) {
              finish(() => reject(err instanceof Error ? err : new Error('subscribe send failed')));
            }
            break;
          case 'message':
            lastActivityMs = clock.monotonicMs();
            try {
              onFrame(event.data);
            } catch (err) {
              logger.error({ err }, 'pumpportal frame handler threw; frame dropped');
            }
            break;
          case 'close':
            finish(() => reject(new Error('pumpportal socket closed')));
            break;
          case 'error':
            finish(() =>
              reject(
                event.error instanceof Error ? event.error : new Error('pumpportal socket error'),
              ),
            );
            break;
        }
      };

      cleanup = (): void => {
        socket.off(listener);
        signal.removeEventListener('abort', onAbort);
      };

      socket.on(listener);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) finish(resolve);
      void runWatchdog();
    });

  let running = false;

  const start = async (signal: AbortSignal): Promise<void> => {
    if (running) throw new Error('pumpportal connection already started');
    running = true;
    try {
      await reconnectUntilAborted(signal);
    } finally {
      running = false;
    }
  };

  const reconnectUntilAborted = async (signal: AbortSignal): Promise<void> => {
    let backoffMs = INITIAL_BACKOFF_MS;
    let dropped = false;
    while (!signal.aborted) {
      let openedAtMs: number | undefined;
      try {
        await runConnection(signal, () => {
          openedAtMs = clock.monotonicMs();
          if (dropped) {
            config.onRestored?.(clock.now());
            dropped = false;
          }
        });
      } catch (err) {
        if (signal.aborted) return;
        if (!dropped) {
          dropped = true;
          config.onDropped?.(clock.now());
        }
        if (openedAtMs !== undefined && clock.monotonicMs() - openedAtMs >= STABLE_CONNECTION_MS) {
          backoffMs = INITIAL_BACKOFF_MS;
        }
        logger.warn({ err, backoffMs }, 'pumpportal connection dropped; reconnecting');
        try {
          await clock.sleep(backoffMs, { signal });
        } catch {
          return;
        }
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
      }
    }
  };

  return { start };
};
