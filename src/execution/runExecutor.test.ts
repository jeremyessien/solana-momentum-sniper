import { describe, expect, test } from 'vitest';
import type { SwapOrder } from '../shared/swapOrder.js';
import type { PaperFill } from './orderStore.js';
import type { PaperOrderOutcome } from './placePaperOrder.js';
import { everyOrderFilled, runExecutor } from './runExecutor.js';

const FILL: PaperFill = {
  quotedOutputAmount: 9_007_199_254_740_993n,
  worstCaseOutputAmount: 183_080_000n,
  priceImpactFraction: 0.0002,
  routeLabels: ['Whirlpool'],
  filledAtMs: 1_798_537_000_000,
};
const orders = (...ids: string[]): SwapOrder[] =>
  ids.map((id) => ({
    id,
    inputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    outputMint: 'So11111111111111111111111111111111111111112',
    inputAmount: 11_000_000n,
    minimumOutputAmount: 180_000_000n,
    maximumOutputAmount: 187_000_000n,
    maxSlippageBps: 50,
  }));

const run = async (
  ids: string[],
  outcomes: Record<string, PaperOrderOutcome | Error>,
  controller = new AbortController(),
  onPlace: (order: SwapOrder) => void = () => {},
) => {
  const placed: string[] = [];
  const results = await runExecutor({
    orders: orders(...ids),
    place: async (order) => {
      placed.push(order.id);
      onPlace(order);
      const outcome = outcomes[order.id] ?? { kind: 'filled', fill: FILL };
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
    signal: controller.signal,
  });
  return { results, placed };
};

describe('runExecutor', () => {
  test('fills are reported with amounts as strings, so nothing is rounded', async () => {
    const { results } = await run(['a:1'], {});
    expect(results).toEqual([
      {
        id: 'a:1',
        mode: 'paper',
        status: 'filled',
        quotedOutputAmount: '9007199254740993',
        worstCaseOutputAmount: '183080000',
        priceImpactFraction: 0.0002,
        route: ['Whirlpool'],
        filledAtMs: 1_798_537_000_000,
      },
    ]);
    expect(everyOrderFilled(results)).toBe(true);
  });

  test('a fill from a quote alone is reported without a simulation', async () => {
    const { results } = await run(['a:1'], {});
    const [result] = results;
    if (result?.status !== 'filled') throw new Error(JSON.stringify(results));
    expect('simulation' in result).toBe(false);
  });

  test.each([
    'filled',
    'already_filled',
  ] as const)('a simulated fill that is %s reports what the simulation moved, as strings', async (kind) => {
    const fill: PaperFill = {
      ...FILL,
      simulation: {
        wallet: '2SGBHU73wogxaVfXdvWQ3KSBFwGNiFann5kfZsMh5v9K',
        inputSpent: 9_007_199_254_740_993n,
        outputReceived: 9_007_199_254_740_995n,
        feeLamports: 13_868n,
        rentLamports: 1_508_950n,
        unitsConsumed: 157_683n,
        slot: 487_544_650n,
      },
    };
    const { results } = await run(['a:1'], { 'a:1': { kind, fill } });
    expect(results[0]?.simulation).toStrictEqual({
      inputSpent: '9007199254740993',
      outputReceived: '9007199254740995',
      feeLamports: '13868',
      rentLamports: '1508950',
      unitsConsumed: '157683',
      slot: '487544650',
    });
    expect(results[0]?.quotedOutputAmount).toBe('9007199254740993');
    expect(everyOrderFilled(results)).toBe(true);
  });

  test('an order that does not fill is reported and the rest still run', async () => {
    const { results, placed } = await run(['a:1', 'a:2', 'a:3'], {
      'a:1': { kind: 'failed', reason: 'the quote timed out' },
      'a:2': { kind: 'rejected', reason: 'below the floor' },
    });
    expect(placed).toEqual(['a:1', 'a:2', 'a:3']);
    expect(results.map((r) => [r.status, r.reason])).toEqual([
      ['failed', 'the quote timed out'],
      ['rejected', 'below the floor'],
      ['filled', undefined],
    ]);
    expect(everyOrderFilled(results)).toBe(false);
  });

  test('an already filled order counts as filled', async () => {
    const { results } = await run(['a:1'], { 'a:1': { kind: 'already_filled', fill: FILL } });
    expect(results.map((r) => r.status)).toEqual(['already_filled']);
    expect(everyOrderFilled(results)).toBe(true);
  });

  test("an error nobody expected becomes that order's result and the rest still run", async () => {
    const { results, placed } = await run(['a:1', 'a:2', 'a:3'], {
      'a:2': new Error('the bound bigint is too big'),
    });
    expect(placed).toEqual(['a:1', 'a:2', 'a:3']);
    expect(results.map((r) => [r.id, r.status, r.reason])).toEqual([
      ['a:1', 'filled', undefined],
      ['a:2', 'failed', 'stopped on an error: the bound bigint is too big'],
      ['a:3', 'filled', undefined],
    ]);
    expect(everyOrderFilled(results)).toBe(false);
  });

  test('a stop signal ends the run and marks the orders it never reached', async () => {
    const controller = new AbortController();
    const { results, placed } = await run(['a:1', 'a:2', 'a:3'], {}, controller, () =>
      controller.abort(),
    );
    expect(placed).toEqual(['a:1']);
    expect(results.map((r) => [r.status, r.reason])).toEqual([
      ['filled', undefined],
      ['failed', 'stopped early'],
      ['failed', 'stopped early'],
    ]);
  });
});
