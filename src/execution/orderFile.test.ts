import { describe, expect, test } from 'vitest';
import { parseOrderFile } from './orderFile.js';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WSOL = 'So11111111111111111111111111111111111111112';
const OTHER = 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij';
const LARGEST = '9223372036854775807';
// The most one order may sell of each token.
const LIMITS = new Map([
  [USDC, 15_000_000n],
  [WSOL, 300_000_000n],
]);
const NO_REAL_LIMIT = new Map([
  [USDC, BigInt(LARGEST)],
  [WSOL, BigInt(LARGEST)],
]);

const order = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'a:1',
  sell: USDC,
  buy: WSOL,
  sellAmount: '11000000',
  minBuyAmount: '180000000',
  maxBuyAmount: '187000000',
  maxSlippageBps: 50,
  ...over,
});
const without = (field: string): Record<string, unknown> =>
  Object.fromEntries(Object.entries(order()).filter(([key]) => key !== field));
const file = (...orders: Record<string, unknown>[]): string => JSON.stringify({ orders });
const issuesOf = (text: string, limits = LIMITS): readonly string[] => {
  const parsed = parseOrderFile(text, limits);
  return parsed.kind === 'err' ? parsed.error.issues : [];
};

describe('parseOrderFile', () => {
  test('reads a valid order with amounts as whole numbers', () => {
    expect(parseOrderFile(file(order()), LIMITS)).toEqual({
      kind: 'ok',
      value: [
        {
          id: 'a:1',
          inputMint: USDC,
          outputMint: WSOL,
          inputAmount: 11_000_000n,
          minimumOutputAmount: 180_000_000n,
          maximumOutputAmount: 187_000_000n,
          maxSlippageBps: 50,
        },
      ],
    });
  });

  test('keeps amounts above what a JavaScript number can hold exactly', () => {
    const parsed = parseOrderFile(file(order({ sellAmount: '9007199254740993' })), NO_REAL_LIMIT);
    expect(parsed.kind === 'ok' && parsed.value[0]?.inputAmount).toBe(9_007_199_254_740_993n);
  });

  test('accepts the largest storable amounts', () => {
    const largest = order({ sellAmount: LARGEST, minBuyAmount: LARGEST, maxBuyAmount: LARGEST });
    expect(parseOrderFile(file(largest), NO_REAL_LIMIT).kind).toBe('ok');
  });

  test.each([
    ['the widest slippage allowed, 3%', order({ maxSlippageBps: 300 })],
    ['the narrowest slippage allowed', order({ maxSlippageBps: 1 })],
    ['a ceiling equal to the floor', order({ maxBuyAmount: '180000000' })],
    ['an id of 80 characters', order({ id: 'a'.repeat(80) })],
    ["selling exactly the token's limit", order({ sellAmount: '15000000' })],
    // The limit is on what is sold. WSOL's own limit is 300,000,000 and says nothing about buying it.
    [
      'buying more of a token than its selling limit',
      order({ minBuyAmount: '400000000', maxBuyAmount: '500000000' }),
    ],
  ])('accepts %s', (_name, one) => {
    expect(parseOrderFile(file(one), LIMITS)).toMatchObject({ kind: 'ok' });
  });

  test('accepts a file of twenty orders', () => {
    const full = Array.from({ length: 20 }, (_, i) => order({ id: `a:${i}` }));
    expect(parseOrderFile(file(...full), LIMITS).kind).toBe('ok');
  });

  test.each([
    ['text that is not JSON', '{oops', 'the order file is not JSON'],
    ['no orders', file(), 'orders: '],
    [
      'twenty-one orders',
      file(...Array.from({ length: 21 }, (_, i) => order({ id: `a:${i}` }))),
      'orders: ',
    ],
    ['a list instead of an object', '[]', 'the order file: '],
    [
      'an unknown field beside the orders',
      JSON.stringify({ orders: [order()], note: 'x' }),
      'the order file: ',
    ],
    ['an unknown field', file(order({ note: 'x' })), 'orders.0: '],
    ['an empty id', file(order({ id: '' })), 'orders.0.id: '],
    ['a missing floor', file(without('minBuyAmount')), 'orders.0.minBuyAmount: '],
    ['a missing ceiling', file(without('maxBuyAmount')), 'orders.0.maxBuyAmount: '],
    ['an id with a space', file(order({ id: 'a 1' })), 'orders.0.id: '],
    ['an id of 81 characters', file(order({ id: 'a'.repeat(81) })), 'orders.0.id: '],
    ['an amount given as a number', file(order({ sellAmount: 11000000 })), 'orders.0.sellAmount: '],
    ['a zero amount', file(order({ sellAmount: '0' })), 'orders.0.sellAmount: '],
    ['a negative amount', file(order({ sellAmount: '-5' })), 'orders.0.sellAmount: '],
    ['a decimal amount', file(order({ sellAmount: '1.5' })), 'orders.0.sellAmount: '],
    ['an amount with a leading zero', file(order({ sellAmount: '011' })), 'orders.0.sellAmount: '],
    [
      "selling one unit above the token's limit",
      file(order({ sellAmount: '15000001' })),
      'orders.0.sellAmount: 15000001 is above the limit of 15000000 for this token',
    ],
    [
      'an amount one above the largest storable',
      file(order({ sellAmount: '9223372036854775808' })),
      'orders.0.sellAmount: too large to store',
    ],
    ['a zero floor', file(order({ minBuyAmount: '0' })), 'orders.0.minBuyAmount: '],
    [
      'a ceiling below the floor',
      file(order({ maxBuyAmount: '179999999' })),
      'orders.0: maxBuyAmount is below minBuyAmount',
    ],
    ['zero slippage', file(order({ maxSlippageBps: 0 })), 'orders.0.maxSlippageBps: '],
    ['slippage above the cap', file(order({ maxSlippageBps: 301 })), 'orders.0.maxSlippageBps: '],
    ['fractional slippage', file(order({ maxSlippageBps: 12.5 })), 'orders.0.maxSlippageBps: '],
    [
      'a token that is not an address',
      file(order({ buy: 'SOL' })),
      'orders.0.buy: not a Solana address',
    ],
    [
      'buying a token off the allowed list',
      file(order({ buy: OTHER })),
      `orders.0.buy: ${OTHER} is not on the allowed list`,
    ],
    [
      'selling a token off the allowed list',
      file(order({ sell: OTHER })),
      `orders.0.sell: ${OTHER} is not on the allowed list`,
    ],
    [
      'selling and buying the same token',
      file(order({ buy: USDC })),
      'orders.0: sell and buy are the same token',
    ],
    ['the same id twice', file(order(), order()), 'orders.1.id: "a:1" appears twice'],
  ])('refuses %s', (_name, text, issue) => {
    const issues = issuesOf(text);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.startsWith(issue)).toBe(true);
  });

  test('one bad order refuses the whole file, and every such problem is listed', () => {
    const parsed = parseOrderFile(
      file(
        order(),
        order({ id: 'a:2', buy: OTHER }),
        order({ id: 'a:3', sell: OTHER }),
        order({ id: 'a:3', sellAmount: '16000000', maxBuyAmount: '1' }),
      ),
      LIMITS,
    );
    expect(parsed).toEqual({
      kind: 'err',
      error: {
        issues: [
          `orders.1.buy: ${OTHER} is not on the allowed list`,
          `orders.2.sell: ${OTHER} is not on the allowed list`,
          'orders.3.id: "a:3" appears twice',
          'orders.3: maxBuyAmount is below minBuyAmount',
          'orders.3.sellAmount: 16000000 is above the limit of 15000000 for this token',
        ],
      },
    });
  });

  test("a problem with the file's shape is reported before the others are looked for", () => {
    const issues = issuesOf(file(order({ note: 'x', buy: OTHER })));
    expect(issues).toHaveLength(1);
    expect(issues[0]?.startsWith('orders.0: ')).toBe(true);
  });
});
