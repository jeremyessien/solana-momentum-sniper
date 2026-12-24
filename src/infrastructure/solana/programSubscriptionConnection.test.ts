import { describe, expect, test } from 'vitest';
import type { Clock } from '../clock/clock.js';
import { createLogger } from '../logger/logger.js';
import {
  type ConnectRpcSocket,
  createProgramSubscriptionConnection,
  type ProgramSubscriptionEvent,
  type RpcSocketEvent,
  type RpcSocketListener,
  WATCHDOG_INTERVAL_MS,
} from './programSubscriptionConnection.js';

const BLOCK_A = 7n;
const BLOCK_B = 8n;
const CURVE = 'EKcQyNjUDAqyKNhyA5NxP3HeorLfN9TRQFD9PcF7Wjd6';
const paramsFor = (key: bigint): unknown[] => [`program-for-${key}`, { encoding: 'base64+zstd' }];

type SentRequest = { id: number; method: string; params: unknown[] };

type FakeSocket = {
  emit: (event: RpcSocketEvent) => void;
  requests: () => SentRequest[];
  reply: (id: number, body: object) => void;
  closeCount: () => number;
};

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const setup = (options: { failSend?: boolean } = {}) => {
  const sockets: FakeSocket[] = [];
  const events: ProgramSubscriptionEvent[] = [];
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

  const connection = createProgramSubscriptionConnection({
    clock,
    logger: createLogger(
      { level: 'info', isDevelopment: false },
      { write: (line: string) => logLines.push(line) },
    ),
    url: 'wss://example.invalid/',
    paramsFor,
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
  const subscribeRequestFor = (index: number, key: bigint): SentRequest => {
    const found = socket(index)
      .requests()
      .find((r) => r.method === 'programSubscribe' && r.params[0] === `program-for-${key}`);
    if (found === undefined) throw new Error(`no subscribe for ${key}`);
    return found;
  };
  const notify = (index: number, subscription: number, slot: number, account: unknown): void =>
    socket(index).emit({
      type: 'message',
      data: JSON.stringify({
        jsonrpc: '2.0',
        method: 'programNotification',
        params: { subscription, result: { context: { slot }, value: { pubkey: CURVE, account } } },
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

const openWith = async (harness: ReturnType<typeof setup>, ...keys: bigint[]) => {
  for (const key of keys) harness.connection.subscribe(key);
  harness.socket(0).emit({ type: 'open' });
  await flush();
};

describe('subscribing', () => {
  test('on open it subscribes every wanted key with its params, and reports them', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A, BLOCK_B);

    expect(harness.socket(0).requests()).toEqual([
      expect.objectContaining({
        method: 'programSubscribe',
        params: paramsFor(BLOCK_A),
      }),
      expect.objectContaining({
        method: 'programSubscribe',
        params: paramsFor(BLOCK_B),
      }),
    ]);
    expect(harness.events).toEqual([{ type: 'resubscribed', keys: [BLOCK_A, BLOCK_B] }]);
    await harness.stop();
  });

  test('each key is reported subscribed on its own reply; one missing reply holds up nothing', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A, BLOCK_B);
    harness.socket(0).reply(harness.subscribeRequestFor(0, BLOCK_A).id, { result: 11 });

    expect(harness.events).toEqual([
      { type: 'resubscribed', keys: [BLOCK_A, BLOCK_B] },
      { type: 'subscribed', key: BLOCK_A },
    ]);
    await harness.stop();
  });

  test('a key subscribed while open is reported as subscribed once the server confirms', async () => {
    const harness = setup();
    await openWith(harness);
    harness.connection.subscribe(BLOCK_A);
    expect(harness.events.filter((e) => e.type === 'subscribed')).toEqual([]);

    harness.socket(0).reply(harness.subscribeRequestFor(0, BLOCK_A).id, { result: 11 });

    expect(harness.events.at(-1)).toEqual({ type: 'subscribed', key: BLOCK_A });
    await harness.stop();
  });

  test('subscribing while open sends at once, and a repeat sends nothing', async () => {
    const harness = setup();
    await openWith(harness);

    harness.connection.subscribe(BLOCK_A);
    harness.connection.subscribe(BLOCK_A);
    expect(harness.socket(0).requests()).toHaveLength(1);
    expect(harness.connection.subscribed()).toEqual([BLOCK_A]);
    await harness.stop();
  });

  test('a notification reaches the right key with its account, slot as bigint and data', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A, BLOCK_B);
    harness.socket(0).reply(harness.subscribeRequestFor(0, BLOCK_A).id, { result: 11 });
    harness.socket(0).reply(harness.subscribeRequestFor(0, BLOCK_B).id, { result: 12 });
    harness.notify(0, 12, 485_000_001, { data: ['AQID', 'base64'] });

    expect(harness.events.at(-1)).toEqual({
      type: 'notification',
      key: BLOCK_B,
      account: CURVE,
      slot: 485_000_001n,
      dataBase64: 'AQID',
    });
    await harness.stop();
  });

  test('an account without data is reported with no data', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A);
    harness.socket(0).reply(harness.subscribeRequestFor(0, BLOCK_A).id, { result: 11 });
    harness.notify(0, 11, 5, null);

    expect(harness.events.at(-1)).toEqual({
      type: 'notification',
      key: BLOCK_A,
      account: CURVE,
      slot: 5n,
      dataBase64: null,
    });
    await harness.stop();
  });

  test('a notification that names no account is dropped', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A);
    harness.socket(0).reply(harness.subscribeRequestFor(0, BLOCK_A).id, { result: 11 });
    harness.socket(0).emit({
      type: 'message',
      data: JSON.stringify({
        jsonrpc: '2.0',
        method: 'programNotification',
        params: { subscription: 11, result: { context: { slot: 5 }, value: { account: null } } },
      }),
    });

    expect(harness.events.filter((e) => e.type === 'notification')).toHaveLength(0);
    await harness.stop();
  });

  test('notifications for unknown subscriptions or without a usable slot are dropped', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A);
    harness.socket(0).reply(harness.subscribeRequestFor(0, BLOCK_A).id, { result: 11 });
    harness.notify(0, 99, 5, { data: ['AQID', 'base64'] });
    harness.notify(0, 11, 2 ** 60, { data: ['AQID', 'base64'] });
    harness.socket(0).emit({ type: 'message', data: 'not json' });

    expect(harness.events.filter((e) => e.type === 'notification')).toHaveLength(0);
    await harness.stop();
  });

  test('a failed subscribe is reported and frees the slot so it can be retried', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A);
    harness
      .socket(0)
      .reply(harness.subscribeRequestFor(0, BLOCK_A).id, { error: { message: 'rate limited' } });

    expect(harness.events.filter((e) => e.type === 'subscribe_failed')).toEqual([
      { type: 'subscribe_failed', key: BLOCK_A, reason: 'rate limited' },
    ]);
    expect(harness.connection.subscribed()).toHaveLength(0);
    harness.connection.subscribe(BLOCK_A);
    expect(harness.connection.subscribed()).toEqual([BLOCK_A]);
    await harness.stop();
  });

  test('a subscription id that is not a safe integer is refused rather than kept', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A);
    harness.socket(0).reply(harness.subscribeRequestFor(0, BLOCK_A).id, { result: 2 ** 60 });

    expect(harness.events.filter((e) => e.type === 'subscribe_failed')).toEqual([
      expect.objectContaining({ key: BLOCK_A }),
    ]);
    await harness.stop();
  });
});

describe('unsubscribing never leaks a subscription', () => {
  test('subscribing again while the first request is pending sends nothing new and keeps its reply', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A);
    const first = harness.subscribeRequestFor(0, BLOCK_A);
    harness.connection.unsubscribe(BLOCK_A);
    harness.connection.subscribe(BLOCK_A);
    harness.socket(0).reply(first.id, { result: 11 });

    expect(
      harness
        .socket(0)
        .requests()
        .filter((r) => r.method === 'programSubscribe'),
    ).toHaveLength(1);
    expect(
      harness
        .socket(0)
        .requests()
        .filter((r) => r.method === 'programUnsubscribe'),
    ).toEqual([]);
    harness.notify(0, 11, 3, { data: ['AQID', 'base64'] });
    expect(harness.events.at(-1)).toMatchObject({ type: 'notification', key: BLOCK_A });
    await harness.stop();
  });

  test('when that pending request fails after a renewed subscribe, it is sent again instead of failing', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A);
    const first = harness.subscribeRequestFor(0, BLOCK_A);
    harness.connection.unsubscribe(BLOCK_A);
    harness.connection.subscribe(BLOCK_A);
    harness.socket(0).reply(first.id, { error: { message: 'rate limited' } });

    expect(harness.events.filter((e) => e.type === 'subscribe_failed')).toEqual([]);
    const subscribes = harness
      .socket(0)
      .requests()
      .filter((r) => r.method === 'programSubscribe');
    expect(subscribes).toHaveLength(2);
    harness.socket(0).reply(subscribes[1]?.id ?? -1, { result: 12 });
    expect(harness.events.at(-1)).toEqual({ type: 'subscribed', key: BLOCK_A });
    await harness.stop();
  });

  test('a retry that fails as well is reported once, and the key can be tried again', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A);
    const first = harness.subscribeRequestFor(0, BLOCK_A);
    harness.connection.unsubscribe(BLOCK_A);
    harness.connection.subscribe(BLOCK_A);
    harness.socket(0).reply(first.id, { error: { message: 'rate limited' } });
    const retry = harness
      .socket(0)
      .requests()
      .filter((r) => r.method === 'programSubscribe')
      .at(-1);
    harness.socket(0).reply(retry?.id ?? -1, { error: { message: 'rate limited' } });

    expect(harness.events.filter((e) => e.type === 'subscribe_failed')).toHaveLength(1);
    expect(harness.connection.subscribed()).toHaveLength(0);
    harness.connection.subscribe(BLOCK_A);
    expect(harness.connection.subscribed()).toEqual([BLOCK_A]);
    await harness.stop();
  });

  test('a request that fails after an unsubscribe with no renewal is dropped quietly', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A);
    const first = harness.subscribeRequestFor(0, BLOCK_A);
    harness.connection.unsubscribe(BLOCK_A);
    harness.socket(0).reply(first.id, { error: { message: 'rate limited' } });
    expect(
      harness
        .socket(0)
        .requests()
        .filter((r) => r.method === 'programSubscribe'),
    ).toHaveLength(1);
    harness.connection.subscribe(BLOCK_A);

    expect(harness.events.filter((e) => e.type === 'subscribe_failed')).toEqual([]);
    expect(
      harness
        .socket(0)
        .requests()
        .filter((r) => r.method === 'programSubscribe'),
    ).toHaveLength(2);
    await harness.stop();
  });

  test('a key dropped while disconnected is not subscribed again on reconnect', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A, BLOCK_B);
    harness.socket(0).emit({ type: 'close' });
    await flush();
    harness.connection.unsubscribe(BLOCK_A);
    await flush();
    harness.socket(1).emit({ type: 'open' });
    await flush();

    expect(
      harness
        .socket(1)
        .requests()
        .map((r) => r.params[0]),
    ).toEqual([paramsFor(BLOCK_B)[0]]);
    await harness.stop();
  });

  test('after the reply, it unsubscribes the server id and drops later notifications', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A);
    harness.socket(0).reply(harness.subscribeRequestFor(0, BLOCK_A).id, { result: 11 });
    harness.connection.unsubscribe(BLOCK_A);
    harness.notify(0, 11, 9, { data: ['AQID', 'base64'] });

    expect(harness.socket(0).requests().at(-1)).toMatchObject({
      method: 'programUnsubscribe',
      params: [11],
    });
    expect(harness.events.filter((e) => e.type === 'notification')).toHaveLength(0);
    expect(harness.connection.subscribed()).toHaveLength(0);
    await harness.stop();
  });

  test('before the reply, the late reply is unsubscribed at once', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A);
    const request = harness.subscribeRequestFor(0, BLOCK_A);
    harness.connection.unsubscribe(BLOCK_A);
    harness.socket(0).reply(request.id, { result: 11 });

    expect(harness.socket(0).requests().at(-1)).toMatchObject({
      method: 'programUnsubscribe',
      params: [11],
    });
    await harness.stop();
  });

  test('after an unsubscribe, subscribing again is a fresh request with its own id', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A);
    harness.socket(0).reply(harness.subscribeRequestFor(0, BLOCK_A).id, { result: 11 });
    harness.connection.unsubscribe(BLOCK_A);
    harness.connection.subscribe(BLOCK_A);
    const second = harness
      .socket(0)
      .requests()
      .filter((r) => r.method === 'programSubscribe')
      .at(-1);
    harness.socket(0).reply(second?.id ?? -1, { result: 12 });
    harness.notify(0, 11, 3, { data: ['AQID', 'base64'] });
    harness.notify(0, 12, 4, { data: ['AQID', 'base64'] });

    expect(harness.events.filter((e) => e.type === 'notification')).toEqual([
      expect.objectContaining({ key: BLOCK_A, slot: 4n }),
    ]);
    await harness.stop();
  });
});

describe('reconnecting', () => {
  test('a dropped socket is replaced and every wanted key is subscribed again', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A, BLOCK_B);
    harness.socket(0).reply(harness.subscribeRequestFor(0, BLOCK_A).id, { result: 11 });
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
    ).toEqual([paramsFor(BLOCK_A)[0], paramsFor(BLOCK_B)[0]]);
    expect(harness.events.at(-1)).toEqual({ type: 'resubscribed', keys: [BLOCK_A, BLOCK_B] });
    harness.socket(1).reply(harness.subscribeRequestFor(1, BLOCK_B).id, { result: 22 });
    expect(harness.events.at(-1)).toEqual({ type: 'subscribed', key: BLOCK_B });
    await harness.stop();
  });

  test('a key dropped while its subscribe is pending is unsubscribed on reply and never reported', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A, BLOCK_B);
    harness.connection.unsubscribe(BLOCK_B);
    harness.socket(0).reply(harness.subscribeRequestFor(0, BLOCK_A).id, { result: 11 });
    harness.socket(0).reply(harness.subscribeRequestFor(0, BLOCK_B).id, { result: 12 });

    expect(harness.events.filter((e) => e.type === 'subscribed')).toEqual([
      { type: 'subscribed', key: BLOCK_A },
    ]);
    expect(harness.socket(0).requests().at(-1)).toMatchObject({
      method: 'programUnsubscribe',
      params: [12],
    });
    await harness.stop();
  });

  test('a restored connection logs how long it was down and how much it resubscribes', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A, BLOCK_B);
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
    await openWith(harness, BLOCK_A);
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
    await openWith(harness, BLOCK_A);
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
    await openWith(harness, BLOCK_A);

    expect(harness.logLines.some((line) => line.includes('connection restored'))).toBe(false);
    expect(harness.feed).toEqual([]);
    await harness.stop();
  });

  test('old subscription ids mean nothing on the new socket', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A);
    harness.socket(0).reply(harness.subscribeRequestFor(0, BLOCK_A).id, { result: 11 });
    harness.socket(0).emit({ type: 'close' });
    await flush();
    await flush();
    harness.socket(1).emit({ type: 'open' });
    await flush();
    harness.notify(1, 11, 7, { data: ['AQID', 'base64'] });

    expect(harness.events.filter((e) => e.type === 'notification')).toHaveLength(0);
    await harness.stop();
  });

  test('a key added while disconnected waits for the next socket and is sent once', async () => {
    const harness = setup();
    await openWith(harness);
    harness.socket(0).emit({ type: 'close' });
    await flush();
    harness.connection.subscribe(BLOCK_A);
    await flush();
    harness.socket(1).emit({ type: 'open' });
    await flush();

    expect(harness.socket(0).requests()).toHaveLength(0);
    expect(
      harness
        .socket(1)
        .requests()
        .filter((r) => r.method === 'programSubscribe'),
    ).toHaveLength(1);
    await harness.stop();
  });

  test('a closed socket sends no more events', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A);
    const request = harness.subscribeRequestFor(0, BLOCK_A);
    harness.socket(0).emit({ type: 'close' });
    await flush();
    harness.socket(0).reply(request.id, { result: 11 });
    harness.notify(0, 11, 7, { data: ['AQID', 'base64'] });

    expect(harness.events).toEqual([{ type: 'resubscribed', keys: [BLOCK_A] }]);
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

  test('each socket that opens is counted, and one that never opens is not', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A);
    harness.socket(0).emit({ type: 'close' });
    await flush();
    await flush();
    harness.socket(1).emit({ type: 'error', error: new Error('boom') });
    await flush();
    await flush();
    harness.socket(2).emit({ type: 'open' });
    await flush();

    expect(harness.connection.socketsOpened()).toBe(2);
    await harness.stop();
  });

  test('backoff stops growing at 10 seconds', async () => {
    const harness = setup();
    for (let i = 0; i < 6; i += 1) {
      harness.socket(i).emit({ type: 'error', error: new Error('boom') });
      await flush();
      await flush();
    }

    expect(harness.sleepCalls).toEqual([1_000, 2_000, 4_000, 8_000, 10_000, 10_000]);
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

  test('a subscribe whose send failed is sent again when the key is subscribed again', async () => {
    const harness = setup();
    await openWith(harness);
    harness.failNextSend();
    harness.connection.subscribe(BLOCK_A);
    harness.connection.unsubscribe(BLOCK_A);
    harness.connection.subscribe(BLOCK_A);

    expect(harness.socket(0).requests()).toEqual([
      expect.objectContaining({ method: 'programSubscribe', params: paramsFor(BLOCK_A) }),
    ]);
    await harness.stop();
  });

  test('asking again for a key whose send failed sends it; once confirmed, asking again sends nothing', async () => {
    const harness = setup();
    await openWith(harness);
    harness.failNextSend();
    harness.connection.subscribe(BLOCK_A);
    expect(harness.socket(0).requests()).toEqual([]);

    harness.connection.subscribe(BLOCK_A);
    const request = harness.subscribeRequestFor(0, BLOCK_A);
    harness.socket(0).reply(request.id, { result: 11 });
    harness.connection.subscribe(BLOCK_A);

    expect(harness.socket(0).requests()).toHaveLength(1);
    expect(harness.events.at(-1)).toEqual({ type: 'subscribed', key: BLOCK_A });
    await harness.stop();
  });

  test('a failure to send subscriptions on open reconnects', async () => {
    const harness = setup({ failSend: true });
    harness.connection.subscribe(BLOCK_A);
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
      expect.objectContaining({ method: 'programUnsubscribe', params: [-1] }),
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

  const answerHeartbeats = (harness: ReturnType<typeof setup>, index: number): void => {
    for (const r of harness.socket(index).requests()) {
      if (r.method === 'programUnsubscribe' && r.params[0] === -1) {
        harness.socket(index).reply(r.id, { error: { message: 'Invalid params' } });
      }
    }
  };

  test('a subscribe unanswered for 60 seconds replaces a socket that still answers heartbeats', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A, BLOCK_B);
    harness.socket(0).reply(harness.subscribeRequestFor(0, BLOCK_B).id, { result: 12 });
    for (let elapsed = 0; elapsed < 55_000; elapsed += 5_000) {
      harness.advance(5_000);
      await harness.tickWatchdog();
      answerHeartbeats(harness, 0);
    }
    harness.advance(4_999);
    await harness.tickWatchdog();
    await flush();
    expect(harness.sockets).toHaveLength(1);

    harness.advance(1);
    await harness.tickWatchdog();
    await flush();
    expect(harness.sockets).toHaveLength(2);
    harness.socket(1).emit({ type: 'open' });
    await flush();
    expect(harness.events.filter((e) => e.type === 'subscribe_failed')).toHaveLength(0);
    expect(
      harness
        .socket(1)
        .requests()
        .map((r) => r.params[0]),
    ).toEqual(['program-for-7', 'program-for-8']);
    expect(
      harness.logLines.some((l) => l.includes('left a request unanswered for 60 s: subscribe 7')),
    ).toBe(true);
    expect(harness.connection.unansweredRequestDrops()).toBe(1);
    await harness.stop();
  });

  test('a request left unanswered on every socket backs off instead of reconnecting each minute', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A);
    for (let socketIndex = 0; socketIndex < 3; socketIndex++) {
      if (socketIndex > 0) {
        harness.socket(socketIndex).emit({ type: 'open' });
        await flush();
      }
      for (let elapsed = 0; elapsed < 60_000; elapsed += 5_000) {
        harness.advance(5_000);
        await harness.tickWatchdog();
        answerHeartbeats(harness, socketIndex);
      }
      await flush();
    }
    expect(harness.sockets).toHaveLength(4);
    expect(harness.sleepCalls).toEqual([1_000, 2_000, 4_000]);
    expect(harness.connection.unansweredRequestDrops()).toBe(3);
    await harness.stop();
  });

  test('an unsubscribe unanswered for 60 seconds replaces the socket too', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A);
    harness.socket(0).reply(harness.subscribeRequestFor(0, BLOCK_A).id, { result: 11 });
    harness.connection.unsubscribe(BLOCK_A);
    for (let elapsed = 0; elapsed < 60_000; elapsed += 5_000) {
      harness.advance(5_000);
      await harness.tickWatchdog();
      answerHeartbeats(harness, 0);
    }
    await flush();
    expect(harness.sockets).toHaveLength(2);
    await harness.stop();
  });

  test('a heartbeat answered 40 seconds late while notifications flow keeps the socket', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A);
    harness.socket(0).reply(harness.subscribeRequestFor(0, BLOCK_A).id, { result: 11 });
    harness.advance(30_000);
    await harness.tickWatchdog();
    for (let elapsed = 0; elapsed < 40_000; elapsed += 5_000) {
      harness.advance(5_000);
      harness.notify(0, 11, 9, { data: ['AQID', 'base64'] });
      await harness.tickWatchdog();
    }
    answerHeartbeats(harness, 0);
    await flush();
    expect(harness.sockets).toHaveLength(1);
    expect(harness.socket(0).closeCount()).toBe(0);
    await harness.stop();
  });

  test('a socket that streams notifications but answers no heartbeat is replaced after 60 seconds', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A);
    harness.socket(0).reply(harness.subscribeRequestFor(0, BLOCK_A).id, { result: 11 });
    harness.advance(30_000);
    await harness.tickWatchdog();
    for (let elapsed = 0; elapsed < 55_000; elapsed += 5_000) {
      harness.advance(5_000);
      harness.notify(0, 11, 9, { data: ['AQID', 'base64'] });
      await harness.tickWatchdog();
    }
    await flush();
    expect(harness.sockets).toHaveLength(1);
    harness.advance(5_000);
    harness.notify(0, 11, 9, { data: ['AQID', 'base64'] });
    await harness.tickWatchdog();
    await flush();
    expect(harness.sockets).toHaveLength(2);
    await harness.stop();
  });

  test('a failed unsubscribe is counted and logged, a successful one is not', async () => {
    const harness = setup();
    await openWith(harness, BLOCK_A, BLOCK_B);
    harness.socket(0).reply(harness.subscribeRequestFor(0, BLOCK_A).id, { result: 11 });
    harness.socket(0).reply(harness.subscribeRequestFor(0, BLOCK_B).id, { result: 12 });
    harness.connection.unsubscribe(BLOCK_A);
    const first = harness.socket(0).requests().at(-1);
    harness.connection.unsubscribe(BLOCK_B);
    const second = harness.socket(0).requests().at(-1);
    harness.socket(0).reply(first?.id ?? -1, { result: true });
    harness.socket(0).reply(second?.id ?? -1, { error: { message: 'Invalid subscription id' } });

    expect(harness.connection.failedUnsubscribes()).toBe(1);
    expect(harness.logLines.filter((l) => l.includes('program unsubscribe failed'))).toHaveLength(
      1,
    );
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
    await openWith(harness, BLOCK_A);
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
