export type LaunchConstants = {
  readonly initialVirtualTokenReserves: bigint;
  readonly initialVirtualSolReserves: bigint;
  readonly initialRealTokenReserves: bigint;
  readonly tokenTotalSupply: bigint;
};

export type PumpGlobalDecodeError =
  | { readonly kind: 'wrong_discriminator' }
  | { readonly kind: 'too_short'; readonly length: number }
  | { readonly kind: 'not_initialized'; readonly value: number }
  | { readonly kind: 'zero_initial_real_token_reserves' };

export type LaunchConstantsMismatch = {
  readonly kind: 'launch_constants_changed';
  readonly fields: readonly {
    readonly field: keyof LaunchConstants;
    readonly expected: bigint;
    readonly actual: bigint;
  }[];
};
