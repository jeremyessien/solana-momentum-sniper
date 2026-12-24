import type { Clock } from '../clock/clock.js';
import type { Logger } from '../logger/logger.js';

const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
const STABLE_CONNECTION_MS = 30_000;
const OPEN_TIMEOUT_MS = 15_000;
const HEARTBEAT_INTERVAL_MS = 30_000;
const HEARTBEAT_TIMEOUT_MS = 15_000;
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

export type AccountSubscriptionEvent =
  | {
      readonly type: 'notification';
      readonly address: string;
      readonly slot: bigint;
      readonly dataBase64: string | null;
    }
  | { readonly type: 'subscribed'; readonly address: string }
  | { readonly type: 'resubscribed'; readonly addresses: readonly string[] }
  | { readonly type: 'subscribe_failed'; readonly address: string; readonly reason: string };

export type SubscribeOutcome = 'subscribed' | 'already_subscribed' | 'at_capacity';

export type AccountSubscriptionConnectionConfig = {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly url: string;
  readonly maxSubscriptions: number;
  readonly onEvent: (event: AccountSubscriptionEvent) => void;
  readonly connect?: ConnectRpcSocket;
};

export type AccountSubscriptionConnection = {
  readonly start: (signal: AbortSignal) => Promise<void>;
  readonly subscribe: (address: string) => SubscribeOutcome;
  readonly unsubscribe: (address: string) => void;
  readonly bytesReceived: () => number;
  readonly subscribedCount: () => number;
};

type LiveSocket = {
  readonly send: (message: object) => void;
  readonly pendingSubscribes: Map<number, string>;
  readonly pendingAddresses: Set<string>;
  readonly subscriptionIdByAddress: Map<string, number>;
  readonly addressBySubscriptionId: Map<number, string>;
  awaitingResubscribe: Set<string> | undefined;
  readonly resubscribed: string[];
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
      readonly value?: { readonly data?: unknown } | null;
    };
  };
};

const dataOf = (value: { readonly data?: unknown } | null | undefined): string | null => {
  const data = value?.data;
  return Array.isArray(data) && typeof data[0] === 'string' ? data[0] : null;
};

export const createAccountSubscriptionConnection = (
  config: AccountSubscriptionConnectionConfig,
): AccountSubscriptionConnection => {
  const { clock, logger, url, maxSubscriptions, onEvent } = config;
  const connect = config.connect ?? connectWebSocket;
  const wanted = new Set<string>();
  let live: LiveSocket | undefined;
  let nextRequestId = 1;
  let bytes = 0;

  // One request per account at a time, so an old reply can never be mistaken for a newer attempt.
  const sendSubscribe = (socket: LiveSocket, address: string): void => {
    if (socket.pendingAddresses.has(address)) return;
    const id = nextRequestId++;
    socket.pendingSubscribes.set(id, address);
    socket.pendingAddresses.add(address);
    socket.send({
      jsonrpc: '2.0',
      id,
      method: 'accountSubscribe',
      params: [address, { encoding: 'base64', commitment: 'confirmed' }],
    });
  };

  const sendUnsubscribe = (socket: LiveSocket, subscriptionId: number): void => {
    socket.send({
      jsonrpc: '2.0',
      id: nextRequestId++,
      method: 'accountUnsubscribe',
      params: [subscriptionId],
    });
  };

  // Reads that back up a subscription wait for these events, because a read taken before the
  // server confirms can miss a change that lands in between.
  const settle = (socket: LiveSocket, address: string, active: boolean): void => {
    const awaiting = socket.awaitingResubscribe;
    if (awaiting?.delete(address) === true) {
      if (active) socket.resubscribed.push(address);
      if (awaiting.size === 0) {
        socket.awaitingResubscribe = undefined;
        onEvent({ type: 'resubscribed', addresses: [...socket.resubscribed] });
      }
    } else if (active) {
      onEvent({ type: 'subscribed', address });
    }
  };

  const handleReply = (socket: LiveSocket, id: number, message: RpcMessage): void => {
    const address = socket.pendingSubscribes.get(id);
    if (address === undefined) return;
    socket.pendingSubscribes.delete(id);
    socket.pendingAddresses.delete(address);
    const subscriptionId = message.result;
    if (typeof subscriptionId !== 'number' || !Number.isSafeInteger(subscriptionId)) {
      const reason =
        typeof message.error?.message === 'string' ? message.error.message : 'no subscription id';
      if (wanted.delete(address)) onEvent({ type: 'subscribe_failed', address, reason });
      settle(socket, address, false);
      return;
    }
    if (!wanted.has(address)) {
      sendUnsubscribe(socket, subscriptionId);
      settle(socket, address, false);
      return;
    }
    socket.subscriptionIdByAddress.set(address, subscriptionId);
    socket.addressBySubscriptionId.set(subscriptionId, address);
    settle(socket, address, true);
  };

  const handleNotification = (socket: LiveSocket, message: RpcMessage): void => {
    const subscriptionId = message.params?.subscription;
    if (typeof subscriptionId !== 'number') return;
    const address = socket.addressBySubscriptionId.get(subscriptionId);
    if (address === undefined) return;
    const slot = message.params?.result?.context?.slot;
    if (typeof slot !== 'number' || !Number.isSafeInteger(slot)) {
      logger.warn({ address }, 'account notification without a usable slot; dropped');
      return;
    }
    onEvent({
      type: 'notification',
      address,
      slot: BigInt(slot),
      dataBase64: dataOf(message.params?.result?.value),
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
      const watchdogStop = new AbortController();
      const socket = connect(url);
      const current: LiveSocket = {
        send: (message) => socket.send(JSON.stringify(message)),
        pendingSubscribes: new Map(),
        pendingAddresses: new Set(),
        subscriptionIdByAddress: new Map(),
        addressBySubscriptionId: new Map(),
        awaitingResubscribe: undefined,
        resubscribed: [],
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
          method: 'accountUnsubscribe',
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
            nowMs - outstandingHeartbeat.sentAtMs >= HEARTBEAT_TIMEOUT_MS
          ) {
            fail('rpc socket stopped answering');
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

      const onAbort = (): void => finish(resolve);

      const handleMessage = (data: string): void => {
        bytes += Buffer.byteLength(data, 'utf8');
        let message: RpcMessage;
        try {
          message = JSON.parse(data) as RpcMessage;
        } catch {
          logger.warn('rpc socket sent a frame that is not JSON; dropped');
          return;
        }
        if (message === null || typeof message !== 'object') return;
        if (message.method === 'accountNotification') {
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
            openedAtMs = clock.monotonicMs();
            lastHeartbeatSentMs = openedAtMs;
            live = current;
            onOpen();
            const addresses = [...wanted];
            current.awaitingResubscribe = new Set(addresses);
            try {
              for (const address of addresses) sendSubscribe(current, address);
            } catch (err) {
              fail('subscribe send failed', err);
              return;
            }
            if (addresses.length === 0) {
              current.awaitingResubscribe = undefined;
              onEvent({ type: 'resubscribed', addresses: [] });
            }
            break;
          }
          case 'message':
            try {
              handleMessage(event.data);
            } catch (err) {
              logger.error({ err }, 'account subscription handler threw; frame dropped');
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
            droppedAtMs = undefined;
          }
        });
      } catch (err) {
        if (signal.aborted) return;
        droppedAtMs ??= clock.monotonicMs();
        if (openedAtMs !== undefined && clock.monotonicMs() - openedAtMs >= STABLE_CONNECTION_MS) {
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
      if (running) throw new Error('account subscription connection already started');
      running = true;
      try {
        await reconnectUntilAborted(signal);
      } finally {
        running = false;
      }
    },
    subscribe: (address) => {
      if (wanted.has(address)) return 'already_subscribed';
      if (wanted.size >= maxSubscriptions) return 'at_capacity';
      wanted.add(address);
      if (live !== undefined) {
        try {
          sendSubscribe(live, address);
        } catch (err) {
          logger.warn({ err, address }, 'subscribe send failed; will retry on reconnect');
        }
      }
      return 'subscribed';
    },
    unsubscribe: (address) => {
      if (!wanted.delete(address)) return;
      const socket = live;
      if (socket === undefined) return;
      const subscriptionId = socket.subscriptionIdByAddress.get(address);
      if (subscriptionId === undefined) return;
      socket.subscriptionIdByAddress.delete(address);
      socket.addressBySubscriptionId.delete(subscriptionId);
      try {
        sendUnsubscribe(socket, subscriptionId);
      } catch (err) {
        logger.warn({ err, address }, 'unsubscribe send failed');
      }
    },
    bytesReceived: () => bytes,
    subscribedCount: () => wanted.size,
  };
};
