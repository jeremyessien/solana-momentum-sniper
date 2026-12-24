import { describe, expect, test } from 'vitest';
import type { SimulatedTrade, TradeOutcome } from './replayCoin.js';
import { formatSol, pickBest, splitTimeMs, summarizeTrades } from './report.js';

const trade = (cost: bigint, outcome: TradeOutcome): SimulatedTrade => ({
  launchId: 1,
  detectedAtMs: 0,
  enteredAtMs: 0,
  cost,
  outcome,
});

const closed = (pnl: bigint): SimulatedTrade =>
  trade(100n, { kind: 'closed', exit: 'rule', proceeds: 100n + pnl });

describe('summarizeTrades', () => {
  test('counts graduated and gap trades as worth nothing, and graduated at the last price apart', () => {
    const summary = summarizeTrades([
      closed(30n),
      closed(-10n),
      trade(100n, { kind: 'graduated', lastCurveProceeds: 250n }),
      trade(100n, { kind: 'gap' }),
    ]);
    expect(summary).toEqual({
      trades: 4,
      totalPnl: 30n - 10n - 100n - 100n,
      meanPnl: -45n,
      medianPnl: -100n,
      p10Pnl: -100n,
      p90Pnl: -10n,
      wins: 1,
      graduated: 1,
      gaps: 1,
      optimisticTotalPnl: 30n - 10n + 150n - 100n,
    });
  });

  test('is all zero with no trades', () => {
    expect(summarizeTrades([])).toMatchObject({
      trades: 0,
      totalPnl: 0n,
      meanPnl: 0n,
      medianPnl: 0n,
    });
  });
});

describe('splitTimeMs and pickBest', () => {
  test('splits by time, not by count', () => {
    expect(splitTimeMs([0, 1, 2, 1_000], 0.6)).toBe(600);
  });

  test('picks the highest total among settings with enough trades', () => {
    const a = { name: 'a', summary: summarizeTrades([closed(500n)]) };
    const b = { name: 'b', summary: summarizeTrades([closed(10n), closed(10n)]) };
    expect(pickBest([a, b], 2)?.name).toBe('b');
    expect(pickBest([a, b], 1)?.name).toBe('a');
    expect(pickBest([a, b], 3)).toBeUndefined();
  });
});

describe('formatSol', () => {
  test('rounds lamports to the shown decimals without going through a float', () => {
    expect(formatSol(123_456_789n)).toBe('0.1235');
    expect(formatSol(-50_000n)).toBe('-0.0001');
    expect(formatSol(-40_000n)).toBe('0.0000');
    expect(formatSol(12_000_000_000n, 2)).toBe('12.00');
  });
});
