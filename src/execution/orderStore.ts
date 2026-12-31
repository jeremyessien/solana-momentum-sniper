import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import type { Logger } from '../infrastructure/logger/logger.js';
import { openDatabase } from '../infrastructure/store/openDatabase.js';
import { err, ok, type Result } from '../shared/result.js';
import type { SwapOrder } from '../shared/swapOrder.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
// Written into the file's header by the first migration: "MSOD".
export const ORDERS_APPLICATION_ID = 0x4d53_4f44;

// What the node's simulation of the swap moved, for a fill made on behalf of a wallet that exists.
export type FillSimulation = {
  readonly wallet: string;
  // In the smallest unit of the token sold, and of the token bought.
  readonly inputSpent: bigint;
  readonly outputReceived: bigint;
  readonly feeLamports: bigint;
  // Lamports that went into token accounts the swap made for the wallet.
  readonly rentLamports: bigint;
  // Compute units the simulation used. The same swap uses a different number from one moment to
  // the next, so this is a sample and not a limit.
  readonly unitsConsumed: bigint;
  readonly slot: bigint;
};

export type PaperFill = {
  readonly quotedOutputAmount: bigint;
  readonly worstCaseOutputAmount: bigint;
  readonly priceImpactFraction: number;
  readonly routeLabels: readonly string[];
  readonly filledAtMs: number;
  // Absent for a fill recorded from a quote alone.
  readonly simulation?: FillSimulation;
};

export type RecordedFill = { readonly order: SwapOrder; readonly fill: PaperFill };

// Errors are the database's own message (locked, full, damaged).
export type OrderStore = {
  readonly findFill: (orderId: string) => Result<RecordedFill | undefined, string>;
  // 'already_filled' means another run recorded this id first; nothing was written.
  readonly recordPaperFill: (
    order: SwapOrder,
    fill: PaperFill,
  ) => Result<'recorded' | 'already_filled', string>;
  readonly close: () => void;
};

type FillRow = {
  readonly id: string;
  readonly input_mint: string;
  readonly output_mint: string;
  readonly input_amount: bigint;
  readonly minimum_output_amount: bigint;
  readonly maximum_output_amount: bigint;
  readonly max_slippage_bps: bigint;
  readonly quoted_output_amount: bigint;
  readonly worst_case_output_amount: bigint;
  readonly price_impact_fraction: number;
  readonly route: string;
  readonly filled_at_ms: bigint;
  // All null for a fill that was not simulated.
  readonly wallet: string | null;
  readonly input_spent: bigint | null;
  readonly output_received: bigint | null;
  readonly fee_lamports: bigint | null;
  readonly rent_lamports: bigint | null;
  readonly units_consumed: bigint | null;
  readonly simulated_at_slot: bigint | null;
};

const simulationOf = (row: FillRow): FillSimulation | undefined => {
  const {
    wallet,
    input_spent: inputSpent,
    output_received: outputReceived,
    fee_lamports: feeLamports,
    rent_lamports: rentLamports,
    units_consumed: unitsConsumed,
    simulated_at_slot: slot,
  } = row;
  if (
    wallet === null ||
    inputSpent === null ||
    outputReceived === null ||
    feeLamports === null ||
    rentLamports === null ||
    unitsConsumed === null ||
    slot === null
  ) {
    return undefined;
  }
  return { wallet, inputSpent, outputReceived, feeLamports, rentLamports, unitsConsumed, slot };
};

const attempt = <T>(action: () => T): Result<T, string> => {
  try {
    return ok(action());
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e));
  }
};

const SQLITE_MAGIC = 'SQLite format 3\u0000';
const APPLICATION_ID_OFFSET = 68;

// Reads the stamp from the file's first bytes without opening it as a database. Opening one makes
// SQLite finish whatever a crashed writer left behind, and a file that is not ours is left as it is.
const fileCarriesTheStamp = (path: string): boolean => {
  // Opening a named pipe would wait for ever for something to write to it.
  if (!statSync(path).isFile()) return false;
  // A shorter file leaves the rest as zeros, which match neither test below.
  const header = Buffer.alloc(APPLICATION_ID_OFFSET + 4);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, header, 0, header.length, 0);
  } finally {
    closeSync(fd);
  }
  return (
    header.toString('latin1', 0, SQLITE_MAGIC.length) === SQLITE_MAGIC &&
    header.readUInt32BE(APPLICATION_ID_OFFSET) === ORDERS_APPLICATION_ID
  );
};

const carriesTheStamp = (db: Database.Database): boolean =>
  Number(db.pragma('application_id', { simple: true })) === ORDERS_APPLICATION_ID;

const clearUnfinished = (path: string): void => {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    rmSync(`${path}.creating${suffix}`, { force: true });
  }
};

// Built under another name and given its real one only when complete, so the path never holds a
// half-made database and an --init that was cut short can simply be run again.
const createDatabaseFile = (path: string, logger: Logger, migrationsDir: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  // SQLite would read these as part of whatever database appears at the path.
  const leftovers = ['-wal', '-shm', '-journal']
    .map((suffix) => `${path}${suffix}`)
    .filter((file) => existsSync(file));
  if (leftovers.length > 0) {
    const names = leftovers.map((file) => basename(file)).join(', ');
    throw new Error(`${names} from an earlier database would be read into it; move them away`);
  }
  const unfinished = `${path}.creating`;
  clearUnfinished(path);
  try {
    const fresh = openDatabase({ path: unfinished, logger, migrationsDir });
    try {
      if (!carriesTheStamp(fresh)) {
        throw new Error('the new file came out unstamped; the installation looks incomplete');
      }
      // Out of WAL mode, so that the one file holds everything before it gets its name. SQLite
      // refuses this while anything else has the file open.
      if (fresh.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
        throw new Error('the new file could not be completed');
      }
    } finally {
      fresh.close();
    }
    // A link, unlike a rename, fails when something has appeared at the path meanwhile.
    linkSync(unfinished, path);
  } finally {
    clearUnfinished(path);
  }
};

const prepareStore = (db: Database.Database): OrderStore => {
  const selectFill = db.prepare<[string], FillRow>(
    `SELECT o.id, o.input_mint, o.output_mint, o.input_amount, o.minimum_output_amount,
            o.maximum_output_amount, o.max_slippage_bps,
            f.quoted_output_amount, f.worst_case_output_amount, f.price_impact_fraction, f.route,
            f.filled_at_ms,
            s.wallet, s.input_spent, s.output_received, s.fee_lamports, s.rent_lamports,
            s.units_consumed, s.simulated_at_slot
       FROM swap_orders o
       JOIN swap_fills f ON f.order_id = o.id
       LEFT JOIN swap_fill_simulations s ON s.order_id = f.order_id
      WHERE o.id = ?`,
  );
  const insertOrder = db.prepare(
    `INSERT INTO swap_orders
       (id, input_mint, output_mint, input_amount, minimum_output_amount, maximum_output_amount,
        max_slippage_bps, mode, recorded_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'paper', ?)
     ON CONFLICT (id) DO NOTHING`,
  );
  const insertFill = db.prepare(
    `INSERT INTO swap_fills
       (order_id, mode, quoted_output_amount, worst_case_output_amount, price_impact_fraction,
        route, filled_at_ms)
     VALUES (?, 'paper', ?, ?, ?, ?, ?)`,
  );
  const insertSimulation = db.prepare(
    `INSERT INTO swap_fill_simulations
       (order_id, wallet, input_spent, output_received, fee_lamports, rent_lamports,
        units_consumed, simulated_at_slot)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const readFill = (orderId: string): RecordedFill | undefined => {
    const row = selectFill.get(orderId);
    if (row === undefined) return undefined;
    const simulation = simulationOf(row);
    return {
      order: {
        id: row.id,
        inputMint: row.input_mint,
        outputMint: row.output_mint,
        inputAmount: row.input_amount,
        minimumOutputAmount: row.minimum_output_amount,
        maximumOutputAmount: row.maximum_output_amount,
        maxSlippageBps: Number(row.max_slippage_bps),
      },
      fill: {
        quotedOutputAmount: row.quoted_output_amount,
        worstCaseOutputAmount: row.worst_case_output_amount,
        priceImpactFraction: row.price_impact_fraction,
        routeLabels: JSON.parse(row.route) as string[],
        filledAtMs: Number(row.filled_at_ms),
        ...(simulation === undefined ? {} : { simulation }),
      },
    };
  };

  // The order row's primary key is what stops a second fill: the insert changes nothing when the id
  // is already there. The rows go in together or not at all.
  const record = db.transaction((order: SwapOrder, fill: PaperFill): boolean => {
    const inserted = insertOrder.run(
      order.id,
      order.inputMint,
      order.outputMint,
      order.inputAmount,
      order.minimumOutputAmount,
      order.maximumOutputAmount,
      BigInt(order.maxSlippageBps),
      BigInt(fill.filledAtMs),
    );
    if (inserted.changes === 0) return false;
    insertFill.run(
      order.id,
      fill.quotedOutputAmount,
      fill.worstCaseOutputAmount,
      fill.priceImpactFraction,
      JSON.stringify(fill.routeLabels),
      BigInt(fill.filledAtMs),
    );
    const { simulation } = fill;
    if (simulation !== undefined) {
      insertSimulation.run(
        order.id,
        simulation.wallet,
        simulation.inputSpent,
        simulation.outputReceived,
        simulation.feeLamports,
        simulation.rentLamports,
        simulation.unitsConsumed,
        simulation.slot,
      );
    }
    return true;
  });

  return {
    findFill: (orderId) => attempt(() => readFill(orderId)),
    recordPaperFill: (order, fill) =>
      attempt(() => (record.immediate(order, fill) ? 'recorded' : 'already_filled')),
    close: () => db.close(),
  };
};

// "Filled once only" holds per database file. So a missing file is an error unless create is set,
// and a file that exists must already be an orders database: a mistyped or moved path must not
// quietly start a second, empty record, or add these tables to some other database.
export const openOrderStore = (deps: {
  readonly path: string;
  readonly logger: Logger;
  readonly create?: boolean;
  readonly migrationsDir?: string;
}): Result<OrderStore, string> => {
  const migrationsDir = deps.migrationsDir ?? MIGRATIONS_DIR;
  if (!existsSync(deps.path)) {
    if (deps.create !== true) return err(`there is no orders database at ${deps.path}`);
    const created = attempt(() => createDatabaseFile(deps.path, deps.logger, migrationsDir));
    if (created.kind === 'err') return err(`${deps.path} was not created: ${created.error}`);
  }
  const stamped = attempt(() => fileCarriesTheStamp(deps.path));
  if (stamped.kind === 'err') return err(`${deps.path} could not be read: ${stamped.error}`);
  if (!stamped.value) return err(`${deps.path} is not an orders database`);
  if (deps.create === true) {
    // A kill between giving the new file its name and dropping the working name leaves both.
    const tidied = attempt(() => clearUnfinished(deps.path));
    if (tidied.kind === 'err') {
      return err(`${deps.path}.creating could not be cleared: ${tidied.error}`);
    }
  }
  return attempt(() => {
    // Checked once more on the connection that is kept, which also sees what is still in the
    // write-ahead log, and a file that has gone missing since is not made again.
    const db = openDatabase({
      path: deps.path,
      logger: deps.logger,
      migrationsDir,
      fileMustExist: true,
      inspect: (opened) => {
        if (!carriesTheStamp(opened)) throw new Error(`${deps.path} is not an orders database`);
      },
    });
    try {
      return prepareStore(db);
    } catch (e) {
      db.close();
      throw e;
    }
  });
};
