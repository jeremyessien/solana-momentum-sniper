import type { BondingCurveState } from '../shared/bondingCurveState.js';
import type { LaunchConstants } from '../shared/launchConstants.js';
import { err, ok, type Result } from '../shared/result.js';

const BASIS_POINTS = 10_000n;
export const MAYHEM_VAULT_SUPPLY = 1_000_000_000_000_000n;

export type CurveProgressError =
  | { readonly kind: 'zero_initial_real_token_reserves' }
  | {
      readonly kind: 'real_reserves_out_of_range';
      readonly realTokenReserves: bigint;
      readonly initialRealTokenReserves: bigint;
    };

export type ReserveInvariant =
  | { readonly kind: 'holds' }
  | { readonly kind: 'migrated' }
  | { readonly kind: 'violated'; readonly expectedGap: bigint; readonly observedGap: bigint };

const floorDiv = (numerator: bigint, denominator: bigint): bigint => {
  const quotient = numerator / denominator;
  return numerator % denominator !== 0n && numerator < 0n ? quotient - 1n : quotient;
};

export const curveProgressBps = (
  state: Pick<BondingCurveState, 'realTokenReserves' | 'isMayhemMode'>,
  constants: Pick<LaunchConstants, 'initialRealTokenReserves'>,
): Result<number, CurveProgressError> => {
  const initial = constants.initialRealTokenReserves;
  const remaining = state.realTokenReserves;
  if (initial <= 0n) return err({ kind: 'zero_initial_real_token_reserves' });
  const outOfRange = err({
    kind: 'real_reserves_out_of_range' as const,
    realTokenReserves: remaining,
    initialRealTokenReserves: initial,
  });
  const ceiling = state.isMayhemMode ? initial + MAYHEM_VAULT_SUPPLY : initial;
  if (remaining < 0n || remaining > ceiling) return outOfRange;
  const bps = floorDiv((initial - remaining) * BASIS_POINTS, initial);
  if (bps < BigInt(Number.MIN_SAFE_INTEGER)) return outOfRange;
  return ok(Number(bps));
};

export const checkReserveInvariant = (
  state: Pick<
    BondingCurveState,
    | 'virtualTokenReserves'
    | 'virtualQuoteReserves'
    | 'realTokenReserves'
    | 'realQuoteReserves'
    | 'complete'
  >,
  constants: Pick<LaunchConstants, 'initialVirtualTokenReserves' | 'initialRealTokenReserves'>,
): ReserveInvariant => {
  const zeroed =
    state.virtualTokenReserves === 0n &&
    state.virtualQuoteReserves === 0n &&
    state.realTokenReserves === 0n &&
    state.realQuoteReserves === 0n;
  if (state.complete && zeroed) return { kind: 'migrated' };

  const expectedGap = constants.initialVirtualTokenReserves - constants.initialRealTokenReserves;
  const observedGap = state.virtualTokenReserves - state.realTokenReserves;
  return observedGap === expectedGap
    ? { kind: 'holds' }
    : { kind: 'violated', expectedGap, observedGap };
};
