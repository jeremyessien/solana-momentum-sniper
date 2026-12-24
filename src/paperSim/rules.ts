import type { HeldPosition, MarketView, TradingRule } from './replayCoin.js';

export type RuleFamily = 'blind' | 'progress' | 'speed';

export type RuleSetting = {
  readonly family: RuleFamily;
  readonly label: string;
  readonly rule: TradingRule;
};

type Exits = {
  readonly takeProfitPoints: number;
  readonly stopLossPercent: number;
  readonly maxHoldMs: number;
};

const shouldExitOn =
  (exits: Exits) =>
  (market: MarketView, position: HeldPosition): boolean => {
    if (market.progressBps >= position.entryProgressBps + exits.takeProfitPoints * 100) return true;
    const value = position.saleValue;
    return (
      value !== undefined && value * 100n <= position.cost * BigInt(100 - exits.stopLossPercent)
    );
  };

export const blindEntry = (maxHoldMs: number): TradingRule => ({
  maxHoldMs,
  shouldEnter: () => true,
  shouldExit: () => false,
});

export const progressThreshold = (
  entry: { readonly atLeastPercent: number; readonly withinMs: number },
  exits: Exits,
): TradingRule => ({
  maxHoldMs: exits.maxHoldMs,
  shouldEnter: (market) =>
    market.nowMs - market.launchedAtMs <= entry.withinMs &&
    market.progressBps >= entry.atLeastPercent * 100,
  shouldExit: shouldExitOn(exits),
});

// Needs a coin at least `overMs` old, so a creator's own buy at launch doesn't count as a rise.
export const progressSpeed = (
  entry: { readonly risePoints: number; readonly overMs: number },
  exits: Exits,
): TradingRule => ({
  maxHoldMs: exits.maxHoldMs,
  shouldEnter: (market) => {
    const sinceMs = market.nowMs - entry.overMs;
    if (sinceMs < market.launchedAtMs) return false;
    const before = market.progressBpsAt(sinceMs);
    return before !== undefined && market.progressBps - before >= entry.risePoints * 100;
  },
  shouldExit: shouldExitOn(exits),
});

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

const EXIT_GRID: readonly Exits[] = [15, 30].flatMap((takeProfitPoints) =>
  [20, 40].flatMap((stopLossPercent) =>
    [2 * MINUTE, 10 * MINUTE].map((maxHoldMs) => ({
      takeProfitPoints,
      stopLossPercent,
      maxHoldMs,
    })),
  ),
);

const exitLabel = (exits: Exits): string =>
  `tp+${exits.takeProfitPoints} sl-${exits.stopLossPercent}% hold ${exits.maxHoldMs / MINUTE}m`;

// Fixed in the design note before any results were looked at. Changing it means saying so in the
// report, because the number of settings tried is part of reading the best one.
export const RULE_GRID: readonly RuleSetting[] = [
  ...[30 * SECOND, MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE].map(
    (holdMs): RuleSetting => ({
      family: 'blind',
      label: `blind hold ${holdMs / SECOND}s`,
      rule: blindEntry(holdMs),
    }),
  ),
  ...[10, 20, 30].flatMap((atLeastPercent) =>
    [60 * SECOND, 180 * SECOND].flatMap((withinMs) =>
      EXIT_GRID.map(
        (exits): RuleSetting => ({
          family: 'progress',
          label: `progress ≥${atLeastPercent}% within ${withinMs / SECOND}s, ${exitLabel(exits)}`,
          rule: progressThreshold({ atLeastPercent, withinMs }, exits),
        }),
      ),
    ),
  ),
  ...[5, 10, 20].flatMap((risePoints) =>
    [10 * SECOND, 30 * SECOND].flatMap((overMs) =>
      EXIT_GRID.map(
        (exits): RuleSetting => ({
          family: 'speed',
          label: `speed +${risePoints} in ${overMs / SECOND}s, ${exitLabel(exits)}`,
          rule: progressSpeed({ risePoints, overMs }, exits),
        }),
      ),
    ),
  ),
];
