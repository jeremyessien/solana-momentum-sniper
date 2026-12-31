import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAddress } from '@solana/kit';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Clock } from '../infrastructure/clock/clock.js';
import { createLogger } from '../infrastructure/logger/logger.js';
import { acquireProcessLock } from '../infrastructure/store/processLock.js';
import {
  EXIT_ALL_FILLED,
  EXIT_NOT_ALL_FILLED,
  EXIT_NOTHING_ATTEMPTED,
  EXIT_STOPPED_ON_ERROR,
  type ExecutorCliDeps,
  type ExecutorRun,
  QUOTE_PACE_MS,
  runExecutorCli,
  USAGE,
} from './executorCli.js';
import type { OrderResult } from './runExecutor.js';
import {
  type Exchange,
  loadSimulation,
  type RecordedName,
  RPC_URL,
  replayingFetch,
} from './verification/simulationFixture.testkit.js';
import { deriveTokenAccount } from './verification/verifySwapInstructions.js';

// The real lock, with a moment just before it is taken where a test can act as some other program.
const seam = vi.hoisted(() => ({ beforeLock: (): void => {} }));
vi.mock('../infrastructure/store/processLock.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../infrastructure/store/processLock.js')>();
  const acquireProcessLock: typeof real.acquireProcessLock = (path) => {
    seam.beforeLock();
    return real.acquireProcessLock(path);
  };
  return { ...real, acquireProcessLock };
});

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WSOL = 'So11111111111111111111111111111111111111112';
// A real reply, captured on 29 Dec 2026, to "sell 10 USDC for SOL at 50 bps".
const REPLY = readFileSync(
  join(
    dirname(fileURLToPath(import.meta.url)),
    '../infrastructure/jupiter/fixtures/build-usdc-sol.json',
  ),
  'utf8',
);
const NOW = new Date('2026-12-29T10:00:00.000Z');
// The address the reply was captured for.
const CAPTURE_WALLET = '2SGBHU73wogxaVfXdvWQ3KSBFwGNiFann5kfZsMh5v9K';

// Answers as the aggregator does, with instructions for whoever asks: the capture wallet and its two
// token accounts are swapped for the asker's.
const replyFor = async (taker: string, body: string): Promise<string> => {
  let text = body.replaceAll(CAPTURE_WALLET, taker);
  for (const mint of [USDC, WSOL]) {
    text = text.replaceAll(
      await deriveTokenAccount(CAPTURE_WALLET, mint),
      await deriveTokenAccount(taker, mint),
    );
  }
  return text;
};

const dirs: string[] = [];
afterEach(() => {
  seam.beforeLock = () => {};
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const order = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  sell: USDC,
  buy: WSOL,
  sellAmount: '10000000',
  minBuyAmount: '166000000',
  maxBuyAmount: '168000000',
  maxSlippageBps: 50,
  ...over,
});

const world = (options: { reply?: string; status?: number } = {}) => {
  // Resolved, because the temp folder is itself behind a link on macOS.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'moonscout-executor-')));
  dirs.push(dir);
  const database = join(dir, 'data', 'orders.db');
  const requests: URL[] = [];
  const sleeps: number[] = [];
  const clock: Clock = {
    now: () => NOW,
    monotonicMs: () => 0,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  };
  const fetchImpl = (async (url: string | URL | Request) => {
    const asked = new URL(String(url));
    requests.push(asked);
    const body = await replyFor(asked.searchParams.get('taker') ?? '', options.reply ?? REPLY);
    return new Response(body, { status: options.status ?? 200 });
  }) as typeof fetch;
  const env: NodeJS.ProcessEnv = {
    EXECUTOR_DATABASE_PATH: database,
    EXECUTOR_MAX_SELL_AMOUNTS: `${USDC}=15000000,${WSOL}=300000000`,
  };
  const orderFile = (...orders: Record<string, unknown>[]): string => {
    const path = join(dir, `orders-${readdirSync(dir).length}.json`);
    writeFileSync(path, JSON.stringify({ orders }));
    return path;
  };
  const cli = (args: string[], over: Partial<ExecutorCliDeps> = {}): Promise<ExecutorRun> =>
    runExecutorCli({
      args,
      env,
      clock,
      makeLogger: (level) => createLogger({ level, isDevelopment: false }, { write: () => {} }),
      signal: new AbortController().signal,
      fetchImpl,
      ...over,
    });
  return { dir, database, requests, sleeps, env, orderFile, cli };
};

const resultsOf = (run: ExecutorRun): readonly OrderResult[] =>
  'results' in run.output ? run.output.results : [];
const errorsOf = (run: ExecutorRun): readonly string[] =>
  'error' in run.output ? run.output.error : [];

test('the exit codes are the documented ones, none of them a code Node exits with by itself', () => {
  expect([
    EXIT_ALL_FILLED,
    EXIT_NOT_ALL_FILLED,
    EXIT_NOTHING_ATTEMPTED,
    EXIT_STOPPED_ON_ERROR,
  ]).toEqual([0, 20, 21, 22]);
});

describe('before anything is attempted', () => {
  test.each([
    ['no arguments', []],
    ['two arguments', ['a.json', 'b.json']],
  ])('%s prints the usage', async (_name, args) => {
    const run = await world().cli(args);
    expect(run).toEqual({ exitCode: EXIT_NOTHING_ATTEMPTED, output: { error: [USAGE] } });
  });

  test('missing settings are named', async () => {
    const w = world();
    const run = await w.cli([w.orderFile(order('a:1'))], { env: {} });
    expect(run.exitCode).toBe(EXIT_NOTHING_ATTEMPTED);
    expect(errorsOf(run)).toEqual([
      'settings: EXECUTOR_DATABASE_PATH: EXECUTOR_DATABASE_PATH is required',
      'settings: EXECUTOR_MAX_SELL_AMOUNTS: EXECUTOR_MAX_SELL_AMOUNTS is required',
    ]);
  });

  test('an order file that cannot be read is named', async () => {
    const w = world();
    await w.cli(['--init']);
    const run = await w.cli([join(w.dir, 'nope.json')]);
    expect(run.exitCode).toBe(EXIT_NOTHING_ATTEMPTED);
    expect(errorsOf(run)[0]).toMatch(/^could not read .*nope\.json: ENOENT/);
  });

  test('a bad order file is refused before the database is touched or a price is asked', async () => {
    const w = world();
    const run = await w.cli([w.orderFile(order('a:1'), order('a:1'))]);
    expect(run).toEqual({
      exitCode: EXIT_NOTHING_ATTEMPTED,
      output: { error: ['orders.1.id: "a:1" appears twice'] },
    });
    expect(existsSync(dirname(w.database))).toBe(false);
    expect(w.requests).toEqual([]);
  });

  test('an order for a token the settings do not allow is refused', async () => {
    const w = world();
    await w.cli(['--init']);
    const cbBtc = 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij';
    const run = await w.cli([w.orderFile(order('a:1', { buy: cbBtc }))]);
    expect(run).toEqual({
      exitCode: EXIT_NOTHING_ATTEMPTED,
      output: { error: [`orders.0.buy: ${cbBtc} is not on the allowed list`] },
    });
    expect(w.requests).toEqual([]);
  });

  test('an order selling more than the settings allow is refused', async () => {
    const w = world();
    await w.cli(['--init']);
    const run = await w.cli([w.orderFile(order('a:1', { sellAmount: '15000001' }))]);
    expect(run).toEqual({
      exitCode: EXIT_NOTHING_ATTEMPTED,
      output: {
        error: ['orders.0.sellAmount: 15000001 is above the limit of 15000000 for this token'],
      },
    });
    expect(w.requests).toEqual([]);
  });

  test.each([
    ['a normal run', (file: string) => [file]],
    ['--init', () => ['--init']],
  ])('%s refuses an empty file where the database should be, and leaves it empty', async (_name, args) => {
    const w = world();
    mkdirSync(dirname(w.database));
    writeFileSync(w.database, '');
    const run = await w.cli(args(w.orderFile(order('a:1'))));
    expect(run).toEqual({
      exitCode: EXIT_NOTHING_ATTEMPTED,
      output: {
        error: [`the orders database could not be opened: ${w.database} is not an orders database`],
      },
    });
    expect(readFileSync(w.database)).toHaveLength(0);
    expect(w.requests).toEqual([]);
  });

  // Root can write anywhere, so the folder below would not stop it.
  test.skipIf(process.getuid?.() === 0)(
    'a folder that cannot be written is reported as that, not as another run',
    async () => {
      const w = world();
      const locked = join(w.dir, 'locked');
      mkdirSync(locked, { mode: 0o555 });
      try {
        const env = { ...w.env, EXECUTOR_DATABASE_PATH: join(locked, 'orders.db') };
        const run = await w.cli(['--init'], { env });
        expect(run.exitCode).toBe(EXIT_NOTHING_ATTEMPTED);
        expect(errorsOf(run)[0]).toMatch(/^the run lock could not be taken: could not open /);
      } finally {
        chmodSync(locked, 0o755);
      }
    },
  );

  test('a missing database is not made on the quiet', async () => {
    const w = world();
    const run = await w.cli([w.orderFile(order('a:1'))]);
    expect(run).toEqual({
      exitCode: EXIT_NOTHING_ATTEMPTED,
      output: {
        error: [`there is no orders database at ${w.database}; create it once with --init`],
      },
    });
    expect(existsSync(dirname(w.database))).toBe(false);
    expect(w.requests).toEqual([]);
  });

  test('a database that vanishes after it was found is not made again', async () => {
    const w = world();
    await w.cli(['--init']);
    seam.beforeLock = () => rmSync(w.database);
    const run = await w.cli([w.orderFile(order('a:1'))]);
    expect(run.exitCode).toBe(EXIT_NOTHING_ATTEMPTED);
    expect(errorsOf(run)).toEqual([
      `the orders database could not be opened: there is no orders database at ${w.database}`,
    ]);
    expect(existsSync(w.database)).toBe(false);
    expect(w.requests).toEqual([]);
  });

  test('a run is turned away while the lock beside the database is held', async () => {
    const w = world();
    await w.cli(['--init']);
    const held = acquireProcessLock(`${w.database}.instance-lock`);
    if (held.kind !== 'ok') throw new Error(held.error);
    try {
      const run = await w.cli([w.orderFile(order('a:1'))]);
      expect(run.exitCode).toBe(EXIT_NOTHING_ATTEMPTED);
      expect(errorsOf(run)[0]).toMatch(/^the run lock could not be taken: another process holds /);
      expect(w.requests).toEqual([]);
    } finally {
      held.value.release();
    }
    expect((await w.cli([w.orderFile(order('a:1'))])).exitCode).toBe(EXIT_ALL_FILLED);
  });

  test('--init is turned away too while the lock is held, and makes nothing', async () => {
    const w = world();
    mkdirSync(dirname(w.database), { recursive: true });
    const held = acquireProcessLock(`${w.database}.instance-lock`);
    if (held.kind !== 'ok') throw new Error(held.error);
    try {
      const run = await w.cli(['--init']);
      expect(run.exitCode).toBe(EXIT_NOTHING_ATTEMPTED);
      expect(errorsOf(run)[0]).toMatch(/^the run lock could not be taken: another process holds /);
      // Only the lock and the journal it keeps while held; no database, finished or not.
      const others = readdirSync(dirname(w.database)).filter(
        (name) => !name.startsWith('orders.db.instance-lock'),
      );
      expect(others).toEqual([]);
    } finally {
      held.value.release();
    }
    expect((await w.cli(['--init'])).exitCode).toBe(EXIT_ALL_FILLED);
  });

  test('a refusal names the file a link leads to', async () => {
    const w = world();
    mkdirSync(dirname(w.database), { recursive: true });
    writeFileSync(w.database, '');
    const link = join(w.dir, 'link-to-orders.db');
    symlinkSync(w.database, link);
    expect(await w.cli(['--init'], { env: { ...w.env, EXECUTOR_DATABASE_PATH: link } })).toEqual({
      exitCode: EXIT_NOTHING_ATTEMPTED,
      output: {
        error: [`the orders database could not be opened: ${w.database} is not an orders database`],
      },
    });
  });

  test('a link to a file whose name ends in a space is refused', async () => {
    const w = world();
    await w.cli(['--init']);
    const spaced = `${w.database} `;
    copyFileSync(w.database, spaced);
    const link = join(w.dir, 'link-to-orders.db');
    symlinkSync(spaced, link);
    const run = await w.cli([w.orderFile(order('a:1'))], {
      env: { ...w.env, EXECUTOR_DATABASE_PATH: link },
    });
    expect(run).toEqual({
      exitCode: EXIT_NOTHING_ATTEMPTED,
      output: { error: [`${link} cannot be used: it leads to a file whose name ends in a space`] },
    });
    expect(w.requests).toEqual([]);
  });

  test('the same database reached through a link shares the lock and the record', async () => {
    const w = world();
    await w.cli(['--init']);
    const link = join(w.dir, 'link-to-orders.db');
    symlinkSync(w.database, link);
    const viaLink = { ...w.env, EXECUTOR_DATABASE_PATH: link };

    const held = acquireProcessLock(`${w.database}.instance-lock`);
    if (held.kind !== 'ok') throw new Error(held.error);
    try {
      const run = await w.cli([w.orderFile(order('a:1'))], { env: viaLink });
      expect(run.exitCode).toBe(EXIT_NOTHING_ATTEMPTED);
    } finally {
      held.value.release();
    }

    const file = w.orderFile(order('a:1'));
    expect(resultsOf(await w.cli([file], { env: viaLink })).map((r) => r.status)).toEqual([
      'filled',
    ]);
    expect(resultsOf(await w.cli([file])).map((r) => r.status)).toEqual(['already_filled']);
  });
});

describe('--init', () => {
  test('a database under a linked folder is made, locked and reported at its real place', async () => {
    const w = world();
    mkdirSync(join(w.dir, 'real'));
    symlinkSync(join(w.dir, 'real'), join(w.dir, 'linked'));
    const env = { ...w.env, EXECUTOR_DATABASE_PATH: join(w.dir, 'linked', 'orders.db') };
    expect(await w.cli(['--init'], { env })).toEqual({
      exitCode: EXIT_ALL_FILLED,
      output: { database: join(w.dir, 'real', 'orders.db'), status: 'ready' },
    });
    expect(readdirSync(join(w.dir, 'real')).sort()).toEqual([
      'orders.db',
      'orders.db.instance-lock',
    ]);
  });

  test('a link to a file that does not exist is refused, and nothing is made behind it', async () => {
    const w = world();
    const link = join(w.dir, 'link.db');
    symlinkSync(join(w.dir, 'nowhere.db'), link);
    const env = { ...w.env, EXECUTOR_DATABASE_PATH: link };
    expect(await w.cli(['--init'], { env })).toEqual({
      exitCode: EXIT_NOTHING_ATTEMPTED,
      output: { error: [`${link} cannot be used: it is a link to a file that does not exist`] },
    });
    expect(readdirSync(w.dir)).toEqual(['link.db']);
  });

  test('makes the database and its folder, and is safe to repeat', async () => {
    const w = world();
    const ready = {
      exitCode: EXIT_ALL_FILLED,
      output: { database: w.database, status: 'ready' },
    };
    expect(await w.cli(['--init'])).toEqual(ready);
    expect(existsSync(w.database)).toBe(true);
    await w.cli([w.orderFile(order('a:1'))]);
    expect(await w.cli(['--init'])).toEqual(ready);
    expect(resultsOf(await w.cli([w.orderFile(order('a:1'))])).map((r) => r.status)).toEqual([
      'already_filled',
    ]);
  });
});

describe('filling orders', () => {
  test('an order is priced once, recorded, and answered from the record on a rerun', async () => {
    const w = world();
    await w.cli(['--init']);
    const file = w.orderFile(order('a:1'));
    const filled = {
      id: 'a:1',
      mode: 'paper',
      quotedOutputAmount: '167237896',
      worstCaseOutputAmount: '166401706',
      priceImpactFraction: 0,
      route: ['Dynamic Swap'],
      filledAtMs: NOW.getTime(),
    };
    expect(await w.cli([file])).toEqual({
      exitCode: EXIT_ALL_FILLED,
      output: { results: [{ ...filled, status: 'filled' }] },
    });
    expect(await w.cli([file])).toEqual({
      exitCode: EXIT_ALL_FILLED,
      output: { results: [{ ...filled, status: 'already_filled' }] },
    });
    expect(w.requests).toHaveLength(1);
  });

  test('the price is asked for an address made up for that run', async () => {
    const w = world();
    await w.cli(['--init']);
    await w.cli([w.orderFile(order('a:1'))]);
    await w.cli([w.orderFile(order('a:2'))]);
    const takers = w.requests.map((url) => url.searchParams.get('taker') ?? '');
    expect(takers.every((taker) => isAddress(taker))).toBe(true);
    expect(new Set(takers).size).toBe(2);
  });

  test('three orders make three requests, with a three-second wait before the second and third', async () => {
    expect(QUOTE_PACE_MS).toBe(3_000);
    const w = world();
    await w.cli(['--init']);
    await w.cli([w.orderFile(order('a:1'), order('a:2'), order('a:3'))]);
    expect(w.requests).toHaveLength(3);
    expect(w.sleeps).toEqual([3_000, 3_000]);
  });

  test.each([
    ['the public service by default', undefined, 'https://api.jup.ag'],
    ['the address in the settings', 'http://127.0.0.1:8791/', 'http://127.0.0.1:8791'],
  ])('the price is asked from %s', async (_name, baseUrl, origin) => {
    const w = world();
    await w.cli(['--init']);
    const env = { ...w.env, JUPITER_API_BASE_URL: baseUrl };
    await w.cli([w.orderFile(order('a:1'))], { env });
    expect(w.requests.map((url) => `${url.origin}${url.pathname}`)).toEqual([
      `${origin}/swap/v2/build`,
    ]);
  });

  test('a reply with an instruction beyond the swap is refused, with the reason in the result', async () => {
    const reply = JSON.parse(REPLY);
    const w = world({ reply: JSON.stringify({ ...reply, tipInstruction: reply.swapInstruction }) });
    await w.cli(['--init']);
    const run = await w.cli([w.orderFile(order('a:1'))]);
    expect(run).toEqual({
      exitCode: EXIT_NOT_ALL_FILLED,
      output: {
        results: [
          {
            id: 'a:1',
            mode: 'paper',
            status: 'rejected',
            reason: 'the swap instructions were refused (tip: the reply carries a tip instruction)',
          },
        ],
      },
    });
  });

  test('the priority fee limit comes from the settings', async () => {
    const w = world();
    await w.cli(['--init']);
    const env = { ...w.env, EXECUTOR_MAX_COMPUTE_UNIT_PRICE: '1' };
    const run = await w.cli([w.orderFile(order('a:1'))], { env });
    expect(resultsOf(run).map((r) => r.reason)).toEqual([
      expect.stringMatching(
        /^the swap instructions were refused \(fee\[0\]: compute unit price \d+ is above the limit 1\)$/,
      ),
    ]);
  });

  test('the priority fee limit can be raised from the settings as well as lowered', async () => {
    const reply = JSON.parse(REPLY);
    const price = Buffer.alloc(9);
    price.writeUInt8(3, 0);
    price.writeBigUInt64LE(300_000n, 1);
    const dearer = {
      ...reply,
      computeBudgetInstructions: [
        { ...reply.computeBudgetInstructions[0], data: price.toString('base64') },
      ],
    };
    const w = world({ reply: JSON.stringify(dearer) });
    await w.cli(['--init']);
    const refused = await w.cli([w.orderFile(order('a:1'))]);
    expect(resultsOf(refused).map((r) => r.reason)).toEqual([
      'the swap instructions were refused (fee[0]: compute unit price 300000 is above the limit 200000)',
    ]);
    const env = { ...w.env, EXECUTOR_MAX_COMPUTE_UNIT_PRICE: '300000' };
    const run = await w.cli([w.orderFile(order('a:1'))], { env });
    expect(resultsOf(run).map((r) => r.status)).toEqual(['filled']);
  });

  test('the price impact limit comes from the settings', async () => {
    const w = world({ reply: JSON.stringify({ ...JSON.parse(REPLY), priceImpactPct: '0.02' }) });
    await w.cli(['--init']);
    const env = { ...w.env, EXECUTOR_MAX_PRICE_IMPACT_BPS: '300' };
    const run = await w.cli([w.orderFile(order('a:1'))], { env });
    expect(resultsOf(run).map((r) => r.status)).toEqual(['filled']);
  });

  test('a run stopped before it starts gives every order a result and fills none', async () => {
    const w = world();
    await w.cli(['--init']);
    const stopped = new AbortController();
    stopped.abort();
    const run = await w.cli([w.orderFile(order('a:1'), order('a:2'))], {
      signal: stopped.signal,
    });
    expect(run.exitCode).toBe(EXIT_NOT_ALL_FILLED);
    expect(resultsOf(run).map((r) => [r.id, r.status, r.reason])).toEqual([
      ['a:1', 'failed', 'stopped early'],
      ['a:2', 'failed', 'stopped early'],
    ]);
    expect(w.requests).toEqual([]);
  });

  test.each([
    ['at the default limit of 1%', '0.01', 'filled'],
    ['above it', '0.02', 'rejected'],
  ])('a quote with price impact %s is %s', async (_name, priceImpactPct, status) => {
    const w = world({ reply: JSON.stringify({ ...JSON.parse(REPLY), priceImpactPct }) });
    await w.cli(['--init']);
    const run = await w.cli([w.orderFile(order('a:1'))]);
    expect(resultsOf(run).map((r) => r.status)).toEqual([status]);
  });

  test('one order that does not fill does not stop the others, and the exit code says so', async () => {
    const w = world();
    await w.cli(['--init']);
    const run = await w.cli([
      w.orderFile(order('a:1', { minBuyAmount: '167000000' }), order('a:2')),
    ]);
    expect(run.exitCode).toBe(EXIT_NOT_ALL_FILLED);
    expect(resultsOf(run).map((r) => [r.id, r.status, r.reason])).toEqual([
      [
        'a:1',
        'rejected',
        "the quote could settle at 166401707, below the order's floor of 167000000",
      ],
      ['a:2', 'filled', undefined],
    ]);
  });

  test('a quote service that answers with an error fails the order and records nothing', async () => {
    const w = world({ reply: 'busy', status: 503 });
    await w.cli(['--init']);
    const file = w.orderFile(order('a:1'));
    const run = await w.cli([file]);
    expect(run).toEqual({
      exitCode: EXIT_NOT_ALL_FILLED,
      output: {
        results: [
          {
            id: 'a:1',
            mode: 'paper',
            status: 'failed',
            reason: 'the quote service answered 503: busy',
          },
        ],
      },
    });
    expect(w.requests).toHaveLength(1);
    await w.cli([file]);
    expect(w.requests).toHaveLength(2);
  });
});

// A swap recorded on mainnet on 29 Dec 2026, replayed through a whole run: the quote service gives
// the recorded reply and the node gives its recorded replies in order.
describe('with a wallet and a node in the settings', () => {
  const NODE_HOST = new URL(RPC_URL).host;
  const simulating = (
    name: RecordedName,
    options: { node?: (exchanges: readonly Exchange[]) => typeof fetch } = {},
  ) => {
    const recorded = loadSimulation(name);
    const w = world();
    const quotes: URL[] = [];
    const node = replayingFetch(recorded.rpc);
    const nodeFetch = options.node?.(recorded.rpc) ?? node.fetchImpl;
    const nodeUrls: string[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const asked = new URL(String(url));
      if (asked.host === NODE_HOST) {
        nodeUrls.push(String(url));
        return nodeFetch(url, init);
      }
      quotes.push(asked);
      return new Response(JSON.stringify(recorded.build));
    }) as typeof fetch;
    const { order } = recorded;
    const env: NodeJS.ProcessEnv = {
      ...w.env,
      EXECUTOR_MAX_SELL_AMOUNTS: `${order.inputMint}=${order.inputAmount},${order.outputMint}=1`,
      EXECUTOR_WALLET_ADDRESS: recorded.wallet,
      EXECUTOR_RPC_URL: RPC_URL,
      // The most that is ever logged, so a leak at any level shows.
      LOG_LEVEL: 'debug',
    };
    const file = w.orderFile({
      id: order.id,
      sell: order.inputMint,
      buy: order.outputMint,
      sellAmount: order.inputAmount.toString(),
      minBuyAmount: order.minimumOutputAmount.toString(),
      maxBuyAmount: order.maximumOutputAmount.toString(),
      maxSlippageBps: order.maxSlippageBps,
    });
    const logged: string[] = [];
    const cli = (args: string[], over: Partial<ExecutorCliDeps> = {}): Promise<ExecutorRun> =>
      w.cli(args, {
        env,
        fetchImpl,
        makeLogger: (level) =>
          createLogger({ level, isDevelopment: false }, { write: (line) => logged.push(line) }),
        ...over,
      });
    return { ...w, recorded, env, file, cli, quotes, nodeUrls, nodeCalls: node.calls, logged };
  };
  const everythingSaid = (run: ExecutorRun, logged: readonly string[]): string =>
    `${JSON.stringify(run.output)}\n${logged.join('')}`;
  // Anything long enough to be a Solana address written out in full.
  const WHOLE_ADDRESS = /[1-9A-HJ-NP-Za-km-z]{32,}/;

  test('an order is quoted for the wallet, simulated, recorded, and answered from the record on a rerun', async () => {
    const w = simulating('usdc-sol');
    await w.cli(['--init']);
    // The recorded reply quotes 186,264,371 lamports and says it could settle at 185,333,050. The
    // swap instruction's own figures give one less, and the simulation paid 185,929,806.
    const filled = {
      id: 'fixture:usdc-sol',
      mode: 'paper',
      quotedOutputAmount: '186264371',
      worstCaseOutputAmount: '185333049',
      priceImpactFraction: 0,
      route: ['Meteora DLMM Pro', 'Meteora DLMM Pro', 'Dynamic Swap'],
      filledAtMs: NOW.getTime(),
      simulation: {
        inputSpent: '11000000',
        outputReceived: '185929806',
        feeLamports: '5527',
        rentLamports: '0',
        unitsConsumed: '130045',
        slot: '487544429',
      },
    };
    expect(await w.cli([w.file])).toStrictEqual({
      exitCode: EXIT_ALL_FILLED,
      output: { results: [{ ...filled, status: 'filled' }] },
    });
    expect(w.quotes.map((url) => url.searchParams.get('taker'))).toEqual([w.recorded.wallet]);
    expect(w.nodeCalls.map((call) => call.body.method)).toEqual([
      'getMultipleAccounts',
      'getLatestBlockhash',
      'getMultipleAccounts',
      'simulateTransaction',
      'getMinimumBalanceForRentExemption',
    ]);
    expect(new Set(w.nodeUrls)).toEqual(new Set([RPC_URL]));
    // Byte for byte what was sent when the swap was recorded: the same transaction, for the same
    // wallet, at the widest compute unit limit.
    expect(w.nodeCalls.map((call) => call.body)).toEqual(
      w.recorded.rpc.map((exchange) => exchange.request),
    );
    expect(w.recorded.computeUnitLimit).toBe(1_400_000);

    expect(await w.cli([w.file])).toStrictEqual({
      exitCode: EXIT_ALL_FILLED,
      output: { results: [{ ...filled, status: 'already_filled' }] },
    });
    expect(w.quotes).toHaveLength(1);
    expect(w.nodeCalls).toHaveLength(5);
  });

  test('a swap that creates a token account reports the rent it paid', async () => {
    const w = simulating('usdc-btc');
    await w.cli(['--init']);
    const [result] = resultsOf(await w.cli([w.file]));
    expect(result?.status).toBe('filled');
    expect(result?.simulation?.rentLamports).toBe('754475');
  });

  test('the log names the wallet in short, and the node address appears nowhere at any level', async () => {
    const w = simulating('usdc-sol');
    await w.cli(['--init']);
    const run = await w.cli([w.file]);
    const { wallet } = w.recorded;
    const said = w.logged.join('');
    expect(said).toContain('orders are simulated for this wallet');
    expect(said).toContain(`"wallet":"${wallet.slice(0, 4)}…${wallet.slice(-4)}"`);
    expect(said).not.toContain(wallet);
    expect(said).not.toMatch(WHOLE_ADDRESS);
    expect(said).not.toContain('orders are filled from quotes alone');
    expect(w.logged.some((line) => JSON.parse(line).level === 20)).toBe(true);
    expect(everythingSaid(run, w.logged)).not.toMatch(/SECRET|node\.example|api-key/);
  });

  test('at the usual log level the run still says which wallet it simulates for', async () => {
    const w = simulating('usdc-sol');
    const usual = { ...w.env, LOG_LEVEL: undefined };
    await w.cli(['--init'], { env: usual });
    await w.cli([w.file], { env: usual });
    const lines = w.logged.map((line) => JSON.parse(line) as { level: number; msg: string });
    expect(lines.every((line) => line.level >= 30)).toBe(true);
    expect(lines.map((line) => line.msg)).toContain('orders are simulated for this wallet');
  });

  test('a refusal is reported with its addresses whole and logged with each one cut short', async () => {
    const w = simulating('sol-usdc-frozen');
    await w.cli(['--init']);
    const [result] = resultsOf(await w.cli([w.file]));
    expect(result?.status).toBe('rejected');
    expect(result?.reason).toMatch(WHOLE_ADDRESS);
    const said = w.logged.join('');
    expect(said).toContain('the simulated swap was refused');
    expect(said).not.toMatch(WHOLE_ADDRESS);
  });

  test('a node error that names the wallet is reported as it came and logged without the whole address', async () => {
    const { wallet } = loadSimulation('usdc-sol');
    const w = simulating('usdc-sol', {
      node: () =>
        (async (_url: string | URL | Request, init?: RequestInit) => {
          const { id } = JSON.parse(String(init?.body)) as { id: unknown };
          // The second address is the shortest one there is, 32 characters.
          const message = `Invalid param: ${wallet} is not owned by ${'1'.repeat(32)}`;
          const error = { code: -32602, message };
          return new Response(JSON.stringify({ jsonrpc: '2.0', id, error }));
        }) as typeof fetch,
    });
    await w.cli(['--init']);
    const [result] = resultsOf(await w.cli([w.file]));
    expect(result?.status).toBe('failed');
    expect(result?.reason).toContain(wallet);
    const said = w.logged.join('');
    expect(said).toContain(
      `Invalid param: ${wallet.slice(0, 4)}…${wallet.slice(-4)} is not owned by 1111…1111`,
    );
    expect(said).not.toContain(wallet);
    expect(said).not.toMatch(WHOLE_ADDRESS);
  });

  const NOT_FOR_THIS_WALLET =
    'this order id was already filled without a simulation for this wallet';

  test("a rerun that names another wallet is not given the first wallet's fill", async () => {
    const w = simulating('usdc-sol');
    await w.cli(['--init']);
    expect((await w.cli([w.file])).exitCode).toBe(EXIT_ALL_FILLED);

    const later = simulating('usdc-sol');
    const run = await later.cli([later.file], {
      env: {
        ...later.env,
        EXECUTOR_DATABASE_PATH: w.database,
        EXECUTOR_WALLET_ADDRESS: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
      },
    });
    expect(run).toStrictEqual({
      exitCode: EXIT_NOT_ALL_FILLED,
      output: {
        results: [
          {
            id: 'fixture:usdc-sol',
            mode: 'paper',
            status: 'rejected',
            reason: NOT_FOR_THIS_WALLET,
          },
        ],
      },
    });
    expect([later.quotes, later.nodeUrls]).toEqual([[], []]);
  });

  test('an id filled from a quote alone is not passed off as simulated once a wallet is named', async () => {
    const plain = world();
    await plain.cli(['--init']);
    const file = plain.orderFile(order('a:1'));
    expect(resultsOf(await plain.cli([file])).map((result) => result.status)).toEqual(['filled']);

    const later = simulating('usdc-sol');
    const run = await later.cli([file], {
      env: {
        ...plain.env,
        EXECUTOR_WALLET_ADDRESS: later.recorded.wallet,
        EXECUTOR_RPC_URL: RPC_URL,
      },
    });
    expect(run).toStrictEqual({
      exitCode: EXIT_NOT_ALL_FILLED,
      output: {
        results: [{ id: 'a:1', mode: 'paper', status: 'rejected', reason: NOT_FOR_THIS_WALLET }],
      },
    });
    expect([later.quotes, later.nodeUrls]).toEqual([[], []]);
  });

  test('a later run with no wallet is given the simulated fill as it was recorded', async () => {
    const w = simulating('usdc-sol');
    await w.cli(['--init']);
    const [first] = resultsOf(await w.cli([w.file]));
    const run = await w.cli([w.file], {
      env: { ...w.env, EXECUTOR_WALLET_ADDRESS: undefined, EXECUTOR_RPC_URL: undefined },
    });
    expect(run.exitCode).toBe(EXIT_ALL_FILLED);
    expect(resultsOf(run)).toStrictEqual([{ ...first, status: 'already_filled' }]);
    expect(resultsOf(run)[0]?.simulation?.outputReceived).toBe('185929806');
    expect(w.quotes).toHaveLength(1);
  });

  test('a misspelt setting stops the run instead of quietly filling from quotes alone', async () => {
    const w = simulating('usdc-sol');
    await w.cli(['--init']);
    const run = await w.cli([w.file], {
      env: {
        ...w.env,
        EXECUTOR_WALLET_ADDRESS: undefined,
        EXECUTOR_RPC_URL: undefined,
        EXECUTOR_WALLET_ADRESS: w.recorded.wallet,
        EXECUTOR_RPC_URI: RPC_URL,
      },
    });
    expect(run.exitCode).toBe(EXIT_NOTHING_ATTEMPTED);
    expect(errorsOf(run)).toEqual([
      'settings: EXECUTOR_WALLET_ADRESS: is not a setting the executor has',
      'settings: EXECUTOR_RPC_URI: is not a setting the executor has',
    ]);
    expect(everythingSaid(run, w.logged)).not.toMatch(/SECRET|node\.example|api-key/);
    expect([w.quotes, w.nodeUrls]).toEqual([[], []]);
  });

  test('a swap the chain would refuse is rejected, recorded nowhere and asked again on a rerun', async () => {
    const w = simulating('sol-usdc-frozen');
    await w.cli(['--init']);
    const run = await w.cli([w.file]);
    expect(run.exitCode).toBe(EXIT_NOT_ALL_FILLED);
    const [result] = resultsOf(run);
    expect(result?.status).toBe('rejected');
    expect(result?.reason).toMatch(
      /^the simulated swap was refused \(simulation: the swap would fail: /,
    );
    expect(result?.simulation).toBeUndefined();
    expect(w.quotes).toHaveLength(1);

    const later = simulating('sol-usdc-frozen');
    const again = await later.cli([later.file], {
      env: { ...later.env, EXECUTOR_DATABASE_PATH: w.database },
    });
    expect(resultsOf(again).map((each) => each.status)).toEqual(['rejected']);
    expect(later.quotes).toHaveLength(1);
    expect(later.nodeCalls).toHaveLength(4);
  });

  test.each<[string, () => typeof fetch, string]>([
    [
      'turns requests away',
      () => (async () => new Response('slow down', { status: 429 })) as typeof fetch,
      'the swap could not be simulated: the node is rate limiting',
    ],
    [
      'answers with an error page',
      () => (async () => new Response('<html>SECRET-KEY</html>', { status: 502 })) as typeof fetch,
      'the swap could not be simulated: the node answered 502',
    ],
    [
      'cannot be reached',
      () =>
        (async () => {
          throw new TypeError(`fetch failed for ${RPC_URL}`);
        }) as typeof fetch,
      'the swap could not be simulated: the node could not be reached: fetch failed for [address]',
    ],
  ])('a node that %s fails the order, which fills on a later run', async (_name, node, reason) => {
    const w = simulating('usdc-sol', { node });
    await w.cli(['--init']);
    const run = await w.cli([w.file]);
    expect(run.exitCode).toBe(EXIT_NOT_ALL_FILLED);
    expect(resultsOf(run)).toEqual([
      { id: 'fixture:usdc-sol', mode: 'paper', status: 'failed', reason },
    ]);
    expect(everythingSaid(run, w.logged)).not.toMatch(/SECRET|node\.example|api-key/);

    const later = simulating('usdc-sol');
    const again = await later.cli([later.file], {
      env: { ...later.env, EXECUTOR_DATABASE_PATH: w.database },
    });
    expect(resultsOf(again).map((result) => result.status)).toEqual(['filled']);
  });

  test.each([
    ['the wallet alone', { EXECUTOR_RPC_URL: undefined }, 'EXECUTOR_RPC_URL'],
    ['the node alone', { EXECUTOR_WALLET_ADDRESS: undefined }, 'EXECUTOR_WALLET_ADDRESS'],
  ])('%s is a mistake in the settings, and nothing is asked', async (_name, over, missing) => {
    const w = simulating('usdc-sol');
    await w.cli(['--init']);
    const run = await w.cli([w.file], { env: { ...w.env, ...over } });
    expect(run.exitCode).toBe(EXIT_NOTHING_ATTEMPTED);
    expect(errorsOf(run)).toHaveLength(1);
    expect(errorsOf(run)[0]).toMatch(new RegExp(`^settings: ${missing}: is required when `));
    expect(everythingSaid(run, w.logged)).not.toMatch(/SECRET|node\.example|api-key/);
    expect([w.quotes, w.nodeUrls]).toEqual([[], []]);
  });

  test('a stop during the simulation fails the order and still reports it', async () => {
    const controller = new AbortController();
    const w = simulating('usdc-sol', {
      node: () =>
        (async (_url: string | URL | Request, init?: RequestInit) => {
          controller.abort();
          init?.signal?.throwIfAborted();
          return new Response('{}');
        }) as typeof fetch,
    });
    await w.cli(['--init']);
    const run = await w.cli([w.file], { signal: controller.signal });
    expect(run.exitCode).toBe(EXIT_NOT_ALL_FILLED);
    expect(resultsOf(run).map((result) => [result.status, result.reason])).toEqual([
      ['failed', 'the swap could not be simulated: stopped before the node answered'],
    ]);
  });
});

describe('without a wallet in the settings', () => {
  test('no node is asked for anything, the fill carries no simulation, and the log says so', async () => {
    const w = world();
    await w.cli(['--init']);
    const logged: string[] = [];
    const run = await w.cli([w.orderFile(order('a:1'))], {
      makeLogger: (level) =>
        createLogger({ level, isDevelopment: false }, { write: (line) => logged.push(line) }),
    });
    const [result] = resultsOf(run);
    if (result?.status !== 'filled') throw new Error(JSON.stringify(run.output));
    expect('simulation' in result).toBe(false);
    expect(w.requests.map((url) => url.host)).toEqual(['api.jup.ag']);
    expect(logged.join('')).toContain('orders are filled from quotes alone; nothing is simulated');
    expect(logged.join('')).not.toContain('orders are simulated for this wallet');
  });
});

test('an error nobody expected is reported as its own exit code, not thrown', async () => {
  const w = world();
  const run = await w.cli(['--init'], {
    makeLogger: () => {
      throw new Error('boom');
    },
  });
  expect(run).toEqual({
    exitCode: EXIT_STOPPED_ON_ERROR,
    output: { error: ['stopped on an error: boom'] },
  });
});
