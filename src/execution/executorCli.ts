import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { generateKeyPairSigner } from '@solana/kit';
import type { Clock } from '../infrastructure/clock/clock.js';
import { createJupiterBuildClient } from '../infrastructure/jupiter/jupiterBuildClient.js';
import type { Logger, LoggerConfig } from '../infrastructure/logger/logger.js';
import { createSwapSimulationRpc } from '../infrastructure/solana/swapSimulationRpc.js';
import { acquireProcessLock } from '../infrastructure/store/processLock.js';
import { loadExecutorConfig, maxPriceImpactFraction } from './executorConfig.js';
import { parseOrderFile } from './orderFile.js';
import { openOrderStore } from './orderStore.js';
import { type OrderTaker, placePaperOrder } from './placePaperOrder.js';
import { everyOrderFilled, type OrderResult, runExecutor } from './runExecutor.js';
import { MAX_COMPUTE_UNIT_LIMIT } from './verification/assembleSwapTransaction.js';
import { simulateSwap } from './verification/simulateSwap.js';

// A reason is free text and can name the wallet, one of its token accounts or a program in full: a
// node's error message does, and so does a refusal that says which account moved. The report on
// stdout keeps them whole. The log gets each one cut to its ends, because the standards keep whole
// addresses out of logs.
const ADDRESS = /[1-9A-HJ-NP-Za-km-z]{32,44}/g;
const shortened = (address: string): string => `${address.slice(0, 4)}…${address.slice(-4)}`;
const forTheLog = (result: OrderResult): OrderResult =>
  result.reason === undefined
    ? result
    : { ...result, reason: result.reason.replace(ADDRESS, shortened) };

// Without a key the quote service counts five requests in any ten seconds (its reply headers, 29 Dec
// 2026). Three seconds apart is at most four, which leaves one for a run started just before.
export const QUOTE_PACE_MS = 3_000;

// None of these is a code Node uses by itself (1 for a crash, for one), so each means what it says.
// Any other code means the run broke before it could report.
export const EXIT_ALL_FILLED = 0;
export const EXIT_NOT_ALL_FILLED = 20;
// Bad arguments, settings or order file, no usable database, or another run in progress.
export const EXIT_NOTHING_ATTEMPTED = 21;
export const EXIT_STOPPED_ON_ERROR = 22;

export const USAGE =
  'usage: node dist/executor.js <order file>   or   node dist/executor.js --init';

export type ExecutorOutput =
  | { readonly results: readonly OrderResult[] }
  | { readonly database: string; readonly status: 'ready' }
  | { readonly error: readonly string[] };

export type ExecutorRun = { readonly exitCode: number; readonly output: ExecutorOutput };

export type ExecutorCliDeps = {
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly clock: Clock;
  readonly makeLogger: (level: LoggerConfig['level']) => Logger;
  readonly signal: AbortSignal;
  readonly fetchImpl?: typeof fetch;
};

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const nothingAttempted = (...issues: string[]): ExecutorRun => ({
  exitCode: EXIT_NOTHING_ATTEMPTED,
  output: { error: issues },
});

// The same file reached through a symbolic link must lead to the same lock and the same record. The
// file may not exist yet, so then its folder is resolved.
const resolvePath = (path: string): string => {
  if (!existsSync(path)) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
      throw new Error('it is a link to a file that does not exist');
    }
    return join(realpathSync(dirname(path)), basename(path));
  }
  const resolved = realpathSync(path);
  // The settings refuse such a name as written, but a link can still lead to one, and the database
  // library would open the name without the space.
  if (resolved !== resolved.trim()) {
    throw new Error('it leads to a file whose name ends in a space');
  }
  return resolved;
};

const run = async (deps: ExecutorCliDeps): Promise<ExecutorRun> => {
  const [first, ...extra] = deps.args;
  if (first === undefined || extra.length > 0) return nothingAttempted(USAGE);

  const loaded = loadExecutorConfig(deps.env);
  if (loaded.kind === 'err') {
    return nothingAttempted(...loaded.error.issues.map((issue) => `settings: ${issue}`));
  }
  const config = loaded.value;
  const logger = deps.makeLogger(config.LOG_LEVEL);
  const givenPath = config.EXECUTOR_DATABASE_PATH;
  const creating = first === '--init';

  let orders: Parameters<typeof runExecutor>[0]['orders'] = [];
  if (creating) {
    try {
      mkdirSync(dirname(givenPath), { recursive: true });
    } catch (e) {
      return nothingAttempted(`the folder for ${givenPath} could not be made: ${messageOf(e)}`);
    }
  } else {
    let text: string;
    try {
      text = readFileSync(first, 'utf8');
    } catch (e) {
      return nothingAttempted(`could not read ${first}: ${messageOf(e)}`);
    }
    const parsed = parseOrderFile(text, config.EXECUTOR_MAX_SELL_AMOUNTS);
    if (parsed.kind === 'err') return nothingAttempted(...parsed.error.issues);
    orders = parsed.value;
    if (!existsSync(givenPath)) {
      return nothingAttempted(
        `there is no orders database at ${givenPath}; create it once with --init`,
      );
    }
  }
  let databasePath: string;
  try {
    databasePath = resolvePath(givenPath);
  } catch (e) {
    return nothingAttempted(`${givenPath} cannot be used: ${messageOf(e)}`);
  }

  // One run at a time per database: two would share the quote service's rate limit and race to
  // record the same ids.
  const lock = acquireProcessLock(`${databasePath}.instance-lock`);
  if (lock.kind === 'err') {
    return nothingAttempted(`the run lock could not be taken: ${lock.error}`);
  }
  try {
    const opened = openOrderStore({ path: databasePath, logger, create: creating });
    if (opened.kind === 'err') {
      return nothingAttempted(`the orders database could not be opened: ${opened.error}`);
    }
    const store = opened.value;
    try {
      if (creating) {
        return { exitCode: EXIT_ALL_FILLED, output: { database: databasePath, status: 'ready' } };
      }
      const { simulation } = config;
      let taker: OrderTaker;
      if (simulation === undefined) {
        // Quotes are asked for on behalf of an address made up for this run. Its private half
        // cannot be exported and is dropped here, so nothing in this process could sign.
        taker = { kind: 'stand_in', address: (await generateKeyPairSigner()).address };
        logger.info('orders are filled from quotes alone; nothing is simulated');
      } else {
        // Only the wallet's public address is known here, so nothing in this process could sign.
        const rpc = createSwapSimulationRpc({
          url: simulation.rpcUrl,
          ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
        });
        taker = {
          kind: 'wallet',
          address: simulation.wallet,
          // One pass at the widest limit a transaction may ask for. The fee recorded is then the
          // most this swap could cost at the price it bids; a tighter limit belongs with sending.
          simulate: (swap, signal) =>
            simulateSwap({ rpc }, swap, { computeUnitLimit: MAX_COMPUTE_UNIT_LIMIT }, signal),
        };
        // Enough of the address to tell wallets apart. The node's address can carry a key and is
        // never logged at all.
        logger.info(
          { wallet: shortened(simulation.wallet) },
          'orders are simulated for this wallet',
        );
      }
      const client = createJupiterBuildClient({
        baseUrl: config.JUPITER_API_BASE_URL,
        pacing: { minIntervalMs: QUOTE_PACE_MS, clock: deps.clock },
        ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
      });
      const results = await runExecutor({
        orders,
        place: (order, signal) =>
          placePaperOrder(
            {
              client,
              store,
              nowMs: () => deps.clock.now().getTime(),
              taker,
              maxPriceImpactFraction: maxPriceImpactFraction(config),
              maxComputeUnitPrice: BigInt(config.EXECUTOR_MAX_COMPUTE_UNIT_PRICE),
            },
            order,
            signal,
          ),
        signal: deps.signal,
      });
      for (const result of results) logger.info({ ...forTheLog(result) }, 'paper order');
      return {
        exitCode: everyOrderFilled(results) ? EXIT_ALL_FILLED : EXIT_NOT_ALL_FILLED,
        output: { results },
      };
    } finally {
      store.close();
    }
  } finally {
    lock.value.release();
  }
};

// Always answers with something to print and a code to exit with; it does not throw.
export const runExecutorCli = async (deps: ExecutorCliDeps): Promise<ExecutorRun> => {
  try {
    return await run(deps);
  } catch (e) {
    return {
      exitCode: EXIT_STOPPED_ON_ERROR,
      output: { error: [`stopped on an error: ${messageOf(e)}`] },
    };
  }
};
