import { err, ok, type Result } from '../shared/result.js';

export type CurveReserves = {
  readonly virtualTokenReserves: bigint;
  readonly virtualQuoteReserves: bigint;
  readonly realTokenReserves: bigint;
  readonly realQuoteReserves: bigint;
};

export type CurveFees = { readonly protocolBps: bigint; readonly creatorBps: bigint };

export const PUMP_CURVE_FEES: CurveFees = { protocolBps: 95n, creatorBps: 30n };

export type CurveFill = {
  readonly curveQuote: bigint;
  readonly tokens: bigint;
  readonly protocolFee: bigint;
  readonly creatorFee: bigint;
  // A buy's total cost, or what a sell pays out after fees.
  readonly traderQuote: bigint;
  readonly after: CurveReserves;
};

export type QuoteError =
  | { readonly kind: 'non_positive_amount' }
  | { readonly kind: 'rounds_to_nothing' }
  | { readonly kind: 'exceeds_curve' };

const BPS = 10_000n;

const feeOn = (amount: bigint, bps: bigint): bigint => (amount * bps + BPS - 1n) / BPS;

const feesOn = (amount: bigint, fees: CurveFees): readonly [bigint, bigint] => [
  feeOn(amount, fees.protocolBps),
  feeOn(amount, fees.creatorBps),
];

// Fees are paid on top, so the curve gets the most that still fits the budget once both fees are
// added. Since the fees are at least the bps share, budget * 1e4 / (1e4 + bps) is never too low.
// The program prices the tokens on one lamport less than it takes (10 of 10 captured buys).
export const quoteBuy = (
  reserves: CurveReserves,
  budget: bigint,
  fees: CurveFees,
): Result<CurveFill, QuoteError> => {
  if (budget <= 0n) return err({ kind: 'non_positive_amount' });
  let curveQuote = (budget * BPS) / (BPS + fees.protocolBps + fees.creatorBps);
  const total = (amount: bigint): bigint => {
    const [protocolFee, creatorFee] = feesOn(amount, fees);
    return amount + protocolFee + creatorFee;
  };
  while (curveQuote > 0n && total(curveQuote) > budget) curveQuote -= 1n;
  const priced = curveQuote > 0n ? curveQuote - 1n : 0n;
  const tokens =
    (reserves.virtualTokenReserves * priced) / (reserves.virtualQuoteReserves + priced);
  if (tokens === 0n) return err({ kind: 'rounds_to_nothing' });
  if (tokens > reserves.realTokenReserves) return err({ kind: 'exceeds_curve' });
  const [protocolFee, creatorFee] = feesOn(curveQuote, fees);
  return ok({
    curveQuote,
    tokens,
    protocolFee,
    creatorFee,
    traderQuote: curveQuote + protocolFee + creatorFee,
    after: {
      virtualTokenReserves: reserves.virtualTokenReserves - tokens,
      virtualQuoteReserves: reserves.virtualQuoteReserves + curveQuote,
      realTokenReserves: reserves.realTokenReserves - tokens,
      realQuoteReserves: reserves.realQuoteReserves + curveQuote,
    },
  });
};

export const quoteSell = (
  reserves: CurveReserves,
  tokens: bigint,
  fees: CurveFees,
): Result<CurveFill, QuoteError> => {
  if (tokens <= 0n) return err({ kind: 'non_positive_amount' });
  const curveQuote =
    (reserves.virtualQuoteReserves * tokens) / (reserves.virtualTokenReserves + tokens);
  if (curveQuote > reserves.realQuoteReserves) return err({ kind: 'exceeds_curve' });
  const [protocolFee, creatorFee] = feesOn(curveQuote, fees);
  const traderQuote = curveQuote - protocolFee - creatorFee;
  if (traderQuote <= 0n) return err({ kind: 'rounds_to_nothing' });
  return ok({
    curveQuote,
    tokens,
    protocolFee,
    creatorFee,
    traderQuote,
    after: {
      virtualTokenReserves: reserves.virtualTokenReserves + tokens,
      virtualQuoteReserves: reserves.virtualQuoteReserves - curveQuote,
      realTokenReserves: reserves.realTokenReserves + tokens,
      realQuoteReserves: reserves.realQuoteReserves - curveQuote,
    },
  });
};
