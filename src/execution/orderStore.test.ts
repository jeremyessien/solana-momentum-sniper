import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isAddress } from '@solana/kit';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createLogger } from '../infrastructure/logger/logger.js';
import type { SwapOrder } from '../shared/swapOrder.js';
import {
  type FillSimulation,
  ORDERS_APPLICATION_ID,
  type OrderStore,
  openOrderStore,
  type PaperFill,
} from './orderStore.js';

// The real opener, with a moment just before it runs where a test can act as some other program.
const seam = vi.hoisted(() => ({ beforeOpen: (_path: string): void => {} }));
vi.mock('../infrastructure/store/openDatabase.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../infrastructure/store/openDatabase.js')>();
  const openDatabase: typeof real.openDatabase = (deps) => {
    seam.beforeOpen(deps.path);
    return real.openDatabase(deps);
  };
  return { openDatabase };
});

const logger = createLogger({ level: 'error', isDevelopment: false }, { write: () => {} });
const dirs: string[] = [];
const freshDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'moonscout-orders-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  seam.beforeOpen = () => {};
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const create = (path: string): OrderStore => {
  const opened = openOrderStore({ path, logger, create: true });
  if (opened.kind !== 'ok') throw new Error(opened.error);
  return opened.value;
};
const fresh = (): { store: OrderStore; path: string } => {
  const path = join(freshDir(), 'orders.db');
  return { store: create(path), path };
};

const LARGEST = (1n << 63n) - 1n;
const ORDER: SwapOrder = {
  id: 'a:1',
  inputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  outputMint: 'So11111111111111111111111111111111111111112',
  inputAmount: 9_007_199_254_740_993n,
  minimumOutputAmount: 180_000_000n,
  maximumOutputAmount: LARGEST,
  maxSlippageBps: 50,
};
const FILL: PaperFill = {
  quotedOutputAmount: 9_007_199_254_740_995n,
  worstCaseOutputAmount: 183_000_000n,
  priceImpactFraction: 0.00022,
  routeLabels: ['Whirlpool', 'BisonFi'],
  filledAtMs: 1_798_537_000_123,
};
const WALLET = '2SGBHU73wogxaVfXdvWQ3KSBFwGNiFann5kfZsMh5v9K';
const SIMULATION: FillSimulation = {
  wallet: WALLET,
  inputSpent: 9_007_199_254_740_993n,
  outputReceived: 9_007_199_254_740_997n,
  feeLamports: 13_868n,
  rentLamports: 1_508_950n,
  unitsConsumed: 157_683n,
  slot: 487_544_650n,
};
const SIMULATED: PaperFill = { ...FILL, simulation: SIMULATION };

describe('opening', () => {
  test('a missing database is an error unless it is being created', () => {
    const path = join(freshDir(), 'orders.db');
    expect(openOrderStore({ path, logger })).toEqual({
      kind: 'err',
      error: `there is no orders database at ${path}`,
    });
    expect(existsSync(path)).toBe(false);
  });

  test('creating makes the folder too, and the database then opens without create', () => {
    const path = join(freshDir(), 'deeper', 'orders.db');
    create(path).close();
    const opened = openOrderStore({ path, logger });
    expect(opened.kind).toBe('ok');
    if (opened.kind === 'ok') opened.value.close();
  });

  test('the file is stamped as an orders database', () => {
    const { store, path } = fresh();
    store.close();
    const raw = new Database(path, { readonly: true });
    expect(raw.pragma('application_id', { simple: true })).toBe(1_297_305_412);
    expect(ORDERS_APPLICATION_ID).toBe(1_297_305_412);
    raw.close();
  });

  // Neither a normal run nor --init may add the tables to a file that is something else.
  describe.each([
    ['opening', false],
    ['creating', true],
  ])('%s', (_name, creating) => {
    const open = (path: string) => openOrderStore({ path, logger, create: creating });

    test('an empty file is refused and left empty', () => {
      const path = join(freshDir(), 'orders.db');
      writeFileSync(path, '');
      expect(open(path)).toEqual({ kind: 'err', error: `${path} is not an orders database` });
      expect(readFileSync(path)).toHaveLength(0);
    });

    test('some other database is refused, with its contents and its folder unchanged', () => {
      const dir = freshDir();
      const path = join(dir, 'orders.db');
      const other = new Database(path);
      other.exec("CREATE TABLE theirs (x); INSERT INTO theirs VALUES ('kept')");
      other.close();
      const before = readFileSync(path);
      expect(open(path)).toEqual({ kind: 'err', error: `${path} is not an orders database` });
      expect(readFileSync(path).equals(before)).toBe(true);
      expect(readdirSync(dir)).toEqual(['orders.db']);
    });

    test('a file that is not a database at all is refused and left as it was', () => {
      const path = join(freshDir(), 'orders.db');
      const junk = 'these bytes are not a database, however long the file is. '.repeat(40);
      writeFileSync(path, junk);
      expect(open(path)).toEqual({ kind: 'err', error: `${path} is not an orders database` });
      expect(readFileSync(path, 'utf8')).toBe(junk);
    });

    test('a file that only has the stamp bytes in the right place is refused the same way', () => {
      const path = join(freshDir(), 'orders.db');
      const lookalike = Buffer.alloc(4_096, 0x21);
      lookalike.writeUInt32BE(ORDERS_APPLICATION_ID, 68);
      writeFileSync(path, lookalike);
      expect(open(path)).toEqual({ kind: 'err', error: `${path} is not an orders database` });
      expect(readFileSync(path).equals(lookalike)).toBe(true);
    });

    test('a folder at the path is refused', () => {
      const path = join(freshDir(), 'orders.db');
      mkdirSync(path);
      expect(open(path)).toEqual({ kind: 'err', error: `${path} is not an orders database` });
    });

    // Reading a named pipe waits for something to write to it, so a run would hang holding its lock.
    // The pipe here already has a writer and some bytes, so code that opens it and reads the first
    // bytes fails this test instead of hanging the suite.
    test('a named pipe at the path is refused without being read', () => {
      const path = join(freshDir(), 'orders.db');
      execFileSync('mkfifo', [path]);
      const pipe = openSync(path, constants.O_RDWR | constants.O_NONBLOCK);
      try {
        writeSync(pipe, Buffer.alloc(200, 0x41));
        expect(open(path)).toEqual({ kind: 'err', error: `${path} is not an orders database` });
        expect(readSync(pipe, Buffer.alloc(400), 0, 400, null)).toBe(200);
      } finally {
        closeSync(pipe);
      }
    });

    // Root may read anything, so the file below would not stop it.
    test.skipIf(process.getuid?.() === 0)(
      'a file that may not be read is an error, not a throw',
      () => {
        const { store, path } = fresh();
        store.close();
        chmodSync(path, 0o000);
        const opened = open(path);
        chmodSync(path, 0o600);
        expect(opened.kind === 'err' && opened.error).toContain(`${path} could not be read: `);
      },
    );

    test('a database some other program left mid-write is refused with every byte in place', () => {
      const dir = freshDir();
      const path = join(dir, 'orders.db');
      // Copied while its writer still has it open, which is what a crash leaves: a main file and a
      // log not yet folded into it. Opening that as a database would fold the log in.
      const theirs = join(freshDir(), 'theirs.db');
      const writer = new Database(theirs);
      writer.pragma('journal_mode = WAL');
      writer.exec("CREATE TABLE theirs (x); INSERT INTO theirs VALUES ('kept')");
      copyFileSync(theirs, path);
      copyFileSync(`${theirs}-wal`, `${path}-wal`);
      writer.close();
      const before = [readFileSync(path), readFileSync(`${path}-wal`)] as const;
      expect(before[1].length).toBeGreaterThan(0);

      expect(open(path)).toEqual({ kind: 'err', error: `${path} is not an orders database` });
      expect(readFileSync(path).equals(before[0])).toBe(true);
      expect(readFileSync(`${path}-wal`).equals(before[1])).toBe(true);
      expect(readdirSync(dir).sort()).toEqual(['orders.db', 'orders.db-wal']);
    });
  });

  test('a file whose log says it is no longer an orders database is refused', () => {
    // The first bytes of the main file still carry the stamp; the newer state is in the log.
    const ours = join(freshDir(), 'ours.db');
    create(ours).close();
    const writer = new Database(ours);
    writer.pragma('wal_autocheckpoint = 0');
    writer.pragma('application_id = 7');
    const path = join(freshDir(), 'orders.db');
    copyFileSync(ours, path);
    copyFileSync(`${ours}-wal`, `${path}-wal`);
    writer.close();
    expect(openOrderStore({ path, logger })).toEqual({
      kind: 'err',
      error: `${path} is not an orders database`,
    });
  });

  test('a stamped file that is damaged further in is an error, not a throw', () => {
    const { store, path } = fresh();
    store.close();
    const start = readFileSync(path).subarray(0, 100);
    writeFileSync(path, Buffer.concat([start, Buffer.alloc(8_092, 0x21)]));
    expect(openOrderStore({ path, logger }).kind).toBe('err');
  });

  test('creating leaves only the database in its folder', () => {
    const dir = freshDir();
    create(join(dir, 'orders.db')).close();
    expect(readdirSync(dir)).toEqual(['orders.db']);
  });

  test('what an interrupted creation left behind is cleared by creating again', () => {
    const dir = freshDir();
    const path = join(dir, 'orders.db');
    writeFileSync(`${path}.creating`, 'half a database');
    writeFileSync(`${path}.creating-wal`, 'half a log');
    const store = create(path);
    expect(store.recordPaperFill(ORDER, FILL)).toEqual({ kind: 'ok', value: 'recorded' });
    store.close();
    expect(readdirSync(dir)).toEqual(['orders.db']);
  });

  test('a working name left beside a finished database is dropped by creating again', () => {
    const dir = freshDir();
    const path = join(dir, 'orders.db');
    const first = create(path);
    first.recordPaperFill(ORDER, FILL);
    first.close();
    // What a kill leaves between giving the new file its name and dropping the working one.
    linkSync(path, `${path}.creating`);

    const untouched = openOrderStore({ path, logger });
    if (untouched.kind !== 'ok') throw new Error(untouched.error);
    untouched.value.close();
    expect(readdirSync(dir).sort()).toEqual(['orders.db', 'orders.db.creating']);

    const again = create(path);
    expect(again.findFill('a:1')).toEqual({ kind: 'ok', value: { order: ORDER, fill: FILL } });
    again.close();
    expect(readdirSync(dir)).toEqual(['orders.db']);
  });

  test('a working name that cannot be dropped is an error, not a throw', () => {
    const { store, path } = fresh();
    store.close();
    mkdirSync(`${path}.creating`);
    const opened = openOrderStore({ path, logger, create: true });
    expect(opened.kind === 'err' && opened.error).toContain(
      `${path}.creating could not be cleared: `,
    );
  });

  test('a database that vanishes just before it is opened is not made again', () => {
    const { store, path } = fresh();
    store.close();
    seam.beforeOpen = (opening) => {
      if (opening === path) rmSync(path);
    };
    const opened = openOrderStore({ path, logger });
    expect(opened.kind === 'err' && opened.error).toMatch(/unable to open database file/);
    expect(existsSync(path)).toBe(false);
  });

  test('a creation that fails says why and leaves nothing at the path', () => {
    const dir = freshDir();
    const path = join(dir, 'orders.db');
    // A folder where the unfinished file would go makes the creation fail.
    mkdirSync(`${path}.creating`);
    const opened = openOrderStore({ path, logger, create: true });
    expect(opened.kind === 'err' && opened.error).toContain(`${path} was not created: `);
    expect(existsSync(path)).toBe(false);
  });

  // SQLite reads these as part of whatever database turns up at the path, so a new one put beside
  // them would come out holding the old one's rows, or not as a database at all.
  test.each([
    '-wal',
    '-shm',
    '-journal',
  ])('creating is refused while an earlier database left its %s file beside the path', (suffix) => {
    const dir = freshDir();
    const path = join(dir, 'orders.db');
    writeFileSync(`${path}${suffix}`, 'earlier');
    expect(openOrderStore({ path, logger, create: true })).toEqual({
      kind: 'err',
      error: `${path} was not created: orders.db${suffix} from an earlier database would be read into it; move them away`,
    });
    expect(readdirSync(dir)).toEqual([`orders.db${suffix}`]);
    expect(readFileSync(`${path}${suffix}`, 'utf8')).toBe('earlier');
  });

  test('an installation without its migrations makes no database', () => {
    const dir = freshDir();
    const path = join(dir, 'orders.db');
    const opened = openOrderStore({ path, logger, create: true, migrationsDir: freshDir() });
    expect(opened).toEqual({
      kind: 'err',
      error: `${path} was not created: the new file came out unstamped; the installation looks incomplete`,
    });
    expect(readdirSync(dir)).toEqual([]);
  });

  // The logger is the one thing creation calls out to, so it stands in here for another program
  // acting at the worst moment.
  const loggerThatFirst = (act: () => void) => {
    let acted = false;
    return createLogger(
      { level: 'info', isDevelopment: false },
      {
        write: () => {
          if (acted) return;
          acted = true;
          act();
        },
      },
    );
  };

  test('creating is refused while something else has the unfinished file open', () => {
    const dir = freshDir();
    const path = join(dir, 'orders.db');
    let reader: Database.Database | undefined;
    const meddling = loggerThatFirst(() => {
      reader = new Database(`${path}.creating`, { readonly: true });
      reader.prepare('SELECT count(*) FROM sqlite_master').get();
    });
    const opened = openOrderStore({ path, logger: meddling, create: true });
    (reader as Database.Database | undefined)?.close();
    expect(opened).toEqual({ kind: 'err', error: `${path} was not created: database is locked` });
    expect(readdirSync(dir)).toEqual([]);
  });

  test('a file that turns up at the path while the database is being built is not replaced', () => {
    const dir = freshDir();
    const path = join(dir, 'orders.db');
    const meddling = loggerThatFirst(() => writeFileSync(path, 'theirs'));
    const opened = openOrderStore({ path, logger: meddling, create: true });
    expect(opened.kind === 'err' && opened.error).toContain(`${path} was not created: EEXIST`);
    expect(readFileSync(path, 'utf8')).toBe('theirs');
    expect(readdirSync(dir)).toEqual(['orders.db']);
  });

  test('a stamped file from a newer version is an error, not a throw', () => {
    const { store, path } = fresh();
    store.close();
    const raw = new Database(path);
    raw.exec('PRAGMA user_version = 99');
    raw.close();
    const opened = openOrderStore({ path, logger });
    expect(opened.kind === 'err' && opened.error).toMatch(/version 99/);
  });

  test('a stamped file without its tables is an error, not a throw', () => {
    const { store, path } = fresh();
    store.close();
    const raw = new Database(path);
    raw.exec('DROP TABLE swap_fills; DROP TABLE swap_orders;');
    raw.close();
    const opened = openOrderStore({ path, logger });
    expect(opened.kind === 'err' && opened.error).toMatch(/no such table/);
  });

  test('a database made before simulations were kept gains the table and keeps its fills', () => {
    const path = join(freshDir(), 'orders.db');
    const old = new Database(path);
    old.exec(readFileSync(join(import.meta.dirname, 'migrations', '0001_swap_orders.sql'), 'utf8'));
    old.exec(
      `PRAGMA user_version = 1;
       INSERT INTO swap_orders VALUES ('old:1', 'a', 'b', 1, 1, 1, 50, 'paper', 0);
       INSERT INTO swap_fills VALUES ('old:1', 'paper', 7, 1, 0.5, '["Whirlpool"]', 5);`,
    );
    old.close();

    const opened = openOrderStore({ path, logger });
    if (opened.kind !== 'ok') throw new Error(opened.error);
    const store = opened.value;
    const earlier = store.findFill('old:1');
    expect(earlier.kind === 'ok' && earlier.value?.fill).toStrictEqual({
      quotedOutputAmount: 7n,
      worstCaseOutputAmount: 1n,
      priceImpactFraction: 0.5,
      routeLabels: ['Whirlpool'],
      filledAtMs: 5,
    });
    expect(store.recordPaperFill(ORDER, SIMULATED)).toEqual({ kind: 'ok', value: 'recorded' });
    expect(store.findFill('a:1')).toStrictEqual({
      kind: 'ok',
      value: { order: ORDER, fill: SIMULATED },
    });
    store.close();
    const raw = new Database(path);
    expect(Number(raw.pragma('user_version', { simple: true }))).toBe(2);
    raw.close();
  });

  test('a build from before simulations were kept refuses a database that has the table', () => {
    const { store, path } = fresh();
    store.close();
    const firstOnly = join(freshDir(), 'migrations');
    mkdirSync(firstOnly);
    copyFileSync(
      join(import.meta.dirname, 'migrations', '0001_swap_orders.sql'),
      join(firstOnly, '0001_swap_orders.sql'),
    );
    const opened = openOrderStore({ path, logger, migrationsDir: firstOnly });
    expect(opened.kind === 'err' && opened.error).toMatch(/version 2/);
  });

  test('creating again keeps what was recorded', () => {
    const { store, path } = fresh();
    store.recordPaperFill(ORDER, FILL);
    store.close();
    const again = create(path);
    expect(again.findFill('a:1')).toEqual({ kind: 'ok', value: { order: ORDER, fill: FILL } });
    again.close();
  });
});

describe('order store', () => {
  test('an id that was never filled is not found', () => {
    const { store } = fresh();
    expect(store.findFill('a:1')).toEqual({ kind: 'ok', value: undefined });
    store.close();
  });

  test('a recorded fill reads back exactly, also after the file is reopened', () => {
    const { store, path } = fresh();
    expect(store.recordPaperFill(ORDER, FILL)).toEqual({ kind: 'ok', value: 'recorded' });
    expect(store.findFill('a:1')).toEqual({ kind: 'ok', value: { order: ORDER, fill: FILL } });
    store.close();

    const again = openOrderStore({ path, logger });
    if (again.kind !== 'ok') throw new Error(again.error);
    expect(again.value.findFill('a:1')).toEqual({
      kind: 'ok',
      value: { order: ORDER, fill: FILL },
    });
    again.value.close();
  });

  test('a fill recorded from a quote alone reads back without a simulation', () => {
    const { store } = fresh();
    store.recordPaperFill(ORDER, FILL);
    const found = store.findFill('a:1');
    if (found.kind !== 'ok' || found.value === undefined) throw new Error(JSON.stringify(found));
    expect('simulation' in found.value.fill).toBe(false);
    store.close();
  });

  test('a simulated fill reads back exactly, also after the file is reopened', () => {
    const { store, path } = fresh();
    expect(store.recordPaperFill(ORDER, SIMULATED)).toEqual({ kind: 'ok', value: 'recorded' });
    expect(store.findFill('a:1')).toStrictEqual({
      kind: 'ok',
      value: { order: ORDER, fill: SIMULATED },
    });
    store.close();

    const again = openOrderStore({ path, logger });
    if (again.kind !== 'ok') throw new Error(again.error);
    expect(again.value.findFill('a:1')).toStrictEqual({
      kind: 'ok',
      value: { order: ORDER, fill: SIMULATED },
    });
    again.value.close();
  });

  test('a simulation belongs to its own fill and no other', () => {
    const { store } = fresh();
    store.recordPaperFill(ORDER, SIMULATED);
    store.recordPaperFill({ ...ORDER, id: 'a:2' }, FILL);
    const other: FillSimulation = {
      ...SIMULATION,
      wallet: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
      outputReceived: 5n,
      rentLamports: 0n,
      unitsConsumed: 0n,
    };
    store.recordPaperFill({ ...ORDER, id: 'a:3' }, { ...FILL, simulation: other });
    const read = (id: string): unknown => {
      const found = store.findFill(id);
      if (found.kind !== 'ok' || found.value === undefined) throw new Error(JSON.stringify(found));
      return found.value.fill.simulation ?? 'none';
    };
    expect([read('a:1'), read('a:2'), read('a:3')]).toStrictEqual([SIMULATION, 'none', other]);
    store.close();
  });

  test('a simulation that spent nothing, or gave some of the sold token back, is kept as it is', () => {
    const { store } = fresh();
    store.recordPaperFill(ORDER, { ...FILL, simulation: { ...SIMULATION, inputSpent: 0n } });
    store.recordPaperFill(
      { ...ORDER, id: 'a:2' },
      { ...FILL, simulation: { ...SIMULATION, inputSpent: -3n } },
    );
    const read = (id: string): unknown => {
      const found = store.findFill(id);
      return found.kind === 'ok' ? found.value?.fill.simulation?.inputSpent : found.error;
    };
    expect([read('a:1'), read('a:2')]).toEqual([0n, -3n]);
    store.close();
  });

  test('a second fill for a simulated id changes nothing, simulation included', () => {
    const { store } = fresh();
    store.recordPaperFill(ORDER, SIMULATED);
    const later: PaperFill = { ...FILL, simulation: { ...SIMULATION, outputReceived: 1n } };
    expect(store.recordPaperFill(ORDER, later)).toEqual({ kind: 'ok', value: 'already_filled' });
    expect(store.recordPaperFill(ORDER, FILL)).toEqual({ kind: 'ok', value: 'already_filled' });
    expect(store.findFill('a:1')).toStrictEqual({
      kind: 'ok',
      value: { order: ORDER, fill: SIMULATED },
    });
    store.close();
  });

  test.each([
    ['nothing received', { outputReceived: 0n }],
    ['no fee', { feeLamports: 0n }],
    ['rent below zero', { rentLamports: -1n }],
    ['units below zero', { unitsConsumed: -1n }],
    ['a slot below zero', { slot: -1n }],
    ['no wallet', { wallet: '' }],
    ['a wallet too long to be an address', { wallet: 'A'.repeat(45) }],
    ['an amount too large for the database', { outputReceived: LARGEST + 1n }],
  ])('a simulation with %s is refused and leaves no order or fill behind', (_name, over) => {
    const { store, path } = fresh();
    const refused = store.recordPaperFill(ORDER, {
      ...FILL,
      simulation: { ...SIMULATION, ...over },
    });
    expect(refused.kind).toBe('err');
    expect(store.findFill('a:1')).toEqual({ kind: 'ok', value: undefined });
    store.close();
    const raw = new Database(path);
    for (const table of ['swap_orders', 'swap_fills', 'swap_fill_simulations']) {
      expect(raw.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    }
    raw.close();
  });

  test('a price impact of exactly zero or one reads back as a number', () => {
    const { store } = fresh();
    store.recordPaperFill(ORDER, { ...FILL, priceImpactFraction: 0 });
    store.recordPaperFill({ ...ORDER, id: 'a:2' }, { ...FILL, priceImpactFraction: 1 });
    const read = (id: string): unknown => {
      const found = store.findFill(id);
      return found.kind === 'ok' ? found.value?.fill.priceImpactFraction : found.error;
    };
    expect([read('a:1'), read('a:2')]).toEqual([0, 1]);
    store.close();
  });

  test('a second fill for the same id changes nothing', () => {
    const { store } = fresh();
    store.recordPaperFill(ORDER, FILL);
    const later: PaperFill = { ...FILL, quotedOutputAmount: 1n, filledAtMs: FILL.filledAtMs + 5 };
    expect(store.recordPaperFill({ ...ORDER, inputAmount: 5n }, later)).toEqual({
      kind: 'ok',
      value: 'already_filled',
    });
    expect(store.findFill('a:1')).toEqual({ kind: 'ok', value: { order: ORDER, fill: FILL } });
    store.close();
  });

  test('two connections to one file cannot both record the same id', () => {
    const { store: a, path } = fresh();
    const second = openOrderStore({ path, logger });
    if (second.kind !== 'ok') throw new Error(second.error);
    const b = second.value;
    expect(a.recordPaperFill(ORDER, FILL)).toEqual({ kind: 'ok', value: 'recorded' });
    expect(b.recordPaperFill(ORDER, { ...FILL, quotedOutputAmount: 7n })).toEqual({
      kind: 'ok',
      value: 'already_filled',
    });
    const seen = b.findFill('a:1');
    expect(seen.kind === 'ok' && seen.value?.fill.quotedOutputAmount).toBe(FILL.quotedOutputAmount);
    a.close();
    b.close();
  });

  test('a fill the database refuses leaves no order row behind', () => {
    const { store, path } = fresh();
    const refused = store.recordPaperFill(ORDER, { ...FILL, quotedOutputAmount: 0n });
    expect(refused.kind === 'err' && refused.error).toMatch(/CHECK constraint failed/);
    expect(store.findFill('a:1')).toEqual({ kind: 'ok', value: undefined });
    store.close();
    const raw = new Database(path);
    expect(raw.prepare('SELECT count(*) AS n FROM swap_orders').get()).toEqual({ n: 0 });
    raw.close();
  });

  test('an amount too large for the database is an error, not a throw', () => {
    const { store } = fresh();
    const refused = store.recordPaperFill(ORDER, { ...FILL, quotedOutputAmount: LARGEST + 1n });
    expect(refused.kind).toBe('err');
    store.close();
  });

  test('a database that cannot be used answers with an error, not a throw', () => {
    const { store } = fresh();
    store.close();
    expect(store.findFill('a:1').kind).toBe('err');
    expect(store.recordPaperFill(ORDER, FILL).kind).toBe('err');
  });
});

describe('the schema itself', () => {
  const rawAfterCreate = (): Database.Database => {
    const { store, path } = fresh();
    store.close();
    const raw = new Database(path);
    raw.pragma('foreign_keys = ON');
    return raw;
  };
  const insertOrder = (raw: Database.Database, mode: string): unknown =>
    raw
      .prepare(
        `INSERT INTO swap_orders (id, input_mint, output_mint, input_amount, minimum_output_amount,
           maximum_output_amount, max_slippage_bps, mode, recorded_at_ms)
         VALUES ('x', 'a', 'b', 1, 1, 1, 50, ?, 0)`,
      )
      .run(mode);
  const insertFill = (raw: Database.Database, orderId: string, mode: string): unknown =>
    raw
      .prepare(
        `INSERT INTO swap_fills (order_id, mode, quoted_output_amount, worst_case_output_amount,
           price_impact_fraction, route, filled_at_ms) VALUES (?, ?, 1, 1, 0.0, '[]', 0)`,
      )
      .run(orderId, mode);

  test('refuses an order row that claims to be a real trade', () => {
    const raw = rawAfterCreate();
    expect(() => insertOrder(raw, 'live')).toThrow(/CHECK constraint failed/);
    raw.close();
  });

  test('refuses a fill row that claims to be a real trade', () => {
    const raw = rawAfterCreate();
    insertOrder(raw, 'paper');
    expect(() => insertFill(raw, 'x', 'live')).toThrow(/CHECK constraint failed/);
    expect(() => insertFill(raw, 'x', 'paper')).not.toThrow();
    raw.close();
  });

  test('refuses a fill for an order that does not exist', () => {
    const raw = rawAfterCreate();
    expect(() => insertFill(raw, 'nobody', 'paper')).toThrow(/FOREIGN KEY constraint failed/);
    raw.close();
  });

  test('refuses a ceiling below the floor', () => {
    const raw = rawAfterCreate();
    const insert = (): unknown =>
      raw
        .prepare(
          `INSERT INTO swap_orders (id, input_mint, output_mint, input_amount,
             minimum_output_amount, maximum_output_amount, max_slippage_bps, mode, recorded_at_ms)
           VALUES ('x', 'a', 'b', 1, 2, 1, 50, 'paper', 0)`,
        )
        .run();
    expect(insert).toThrow(/CHECK constraint failed/);
    raw.close();
  });

  const ORDER_ROW = {
    id: 'x',
    input_mint: 'a',
    output_mint: 'b',
    input_amount: 1n,
    minimum_output_amount: 1n,
    maximum_output_amount: 1n,
    max_slippage_bps: 50n,
    mode: 'paper',
    recorded_at_ms: 0n,
  };
  const FILL_ROW = {
    order_id: 'x',
    mode: 'paper',
    quoted_output_amount: 1n,
    worst_case_output_amount: 1n,
    price_impact_fraction: 0.5,
    route: '[]',
    filled_at_ms: 0n,
  };
  const insertRow = (raw: Database.Database, table: string, row: Record<string, unknown>) => {
    const columns = Object.keys(row);
    const values = columns.map((column) => `@${column}`).join(', ');
    return raw.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${values})`).run(row);
  };

  test('the rows used below are accepted as they stand', () => {
    const raw = rawAfterCreate();
    expect(insertRow(raw, 'swap_orders', ORDER_ROW).changes).toBe(1);
    expect(insertRow(raw, 'swap_fills', FILL_ROW).changes).toBe(1);
    raw.close();
  });

  test.each([
    ['input_amount'],
    ['minimum_output_amount'],
  ])('refuses an order whose %s is zero', (column) => {
    const raw = rawAfterCreate();
    expect(() =>
      insertRow(raw, 'swap_orders', { ...ORDER_ROW, maximum_output_amount: 5n, [column]: 0n }),
    ).toThrow(/CHECK constraint failed/);
    raw.close();
  });

  test.each([
    ['quoted_output_amount'],
    ['worst_case_output_amount'],
  ])('refuses a fill whose %s is zero', (column) => {
    const raw = rawAfterCreate();
    insertRow(raw, 'swap_orders', ORDER_ROW);
    expect(() => insertRow(raw, 'swap_fills', { ...FILL_ROW, [column]: 0n })).toThrow(
      /CHECK constraint failed/,
    );
    raw.close();
  });

  const SIMULATION_ROW = {
    order_id: 'x',
    wallet: WALLET,
    input_spent: 1n,
    output_received: 1n,
    fee_lamports: 5000n,
    rent_lamports: 0n,
    units_consumed: 0n,
    simulated_at_slot: 0n,
  };
  const withFill = (): Database.Database => {
    const raw = rawAfterCreate();
    insertRow(raw, 'swap_orders', ORDER_ROW);
    insertRow(raw, 'swap_fills', FILL_ROW);
    return raw;
  };

  test('the simulation row used below is accepted as it stands, once', () => {
    const raw = withFill();
    expect(insertRow(raw, 'swap_fill_simulations', SIMULATION_ROW).changes).toBe(1);
    expect(() => insertRow(raw, 'swap_fill_simulations', SIMULATION_ROW)).toThrow(
      /UNIQUE constraint failed/,
    );
    raw.close();
  });

  test('refuses a simulation for a fill that does not exist', () => {
    const raw = rawAfterCreate();
    insertRow(raw, 'swap_orders', ORDER_ROW);
    expect(() => insertRow(raw, 'swap_fill_simulations', SIMULATION_ROW)).toThrow(
      /FOREIGN KEY constraint failed/,
    );
    raw.close();
  });

  test.each([
    ['output_received', 0n],
    ['fee_lamports', 0n],
    ['rent_lamports', -1n],
    ['units_consumed', -1n],
    ['simulated_at_slot', -1n],
    ['wallet', 'A'.repeat(31)],
    ['wallet', 'A'.repeat(45)],
  ])('refuses a simulation whose %s is %s', (column, value) => {
    const raw = withFill();
    expect(() =>
      insertRow(raw, 'swap_fill_simulations', { ...SIMULATION_ROW, [column]: value }),
    ).toThrow(/CHECK constraint failed/);
    raw.close();
  });

  test.each([
    ['input_spent'],
    ['output_received'],
    ['fee_lamports'],
    ['rent_lamports'],
    ['units_consumed'],
    ['simulated_at_slot'],
  ])('refuses a simulation with no %s, or with text for it', (column) => {
    const raw = withFill();
    expect(() =>
      insertRow(raw, 'swap_fill_simulations', { ...SIMULATION_ROW, [column]: null }),
    ).toThrow(/NOT NULL constraint failed/);
    expect(() =>
      insertRow(raw, 'swap_fill_simulations', { ...SIMULATION_ROW, [column]: 'many' }),
    ).toThrow(/cannot store TEXT value in INTEGER column/);
    raw.close();
  });

  // Two real addresses, the shortest and the longest one can be written: 32 and 44 characters.
  test.each([
    ['11111111111111111111111111111111'],
    ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'],
  ])('accepts a simulation for the wallet %s', (wallet) => {
    const raw = withFill();
    expect(isAddress(wallet)).toBe(true);
    expect([32, 44]).toContain(wallet.length);
    expect(insertRow(raw, 'swap_fill_simulations', { ...SIMULATION_ROW, wallet }).changes).toBe(1);
    raw.close();
  });

  test('refuses a simulation with no wallet', () => {
    const raw = withFill();
    expect(() =>
      insertRow(raw, 'swap_fill_simulations', { ...SIMULATION_ROW, wallet: null }),
    ).toThrow(/NOT NULL constraint failed/);
    raw.close();
  });

  test('refuses a second fill for the same order', () => {
    const raw = rawAfterCreate();
    insertRow(raw, 'swap_orders', ORDER_ROW);
    insertRow(raw, 'swap_fills', FILL_ROW);
    expect(() => insertRow(raw, 'swap_fills', { ...FILL_ROW, quoted_output_amount: 2n })).toThrow(
      /UNIQUE constraint failed/,
    );
    raw.close();
  });

  test.each([
    ['swap_orders', ORDER_ROW, 'input_amount'],
    ['swap_fills', FILL_ROW, 'filled_at_ms'],
  ])('%s refuses text where a whole number belongs', (table, row, column) => {
    const raw = rawAfterCreate();
    if (table === 'swap_fills') insertRow(raw, 'swap_orders', ORDER_ROW);
    expect(() => insertRow(raw, table, { ...row, [column]: 'many' })).toThrow(
      /cannot store TEXT value in INTEGER column/,
    );
    raw.close();
  });
});
