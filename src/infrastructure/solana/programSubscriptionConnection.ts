import type { Clock } from '../clock/clock.js';
import type { Logger } from '../logger/logger.js';

const INITIAL_BACKOFF_MS = 1_000;
// A refused attempt fails at once and a silent one within OPEN_TIMEOUT_MS, so once the wait reaches
// 10 s retries stay at six a minute or fewer and a restored network is noticed within ~25 s. Each socket opened costs
// one Helius credit; they are counted towards the budget alarm.
const MAX_BACKOFF_MS = 10_000;
export const STABLE_CONNECTION_MS = 30_000;
const OPEN_TIMEOUT_MS = 15_000;
const HEARTBEAT_INTERVAL_MS = 30_000;
// The socket is replaced after this long with no frame at all once a heartbeat is out. Any frame
// counts: Helius sometimes answers a heartbeat late while notifications keep coming.
const HEARTBEAT_TIMEOUT_MS = 15_000;
// A request left unanswered this long, on a socket that may still stream notifications, replaces
// the socket. A fresh one starts with no server state, so every wanted key is subscribed cleanly;
// patching single requests up on the old one runs into the server reusing ids for repeats.
export const REQUEST_REPLY_LIMIT_MS = 60_000;
export const WATCHDOG_INTERVAL_MS = 5_000;

// Helius ignores `ping`. An unsubscribe with an id no subscription can have still gets a reply
// (an error, or `false`), which proves the connection is alive without touching any state.
const HEARTBEAT_PARAMS = [-1];

export type RpcSocketEvent =
  | { readonly type: 'open' }
  | { readonly type: 'message'; readonly data: string }
  | { readonly type: 'close' }
  | { readonly type: 'error'; readonly error: unknown };

export type RpcSocketListener = (event: RpcSocketEvent) => void;

export type RpcSocket = {
  readonly send: (data: string) => void;
  readonly close: () => void;
  readonly on: (listener: RpcSocketListener) => void;
  readonly off: (listener: RpcSocketListener) => void;
};

export type ConnectRpcSocket = (url: string) => RpcSocket;

export type ProgramSubscriptionEvent =
  | {
      readonly type: 'notification';
      readonly key: bigint;
      readonly account: string;
      readonly slot: bigint;
      readonly dataBase64: string | null;
    }
  | { readonly type: 'subscribed'; readonly key: bigint }
  | { readonly type: 'resubscribed'; readonly keys: readonly bigint[] }
  | { readonly type: 'subscribe_failed'; readonly key: bigint; readonly reason: string };

export type ProgramSubscriptionConnectionConfig = {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly url: string;
  // The programSubscribe params for each key, so the connection doesn't know what a key means.
  readonly paramsFor: (key: bigint) => readonly unknown[];
  readonly onEvent: (event: ProgramSubscriptionEvent) => void;
  readonly onDropped?: (at: Date) => void;
  readonly onRestored?: (at: Date) => void;
  readonly connect?: ConnectRpcSocket;
};

export type ProgramSubscriptionConnection = {
  readonly start: (signal: AbortSignal) => Promise<void>;
  readonly subscribe: (key: bigint) => void;
  readonly unsubscribe: (key: bigint) => void;
  readonly bytesReceived: () => number;
  readonly subscribed: () => readonly bigint[];
  readonly failedUnsubscribes: () => number;
  // Helius charges a credit for each socket opened.
  readonly socketsOpened: () => number;
  readonly unansweredRequestDrops: () => number;
};

class UnansweredRequestError extends Error {
  constructor(request: string) {
    super(`rpc socket left a request unanswered for 60 s: ${request}`);
    this.name = 'UnansweredRequestError';
  }
}

type LiveSocket = {
  readonly send: (message: object) => void;
  readonly pendingSubscribes: Map<number, bigint>;
  readonly pendingKeys: Set<bigint>;
  readonly unsubscribedWhilePending: Set<bigint>;
  readonly subscriptionIdByKey: Map<bigint, number>;
  readonly keyBySubscriptionId: Map<number, bigint>;
  // Every subscribe and unsubscribe still waiting for its reply, by request id, with its send time.
  readonly unanswered: Map<number, { readonly sentAtMs: number; readonly request: string }>;
  readonly pendingUnsubscribes: Set<number>;
};

export const connectWebSocket: ConnectRpcSocket = (url) => {
  const ws = new WebSocket(url);
  const listeners = new Set<RpcSocketListener>();
  const emit = (event: RpcSocketEvent): void => {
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

type RpcMessage = {
  readonly id?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly message?: unknown };
  readonly method?: unknown;
  readonly params?: {
    readonly subscription?: unknown;
    readonly result?: {
      readonly context?: { readonly slot?: unknown };
      readonly value?: {
        readonly pubkey?: unknown;
        readonly account?: { readonly data?: unknown } | null;
      } | null;
    };
  };
};

const dataOf = (value: { readonly data?: unknown } | null | undefined): string | null => {
  const data = value?.data;
  return Array.isArray(data) && typeof data[0] === 'string' ? data[0] : null;
};

export const createProgramSubscriptionConnection = (
  config: ProgramSubscriptionConnectionConfig,
): ProgramSubscriptionConnection => {
  const { clock, logger, url, paramsFor, onEvent } = config;
  const connect = config.connect ?? connectWebSocket;
  const wanted = new Set<bigint>();
  let live: LiveSocket | undefined;
  let nextRequestId = 1;
  let bytes = 0;
  let failedUnsubscribes = 0;
  let socketsOpened = 0;
  let unansweredRequestDrops = 0;

  // One request per key at a time, so an old reply can never be mistaken for a newer attempt.
  const sendSubscribe = (socket: LiveSocket, key: bigint): void => {
    if (socket.pendingKeys.has(key)) return;
    const id = nextRequestId++;
    socket.pendingSubscribes.set(id, key);
    socket.pendingKeys.add(key);
    try {
      socket.send({ jsonrpc: '2.0', id, method: 'programSubscribe', params: paramsFor(key) });
    } catch (err) {
      socket.pendingSubscribes.delete(id);
      socket.pendingKeys.delete(key);
      throw err;
    }
    socket.unanswered.set(id, { sentAtMs: clock.monotonicMs(), request: `subscribe ${key}` });
  };

  const sendUnsubscribe = (socket: LiveSocket, subscriptionId: number): void => {
    const id = nextRequestId++;
    socket.send({ jsonrpc: '2.0', id, method: 'programUnsubscribe', params: [subscriptionId] });
    socket.unanswered.set(id, {
      sentAtMs: clock.monotonicMs(),
      request: `unsubscribe ${subscriptionId}`,
    });
    socket.pendingUnsubscribes.add(id);
  };

  const handleReply = (socket: LiveSocket, id: number, message: RpcMessage): void => {
    socket.unanswered.delete(id);
    if (socket.pendingUnsubscribes.delete(id)) {
      if (message.result !== true) {
        failedUnsubscribes += 1;
        logger.warn(
          { error: message.error?.message ?? String(message.result) },
          'program unsubscribe failed',
        );
      }
      return;
    }
    const key = socket.pendingSubscribes.get(id);
    if (key === undefined) return;
    socket.pendingSubscribes.delete(id);
    socket.pendingKeys.delete(key);
    const renewed = socket.unsubscribedWhilePending.delete(key) && wanted.has(key);
    const subscriptionId = message.result;
    if (typeof subscriptionId !== 'number' || !Number.isSafeInteger(subscriptionId)) {
      if (renewed) {
        sendSubscribe(socket, key);
        return;
      }
      const reason =
        typeof message.error?.message === 'string' ? message.error.message : 'no subscription id';
      if (wanted.delete(key)) onEvent({ type: 'subscribe_failed', key, reason });
      return;
    }
    if (!wanted.has(key)) {
      sendUnsubscribe(socket, subscriptionId);
      return;
    }
    socket.subscriptionIdByKey.set(key, subscriptionId);
    socket.keyBySubscriptionId.set(subscriptionId, key);
    onEvent({ type: 'subscribed', key });
  };

  const handleNotification = (socket: LiveSocket, message: RpcMessage): void => {
    const subscriptionId = message.params?.subscription;
    if (typeof subscriptionId !== 'number') return;
    const key = socket.keyBySubscriptionId.get(subscriptionId);
    if (key === undefined) return;
    const slot = message.params?.result?.context?.slot;
    const account = message.params?.result?.value?.pubkey;
    if (typeof slot !== 'number' || !Number.isSafeInteger(slot) || typeof account !== 'string') {
      logger.warn(
        { key: key.toString() },
        'program notification without a usable slot or account; dropped',
      );
      return;
    }
    onEvent({
      type: 'notification',
      key,
      account,
      slot: BigInt(slot),
      dataBase64: dataOf(message.params?.result?.value?.account),
    });
  };

  const runConnection = (signal: AbortSignal, onOpen: () => void): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      let settled = false;
      let cleanup = (): void => {};
      const startedAtMs = clock.monotonicMs();
      let openedAtMs: number | undefined;
      let lastHeartbeatSentMs = startedAtMs;
      let outstandingHeartbeat: { readonly id: number; readonly sentAtMs: number } | undefined;
      let lastFrameAtMs = startedAtMs;
      const watchdogStop = new AbortController();
      const socket = connect(url);
      const current: LiveSocket = {
        send: (message) => socket.send(JSON.stringify(message)),
        pendingSubscribes: new Map(),
        pendingKeys: new Set(),
        unsubscribedWhilePending: new Set(),
        subscriptionIdByKey: new Map(),
        keyBySubscriptionId: new Map(),
        unanswered: new Map(),
        pendingUnsubscribes: new Set(),
      };

      const finish = (complete: () => void): void => {
        if (settled) return;
        settled = true;
        watchdogStop.abort();
        if (live === current) live = undefined;
        cleanup();
        socket.close();
        complete();
      };

      const fail = (reason: string, cause?: unknown): void =>
        finish(() => reject(cause instanceof Error ? cause : new Error(reason)));

      const sendHeartbeat = (nowMs: number): void => {
        const id = nextRequestId++;
        outstandingHeartbeat = { id, sentAtMs: nowMs };
        lastHeartbeatSentMs = nowMs;
        current.send({
          jsonrpc: '2.0',
          id,
          method: 'programUnsubscribe',
          params: HEARTBEAT_PARAMS,
        });
      };

      const runWatchdog = async (): Promise<void> => {
        while (!settled) {
          try {
            await clock.sleep(WATCHDOG_INTERVAL_MS, { signal: watchdogStop.signal });
          } catch {
            return;
          }
          const nowMs = clock.monotonicMs();
          if (openedAtMs === undefined) {
            if (nowMs - startedAtMs >= OPEN_TIMEOUT_MS) fail('rpc socket did not open in time');
          } else if (
            outstandingHeartbeat !== undefined &&
            nowMs - Math.max(outstandingHeartbeat.sentAtMs, lastFrameAtMs) >= HEARTBEAT_TIMEOUT_MS
          ) {
            fail('rpc socket stopped answering');
          } else if (oldestUnanswered(nowMs).ageMs >= REQUEST_REPLY_LIMIT_MS) {
            unansweredRequestDrops += 1;
            finish(() => reject(new UnansweredRequestError(oldestUnanswered(nowMs).request)));
          } else if (
            outstandingHeartbeat === undefined &&
            nowMs - lastHeartbeatSentMs >= HEARTBEAT_INTERVAL_MS
          ) {
            try {
              sendHeartbeat(nowMs);
            } catch (err) {
              fail('heartbeat send failed', err);
            }
          }
        }
      };

      const oldestUnanswered = (nowMs: number): { ageMs: number; request: string } => {
        let oldest =
          outstandingHeartbeat === undefined
            ? { ageMs: 0, request: 'none' }
            : { ageMs: nowMs - outstandingHeartbeat.sentAtMs, request: 'heartbeat' };
        for (const { sentAtMs, request } of current.unanswered.values()) {
          if (nowMs - sentAtMs > oldest.ageMs) oldest = { ageMs: nowMs - sentAtMs, request };
        }
        return oldest;
      };

      const onAbort = (): void => finish(resolve);

      const handleMessage = (data: string): void => {
        bytes += Buffer.byteLength(data, 'utf8');
        lastFrameAtMs = clock.monotonicMs();
        let message: RpcMessage;
        try {
          message = JSON.parse(data) as RpcMessage;
        } catch {
          logger.warn('rpc socket sent a frame that is not JSON; dropped');
          return;
        }
        if (message === null || typeof message !== 'object') return;
        if (message.method === 'programNotification') {
          handleNotification(current, message);
          return;
        }
        if (typeof message.id !== 'number') return;
        if (outstandingHeartbeat?.id === message.id) {
          outstandingHeartbeat = undefined;
          return;
        }
        handleReply(current, message.id, message);
      };

      const listener: RpcSocketListener = (event) => {
        switch (event.type) {
          case 'open': {
            socketsOpened += 1;
            openedAtMs = clock.monotonicMs();
            lastHeartbeatSentMs = openedAtMs;
            live = current;
            onOpen();
            const keys = [...wanted];
            try {
              for (const key of keys) sendSubscribe(current, key);
            } catch (err) {
              fail('subscribe send failed', err);
              return;
            }
            onEvent({ type: 'resubscribed', keys });
            break;
          }
          case 'message':
            try {
              handleMessage(event.data);
            } catch (err) {
              logger.error({ err }, 'program subscription handler threw; frame dropped');
            }
            break;
          case 'close':
            fail('rpc socket closed');
            break;
          case 'error':
            fail('rpc socket error', event.error);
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

  const reconnectUntilAborted = async (signal: AbortSignal): Promise<void> => {
    let backoffMs = INITIAL_BACKOFF_MS;
    let droppedAtMs: number | undefined;
    while (!signal.aborted) {
      let openedAtMs: number | undefined;
      try {
        await runConnection(signal, () => {
          openedAtMs = clock.monotonicMs();
          if (droppedAtMs !== undefined) {
            logger.info(
              { gapMs: openedAtMs - droppedAtMs, resubscribing: wanted.size },
              'rpc subscription connection restored',
            );
            config.onRestored?.(clock.now());
            droppedAtMs = undefined;
          }
        });
      } catch (err) {
        if (signal.aborted) return;
        if (droppedAtMs === undefined) {
          droppedAtMs = clock.monotonicMs();
          config.onDropped?.(clock.now());
        }
        // A socket replaced for an unanswered request was up for at least a minute, but that
        // doesn't make it stable: if the same request goes unanswered each time, back off.
        if (
          !(err instanceof UnansweredRequestError) &&
          openedAtMs !== undefined &&
          clock.monotonicMs() - openedAtMs >= STABLE_CONNECTION_MS
        ) {
          backoffMs = INITIAL_BACKOFF_MS;
        }
        logger.warn({ err, backoffMs }, 'rpc subscription connection dropped; reconnecting');
        try {
          await clock.sleep(backoffMs, { signal });
        } catch {
          return;
        }
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
      }
    }
  };

  let running = false;

  return {
    start: async (signal) => {
      if (running) throw new Error('program subscription connection already started');
      running = true;
      try {
        await reconnectUntilAborted(signal);
      } finally {
        running = false;
      }
    },
    // Asking again for a wanted key resends it if nothing is pending or confirmed, which is how a
    // subscribe whose send failed gets retried.
    subscribe: (key) => {
      const socket = live;
      if (
        wanted.has(key) &&
        (socket === undefined || socket.pendingKeys.has(key) || socket.subscriptionIdByKey.has(key))
      ) {
        return;
      }
      wanted.add(key);
      if (live !== undefined) {
        try {
          sendSubscribe(live, key);
        } catch (err) {
          logger.warn(
            { err, key: key.toString() },
            'subscribe send failed; will retry on reconnect',
          );
        }
      }
    },
    unsubscribe: (key) => {
      if (!wanted.delete(key)) return;
      const socket = live;
      if (socket === undefined) return;
      if (socket.pendingKeys.has(key)) socket.unsubscribedWhilePending.add(key);
      const subscriptionId = socket.subscriptionIdByKey.get(key);
      if (subscriptionId === undefined) return;
      socket.subscriptionIdByKey.delete(key);
      socket.keyBySubscriptionId.delete(subscriptionId);
      try {
        sendUnsubscribe(socket, subscriptionId);
      } catch (err) {
        logger.warn({ err, key: key.toString() }, 'unsubscribe send failed');
      }
    },
    bytesReceived: () => bytes,
    failedUnsubscribes: () => failedUnsubscribes,
    socketsOpened: () => socketsOpened,
    unansweredRequestDrops: () => unansweredRequestDrops,
    subscribed: () => [...wanted],
  };
};
