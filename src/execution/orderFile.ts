import { isAddress } from '@solana/kit';
import { z } from 'zod';
import { err, ok, type Result } from '../shared/result.js';
import type { SwapOrder } from '../shared/swapOrder.js';

export const MAX_ORDERS_PER_FILE = 20;
export const MAX_SLIPPAGE_BPS = 300;
// Amounts are stored in SQLite INTEGER columns, which are signed 64-bit.
const MAX_STORABLE_AMOUNT = (1n << 63n) - 1n;

const amountSchema = z
  .string()
  .regex(/^[1-9][0-9]*$/, 'must be a whole number above zero, as a string')
  .transform((value) => BigInt(value))
  .refine((value) => value <= MAX_STORABLE_AMOUNT, 'too large to store');

const orderSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9:_.-]{1,80}$/, 'use 1 to 80 letters, digits or : _ . -'),
  sell: z.string().refine((value) => isAddress(value), 'not a Solana address'),
  buy: z.string().refine((value) => isAddress(value), 'not a Solana address'),
  sellAmount: amountSchema,
  minBuyAmount: amountSchema,
  maxBuyAmount: amountSchema,
  maxSlippageBps: z.number().int().min(1).max(MAX_SLIPPAGE_BPS),
});

const fileSchema = z.strictObject({
  orders: z.array(orderSchema).min(1).max(MAX_ORDERS_PER_FILE),
});

export type OrderFileError = { readonly issues: readonly string[] };

// One problem anywhere refuses the whole file, so a half-understood file never trades. Problems
// with the file's shape are listed first; once the shape is right, every other problem is listed
// together.
//
// maxSellAmounts holds the tokens orders may name, each with the most one order may sell of it.
export const parseOrderFile = (
  text: string,
  maxSellAmounts: ReadonlyMap<string, bigint>,
): Result<readonly SwapOrder[], OrderFileError> => {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return err({ issues: ['the order file is not JSON'] });
  }
  const parsed = fileSchema.safeParse(json);
  if (!parsed.success) {
    return err({
      issues: parsed.error.issues.map(
        (issue) => `${issue.path.join('.') || 'the order file'}: ${issue.message}`,
      ),
    });
  }

  const issues: string[] = [];
  const seen = new Set<string>();
  const orders: SwapOrder[] = [];
  for (const [index, order] of parsed.data.orders.entries()) {
    if (seen.has(order.id)) issues.push(`orders.${index}.id: "${order.id}" appears twice`);
    seen.add(order.id);
    if (order.sell === order.buy) issues.push(`orders.${index}: sell and buy are the same token`);
    if (order.maxBuyAmount < order.minBuyAmount) {
      issues.push(`orders.${index}: maxBuyAmount is below minBuyAmount`);
    }
    for (const side of ['sell', 'buy'] as const) {
      if (!maxSellAmounts.has(order[side])) {
        issues.push(`orders.${index}.${side}: ${order[side]} is not on the allowed list`);
      }
    }
    const most = maxSellAmounts.get(order.sell);
    if (most !== undefined && order.sellAmount > most) {
      issues.push(
        `orders.${index}.sellAmount: ${order.sellAmount} is above the limit of ${most} for this token`,
      );
    }
    orders.push({
      id: order.id,
      inputMint: order.sell,
      outputMint: order.buy,
      inputAmount: order.sellAmount,
      minimumOutputAmount: order.minBuyAmount,
      maximumOutputAmount: order.maxBuyAmount,
      maxSlippageBps: order.maxSlippageBps,
    });
  }
  return issues.length > 0 ? err({ issues }) : ok(orders);
};
