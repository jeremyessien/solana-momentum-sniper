import { describe, expect, test } from 'vitest';
import type { Clock } from '../clock/clock.js';
import { createLogger } from '../logger/logger.js';
import {
  type AccountSubscriptionEvent,
  type ConnectRpcSocket,
  createAccountSubscriptionConnection,
  type RpcSocketEvent,
  type RpcSocketListener,
  WATCHDOG_INTERVAL_MS,
} from './accountSubscriptionConnection.js';

const CURVE_A = 'EKcQyNjUDAqyKNhyA5NxP3HeorLfN9TRQFD9PcF7Wjd6';
const CURVE_B = 'Do5ZfrSh81xwmMvf4Uu9eu92ct1D4MHhodRoXqMDFbHP';

type SentRequest = { id: number; method: string; params: unknown[] };

type FakeSocket = {
  emit: (event: RpcSocketEvent) => void;
  requests: () => SentRequest[];
  reply: (id: number, body: object) => void;
  closeCount: () => number;
};

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const setup = (options: { maxSubscriptions?: number; failSend?: boolean } = {}) => {
  const sockets: FakeSocket[] = [];
  const events: AccountSubscriptionEvent[] = [];
  const sleepCalls: number[] = [];
  const logLines: string[] = [];
  const feed: string[] = [];
  const at = (date: Date): number => date.getTime() - Date.UTC(2026, 11, 23);
  let nowMs = 0;
  const watchdogWaiters = new Set<{ resolve: () => void }>();
  let sendFailuresLeft = 0;

  const clock: Clock = {
    now: () => new Date(Date.UTC(2026, 11, 23) + nowMs),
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
      return new Promise<void>((resolve) => setImmediate(resolve));
    },
  };

  const connect: ConnectRpcSocket = () => {
    const listeners = new Set<RpcSocketListener>();
    const sent: string[] = [];
    let closes = 0;
    const emit = (event: RpcSocketEvent): void => {
      for (const listener of [...listeners]) listener(event);
    };
    sockets.push({
      emit,
      requests: () => sent.map((raw) => JSON.parse(raw) as SentRequest),
      reply: (id, body) =>
        emit({ type: 'message', data: JSON.stringify({ jsonrpc: '2.0', id, ...body }) }),
      closeCount: () => closes,
    });
    return {
      send: (data) => {
        if (options.failSend === true) throw new Error('send failed');
        if (sendFailuresLeft > 0) {
          sendFailuresLeft -= 1;
          throw new Error('send failed');
        }
        sent.push(data);
      },
      close: () => {
        closes += 1;
      },
      on: (listener) => listeners.add(listener),
      off: (listener) => listeners.delete(listener),
    };
  };

  const connection = createAccountSubscriptionConnection({
    clock,
    logger: createLogger(
      { level: 'info', isDevelopment: false },
      { write: (line: string) => logLines.push(line) },
    ),
    url: 'wss://example.invalid/',
    maxSubscriptions: options.maxSubscriptions ?? 900,
    onEvent: (event) => events.push(event),
    onDropped: (date) => feed.push(`dropped ${at(date)}`),
    onRestored: (date) => feed.push(`restored ${at(date)}`),
    connect,
  });

  const controller = new AbortController();
  const running = connection.start(controller.signal);
  const stop = async (): Promise<void> => {
    controller.abort();
    await running;
  };
  const socket = (index: number): FakeSocket => {
    const found = sockets[index];
    if (found === undefined) throw new Error(`no socket ${index}`);
    return found;
  };
  const subscribeRequestFor = (index: number, address: string): SentRequest => {
    const found = socket(index)
      .requests()
      .find((r) => r.method === 'accountSubscribe' && r.params[0] === address);
    if (found === undefined) throw new Error(`no subscribe for ${address}`);
    return found;
  };
  const notify = (index: number, subscription: number, slot: number, data: unknown): void =>
    socket(index).emit({
      type: 'message',
      data: JSON.stringify({
        jsonrpc: '2.0',
        method: 'accountNotification',
        params: { subscription, result: { context: { slot }, value: data } },
      }),
    });
  const tickWatchdog = async (): Promise<void> => {
    const waiters = [...watchdogWaiters];
    watchdogWaiters.clear();
    for (const waiter of waiters) waiter.resolve();
    await flush();
  };

  return {
    connection,
    sockets,
    events,
    sleepCalls,
    logLines,
    feed,
    stop,
    socket,
    subscribeRequestFor,
    notify,
    tickWatchdog,
    advance: (ms: number) => {
      nowMs += ms;
    },
    pendingWatchdogs: () => watchdogWaiters.size,
    failNextSend: () => {
      sendFailuresLeft += 1;
    },
  };
};

const openWith = async (harness: ReturnType<typeof setup>, ...addresses: string[]) => {
  for (const address of addresses) harness.connection.subscribe(address);
  harness.socket(0).emit({ type: 'open' });
  await flush();
};

describe('subscribing', () => {
  test('on open it subscribes every wanted account, base64 at confirmed, and reports them', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A, CURVE_B);

    expect(harness.socket(0).requests()).toEqual([
      expect.objectContaining({
        method: 'accountSubscribe',
        params: [CURVE_A, { encoding: 'base64', commitment: 'confirmed' }],
      }),
      expect.objectContaining({
        method: 'accountSubscribe',
        params: [CURVE_B, { encoding: 'base64', commitment: 'confirmed' }],
      }),
    ]);
    expect(harness.events).toEqual([{ type: 'resubscribed', addresses: [CURVE_A, CURVE_B] }]);
    await harness.stop();
  });

  test('each account is reported subscribed on its own reply; one missing reply holds up nothing', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A, CURVE_B);
    harness.socket(0).reply(harness.subscribeRequestFor(0, CURVE_A).id, { result: 11 });

    expect(harness.events).toEqual([
      { type: 'resubscribed', addresses: [CURVE_A, CURVE_B] },
      { type: 'subscribed', address: CURVE_A },
    ]);
    await harness.stop();
  });

  test('an account subscribed while open is reported as subscribed once the server confirms', async () => {
    const harness = setup();
    await openWith(harness);
    harness.connection.subscribe(CURVE_A);
    expect(harness.events.filter((e) => e.type === 'subscribed')).toEqual([]);

    harness.socket(0).reply(harness.subscribeRequestFor(0, CURVE_A).id, { result: 11 });

    expect(harness.events.at(-1)).toEqual({ type: 'subscribed', address: CURVE_A });
    await harness.stop();
  });

  test('subscribing while open sends at once; a repeat or a full connection is refused', async () => {
    const harness = setup({ maxSubscriptions: 1 });
    await openWith(harness);

    expect(harness.connection.subscribe(CURVE_A)).toBe('subscribed');
    expect(harness.connection.subscribe(CURVE_A)).toBe('already_subscribed');
    expect(harness.connection.subscribe(CURVE_B)).toBe('at_capacity');
    expect(harness.socket(0).requests()).toHaveLength(1);
    expect(harness.connection.subscribedCount()).toBe(1);
    await harness.stop();
  });

  test('a notification reaches the right account with its slot as bigint and its data', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A, CURVE_B);
    harness.socket(0).reply(harness.subscribeRequestFor(0, CURVE_A).id, { result: 11 });
    harness.socket(0).reply(harness.subscribeRequestFor(0, CURVE_B).id, { result: 12 });
    harness.notify(0, 12, 485_000_001, { data: ['AQID', 'base64'] });

    expect(harness.events.at(-1)).toEqual({
      type: 'notification',
      address: CURVE_B,
      slot: 485_000_001n,
      dataBase64: 'AQID',
    });
    await harness.stop();
  });

  test('an account that does not exist yet is reported with no data', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A);
    harness.socket(0).reply(harness.subscribeRequestFor(0, CURVE_A).id, { result: 11 });
    harness.notify(0, 11, 5, null);

    expect(harness.events.at(-1)).toEqual({
      type: 'notification',
      address: CURVE_A,
      slot: 5n,
      dataBase64: null,
    });
    await harness.stop();
  });

  test('notifications for unknown subscriptions or without a usable slot are dropped', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A);
    harness.socket(0).reply(harness.subscribeRequestFor(0, CURVE_A).id, { result: 11 });
    harness.notify(0, 99, 5, { data: ['AQID', 'base64'] });
    harness.notify(0, 11, 2 ** 60, { data: ['AQID', 'base64'] });
    harness.socket(0).emit({ type: 'message', data: 'not json' });

    expect(harness.events.filter((e) => e.type === 'notification')).toHaveLength(0);
    await harness.stop();
  });

  test('a failed subscribe is reported and frees the slot so it can be retried', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A);
    harness
      .socket(0)
      .reply(harness.subscribeRequestFor(0, CURVE_A).id, { error: { message: 'rate limited' } });

    expect(harness.events.filter((e) => e.type === 'subscribe_failed')).toEqual([
      { type: 'subscribe_failed', address: CURVE_A, reason: 'rate limited' },
    ]);
    expect(harness.connection.subscribedCount()).toBe(0);
    expect(harness.connection.subscribe(CURVE_A)).toBe('subscribed');
    await harness.stop();
  });

  test('a subscription id that is not a safe integer is refused rather than kept', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A);
    harness.socket(0).reply(harness.subscribeRequestFor(0, CURVE_A).id, { result: 2 ** 60 });

    expect(harness.events.filter((e) => e.type === 'subscribe_failed')).toEqual([
      expect.objectContaining({ address: CURVE_A }),
    ]);
    await harness.stop();
  });
});

describe('unsubscribing never leaks a subscription', () => {
  test('subscribing again while the first request is pending sends nothing new and keeps its reply', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A);
    const first = harness.subscribeRequestFor(0, CURVE_A);
    harness.connection.unsubscribe(CURVE_A);
    harness.connection.subscribe(CURVE_A);
    harness.socket(0).reply(first.id, { result: 11 });

    expect(
      harness
        .socket(0)
        .requests()
        .filter((r) => r.method === 'accountSubscribe'),
    ).toHaveLength(1);
    expect(
      harness
        .socket(0)
        .requests()
        .filter((r) => r.method === 'accountUnsubscribe'),
    ).toEqual([]);
    harness.notify(0, 11, 3, { data: ['AQID', 'base64'] });
    expect(harness.events.at(-1)).toMatchObject({ type: 'notification', address: CURVE_A });
    await harness.stop();
  });

  test('when that pending request fails after a renewed subscribe, it is sent again instead of failing', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A);
    const first = harness.subscribeRequestFor(0, CURVE_A);
    harness.connection.unsubscribe(CURVE_A);
    harness.connection.subscribe(CURVE_A);
    harness.socket(0).reply(first.id, { error: { message: 'rate limited' } });

    expect(harness.events.filter((e) => e.type === 'subscribe_failed')).toEqual([]);
    const subscribes = harness
      .socket(0)
      .requests()
      .filter((r) => r.method === 'accountSubscribe');
    expect(subscribes).toHaveLength(2);
    harness.socket(0).reply(subscribes[1]?.id ?? -1, { result: 12 });
    expect(harness.events.at(-1)).toEqual({ type: 'subscribed', address: CURVE_A });
    await harness.stop();
  });

  test('a retry that fails as well is reported once, and the account can be tried again', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A);
    const first = harness.subscribeRequestFor(0, CURVE_A);
    harness.connection.unsubscribe(CURVE_A);
    harness.connection.subscribe(CURVE_A);
    harness.socket(0).reply(first.id, { error: { message: 'rate limited' } });
    const retry = harness
      .socket(0)
      .requests()
      .filter((r) => r.method === 'accountSubscribe')
      .at(-1);
    harness.socket(0).reply(retry?.id ?? -1, { error: { message: 'rate limited' } });

    expect(harness.events.filter((e) => e.type === 'subscribe_failed')).toHaveLength(1);
    expect(harness.connection.subscribedCount()).toBe(0);
    expect(harness.connection.subscribe(CURVE_A)).toBe('subscribed');
    await harness.stop();
  });

  test('a request that fails after an unsubscribe with no renewal is dropped quietly', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A);
    const first = harness.subscribeRequestFor(0, CURVE_A);
    harness.connection.unsubscribe(CURVE_A);
    harness.socket(0).reply(first.id, { error: { message: 'rate limited' } });
    expect(
      harness
        .socket(0)
        .requests()
        .filter((r) => r.method === 'accountSubscribe'),
    ).toHaveLength(1);
    harness.connection.subscribe(CURVE_A);

    expect(harness.events.filter((e) => e.type === 'subscribe_failed')).toEqual([]);
    expect(
      harness
        .socket(0)
        .requests()
        .filter((r) => r.method === 'accountSubscribe'),
    ).toHaveLength(2);
    await harness.stop();
  });

  test('an account dropped while disconnected is not subscribed again on reconnect', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A, CURVE_B);
    harness.socket(0).emit({ type: 'close' });
    await flush();
    harness.connection.unsubscribe(CURVE_A);
    await flush();
    harness.socket(1).emit({ type: 'open' });
    await flush();

    expect(
      harness
        .socket(1)
        .requests()
        .map((r) => r.params[0]),
    ).toEqual([CURVE_B]);
    await harness.stop();
  });

  test('after the reply, it unsubscribes the server id and drops later notifications', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A);
    harness.socket(0).reply(harness.subscribeRequestFor(0, CURVE_A).id, { result: 11 });
    harness.connection.unsubscribe(CURVE_A);
    harness.notify(0, 11, 9, { data: ['AQID', 'base64'] });

    expect(harness.socket(0).requests().at(-1)).toMatchObject({
      method: 'accountUnsubscribe',
      params: [11],
    });
    expect(harness.events.filter((e) => e.type === 'notification')).toHaveLength(0);
    expect(harness.connection.subscribedCount()).toBe(0);
    await harness.stop();
  });

  test('before the reply, the late reply is unsubscribed at once', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A);
    const request = harness.subscribeRequestFor(0, CURVE_A);
    harness.connection.unsubscribe(CURVE_A);
    harness.socket(0).reply(request.id, { result: 11 });

    expect(harness.socket(0).requests().at(-1)).toMatchObject({
      method: 'accountUnsubscribe',
      params: [11],
    });
    await harness.stop();
  });

  test('after an unsubscribe, subscribing again is a fresh request with its own id', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A);
    harness.socket(0).reply(harness.subscribeRequestFor(0, CURVE_A).id, { result: 11 });
    harness.connection.unsubscribe(CURVE_A);
    harness.connection.subscribe(CURVE_A);
    const second = harness
      .socket(0)
      .requests()
      .filter((r) => r.method === 'accountSubscribe')
      .at(-1);
    harness.socket(0).reply(second?.id ?? -1, { result: 12 });
    harness.notify(0, 11, 3, { data: ['AQID', 'base64'] });
    harness.notify(0, 12, 4, { data: ['AQID', 'base64'] });

    expect(harness.events.filter((e) => e.type === 'notification')).toEqual([
      expect.objectContaining({ address: CURVE_A, slot: 4n }),
    ]);
    await harness.stop();
  });
});

describe('reconnecting', () => {
  test('a dropped socket is replaced and every wanted account is subscribed again', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A, CURVE_B);
    harness.socket(0).reply(harness.subscribeRequestFor(0, CURVE_A).id, { result: 11 });
    harness.socket(0).emit({ type: 'close' });
    await flush();
    await flush();
    harness.socket(1).emit({ type: 'open' });
    await flush();

    expect(
      harness
        .socket(1)
        .requests()
        .map((r) => r.params[0]),
    ).toEqual([CURVE_A, CURVE_B]);
    expect(harness.events.at(-1)).toEqual({ type: 'resubscribed', addresses: [CURVE_A, CURVE_B] });
    harness.socket(1).reply(harness.subscribeRequestFor(1, CURVE_B).id, { result: 22 });
    expect(harness.events.at(-1)).toEqual({ type: 'subscribed', address: CURVE_B });
    await harness.stop();
  });

  test('an account dropped while its subscribe is pending is unsubscribed on reply and never reported', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A, CURVE_B);
    harness.connection.unsubscribe(CURVE_B);
    harness.socket(0).reply(harness.subscribeRequestFor(0, CURVE_A).id, { result: 11 });
    harness.socket(0).reply(harness.subscribeRequestFor(0, CURVE_B).id, { result: 12 });

    expect(harness.events.filter((e) => e.type === 'subscribed')).toEqual([
      { type: 'subscribed', address: CURVE_A },
    ]);
    expect(harness.socket(0).requests().at(-1)).toMatchObject({
      method: 'accountUnsubscribe',
      params: [12],
    });
    await harness.stop();
  });

  test('a restored connection logs how long it was down and how much it resubscribes', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A, CURVE_B);
    harness.advance(10_000);
    harness.socket(0).emit({ type: 'close' });
    await flush();
    harness.advance(2_500);
    await flush();
    harness.socket(1).emit({ type: 'open' });
    await flush();

    const restored = harness.logLines
      .map((line) => JSON.parse(line) as { msg?: string; gapMs?: number; resubscribing?: number })
      .filter((entry) => entry.msg === 'rpc subscription connection restored');
    expect(restored).toEqual([expect.objectContaining({ gapMs: 2_500, resubscribing: 2 })]);
    expect(harness.feed).toEqual(['dropped 10000', 'restored 12500']);
    await harness.stop();
  });

  test('an outage with several failed attempts is one gap from the first drop', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A);
    harness.advance(1_000);
    harness.socket(0).emit({ type: 'close' });
    await flush();
    await flush();
    harness.advance(1_000);
    harness.socket(1).emit({ type: 'close' });
    await flush();
    await flush();
    harness.advance(1_000);
    harness.socket(2).emit({ type: 'open' });
    await flush();

    expect(harness.feed).toEqual(['dropped 1000', 'restored 3000']);
    await harness.stop();
  });

  test('a reconnect that stays up is not reported again on the next open', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A);
    harness.socket(0).emit({ type: 'close' });
    await flush();
    await flush();
    harness.socket(1).emit({ type: 'open' });
    await flush();
    harness.advance(60_000);
    harness.socket(1).emit({ type: 'close' });
    await flush();
    await flush();
    harness.socket(2).emit({ type: 'open' });
    await flush();

    expect(harness.feed).toEqual(['dropped 0', 'restored 0', 'dropped 60000', 'restored 60000']);
    await harness.stop();
  });

  test('the first connection is not logged as restored', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A);

    expect(harness.logLines.some((line) => line.includes('connection restored'))).toBe(false);
    expect(harness.feed).toEqual([]);
    await harness.stop();
  });

  test('old subscription ids mean nothing on the new socket', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A);
    harness.socket(0).reply(harness.subscribeRequestFor(0, CURVE_A).id, { result: 11 });
    harness.socket(0).emit({ type: 'close' });
    await flush();
    await flush();
    harness.socket(1).emit({ type: 'open' });
    await flush();
    harness.notify(1, 11, 7, { data: ['AQID', 'base64'] });

    expect(harness.events.filter((e) => e.type === 'notification')).toHaveLength(0);
    await harness.stop();
  });

  test('an account added while disconnected waits for the next socket and is sent once', async () => {
    const harness = setup();
    await openWith(harness);
    harness.socket(0).emit({ type: 'close' });
    await flush();
    harness.connection.subscribe(CURVE_A);
    await flush();
    harness.socket(1).emit({ type: 'open' });
    await flush();

    expect(harness.socket(0).requests()).toHaveLength(0);
    expect(
      harness
        .socket(1)
        .requests()
        .filter((r) => r.method === 'accountSubscribe'),
    ).toHaveLength(1);
    await harness.stop();
  });

  test('a closed socket sends no more events', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A);
    const request = harness.subscribeRequestFor(0, CURVE_A);
    harness.socket(0).emit({ type: 'close' });
    await flush();
    harness.socket(0).reply(request.id, { result: 11 });
    harness.notify(0, 11, 7, { data: ['AQID', 'base64'] });

    expect(harness.events).toEqual([{ type: 'resubscribed', addresses: [CURVE_A] }]);
    await harness.stop();
  });

  test('backoff doubles while connections keep failing', async () => {
    const harness = setup();
    for (let i = 0; i < 4; i += 1) {
      harness.socket(i).emit({ type: 'error', error: new Error('boom') });
      await flush();
      await flush();
    }

    expect(harness.sleepCalls).toEqual([1_000, 2_000, 4_000, 8_000]);
    await harness.stop();
  });

  test('backoff resets after a connection stayed open 30 seconds', async () => {
    const harness = setup();
    harness.socket(0).emit({ type: 'error', error: new Error('boom') });
    await flush();
    await flush();
    harness.socket(1).emit({ type: 'open' });
    harness.advance(30_000);
    harness.socket(1).emit({ type: 'close' });
    await flush();
    await flush();

    expect(harness.sleepCalls).toEqual([1_000, 1_000]);
    await harness.stop();
  });

  test('a subscribe whose send failed is sent again when the account is subscribed again', async () => {
    const harness = setup();
    await openWith(harness);
    harness.failNextSend();
    harness.connection.subscribe(CURVE_A);
    harness.connection.unsubscribe(CURVE_A);
    harness.connection.subscribe(CURVE_A);

    expect(harness.socket(0).requests()).toEqual([
      expect.objectContaining({ method: 'accountSubscribe', params: [CURVE_A, expect.anything()] }),
    ]);
    await harness.stop();
  });

  test('a failure to send subscriptions on open reconnects', async () => {
    const harness = setup({ failSend: true });
    harness.connection.subscribe(CURVE_A);
    harness.socket(0).emit({ type: 'open' });
    await flush();
    await flush();

    expect(harness.sockets).toHaveLength(2);
    await harness.stop();
  });
});

describe('watchdog', () => {
  test('a socket that never opens is abandoned after 15 seconds, not before', async () => {
    const harness = setup();
    harness.advance(14_999);
    await harness.tickWatchdog();
    expect(harness.sockets).toHaveLength(1);

    harness.advance(1);
    await harness.tickWatchdog();
    await flush();
    expect(harness.sockets).toHaveLength(2);
    await harness.stop();
  });

  test('every 30 seconds it sends a heartbeat that cannot match a real subscription', async () => {
    const harness = setup();
    await openWith(harness);
    harness.advance(29_999);
    await harness.tickWatchdog();
    expect(harness.socket(0).requests()).toHaveLength(0);

    harness.advance(1);
    await harness.tickWatchdog();
    expect(harness.socket(0).requests()).toEqual([
      expect.objectContaining({ method: 'accountUnsubscribe', params: [-1] }),
    ]);
    await harness.stop();
  });

  test('an answered heartbeat keeps the connection; the next one follows 30 seconds later', async () => {
    const harness = setup();
    await openWith(harness);
    harness.advance(30_000);
    await harness.tickWatchdog();
    const heartbeat = harness.socket(0).requests()[0];
    harness.socket(0).reply(heartbeat?.id ?? -1, { error: { message: 'Invalid params' } });
    harness.advance(20_000);
    await harness.tickWatchdog();

    expect(harness.sockets).toHaveLength(1);
    expect(harness.socket(0).requests()).toHaveLength(1);
    harness.advance(10_000);
    await harness.tickWatchdog();
    expect(harness.socket(0).requests()).toHaveLength(2);
    expect(harness.events.filter((e) => e.type === 'subscribe_failed')).toHaveLength(0);
    await harness.stop();
  });

  test('an unanswered heartbeat drops the connection after 15 seconds, not before', async () => {
    const harness = setup();
    await openWith(harness);
    harness.advance(30_000);
    await harness.tickWatchdog();
    harness.advance(14_999);
    await harness.tickWatchdog();
    expect(harness.sockets).toHaveLength(1);

    harness.advance(1);
    await harness.tickWatchdog();
    await flush();
    expect(harness.sockets).toHaveLength(2);
    expect(harness.socket(0).closeCount()).toBe(1);
    await harness.stop();
  });

  test('a dropped connection stops its own watchdog before the next one starts', async () => {
    const harness = setup();
    await openWith(harness);
    harness.socket(0).emit({ type: 'close' });
    await flush();
    await flush();

    expect(harness.sockets).toHaveLength(2);
    expect(harness.pendingWatchdogs()).toBe(1);
    await harness.stop();
  });
});

describe('lifecycle and accounting', () => {
  test('bytes received are counted as UTF-8 bytes of every frame', async () => {
    const harness = setup();
    await openWith(harness);
    harness.socket(0).emit({ type: 'message', data: '{"x":"é"}' });
    harness.socket(0).emit({ type: 'message', data: 'not json' });

    expect(harness.connection.bytesReceived()).toBe(10 + 8);
    await harness.stop();
  });

  test('stopping closes the socket, ends the watchdog and settles start', async () => {
    const harness = setup();
    await openWith(harness, CURVE_A);
    await harness.stop();

    expect(harness.socket(0).closeCount()).toBe(1);
    expect(harness.pendingWatchdogs()).toBe(0);
  });

  test('a second start is refused while running', async () => {
    const harness = setup();

    await expect(harness.connection.start(new AbortController().signal)).rejects.toThrow(
      'already started',
    );
    await harness.stop();
  });
});
