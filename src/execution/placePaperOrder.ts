import type {
  JupiterBuildClient,
  SwapBuildError,
} from '../infrastructure/jupiter/jupiterBuildClient.js';
import type { SwapOrder } from '../shared/swapOrder.js';
import type { FillSimulation, OrderStore, PaperFill, RecordedFill } from './orderStore.js';
import type { SimulateSwapOutcome } from './verification/simulateSwap.js';
import {
  type VerifiedSwap,
  verifySwapInstructions,
} from './verification/verifySwapInstructions.js';

// 'rejected' means a guard refused the order as it stands (id reuse, an id filled earlier without
// a simulation for this wallet, a price outside its range, instructions that are not a plain swap
// for this order, a simulation that would fail or would move something the order does not allow).
// 'failed' means the quote service, the node or the database could not be used this time, or the
// simulation could not be judged.
// Neither records anything. An order turned down for its price, its instructions or its simulation
// can be sent again under the same id. One whose id is already on record gets the same answer
// every time.
export type PaperOrderOutcome =
  | { readonly kind: 'filled'; readonly fill: PaperFill }
  | { readonly kind: 'already_filled'; readonly fill: PaperFill }
  | { readonly kind: 'rejected'; readonly reason: string }
  | { readonly kind: 'failed'; readonly reason: string };

export type SimulateOrder = (
  swap: VerifiedSwap,
  signal: AbortSignal,
) => Promise<SimulateSwapOutcome>;

// Who a swap is priced and checked for. A stand-in is an address nobody holds: its swap could not
// be simulated, so a fill is recorded from the quote and the instruction checks alone. A wallet
// comes with the means to simulate, and no fill is recorded for it without an accepted simulation.
export type OrderTaker =
  | { readonly kind: 'stand_in'; readonly address: string }
  | { readonly kind: 'wallet'; readonly address: string; readonly simulate: SimulateOrder };

export type PlacePaperOrderDeps = {
  readonly client: Pick<JupiterBuildClient, 'fetchSwapBuild'>;
  readonly store: Pick<OrderStore, 'findFill' | 'recordPaperFill'>;
  readonly nowMs: () => number;
  readonly taker: OrderTaker;
  readonly maxPriceImpactFraction: number;
  // Micro-lamports per compute unit.
  readonly maxComputeUnitPrice: bigint;
};

const ID_REUSED = 'this order id was already used for a different order';
const NOT_SIMULATED_FOR_WALLET =
  'this order id was already filled without a simulation for this wallet';

const sameOrder = (a: SwapOrder, b: SwapOrder): boolean =>
  a.inputMint === b.inputMint &&
  a.outputMint === b.outputMint &&
  a.inputAmount === b.inputAmount &&
  a.minimumOutputAmount === b.minimumOutputAmount &&
  a.maximumOutputAmount === b.maximumOutputAmount &&
  a.maxSlippageBps === b.maxSlippageBps;

const describeBuildError = (error: SwapBuildError): string => {
  switch (error.kind) {
    case 'timeout':
      return 'the quote timed out';
    case 'stopped':
      return 'stopped before a price came back';
    case 'network_error':
      return `the quote could not be fetched: ${error.message}`;
    case 'rate_limited':
      return 'the quote service is rate limiting';
    case 'http_error':
      return `the quote service answered ${error.status}: ${error.body}`;
    case 'invalid_response':
      return `the quote reply was not understood (${error.message})`;
    case 'mismatch':
      return `the quote reply does not match the order (${error.field})`;
  }
};

// An id is filled once, so a fill on record is the answer. For a wallet it only counts when it was
// simulated for that wallet: a fill from a quote alone, or one simulated for another wallet, says
// nothing about what this wallet's swap would do.
const answerFromRecord = (
  recorded: RecordedFill,
  order: SwapOrder,
  taker: OrderTaker,
): PaperOrderOutcome => {
  if (!sameOrder(recorded.order, order)) return { kind: 'rejected', reason: ID_REUSED };
  if (taker.kind === 'wallet' && recorded.fill.simulation?.wallet !== taker.address) {
    return { kind: 'rejected', reason: NOT_SIMULATED_FOR_WALLET };
  }
  return { kind: 'already_filled', fill: recorded.fill };
};

const databaseFailed = (message: string): PaperOrderOutcome => ({
  kind: 'failed',
  reason: `the orders database could not be used: ${message}`,
});

export const placePaperOrder = async (
  deps: PlacePaperOrderDeps,
  order: SwapOrder,
  signal: AbortSignal,
): Promise<PaperOrderOutcome> => {
  const earlier = deps.store.findFill(order.id);
  if (earlier.kind === 'err') return databaseFailed(earlier.error);
  if (earlier.value !== undefined) return answerFromRecord(earlier.value, order, deps.taker);

  const built = await deps.client.fetchSwapBuild(
    {
      inputMint: order.inputMint,
      outputMint: order.outputMint,
      inputAmount: order.inputAmount,
      slippageBps: order.maxSlippageBps,
      taker: deps.taker.address,
    },
    signal,
  );
  if (built.kind === 'err') return { kind: 'failed', reason: describeBuildError(built.error) };
  const build = built.value;

  if (build.worstCaseOutputAmount < order.minimumOutputAmount) {
    return {
      kind: 'rejected',
      reason: `the quote could settle at ${build.worstCaseOutputAmount}, below the order's floor of ${order.minimumOutputAmount}`,
    };
  }
  // A quote far better than the sender's own price is as much a disagreement as one far worse, and
  // recording it would flatter the paper results.
  if (build.quotedOutputAmount > order.maximumOutputAmount) {
    return {
      kind: 'rejected',
      reason: `the quote pays ${build.quotedOutputAmount}, above the order's ceiling of ${order.maximumOutputAmount}`,
    };
  }
  const impact = build.priceImpactFraction;
  if (!(impact >= 0 && impact <= deps.maxPriceImpactFraction)) {
    return {
      kind: 'rejected',
      reason: `price impact ${impact} is outside 0 to ${deps.maxPriceImpactFraction}`,
    };
  }

  // The same check a real order gets before anything is assembled or signed, so a paper fill is
  // only recorded for instructions that would have been accepted.
  const checked = await verifySwapInstructions({
    order,
    build,
    wallet: deps.taker.address,
    maxComputeUnitPrice: deps.maxComputeUnitPrice,
  });
  if (checked.kind === 'err') {
    const refusals = checked.error.map(({ where, reason }) => `${where}: ${reason}`).join('; ');
    return { kind: 'rejected', reason: `the swap instructions were refused (${refusals})` };
  }

  let simulation: FillSimulation | undefined;
  if (deps.taker.kind === 'wallet') {
    const outcome = await deps.taker.simulate(checked.value, signal);
    if (outcome.kind === 'failed') {
      return { kind: 'failed', reason: `the swap could not be simulated: ${outcome.reason}` };
    }
    if (outcome.kind === 'refused') {
      const refusals = outcome.violations
        .map(({ where, reason }) => `${where}: ${reason}`)
        .join('; ');
      return { kind: 'rejected', reason: `the simulated swap was refused (${refusals})` };
    }
    const { simulated } = outcome;
    if (simulated.swap !== checked.value) {
      return { kind: 'failed', reason: 'the simulation answered for another swap' };
    }
    // The ceiling holds for what the swap would pay as it does for the quote.
    if (simulated.outputReceived > order.maximumOutputAmount) {
      return {
        kind: 'rejected',
        reason: `the simulated swap pays ${simulated.outputReceived}, above the order's ceiling of ${order.maximumOutputAmount}`,
      };
    }
    simulation = {
      wallet: checked.value.wallet,
      inputSpent: simulated.inputSpent,
      outputReceived: simulated.outputReceived,
      feeLamports: simulated.fee,
      rentLamports: simulated.rentPaid,
      unitsConsumed: simulated.unitsConsumed,
      slot: simulated.simulatedAtSlot,
    };
  }

  const fill: PaperFill = {
    quotedOutputAmount: checked.value.quotedOutputAmount,
    // Worked out from the swap instruction itself, not taken from the reply's summary.
    worstCaseOutputAmount: checked.value.enforcedMinimumOutput,
    priceImpactFraction: impact,
    routeLabels: build.routeLabels,
    filledAtMs: deps.nowMs(),
    ...(simulation === undefined ? {} : { simulation }),
  };
  const recorded = deps.store.recordPaperFill(order, fill);
  if (recorded.kind === 'err') return databaseFailed(recorded.error);
  if (recorded.value === 'recorded') return { kind: 'filled', fill };

  // Another run recorded this id between the lookup above and now.
  const raced = deps.store.findFill(order.id);
  if (raced.kind === 'err') return databaseFailed(raced.error);
  if (raced.value === undefined) {
    return { kind: 'failed', reason: 'the fill could not be recorded' };
  }
  return answerFromRecord(raced.value, order, deps.taker);
};
