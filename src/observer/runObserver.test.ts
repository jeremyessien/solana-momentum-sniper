import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import type Database from 'better-sqlite3';
import { afterEach, describe, expect, test } from 'vitest';
import {
  BLOCKS_AHEAD,
  BLOCKS_BEHIND,
  creationBlockSubscription,
} from '../curveTracker/creationBlocks.js';
import { CURVE_SLICE } from '../curveTracker/curveAccount.js';
import type { FetchedAccount } from '../curveTracker/curveTracker.js';
import { PUMP_GLOBAL_ADDRESS } from '../curveTracker/decodePumpGlobal.js';
import type { Clock } from '../infrastructure/clock/clock.js';
import { createLogger } from '../infrastructure/logger/logger.js';
import type {
  ConnectRpcSocket,
  RpcSocketListener,
} from '../infrastructure/solana/programSubscriptionConnection.js';
import { openDatabase } from '../infrastructure/store/openDatabase.js';
import {
  GLOBAL_READ_ATTEMPTS,
  GLOBAL_RETRY_DELAY_MS,
  type ObserverOutcome,
  PAUSE_LATE_MS,
  runObserver,
  STATS_INTERVAL_MS,
  subtractSpans,
  WATCHDOG_INTERVAL_MS,
} from './runObserver.js';

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tests/fixtures');
const readFixture = <T>(name: string): T =>
  JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf-8')) as T;

type CurveFixture = { name: string; curveAddress: string; dataBase64: string };
const curves = readFixture<readonly CurveFixture[]>('bonding-curve-accounts.json');
const curve = (name: string): CurveFixture => {
  const found = curves.find((c) => c.name === name);
  if (found === undefined) throw new Error(`missing fixture ${name}`);
  return found;
};
const globalAccount = readFixture<{ dataBase64: string }>('pump-global-account.json');

const T0 = Date.UTC(2026, 11, 24);
const DAY_MS = 24 * 60 * 60_000;
// The slot the chain is at when the observer starts; curves below are created around it.
const NOW_SLOT = 485_416_100n;
const CREATED = 485_416_000n;

// A curve account as the chain holds it, with the creation slot written in.
const accountOf = (
  c: CurveFixture,
  creationSlot: bigint,
  edit?: (data: Buffer) => void,
): Buffer => {
  const data = Buffer.from(c.dataBase64, 'base64');
  data.writeBigUInt64LE(creationSlot, 166);
  edit?.(data);
  return data;
};
const sliceOf = (data: Buffer): string =>
  zstdCompressSync(
    data.subarray(CURVE_SLICE.offset, CURVE_SLICE.offset + CURVE_SLICE.length),
  ).toString('base64');

const opened: Database.Database[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});

type RpcRequest = { id: number; method: string; params: unknown[] };

const setup = (
  options: {
    globalData?: string;
    failGlobalReads?: number;
    refuseBlocks?: boolean;
    power?: { current: 'ac' | 'battery' | 'unknown' };
  } = {},
) => {
  const order: string[] = [];
  const notified: string[] = [];
  const logLines: string[] = [];
  const logger = createLogger(
    { level: 'info', isDevelopment: false },
    { write: (line: string) => logLines.push(line) },
  );
  const db = openDatabase({ path: ':memory:', logger });
  opened.push(db);

  let nowMs = 0;
  let powerReadBefore = false;
  const sleepers: { ms: number; resolve: () => void }[] = [];
  const clock: Clock = {
    now: () => new Date(T0 + nowMs),
    monotonicMs: () => nowMs,
    sleep: (ms, sleepOptions) =>
      new Promise<void>((resolve, reject) => {
        const sleeper = { ms, resolve };
        sleepers.push(sleeper);
        sleepOptions?.signal?.addEventListener(
          'abort',
          () => {
            sleepers.splice(sleepers.indexOf(sleeper), 1);
            reject(new Error('aborted'));
          },
          { once: true },
        );
      }),
  };
  const release = async (ms: number): Promise<void> => {
    for (const sleeper of sleepers.filter((s) => s.ms === ms)) {
      sleepers.splice(sleepers.indexOf(sleeper), 1);
      sleeper.resolve();
    }
    await settle();
  };

  const accounts = new Map<string, string>([
    [PUMP_GLOBAL_ADDRESS, options.globalData ?? globalAccount.dataBase64],
  ]);
  let readSlot = 100n;
  let globalFailuresLeft = options.failGlobalReads ?? 0;
  const readAddresses: string[] = [];
  const fetchAccounts = async (addresses: readonly string[]) => {
    readAddresses.push(...addresses);
    if (addresses.includes(PUMP_GLOBAL_ADDRESS) && globalFailuresLeft > 0) {
      globalFailuresLeft -= 1;
      throw new Error('rpc timed out');
    }
    return new Map<string, FetchedAccount>(
      addresses.map((a) => [a, { slot: readSlot, dataBase64: accounts.get(a) ?? null }] as const),
    );
  };
  let slotReads = 0;
  const fetchSlot = async () => {
    slotReads += 1;
    return NOW_SLOT;
  };

  const rpcSockets: { emit: (data: unknown) => void; close: () => void; requests: RpcRequest[] }[] =
    [];
  // Each socket's own ids, by the params they were asked for.
  let subscriptionIdOf = new Map<string, number>();
  let nextSubscriptionId = 1;
  const connectRpc: ConnectRpcSocket = () => {
    const listeners = new Set<RpcSocketListener>();
    const requests: RpcRequest[] = [];
    subscriptionIdOf = new Map();
    const emitEvent = (event: Parameters<RpcSocketListener>[0]) => {
      for (const listener of [...listeners]) listener(event);
    };
    const emit = (data: unknown) => emitEvent({ type: 'message', data: JSON.stringify(data) });
    rpcSockets.push({ emit, close: () => emitEvent({ type: 'close' }), requests });
    queueMicrotask(() => emitEvent({ type: 'open' }));
    return {
      send: (raw) => {
        const request = JSON.parse(raw) as RpcRequest;
        requests.push(request);
        if (request.method === 'programSubscribe') {
          if (options.refuseBlocks === true) {
            queueMicrotask(() =>
              emit({
                jsonrpc: '2.0',
                id: request.id,
                error: { code: -32602, message: 'too many filters' },
              }),
            );
            return;
          }
          const id = nextSubscriptionId++;
          subscriptionIdOf.set(JSON.stringify(request.params), id);
          queueMicrotask(() => emit({ jsonrpc: '2.0', id: request.id, result: id }));
        }
      },
      close: () => {
        const ended = db
          .prepare('SELECT count(*) AS n FROM launches WHERE end_reason IS NOT NULL')
          .get() as { n: bigint };
        order.push(`helius socket closed with ${ended.n} launches ended`);
      },
      on: (listener) => listeners.add(listener),
      off: (listener) => listeners.delete(listener),
    };
  };

  const controller = new AbortController();
  let ids = 0;
  let outcome: ObserverOutcome | undefined;
  const running = runObserver({
    clock,
    logger,
    db,
    rpcWsUrl: 'wss://example.invalid/',
    fetchAccounts,
    fetchSlot,
    createInternalId: () => `launch-${++ids}`,
    notify: (text) => notified.push(text),
    signal: controller.signal,
    connectRpc,
    ...(options.power === undefined
      ? {}
      : {
          // A real read takes a few milliseconds, so the clock moves before the first one answers.
          readPowerSource: async () => {
            if (!powerReadBefore) nowMs += 40;
            powerReadBefore = true;
            return options.power?.current ?? 'unknown';
          },
        }),
  }).then((result) => {
    order.push('observer stopped');
    outcome = result;
    return result;
  });

  return {
    db,
    logLines,
    order,
    notified,
    rpcSockets,
    release,
    outcome: () => outcome,
    pendingTimers: () => sleepers.length,
    slotReads: () => slotReads,
    advance: (ms: number) => {
      nowMs += ms;
    },
    setReadSlot: (slot: bigint) => {
      readSlot = slot;
    },
    // The chain's copy, which backfill reads.
    holds: (c: CurveFixture, data: Buffer) => accounts.set(c.curveAddress, data.toString('base64')),
    // Sent through the subscription for the curve's own creation block, unless told otherwise.
    notify: (c: CurveFixture, slot: bigint, data: Buffer | string, viaBlock?: bigint) => {
      const creationSlot = typeof data === 'string' ? CREATED : data.readBigUInt64LE(166);
      const subscription = subscriptionIdOf.get(
        JSON.stringify(creationBlockSubscription(viaBlock ?? creationSlot >> 8n)),
      );
      rpcSockets.at(-1)?.emit({
        jsonrpc: '2.0',
        method: 'programNotification',
        params: {
          subscription,
          result: {
            context: { slot: Number(slot) },
            value: {
              pubkey: c.curveAddress,
              account: { data: [typeof data === 'string' ? data : sliceOf(data), 'base64+zstd'] },
            },
          },
        },
      });
    },
    stop: async (): Promise<ObserverOutcome> => {
      controller.abort();
      return running;
    },
    rows: (sql: string) => db.prepare(sql).all(),
    exec: (sql: string) => db.exec(sql),
    wallNowMs: () => T0 + nowMs,
    readAddresses: () => readAddresses,
  };
};

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const curveA = curve('standard_traded');
const curveB = curve('standard_untraded');

describe('a normal run', () => {
  test('it subscribes the creation blocks around the current slot, once each', async () => {
    const h = setup();
    await settle();

    const blocks = (h.rpcSockets[0]?.requests ?? [])
      .filter((r) => r.method === 'programSubscribe')
      .map((r) => JSON.stringify(r.params));
    const current = NOW_SLOT >> 8n;
    const expected: string[] = [];
    for (let b = current - BLOCKS_BEHIND; b <= current + BLOCKS_AHEAD; b += 1n) {
      expected.push(JSON.stringify(creationBlockSubscription(b)));
    }
    expect(blocks.sort()).toEqual(expected.sort());
    expect(h.slotReads()).toBe(1);
    await h.stop();
  });

  test('new curves become launches with their snapshots, and the session is recorded', async () => {
    const h = setup();
    await settle();
    h.advance(400);
    h.notify(curveA, CREATED, accountOf(curveA, CREATED));
    h.notify(curveB, CREATED + 1n, accountOf(curveB, CREATED + 1n));
    h.notify(
      curveA,
      CREATED + 2n,
      accountOf(curveA, CREATED, (d) => d.writeBigUInt64LE(1n, 24)),
    );
    await settle();
    h.advance(1_000);

    expect(await h.stop()).toEqual({ kind: 'stopped', reason: 'signal' });
    expect(
      h.rows(
        `SELECT curve_address, mint, internal_id, detection, creation_slot, curve_class, end_reason,
                snapshots_emitted FROM launches ORDER BY id`,
      ),
    ).toEqual([
      {
        curve_address: curveA.curveAddress,
        mint: null,
        internal_id: 'launch-1',
        detection: 'created',
        creation_slot: CREATED,
        curve_class: 'standard',
        end_reason: 'stopped',
        snapshots_emitted: 2n,
      },
      {
        curve_address: curveB.curveAddress,
        mint: null,
        internal_id: 'launch-2',
        detection: 'created',
        creation_slot: CREATED + 1n,
        curve_class: 'standard',
        end_reason: 'stopped',
        snapshots_emitted: 1n,
      },
    ]);
    expect(
      h.rows(
        'SELECT launch_id, slot, source, real_token_reserves FROM curve_snapshots ORDER BY launch_id, slot',
      ),
    ).toEqual([
      expect.objectContaining({ launch_id: 1n, slot: CREATED, source: 'notification' }),
      { launch_id: 1n, slot: CREATED + 2n, source: 'notification', real_token_reserves: 1n },
      expect.objectContaining({ launch_id: 2n, slot: CREATED + 1n, source: 'notification' }),
    ]);
    expect(
      h.rows(
        'SELECT started_at_ms, ended_at_ms, end_reason, snapshots_written, snapshots_dropped, snapshots_refused FROM sessions',
      ),
    ).toEqual([
      {
        started_at_ms: BigInt(T0),
        ended_at_ms: BigInt(T0 + 1_400),
        end_reason: 'signal',
        snapshots_written: 3n,
        snapshots_dropped: 0n,
        snapshots_refused: 0n,
      },
    ]);
    expect(h.rows('SELECT * FROM feed_gaps')).toEqual([]);
  });

  test('a curve first seen after its creation slot is a late launch, and an older one is ignored', async () => {
    const h = setup();
    await settle();
    h.notify(curveA, CREATED + 100n, accountOf(curveA, CREATED));
    // Older than the watched blocks: it can only come through a block kept for a tracked curve.
    h.notify(curveB, CREATED + 100n, accountOf(curveB, CREATED - 20_000n), CREATED >> 8n);
    await settle();
    await h.stop();

    expect(h.rows('SELECT curve_address, detection FROM launches')).toEqual([
      { curve_address: curveA.curveAddress, detection: 'late' },
    ]);
    expect(h.logLines.find((line) => line.includes('"msg":"observer stats"'))).toContain(
      '"ignored":1',
    );
  });

  test('shutdown ends every tracked curve before the Helius socket closes', async () => {
    const h = setup();
    await settle();
    h.notify(curveA, CREATED, accountOf(curveA, CREATED));
    await settle();
    await h.stop();

    expect(h.order).toEqual(['helius socket closed with 1 launches ended', 'observer stopped']);
    expect(h.rows('SELECT end_reason FROM launches')).toEqual([{ end_reason: 'stopped' }]);
    expect(h.pendingTimers()).toBe(0);
  });

  test('an account that does not decode is logged once for the curve, with its size', async () => {
    const h = setup();
    await settle();
    h.notify(curveA, CREATED, 'AAAA');
    h.notify(curveA, CREATED + 1n, 'AAAA');
    await settle();
    await h.stop();

    const undecoded = h.logLines.filter((line) => line.includes('curve account did not decode'));
    expect(undecoded).toHaveLength(1);
    expect(undecoded[0]).toContain(`"curve":"${curveA.curveAddress}"`);
    expect(undecoded[0]).toContain('"bytes":4');
  });

  test('a snapshot that breaks the reserve invariant is stored and logged once for the curve', async () => {
    const h = setup();
    await settle();
    h.notify(curveA, CREATED, accountOf(curveA, CREATED));
    const broken = accountOf(curveA, CREATED, (d) => {
      d[8] = (d[8] ?? 0) ^ 1;
    });
    h.notify(curveA, CREATED + 1n, broken);
    h.notify(curveA, CREATED + 2n, broken);
    await settle();
    await h.stop();

    expect(h.rows('SELECT count(*) AS n FROM curve_snapshots')).toEqual([{ n: 3n }]);
    expect(h.logLines.filter((line) => line.includes('breaks an invariant'))).toHaveLength(1);
    expect(h.logLines.find((line) => line.includes('"msg":"observer stats"'))).toContain(
      '"invariantViolations":2',
    );
  });

  test('refused block subscriptions are logged, counted and raised through notify', async () => {
    const h = setup({ refuseBlocks: true });
    await settle();
    await h.release(WATCHDOG_INTERVAL_MS);
    await h.stop();

    expect(h.logLines.filter((line) => line.includes('subscription refused'))[0]).toContain(
      '"reason":"too many filters"',
    );
    expect(h.notified[0]).toMatch(/^🚨 Helius refused \d+ more creation block subscriptions/);
    const refused = h.rows(
      "SELECT count(*) AS n, count(confirmed_at_ms) AS confirmed FROM block_gaps WHERE reason = 'refused'",
    );
    expect(refused).toEqual([{ n: expect.any(BigInt), confirmed: 0n }]);
    expect((refused[0] as { n: bigint }).n).toBeGreaterThan(0n);
  });
});

describe('feed gaps', () => {
  test('snapshots the store has to drop raise the data error alarm', async () => {
    const h = setup();
    await settle();
    h.exec(`CREATE TRIGGER fail_snapshots BEFORE INSERT ON curve_snapshots
            BEGIN SELECT RAISE(ABORT, 'disk on fire'); END`);
    h.notify(curveA, CREATED, accountOf(curveA, CREATED));
    await h.release(1_000);
    await h.release(1_000);
    h.advance(WATCHDOG_INTERVAL_MS);
    await h.release(WATCHDOG_INTERVAL_MS);
    await h.stop();

    expect(h.notified.filter((m) => m.includes('data errors'))).toEqual([
      '🚨 1 new data errors: decode failures, broken invariants or failed writes (check the logs)',
    ]);
  });

  test('a gap row that fails to write is logged, counted and alarmed, and the block is still read back', async () => {
    const h = setup();
    await settle();
    h.notify(curveA, CREATED, accountOf(curveA, CREATED));
    await settle();
    h.exec('DROP TABLE block_gaps');
    h.rpcSockets[0]?.close();
    await settle();
    h.advance(1_000);
    h.setReadSlot(CREATED + 300n);
    h.holds(
      curveA,
      accountOf(curveA, CREATED, (d) => d.writeBigUInt64LE(7n, 24)),
    );
    await h.release(1_000);
    await h.release(STATS_INTERVAL_MS);
    h.advance(WATCHDOG_INTERVAL_MS);
    await h.release(WATCHDOG_INTERVAL_MS);
    await h.stop();

    expect(
      h.rows("SELECT slot, real_token_reserves FROM curve_snapshots WHERE source = 'backfill'"),
    ).toEqual([{ slot: CREATED + 300n, real_token_reserves: 7n }]);
    expect(h.logLines.some((line) => line.includes('store write failed'))).toBe(true);
    const stats = h.logLines.filter((line) => line.includes('"msg":"observer stats"')).at(-1);
    expect(stats).toMatch(/"writeFailures":[1-9]/);
    const counts = JSON.parse(stats ?? '{}') as {
      store: { writeFailures: number };
      invariantViolations: number;
    };
    // The faked account also breaks an invariant, so the alarm counts both.
    expect(h.notified.filter((m) => m.includes('data errors'))).toEqual([
      `🚨 ${counts.store.writeFailures + counts.invariantViolations} new data errors: decode failures, broken invariants or failed writes (check the logs)`,
    ]);
  });

  test('a Helius drop is recorded, and tracked curves are read back once their block is subscribed again', async () => {
    const h = setup();
    await settle();
    h.notify(curveA, CREATED, accountOf(curveA, CREATED));
    await settle();
    h.advance(5_000);
    h.rpcSockets[0]?.close();
    await settle();
    h.advance(1_000);
    h.setReadSlot(CREATED + 300n);
    h.holds(
      curveA,
      accountOf(curveA, CREATED, (d) => d.writeBigUInt64LE(7n, 24)),
    );
    await h.release(1_000);
    await h.stop();

    expect(h.rows('SELECT feed, dropped_at_ms, restored_at_ms FROM feed_gaps')).toEqual([
      { feed: 'helius', dropped_at_ms: BigInt(T0 + 5_000), restored_at_ms: BigInt(T0 + 6_000) },
    ]);
    expect(
      h.rows("SELECT slot, real_token_reserves FROM curve_snapshots WHERE source = 'backfill'"),
    ).toEqual([{ slot: CREATED + 300n, real_token_reserves: 7n }]);
    expect(h.readAddresses().filter((a) => a === curveA.curveAddress)).toHaveLength(1);
    // After the reopen, every watched block waited until its subscription was confirmed again.
    // In this harness the socket opens before the slot is read, so the first connect has nothing to
    // resubscribe. Live, the slot can win that race, and the first open then records the blocks too.
    expect(
      h.rows(
        `SELECT reason, opened_at_ms, count(*) AS blocks, count(confirmed_at_ms) AS confirmed
           FROM block_gaps GROUP BY reason, opened_at_ms`,
      ),
    ).toEqual([
      { reason: 'resubscribing', opened_at_ms: BigInt(T0 + 6_000), blocks: 35n, confirmed: 35n },
    ]);
    expect(h.rows('SELECT count(*) AS open FROM block_gaps WHERE confirmed_at_ms IS NULL')).toEqual(
      [{ open: 0n }],
    );
  });

  test('two minutes on battery raises an alarm, and mains power clears it', async () => {
    const power = { current: 'battery' as 'ac' | 'battery' | 'unknown' };
    const h = setup({ power });
    await settle();
    await h.release(WATCHDOG_INTERVAL_MS);
    // The first read answered 40 ms after its tick; the next tick still comes 30 s after the last.
    h.advance(WATCHDOG_INTERVAL_MS - 40);
    await h.release(WATCHDOG_INTERVAL_MS);
    for (let i = 0; i < 3; i++) {
      h.advance(WATCHDOG_INTERVAL_MS);
      await h.release(WATCHDOG_INTERVAL_MS);
    }
    expect(h.notified.filter((m) => m.includes('battery'))).toEqual([
      '🚨 running on battery power for 2 min; recording stops if the machine sleeps',
    ]);

    power.current = 'unknown';
    h.advance(WATCHDOG_INTERVAL_MS);
    await h.release(WATCHDOG_INTERVAL_MS);
    power.current = 'ac';
    h.advance(WATCHDOG_INTERVAL_MS);
    await h.release(WATCHDOG_INTERVAL_MS);
    h.advance(WATCHDOG_INTERVAL_MS);
    await h.release(WATCHDOG_INTERVAL_MS);
    await h.stop();

    // A reading lands a tick after it is asked for: on battery from 0 s, mains is first seen at 210 s.
    expect(h.notified.filter((m) => m.includes('mains'))).toEqual([
      '✅ back on mains power (after 4 min)',
    ]);
  });

  test('a feed down for 2 minutes raises an alarm through notify, and the all-clear follows', async () => {
    const h = setup();
    await settle();
    h.rpcSockets[0]?.close();
    await settle();
    for (let i = 0; i < 4; i++) {
      h.advance(WATCHDOG_INTERVAL_MS);
      await h.release(WATCHDOG_INTERVAL_MS);
    }
    expect(h.notified).toEqual(['🚨 Helius connection down for 2 min']);

    await h.release(1_000);
    for (let i = 0; i < 5; i++) {
      h.advance(WATCHDOG_INTERVAL_MS);
      h.notify(curveA, CREATED, accountOf(curveA, CREATED));
      await h.release(WATCHDOG_INTERVAL_MS);
    }
    await h.stop();

    expect(h.notified).toEqual([
      '🚨 Helius connection down for 2 min',
      // Down at 0 s, back at 120 s, first seen back by the tick at 150 s.
      '✅ Helius connection is back (after 3 min)',
    ]);
  });

  test('a watchdog tick 30 s late records the pause as a closed gap and says so', async () => {
    const h = setup();
    await settle();
    h.advance(WATCHDOG_INTERVAL_MS + PAUSE_LATE_MS - 1);
    await h.release(WATCHDOG_INTERVAL_MS);
    expect(h.notified.filter((m) => m.includes('paused'))).toEqual([]);

    const shortPauseAtMs = h.wallNowMs();
    h.advance(WATCHDOG_INTERVAL_MS + PAUSE_LATE_MS);
    await h.release(WATCHDOG_INTERVAL_MS);
    const pausedAtMs = h.wallNowMs();
    h.advance(62 * 60_000);
    await h.release(WATCHDOG_INTERVAL_MS);
    await h.stop();

    expect(h.notified.filter((m) => m.includes('paused'))).toEqual([
      '⚠️ the observer was paused for 60 s, most likely by the machine sleeping; that stretch is marked as a gap in the data',
      '⚠️ the observer was paused for 62 min, most likely by the machine sleeping; that stretch is marked as a gap in the data',
    ]);
    expect(h.rows('SELECT dropped_at_ms, restored_at_ms FROM feed_gaps ORDER BY id')).toEqual([
      { dropped_at_ms: BigInt(shortPauseAtMs), restored_at_ms: BigInt(pausedAtMs) },
      { dropped_at_ms: BigInt(pausedAtMs), restored_at_ms: BigInt(pausedAtMs + 62 * 60_000) },
    ]);
  });

  test('a pause inside an outage adds no row of its own', async () => {
    const h = setup();
    await settle();
    h.rpcSockets[0]?.close();
    await settle();
    const droppedAtMs = h.wallNowMs();
    h.advance(5 * 60_000);
    await h.release(WATCHDOG_INTERVAL_MS);
    h.advance(1_000);
    await h.release(1_000);
    await settle();
    const restoredAtMs = h.wallNowMs();
    // Once the outage is over, the next pause gets its own row again.
    await h.release(WATCHDOG_INTERVAL_MS);
    const secondPauseAtMs = h.wallNowMs();
    h.advance(3 * 60_000);
    await h.release(WATCHDOG_INTERVAL_MS);
    await h.stop();

    expect(h.notified.filter((m) => m.includes('paused'))).toHaveLength(2);
    expect(h.rows('SELECT dropped_at_ms, restored_at_ms FROM feed_gaps ORDER BY id')).toEqual([
      { dropped_at_ms: BigInt(droppedAtMs), restored_at_ms: BigInt(restoredAtMs) },
      {
        dropped_at_ms: BigInt(secondPauseAtMs),
        restored_at_ms: BigInt(secondPauseAtMs + 3 * 60_000),
      },
    ]);
  });

  test('a socket found dead at the wake gets the pause recorded up to its drop', async () => {
    const h = setup();
    await settle();
    const pausedAtMs = h.wallNowMs();
    h.advance(104_000);
    h.rpcSockets[0]?.close();
    await settle();
    await h.release(WATCHDOG_INTERVAL_MS);
    h.advance(1_000);
    await h.release(1_000);
    await settle();
    await h.stop();

    expect(
      h.rows('SELECT dropped_at_ms, restored_at_ms FROM feed_gaps ORDER BY dropped_at_ms'),
    ).toEqual([
      { dropped_at_ms: BigInt(pausedAtMs), restored_at_ms: BigInt(pausedAtMs + 104_000) },
      {
        dropped_at_ms: BigInt(pausedAtMs + 104_000),
        restored_at_ms: BigInt(pausedAtMs + 105_000),
      },
    ]);
    expect(h.notified.filter((m) => m.includes('paused'))).toEqual([
      '⚠️ the observer was paused for 104 s, most likely by the machine sleeping; that stretch is marked as a gap in the data',
    ]);
  });

  test('after a long pause only the pause is reported, not the quiet it caused', async () => {
    const h = setup();
    await settle();
    h.advance(62 * 60_000);
    await h.release(WATCHDOG_INTERVAL_MS);
    h.advance(WATCHDOG_INTERVAL_MS);
    await h.release(WATCHDOG_INTERVAL_MS);
    await h.stop();

    expect(h.notified).toEqual([
      '⚠️ the observer was paused for 62 min, most likely by the machine sleeping; that stretch is marked as a gap in the data',
    ]);
  });

  test('an outage that closes before the late tick is not written again as the pause', async () => {
    const h = setup();
    await settle();
    h.advance(10_000);
    h.rpcSockets[0]?.close();
    await settle();
    h.advance(5 * 60_000);
    await h.release(1_000);
    await settle();
    await h.release(WATCHDOG_INTERVAL_MS);
    await h.stop();

    expect(
      h.rows('SELECT dropped_at_ms, restored_at_ms FROM feed_gaps ORDER BY dropped_at_ms'),
    ).toEqual([
      { dropped_at_ms: BigInt(T0), restored_at_ms: BigInt(T0 + 10_000) },
      { dropped_at_ms: BigInt(T0 + 10_000), restored_at_ms: BigInt(T0 + 310_000) },
    ]);
  });

  test('a socket found dead after the late tick, with nothing heard since, was down from the wake', async () => {
    const h = setup();
    await settle();
    h.advance(104_000);
    await h.release(WATCHDOG_INTERVAL_MS);
    h.advance(15_000);
    h.rpcSockets[0]?.close();
    await settle();
    h.advance(1_000);
    await h.release(1_000);
    await settle();
    await h.stop();

    expect(
      h.rows('SELECT dropped_at_ms, restored_at_ms FROM feed_gaps ORDER BY dropped_at_ms'),
    ).toEqual([
      { dropped_at_ms: BigInt(T0), restored_at_ms: BigInt(T0 + 104_000) },
      { dropped_at_ms: BigInt(T0 + 104_000), restored_at_ms: BigInt(T0 + 120_000) },
    ]);
  });

  test('only the first drop after a wake is moved back to it', async () => {
    const h = setup();
    await settle();
    h.advance(104_000);
    await h.release(WATCHDOG_INTERVAL_MS);
    h.advance(2_000);
    h.rpcSockets[0]?.close();
    await settle();
    h.advance(1_000);
    await h.release(1_000);
    await settle();
    h.advance(5_000);
    h.rpcSockets[1]?.close();
    await settle();
    await h.stop();

    expect(
      h.rows('SELECT dropped_at_ms, restored_at_ms FROM feed_gaps ORDER BY dropped_at_ms'),
    ).toEqual([
      { dropped_at_ms: BigInt(T0), restored_at_ms: BigInt(T0 + 104_000) },
      { dropped_at_ms: BigInt(T0 + 104_000), restored_at_ms: BigInt(T0 + 107_000) },
      { dropped_at_ms: BigInt(T0 + 112_000), restored_at_ms: null },
    ]);
  });

  test('a drop well after the wake starts when it happened, even with nothing heard since', async () => {
    const h = setup();
    await settle();
    h.advance(104_000);
    await h.release(WATCHDOG_INTERVAL_MS);
    h.advance(PAUSE_LATE_MS);
    h.rpcSockets[0]?.close();
    await settle();
    await h.stop();

    expect(h.rows('SELECT dropped_at_ms FROM feed_gaps ORDER BY dropped_at_ms')).toEqual([
      { dropped_at_ms: BigInt(T0) },
      { dropped_at_ms: BigInt(T0 + 104_000 + PAUSE_LATE_MS) },
    ]);
  });

  test('a pause that an outage covers to within a second gets no sliver of a row', async () => {
    const h = setup();
    await settle();
    h.advance(500);
    h.rpcSockets[0]?.close();
    await settle();
    h.advance(5 * 60_000);
    await h.release(WATCHDOG_INTERVAL_MS);
    await h.stop();

    expect(h.rows('SELECT dropped_at_ms FROM feed_gaps')).toEqual([
      { dropped_at_ms: BigInt(T0 + 500) },
    ]);
  });

  test('a drop after the wake, once the feed was heard again, starts when it happened', async () => {
    const h = setup();
    await settle();
    h.advance(104_000);
    await h.release(WATCHDOG_INTERVAL_MS);
    h.advance(5_000);
    h.notify(curveA, CREATED, accountOf(curveA, CREATED));
    h.advance(10_000);
    h.rpcSockets[0]?.close();
    await settle();
    await h.stop();

    expect(h.rows('SELECT dropped_at_ms FROM feed_gaps ORDER BY dropped_at_ms')).toEqual([
      { dropped_at_ms: BigInt(T0) },
      { dropped_at_ms: BigInt(T0 + 119_000) },
    ]);
  });

  test('a feed that drops each time soon after it opens still raises the down alarm', async () => {
    const h = setup();
    await settle();
    for (const backoffMs of [1_000, 2_000, 4_000, 8_000, ...Array<number>(13).fill(10_000)]) {
      h.rpcSockets.at(-1)?.close();
      await settle();
      h.advance(backoffMs);
      await h.release(backoffMs);
      await settle();
    }
    h.rpcSockets.at(-1)?.close();
    await settle();
    await h.release(WATCHDOG_INTERVAL_MS);
    await h.stop();

    expect(h.notified.filter((m) => m.includes('connection down'))).toEqual([
      '🚨 Helius connection down for 2 min',
    ]);
  });

  // Each check falls as the feed drops, so it sees how long the outage is counted as running.
  const flapping = async (upMs: number, backoffs: number[]) => {
    const h = setup();
    await settle();
    for (const backoffMs of backoffs) {
      h.rpcSockets.at(-1)?.close();
      await settle();
      await h.release(WATCHDOG_INTERVAL_MS);
      h.advance(backoffMs);
      await h.release(backoffMs);
      await settle();
      h.advance(upMs);
    }
    h.rpcSockets.at(-1)?.close();
    await settle();
    await h.release(WATCHDOG_INTERVAL_MS);
    await h.stop();
    return h.notified.filter((m) => m.includes('connection down'));
  };

  test('a feed up for just under 30 s each time is one outage', async () => {
    expect(await flapping(29_999, [1_000, 2_000, 4_000, 8_000, 10_000])).toEqual([
      '🚨 Helius connection down for 2 min',
    ]);
  });

  test('a feed that stays up 30 s starts a new outage when it drops again', async () => {
    // Up 30 s counts as stable, so the backoff starts again at 1 s each time.
    expect(await flapping(30_000, [1_000, 1_000, 1_000, 1_000, 1_000])).toEqual([]);
  });

  test('each daily summary counts only the Helius calls of its own day', async () => {
    const h = setup();
    await settle();
    await h.release(1_000);
    h.advance(DAY_MS);
    await h.release(DAY_MS);
    await settle();
    h.advance(DAY_MS);
    await h.release(DAY_MS);
    await h.stop();

    expect(h.notified).toHaveLength(2);
    // The first day has the Global read, the slot read and the socket opened at start.
    expect(h.notified[0]).toContain('MB streamed and 3 calls or connections,');
    expect(h.notified[1]).toContain('MB streamed and 0 calls or connections,');
  });

  test('at midnight UTC the day is summarised through notify', async () => {
    const h = setup();
    await settle();
    h.notify(curveA, CREATED, accountOf(curveA, CREATED));
    h.notify(curveB, CREATED + 9n, accountOf(curveB, CREATED));
    await settle();
    await h.release(1_000);
    h.advance(DAY_MS);
    await h.release(DAY_MS);
    await h.stop();

    expect(h.notified).toHaveLength(1);
    expect(h.notified[0]).toContain('📊 Daily summary, 2026-12-24T00:00 to 2026-12-25T00:00 UTC');
    expect(h.notified[0]).toContain('Launches: 2 (created 1, late 1)');
    expect(h.notified[0]).toContain('Snapshots: 2 written, 0 dropped, 0 refused');
    expect(h.notified[0]).toContain('MB streamed and 3 calls or connections,');
  });

  test('a summary that cannot be counted is reported, and the observer keeps running', async () => {
    const h = setup();
    await settle();
    h.exec('DROP TABLE feed_gaps');
    h.advance(DAY_MS);
    await h.release(DAY_MS);
    h.notify(curveA, CREATED, accountOf(curveA, CREATED));
    await settle();
    const outcome = await h.stop();

    expect(h.notified).toEqual(['⚠️ the daily summary could not be counted (check the logs)']);
    expect(outcome).toEqual({ kind: 'stopped', reason: 'signal' });
    expect(h.rows('SELECT count(*) AS n FROM curve_snapshots')).toEqual([{ n: 1n }]);
  });

  test('a normal shutdown writes nothing after the session ends', async () => {
    const h = setup();
    await settle();
    h.notify(curveA, CREATED, accountOf(curveA, CREATED));
    h.rpcSockets[0]?.close();
    await settle();
    await h.stop();

    expect(h.logLines.some((l) => l.includes('write after the session ended'))).toBe(false);
    expect(h.rows('SELECT end_reason FROM launches')).toEqual([{ end_reason: 'stopped' }]);
  });

  test('each attempt at the startup Global read counts as a call', async () => {
    const h = setup({ failGlobalReads: 2 });
    await settle();
    await h.release(GLOBAL_RETRY_DELAY_MS);
    await settle();
    await h.release(GLOBAL_RETRY_DELAY_MS);
    await settle();
    await h.release(1_000);
    h.advance(DAY_MS);
    await h.release(DAY_MS);
    await h.stop();

    expect(h.notified[0]).toContain('MB streamed and 5 calls or connections,');
  });

  test('the next summary covers only the next day', async () => {
    const h = setup();
    await settle();
    h.notify(curveA, CREATED, accountOf(curveA, CREATED));
    await settle();
    await h.release(1_000);
    h.advance(DAY_MS);
    await h.release(DAY_MS);
    h.advance(DAY_MS);
    await h.release(DAY_MS);
    await h.stop();

    expect(h.notified).toHaveLength(2);
    expect(h.notified[0]).toContain('Launches: 1 (created 1)');
    expect(h.notified[1]).toContain('2026-12-25T00:00 to 2026-12-26T00:00 UTC');
    expect(h.notified[1]).toContain('Launches: 0\n');
    expect(h.notified[1]).toContain('Snapshots: 0 written');
  });

  test('a feed still down at shutdown leaves its gap open', async () => {
    const h = setup();
    await settle();
    h.advance(2_000);
    h.rpcSockets[0]?.close();
    await settle();
    await h.stop();

    expect(h.rows('SELECT feed, dropped_at_ms, restored_at_ms FROM feed_gaps')).toEqual([
      { feed: 'helius', dropped_at_ms: BigInt(T0 + 2_000), restored_at_ms: null },
    ]);
  });
});

describe('refusing to start', () => {
  test('changed launch constants stop it before anything connects', async () => {
    const changed = Buffer.from(globalAccount.dataBase64, 'base64');
    changed[89] = (changed[89] ?? 0) ^ 1;
    const h = setup({ globalData: changed.toString('base64') });
    const outcome = await h.stop();

    expect(outcome.kind).toBe('refused_to_start');
    expect(outcome.kind === 'refused_to_start' && outcome.reason).toContain(
      'launch constants changed: initialRealTokenReserves',
    );
    expect(h.rpcSockets).toHaveLength(0);
    expect(h.rows('SELECT * FROM sessions')).toEqual([]);
  });

  test(`a Global read that fails ${GLOBAL_READ_ATTEMPTS} times refuses to start`, async () => {
    const h = setup({ failGlobalReads: GLOBAL_READ_ATTEMPTS });
    for (let i = 1; i < GLOBAL_READ_ATTEMPTS; i += 1) {
      await settle();
      await h.release(GLOBAL_RETRY_DELAY_MS);
    }
    await settle();

    expect(h.outcome()).toEqual({
      kind: 'refused_to_start',
      reason: 'could not read the Global account: rpc timed out',
    });
    expect(h.rpcSockets).toHaveLength(0);
  });

  test('a stop signal while waiting to retry the Global read is a clean stop, not a refusal', async () => {
    const h = setup({ failGlobalReads: GLOBAL_READ_ATTEMPTS });
    await settle();

    expect(h.pendingTimers()).toBe(1);
    expect(await h.stop()).toEqual({ kind: 'stopped', reason: 'signal' });
    expect(h.rpcSockets).toHaveLength(0);
  });

  test('a Global read that fails because it was cut short by a stop is a clean stop', async () => {
    const h = setup({ failGlobalReads: GLOBAL_READ_ATTEMPTS });

    expect(await h.stop()).toEqual({ kind: 'stopped', reason: 'signal' });
  });

  test('a Global read that fails and then works starts normally', async () => {
    const h = setup({ failGlobalReads: GLOBAL_READ_ATTEMPTS - 1 });
    for (let i = 1; i < GLOBAL_READ_ATTEMPTS; i += 1) {
      await settle();
      await h.release(GLOBAL_RETRY_DELAY_MS);
    }
    await settle();

    expect(h.rpcSockets).toHaveLength(1);
    expect(await h.stop()).toEqual({ kind: 'stopped', reason: 'signal' });
  });
});

describe('subtracting spans', () => {
  test('cuts leave the parts outside them, and a reversed cut leaves the span whole', () => {
    const span = { fromMs: 0, toMs: 10_000 };
    expect(subtractSpans(span, [{ fromMs: 3_000, toMs: 6_000 }])).toEqual([
      { fromMs: 0, toMs: 3_000 },
      { fromMs: 6_000, toMs: 10_000 },
    ]);
    expect(subtractSpans(span, [{ fromMs: 6_000, toMs: 3_000 }])).toEqual([span]);
    expect(subtractSpans(span, [{ fromMs: 500, toMs: Infinity }])).toEqual([]);
  });
});
