import { type ChildProcess, spawn } from 'node:child_process';
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { deriveTokenAccount } from './execution/verification/verifySwapInstructions.js';

// These start the entry script as a process of its own, the way it is run for real, against a quote
// service faked on this machine. They cover what only a real process shows: the exit code, what
// lands on stdout and stderr, and signals.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WSOL = 'So11111111111111111111111111111111111111112';
// A real reply, captured on 29 Dec 2026, to "sell 10 USDC for SOL at 50 bps".
const REPLY = readFileSync(
  join(ROOT, 'src/infrastructure/jupiter/fixtures/build-usdc-sol.json'),
  'utf8',
);
const SLOW = 30_000;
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
const { PATH = '' } = process.env;

let onRequest: () => void = () => {};
const service = createServer((request, response) => {
  const taker = new URL(request.url ?? '', 'http://localhost').searchParams.get('taker') ?? '';
  void replyFor(taker, REPLY).then((body) => {
    response.setHeader('content-type', 'application/json');
    response.end(body);
    onRequest();
  });
});
let serviceUrl = '';
beforeAll(async () => {
  await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve));
  serviceUrl = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
});
afterAll(() => {
  service.close();
});

const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  onRequest = () => {};
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Finished = { code: number | null; stdout: string; stderr: string };

const world = (logLevel = 'error', nodeArgs: string[] = [], stderrTo: 'pipe' | number = 'pipe') => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'moonscout-entry-')));
  dirs.push(dir);
  const database = join(dir, 'orders.db');
  const env = {
    PATH,
    EXECUTOR_DATABASE_PATH: database,
    EXECUTOR_MAX_SELL_AMOUNTS: `${USDC}=15000000,${WSOL}=300000000`,
    JUPITER_API_BASE_URL: serviceUrl,
    LOG_LEVEL: logLevel,
  };
  const start = (...args: string[]) => {
    const script = ['--import', 'tsx', ...nodeArgs, 'src/executor.ts'];
    const child = spawn(process.execPath, [...script, ...args], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', stderrTo],
    });
    children.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    const finished = new Promise<Finished>((resolve) => {
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    return { child, finished };
  };
  const orderFile = (...ids: string[]): string => {
    const path = join(dir, 'orders.json');
    const orders = ids.map((id) => ({
      id,
      sell: USDC,
      buy: WSOL,
      sellAmount: '10000000',
      minBuyAmount: id.startsWith('high') ? '167000000' : '166000000',
      maxBuyAmount: '168000000',
      maxSlippageBps: 50,
    }));
    writeFileSync(path, JSON.stringify({ orders }));
    return path;
  };
  return { database, start, orderFile };
};

type Reported = { id: string; status: string; reason?: string };
const resultsIn = (stdout: string): [string, string, string | undefined][] =>
  (JSON.parse(stdout) as { results: Reported[] }).results.map((r) => [r.id, r.status, r.reason]);

describe('the executor as a process', () => {
  test(
    '--init and a fill each print one JSON document and exit 0',
    async () => {
      const w = world();
      const made = await w.start('--init').finished;
      expect(made.code).toBe(0);
      expect(JSON.parse(made.stdout)).toEqual({ database: w.database, status: 'ready' });

      const filled = await w.start(w.orderFile('a:1')).finished;
      expect(filled.code).toBe(0);
      expect(resultsIn(filled.stdout)).toEqual([['a:1', 'filled', undefined]]);
      expect(filled.stderr).toBe('');
    },
    SLOW,
  );

  test(
    'log lines go to stderr and never into the report on stdout',
    async () => {
      const w = world('info');
      const made = await w.start('--init').finished;
      expect(JSON.parse(made.stdout)).toEqual({ database: w.database, status: 'ready' });
      expect(made.stderr).toContain('applying database migrations');

      const filled = await w.start(w.orderFile('a:1')).finished;
      expect(resultsIn(filled.stdout)).toEqual([['a:1', 'filled', undefined]]);
      expect(filled.stderr).toContain('paper order');
    },
    SLOW,
  );

  test(
    'a reader that goes away before the report is written does not turn a filled run into a crash',
    async () => {
      const w = world();
      await w.start('--init').finished;
      const { child, finished } = w.start(w.orderFile('a:1'));
      child.stdout?.destroy();
      expect((await finished).code).toBe(0);
    },
    SLOW,
  );

  test(
    'no arguments exits 21 with the usage as JSON',
    async () => {
      const run = await world().start().finished;
      expect(run.code).toBe(21);
      expect(JSON.parse(run.stdout)).toEqual({
        error: ['usage: node dist/executor.js <order file>   or   node dist/executor.js --init'],
      });
    },
    SLOW,
  );

  test(
    'an order that does not fill exits 20, with a result for it',
    async () => {
      const w = world();
      await w.start('--init').finished;
      const run = await w.start(w.orderFile('high:1')).finished;
      expect(run.code).toBe(20);
      expect(resultsIn(run.stdout)).toEqual([
        [
          'high:1',
          'rejected',
          "the quote could settle at 166401707, below the order's floor of 167000000",
        ],
      ]);
    },
    SLOW,
  );

  // The second request waits three seconds after the first, so a signal sent just after the first
  // reply lands in that wait.
  const stopAfterFirstReply = (child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void => {
    onRequest = () => {
      onRequest = () => {};
      setTimeout(() => child.kill(signal), 300);
    };
  };

  test.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)(
    '%s ends the run with a result for every order and says so on stderr',
    async (signal) => {
      const w = world();
      await w.start('--init').finished;
      const { child, finished } = w.start(w.orderFile('a:1', 'a:2', 'a:3'));
      stopAfterFirstReply(child, signal);
      const run = await finished;
      expect(run.code).toBe(20);
      expect(resultsIn(run.stdout)).toEqual([
        ['a:1', 'filled', undefined],
        ['a:2', 'failed', 'stopped before a price came back'],
        ['a:3', 'failed', 'stopped early'],
      ]);
      expect(run.stderr).toBe(`${signal} received: stopping, no more prices will be asked for\n`);
    },
    SLOW,
  );

  test(
    'leaving before the report is written counts as a failure, not as every order filled',
    async () => {
      // Stands in for code that ends the process without saying how it went: on SIGUSR2 it leaves
      // with no exit code of its own.
      const leaveOnSignal = "data:text/javascript,process.on('SIGUSR2',()=>process.exit())";
      const w = world('error', ['--import', leaveOnSignal]);
      await w.start('--init').finished;
      const { child, finished } = w.start(w.orderFile('a:1', 'a:2'));
      stopAfterFirstReply(child, 'SIGUSR2');
      const run = await finished;
      expect(run.code).toBe(22);
      expect(run.stdout).toBe('');
    },
    SLOW,
  );

  test(
    'a stop signal still ends in a full report when nobody is reading stderr any more',
    async () => {
      const w = world();
      await w.start('--init').finished;
      const { child, finished } = w.start(w.orderFile('a:1', 'a:2', 'a:3'));
      child.stderr?.destroy();
      stopAfterFirstReply(child);
      const run = await finished;
      expect(run.code).toBe(20);
      expect(resultsIn(run.stdout).map(([, status]) => status)).toEqual([
        'filled',
        'failed',
        'failed',
      ]);
    },
    SLOW,
  );

  test(
    'a terminal that has gone away costs the log lines, not the report or the exit code',
    async () => {
      // Stands in for stderr on a closed terminal: a descriptor opened only for reading refuses
      // every write, and not with the error a closed pipe gives.
      const unwritable = openSync(join(ROOT, 'package.json'), 'r');
      try {
        const w = world('info', [], unwritable);
        await w.start('--init').finished;
        const { child, finished } = w.start(w.orderFile('a:1', 'a:2', 'a:3'));
        stopAfterFirstReply(child, 'SIGHUP');
        const run = await finished;
        expect(run.code).toBe(20);
        expect(resultsIn(run.stdout).map(([, status]) => status)).toEqual([
          'filled',
          'failed',
          'failed',
        ]);
      } finally {
        closeSync(unwritable);
      }
    },
    SLOW,
  );
});
