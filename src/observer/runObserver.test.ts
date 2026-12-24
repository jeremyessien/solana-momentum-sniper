import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { FetchedAccount } from '../curveTracker/curveTracker.js';
import { PUMP_GLOBAL_ADDRESS } from '../curveTracker/decodePumpGlobal.js';
import type { Clock } from '../infrastructure/clock/clock.js';
import { createLogger } from '../infrastructure/logger/logger.js';
import type {
  ConnectPumpPortal,
  PumpPortalListener,
} from '../infrastructure/pumpportal/pumpPortalConnection.js';
import type {
  ConnectRpcSocket,
  RpcSocketListener,
} from '../infrastructure/solana/accountSubscriptionConnection.js';
import { openDatabase } from '../infrastructure/store/openDatabase.js';
import {
  GLOBAL_READ_ATTEMPTS,
  GLOBAL_RETRY_DELAY_MS,
  type ObserverOutcome,
  PUMPPORTAL_SUBSCRIPTIONS,
  runObserver,
  WATCHDOG_INTERVAL_MS,
} from './runObserver.js';

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tests/fixtures');
const readFixture = <T>(name: string): T =>
  JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf-8')) as T;

type CurveFixture = { name: string; mint: string; curveAddress: string; dataBase64: string };
const curves = readFixture<readonly CurveFixture[]>('bonding-curve-accounts.json');

// Deriving a curve address hashes on Node's thread pool, so under load it can finish after the
// fixed number of event-loop turns these tests wait. The fixture addresses were derived on chain,
// and curveTracker.test.ts checks the real derivation against them.
vi.mock('../curveTracker/curveAddress.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../curveTracker/curveAddress.js')>();
  const known = new Map(
    (
      JSON.parse(
        readFileSync(
          path.resolve(
            path.dirname(fileURLToPath(import.meta.url)),
            '../../tests/fixtures/bonding-curve-accounts.json',
          ),
          'utf-8',
        ),
      ) as readonly { mint: string; curveAddress: string }[]
    ).map((f) => [f.mint, f.curveAddress]),
  );
  return {
    ...actual,
    curveAddressOf: (mint: string): Promise<string> =>
      known.has(mint) ? Promise.resolve(known.get(mint) as string) : actual.curveAddressOf(mint),
  };
});
const curve = (name: string): CurveFixture => {
  const found = curves.find((c) => c.name === name);
  if (found === undefined) throw new Error(`missing fixture ${name}`);
  return found;
};
const globalAccount = readFixture<{ dataBase64: string }>('pump-global-account.json');
const feedSamples = readFixture<readonly { kind: string; frame: Record<string, unknown> }[]>(
  'pumpportal-feed-samples.json',
);
const createTemplate = feedSamples.find((s) => s.kind === 'pumpCreate')?.frame ?? {};
const migrationTemplate = feedSamples.find((s) => s.kind === 'pumpMigration')?.frame ?? {};

const createFrameFor = (c: CurveFixture, isMayhemMode?: boolean): string => {
  const { is_mayhem_mode: _, ...withoutFlag } = createTemplate;
  return JSON.stringify({
    ...withoutFlag,
    mint: c.mint,
    bondingCurveKey: c.curveAddress,
    ...(isMayhemMode !== undefined && { is_mayhem_mode: isMayhemMode }),
  });
};

const T0 = Date.UTC(2026, 11, 24);
const DAY_MS = 24 * 60 * 60_000;

const opened: Database.Database[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});

type RpcRequest = { id: number; method: string; params: unknown[] };

const setup = (options: { globalData?: string; failGlobalReads?: number } = {}) => {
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

  const accounts = new Map<string, FetchedAccount>([
    [
      PUMP_GLOBAL_ADDRESS,
      { slot: 100n, dataBase64: options.globalData ?? globalAccount.dataBase64 },
    ],
    ...curves.map((c) => [c.curveAddress, { slot: 100n, dataBase64: c.dataBase64 }] as const),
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
    return new Map(
      addresses.map(
        (a) => [a, { slot: readSlot, dataBase64: accounts.get(a)?.dataBase64 ?? null }] as const,
      ),
    );
  };

  const rpcSockets: { emit: (data: unknown) => void; close: () => void; requests: RpcRequest[] }[] =
    [];
  const subscriptionIdOf = new Map<string, number>();
  let nextSubscriptionId = 1;
  const connectRpc: ConnectRpcSocket = () => {
    const listeners = new Set<RpcSocketListener>();
    const requests: RpcRequest[] = [];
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
        if (request.method === 'accountSubscribe') {
          const id = nextSubscriptionId++;
          subscriptionIdOf.set(String(request.params[0]), id);
          queueMicrotask(() => emit({ jsonrpc: '2.0', id: request.id, result: id }));
        } else if (request.method === 'accountUnsubscribe') {
          order.push('helius unsubscribe');
          queueMicrotask(() => emit({ jsonrpc: '2.0', id: request.id, result: true }));
        }
      },
      close: () => order.push('helius socket closed'),
      on: (listener) => listeners.add(listener),
      off: (listener) => listeners.delete(listener),
    };
  };

  const pumpPortalSockets: {
    emit: (raw: string) => void;
    drop: () => void;
    sent: string[];
  }[] = [];
  const connectPumpPortal: ConnectPumpPortal = () => {
    const listeners = new Set<PumpPortalListener>();
    const sent: string[] = [];
    pumpPortalSockets.push({
      emit: (data) => {
        for (const listener of [...listeners]) listener({ type: 'message', data });
      },
      drop: () => {
        for (const listener of [...listeners]) listener({ type: 'close' });
      },
      sent,
    });
    queueMicrotask(() => {
      for (const listener of [...listeners]) listener({ type: 'open' });
    });
    return {
      send: (data) => sent.push(data),
      close: () => order.push('pumpportal socket closed'),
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
    createInternalId: () => `launch-${++ids}`,
    notify: (text) => notified.push(text),
    signal: controller.signal,
    connectRpc,
    connectPumpPortal,
  }).then((result) => {
    outcome = result;
    return result;
  });

  return {
    db,
    logLines,
    order,
    notified,
    rpcSockets,
    pumpPortalSockets,
    release,
    outcome: () => outcome,
    pendingTimers: () => sleepers.length,
    advance: (ms: number) => {
      nowMs += ms;
    },
    setReadSlot: (slot: bigint) => {
      readSlot = slot;
    },
    frame: (raw: string) => pumpPortalSockets.at(-1)?.emit(raw),
    notify: (c: CurveFixture, slot: number, dataBase64 = c.dataBase64) => {
      const subscription = subscriptionIdOf.get(c.curveAddress);
      rpcSockets.at(-1)?.emit({
        jsonrpc: '2.0',
        method: 'accountNotification',
        params: {
          subscription,
          result: { context: { slot }, value: { data: [dataBase64, 'base64'] } },
        },
      });
    },
    stop: async (): Promise<ObserverOutcome> => {
      controller.abort();
      return running;
    },
    rows: (sql: string) => db.prepare(sql).all(),
    readAddresses: () => readAddresses,
  };
};

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const standard = curve('standard_traded');
const mayhem = curve('mayhem_live');

describe('a normal run', () => {
  test('launches, snapshots, migrations and the session all land in the database', async () => {
    const h = setup();
    await settle();
    expect(h.pumpPortalSockets[0]?.sent).toEqual(PUMPPORTAL_SUBSCRIPTIONS);

    h.frame(createFrameFor(standard));
    h.frame(createFrameFor(mayhem));
    h.frame(JSON.stringify(migrationTemplate));
    h.frame('not json');
    await settle();
    h.advance(400);
    h.notify(standard, 101);
    h.notify(mayhem, 101);
    await settle();
    h.advance(1_000);

    expect(await h.stop()).toEqual({ kind: 'stopped', reason: 'signal' });
    expect(
      h.rows(
        'SELECT mint, internal_id, curve_address, curve_class, end_reason, snapshots_emitted FROM launches ORDER BY id',
      ),
    ).toEqual([
      {
        mint: standard.mint,
        internal_id: 'launch-1',
        curve_address: standard.curveAddress,
        curve_class: 'standard',
        end_reason: 'stopped',
        snapshots_emitted: 2n,
      },
      {
        mint: mayhem.mint,
        internal_id: 'launch-2',
        curve_address: mayhem.curveAddress,
        curve_class: 'mayhem',
        end_reason: 'stopped',
        snapshots_emitted: 2n,
      },
    ]);
    expect(
      h.rows('SELECT launch_id, slot, source FROM curve_snapshots ORDER BY launch_id, slot'),
    ).toEqual([
      { launch_id: 1n, slot: 100n, source: 'initial_read' },
      { launch_id: 1n, slot: 101n, source: 'notification' },
      { launch_id: 2n, slot: 100n, source: 'initial_read' },
      { launch_id: 2n, slot: 101n, source: 'notification' },
    ]);
    expect(h.rows('SELECT mint, signature FROM pump_migrations')).toEqual([
      { mint: migrationTemplate['mint'], signature: migrationTemplate['signature'] },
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
        snapshots_written: 4n,
        snapshots_dropped: 0n,
        snapshots_refused: 0n,
      },
    ]);
    expect(h.rows('SELECT * FROM feed_gaps')).toEqual([]);
  });

  test('shutdown stops new launches first, then tracking, then the Helius socket', async () => {
    const h = setup();
    await settle();
    h.frame(createFrameFor(standard));
    await settle();
    await h.stop();

    expect(h.order).toEqual([
      'pumpportal socket closed',
      'helius unsubscribe',
      'helius socket closed',
    ]);
    expect(h.pendingTimers()).toBe(0);
  });

  test('an account that does not decode is logged once for the coin, with its size', async () => {
    const h = setup();
    await settle();
    h.frame(createFrameFor(standard));
    await settle();
    h.notify(standard, 101, '');
    h.notify(standard, 102, '');
    await settle();
    await h.stop();

    const undecoded = h.logLines.filter((line) => line.includes('curve account did not decode'));
    expect(undecoded).toHaveLength(1);
    expect(undecoded[0]).toContain(`"mint":"${standard.mint}"`);
    expect(undecoded[0]).toContain('"bytes":0');
  });

  test('a snapshot that breaks the reserve invariant is stored and logged once for the coin', async () => {
    const h = setup();
    await settle();
    h.frame(createFrameFor(standard));
    await settle();
    const broken = Buffer.from(standard.dataBase64, 'base64');
    broken[8] = (broken[8] ?? 0) ^ 1;
    h.notify(standard, 101, broken.toString('base64'));
    h.notify(standard, 102, broken.toString('base64'));
    await settle();
    await h.stop();

    expect(h.rows('SELECT count(*) AS n FROM curve_snapshots')).toEqual([{ n: 3n }]);
    expect(h.logLines.filter((line) => line.includes('breaks an invariant'))).toHaveLength(1);
    expect(h.logLines.find((line) => line.includes('"msg":"observer stats"'))).toContain(
      '"invariantViolations":2',
    );
  });
});

describe('Mayhem launches', () => {
  test('a launch flagged Mayhem is counted and never recorded, subscribed or read', async () => {
    const h = setup();
    await settle();
    h.frame(createFrameFor(mayhem, true));
    h.frame(createFrameFor(standard, false));
    await settle();
    await h.release(1_000);
    await h.stop();

    expect(h.rows('SELECT mint FROM launches')).toEqual([{ mint: standard.mint }]);
    const subscribed = h.rpcSockets.flatMap((s) =>
      s.requests.filter((r) => r.method === 'accountSubscribe').map((r) => r.params[0]),
    );
    expect(subscribed).toEqual([standard.curveAddress]);
    expect(h.readAddresses()).not.toContain(mayhem.curveAddress);
    expect(h.logLines.find((line) => line.includes('"msg":"observer stats"'))).toContain(
      '"mayhemSkipped":1',
    );
  });
});

describe('feed gaps', () => {
  test('a Helius drop is recorded when it happens and closed when the socket is back', async () => {
    const h = setup();
    await settle();
    h.frame(createFrameFor(standard));
    await settle();
    h.advance(5_000);
    h.rpcSockets[0]?.close();
    await settle();
    h.advance(1_000);
    h.setReadSlot(200n);
    await h.release(1_000);
    await h.stop();

    expect(h.rows('SELECT feed, dropped_at_ms, restored_at_ms FROM feed_gaps')).toEqual([
      { feed: 'helius', dropped_at_ms: BigInt(T0 + 5_000), restored_at_ms: BigInt(T0 + 6_000) },
    ]);
    expect(h.rows("SELECT count(*) AS n FROM curve_snapshots WHERE source = 'backfill'")).toEqual([
      { n: 1n },
    ]);
  });

  test('a PumpPortal drop is recorded the same way', async () => {
    const h = setup();
    await settle();
    h.advance(3_000);
    h.pumpPortalSockets[0]?.drop();
    await settle();
    h.advance(1_000);
    await h.release(1_000);
    await h.stop();

    expect(h.rows('SELECT feed, dropped_at_ms, restored_at_ms FROM feed_gaps')).toEqual([
      { feed: 'pumpportal', dropped_at_ms: BigInt(T0 + 3_000), restored_at_ms: BigInt(T0 + 4_000) },
    ]);
    expect(h.pumpPortalSockets[1]?.sent).toEqual(PUMPPORTAL_SUBSCRIPTIONS);
  });

  test('a feed down for 2 minutes raises an alarm through notify, and the all-clear follows', async () => {
    const h = setup();
    await settle();
    h.rpcSockets[0]?.close();
    await settle();
    h.advance(2 * 60_000);
    await h.release(WATCHDOG_INTERVAL_MS);
    expect(h.notified).toEqual(['🚨 Helius connection down for 2 min']);

    await h.release(1_000);
    await h.release(WATCHDOG_INTERVAL_MS);
    h.advance(2 * 60_000);
    await h.release(WATCHDOG_INTERVAL_MS);
    await h.stop();

    expect(h.notified).toEqual([
      '🚨 Helius connection down for 2 min',
      '✅ Helius connection is back',
    ]);
  });

  test('each daily summary counts only the Helius calls of its own day', async () => {
    const h = setup();
    await settle();
    h.frame(createFrameFor(standard));
    await settle();
    await h.release(1_000);
    h.advance(DAY_MS);
    await h.release(DAY_MS);
    await settle();
    h.advance(DAY_MS);
    await h.release(DAY_MS);
    await h.stop();

    expect(h.notified).toHaveLength(2);
    expect(h.notified[0]).toContain('MB streamed and 1 call,');
    expect(h.notified[1]).toContain('MB streamed and 0 calls,');
  });

  test('at midnight UTC the day is summarised through notify', async () => {
    const h = setup();
    await settle();
    h.frame(createFrameFor(standard));
    await settle();
    h.notify(standard, 101);
    await settle();
    await h.release(1_000);
    h.advance(DAY_MS);
    await h.release(DAY_MS);
    await h.stop();

    expect(h.notified).toHaveLength(1);
    expect(h.notified[0]).toContain('📊 Daily summary, 2026-12-24T00:00 to 2026-12-25T00:00 UTC');
    expect(h.notified[0]).toContain('Launches: 1 (standard 1)');
    expect(h.notified[0]).toContain('Snapshots: 2 written, 0 dropped, 0 refused');
    expect(h.notified[0]).toContain('MB streamed and 1 call,');
  });

  test('a launch whose first snapshot is still buffered at midnight is counted with its class', async () => {
    const h = setup();
    await settle();
    h.advance(DAY_MS - 500);
    h.frame(createFrameFor(standard));
    await settle();
    h.advance(500);
    await h.release(DAY_MS);
    await h.stop();

    expect(h.notified[0]).toContain('Launches: 1 (standard 1)');
  });

  test('the next summary covers only the next day', async () => {
    const h = setup();
    await settle();
    h.frame(createFrameFor(standard));
    h.frame(createFrameFor(mayhem, true));
    await settle();
    await h.release(1_000);
    h.advance(DAY_MS);
    await h.release(DAY_MS);
    h.advance(DAY_MS);
    await h.release(DAY_MS);
    await h.stop();

    expect(h.notified).toHaveLength(2);
    expect(h.notified[0]).toContain('Mayhem launches skipped: 1\n');
    expect(h.notified[1]).toContain('Mayhem launches skipped: 0\n');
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
    expect(h.pumpPortalSockets).toHaveLength(0);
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
    expect(h.pumpPortalSockets).toHaveLength(0);
  });

  test('a stop signal while waiting to retry the Global read is a clean stop, not a refusal', async () => {
    const h = setup({ failGlobalReads: GLOBAL_READ_ATTEMPTS });
    await settle();

    expect(h.pendingTimers()).toBe(1);
    expect(await h.stop()).toEqual({ kind: 'stopped', reason: 'signal' });
    expect(h.pumpPortalSockets).toHaveLength(0);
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

    expect(h.pumpPortalSockets).toHaveLength(1);
    expect(await h.stop()).toEqual({ kind: 'stopped', reason: 'signal' });
  });
});
