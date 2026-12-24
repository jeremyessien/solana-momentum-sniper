import { describe, expect, test } from 'vitest';
import { VALIDATED_LAUNCH_CONSTANTS } from '../curveTracker/decodePumpGlobal.js';
import type { CoinHistory, CurveSnapshot } from './coinHistory.js';
import { type CurveReserves, PUMP_CURVE_FEES, quoteBuy, quoteSell } from './curveQuote.js';
import {
  headlinePnl,
  optimisticPnl,
  progressBpsOf,
  type ReplaySettings,
  replayCoin,
  type SimulatedTrade,
  type TradingRule,
  withOurTokensOut,
} from './replayCoin.js';

const START: CurveReserves = {
  virtualTokenReserves: VALIDATED_LAUNCH_CONSTANTS.initialVirtualTokenReserves,
  virtualQuoteReserves: VALIDATED_LAUNCH_CONSTANTS.initialVirtualSolReserves,
  realTokenReserves: VALIDATED_LAUNCH_CONSTANTS.initialRealTokenReserves,
  realQuoteReserves: 0n,
};

const NO_FEES = { protocolBps: 0n, creatorBps: 0n };

// Someone else buying this many lamports' worth on the curve.
const othersBuy = (reserves: CurveReserves, lamports: bigint): CurveReserves => {
  const result = quoteBuy(reserves, lamports, NO_FEES);
  if (result.kind === 'err') throw new Error(result.error.kind);
  return result.value.after;
};

const othersSell = (reserves: CurveReserves, tokens: bigint): CurveReserves => {
  const result = quoteSell(reserves, tokens, NO_FEES);
  if (result.kind === 'err') throw new Error(result.error.kind);
  return result.value.after;
};

const T0 = 1_800_000_000_000;
const SOL = 1_000_000_000n;

const snap = (offsetMs: number, reserves: CurveReserves, complete = false): CurveSnapshot => ({
  slot: 1_000 + offsetMs,
  observedAtMs: T0 + offsetMs,
  reserves,
  complete,
});

const coin = (snapshots: CurveSnapshot[]): CoinHistory => ({
  launchId: 7,
  detectedAtMs: T0,
  creationBlock: 0,
  windowEndMs: T0 + 30 * 60_000,
  snapshots,
});

const settings = (over: Partial<ReplaySettings> = {}): ReplaySettings => ({
  latencyMs: 900,
  sizeLamports: SOL / 10n,
  txFeeLamports: 150_000n,
  fees: PUMP_CURVE_FEES,
  holes: [],
  ...over,
});

const blind = (maxHoldMs: number): TradingRule => ({
  maxHoldMs,
  shouldEnter: () => true,
  shouldExit: () => false,
});

const tradeOf = (replay: ReturnType<typeof replayCoin>): SimulatedTrade => {
  if (replay.kind !== 'traded') throw new Error(`expected a trade, got ${replay.kind}`);
  return replay.trade;
};

describe('withOurTokensOut', () => {
  test('with no trades in between, gives back our buy less rounding', () => {
    const buy = quoteBuy(START, SOL / 10n, PUMP_CURVE_FEES);
    if (buy.kind === 'err') throw new Error();
    const shifted = withOurTokensOut(START, buy.value.tokens);
    expect(shifted).toBeDefined();
    if (shifted === undefined) return;
    expect(shifted.virtualTokenReserves).toBe(buy.value.after.virtualTokenReserves);
    expect(shifted.realTokenReserves).toBe(buy.value.after.realTokenReserves);
    const drift = buy.value.after.virtualQuoteReserves - shifted.virtualQuoteReserves;
    expect(drift).toBeGreaterThanOrEqual(0n);
    expect(drift).toBeLessThan(10n);
  });

  test('keeps the product and moves real and virtual reserves together', () => {
    const later = othersBuy(othersBuy(START, 2n * SOL), SOL / 3n);
    const tokens = 3_000_000_000_000n;
    const shifted = withOurTokensOut(later, tokens);
    if (shifted === undefined) throw new Error();
    const k = later.virtualTokenReserves * later.virtualQuoteReserves;
    const kShifted = shifted.virtualTokenReserves * shifted.virtualQuoteReserves;
    expect(kShifted).toBeLessThanOrEqual(k);
    expect(k - kShifted).toBeLessThan(shifted.virtualTokenReserves);
    expect(later.virtualTokenReserves - shifted.virtualTokenReserves).toBe(tokens);
    expect(later.realTokenReserves - shifted.realTokenReserves).toBe(tokens);
    expect(shifted.realQuoteReserves - later.realQuoteReserves).toBe(
      shifted.virtualQuoteReserves - later.virtualQuoteReserves,
    );
  });

  test('is undefined when the curve would have sold out with our tokens out', () => {
    expect(withOurTokensOut(START, START.realTokenReserves)).toBeUndefined();
  });
});

describe('replayCoin', () => {
  test('a round trip on a quiet coin loses exactly the fees and rounding', () => {
    const trade = tradeOf(replayCoin(coin([snap(0, START)]), blind(60_000), settings()));
    const buy = quoteBuy(START, SOL / 10n, PUMP_CURVE_FEES);
    if (buy.kind === 'err') throw new Error();
    const exact = quoteSell(buy.value.after, buy.value.tokens, PUMP_CURVE_FEES);
    if (exact.kind === 'err') throw new Error();
    expect(trade.cost).toBe(buy.value.traderQuote + 150_000n);
    expect(trade.outcome).toMatchObject({ kind: 'closed', exit: 'max_hold' });
    if (trade.outcome.kind !== 'closed') return;
    const exactProceeds = exact.value.traderQuote - 150_000n;
    expect(trade.outcome.proceeds).toBeLessThanOrEqual(exactProceeds);
    expect(exactProceeds - trade.outcome.proceeds).toBeLessThan(10n);
    // About 2.5% in curve fees and 0.3% in transaction fees on 0.1 SOL.
    const lossBps = (-headlinePnl(trade) * 10_000n) / trade.cost;
    expect(lossBps).toBeGreaterThanOrEqual(270n);
    expect(lossBps).toBeLessThanOrEqual(290n);
  });

  test('fills at the latest state observed by decision time plus latency', () => {
    const pumped = othersBuy(START, 5n * SOL);
    const history = coin([snap(0, START), snap(600, pumped)]);
    const early = tradeOf(replayCoin(history, blind(60_000), settings({ latencyMs: 450 })));
    const late = tradeOf(replayCoin(history, blind(60_000), settings({ latencyMs: 900 })));
    const atStart = quoteBuy(START, SOL / 10n, PUMP_CURVE_FEES);
    const atPumped = quoteBuy(pumped, SOL / 10n, PUMP_CURVE_FEES);
    if (atStart.kind === 'err' || atPumped.kind === 'err') throw new Error();
    // Same cost, so compare what each would have got back on a later sale: the late fill bought fewer
    // tokens, and both are sold into the same pumped state.
    expect(headlinePnl(early)).toBeGreaterThan(headlinePnl(late));
    expect(early.cost).toBe(atStart.value.traderQuote + 150_000n);
    expect(late.cost).toBe(atPumped.value.traderQuote + 150_000n);
  });

  test('hands a rule only what it has seen, and refuses questions about later moments', () => {
    const states = [START, othersBuy(START, SOL), othersBuy(othersBuy(START, SOL), SOL)];
    const history = coin(states.map((r, i) => snap(i * 1_000, r)));
    const seen: { nowMs: number; progressBps: number }[] = [];
    const watcher: TradingRule = {
      maxHoldMs: 60_000,
      shouldEnter: (market) => {
        seen.push({ nowMs: market.nowMs, progressBps: market.progressBps });
        expect(market.progressBpsAt(market.nowMs - 1_000)).toBe(
          market.nowMs === T0
            ? undefined
            : progressBpsOf(states[(market.nowMs - T0) / 1_000 - 1] as CurveReserves),
        );
        expect(() => market.progressBpsAt(market.nowMs + 1)).toThrow(RangeError);
        return false;
      },
      shouldExit: () => false,
    };
    expect(replayCoin(history, watcher, settings()).kind).toBe('no_entry');
    expect(seen).toEqual(
      states.map((r, i) => ({ nowMs: T0 + i * 1_000, progressBps: progressBpsOf(r) })),
    );
  });

  test('a snapshot observed in the same millisecond is not seen until its turn', () => {
    const second = othersBuy(START, 4n * SOL);
    const history = coin([snap(0, START), { ...snap(0, second), slot: 1_001 }]);
    const answers: (number | undefined)[] = [];
    const rule: TradingRule = {
      maxHoldMs: 60_000,
      shouldEnter: (market) => {
        answers.push(market.progressBpsAt(market.nowMs));
        return false;
      },
      shouldExit: () => false,
    };
    replayCoin(history, rule, settings());
    expect(answers).toEqual([progressBpsOf(START), progressBpsOf(second)]);
  });

  test('does not let a rule sell before its buy has landed', () => {
    const states = [START, othersBuy(START, SOL), othersBuy(START, 2n * SOL)];
    const history = coin([
      snap(0, states[0] as CurveReserves),
      snap(500, states[1] as CurveReserves),
      snap(2_000, states[2] as CurveReserves),
    ]);
    const exitTimes: number[] = [];
    const eager: TradingRule = {
      maxHoldMs: 60_000,
      shouldEnter: () => true,
      shouldExit: (market) => {
        exitTimes.push(market.nowMs);
        return true;
      },
    };
    const trade = tradeOf(replayCoin(history, eager, settings()));
    expect(exitTimes).toEqual([T0 + 2_000]);
    expect(trade.outcome).toMatchObject({ kind: 'closed', exit: 'rule' });
  });

  test('a take-profit exit sells into the later state with our tokens out', () => {
    const later = othersBuy(START, 3n * SOL);
    const history = coin([snap(0, START), snap(5_000, later)]);
    const rule: TradingRule = {
      maxHoldMs: 60_000,
      shouldEnter: () => true,
      shouldExit: (market, position) => market.progressBps >= position.entryProgressBps + 500,
    };
    const trade = tradeOf(replayCoin(history, rule, settings()));
    const buy = quoteBuy(START, SOL / 10n, PUMP_CURVE_FEES);
    if (buy.kind === 'err' || trade.outcome.kind !== 'closed') throw new Error();
    const shifted = withOurTokensOut(later, buy.value.tokens);
    if (shifted === undefined) throw new Error();
    const sell = quoteSell(shifted, buy.value.tokens, PUMP_CURVE_FEES);
    if (sell.kind === 'err') throw new Error();
    expect(trade.outcome.exit).toBe('rule');
    expect(trade.outcome.proceeds).toBe(sell.value.traderQuote - 150_000n);
    const naive = quoteSell(later, buy.value.tokens, PUMP_CURVE_FEES);
    if (naive.kind === 'err') throw new Error();
    expect(sell.value.traderQuote).toBeGreaterThan(naive.value.traderQuote);
    expect(headlinePnl(trade)).toBeGreaterThan(0n);
  });

  test('a stop sees the sale value after all costs', () => {
    const busy = othersBuy(START, 10n * SOL);
    const dumped = othersSell(busy, 150_000_000_000_000n);
    const history = coin([snap(0, busy), snap(5_000, dumped)]);
    const values: bigint[] = [];
    const rule: TradingRule = {
      maxHoldMs: 60_000,
      shouldEnter: () => true,
      shouldExit: (_market, position) => {
        if (position.saleValue !== undefined) values.push(position.saleValue);
        return position.saleValue !== undefined && position.saleValue * 100n <= position.cost * 80n;
      },
    };
    const trade = tradeOf(replayCoin(history, rule, settings()));
    expect(values).toHaveLength(1);
    expect(trade.outcome).toMatchObject({ kind: 'closed', exit: 'rule', proceeds: values[0] });
    expect(headlinePnl(trade)).toBeLessThan(-(trade.cost / 5n));
  });

  test('graduation while holding is worth nothing in the headline and the last curve price at best', () => {
    const near = othersBuy(START, 60n * SOL);
    const done: CurveReserves = { ...near, realTokenReserves: 0n };
    const history = coin([snap(0, START), snap(5_000, near), snap(9_000, done, true)]);
    const trade = tradeOf(replayCoin(history, blind(60_000), settings()));
    expect(trade.outcome.kind).toBe('graduated');
    expect(headlinePnl(trade)).toBe(-trade.cost);
    expect(optimisticPnl(trade)).toBeGreaterThan(0n);
  });

  test('a curve that would have sold out with our buy in it graduates, even if others sell back', () => {
    const early = othersBuy(START, SOL);
    const buy = quoteBuy(early, SOL / 10n, PUMP_CURVE_FEES);
    if (buy.kind === 'err') throw new Error();
    // Others take all but half our holding, then the price falls back.
    const left = buy.value.tokens / 2n;
    const vToken = START.virtualTokenReserves - (START.realTokenReserves - left);
    const vQuote = (START.virtualTokenReserves * START.virtualQuoteReserves) / vToken + 1n;
    const nearlyGone: CurveReserves = {
      virtualTokenReserves: vToken,
      virtualQuoteReserves: vQuote,
      realTokenReserves: left,
      realQuoteReserves: vQuote - START.virtualQuoteReserves,
    };
    const history = coin([snap(0, early), snap(5_000, nearlyGone), snap(20_000, early)]);
    const trade = tradeOf(replayCoin(history, blind(30_000), settings()));
    expect(trade.outcome.kind).toBe('graduated');
    expect(headlinePnl(trade)).toBe(-trade.cost);
    // Only states before the sell-out are a curve price we could have sold at.
    expect(optimisticPnl(trade)).toBeLessThan(0n);
  });

  test('a sell-out between the sell decision and its fill also graduates', () => {
    const early = othersBuy(START, SOL);
    const buy = quoteBuy(early, SOL / 10n, PUMP_CURVE_FEES);
    if (buy.kind === 'err') throw new Error();
    const left = buy.value.tokens / 2n;
    const vToken = START.virtualTokenReserves - (START.realTokenReserves - left);
    const vQuote = (START.virtualTokenReserves * START.virtualQuoteReserves) / vToken + 1n;
    const nearlyGone: CurveReserves = {
      virtualTokenReserves: vToken,
      virtualQuoteReserves: vQuote,
      realTokenReserves: left,
      realQuoteReserves: vQuote - START.virtualQuoteReserves,
    };
    const sellsAt5s: TradingRule = {
      maxHoldMs: 60_000,
      shouldEnter: () => true,
      shouldExit: (market) => market.nowMs >= T0 + 5_000,
    };
    const history = coin([
      snap(0, early),
      snap(5_000, early),
      snap(5_300, nearlyGone),
      snap(5_600, early),
    ]);
    expect(tradeOf(replayCoin(history, sellsAt5s, settings())).outcome.kind).toBe('graduated');
  });

  test('a buy for more than the curve has left is held through graduation at full cost', () => {
    const sliver = othersBuy(START, 84_990_000_000n);
    const done: CurveReserves = { ...sliver, realTokenReserves: 0n };
    const late: TradingRule = {
      maxHoldMs: 60_000,
      shouldEnter: (market) => market.progressBps > 9_990,
      shouldExit: () => false,
    };
    const history = coin([snap(0, START), snap(1_000, sliver), snap(10_000, done, true)]);
    const trade = tradeOf(replayCoin(history, late, settings()));
    expect(trade.cost).toBe(SOL / 10n + 150_000n);
    expect(trade.outcome).toEqual({ kind: 'graduated', lastCurveProceeds: undefined });
    const hole = { fromMs: T0 + 1_100, toMs: T0 + 1_500 };
    expect(tradeOf(replayCoin(history, late, settings({ holes: [hole] }))).outcome.kind).toBe(
      'gap',
    );
  });

  test('take-profit counts from the state the buy filled on', () => {
    const atFill = othersBuy(START, 2n * SOL);
    const later = othersBuy(atFill, SOL / 2n);
    const history = coin([snap(0, START), snap(500, atFill), snap(5_000, later)]);
    const entries: number[] = [];
    const rule: TradingRule = {
      maxHoldMs: 60_000,
      shouldEnter: () => true,
      shouldExit: (_market, position) => {
        entries.push(position.entryProgressBps);
        return false;
      },
    };
    replayCoin(history, rule, settings());
    expect(entries).toEqual([progressBpsOf(atFill)]);
  });

  test('a hole while holding makes a gap trade', () => {
    const history = coin([snap(0, START), snap(20_000, othersBuy(START, SOL))]);
    const hole = { fromMs: T0 + 10_000, toMs: T0 + 12_000 };
    const trade = tradeOf(replayCoin(history, blind(60_000), settings({ holes: [hole] })));
    expect(trade.outcome.kind).toBe('gap');
    expect(headlinePnl(trade)).toBe(-trade.cost);
    const after = tradeOf(replayCoin(history, blind(5_000), settings({ holes: [hole] })));
    expect(after.outcome.kind).toBe('closed');
  });

  test('enters only while the longest hold and latency still fit the window', () => {
    const lastEntry = 30 * 60_000 - 60_000 - 900;
    const fits = coin([snap(lastEntry, START)]);
    const tooLate = coin([snap(lastEntry + 1, START)]);
    expect(replayCoin(fits, blind(60_000), settings()).kind).toBe('traded');
    expect(replayCoin(tooLate, blind(60_000), settings()).kind).toBe('no_entry');
  });

  test('a curve complete by the fill leaves the order unfilled', () => {
    const done: CurveReserves = { ...START, realTokenReserves: 0n };
    const history = coin([snap(0, START), snap(300, done, true)]);
    expect(replayCoin(history, blind(60_000), settings())).toEqual({
      kind: 'unfilled',
      reason: 'curve_complete',
    });
  });
});
