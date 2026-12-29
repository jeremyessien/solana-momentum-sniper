import { WRAPPED_SOL_MINT } from './solanaPrograms.js';

export type BondingCurveState = {
  readonly virtualTokenReserves: bigint;
  readonly virtualQuoteReserves: bigint;
  readonly realTokenReserves: bigint;
  readonly realQuoteReserves: bigint;
  readonly tokenTotalSupply: bigint;
  readonly complete: boolean;
  readonly isMayhemMode: boolean;
  readonly quoteMint: string;
};

export type BondingCurveClass = 'standard' | 'mayhem' | 'non_sol_quote';

export const DEFAULT_ADDRESS = '11111111111111111111111111111111';
export { WRAPPED_SOL_MINT };

export const classifyBondingCurve = (
  state: Pick<BondingCurveState, 'isMayhemMode' | 'quoteMint'>,
): BondingCurveClass => {
  if (state.isMayhemMode) return 'mayhem';
  if (state.quoteMint !== DEFAULT_ADDRESS && state.quoteMint !== WRAPPED_SOL_MINT) {
    return 'non_sol_quote';
  }
  return 'standard';
};

export type BondingCurveDecodeError =
  | { readonly kind: 'wrong_discriminator' }
  | { readonly kind: 'too_short'; readonly length: number }
  | { readonly kind: 'truncated_quote_mint'; readonly length: number }
  | { readonly kind: 'invalid_bool'; readonly offset: number; readonly value: number };
