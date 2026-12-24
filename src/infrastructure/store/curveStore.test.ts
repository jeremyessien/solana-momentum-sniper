import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import { afterEach, describe, expect, test } from 'vitest';
import { decodeBondingCurve } from '../../curveTracker/decodeBondingCurve.js';
import { type BondingCurveState, classifyBondingCurve } from '../../shared/bondingCurveState.js';
import type { CurveSnapshotObserved, CurveTrackingEnded } from '../../shared/curveTracking.js';
import type { LaunchDetected } from '../../shared/launchDetected.js';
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

const fixture = (name: string): CurveFixture => {
  const found = fixtures.find((f) => f.name === name);
  if (found === undefined) throw new Error(`missing fixture ${name}`);
  return found;
};

const stateOf = (f: CurveFixture): BondingCurveState => {
  const decoded = decodeBondingCurve(Buffer.from(f.dataBase64, 'base64'));
  if (decoded.kind !== 'ok') throw new Error(`fixture ${f.name} does not decode`);
  return decoded.value;
};

const T0 = 1_800_000_000_000;
const I64_MAX = 2n ** 63n - 1n;

const snapshotOf = (
  f: CurveFixture,
  slot: bigint,
  overrides: Partial<CurveSnapshotObserved> = {},
  state: Partial<BondingCurveState> = {},
): CurveSnapshotObserved => ({
  curveAddress: f.curveAddress,
  slot,
  observedAt: new Date(T0 + 400),
  source: 'notification',
  state: { ...stateOf(f), ...state },
  ...overrides,
});

const launchOf = (f: CurveFixture): LaunchDetected => ({
  internalId: `id-${f.name}`,
  curveAddress: f.curveAddress,
  creatorWallet: '11111111111111111111111111111111',
  creationSlot: 485_000_000n,
  detectedAt: new Date(T0),
  detection: 'created',
});

const endedOf = (f: CurveFixture): CurveTrackingEnded => ({
  curveAddress: f.curveAddress,
  reason: 'window_elapsed',
  endedAt: new Date(T0 + 1_800_000),
  snapshots: 42,
  decodeFailures: 1,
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
  let nowMs = T0;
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
    restart: () => createCurveStore({ db, clock, logger }),
    logLines,
    tracked: (name: string): CurveFixture => {
      const f = fixture(name);
      store.recordLaunch(launchOf(f));
      return f;
    },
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
    launchRow: (curveAddress: string) =>
      db.prepare('SELECT * FROM launches WHERE curve_address = ?').get(curveAddress),
  };
};

const started = () => {
  const h = setup();
  h.store.startSession();
  return h;
};

const failInserts = (db: Database.Database) =>
  db.exec(`CREATE TRIGGER fail_inserts BEFORE INSERT ON curve_snapshots
           BEGIN SELECT RAISE(ABORT, 'disk on fire'); END`);
const recoverInserts = (db: Database.Database) => db.exec('DROP TRIGGER fail_inserts');

describe('sessions', () => {
  test('a session closes with its reason, end time and what it wrote and refused', () => {
    const h = started();
    h.store.recordSnapshot(snapshotOf(h.tracked('standard_traded'), 1n));
    h.store.recordSnapshot(snapshotOf(fixture('mayhem_live'), 1n));
    h.advance(60_000);
    h.store.endSession('shutdown');

    expect(h.db.prepare('SELECT * FROM sessions').all()).toEqual([
      {
        id: 1n,
        started_at_ms: BigInt(T0),
        ended_at_ms: BigInt(T0 + 60_000),
        end_reason: 'shutdown',
        snapshots_written: 1n,
        snapshots_dropped: 0n,
        snapshots_refused: 1n,
      },
    ]);
  });

  test('a session cut short leaves no end time, so analysis can see the gap', () => {
    const h = started();

    expect(h.db.prepare('SELECT ended_at_ms FROM sessions').get()).toEqual({ ended_at_ms: null });
  });

  test('a restart closes a session a crash left open, at its last snapshot, and stops its launches', () => {
    const h = started();
    const traded = h.tracked('standard_traded');
    const mayhem = h.tracked('mayhem_live');
    h.store.recordSnapshot(snapshotOf(traded, 1n, { observedAt: new Date(T0 + 400) }));
    h.store.recordSnapshot(snapshotOf(traded, 2n, { observedAt: new Date(T0 + 900) }));
    h.store.recordTrackingEnded(endedOf(mayhem));
    h.store.flush();
    h.advance(60_000);

    const next = h.restart();
    expect(next.startSession()).toEqual({ sessions: 1, launches: 1 });
    expect(h.db.prepare('SELECT id, ended_at_ms, end_reason FROM sessions').all()).toEqual([
      { id: 1n, ended_at_ms: BigInt(T0 + 900), end_reason: 'crashed' },
      { id: 2n, ended_at_ms: null, end_reason: null },
    ]);
    expect(h.launchRow(traded.curveAddress)).toMatchObject({
      ended_at_ms: BigInt(T0 + 900),
      end_reason: 'stopped',
    });
    expect(h.launchRow(mayhem.curveAddress)).toMatchObject({
      ended_at_ms: BigInt(T0 + 1_800_000),
      end_reason: 'window_elapsed',
    });
  });

  test('two sessions left open, as before this close existed, each end at their own last snapshot', () => {
    const h = started();
    const traded = h.tracked('standard_traded');
    h.store.recordSnapshot(snapshotOf(traded, 1n, { observedAt: new Date(T0 + 400) }));
    h.store.recordSnapshot(snapshotOf(traded, 2n, { observedAt: new Date(T0 + 20_000) }));
    h.store.flush();
    h.db.prepare('INSERT INTO sessions (started_at_ms) VALUES (?)').run(T0 + 10_000);
    h.advance(30_000);

    const next = h.restart();
    expect(next.startSession()).toEqual({ sessions: 2, launches: 1 });
    expect(h.db.prepare('SELECT id, ended_at_ms, end_reason FROM sessions').all()).toEqual([
      { id: 1n, ended_at_ms: BigInt(T0 + 400), end_reason: 'crashed' },
      { id: 2n, ended_at_ms: BigInt(T0 + 20_000), end_reason: 'crashed' },
      { id: 3n, ended_at_ms: null, end_reason: null },
    ]);
  });

  test('after a clock step back, a crashed session ends before the new session starts', () => {
    const h = started();
    const traded = h.tracked('standard_traded');
    h.store.recordSnapshot(snapshotOf(traded, 1n, { observedAt: new Date(T0 + 400) }));
    h.store.recordSnapshot(snapshotOf(traded, 2n, { observedAt: new Date(T0 + 10_000) }));
    h.store.flush();
    h.advance(5_000);

    h.restart().startSession();
    expect(h.db.prepare('SELECT id, started_at_ms, ended_at_ms FROM sessions').all()).toEqual([
      { id: 1n, started_at_ms: BigInt(T0), ended_at_ms: BigInt(T0 + 400) },
      { id: 2n, started_at_ms: BigInt(T0 + 5_000), ended_at_ms: null },
    ]);
  });

  test('a session that observed nothing before it crashed ends at its start', () => {
    const h = started();
    h.advance(5_000);
    const next = h.restart();
    expect(next.startSession()).toEqual({ sessions: 1, launches: 0 });
    expect(h.db.prepare('SELECT ended_at_ms FROM sessions WHERE id = 1').get()).toEqual({
      ended_at_ms: BigInt(T0),
    });
  });

  test('a cleanly ended session is left as it was', () => {
    const h = started();
    h.advance(1_000);
    h.store.endSession('shutdown');
    const next = h.restart();
    expect(next.startSession()).toEqual({ sessions: 0, launches: 0 });
    expect(h.db.prepare('SELECT end_reason FROM sessions WHERE id = 1').get()).toEqual({
      end_reason: 'shutdown',
    });
  });

  test('writing before a session is started is refused, by every write', () => {
    const h = setup();
    const f = fixture('standard_traded');
    const writes = [
      () => h.store.recordLaunch(launchOf(f)),
      () => h.store.recordTrackingEnded(endedOf(f)),
      () => h.store.recordFeedDropped('helius', new Date(T0)),
      () => h.store.recordFeedRestored('helius', new Date(T0)),
      () => h.store.recordFeedPaused('helius', new Date(T0), new Date(T0 + 1_000)),
      () => h.store.recordBlocksWaiting([1n], 'refused', new Date(T0)),
      () => h.store.recordBlockConfirmed(1n, new Date(T0)),
    ];
    for (const write of writes) expect(write).toThrow('no session started');
  });

  test('after the session ends, nothing more is written, and each late write is counted', () => {
    const h = started();
    const f = h.tracked('standard_traded');
    h.store.endSession('shutdown');
    h.store.recordSnapshot(snapshotOf(f, 1n));
    h.store.flush();
    h.store.recordLaunch(launchOf(fixture('mayhem_live')));
    h.store.recordTrackingEnded(endedOf(f));
    h.store.recordFeedDropped('helius', new Date(T0));
    h.store.recordFeedPaused('helius', new Date(T0), new Date(T0 + 1_000));
    h.store.recordBlocksWaiting([1n], 'refused', new Date(T0));
    h.store.recordBlockConfirmed(1n, new Date(T0));
    h.store.recordFeedRestored('helius', new Date(T0));

    expect(h.store.stats()).toMatchObject({ writesAfterEnd: 8, buffered: 0 });
    expect(h.count('curve_snapshots')).toBe(0n);
    expect(h.count('launches')).toBe(1n);
    expect(h.launchRow(f.curveAddress)).toMatchObject({ ended_at_ms: null });
    expect(h.count('feed_gaps')).toBe(0n);
    expect(h.count('block_gaps')).toBe(0n);
    expect(h.logLines.filter((l) => l.includes('write after the session ended'))).toHaveLength(1);
  });

  test('a gap row that fails to write is logged and counted, not thrown', () => {
    const h = started();
    h.db.exec('DROP TABLE feed_gaps');
    h.store.recordFeedDropped('helius', new Date(T0));
    h.store.recordFeedRestored('helius', new Date(T0));
    h.store.recordFeedPaused('helius', new Date(T0), new Date(T0 + 1_000));
    h.db.exec('DROP TABLE block_gaps');
    h.store.recordBlocksWaiting([1n], 'refused', new Date(T0));
    h.store.recordBlockConfirmed(1n, new Date(T0));

    expect(h.store.stats().writeFailures).toBe(5);
  });

  test('a second session on the same store is refused', () => {
    const h = started();

    expect(() => h.store.startSession()).toThrow('already started');
  });

  test('ending the session writes snapshots still in the buffer', () => {
    const h = started();
    h.store.recordSnapshot(snapshotOf(h.tracked('standard_traded'), 1n));
    h.store.endSession('shutdown');

    expect(h.count('curve_snapshots')).toBe(1n);
  });

  test('ending the session retries a failing write once more, then records the loss', () => {
    const h = started();
    const f = h.tracked('standard_traded');
    failInserts(h.db);
    h.store.recordSnapshot(snapshotOf(f, 1n));
    h.store.endSession('shutdown');

    expect(h.db.prepare('SELECT snapshots_dropped FROM sessions').get()).toEqual({
      snapshots_dropped: 1n,
    });
    expect(h.store.stats().buffered).toBe(0);
  });
});

describe('snapshots', () => {
  const sources = ['notification', 'backfill'] as const;

  test('every fixture curve reads back with the exact same values and source', () => {
    const h = started();
    fixtures.forEach((f, index) => {
      h.store.recordLaunch(launchOf(f));
      h.store.recordSnapshot(
        snapshotOf(f, 7n, {
          source: sources[index % 2] ?? 'notification',
          observedAt: new Date(T0 + index),
        }),
      );
    });
    h.store.flush();

    fixtures.forEach((f, index) => {
      const state = stateOf(f);
      expect(
        h.db
          .prepare(
            `SELECT s.slot, s.observed_at_ms, s.source, s.virtual_token_reserves,
                    s.virtual_quote_reserves, s.real_token_reserves, s.real_quote_reserves,
                    s.token_total_supply, s.complete
               FROM curve_snapshots s JOIN launches l ON l.id = s.launch_id WHERE l.curve_address = ?`,
          )
          .get(f.curveAddress),
      ).toEqual({
        slot: 7n,
        observed_at_ms: BigInt(T0 + index),
        source: sources[index % 2],
        virtual_token_reserves: state.virtualTokenReserves,
        virtual_quote_reserves: state.virtualQuoteReserves,
        real_token_reserves: state.realTokenReserves,
        real_quote_reserves: state.realQuoteReserves,
        token_total_supply: state.tokenTotalSupply,
        complete: state.complete ? 1n : 0n,
      });
    });
  });

  test('the largest value SQLite can hold survives the round trip in every column', () => {
    const h = started();
    const f = h.tracked('standard_traded');
    h.store.recordSnapshot(
      snapshotOf(
        f,
        I64_MAX,
        {},
        {
          virtualTokenReserves: I64_MAX,
          virtualQuoteReserves: I64_MAX,
          realTokenReserves: I64_MAX,
          realQuoteReserves: I64_MAX,
          tokenTotalSupply: I64_MAX,
        },
      ),
    );
    h.store.flush();

    expect(
      h.db
        .prepare(
          `SELECT slot, virtual_token_reserves, virtual_quote_reserves, real_token_reserves,
                  real_quote_reserves, token_total_supply FROM curve_snapshots`,
        )
        .raw()
        .get(),
    ).toEqual([I64_MAX, I64_MAX, I64_MAX, I64_MAX, I64_MAX, I64_MAX]);
  });

  const unstorable: readonly [
    string,
    Partial<CurveSnapshotObserved>,
    Partial<BondingCurveState>,
  ][] = [
    ['a slot', { slot: I64_MAX + 1n }, {}],
    ['virtual token reserves', {}, { virtualTokenReserves: I64_MAX + 1n }],
    ['virtual quote reserves', {}, { virtualQuoteReserves: I64_MAX + 1n }],
    ['real token reserves', {}, { realTokenReserves: I64_MAX + 1n }],
    ['real quote reserves', {}, { realQuoteReserves: I64_MAX + 1n }],
    ['token total supply', {}, { tokenTotalSupply: I64_MAX + 1n }],
    ['a negative reserve', {}, { realTokenReserves: -1n }],
    ['an invalid time', { observedAt: new Date(Number.NaN) }, {}],
  ];

  test.each(
    unstorable,
  )('%s that cannot be stored is refused, and good rows still go in', (_, overrides, state) => {
    const h = started();
    const f = h.tracked('standard_traded');
    h.store.recordSnapshot(snapshotOf(f, 1n));
    h.store.recordSnapshot(snapshotOf(f, 2n, overrides, state));
    h.store.recordSnapshot(snapshotOf(f, 3n));
    h.store.flush();

    expect(h.count('curve_snapshots')).toBe(2n);
    expect(h.store.stats()).toMatchObject({
      snapshotsRefused: 1,
      snapshotsWritten: 2,
      snapshotsDropped: 0,
    });
  });

  test('a snapshot for a curve with no launch row is refused and counted', () => {
    const h = started();
    h.store.recordSnapshot(snapshotOf(fixture('standard_traded'), 1n));
    h.store.flush();

    expect(h.count('curve_snapshots')).toBe(0n);
    expect(h.store.stats().snapshotsRefused).toBe(1);
  });

  test('a curve refused again and again is logged once until its tracking ends', () => {
    const h = started();
    const f = fixture('standard_traded');
    h.store.recordSnapshot(snapshotOf(f, 1n));
    h.store.recordSnapshot(snapshotOf(f, 2n));
    h.store.recordTrackingEnded(endedOf(f));
    h.store.recordSnapshot(snapshotOf(f, 3n));

    expect(h.store.stats().snapshotsRefused).toBe(3);
    expect(h.logLines.filter((l) => l.includes('snapshot refused'))).toHaveLength(2);
  });

  test('the same slot twice is stored once, without failing the rest of the batch', () => {
    const h = started();
    const f = h.tracked('standard_traded');
    h.store.recordSnapshot(snapshotOf(f, 5n));
    h.store.flush();
    h.store.recordSnapshot(snapshotOf(f, 5n, { source: 'backfill' }));
    h.store.recordSnapshot(snapshotOf(f, 6n));
    h.store.flush();

    expect(h.count('curve_snapshots')).toBe(2n);
    expect(h.store.stats()).toMatchObject({
      snapshotsWritten: 2,
      snapshotsDuplicate: 1,
      buffered: 0,
      snapshotsDropped: 0,
    });
  });

  test('a full batch is written straight away, without waiting for the timer', () => {
    const h = started();
    const f = h.tracked('standard_traded');
    for (let slot = 1; slot < MAX_BATCH_ROWS; slot += 1) {
      h.store.recordSnapshot(snapshotOf(f, BigInt(slot)));
    }
    expect(h.count('curve_snapshots')).toBe(0n);

    h.store.recordSnapshot(snapshotOf(f, BigInt(MAX_BATCH_ROWS)));

    expect(h.count('curve_snapshots')).toBe(BigInt(MAX_BATCH_ROWS));
    expect(h.store.stats().buffered).toBe(0);
  });

  test('after a failed full batch, the retry waits for the timer instead of the next row', () => {
    const h = started();
    const f = h.tracked('standard_traded');
    failInserts(h.db);
    for (let slot = 1; slot <= MAX_BATCH_ROWS + 10; slot += 1) {
      h.store.recordSnapshot(snapshotOf(f, BigInt(slot)));
    }
    expect(h.store.stats()).toMatchObject({ buffered: MAX_BATCH_ROWS + 10, snapshotsDropped: 0 });

    recoverInserts(h.db);
    h.store.flush();

    expect(h.count('curve_snapshots')).toBe(BigInt(MAX_BATCH_ROWS + 10));
  });

  test('the timer writes what is buffered every second, and once more on shutdown', async () => {
    const h = started();
    const f = h.tracked('standard_traded');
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

  test('a second start is refused, and the first keeps writing', async () => {
    const h = started();
    const f = h.tracked('standard_traded');
    const controller = new AbortController();
    const running = h.store.start(controller.signal);
    await expect(h.store.start(new AbortController().signal)).rejects.toThrow(
      'curve store already started',
    );

    h.store.recordSnapshot(snapshotOf(f, 1n));
    await h.tick();
    expect(h.count('curve_snapshots')).toBe(1n);
    controller.abort();
    await running;
  });

  test('a failed write is kept and retried on the next flush', () => {
    const h = started();
    failInserts(h.db);
    h.store.recordSnapshot(snapshotOf(h.tracked('standard_traded'), 1n));
    h.store.flush();
    expect(h.store.stats()).toMatchObject({ buffered: 1, snapshotsWritten: 0 });

    recoverInserts(h.db);
    h.store.flush();

    expect(h.count('curve_snapshots')).toBe(1n);
    expect(h.store.stats()).toMatchObject({
      buffered: 0,
      snapshotsWritten: 1,
      snapshotsDropped: 0,
    });
  });

  test('a batch that fails twice is dropped, counted and logged', () => {
    const h = started();
    const f = h.tracked('standard_traded');
    failInserts(h.db);
    h.store.recordSnapshot(snapshotOf(f, 1n));
    h.store.recordSnapshot(snapshotOf(f, 2n));
    h.store.flush();
    h.store.flush();

    expect(h.store.stats()).toMatchObject({ buffered: 0, snapshotsDropped: 2 });
    expect(h.logLines.some((line) => line.includes('dropped'))).toBe(true);
  });

  test.each(['a success', 'a drop'])('the retry allowance starts over after %s', (before) => {
    const h = started();
    const f = h.tracked('standard_traded');
    failInserts(h.db);
    h.store.recordSnapshot(snapshotOf(f, 1n));
    h.store.flush();
    if (before === 'a success') {
      recoverInserts(h.db);
      h.store.flush();
    } else {
      h.store.flush();
      recoverInserts(h.db);
    }
    const droppedBefore = h.store.stats().snapshotsDropped;
    failInserts(h.db);
    h.store.recordSnapshot(snapshotOf(f, 9n));
    h.store.flush();

    expect(h.store.stats()).toMatchObject({ buffered: 1, snapshotsDropped: droppedBefore });
  });

  test('a batch that fails is written whole or not at all', () => {
    const h = started();
    const f = h.tracked('standard_traded');
    h.db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON curve_snapshots WHEN NEW.slot = 2
               BEGIN SELECT RAISE(ABORT, 'second row'); END`);
    h.store.recordSnapshot(snapshotOf(f, 1n));
    h.store.recordSnapshot(snapshotOf(f, 2n));
    h.store.flush();

    expect(h.count('curve_snapshots')).toBe(0n);
  });
});

describe('launches', () => {
  const names = ['standard_traded', 'mayhem_live', 'non_sol_quote_live'];

  test('a launch row starts from the chain, and gets its class and quote mint from its first snapshot', () => {
    const h = started();
    for (const name of names) h.store.recordSnapshot(snapshotOf(h.tracked(name), 1n));
    expect(h.launchRow(fixture('mayhem_live').curveAddress)).toMatchObject({
      curve_class: null,
      mint: null,
      detection: 'created',
      creation_slot: 485_000_000n,
    });
    h.store.flush();

    for (const name of names) {
      const f = fixture(name);
      expect(h.launchRow(f.curveAddress)).toMatchObject({
        internal_id: `id-${name}`,
        session_id: 1n,
        curve_class: classifyBondingCurve(stateOf(f)),
        quote_mint: stateOf(f).quoteMint,
      });
    }
  });

  test('a launch from the chain must carry its curve and creation slot', () => {
    const h = started();
    const insert = (curve: string | null, slot: bigint | null) =>
      h.db
        .prepare(
          `INSERT INTO launches (curve_address, internal_id, creator_wallet, detected_at_ms,
             session_id, detection, creation_slot) VALUES (?, 'x', 'w', 0, 1, 'late', ?)`,
        )
        .run(curve, slot);

    expect(() => insert(null, 1n)).toThrow(/CHECK/);
    expect(() => insert('C', null)).toThrow(/CHECK/);
    expect(() => insert('C', 1n)).not.toThrow();
  });

  test('if the batch with the first snapshot fails, the description is retried with it', () => {
    const h = started();
    const f = h.tracked('mayhem_live');
    failInserts(h.db);
    h.store.recordSnapshot(snapshotOf(f, 1n));
    h.store.flush();
    expect(h.launchRow(f.curveAddress)).toMatchObject({ curve_class: null });

    recoverInserts(h.db);
    h.store.flush();

    expect(h.launchRow(f.curveAddress)).toMatchObject({ curve_class: 'mayhem' });
  });

  test('if the commit itself fails, the description is retried with the batch', () => {
    const h = started();
    const f = h.tracked('mayhem_live');
    // A deferred foreign key is only checked at COMMIT, after every statement has run.
    h.db.exec(`
      CREATE TABLE commit_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE commit_child (parent_id INTEGER REFERENCES commit_parent (id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER fail_at_commit AFTER INSERT ON curve_snapshots BEGIN INSERT INTO commit_child VALUES (1); END;
    `);
    h.store.recordSnapshot(snapshotOf(f, 1n));
    h.store.flush();
    expect(h.launchRow(f.curveAddress)).toMatchObject({ curve_class: null });

    h.db.exec('DROP TRIGGER fail_at_commit');
    h.store.flush();

    expect(h.launchRow(f.curveAddress)).toMatchObject({ curve_class: 'mayhem' });
  });

  test('a launch is described once, not on every batch', () => {
    const h = started();
    const f = h.tracked('standard_traded');
    h.store.recordSnapshot(snapshotOf(f, 1n));
    h.store.flush();
    h.db.prepare("UPDATE launches SET curve_class = 'mayhem'").run();
    h.store.recordSnapshot(snapshotOf(f, 2n));
    h.store.flush();

    expect(h.launchRow(f.curveAddress)).toMatchObject({ curve_class: 'mayhem' });
  });

  test('the same launch reported twice keeps the first row', () => {
    const h = started();
    const f = fixture('standard_traded');
    h.store.recordLaunch(launchOf(f));
    h.store.recordLaunch({ ...launchOf(f), internalId: 'second' });

    expect(h.db.prepare('SELECT internal_id FROM launches').all()).toEqual([
      { internal_id: 'id-standard_traded' },
    ]);
  });

  test('tracking end fills in the outcome', () => {
    const h = started();
    const f = h.tracked('standard_traded');
    h.store.recordTrackingEnded(endedOf(f));

    expect(h.launchRow(f.curveAddress)).toMatchObject({
      ended_at_ms: BigInt(T0 + 1_800_000),
      end_reason: 'window_elapsed',
      snapshots_emitted: 42n,
      decode_failures: 1n,
    });
  });

  test('an end for a curve with no launch row is counted and logged', () => {
    const h = started();
    h.store.recordTrackingEnded(endedOf(fixture('standard_traded')));

    expect(h.store.stats().endsWithoutLaunch).toBe(1);
    expect(
      h.logLines.some((l) => l.includes('tracking ended for a curve with no launch row')),
    ).toBe(true);
  });

  test('a launch that fails to write is logged and counted, not thrown, and its snapshots refused', () => {
    const h = started();
    h.db.exec(`CREATE TRIGGER fail_launches BEFORE INSERT ON launches
               BEGIN SELECT RAISE(ABORT, 'disk on fire'); END`);
    const f = fixture('standard_traded');
    h.store.recordLaunch(launchOf(f));
    h.store.recordSnapshot(snapshotOf(f, 1n));

    expect(h.store.stats()).toMatchObject({ writeFailures: 1, snapshotsRefused: 1, buffered: 0 });
    expect(h.logLines.some((l) => l.includes('store write failed'))).toBe(true);
  });

  test('a curve tracked again after a restart keeps its row and adds up its counts', () => {
    const h = started();
    const f = h.tracked('standard_traded');
    h.store.recordTrackingEnded({
      ...endedOf(f),
      reason: 'stopped',
      snapshots: 40,
      decodeFailures: 1,
    });
    h.store.recordLaunch({ ...launchOf(f), internalId: 'second', detection: 'late' });
    h.store.recordSnapshot(snapshotOf(f, 9n));
    h.store.recordTrackingEnded({ ...endedOf(f), snapshots: 25, decodeFailures: 0 });
    h.store.flush();

    expect(h.db.prepare('SELECT count(*) AS n FROM launches').get()).toEqual({ n: 1n });
    expect(h.launchRow(f.curveAddress)).toMatchObject({
      internal_id: `id-${f.name}`,
      detection: 'created',
      end_reason: 'window_elapsed',
      snapshots_emitted: 65n,
      decode_failures: 1n,
    });
    expect(h.count('curve_snapshots')).toBe(1n);
  });

  test('once tracking ends the coin is let go, and a late snapshot is refused', () => {
    const h = started();
    const f = h.tracked('standard_traded');
    h.store.recordSnapshot(snapshotOf(f, 1n));
    h.store.recordTrackingEnded(endedOf(f));
    h.store.recordSnapshot(snapshotOf(f, 2n));
    h.store.flush();

    expect(h.count('curve_snapshots')).toBe(1n);
    expect(h.store.stats().snapshotsRefused).toBe(1);
  });
});

describe('block gaps', () => {
  test('a block waits from its refusal until it is confirmed, once however often it is refused', () => {
    const h = started();
    h.store.recordBlocksWaiting([7n], 'refused', new Date(T0 + 1_000));
    h.store.recordBlocksWaiting([7n, 8n], 'resubscribing', new Date(T0 + 2_000));
    h.store.recordBlockConfirmed(7n, new Date(T0 + 3_000));
    h.store.recordBlockConfirmed(9n, new Date(T0 + 3_000));
    h.store.recordBlocksWaiting([7n], 'refused', new Date(T0 + 4_000));

    expect(
      h.db
        .prepare(
          'SELECT session_id, block, reason, opened_at_ms, confirmed_at_ms FROM block_gaps ORDER BY id',
        )
        .all(),
    ).toEqual([
      {
        session_id: 1n,
        block: 7n,
        reason: 'refused',
        opened_at_ms: BigInt(T0 + 1_000),
        confirmed_at_ms: BigInt(T0 + 3_000),
      },
      {
        session_id: 1n,
        block: 8n,
        reason: 'resubscribing',
        opened_at_ms: BigInt(T0 + 2_000),
        confirmed_at_ms: null,
      },
      {
        session_id: 1n,
        block: 7n,
        reason: 'refused',
        opened_at_ms: BigInt(T0 + 4_000),
        confirmed_at_ms: null,
      },
    ]);
  });
});

describe('feed gaps', () => {
  test('a gap is opened on drop and closed on restore', () => {
    const h = started();
    h.store.recordFeedDropped('helius', new Date(T0 + 1_000));

    expect(
      h.db.prepare('SELECT session_id, feed, dropped_at_ms, restored_at_ms FROM feed_gaps').all(),
    ).toEqual([
      { session_id: 1n, feed: 'helius', dropped_at_ms: BigInt(T0 + 1_000), restored_at_ms: null },
    ]);
    h.store.recordFeedRestored('helius', new Date(T0 + 3_500));
    expect(h.db.prepare('SELECT restored_at_ms FROM feed_gaps').all()).toEqual([
      { restored_at_ms: BigInt(T0 + 3_500) },
    ]);
  });

  test('a restore only closes the open gap, not earlier ones', () => {
    const h = started();
    h.store.recordFeedDropped('helius', new Date(T0 + 1_000));
    h.store.recordFeedRestored('helius', new Date(T0 + 2_000));
    h.store.recordFeedDropped('helius', new Date(T0 + 5_000));
    h.store.recordFeedRestored('helius', new Date(T0 + 6_000));

    expect(h.db.prepare('SELECT restored_at_ms FROM feed_gaps ORDER BY id').all()).toEqual([
      { restored_at_ms: BigInt(T0 + 2_000) },
      { restored_at_ms: BigInt(T0 + 6_000) },
    ]);
  });
});

describe('period counts', () => {
  test('counts launches by how they were found, migrations and downtime inside the period only', () => {
    const h = started();
    const day = (ms: number) => new Date(T0 + ms);
    h.store.recordSnapshot(snapshotOf(h.tracked('standard_traded'), 1n));
    h.store.recordSnapshot(snapshotOf(h.tracked('mayhem_live'), 1n));
    h.store.recordLaunch({ ...launchOf(fixture('mayhem_migrated')), detectedAt: day(-1) });
    h.store.recordLaunch({ ...launchOf(fixture('non_sol_quote_live')), detection: 'late' });
    h.db
      .prepare(
        `INSERT INTO launches (mint, internal_id, creator_wallet, detected_at_ms, session_id, detection)
         VALUES ('M', 'old', 'w', ?, 1, 'pumpportal')`,
      )
      .run(T0 + 5);
    h.store.flush();
    h.store.recordTrackingEnded({
      ...endedOf(fixture('mayhem_live')),
      reason: 'migrated',
      endedAt: day(500),
    });
    h.store.recordFeedDropped('helius', day(-1_000));
    h.store.recordFeedRestored('helius', day(2_000));
    h.store.recordFeedDropped('helius', day(9_000));

    expect(h.store.countPeriod(day(0), day(10_000))).toEqual({
      launchesByDetection: { created: 2, late: 1, pumpportal: 1 },
      migratedWhileTracked: 1,
      gaps: [{ feed: 'helius', count: 2, downMs: 3_000 }],
    });
  });
});
