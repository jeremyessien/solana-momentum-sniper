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
import type { FillSimulation, PaperFill, RecordedFill } from './orderStore.js';
import {
  type PlacePaperOrderDeps,
  placePaperOrder,
  type SimulateOrder,
} from './placePaperOrder.js';
import {
  type SimulatedSwap,
  type SimulateSwapOutcome,
  simulateSwap,
} from './verification/simulateSwap.js';
import {
  loadSimulation,
  type RecordedName,
  replaying,
} from './verification/simulationFixture.testkit.js';
import type { VerifiedSwap } from './verification/verifySwapInstructions.js';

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
    taker: { kind: 'stand_in', address: TAKER },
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
    const outcome = await placePaperOrder(
      { ...deps, taker: { kind: 'stand_in', address: STRANGER } },
      ORDER,
      never,
    );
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

describe('with a wallet to simulate for', () => {
  const SIMULATED_OUTPUT = QUOTED - 3n;
  // Not the order's amount, so a fill that copied the order instead of the simulation would show.
  const SIMULATED_SPEND = ORDER.inputAmount - 10n;
  const accepted = (
    swap: VerifiedSwap,
    over: Partial<SimulatedSwap> = {},
  ): SimulateSwapOutcome => ({
    kind: 'accepted',
    simulated: {
      swap,
      messageBytes: new Uint8Array([1]),
      blockhash: 'x',
      lastValidBlockHeight: 1n,
      computeUnitLimit: 1_400_000,
      unitsConsumed: 130_045n,
      fee: 5_527n,
      simulatedAtSlot: 487_544_429n,
      inputSpent: SIMULATED_SPEND,
      outputReceived: SIMULATED_OUTPUT,
      rentPaid: 754_475n,
      ...over,
    } as SimulatedSwap,
  });
  const EXPECTED_SIMULATION: FillSimulation = {
    wallet: TAKER,
    inputSpent: SIMULATED_SPEND,
    outputReceived: SIMULATED_OUTPUT,
    feeLamports: 5_527n,
    rentLamports: 754_475n,
    unitsConsumed: 130_045n,
    slot: 487_544_429n,
  };
  const SIMULATED_FILL: PaperFill = { ...EXPECTED_FILL, simulation: EXPECTED_SIMULATION };
  const simulating = (
    answer: (swap: VerifiedSwap) => SimulateSwapOutcome | Promise<SimulateSwapOutcome> = accepted,
    options: Parameters<typeof setup>[0] = {},
  ) => {
    const world = setup(options);
    const simulated: { swap: VerifiedSwap; signal: AbortSignal }[] = [];
    const simulate: SimulateOrder = async (swap, signal) => {
      simulated.push({ swap, signal });
      return answer(swap);
    };
    const forWallet = (address: string): PlacePaperOrderDeps => ({
      ...world.deps,
      taker: { kind: 'wallet', address, simulate },
    });
    return { ...world, deps: forWallet(TAKER), forWallet, simulated };
  };

  test('the checked swap is simulated once, for the taker, and what it moved is recorded', async () => {
    const { deps, simulated, rows } = simulating();
    const signal = new AbortController().signal;
    const outcome = await placePaperOrder(deps, ORDER, signal);
    expect(outcome).toStrictEqual({ kind: 'filled', fill: SIMULATED_FILL });
    expect(rows.get('a:1')).toStrictEqual({ order: ORDER, fill: SIMULATED_FILL });
    expect(simulated).toHaveLength(1);
    expect(simulated[0]?.signal).toBe(signal);
    expect(simulated[0]?.swap.wallet).toBe(TAKER);
    expect(simulated[0]?.swap.order).toEqual(ORDER);
    expect(simulated[0]?.swap.enforcedMinimumOutput).toBe(ENFORCED_FLOOR);
  });

  test('without a simulation the fill carries none', async () => {
    const { deps } = setup();
    const outcome = await placePaperOrder(deps, ORDER, never);
    if (outcome.kind !== 'filled') throw new Error(JSON.stringify(outcome));
    expect('simulation' in outcome.fill).toBe(false);
  });

  test('nothing is recorded until the simulation has answered', async () => {
    let release: (outcome: SimulateSwapOutcome) => void = () => {};
    let wasAsked: (swap: VerifiedSwap) => void = () => {};
    const asked = new Promise<VerifiedSwap>((resolve) => {
      wasAsked = resolve;
    });
    const { deps, rows } = simulating(
      (swap) =>
        new Promise<SimulateSwapOutcome>((resolve) => {
          release = resolve;
          wasAsked(swap);
        }),
    );
    const placing = placePaperOrder(deps, ORDER, never);
    const swap = await asked;
    expect(rows.size).toBe(0);
    release(accepted(swap));
    expect((await placing).kind).toBe('filled');
    expect(rows.size).toBe(1);
  });

  test('a simulation that could not be judged fails the order and records nothing', async () => {
    const { deps, rows } = simulating(() => ({
      kind: 'failed',
      reason: 'the node did not answer in time',
    }));
    expect(await placePaperOrder(deps, ORDER, never)).toEqual({
      kind: 'failed',
      reason: 'the swap could not be simulated: the node did not answer in time',
    });
    expect(rows.size).toBe(0);
  });

  test('a refused simulation rejects the order, names every refusal and records nothing', async () => {
    const { deps, rows } = simulating(() => ({
      kind: 'refused',
      violations: [
        { where: 'SOL', reason: 'changes by -9, when the least this order allows is -5' },
        { where: 'token account X', reason: 'is closed by the swap' },
      ],
    }));
    expect(await placePaperOrder(deps, ORDER, never)).toEqual({
      kind: 'rejected',
      reason:
        'the simulated swap was refused (SOL: changes by -9, when the least this order allows is -5; token account X: is closed by the swap)',
    });
    expect(rows.size).toBe(0);
  });

  test('an answer about some other swap is not taken for this one', async () => {
    const { deps, rows } = simulating((swap) => accepted({ ...swap }));
    expect(await placePaperOrder(deps, ORDER, never)).toEqual({
      kind: 'failed',
      reason: 'the simulation answered for another swap',
    });
    expect(rows.size).toBe(0);
  });

  test("a simulated swap paying one unit above the order's ceiling is refused", async () => {
    const ceiling = ORDER.maximumOutputAmount;
    const { deps, rows } = simulating((swap) => accepted(swap, { outputReceived: ceiling + 1n }));
    expect(await placePaperOrder(deps, ORDER, never)).toEqual({
      kind: 'rejected',
      reason: `the simulated swap pays ${ceiling + 1n}, above the order's ceiling of ${ceiling}`,
    });
    expect(rows.size).toBe(0);
  });

  test("a simulated swap paying exactly the order's ceiling fills", async () => {
    const ceiling = ORDER.maximumOutputAmount;
    const { deps } = simulating((swap) => accepted(swap, { outputReceived: ceiling }));
    const outcome = await placePaperOrder(deps, ORDER, never);
    expect(outcome.kind === 'filled' && outcome.fill.simulation?.outputReceived).toBe(ceiling);
  });

  test('a simulation that throws is not swallowed, and nothing is recorded', async () => {
    const { deps, rows } = simulating(() => {
      throw new Error('the node sent something nobody expected');
    });
    await expect(placePaperOrder(deps, ORDER, never)).rejects.toThrow(
      'the node sent something nobody expected',
    );
    expect(rows.size).toBe(0);
  });

  test.each<[string, Parameters<typeof setup>[0], Partial<SwapOrder>]>([
    ['is already filled', { stored: { order: ORDER, fill: SIMULATED_FILL } }, {}],
    ['was filled from a quote alone', { stored: { order: ORDER, fill: EXPECTED_FILL } }, {}],
    ['reuses an id', { stored: { order: ORDER, fill: SIMULATED_FILL } }, { inputAmount: 5n }],
    ['got no quote', { reply: { kind: 'timeout' } }, {}],
    ['is quoted below its floor', {}, { minimumOutputAmount: 167_900_000n }],
    ['is quoted above its ceiling', {}, { maximumOutputAmount: QUOTED - 1n }],
    ['moves the price too far', { reply: build({ priceImpactFraction: 0.02 }) }, {}],
    ['comes with instructions for another wallet', { reply: build() }, {}],
  ])('nothing is simulated for an order that %s', async (name, options, over) => {
    const { forWallet, simulated } = simulating(accepted, options);
    const deps = forWallet(name.includes('another wallet') ? STRANGER : TAKER);
    const outcome = await placePaperOrder(deps, { ...ORDER, ...over }, never);
    expect(outcome.kind).not.toBe('filled');
    expect(simulated).toEqual([]);
  });

  test('a fill simulated for this wallet earlier is returned, and nothing is asked again', async () => {
    const { deps, requests, simulated } = simulating(accepted, {
      stored: { order: ORDER, fill: SIMULATED_FILL },
    });
    expect(await placePaperOrder(deps, ORDER, never)).toStrictEqual({
      kind: 'already_filled',
      fill: SIMULATED_FILL,
    });
    expect(requests).toEqual([]);
    expect(simulated).toEqual([]);
  });

  const NOT_FOR_THIS_WALLET = {
    kind: 'rejected',
    reason: 'this order id was already filled without a simulation for this wallet',
  };

  test.each<[string, PaperFill]>([
    ['from a quote alone', EXPECTED_FILL],
    [
      'for another wallet',
      { ...EXPECTED_FILL, simulation: { ...EXPECTED_SIMULATION, wallet: STRANGER } },
    ],
  ])('an id filled earlier %s is rejected, and stays as it was recorded', async (_name, fill) => {
    const { deps, requests, simulated, rows } = simulating(accepted, {
      stored: { order: ORDER, fill },
    });
    expect(await placePaperOrder(deps, ORDER, never)).toEqual(NOT_FOR_THIS_WALLET);
    expect(requests).toEqual([]);
    expect(simulated).toEqual([]);
    expect(rows.get(ORDER.id)).toStrictEqual({ order: ORDER, fill });
  });

  test('a run with no wallet is given a fill that was simulated earlier, as recorded', async () => {
    const { deps, requests } = setup({ stored: { order: ORDER, fill: SIMULATED_FILL } });
    expect(await placePaperOrder(deps, ORDER, never)).toStrictEqual({
      kind: 'already_filled',
      fill: SIMULATED_FILL,
    });
    expect(requests).toEqual([]);
  });

  test('a fill another run recorded while the simulation ran is the one returned', async () => {
    const theirs: PaperFill = { ...SIMULATED_FILL, quotedOutputAmount: 167_000_000n };
    const { deps, rows } = simulating((swap) => {
      rows.set(ORDER.id, { order: ORDER, fill: theirs });
      return accepted(swap);
    });
    expect(await placePaperOrder(deps, ORDER, never)).toStrictEqual({
      kind: 'already_filled',
      fill: theirs,
    });
  });

  test.each<[string, PaperFill]>([
    ['from a quote alone', EXPECTED_FILL],
    [
      'for another wallet',
      { ...EXPECTED_FILL, simulation: { ...EXPECTED_SIMULATION, wallet: STRANGER } },
    ],
  ])("a fill another run recorded meanwhile %s is not passed off as this wallet's", async (_name, theirs) => {
    const { deps, rows } = simulating((swap) => {
      rows.set(ORDER.id, { order: ORDER, fill: theirs });
      return accepted(swap);
    });
    expect(await placePaperOrder(deps, ORDER, never)).toEqual(NOT_FOR_THIS_WALLET);
    expect(rows.get(ORDER.id)).toStrictEqual({ order: ORDER, fill: theirs });
  });

  test('an id reused for another order is told that first, whatever its record was simulated for', async () => {
    const { deps } = simulating(accepted, { stored: { order: ORDER, fill: EXPECTED_FILL } });
    expect(await placePaperOrder(deps, { ...ORDER, inputAmount: 5n }, never)).toEqual({
      kind: 'rejected',
      reason: 'this order id was already used for a different order',
    });
  });
});

// The quote, the instruction checks and the simulation as they ran against mainnet on 29 Dec 2026,
// replayed through the same path an order takes.
describe('a recorded swap, from quote to simulated fill', () => {
  const placing = (name: RecordedName) => {
    const recorded = loadSimulation(name);
    const { rpc, calls } = replaying(recorded.rpc);
    const rows = new Map<string, RecordedFill>();
    const requests: SwapBuildRequest[] = [];
    const client = createJupiterBuildClient({
      fetchImpl: (async () => new Response(JSON.stringify(recorded.build))) as typeof fetch,
    });
    const deps: PlacePaperOrderDeps = {
      client: {
        fetchSwapBuild: (request, signal) => {
          requests.push(request);
          return client.fetchSwapBuild(request, signal);
        },
      },
      store: {
        findFill: (id) => ok(rows.get(id)),
        recordPaperFill: (order, fill) => {
          rows.set(order.id, { order, fill });
          return ok('recorded');
        },
      },
      nowMs: () => NOW_MS,
      taker: {
        kind: 'wallet',
        address: recorded.wallet,
        simulate: (swap, signal) =>
          simulateSwap({ rpc }, swap, { computeUnitLimit: recorded.computeUnitLimit }, signal),
      },
      maxPriceImpactFraction: 0.01,
      maxComputeUnitPrice: recorded.maxComputeUnitPrice,
    };
    return { recorded, deps, rows, calls, requests };
  };

  // The last figure is the rent for the token accounts the swap creates, in lamports.
  test.each<[RecordedName, bigint]>([
    ['usdc-sol', 0n],
    ['sol-usdc', 0n],
    ['usdc-btc', 754_475n],
    ['btc-eth', 0n],
    ['sol-usdc-wrapped', 0n],
    ['usdc-eth', 754_475n],
  ])('%s fills with the figures the node gave', async (name, rent) => {
    const { recorded, deps, rows, calls, requests } = placing(name);
    const outcome = await placePaperOrder(deps, recorded.order, never);
    if (outcome.kind !== 'filled') throw new Error(JSON.stringify(outcome));
    const figure = (name: string): bigint => BigInt(String(recorded.outcome[name]));
    expect(outcome.fill.simulation).toStrictEqual({
      wallet: recorded.wallet,
      inputSpent: figure('inputSpent'),
      outputReceived: figure('outputReceived'),
      feeLamports: figure('fee'),
      rentLamports: figure('rentPaid'),
      unitsConsumed: figure('unitsConsumed'),
      slot: figure('simulatedAtSlot'),
    });
    expect(outcome.fill.simulation?.rentLamports).toBe(rent);
    expect(rows.get(recorded.order.id)?.fill).toStrictEqual(outcome.fill);
    expect(requests.map((request) => request.taker)).toEqual([recorded.wallet]);
    expect(calls.map((call) => call.body.method)).toEqual(
      recorded.rpc.map((exchange) => exchange.request.method),
    );
  });

  test('the swap the chain would refuse is rejected with its reason, and nothing is recorded', async () => {
    const { recorded, deps, rows } = placing('sol-usdc-frozen');
    const outcome = await placePaperOrder(deps, recorded.order, never);
    expect(outcome.kind).toBe('rejected');
    expect(outcome.kind === 'rejected' && outcome.reason).toMatch(
      /^the simulated swap was refused \(simulation: the swap would fail: /,
    );
    expect(rows.size).toBe(0);
  });
});
