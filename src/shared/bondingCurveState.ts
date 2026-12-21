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

export type BondingCurveDecodeError =
  | { readonly kind: 'wrong_discriminator' }
  | { readonly kind: 'too_short'; readonly length: number }
  | { readonly kind: 'truncated_quote_mint'; readonly length: number }
  | { readonly kind: 'invalid_bool'; readonly offset: number; readonly value: number };
