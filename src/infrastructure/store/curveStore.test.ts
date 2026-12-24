import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import { afterEach, describe, expect, test } from 'vitest';
import { decodeBondingCurve } from '../../curveTracker/decodeBondingCurve.js';
import { type BondingCurveState, classifyBondingCurve } from '../../shared/bondingCurveState.js';
import type { CurveSnapshotObserved } from '../../shared/curveTracking.js';
import type { Clock } from '../clock/clock.js';
import { createLogger } from '../logger/logger.js';
import { createCurveStore, FLUSH_INTERVAL_MS, MAX_BATCH_ROWS } from './curveStore.js';
import { openDatabase } from './openDatabase.js';

type CurveFixture = { name: string; mint: string; curveAddress: string; dataBase64: string };

const fixtures = JSON.parse(
  readFileSync(
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../tests/fixtures/bonding-curve-accounts.json',
    ),
    'utf-8',
  ),
) as readonly CurveFixture[];

const stateOf = (fixture: CurveFixture): BondingCurveState => {
  const decoded = decodeBondingCurve(Buffer.from(fixture.dataBase64, 'base64'));
  if (decoded.kind !== 'ok') throw new Error(`fixture ${fixture.name} does not decode`);
  return decoded.value;
};

const fixture = (name: string): CurveFixture => {
  const found = fixtures.find((f) => f.name === name);
  if (found === undefined) throw new Error(`missing fixture ${name}`);
  return found;
};

const snapshotOf = (
  f: CurveFixture,
  slot: bigint,
  overrides: Partial<BondingCurveState> = {},
): CurveSnapshotObserved => ({
  mint: f.mint,
  curveAddress: f.curveAddress,
  slot,
  observedAt: new Date(1_800_000_000_000 + Number(slot)),
  source: 'notification',
  state: { ...stateOf(f), ...overrides },
});

const launchOf = (f: CurveFixture) => ({
  internalId: `id-${f.name}`,
  mint: f.mint,
  creatorWallet: '11111111111111111111111111111111',
  detectedAt: new Date(1_800_000_000_000),
});

const opened: Database.Database[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});

const setup = () => {
  const logLines: string[] = [];
  const logger = createLogger(
    { level: 'info', isDevelopment: false },
    { write: (line: string) => logLines.push(line) },
  );
  const db = openDatabase({ path: ':memory:', logger });
  opened.push(db);
  let nowMs = 1_800_000_000_000;
  const tickWaiters = new Set<() => void>();
  const clock: Clock = {
    now: () => new Date(nowMs),
    monotonicMs: () => nowMs,
    sleep: (ms, options) =>
      new Promise<void>((resolve, reject) => {
        if (ms !== FLUSH_INTERVAL_MS) throw new Error(`unexpected sleep ${ms}`);
        tickWaiters.add(resolve);
        options?.signal?.addEventListener(
          'abort',
          () => {
            tickWaiters.delete(resolve);
            reject(new Error('aborted'));
          },
          { once: true },
        );
      }),
  };
  const store = createCurveStore({ db, clock, logger });
  return {
    db,
    store,
    logLines,
    advance: (ms: number) => {
      nowMs += ms;
    },
    tick: async () => {
      const waiters = [...tickWaiters];
      tickWaiters.clear();
      for (const resolve of waiters) resolve();
      await new Promise((resolve) => setImmediate(resolve));
    },
    count: (table: string): bigint =>
      (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: bigint }).n,
  };
};

const failSnapshotInserts = (db: Database.Database) =>
  db.exec(`CREATE TRIGGER fail_snapshots BEFORE INSERT ON curve_snapshots
           BEGIN SELECT RAISE(ABORT, 'disk on fire'); END`);

describe('sessions', () => {
  test('a session is opened, and closed with its reason and end time', () => {
    const h = setup();
    h.store.startSession();
    h.advance(60_000);
    h.store.endSession('shutdown');

    expect(h.db.prepare('SELECT * FROM sessions').all()).toEqual([
      {
        id: 1n,
        started_at_ms: 1_800_000_000_000n,
        ended_at_ms: 1_800_000_060_000n,
        end_reason: 'shutdown',
      },
    ]);
  });

  test('a session cut short leaves no end time, so analysis can see the gap', () => {
    const h = setup();
    h.store.startSession();

    expect(h.db.prepare('SELECT ended_at_ms FROM sessions').get()).toEqual({ ended_at_ms: null });
  });

  test('writing before a session is started is refused', () => {
    const h = setup();

    expect(() => h.store.recordLaunch(launchOf(fixture('standard_traded')))).toThrow(
      'no session started',
    );
  });

  test('a second session on the same store is refused', () => {
    const h = setup();
    h.store.startSession();

    expect(() => h.store.startSession()).toThrow('already started');
  });

  test('ending the session writes snapshots still in the buffer', () => {
    const h = setup();
    h.store.startSession();
    h.store.recordSnapshot(snapshotOf(fixture('standard_traded'), 1n));
    h.store.endSession('shutdown');

    expect(h.count('curve_snapshots')).toBe(1n);
  });
});

describe('snapshots', () => {
  test('every fixture curve reads back with the exact same reserves', () => {
    const h = setup();
    h.store.startSession();
    for (const f of fixtures) h.store.recordSnapshot(snapshotOf(f, 7n));
    h.store.flush();

    for (const f of fixtures) {
      const state = stateOf(f);
      expect(
        h.db
          .prepare(
            `SELECT slot, source, virtual_token_reserves, virtual_quote_reserves,
                    real_token_reserves, real_quote_reserves, token_total_supply, complete
               FROM curve_snapshots WHERE mint = ?`,
          )
          .get(f.mint),
      ).toEqual({
        slot: 7n,
        source: 'notification',
        virtual_token_reserves: state.virtualTokenReserves,
        virtual_quote_reserves: state.virtualQuoteReserves,
        real_token_reserves: state.realTokenReserves,
        real_quote_reserves: state.realQuoteReserves,
        token_total_supply: state.tokenTotalSupply,
        complete: state.complete ? 1n : 0n,
      });
    }
  });

  test('the largest value a reserve can hold in SQLite survives the round trip', () => {
    const h = setup();
    h.store.startSession();
    const max = 2n ** 63n - 1n;
    h.store.recordSnapshot(snapshotOf(fixture('standard_traded'), 1n, { realQuoteReserves: max }));
    h.store.flush();

    expect(h.db.prepare('SELECT real_quote_reserves AS v FROM curve_snapshots').get()).toEqual({
      v: max,
    });
  });

  test('a reserve beyond 64-bit range is refused and counted, never truncated', () => {
    const h = setup();
    h.store.startSession();
    h.store.recordSnapshot(
      snapshotOf(fixture('standard_traded'), 1n, { virtualTokenReserves: 2n ** 63n }),
    );
    h.store.flush();

    expect(h.count('curve_snapshots')).toBe(0n);
    expect(h.store.stats()).toMatchObject({ snapshotsRefused: 1, buffered: 0 });
  });

  test('the same mint and slot twice is stored once and counted once', () => {
    const h = setup();
    h.store.startSession();
    const f = fixture('standard_traded');
    h.store.recordSnapshot(snapshotOf(f, 5n));
    h.store.flush();
    h.store.recordSnapshot({ ...snapshotOf(f, 5n), source: 'backfill' });
    h.store.recordSnapshot(snapshotOf(f, 6n));
    h.store.flush();

    expect(h.count('curve_snapshots')).toBe(2n);
    expect(h.store.stats()).toMatchObject({
      snapshotsWritten: 2,
      buffered: 0,
      snapshotsDropped: 0,
    });
  });

  test('a full batch is written straight away, without waiting for the timer', () => {
    const h = setup();
    h.store.startSession();
    const f = fixture('standard_traded');
    for (let slot = 1; slot < MAX_BATCH_ROWS; slot += 1) {
      h.store.recordSnapshot(snapshotOf(f, BigInt(slot)));
    }
    expect(h.count('curve_snapshots')).toBe(0n);

    h.store.recordSnapshot(snapshotOf(f, BigInt(MAX_BATCH_ROWS)));

    expect(h.count('curve_snapshots')).toBe(BigInt(MAX_BATCH_ROWS));
    expect(h.store.stats().buffered).toBe(0);
  });

  test('the timer writes what is buffered every second, and once more on shutdown', async () => {
    const h = setup();
    h.store.startSession();
    const f = fixture('standard_traded');
    const controller = new AbortController();
    const running = h.store.start(controller.signal);

    h.store.recordSnapshot(snapshotOf(f, 1n));
    await h.tick();
    expect(h.count('curve_snapshots')).toBe(1n);

    h.store.recordSnapshot(snapshotOf(f, 2n));
    controller.abort();
    await running;
    expect(h.count('curve_snapshots')).toBe(2n);
  });

  test('a failed write is kept and retried on the next flush', () => {
    const h = setup();
    h.store.startSession();
    failSnapshotInserts(h.db);
    h.store.recordSnapshot(snapshotOf(fixture('standard_traded'), 1n));
    h.store.flush();
    expect(h.store.stats()).toMatchObject({ buffered: 1, snapshotsWritten: 0 });

    h.db.exec('DROP TRIGGER fail_snapshots');
    h.store.flush();

    expect(h.count('curve_snapshots')).toBe(1n);
    expect(h.store.stats()).toMatchObject({
      buffered: 0,
      snapshotsWritten: 1,
      snapshotsDropped: 0,
    });
  });

  test('a batch that fails twice is dropped, counted and logged', () => {
    const h = setup();
    h.store.startSession();
    failSnapshotInserts(h.db);
    h.store.recordSnapshot(snapshotOf(fixture('standard_traded'), 1n));
    h.store.recordSnapshot(snapshotOf(fixture('standard_traded'), 2n));
    h.store.flush();
    h.store.flush();

    expect(h.store.stats()).toMatchObject({ buffered: 0, snapshotsDropped: 2 });
    expect(h.logLines.some((line) => line.includes('dropped'))).toBe(true);
  });

  test('a batch that fails is written whole or not at all', () => {
    const h = setup();
    h.store.startSession();
    h.db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON curve_snapshots WHEN NEW.slot = 2
               BEGIN SELECT RAISE(ABORT, 'second row'); END`);
    h.store.recordSnapshot(snapshotOf(fixture('standard_traded'), 1n));
    h.store.recordSnapshot(snapshotOf(fixture('standard_traded'), 2n));
    h.store.flush();

    expect(h.count('curve_snapshots')).toBe(0n);
  });
});

describe('launches', () => {
  test('a launch row gets its curve, class and quote mint from the first snapshot', () => {
    const h = setup();
    h.store.startSession();
    for (const name of ['standard_traded', 'mayhem_live', 'non_sol_quote_live']) {
      const f = fixture(name);
      h.store.recordLaunch(launchOf(f));
      h.store.recordSnapshot(snapshotOf(f, 1n));
    }

    for (const name of ['standard_traded', 'mayhem_live', 'non_sol_quote_live']) {
      const f = fixture(name);
      expect(
        h.db
          .prepare(
            'SELECT internal_id, session_id, curve_address, curve_class, quote_mint FROM launches WHERE mint = ?',
          )
          .get(f.mint),
      ).toEqual({
        internal_id: `id-${name}`,
        session_id: 1n,
        curve_address: f.curveAddress,
        curve_class: classifyBondingCurve(stateOf(f)),
        quote_mint: stateOf(f).quoteMint,
      });
    }
  });

  test('the same launch reported twice keeps the first row', () => {
    const h = setup();
    h.store.startSession();
    const f = fixture('standard_traded');
    h.store.recordLaunch(launchOf(f));
    h.store.recordLaunch({ ...launchOf(f), internalId: 'second' });

    expect(h.db.prepare('SELECT internal_id FROM launches').all()).toEqual([
      { internal_id: 'id-standard_traded' },
    ]);
  });

  test('tracking end fills in the outcome', () => {
    const h = setup();
    h.store.startSession();
    const f = fixture('standard_traded');
    h.store.recordLaunch(launchOf(f));
    h.store.recordTrackingEnded({
      mint: f.mint,
      curveAddress: f.curveAddress,
      reason: 'window_elapsed',
      endedAt: new Date(1_800_001_800_000),
      snapshots: 42,
      decodeFailures: 1,
    });

    expect(
      h.db
        .prepare(
          'SELECT curve_address, ended_at_ms, end_reason, snapshots, decode_failures FROM launches',
        )
        .get(),
    ).toEqual({
      curve_address: f.curveAddress,
      ended_at_ms: 1_800_001_800_000n,
      end_reason: 'window_elapsed',
      snapshots: 42n,
      decode_failures: 1n,
    });
  });
});

describe('migrations and feed gaps', () => {
  test('a migration is stored once even if PumpPortal repeats it', () => {
    const h = setup();
    h.store.startSession();
    const migration = { mint: 'M', signature: 'S', reportedAt: new Date(1_800_000_000_500) };
    h.store.recordMigration(migration);
    h.store.recordMigration(migration);

    expect(h.db.prepare('SELECT mint, signature, reported_at_ms FROM migrations').all()).toEqual([
      { mint: 'M', signature: 'S', reported_at_ms: 1_800_000_000_500n },
    ]);
  });

  test('a feed gap is stored against the current session', () => {
    const h = setup();
    h.store.startSession();
    h.store.recordFeedGap('helius', new Date(1_800_000_001_000), new Date(1_800_000_003_500));

    expect(h.db.prepare('SELECT * FROM feed_gaps').all()).toEqual([
      {
        id: 1n,
        session_id: 1n,
        feed: 'helius',
        dropped_at_ms: 1_800_000_001_000n,
        restored_at_ms: 1_800_000_003_500n,
      },
    ]);
  });
});
