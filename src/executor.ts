// Fills swap orders on paper from live quotes. Holds no key: nothing is signed or sent.
// With EXECUTOR_WALLET_ADDRESS and EXECUTOR_RPC_URL set, each swap is also simulated on that node
// for that wallet, and a fill is recorded only when the simulation is accepted.
//
//   node dist/executor.js --init          make the orders database, once
//   node dist/executor.js <order file>    fill the orders in the file
//
// The order file is JSON:
//   { "orders": [ { "id": "...", "sell": "<mint>", "buy": "<mint>", "sellAmount": "11000000",
//                   "minBuyAmount": "180000000", "maxBuyAmount": "187000000",
//                   "maxSlippageBps": 50 } ] }
// Stdout carries exactly one JSON document: {"results": [...]} with one entry per order,
// {"database": ..., "status": "ready"} after --init, or {"error": [...]}. Logs go to stderr.
// Exit code 0: every order is filled. 20: at least one is not, and each has a result. 21: nothing
// was attempted (arguments, settings, order file, no usable database, or another run in progress).
// 22: stopped on an unexpected error, or left before it could report (stdout may then be empty).
// Any other code, such as Node's own 1 or a signal's: it crashed or was killed, and stdout is not a
// report.
import { EXIT_STOPPED_ON_ERROR, runExecutorCli } from './execution/executorCli.js';
import { createSystemClock } from './infrastructure/clock/clock.js';
import { createLogger } from './infrastructure/logger/logger.js';

// Until the run has reported, leaving for any reason counts as a failure.
process.exitCode = EXIT_STOPPED_ON_ERROR;

const controller = new AbortController();
// SIGHUP too: Node puts it back to its default at start-up, so nohup would not spare a run.
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(name, () => {
    controller.abort();
    process.stderr.write(`${name} received: stopping, no more prices will be asked for\n`);
  });
}
// A reader that closes early (a pipe into head) or a terminal that has gone away must not turn a
// run into a crash.
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});

const run = await runExecutorCli({
  args: process.argv.slice(2),
  env: process.env,
  clock: createSystemClock(),
  // Through process.stderr, whose errors are ignored above. A stream of pino's own on the same
  // descriptor retries a failed write for ever as the process ends, so the run would never finish.
  makeLogger: (level) => createLogger({ level, isDevelopment: false }, process.stderr),
  signal: controller.signal,
});
process.stdout.write(`${JSON.stringify(run.output, null, 1)}\n`);
process.exitCode = run.exitCode;
