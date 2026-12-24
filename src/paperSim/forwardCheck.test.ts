import { describe, expect, test } from 'vitest';
import {
  checkClearsCosts,
  FORWARD_MIN_DAYS,
  type FrozenJudgement,
  findForwardPeriod,
  fingerprintSources,
  MIN_JUDGED_TRADES,
  parseJudgement,
  recordedMs,
  serializeJudgement,
} from './forwardCheck.js';
import type { TradeSummary } from './report.js';

const DAY_MS = 86_400_000;
const SOL = 1_000_000_000n;

const summary = (over: Partial<TradeSummary> = {}): TradeSummary => ({
  trades: MIN_JUDGED_TRADES,
  totalPnl: SOL,
  meanPnl: 0n,
  medianPnl: 0n,
  p10Pnl: 0n,
  p90Pnl: 0n,
  worstTenthMeanPnl: 0n,
  bestFiveTotalPnl: SOL / 2n,
  wins: 0,
  graduated: 0,
  gaps: 0,
  optimisticTotalPnl: 0n,
  ...over,
});

const at = (headline: TradeSummary, slow: TradeSummary = summary()) =>
  new Map([
    [900, headline],
    [1_800, slow],
  ]);

describe('checkClearsCosts', () => {
  test('a setting with enough trades, profitable at both latencies and without its best five, clears', () => {
    expect(checkClearsCosts(at(summary()), 900, 1_800)).toEqual({ clears: true, failures: [] });
  });

  test('each gate fails on its own', () => {
    const fails = (headline: TradeSummary, slow?: TradeSummary) =>
      checkClearsCosts(at(headline, slow), 900, 1_800).failures;

    expect(fails(summary({ trades: MIN_JUDGED_TRADES - 1 }))).toEqual([
      `${MIN_JUDGED_TRADES - 1} trades, fewer than ${MIN_JUDGED_TRADES}`,
    ]);
    expect(fails(summary({ totalPnl: 0n, bestFiveTotalPnl: -SOL }))).toEqual([
      '0.0000 SOL at 900 ms',
    ]);
    expect(fails(summary(), summary({ totalPnl: -SOL }))).toEqual(['-1.0000 SOL at 1800 ms']);
    expect(fails(summary({ bestFiveTotalPnl: SOL }))).toEqual([
      '0.0000 SOL without its five best trades',
    ]);
  });

  test('a profit that rests on the five best trades does not clear', () => {
    const check = checkClearsCosts(
      at(summary({ totalPnl: 3n * SOL, bestFiveTotalPnl: 4n * SOL })),
      900,
      1_800,
    );

    expect(check).toEqual({
      clears: false,
      failures: ['-1.0000 SOL without its five best trades'],
    });
  });

  test('a missing latency does not clear', () => {
    expect(checkClearsCosts(new Map([[900, summary()]]), 900, 1_800).clears).toBe(false);
  });
});

describe('findForwardPeriod', () => {
  const cutoff = 1_000 * DAY_MS;
  // 48 trades a day: 144 by the third day.
  const everyHalfHour = (days: number) =>
    Array.from({ length: days * 48 }, (_, i) => cutoff + (i + 1) * 1_800_000);

  test('the period is the minimum days when every candidate has enough trades by then', () => {
    expect(findForwardPeriod(cutoff, [everyHalfHour(10)], cutoff + 10 * DAY_MS)).toEqual({
      kind: 'ready',
      endMs: cutoff + FORWARD_MIN_DAYS * DAY_MS,
      days: FORWARD_MIN_DAYS,
    });
  });

  test('a candidate that trades slowly extends the period by whole days', () => {
    // 50 a day reaches 100 by day 2; 20 a day reaches it on day 5.
    const often = Array.from({ length: 200 }, (_, i) => cutoff + (i + 1) * (DAY_MS / 50));
    const rare = Array.from({ length: 200 }, (_, i) => cutoff + (i + 1) * (DAY_MS / 20));

    expect(findForwardPeriod(cutoff, [often, rare], cutoff + 30 * DAY_MS)).toEqual({
      kind: 'ready',
      endMs: cutoff + 5 * DAY_MS,
      days: 5,
    });
  });

  test('trades at or before the cutoff are not counted', () => {
    const before = Array.from({ length: 500 }, (_, i) => cutoff - i);

    expect(findForwardPeriod(cutoff, [before], cutoff + 4 * DAY_MS)).toEqual({
      kind: 'not_ready',
      days: 5,
      tradesSoFar: [0],
    });
  });

  test('more data later does not move the end of a period that was ready', () => {
    const trades = [everyHalfHour(30)];
    const first = findForwardPeriod(cutoff, trades, cutoff + 3 * DAY_MS);

    expect(first).toEqual({ kind: 'ready', endMs: cutoff + 3 * DAY_MS, days: 3 });
    expect(findForwardPeriod(cutoff, trades, cutoff + 30 * DAY_MS)).toEqual(first);
  });

  test('a period whose data is not in yet is not ready, with the trades so far', () => {
    expect(findForwardPeriod(cutoff, [everyHalfHour(2)], cutoff + 2 * DAY_MS)).toEqual({
      kind: 'not_ready',
      days: FORWARD_MIN_DAYS,
      tradesSoFar: [96],
    });
  });

  test('with no candidates the period is the minimum days', () => {
    expect(findForwardPeriod(cutoff, [], cutoff + 3 * DAY_MS)).toEqual({
      kind: 'ready',
      endMs: cutoff + 3 * DAY_MS,
      days: 3,
    });
  });
});

describe('recordedMs', () => {
  test('time outside every hole counts, and overlapping holes are not taken out twice', () => {
    const holes = [
      { fromMs: 10, toMs: 30 },
      { fromMs: 20, toMs: 40 },
      { fromMs: 25, toMs: 35 },
      { fromMs: 90, toMs: 200 },
      { fromMs: -50, toMs: 5 },
    ];

    expect(recordedMs(0, 100, holes)).toBe(100 - 30 - 10 - 5);
  });

  test('holes outside the period, or empty, change nothing', () => {
    expect(
      recordedMs(0, 100, [
        { fromMs: 100, toMs: 150 },
        { fromMs: 50, toMs: 50 },
      ]),
    ).toBe(100);
  });
});

describe('fingerprintSources', () => {
  const files = [
    { name: 'a.ts', content: 'one' },
    { name: 'b.ts', content: 'two' },
  ];

  test('where a name ends and its content starts is part of it', () => {
    expect(fingerprintSources([{ name: 'a', content: 'bc' }])).not.toBe(
      fingerprintSources([{ name: 'ab', content: 'c' }]),
    );
  });

  test('the order files are read in does not matter', () => {
    expect(fingerprintSources([...files].reverse())).toBe(fingerprintSources(files));
  });

  test('a change to any file, or moving text between files, changes it', () => {
    const base = fingerprintSources(files);

    expect(fingerprintSources([files[0], { name: 'b.ts', content: 'two ' }] as never)).not.toBe(
      base,
    );
    expect(
      fingerprintSources([
        { name: 'a.ts', content: 'onet' },
        { name: 'b.ts', content: 'wo' },
      ]),
    ).not.toBe(base);
    expect(fingerprintSources([files[0]] as never)).not.toBe(base);
  });
});

type Raw = Record<
  | 'version'
  | 'frozenAtMs'
  | 'cutoffMs'
  | 'judgedCoins'
  | 'txFeeLamports'
  | 'latenciesMs'
  | 'slowLatencyMs'
  | 'codeFingerprint'
  | 'sizeLamports'
  | 'fees'
  | 'headlineLatencyMs'
  | 'settings'
  | 'judged',
  unknown
>;

describe('serializeJudgement and parseJudgement', () => {
  const frozen: FrozenJudgement = {
    frozenAtMs: 1_798_400_000_000,
    cutoffMs: 1_798_390_000_000,
    judgedCoins: 4_886,
    codeFingerprint: 'a'.repeat(64),
    sizeLamports: 100_000_000n,
    txFeeLamports: 150_000n,
    fees: { protocolBps: 95n, creatorBps: 30n },
    latenciesMs: [450, 900, 1_800],
    headlineLatencyMs: 900,
    slowLatencyMs: 1_800,
    settings: [
      { family: 'blind', label: 'blind hold 60s', clearedCosts: false },
      { family: 'speed', label: 'speed +5 in 30s, tp 10', clearedCosts: true },
    ],
    judged: ['blind: 120 trades'],
  };

  test('a judgement reads back as written, amounts as bigint', () => {
    expect(parseJudgement(serializeJudgement(frozen))).toEqual({ kind: 'ok', value: frozen });
  });

  test('a file that is not a judgement is refused with the reason', () => {
    const edited = (change: (raw: Raw) => void) => {
      const raw = JSON.parse(serializeJudgement(frozen)) as Raw;
      change(raw);
      const parsed = parseJudgement(JSON.stringify(raw));
      return parsed.kind === 'err' ? parsed.error : 'accepted';
    };

    expect(parseJudgement('{').kind).toBe('err');
    expect(parseJudgement('[]')).toEqual({ kind: 'err', error: 'not an object' });
    expect(edited((r) => (r.version = 2))).toBe('version 2 is not 1');
    expect(edited((r) => (r.cutoffMs = 1.5))).toBe('frozenAtMs or cutoffMs is not a time');
    expect(edited((r) => (r.codeFingerprint = 'abc'))).toBe('codeFingerprint is not a SHA-256');
    expect(edited((r) => (r.sizeLamports = 100_000_000))).toBe(
      'a size, fee or rate is not a whole number of lamports or basis points',
    );
    expect(edited((r) => (r.sizeLamports = '0'))).toBe(
      'a size, fee or rate is not a whole number of lamports or basis points',
    );
    expect(edited((r) => (r.fees = { protocolBps: '-1', creatorBps: '30' }))).toBe(
      'a size, fee or rate is not a whole number of lamports or basis points',
    );
    expect(edited((r) => (r.headlineLatencyMs = 1_000))).toBe(
      'the headline or slow latency is not one of latenciesMs',
    );
    expect(edited((r) => (r.settings = []))).toBe('no settings');
    expect(
      edited((r) => (r.settings = [{ family: 'momentum', label: 'x', clearedCosts: true }])),
    ).toBe('a setting is not { family, label, clearedCosts }');
    expect(edited((r) => (r.judged = [1]))).toBe('judged is not a list of lines');
    expect(edited((r) => (r.frozenAtMs = -1))).toBe('frozenAtMs or cutoffMs is not a time');
    expect(edited((r) => (r.judgedCoins = 0))).toBe('judgedCoins is not a count of coins');
    expect(edited((r) => delete r.judgedCoins)).toBe('judgedCoins is not a count of coins');
    expect(edited((r) => (r.txFeeLamports = '1.5'))).toBe(
      'a size, fee or rate is not a whole number of lamports or basis points',
    );
    expect(edited((r) => (r.latenciesMs = []))).toBe('latenciesMs is not a list of times');
    expect(edited((r) => (r.latenciesMs = [900, '1800']))).toBe(
      'latenciesMs is not a list of times',
    );
    expect(edited((r) => (r.slowLatencyMs = 2_000))).toBe(
      'the headline or slow latency is not one of latenciesMs',
    );
    expect(
      edited(
        (r) => (r.settings = [{ family: 'blind', label: 'blind hold 30s', clearedCosts: 'yes' }]),
      ),
    ).toBe('a setting is not { family, label, clearedCosts }');
  });
});
