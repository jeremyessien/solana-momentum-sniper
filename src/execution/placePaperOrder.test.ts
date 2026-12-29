import { describe, expect, test } from 'vitest';
import type {
  SwapBuildError,
  SwapBuildRequest,
} from '../infrastructure/jupiter/jupiterBuildClient.js';
import { err, ok, type Result } from '../shared/result.js';
import type { SwapBuild, SwapOrder } from '../shared/swapOrder.js';
import type { PaperFill, RecordedFill } from './orderStore.js';
import { type PlacePaperOrderDeps, placePaperOrder } from './placePaperOrder.js';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WSOL = 'So11111111111111111111111111111111111111112';
const CBBTC = 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij';
const TAKER = '2SGBHU73wogxaVfXdvWQ3KSBFwGNiFann5kfZsMh5v9K';
const NOW_MS = 1_798_537_000_000;
const never = new AbortController().signal;
const ID_REUSED = 'this order id was already used for a different order';

const ORDER: SwapOrder = {
  id: 'a:1',
  inputMint: USDC,
  outputMint: WSOL,
  inputAmount: 11_000_000n,
  minimumOutputAmount: 180_000_000n,
  maximumOutputAmount: 187_000_000n,
  maxSlippageBps: 50,
};

const build = (over: Partial<SwapBuild> = {}): SwapBuild => ({
  inputMint: USDC,
  outputMint: WSOL,
  inputAmount: 11_000_000n,
  quotedOutputAmount: 184_000_000n,
  worstCaseOutputAmount: 183_080_000n,
  slippageBps: 50,
  priceImpactFraction: 0.0002,
  routeLabels: ['Whirlpool'],
  computeBudgetInstructions: [],
  setupInstructions: [],
  swapInstruction: {
    programId: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
    accounts: [],
    data: new Uint8Array(),
  },
  cleanupInstruction: null,
  otherInstructions: [],
  tipInstruction: null,
  lookupTableAddresses: [],
  ...over,
});

const EXPECTED_FILL: PaperFill = {
  quotedOutputAmount: 184_000_000n,
  worstCaseOutputAmount: 183_080_000n,
  priceImpactFraction: 0.0002,
  routeLabels: ['Whirlpool'],
  filledAtMs: NOW_MS,
};

const setup = (options: { reply?: SwapBuild | SwapBuildError; stored?: RecordedFill } = {}) => {
  const requests: SwapBuildRequest[] = [];
  const rows = new Map<string, RecordedFill>();
  if (options.stored !== undefined) rows.set(options.stored.order.id, options.stored);
  const reply = options.reply ?? build();
  const deps: PlacePaperOrderDeps = {
    client: {
      fetchSwapBuild: async (request) => {
        requests.push(request);
        return 'kind' in reply ? err(reply) : ok(reply);
      },
    },
    store: {
      findFill: (id) => ok(rows.get(id)),
      recordPaperFill: (order, fill) => {
        if (rows.has(order.id)) return ok('already_filled');
        rows.set(order.id, { order, fill });
        return ok('recorded');
      },
    },
    nowMs: () => NOW_MS,
    taker: TAKER,
    maxPriceImpactFraction: 0.01,
  };
  return { deps, requests, rows };
};

describe('placePaperOrder', () => {
  test('prices the order for the taker and records the fill', async () => {
    const { deps, requests, rows } = setup();
    expect(await placePaperOrder(deps, ORDER, never)).toEqual({
      kind: 'filled',
      fill: EXPECTED_FILL,
    });
    expect(requests).toEqual([
      {
        inputMint: USDC,
        outputMint: WSOL,
        inputAmount: 11_000_000n,
        slippageBps: 50,
        taker: TAKER,
      },
    ]);
    expect(rows.get('a:1')).toEqual({ order: ORDER, fill: EXPECTED_FILL });
  });

  test("the order's own slippage limit is what the quote is asked for", async () => {
    const { deps, requests } = setup();
    await placePaperOrder(deps, { ...ORDER, maxSlippageBps: 30 }, never);
    expect(requests.map((request) => request.slippageBps)).toEqual([30]);
  });

  test('an id filled before returns that fill without asking for a new price', async () => {
    const earlier: PaperFill = {
      ...EXPECTED_FILL,
      quotedOutputAmount: 185_000_000n,
      filledAtMs: 5,
    };
    const { deps, requests } = setup({ stored: { order: ORDER, fill: earlier } });
    expect(await placePaperOrder(deps, ORDER, never)).toEqual({
      kind: 'already_filled',
      fill: earlier,
    });
    expect(requests).toEqual([]);
  });

  test.each<[string, Partial<SwapOrder>]>([
    ['token to sell', { inputMint: CBBTC }],
    ['token to buy', { outputMint: CBBTC }],
    ['amount', { inputAmount: 12_000_000n }],
    ['floor', { minimumOutputAmount: 1n }],
    ['ceiling', { maximumOutputAmount: 190_000_000n }],
    ['slippage', { maxSlippageBps: 60 }],
  ])('an id reused with a different %s is refused and nothing is asked', async (_name, change) => {
    const { deps, requests } = setup({ stored: { order: ORDER, fill: EXPECTED_FILL } });
    const outcome = await placePaperOrder(deps, { ...ORDER, ...change }, never);
    expect(outcome).toEqual({ kind: 'rejected', reason: ID_REUSED });
    expect(requests).toEqual([]);
  });

  test("a quote whose worst case is one unit below the order's floor is refused", async () => {
    const { deps, rows } = setup({ reply: build({ worstCaseOutputAmount: 179_999_999n }) });
    expect(await placePaperOrder(deps, ORDER, never)).toEqual({
      kind: 'rejected',
      reason: "the quote could settle at 179999999, below the order's floor of 180000000",
    });
    expect(rows.size).toBe(0);
  });

  test("a quote whose worst case is exactly the order's floor fills", async () => {
    const { deps } = setup({ reply: build({ worstCaseOutputAmount: 180_000_000n }) });
    expect((await placePaperOrder(deps, ORDER, never)).kind).toBe('filled');
  });

  test("a quote one unit above the order's ceiling is refused, so a too-good price is not recorded", async () => {
    const { deps, rows } = setup({ reply: build({ quotedOutputAmount: 187_000_001n }) });
    expect(await placePaperOrder(deps, ORDER, never)).toEqual({
      kind: 'rejected',
      reason: "the quote pays 187000001, above the order's ceiling of 187000000",
    });
    expect(rows.size).toBe(0);
  });

  test("a quote exactly at the order's ceiling fills", async () => {
    const { deps } = setup({ reply: build({ quotedOutputAmount: 187_000_000n }) });
    expect((await placePaperOrder(deps, ORDER, never)).kind).toBe('filled');
  });

  test.each([
    ['just above the limit', 0.0101, 'price impact 0.0101 is outside 0 to 0.01'],
    ['negative', -0.9, 'price impact -0.9 is outside 0 to 0.01'],
    ['not a number', Number.NaN, 'price impact NaN is outside 0 to 0.01'],
  ])('price impact %s is refused and not recorded', async (_name, priceImpactFraction, reason) => {
    const { deps, rows } = setup({ reply: build({ priceImpactFraction }) });
    expect(await placePaperOrder(deps, ORDER, never)).toEqual({ kind: 'rejected', reason });
    expect(rows.size).toBe(0);
  });

  test.each([
    ['exactly at the limit', 0.01],
    ['zero', 0],
  ])('price impact %s fills', async (_name, priceImpactFraction) => {
    const { deps } = setup({ reply: build({ priceImpactFraction }) });
    expect((await placePaperOrder(deps, ORDER, never)).kind).toBe('filled');
  });

  test.each<[SwapBuildError, string]>([
    [{ kind: 'timeout' }, 'the quote timed out'],
    [{ kind: 'stopped' }, 'stopped before a price came back'],
    [
      { kind: 'network_error', message: 'fetch failed' },
      'the quote could not be fetched: fetch failed',
    ],
    [{ kind: 'rate_limited' }, 'the quote service is rate limiting'],
    [{ kind: 'http_error', status: 500, body: 'oops' }, 'the quote service answered 500: oops'],
    [
      { kind: 'invalid_response', message: 'outAmount: not a whole number' },
      'the quote reply was not understood (outAmount: not a whole number)',
    ],
    [
      { kind: 'mismatch', field: 'inAmount' },
      'the quote reply does not match the order (inAmount)',
    ],
  ])('a quote that could not be used (%o) fails without recording', async (error, reason) => {
    const { deps, rows } = setup({ reply: error });
    expect(await placePaperOrder(deps, ORDER, never)).toEqual({ kind: 'failed', reason });
    expect(rows.size).toBe(0);
  });
});

describe('when another run records the same id first', () => {
  const racing = (theirs: RecordedFill | undefined): PlacePaperOrderDeps => {
    const { deps, rows } = setup();
    return {
      ...deps,
      store: {
        findFill: deps.store.findFill,
        recordPaperFill: (order) => {
          if (theirs === undefined) rows.delete(order.id);
          else rows.set(order.id, theirs);
          return ok('already_filled');
        },
      },
    };
  };

  test('the same order returns their fill', async () => {
    const theirs: PaperFill = { ...EXPECTED_FILL, quotedOutputAmount: 185_000_000n };
    expect(await placePaperOrder(racing({ order: ORDER, fill: theirs }), ORDER, never)).toEqual({
      kind: 'already_filled',
      fill: theirs,
    });
  });

  test('a different order under the same id is refused', async () => {
    const other = { order: { ...ORDER, inputAmount: 5n }, fill: EXPECTED_FILL };
    expect(await placePaperOrder(racing(other), ORDER, never)).toEqual({
      kind: 'rejected',
      reason: ID_REUSED,
    });
  });

  test('a fill that then cannot be found is a failure, not a fill', async () => {
    expect(await placePaperOrder(racing(undefined), ORDER, never)).toEqual({
      kind: 'failed',
      reason: 'the fill could not be recorded',
    });
  });
});

describe('when the database cannot be used', () => {
  const locked: Result<never, string> = err('database is locked');
  const reason = 'the orders database could not be used: database is locked';

  test('at the first lookup, nothing is asked', async () => {
    const { deps, requests } = setup();
    const outcome = await placePaperOrder(
      { ...deps, store: { ...deps.store, findFill: () => locked } },
      ORDER,
      never,
    );
    expect(outcome).toEqual({ kind: 'failed', reason });
    expect(requests).toEqual([]);
  });

  test('at recording, the order fails and can be sent again', async () => {
    const { deps } = setup();
    const outcome = await placePaperOrder(
      { ...deps, store: { ...deps.store, recordPaperFill: () => locked } },
      ORDER,
      never,
    );
    expect(outcome).toEqual({ kind: 'failed', reason });
  });

  test('at the lookup after a race, the order fails', async () => {
    const { deps } = setup();
    let lookups = 0;
    const outcome = await placePaperOrder(
      {
        ...deps,
        store: {
          findFill: (id) => {
            lookups += 1;
            return lookups === 1 ? deps.store.findFill(id) : locked;
          },
          recordPaperFill: () => ok('already_filled'),
        },
      },
      ORDER,
      never,
    );
    expect(outcome).toEqual({ kind: 'failed', reason });
  });
});
