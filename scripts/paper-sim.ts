// Replays every coin found at its creation slot through the fixed rule grid and prints how each
// setting would have done (docs/paper-sim-design-note.md).
//
//   pnpm paper-sim <database path>
//
// Opens the database read-only, so it is safe to point at the live file while the observer runs.
import Database from 'better-sqlite3';
import {
  createCoinReader,
  listTradableCoins,
  readBlockHoles,
  readDataHoles,
} from '../src/paperSim/coinHistory.js';
import { PUMP_CURVE_FEES } from '../src/paperSim/curveQuote.js';
import {
  type ReplaySettings,
  replayCoin,
  type SimulatedTrade,
} from '../src/paperSim/replayCoin.js';
import {
  formatSummary,
  pickBest,
  splitTimeMs,
  summarizeTrades,
  type TradeSummary,
} from '../src/paperSim/report.js';
import { RULE_GRID, type RuleFamily, type RuleSetting } from '../src/paperSim/rules.js';

const LATENCIES_MS = [450, 900, 1_800] as const;
const HEADLINE_LATENCY_MS = 900;
const SIZE_LAMPORTS = 100_000_000n;
const TX_FEE_LAMPORTS = 150_000n;
const CHOOSE_FRACTION = 0.6;
const MIN_CHOOSING_TRADES = 30;
const MIN_JUDGING_TRADES = 100;
const MIN_DAYS = 3;

const path = process.argv[2];
if (path === undefined) {
  console.error('usage: pnpm paper-sim <database path>');
  process.exit(2);
}

const db = new Database(path, { readonly: true, fileMustExist: true });
const coins = listTradableCoins(db);
const holes = readDataHoles(db);
const blockHoles = readBlockHoles(db);
const readCoin = createCoinReader(db);

type Run = { readonly setting: RuleSetting; readonly latencyMs: number };
const runs: Run[] = RULE_GRID.flatMap((setting) =>
  LATENCIES_MS.map((latencyMs) => ({ setting, latencyMs })),
);
const tradesByRun = runs.map((): SimulatedTrade[] => []);
const unfilledAtByRun = runs.map((): number[] => []);
const settingsByLatency = new Map<number, ReplaySettings>(
  LATENCIES_MS.map((latencyMs) => [
    latencyMs,
    {
      latencyMs,
      sizeLamports: SIZE_LAMPORTS,
      txFeeLamports: TX_FEE_LAMPORTS,
      fees: PUMP_CURVE_FEES,
      holes,
    },
  ]),
);

const detectedAtMs: number[] = [];
const unreadable = { no_snapshots: 0, unknown_launch: 0 };
let snapshots = 0;
const started = performance.now();
for (const launchId of coins.launchIds) {
  const history = readCoin(launchId);
  if (history.kind === 'err') {
    unreadable[history.error.kind]++;
    continue;
  }
  detectedAtMs.push(history.value.detectedAtMs);
  snapshots += history.value.snapshots.length;
  for (const [i, run] of runs.entries()) {
    const shared = settingsByLatency.get(run.latencyMs) as ReplaySettings;
    const ownHoles = blockHoles.get(history.value.creationBlock);
    const settings =
      ownHoles === undefined ? shared : { ...shared, holes: [...holes, ...ownHoles] };
    const replay = replayCoin(history.value, run.setting.rule, settings);
    if (replay.kind === 'traded') tradesByRun[i]?.push(replay.trade);
    else if (replay.kind === 'unfilled') unfilledAtByRun[i]?.push(history.value.detectedAtMs);
  }
}
const firstDetectedMs =
  detectedAtMs.length === 0 ? 0 : detectedAtMs.reduce((a, b) => Math.min(a, b));
const lost = db
  .prepare(
    `SELECT coalesce(sum(snapshots_dropped), 0) AS dropped, coalesce(sum(snapshots_refused), 0) AS refused
     FROM sessions WHERE ended_at_ms IS NULL OR ended_at_ms >= ?`,
  )
  .safeIntegers(true)
  .get(firstDetectedMs) as { dropped: bigint; refused: bigint };
db.close();

const hours = (ms: number) => (ms / 3_600_000).toFixed(1);
const spanMs =
  detectedAtMs.length === 0
    ? 0
    : detectedAtMs.reduce((a, b) => Math.max(a, b)) - detectedAtMs.reduce((a, b) => Math.min(a, b));
const splitMs = splitTimeMs(detectedAtMs, CHOOSE_FRACTION);

console.log(`Coins found at creation and replayed: ${detectedAtMs.length}, ${snapshots} snapshots`);
console.log(
  `Not traded: ${coins.excluded.late} late, ${coins.excluded.pumpportal} from PumpPortal, ` +
    `${coins.excluded.notStandard} not standard, ${coins.excluded.windowNotOver} still in their window, ` +
    `${unreadable.no_snapshots} without snapshots`,
);
console.log(
  `Detected over ${hours(spanMs)} h; choosing on the first ${CHOOSE_FRACTION * 100}% ` +
    `(${detectedAtMs.filter((t) => t < splitMs).length} coins), judging on the rest ` +
    `(${detectedAtMs.filter((t) => t >= splitMs).length} coins)`,
);
console.log(
  `Data holes: ${holes.length} shared, ${[...blockHoles.values()].reduce((n, h) => n + h.length, 0)} in single blocks; snapshots the observer dropped or refused since the first coin: ` +
    `${lost.dropped} and ${lost.refused} (a running session's counts are only written when it ends)`,
);
console.log(
  `Settings tried: ${RULE_GRID.length}, each at ${LATENCIES_MS.join(', ')} ms ` +
    `(${((performance.now() - started) / 1_000).toFixed(1)} s)`,
);

const summarize = (runIndex: number, judging: boolean): TradeSummary =>
  summarizeTrades(
    (tradesByRun[runIndex] ?? []).filter((t) => t.detectedAtMs >= splitMs === judging),
  );

const headlineRuns = runs.flatMap((run, i) => (run.latencyMs === HEADLINE_LATENCY_MS ? [i] : []));

console.log(`\nChoosing part at ${HEADLINE_LATENCY_MS} ms, best five per family:`);
const best = new Map<RuleFamily, number>();
for (const family of ['blind', 'progress', 'speed'] as const) {
  const candidates = headlineRuns
    .filter((i) => runs[i]?.setting.family === family)
    .map((i) => ({ index: i, summary: summarize(i, false) }));
  const ranked = [...candidates].sort((a, b) =>
    a.summary.totalPnl < b.summary.totalPnl ? 1 : a.summary.totalPnl > b.summary.totalPnl ? -1 : 0,
  );
  for (const { index, summary } of ranked.slice(0, 5)) {
    console.log(
      `  ${runs[index]?.setting.label}: ${formatSummary(summary)}, unfilled ${(unfilledAtByRun[index] ?? []).filter((t) => t < splitMs).length}`,
    );
  }
  const chosen = pickBest(candidates, MIN_CHOOSING_TRADES);
  if (chosen === undefined)
    console.log(`  ${family}: no setting has ${MIN_CHOOSING_TRADES} trades yet`);
  else best.set(family, chosen.index);
}

console.log('\nJudging part, the chosen setting of each family at every latency:');
let judgedEnough = true;
for (const [family, index] of best) {
  const label = runs[index]?.setting.label;
  console.log(`  ${family}: ${label}`);
  for (const [i, run] of runs.entries()) {
    if (run.setting.label !== label) continue;
    const summary = summarize(i, true);
    if (run.latencyMs === HEADLINE_LATENCY_MS && summary.trades < MIN_JUDGING_TRADES)
      judgedEnough = false;
    console.log(`    ${run.latencyMs} ms: ${formatSummary(summary)}`);
  }
}

const enoughDays = spanMs >= MIN_DAYS * 86_400_000;
console.log(
  `\nReady to judge: ${enoughDays && judgedEnough && best.size === 3 ? 'yes' : 'no'} ` +
    `(${hours(spanMs)} of ${MIN_DAYS * 24} h of data; ` +
    `at least ${MIN_JUDGING_TRADES} judging trades per chosen setting: ${judgedEnough && best.size === 3 ? 'yes' : 'no'})`,
);
