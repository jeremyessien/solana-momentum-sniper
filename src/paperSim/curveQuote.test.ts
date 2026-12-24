import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { VALIDATED_LAUNCH_CONSTANTS } from '../curveTracker/decodePumpGlobal.js';
import {
  type CurveFees,
  type CurveFill,
  type CurveReserves,
  PUMP_CURVE_FEES,
  quoteBuy,
  quoteSell,
} from './curveQuote.js';

type CapturedTrade = {
  readonly signature: string;
  readonly instruction: string;
  readonly isBuy: boolean;
  readonly solAmount: string;
  readonly tokenAmount: string;
  readonly after: Record<keyof CurveReserves, string>;
  readonly feeBasisPoints: string;
  readonly fee: string;
  readonly creatorFeeBasisPoints: string;
  readonly creatorFee: string;
  readonly buyerPaid: string | null;
};

const { trades } = JSON.parse(
  readFileSync(
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../tests/fixtures/pumpfun-curve-trades.json',
    ),
    'utf-8',
  ),
) as { trades: readonly CapturedTrade[] };

const sol = (trade: CapturedTrade): bigint => BigInt(trade.solAmount);
const tokens = (trade: CapturedTrade): bigint => BigInt(trade.tokenAmount);
const feesOf = (trade: CapturedTrade): CurveFees => ({
  protocolBps: BigInt(trade.feeBasisPoints),
  creatorBps: BigInt(trade.creatorFeeBasisPoints),
});
const afterOf = (trade: CapturedTrade): CurveReserves => ({
  virtualTokenReserves: BigInt(trade.after.virtualTokenReserves),
  virtualQuoteReserves: BigInt(trade.after.virtualQuoteReserves),
  realTokenReserves: BigInt(trade.after.realTokenReserves),
  realQuoteReserves: BigInt(trade.after.realQuoteReserves),
});

// The TradeEvent carries the reserves after the trade; undo the trade to get the state it saw.
const beforeOf = (trade: CapturedTrade): CurveReserves => {
  const after = afterOf(trade);
  const direction = trade.isBuy ? 1n : -1n;
  return {
    virtualTokenReserves: after.virtualTokenReserves + direction * tokens(trade),
    virtualQuoteReserves: after.virtualQuoteReserves - direction * sol(trade),
    realTokenReserves: after.realTokenReserves + direction * tokens(trade),
    realQuoteReserves: after.realQuoteReserves - direction * sol(trade),
  };
};

const filled = (result: ReturnType<typeof quoteBuy>): CurveFill => {
  if (result.kind === 'err') throw new Error(`quote failed: ${result.error.kind}`);
  return result.value;
};

const sells = trades.filter((t) => !t.isBuy);
const buys = trades.filter((t) => t.isBuy);
// Buy and BuyV3 name the token amount; the ExactQuoteIn and ExactSolIn variants name the SOL.
// A buy that empties the curve is capped by the program, which the simulator never does.
const emptiesCurve = (t: CapturedTrade): boolean => BigInt(t.after.realTokenReserves) === 0n;
const exactTokenBuys = buys.filter((t) => !t.instruction.includes('Exact') && !emptiesCurve(t));
const cappedBuys = buys.filter(emptiesCurve);
const exactSolBuys = buys.filter((t) => t.instruction.includes('Exact'));

const freshCurve: CurveReserves = {
  virtualTokenReserves: VALIDATED_LAUNCH_CONSTANTS.initialVirtualTokenReserves,
  virtualQuoteReserves: VALIDATED_LAUNCH_CONSTANTS.initialVirtualSolReserves,
  realTokenReserves: VALIDATED_LAUNCH_CONSTANTS.initialRealTokenReserves,
  realQuoteReserves: 0n,
};

describe('the captured trades', () => {
  // The simulator buys with a SOL budget, as 10 of the 12 captured buys do, so exact-token buys are
  // checked when the capture has them but not required.
  test('cover enough sells and SOL-budget buys to mean something', () => {
    expect(sells.length).toBeGreaterThanOrEqual(10);
    expect(exactSolBuys.length).toBeGreaterThanOrEqual(5);
  });

  test('all paid the fee rates the simulator assumes, including trades past 80% of the curve', () => {
    const progressOf = (t: CapturedTrade): bigint =>
      ((VALIDATED_LAUNCH_CONSTANTS.initialRealTokenReserves - BigInt(t.after.realTokenReserves)) *
        100n) /
      VALIDATED_LAUNCH_CONSTANTS.initialRealTokenReserves;
    expect(trades.filter((t) => progressOf(t) > 80n).length).toBeGreaterThanOrEqual(5);
    for (const t of trades) {
      expect([BigInt(t.feeBasisPoints), BigInt(t.creatorFeeBasisPoints)]).toEqual([
        PUMP_CURVE_FEES.protocolBps,
        PUMP_CURVE_FEES.creatorBps,
      ]);
    }
  });
});

describe('quoteSell against real sells', () => {
  test.each(sells.map((t) => [t.signature.slice(0, 8), t] as const))('%s', (_, trade) => {
    const fill = filled(quoteSell(beforeOf(trade), tokens(trade), feesOf(trade)));
    expect(fill.curveQuote).toBe(sol(trade));
    expect(fill.protocolFee).toBe(BigInt(trade.fee));
    expect(fill.creatorFee).toBe(BigInt(trade.creatorFee));
    expect(fill.after).toEqual(afterOf(trade));
  });
});

describe('quoteBuy against real buys', () => {
  const budgetOf = (trade: CapturedTrade): bigint =>
    sol(trade) + BigInt(trade.fee) + BigInt(trade.creatorFee);

  test.each(
    exactTokenBuys.map((t) => [t.signature.slice(0, 8), t] as const),
  )('exact tokens %s', (_, trade) => {
    const fill = filled(quoteBuy(beforeOf(trade), budgetOf(trade), feesOf(trade)));
    expect(fill.curveQuote).toBe(sol(trade));
    expect(fill.tokens).toBe(tokens(trade));
    expect(fill.protocolFee).toBe(BigInt(trade.fee));
    expect(fill.creatorFee).toBe(BigInt(trade.creatorFee));
    expect(fill.after).toEqual(afterOf(trade));
  });

  test.each(
    cappedBuys.map((t) => [t.signature.slice(0, 8), t] as const),
  )('a buy that took the last tokens is refused rather than priced, %s', (_, trade) => {
    expect(quoteBuy(beforeOf(trade), budgetOf(trade), feesOf(trade))).toEqual({
      kind: 'err',
      error: { kind: 'exceeds_curve' },
    });
  });

  test.each(
    exactSolBuys.map((t) => [t.signature.slice(0, 8), t] as const),
  )('exact SOL in %s: same SOL and fees, tokens within 1e-7', (_, trade) => {
    const fill = filled(quoteBuy(beforeOf(trade), budgetOf(trade), feesOf(trade)));
    expect(fill.curveQuote).toBe(sol(trade));
    expect(fill.protocolFee).toBe(BigInt(trade.fee));
    expect(fill.creatorFee).toBe(BigInt(trade.creatorFee));
    const extra = fill.tokens - tokens(trade);
    expect(extra).toBeGreaterThanOrEqual(0n);
    expect(extra * 10_000_000n).toBeLessThanOrEqual(tokens(trade));
  });

  test.each(
    buys.filter((t) => t.buyerPaid !== null).map((t) => [t.signature.slice(0, 8), t] as const),
  )('what the buyer actually spent puts the same SOL into the curve, %s', (_, trade) => {
    const fill = filled(quoteBuy(beforeOf(trade), BigInt(trade.buyerPaid ?? 0), feesOf(trade)));
    expect(fill.curveQuote).toBe(sol(trade));
    expect(fill.traderQuote).toBe(BigInt(trade.buyerPaid ?? 0));
  });
});

describe('quoteBuy', () => {
  test('puts into the curve the most that fits the budget with both fees on top', () => {
    for (const budget of [1_000n, 1_013n, 99_999n, 4_600_000n, 100_000_000n, 1_234_567_891n]) {
      const fill = filled(quoteBuy(freshCurve, budget, PUMP_CURVE_FEES));
      expect(fill.traderQuote).toBeLessThanOrEqual(budget);
      const next = fill.curveQuote + 1n;
      const nextTotal = next + (next * 95n + 9_999n) / 10_000n + (next * 30n + 9_999n) / 10_000n;
      expect(nextTotal).toBeGreaterThan(budget);
    }
  });

  test('refuses a budget of zero, one that buys nothing, and one bigger than the curve', () => {
    expect(quoteBuy(freshCurve, 0n, PUMP_CURVE_FEES)).toEqual({
      kind: 'err',
      error: { kind: 'non_positive_amount' },
    });
    expect(quoteBuy(freshCurve, 1n, PUMP_CURVE_FEES)).toEqual({
      kind: 'err',
      error: { kind: 'rounds_to_nothing' },
    });
    expect(quoteBuy(freshCurve, 1_000_000_000_000n, PUMP_CURVE_FEES)).toEqual({
      kind: 'err',
      error: { kind: 'exceeds_curve' },
    });
  });
});

describe('quoteSell', () => {
  test('refuses zero, dust, and selling more SOL out than the curve holds', () => {
    expect(quoteSell(freshCurve, 0n, PUMP_CURVE_FEES)).toEqual({
      kind: 'err',
      error: { kind: 'non_positive_amount' },
    });
    const bought = filled(quoteBuy(freshCurve, 100_000_000n, PUMP_CURVE_FEES));
    expect(quoteSell(bought.after, 1n, PUMP_CURVE_FEES)).toEqual({
      kind: 'err',
      error: { kind: 'rounds_to_nothing' },
    });
    expect(quoteSell(bought.after, bought.tokens * 2n, PUMP_CURVE_FEES)).toEqual({
      kind: 'err',
      error: { kind: 'exceeds_curve' },
    });
  });

  test('a 0.1 SOL round trip with nobody else trading loses about 2.5% to fees', () => {
    const budget = 100_000_000n;
    const bought = filled(quoteBuy(freshCurve, budget, PUMP_CURVE_FEES));
    const sold = filled(quoteSell(bought.after, bought.tokens, PUMP_CURVE_FEES));
    const keptBps = (sold.traderQuote * 10_000n) / budget;
    expect(keptBps).toBeGreaterThanOrEqual(9_750n);
    expect(keptBps).toBeLessThan(9_760n);
    expect(sold.after.realQuoteReserves).toBeGreaterThanOrEqual(0n);
  });
});
