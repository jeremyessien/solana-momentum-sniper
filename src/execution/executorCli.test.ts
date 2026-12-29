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
