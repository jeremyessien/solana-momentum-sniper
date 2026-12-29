import type { SwapOrder } from '../shared/swapOrder.js';
import type { PaperOrderOutcome } from './placePaperOrder.js';

export type OrderResult = {
  readonly id: string;
  readonly mode: 'paper';
  readonly status: PaperOrderOutcome['kind'];
  readonly quotedOutputAmount?: string;
  readonly worstCaseOutputAmount?: string;
  readonly priceImpactFraction?: number;
  readonly route?: readonly string[];
  readonly filledAtMs?: number;
  readonly reason?: string;
};

export type RunExecutorDeps = {
  readonly orders: readonly SwapOrder[];
  readonly place: (order: SwapOrder, signal: AbortSignal) => Promise<PaperOrderOutcome>;
  readonly signal: AbortSignal;
};

const toResult = (order: SwapOrder, outcome: PaperOrderOutcome): OrderResult => {
  if (outcome.kind === 'rejected' || outcome.kind === 'failed') {
    return { id: order.id, mode: 'paper', status: outcome.kind, reason: outcome.reason };
  }
  return {
    id: order.id,
    mode: 'paper',
    status: outcome.kind,
    quotedOutputAmount: outcome.fill.quotedOutputAmount.toString(),
    worstCaseOutputAmount: outcome.fill.worstCaseOutputAmount.toString(),
    priceImpactFraction: outcome.fill.priceImpactFraction,
    route: outcome.fill.routeLabels,
    filledAtMs: outcome.fill.filledAtMs,
  };
};

export const everyOrderFilled = (results: readonly OrderResult[]): boolean =>
  results.every((result) => result.status === 'filled' || result.status === 'already_filled');

// Orders go one at a time, in the order given. Every order gets a result: one that does not fill,
// or that hits an error nobody expected, never stops the ones after it from being reported.
export const runExecutor = async (deps: RunExecutorDeps): Promise<readonly OrderResult[]> => {
  const results: OrderResult[] = [];
  for (const order of deps.orders) {
    if (deps.signal.aborted) {
      results.push({ id: order.id, mode: 'paper', status: 'failed', reason: 'stopped early' });
      continue;
    }
    try {
      results.push(toResult(order, await deps.place(order, deps.signal)));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      results.push({
        id: order.id,
        mode: 'paper',
        status: 'failed',
        reason: `stopped on an error: ${message}`,
      });
    }
  }
  return results;
};
