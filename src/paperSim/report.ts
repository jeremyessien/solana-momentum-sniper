import { headlinePnl, optimisticPnl, type SimulatedTrade } from './replayCoin.js';

export type TradeSummary = {
  readonly trades: number;
  readonly totalPnl: bigint;
  readonly meanPnl: bigint;
  readonly medianPnl: bigint;
  readonly p10Pnl: bigint;
  readonly p90Pnl: bigint;
  readonly worstTenthMeanPnl: bigint;
  readonly bestFiveTotalPnl: bigint;
  readonly wins: number;
  readonly graduated: number;
  readonly gaps: number;
  readonly optimisticTotalPnl: bigint;
};

const quantile = (sorted: readonly bigint[], p: number): bigint =>
  sorted[Math.floor(p * (sorted.length - 1))] ?? 0n;

const meanOf = (values: readonly bigint[]): bigint =>
  values.length === 0 ? 0n : values.reduce((sum, v) => sum + v, 0n) / BigInt(values.length);

export const summarizeTrades = (trades: readonly SimulatedTrade[]): TradeSummary => {
  const pnls = trades.map(headlinePnl).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const totalPnl = pnls.reduce((sum, p) => sum + p, 0n);
  return {
    trades: trades.length,
    totalPnl,
    meanPnl: meanOf(pnls),
    medianPnl: quantile(pnls, 0.5),
    p10Pnl: quantile(pnls, 0.1),
    p90Pnl: quantile(pnls, 0.9),
    worstTenthMeanPnl: meanOf(pnls.slice(0, Math.max(1, Math.ceil(pnls.length / 10)))),
    bestFiveTotalPnl: pnls.slice(-5).reduce((sum, p) => sum + p, 0n),
    wins: pnls.filter((p) => p > 0n).length,
    graduated: trades.filter((t) => t.outcome.kind === 'graduated').length,
    gaps: trades.filter((t) => t.outcome.kind === 'gap').length,
    optimisticTotalPnl: trades.reduce((sum, t) => sum + optimisticPnl(t), 0n),
  };
};

// Coins detected before this time choose the settings; the rest judge them.
export const splitTimeMs = (detectedAtMs: readonly number[], fraction: number): number => {
  if (detectedAtMs.length === 0) return 0;
  const first = detectedAtMs.reduce((a, b) => Math.min(a, b));
  const last = detectedAtMs.reduce((a, b) => Math.max(a, b));
  return first + fraction * (last - first);
};

export const pickBest = <T extends { readonly summary: TradeSummary }>(
  candidates: readonly T[],
  minTrades: number,
): T | undefined => {
  let best: T | undefined;
  for (const candidate of candidates) {
    if (candidate.summary.trades < minTrades) continue;
    if (best === undefined || candidate.summary.totalPnl > best.summary.totalPnl) best = candidate;
  }
  return best;
};

export const formatSol = (lamports: bigint, decimals = 4): string => {
  const negative = lamports < 0n;
  const abs = negative ? -lamports : lamports;
  const scale = 10n ** BigInt(9 - decimals);
  const rounded = (abs + scale / 2n) / scale;
  const unit = 10n ** BigInt(decimals);
  const whole = rounded / unit;
  const fraction = (rounded % unit).toString().padStart(decimals, '0');
  return `${negative && rounded !== 0n ? '-' : ''}${whole}.${fraction}`;
};

export const formatSummary = (s: TradeSummary): string =>
  s.trades === 0
    ? 'no trades'
    : [
        `${s.trades} trades`,
        `total ${formatSol(s.totalPnl)} SOL`,
        `mean ${formatSol(s.meanPnl)}`,
        `median ${formatSol(s.medianPnl)}`,
        `p10 ${formatSol(s.p10Pnl)}`,
        `p90 ${formatSol(s.p90Pnl)}`,
        `worst 10% mean ${formatSol(s.worstTenthMeanPnl)}`,
        `wins ${Math.round((100 * s.wins) / s.trades)}%`,
        `graduated ${s.graduated} (at last curve price ${formatSol(s.optimisticTotalPnl)} total)`,
        `gaps ${s.gaps}`,
        ...(s.totalPnl > 0n && s.totalPnl - s.bestFiveTotalPnl <= 0n
          ? ['POSITIVE ONLY THROUGH ITS 5 BEST TRADES']
          : []),
      ].join(', ');
