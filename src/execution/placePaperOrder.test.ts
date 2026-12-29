import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  createJupiterBuildClient,
  type SwapBuildError,
  type SwapBuildRequest,
} from '../infrastructure/jupiter/jupiterBuildClient.js';
import { err, ok, type Result } from '../shared/result.js';
import type { SwapBuild, SwapOrder } from '../shared/swapOrder.js';
import type { PaperFill, RecordedFill } from './orderStore.js';
import { type PlacePaperOrderDeps, placePaperOrder } from './placePaperOrder.js';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WSOL = 'So11111111111111111111111111111111111111112';
const CBBTC = 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij';
// The address the fixture was captured for; its instructions name this wallet's accounts.
const TAKER = '2SGBHU73wogxaVfXdvWQ3KSBFwGNiFann5kfZsMh5v9K';
const STRANGER = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const NOW_MS = 1_798_537_000_000;
const never = new AbortController().signal;
const ID_REUSED = 'this order id was already used for a different order';

// The fixture quotes 167,237,896 lamports for 10 USDC at 50 bps. Its swap instruction lets the swap
// settle as low as 166,401,706; the reply's own summary says 166,401,707.
const QUOTED = 167_237_896n;
const ENFORCED_FLOOR = 166_401_706n;

const ORDER: SwapOrder = {
  id: 'a:1',
  inputMint: USDC,
  outputMint: WSOL,
  inputAmount: 10_000_000n,
  minimumOutputAmount: 166_000_000n,
  maximumOutputAmount: 168_000_000n,
  maxSlippageBps: 50,
};

// A real reply, captured on 29 Dec 2026, read through the real client.
const loadFixture = async (): Promise<SwapBuild> => {
  const body = readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      '../infrastructure/jupiter/fixtures/build-usdc-sol.json',
    ),
    'utf8',
  );
  const client = createJupiterBuildClient({
    fetchImpl: (async () => new Response(body)) as typeof fetch,
  });
  const built = await client.fetchSwapBuild(
    { inputMint: USDC, outputMint: WSOL, inputAmount: 10_000_000n, slippageBps: 50, taker: TAKER },
    never,
  );
  if (built.kind !== 'ok') throw new Error(JSON.stringify(built.error));
  return built.value;
};
const REPLY = await loadFixture();
const build = (over: Partial<SwapBuild> = {}): SwapBuild => ({ ...REPLY, ...over });

const EXPECTED_FILL: PaperFill = {
  quotedOutputAmount: QUOTED,
  worstCaseOutputAmount: ENFORCED_FLOOR,
  priceImpactFraction: 0,
  routeLabels: REPLY.routeLabels,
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
    maxComputeUnitPrice: 200_000n,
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
        inputAmount: 10_000_000n,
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
      quotedOutputAmount: 167_500_000n,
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

  test("a reply that itself says it could settle below the order's floor is refused", async () => {
    const { deps, rows } = setup({ reply: build({ worstCaseOutputAmount: 165_999_999n }) });
    expect(await placePaperOrder(deps, ORDER, never)).toEqual({
      kind: 'rejected',
      reason: "the quote could settle at 165999999, below the order's floor of 166000000",
    });
    expect(rows.size).toBe(0);
  });

  test("the recorded worst case comes from the swap instruction, not the reply's summary", async () => {
    const { deps } = setup({ reply: build({ worstCaseOutputAmount: 166_000_000n }) });
    expect(await placePaperOrder(deps, ORDER, never)).toEqual({
      kind: 'filled',
      fill: EXPECTED_FILL,
    });
  });

  test('an order whose floor is exactly what the swap instruction enforces fills', async () => {
    const { deps } = setup();
    const outcome = await placePaperOrder(
      deps,
      { ...ORDER, minimumOutputAmount: ENFORCED_FLOOR },
      never,
    );
    expect(outcome.kind).toBe('filled');
  });

  test('an order whose floor is one unit above what the swap instruction enforces is refused', async () => {
    const { deps, rows } = setup();
    const outcome = await placePaperOrder(
      deps,
      { ...ORDER, minimumOutputAmount: ENFORCED_FLOOR + 1n },
      never,
    );
    expect(outcome).toEqual({
      kind: 'rejected',
      reason:
        "the swap instructions were refused (swap: could pay out as little as 166401706, below the order's floor of 166401707)",
    });
    expect(rows.size).toBe(0);
  });

  test("a quote one unit above the order's ceiling is refused, so a too-good price is not recorded", async () => {
    const { deps, rows } = setup();
    const outcome = await placePaperOrder(
      deps,
      { ...ORDER, maximumOutputAmount: QUOTED - 1n },
      never,
    );
    expect(outcome).toEqual({
      kind: 'rejected',
      reason: "the quote pays 167237896, above the order's ceiling of 167237895",
    });
    expect(rows.size).toBe(0);
  });

  test("a quote exactly at the order's ceiling fills", async () => {
    const { deps } = setup();
    const outcome = await placePaperOrder(deps, { ...ORDER, maximumOutputAmount: QUOTED }, never);
    expect(outcome.kind).toBe('filled');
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

describe('instructions that are not a plain swap for this order', () => {
  const extra = REPLY.swapInstruction;

  test('an instruction beyond the swap is refused and nothing is recorded', async () => {
    const { deps, rows } = setup({ reply: build({ otherInstructions: [extra] }) });
    expect(await placePaperOrder(deps, ORDER, never)).toEqual({
      kind: 'rejected',
      reason: 'the swap instructions were refused (other: the reply carries extra instructions)',
    });
    expect(rows.size).toBe(0);
  });

  test('every refusal is named', async () => {
    const { deps } = setup({
      reply: build({ otherInstructions: [extra], tipInstruction: extra }),
    });
    expect(await placePaperOrder(deps, ORDER, never)).toEqual({
      kind: 'rejected',
      reason:
        'the swap instructions were refused (other: the reply carries extra instructions; tip: the reply carries a tip instruction)',
    });
  });

  test('instructions built for another wallet are refused', async () => {
    const { deps, rows } = setup();
    const outcome = await placePaperOrder({ ...deps, taker: STRANGER }, ORDER, never);
    expect(outcome.kind).toBe('rejected');
    expect(outcome.kind === 'rejected' && outcome.reason).toContain(
      'the swap instructions were refused (',
    );
    expect(rows.size).toBe(0);
  });

  test('a priority fee above the limit is refused, and one exactly at the limit is not', async () => {
    const fee = REPLY.computeBudgetInstructions[0];
    if (fee === undefined) throw new Error('the fixture sets a compute unit price');
    const price = new DataView(fee.data.buffer, fee.data.byteOffset).getBigUint64(1, true);
    const { deps, rows } = setup();
    expect(
      await placePaperOrder({ ...deps, maxComputeUnitPrice: price - 1n }, ORDER, never),
    ).toEqual({
      kind: 'rejected',
      reason: `the swap instructions were refused (fee[0]: compute unit price ${price} is above the limit ${price - 1n})`,
    });
    expect(rows.size).toBe(0);
    const atLimit = await placePaperOrder({ ...deps, maxComputeUnitPrice: price }, ORDER, never);
    expect(atLimit.kind).toBe('filled');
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
