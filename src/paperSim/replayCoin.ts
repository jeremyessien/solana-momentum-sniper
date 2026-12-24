import { VALIDATED_LAUNCH_CONSTANTS } from '../curveTracker/decodePumpGlobal.js';
import type { CoinHistory, CurveSnapshot, TimeInterval } from './coinHistory.js';
import { type CurveFees, type CurveReserves, quoteBuy, quoteSell } from './curveQuote.js';

export type MarketView = {
  readonly nowMs: number;
  readonly launchedAtMs: number;
  readonly progressBps: number;
  // Progress as last seen at an earlier moment; undefined before the first snapshot.
  readonly progressBpsAt: (atMs: number) => number | undefined;
};

export type HeldPosition = {
  readonly enteredAtMs: number;
  // At the state the buy filled on, which the bot knows once the buy has landed.
  readonly entryProgressBps: number;
  readonly cost: bigint;
  // What selling everything into the latest seen state would pay, after all costs.
  readonly saleValue: bigint | undefined;
};

export type TradingRule = {
  readonly maxHoldMs: number;
  readonly shouldEnter: (market: MarketView) => boolean;
  readonly shouldExit: (market: MarketView, position: HeldPosition) => boolean;
};

export type ReplaySettings = {
  readonly latencyMs: number;
  readonly sizeLamports: bigint;
  readonly txFeeLamports: bigint;
  readonly fees: CurveFees;
  readonly holes: readonly TimeInterval[];
};

export type TradeOutcome =
  | { readonly kind: 'closed'; readonly exit: 'rule' | 'max_hold'; readonly proceeds: bigint }
  | { readonly kind: 'graduated'; readonly lastCurveProceeds: bigint | undefined }
  | { readonly kind: 'gap' };

export type SimulatedTrade = {
  readonly launchId: number;
  readonly detectedAtMs: number;
  readonly enteredAtMs: number;
  readonly cost: bigint;
  readonly outcome: TradeOutcome;
};

export type CoinReplay =
  | { readonly kind: 'no_entry' }
  | { readonly kind: 'unfilled'; readonly reason: 'curve_complete' | 'quote_failed' }
  | { readonly kind: 'traded'; readonly trade: SimulatedTrade };

const BPS = 10_000n;
const INITIAL_REAL = VALIDATED_LAUNCH_CONSTANTS.initialRealTokenReserves;

export const progressBpsOf = (reserves: CurveReserves): number =>
  Number(((INITIAL_REAL - reserves.realTokenReserves) * BPS) / INITIAL_REAL);

// Graduated and gap trades count as worth nothing.
export const headlinePnl = (trade: SimulatedTrade): bigint =>
  (trade.outcome.kind === 'closed' ? trade.outcome.proceeds : 0n) - trade.cost;

// Graduated trades at the last curve price instead.
export const optimisticPnl = (trade: SimulatedTrade): bigint => {
  const { outcome } = trade;
  if (outcome.kind === 'closed') return outcome.proceeds - trade.cost;
  if (outcome.kind === 'graduated') return (outcome.lastCurveProceeds ?? 0n) - trade.cost;
  return -trade.cost;
};

// The recorded state with our tokens still out of the curve. Others' net token flow stays as
// recorded and the product vToken * vQuote is kept. Undefined when the curve would already have
// sold out with our buy in it.
export const withOurTokensOut = (
  recorded: CurveReserves,
  tokens: bigint,
): CurveReserves | undefined => {
  if (recorded.realTokenReserves - tokens <= 0n) return undefined;
  const virtualTokenReserves = recorded.virtualTokenReserves - tokens;
  const virtualQuoteReserves =
    (recorded.virtualTokenReserves * recorded.virtualQuoteReserves) / virtualTokenReserves;
  return {
    virtualTokenReserves,
    virtualQuoteReserves,
    realTokenReserves: recorded.realTokenReserves - tokens,
    realQuoteReserves:
      recorded.realQuoteReserves + (virtualQuoteReserves - recorded.virtualQuoteReserves),
  };
};

const overlapsHole = (holes: readonly TimeInterval[], fromMs: number, toMs: number): boolean =>
  holes.some((hole) => hole.fromMs <= toMs && hole.toMs >= fromMs);

export const replayCoin = (
  coin: CoinHistory,
  rule: TradingRule,
  settings: ReplaySettings,
): CoinReplay => {
  const snapshots = coin.snapshots;
  const first = snapshots[0];
  if (first === undefined) return { kind: 'no_entry' };
  const launchedAtMs = first.observedAtMs;
  const at = (index: number): CurveSnapshot => {
    const snapshot = snapshots[index];
    if (snapshot === undefined) throw new RangeError(`no snapshot ${index}`);
    return snapshot;
  };
  const progressAt = (index: number): number => progressBpsOf(at(index).reserves);

  // The latest snapshot observed at or before atMs, among indices up to `upto`.
  const latestAt = (atMs: number, upto = snapshots.length - 1): number => {
    let lo = 0;
    let hi = upto;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (at(mid).observedAtMs <= atMs) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found;
  };

  const viewAt = (index: number): MarketView => {
    const nowMs = at(index).observedAtMs;
    return {
      nowMs,
      launchedAtMs,
      progressBps: progressAt(index),
      progressBpsAt: (atMs) => {
        if (atMs > nowMs) throw new RangeError('a rule asked about a moment it has not seen');
        const seen = latestAt(atMs, index);
        return seen < 0 ? undefined : progressAt(seen);
      },
    };
  };

  const lastEntryMs = coin.windowEndMs - rule.maxHoldMs - settings.latencyMs;
  let entryIndex = -1;
  for (const [i, snapshot] of snapshots.entries()) {
    if (snapshot.observedAtMs > lastEntryMs || snapshot.complete) break;
    if (rule.shouldEnter(viewAt(i))) {
      entryIndex = i;
      break;
    }
  }
  if (entryIndex < 0) return { kind: 'no_entry' };

  const enteredAtMs = at(entryIndex).observedAtMs;
  const filledAtMs = enteredAtMs + settings.latencyMs;
  const fillIndex = latestAt(filledAtMs);
  const fill = at(fillIndex);
  if (fill.complete) return { kind: 'unfilled', reason: 'curve_complete' };
  const buy = quoteBuy(fill.reserves, settings.sizeLamports, settings.fees);

  const traded = (cost: bigint, outcome: TradeOutcome): CoinReplay => ({
    kind: 'traded',
    trade: { launchId: coin.launchId, detectedAtMs: coin.detectedAtMs, enteredAtMs, cost, outcome },
  });

  if (buy.kind === 'err') {
    // A buy for more than the curve has left takes the rest and completes it, leaving us holding
    // through graduation. Charged the whole budget, which is the most it could cost.
    if (buy.error.kind !== 'exceeds_curve') return { kind: 'unfilled', reason: 'quote_failed' };
    const fullCost = settings.sizeLamports + settings.txFeeLamports;
    if (overlapsHole(settings.holes, enteredAtMs, filledAtMs))
      return traded(fullCost, { kind: 'gap' });
    return traded(fullCost, {
      kind: 'graduated',
      lastCurveProceeds: undefined,
    });
  }
  const { tokens } = buy.value;
  const cost = buy.value.traderQuote + settings.txFeeLamports;

  const saleValueAt = (index: number): bigint | undefined => {
    const reserves = withOurTokensOut(at(index).reserves, tokens);
    if (reserves === undefined) return undefined;
    const sell = quoteSell(reserves, tokens, settings.fees);
    if (sell.kind === 'err') return sell.error.kind === 'rounds_to_nothing' ? 0n : undefined;
    return sell.value.traderQuote - settings.txFeeLamports;
  };

  // From the fill on, the curve is over once it completes, or once others have bought so much that
  // with our tokens out it would have sold out.
  const curveOverAt = (index: number): boolean =>
    at(index).complete || withOurTokensOut(at(index).reserves, tokens) === undefined;

  const endOfCurve = (overIndex: number, toMs: number): CoinReplay => {
    if (overlapsHole(settings.holes, enteredAtMs, toMs)) return traded(cost, { kind: 'gap' });
    const lastCurveProceeds = overIndex > fillIndex ? saleValueAt(overIndex - 1) : undefined;
    return traded(cost, { kind: 'graduated', lastCurveProceeds });
  };

  if (curveOverAt(fillIndex)) return endOfCurve(fillIndex, filledAtMs);
  const entryProgressBps = progressAt(fillIndex);

  const deadlineMs = enteredAtMs + rule.maxHoldMs;
  let exitAtMs = deadlineMs;
  let exit: 'rule' | 'max_hold' = 'max_hold';
  for (let i = fillIndex + 1; i < snapshots.length; i++) {
    const snapshot = at(i);
    if (snapshot.observedAtMs >= deadlineMs) break;
    if (curveOverAt(i)) return endOfCurve(i, snapshot.observedAtMs);
    const position: HeldPosition = {
      enteredAtMs,
      entryProgressBps,
      cost,
      saleValue: saleValueAt(i),
    };
    if (rule.shouldExit(viewAt(i), position)) {
      exitAtMs = snapshot.observedAtMs;
      exit = 'rule';
      break;
    }
  }

  const exitFilledAtMs = exitAtMs + settings.latencyMs;
  const exitIndex = latestAt(exitFilledAtMs);
  for (let i = fillIndex + 1; i <= exitIndex; i++) {
    if (curveOverAt(i)) return endOfCurve(i, exitFilledAtMs);
  }
  if (overlapsHole(settings.holes, enteredAtMs, exitFilledAtMs))
    return traded(cost, { kind: 'gap' });
  const proceeds = saleValueAt(exitIndex);
  if (proceeds === undefined) return endOfCurve(exitIndex, exitFilledAtMs);
  return traded(cost, { kind: 'closed', exit, proceeds });
};
