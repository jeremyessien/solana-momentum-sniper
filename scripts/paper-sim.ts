// Replays every coin found at its creation slot through the fixed rule grid and prints how each
// setting would have done (docs/paper-sim-design-note.md).
//
//   pnpm paper-sim <database path>                      the choosing part and whether it's ready
//   pnpm paper-sim <database path> --freeze <file>      judge once and write the verdict to file
//   pnpm paper-sim <database path> --forward <file>     run the frozen settings on later coins
//
// Opens the database read-only, so it is safe to point at the live file while the observer runs.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { TRACKING_WINDOW_MS } from '../src/curveTracker/curveTracker.js';
import { VALIDATED_LAUNCH_CONSTANTS } from '../src/curveTracker/decodePumpGlobal.js';
import {
  createCoinReader,
  listTradableCoins,
  readBlockHoles,
  readDataHoles,
} from '../src/paperSim/coinHistory.js';
import { type CurveFees, PUMP_CURVE_FEES } from '../src/paperSim/curveQuote.js';
import {
  checkClearsCosts,
  DAY_MS,
  type FrozenJudgement,
  type FrozenSetting,
  findForwardPeriod,
  fingerprintSources,
  MIN_JUDGED_TRADES,
  parseJudgement,
  recordedMs,
  serializeJudgement,
} from '../src/paperSim/forwardCheck.js';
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
const SLOW_LATENCY_MS = 1_800;
const SIZE_LAMPORTS = 100_000_000n;
const TX_FEE_LAMPORTS = 150_000n;
const CHOOSE_FRACTION = 0.6;
const MIN_CHOOSING_TRADES = 30;
const MIN_DAYS = 3;

const USAGE = 'usage: pnpm paper-sim <database path> [--freeze <file> | --forward <file>]';
const [path, flag, lockPath, ...extra] = process.argv.slice(2);
const mode = flag === undefined ? 'judge' : flag === '--freeze' ? 'freeze' : 'forward';
if (
  path === undefined ||
  extra.length > 0 ||
  (flag !== undefined && flag !== '--freeze' && flag !== '--forward') ||
  (flag !== undefined && lockPath === undefined)
) {
  console.error(USAGE);
  process.exit(2);
}

const refuse = (reason: string): never => {
  console.error(`Refused: ${reason}`);
  process.exit(1);
};

// Everything that decides which coins are traded and how they are priced: the simulator, this
// script, and the two values it takes from the tracker. A forward check of different code would
// not be a check of what was judged.
const simulatorFingerprint = (): string => {
  const dir = fileURLToPath(new URL('../src/paperSim/', import.meta.url));
  const script = fileURLToPath(import.meta.url);
  return fingerprintSources([
    ...readdirSync(dir)
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .map((name) => ({
        name: `src/paperSim/${name}`,
        content: readFileSync(join(dir, name), 'utf8'),
      })),
    { name: 'scripts/paper-sim.ts', content: readFileSync(script, 'utf8') },
    { name: 'TRACKING_WINDOW_MS', content: String(TRACKING_WINDOW_MS) },
    {
      name: 'initialRealTokenReserves',
      content: String(VALIDATED_LAUNCH_CONSTANTS.initialRealTokenReserves),
    },
  ]);
};

type Costs = {
  readonly sizeLamports: bigint;
  readonly txFeeLamports: bigint;
  readonly fees: CurveFees;
};
type Run = { readonly setting: RuleSetting; readonly latencyMs: number };

let frozen: FrozenJudgement | undefined;
if (mode === 'forward') {
  let text = '';
  try {
    text = readFileSync(lockPath as string, 'utf8');
  } catch (error) {
    refuse(`could not read ${lockPath}: ${(error as Error).message}`);
  }
  console.log(`Read ${lockPath}, SHA-256 ${createHash('sha256').update(text).digest('hex')}`);
  const parsed = parseJudgement(text);
  if (parsed.kind === 'err') refuse(`${lockPath} is not a frozen judgement: ${parsed.error}`);
  else frozen = parsed.value;
  if (frozen !== undefined && frozen.codeFingerprint !== simulatorFingerprint()) {
    refuse(
      'the simulator code has changed since the judgement was frozen, so this would not test what ' +
        'was judged. Restore that code, or judge again on data it has not seen.',
    );
  }
}

const runsFor = (settings: readonly RuleSetting[], latencies: readonly number[]): Run[] =>
  settings.flatMap((setting) => latencies.map((latencyMs) => ({ setting, latencyMs })));

const settingsToRun = (): RuleSetting[] => {
  if (frozen === undefined) return [...RULE_GRID];
  return frozen.settings.map((s) => {
    const setting = RULE_GRID.find((g) => g.label === s.label && g.family === s.family);
    return setting ?? refuse(`the rule grid no longer has "${s.label}"`);
  });
};

const latencies: readonly number[] = frozen?.latenciesMs ?? LATENCIES_MS;
const headlineMs = frozen?.headlineLatencyMs ?? HEADLINE_LATENCY_MS;
const slowMs = frozen?.slowLatencyMs ?? SLOW_LATENCY_MS;
const costs: Costs =
  frozen === undefined
    ? { sizeLamports: SIZE_LAMPORTS, txFeeLamports: TX_FEE_LAMPORTS, fees: PUMP_CURVE_FEES }
    : { sizeLamports: frozen.sizeLamports, txFeeLamports: frozen.txFeeLamports, fees: frozen.fees };
const runs = runsFor(settingsToRun(), latencies);

const db = new Database(path, { readonly: true, fileMustExist: true });
const coins = listTradableCoins(db);
const holes = readDataHoles(db);
const blockHoles = readBlockHoles(db);
const readCoin = createCoinReader(db);

const tradesByRun = runs.map((): SimulatedTrade[] => []);
const unfilledAtByRun = runs.map((): number[] => []);
const settingsByLatency = new Map<number, ReplaySettings>(
  latencies.map((latencyMs) => [latencyMs, { latencyMs, ...costs, holes }]),
);

const detectedAtMs: number[] = [];
const unreadable = { no_snapshots: 0, unknown_launch: 0 };
let snapshots = 0;
let judgedCoinsSeen = 0;
const started = performance.now();
for (const launchId of coins.launchIds) {
  const history = readCoin(launchId);
  if (history.kind === 'err') {
    unreadable[history.error.kind]++;
    continue;
  }
  // Coins the judgement saw are not part of the forward check.
  if (frozen !== undefined && history.value.detectedAtMs <= frozen.cutoffMs) {
    judgedCoinsSeen++;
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
const lastDetectedMs =
  detectedAtMs.length === 0 ? 0 : detectedAtMs.reduce((a, b) => Math.max(a, b));
const lost = db
  .prepare(
    `SELECT coalesce(sum(snapshots_dropped), 0) AS dropped, coalesce(sum(snapshots_refused), 0) AS refused
     FROM sessions WHERE ended_at_ms IS NULL OR ended_at_ms >= ?`,
  )
  .safeIntegers(true)
  .get(firstDetectedMs) as { dropped: bigint; refused: bigint };
db.close();
if (frozen !== undefined && judgedCoinsSeen !== frozen.judgedCoins) {
  refuse(
    `this database has ${judgedCoinsSeen} tradable coins up to the cutoff, but the judgement ` +
      `replayed ${frozen.judgedCoins}, so it is not the data that was judged`,
  );
}

const hours = (ms: number) => (ms / 3_600_000).toFixed(1);
const when = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
const spanMs = lastDetectedMs - firstDetectedMs;

console.log(`Coins found at creation and replayed: ${detectedAtMs.length}, ${snapshots} snapshots`);
console.log(
  `Not traded: ${coins.excluded.late} late, ${coins.excluded.pumpportal} from PumpPortal, ` +
    `${coins.excluded.notStandard} not standard, ${coins.excluded.windowNotOver} still in their window, ` +
    `${unreadable.no_snapshots} without snapshots`,
);
const splitMs = splitTimeMs(detectedAtMs, CHOOSE_FRACTION);
if (frozen === undefined) {
  console.log(
    `Detected over ${hours(spanMs)} h; choosing on the first ${CHOOSE_FRACTION * 100}% ` +
      `(${detectedAtMs.filter((t) => t < splitMs).length} coins), judging on the rest ` +
      `(${detectedAtMs.filter((t) => t >= splitMs).length} coins)`,
  );
}
console.log(
  `Data holes: ${holes.length} shared, ${[...blockHoles.values()].reduce((n, h) => n + h.length, 0)} in single blocks; snapshots the observer dropped or refused since the first coin: ` +
    `${lost.dropped} and ${lost.refused} (a running session's counts are only written when it ends)`,
);
console.log(
  `Settings tried: ${runs.length / latencies.length}, each at ${latencies.join(', ')} ms ` +
    `(${((performance.now() - started) / 1_000).toFixed(1)} s)`,
);

const summaryOf = (trades: readonly SimulatedTrade[]): TradeSummary => summarizeTrades(trades);

const byLatencyFor = (label: string, keep: (t: SimulatedTrade) => boolean) =>
  new Map<number, TradeSummary>(
    runs.flatMap((run, i) =>
      run.setting.label === label
        ? [[run.latencyMs, summaryOf((tradesByRun[i] ?? []).filter(keep))] as const]
        : [],
    ),
  );

const latencyLines = (byLatency: ReadonlyMap<number, TradeSummary>): string[] =>
  [...byLatency].map(([latencyMs, summary]) => `${latencyMs} ms: ${formatSummary(summary)}`);

const costLine = (byLatency: ReadonlyMap<number, TradeSummary>) => {
  const check = checkClearsCosts(byLatency, headlineMs, slowMs);
  return {
    clears: check.clears,
    line: check.clears ? 'clears costs' : `does not clear costs: ${check.failures.join('; ')}`,
  };
};

if (frozen !== undefined) {
  const f = frozen;
  console.log(
    `\nFrozen ${when(f.frozenAtMs)}; the judgement saw coins detected up to ${when(f.cutoffMs)}.`,
  );
  for (const line of f.judged) console.log(`  judged: ${line}`);

  const candidates = f.settings.filter((s) => s.clearedCosts);
  const headlineTradeTimes = (label: string): number[] =>
    runs.flatMap((run, i) =>
      run.setting.label === label && run.latencyMs === headlineMs
        ? (tradesByRun[i] ?? []).map((t) => t.detectedAtMs)
        : [],
    );
  const period = findForwardPeriod(
    f.cutoffMs,
    candidates.map((s) => headlineTradeTimes(s.label)),
    coins.dataEndMs - TRACKING_WINDOW_MS,
  );
  if (period.kind === 'not_ready') {
    const counts = candidates.map((s, i) => `${s.label}: ${period.tradesSoFar[i]}`);
    console.log(
      `\nForward check not ready: it needs at least ${period.days} days after the cutoff, ` +
        `until ${when(f.cutoffMs + period.days * DAY_MS)} plus each coin's window` +
        (candidates.length === 0
          ? '.'
          : `, and ${MIN_JUDGED_TRADES} trades at ${headlineMs} ms for each candidate (so far ${counts.join(', ')}).`),
    );
    process.exit(0);
  }

  const periodCoins = detectedAtMs.filter((t) => t <= period.endMs).length;
  const periodMs = period.endMs - f.cutoffMs;
  console.log(
    `\nForward check over ${period.days} days, ${periodCoins} coins detected after the cutoff up to ` +
      `${when(period.endMs)}; the observer was recording for ${hours(recordedMs(f.cutoffMs, period.endMs, holes))} ` +
      `of its ${hours(periodMs)} h:`,
  );
  const inPeriod = (t: SimulatedTrade) => t.detectedAtMs <= period.endMs;
  const passed: string[] = [];
  for (const setting of f.settings) {
    console.log(
      `  ${setting.family}: ${setting.label} (${setting.clearedCosts ? 'cleared costs when judged' : 'did not clear costs when judged'})`,
    );
    const byLatency = byLatencyFor(setting.label, inPeriod);
    for (const line of latencyLines(byLatency)) console.log(`    ${line}`);
    const cost = costLine(byLatency);
    console.log(`    ${cost.line}`);
    if (cost.clears && setting.clearedCosts) passed.push(setting.label);
  }
  console.log(
    passed.length === 0
      ? '\nNo setting cleared costs both when judged and on the forward period.'
      : `\nCleared costs both when judged and forward, so on to the live paper trader: ${passed.join('; ')}`,
  );
  process.exit(0);
}

const summarize = (runIndex: number, judging: boolean): TradeSummary =>
  summaryOf((tradesByRun[runIndex] ?? []).filter((t) => t.detectedAtMs >= splitMs === judging));

const headlineRuns = runs.flatMap((run, i) => (run.latencyMs === headlineMs ? [i] : []));

console.log(`\nChoosing part at ${headlineMs} ms, best five per family:`);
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

// The judging part is worked out here but shown only once it is frozen, so a verdict can't be
// looked at first and then frozen on a day it looks good.
const judging = [...best].map(([family, index]) => {
  const label = runs[index]?.setting.label as string;
  const byLatency = byLatencyFor(label, (t) => t.detectedAtMs >= splitMs);
  return {
    family,
    label,
    trades: byLatency.get(headlineMs)?.trades ?? 0,
    lines: latencyLines(byLatency),
    cost: costLine(byLatency),
  };
});
const judgedEnough = judging.every((j) => j.trades >= MIN_JUDGED_TRADES);

const enoughDays = spanMs >= MIN_DAYS * 86_400_000;
const ready = enoughDays && judgedEnough && best.size === 3;
console.log(
  `\nReady to judge: ${ready ? 'yes' : 'no'} ` +
    `(${hours(spanMs)} of ${MIN_DAYS * 24} h of data; ` +
    `at least ${MIN_JUDGED_TRADES} judging trades per chosen setting: ${judgedEnough && best.size === 3 ? 'yes' : 'no'})`,
);

if (mode === 'judge') {
  console.log('The judging part is shown only by --freeze, once, after its verdict is written.');
} else {
  if (!ready) refuse('not ready to judge, so there is nothing to freeze yet');
  const frozenSettings: FrozenSetting[] = judging.map((j) => ({
    family: j.family,
    label: j.label,
    clearedCosts: j.cost.clears,
  }));
  const content = serializeJudgement({
    frozenAtMs: Date.now(),
    cutoffMs: lastDetectedMs,
    judgedCoins: detectedAtMs.length,
    codeFingerprint: simulatorFingerprint(),
    ...costs,
    latenciesMs: latencies,
    headlineLatencyMs: headlineMs,
    slowLatencyMs: slowMs,
    settings: frozenSettings,
    judged: judging.flatMap((j) => j.lines.map((line) => `${j.label}, ${line}`)),
  });
  // wx never replaces a file: a judgement is made once.
  try {
    writeFileSync(lockPath as string, content, { flag: 'wx' });
  } catch (error) {
    refuse(
      (error as { code?: string }).code === 'EEXIST'
        ? `${lockPath} already holds a judgement, and a judgement is made once`
        : `could not write ${lockPath}: ${(error as Error).message}`,
    );
  }
  console.log(
    `\nFrozen to ${lockPath}, SHA-256 ${createHash('sha256').update(content).digest('hex')}`,
  );
  console.log('\nJudging part, the chosen setting of each family at every latency:');
  for (const j of judging) {
    console.log(`  ${j.family}: ${j.label}`);
    for (const line of j.lines) console.log(`    ${line}`);
    console.log(`    ${j.cost.line}`);
  }
}
