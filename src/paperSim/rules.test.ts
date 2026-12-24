import { describe, expect, test } from 'vitest';
import type { HeldPosition, MarketView } from './replayCoin.js';
import { progressSpeed, progressThreshold, RULE_GRID } from './rules.js';

const market = (
  nowMs: number,
  progressBps: number,
  history: readonly (readonly [number, number])[] = [],
): MarketView => ({
  nowMs,
  launchedAtMs: 0,
  progressBps,
  progressBpsAt: (atMs) => {
    if (atMs > nowMs) throw new RangeError();
    let found: number | undefined;
    for (const [t, p] of history) if (t <= atMs) found = p;
    return found;
  },
});

const position = (over: Partial<HeldPosition> = {}): HeldPosition => ({
  enteredAtMs: 0,
  entryProgressBps: 2_000,
  cost: 100_000_000n,
  saleValue: 100_000_000n,
  ...over,
});

const exits = { takeProfitPoints: 15, stopLossPercent: 20, maxHoldMs: 120_000 };

describe('RULE_GRID', () => {
  test('is the 101 settings fixed in the design note, each labelled once', () => {
    const count = (family: string) => RULE_GRID.filter((s) => s.family === family).length;
    expect([count('blind'), count('progress'), count('speed')]).toEqual([5, 48, 48]);
    expect(new Set(RULE_GRID.map((s) => s.label)).size).toBe(RULE_GRID.length);
  });
});

describe('progressThreshold', () => {
  const rule = progressThreshold({ atLeastPercent: 20, withinMs: 60_000 }, exits);

  test('enters at the threshold only inside the time limit', () => {
    expect(rule.shouldEnter(market(60_000, 2_000))).toBe(true);
    expect(rule.shouldEnter(market(60_000, 1_999))).toBe(false);
    expect(rule.shouldEnter(market(60_001, 5_000))).toBe(false);
  });

  test('takes profit at the target and stops at the loss limit, inclusive', () => {
    expect(rule.shouldExit(market(1, 3_500), position())).toBe(true);
    expect(rule.shouldExit(market(1, 3_499), position())).toBe(false);
    expect(rule.shouldExit(market(1, 2_000), position({ saleValue: 80_000_000n }))).toBe(true);
    expect(rule.shouldExit(market(1, 2_000), position({ saleValue: 80_000_001n }))).toBe(false);
    expect(rule.shouldExit(market(1, 2_000), position({ saleValue: undefined }))).toBe(false);
  });
});

describe('progressSpeed', () => {
  const rule = progressSpeed({ risePoints: 10, overMs: 10_000 }, exits);

  test('waits until the coin is as old as its look-back', () => {
    expect(rule.shouldEnter(market(9_999, 3_000, [[0, 2_000]]))).toBe(false);
  });

  test('enters on a rise of at least the points over the look-back', () => {
    const history = [
      [0, 500],
      [4_000, 1_000],
    ] as const;
    expect(rule.shouldEnter(market(14_000, 2_000, history))).toBe(true);
    expect(rule.shouldEnter(market(14_000, 1_999, history))).toBe(false);
    expect(rule.shouldEnter(market(10_000, 1_499, history))).toBe(false);
  });
});
