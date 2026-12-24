import type {
  LaunchConstants,
  LaunchConstantsMismatch,
  PumpGlobalDecodeError,
} from '../shared/launchConstants.js';
import { err, ok, type Result } from '../shared/result.js';

export const PUMP_GLOBAL_ADDRESS = '4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf';

const DISCRIMINATOR = [167, 232, 232, 177, 200, 108, 114, 127] as const;
const INITIALIZED_OFFSET = 8;
const INITIAL_VIRTUAL_TOKEN_RESERVES_OFFSET = 73;
const INITIAL_VIRTUAL_SOL_RESERVES_OFFSET = 81;
const INITIAL_REAL_TOKEN_RESERVES_OFFSET = 89;
const TOKEN_TOTAL_SUPPLY_OFFSET = 97;
const MINIMUM_LENGTH = TOKEN_TOTAL_SUPPLY_OFFSET + 8;

export const VALIDATED_LAUNCH_CONSTANTS: LaunchConstants = {
  initialVirtualTokenReserves: 1_073_000_000_000_000n,
  initialVirtualSolReserves: 30_000_000_000n,
  initialRealTokenReserves: 793_100_000_000_000n,
  tokenTotalSupply: 1_000_000_000_000_000n,
};

export const decodePumpGlobal = (
  data: Uint8Array,
): Result<LaunchConstants, PumpGlobalDecodeError> => {
  if (data.length < MINIMUM_LENGTH) return err({ kind: 'too_short', length: data.length });
  if (!DISCRIMINATOR.every((byte, index) => data[index] === byte)) {
    return err({ kind: 'wrong_discriminator' });
  }
  const initialized = data[INITIALIZED_OFFSET] ?? 0;
  if (initialized !== 1) return err({ kind: 'not_initialized', value: initialized });

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const u64 = (offset: number): bigint => view.getBigUint64(offset, true);
  const constants: LaunchConstants = {
    initialVirtualTokenReserves: u64(INITIAL_VIRTUAL_TOKEN_RESERVES_OFFSET),
    initialVirtualSolReserves: u64(INITIAL_VIRTUAL_SOL_RESERVES_OFFSET),
    initialRealTokenReserves: u64(INITIAL_REAL_TOKEN_RESERVES_OFFSET),
    tokenTotalSupply: u64(TOKEN_TOTAL_SUPPLY_OFFSET),
  };
  if (constants.initialRealTokenReserves === 0n) {
    return err({ kind: 'zero_initial_real_token_reserves' });
  }
  return ok(constants);
};

export const checkLaunchConstants = (
  actual: LaunchConstants,
  expected: LaunchConstants = VALIDATED_LAUNCH_CONSTANTS,
): Result<LaunchConstants, LaunchConstantsMismatch> => {
  const fields = (Object.keys(expected) as (keyof LaunchConstants)[])
    .filter((field) => actual[field] !== expected[field])
    .map((field) => ({ field, expected: expected[field], actual: actual[field] }));
  return fields.length === 0 ? ok(actual) : err({ kind: 'launch_constants_changed', fields });
};
