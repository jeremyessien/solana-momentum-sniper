import { getAddressDecoder } from '@solana/kit';
import {
  type BondingCurveDecodeError,
  type BondingCurveState,
  DEFAULT_ADDRESS,
} from '../shared/bondingCurveState.js';
import { err, ok, type Result } from '../shared/result.js';

export const BONDING_CURVE_DISCRIMINATOR = [23, 183, 248, 55, 96, 216, 172, 96] as const;
const VIRTUAL_TOKEN_RESERVES_OFFSET = 8;
const VIRTUAL_QUOTE_RESERVES_OFFSET = 16;
const REAL_TOKEN_RESERVES_OFFSET = 24;
const REAL_QUOTE_RESERVES_OFFSET = 32;
const TOKEN_TOTAL_SUPPLY_OFFSET = 40;
const COMPLETE_OFFSET = 48;
const MAYHEM_OFFSET = 81;
const QUOTE_MINT_OFFSET = 83;
const ADDRESS_LENGTH = 32;
const MINIMUM_LENGTH = COMPLETE_OFFSET + 1;

const addressDecoder = getAddressDecoder();

const readBool = (data: Uint8Array, offset: number): Result<boolean, BondingCurveDecodeError> => {
  const value = data[offset];
  if (value === undefined || value === 0) return ok(false);
  if (value === 1) return ok(true);
  return err({ kind: 'invalid_bool', offset, value });
};

export const decodeBondingCurve = (
  data: Uint8Array,
): Result<BondingCurveState, BondingCurveDecodeError> => {
  if (data.length < MINIMUM_LENGTH) {
    return err({ kind: 'too_short', length: data.length });
  }
  if (!BONDING_CURVE_DISCRIMINATOR.every((byte, index) => data[index] === byte)) {
    return err({ kind: 'wrong_discriminator' });
  }

  const quoteMintEnd = QUOTE_MINT_OFFSET + ADDRESS_LENGTH;
  if (data.length > QUOTE_MINT_OFFSET && data.length < quoteMintEnd) {
    return err({ kind: 'truncated_quote_mint', length: data.length });
  }

  const complete = readBool(data, COMPLETE_OFFSET);
  if (complete.kind === 'err') return complete;
  const isMayhemMode = readBool(data, MAYHEM_OFFSET);
  if (isMayhemMode.kind === 'err') return isMayhemMode;

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const u64 = (offset: number): bigint => view.getBigUint64(offset, true);

  const quoteMint =
    data.length >= quoteMintEnd
      ? addressDecoder.decode(data.subarray(QUOTE_MINT_OFFSET, quoteMintEnd))
      : DEFAULT_ADDRESS;

  return ok({
    virtualTokenReserves: u64(VIRTUAL_TOKEN_RESERVES_OFFSET),
    virtualQuoteReserves: u64(VIRTUAL_QUOTE_RESERVES_OFFSET),
    realTokenReserves: u64(REAL_TOKEN_RESERVES_OFFSET),
    realQuoteReserves: u64(REAL_QUOTE_RESERVES_OFFSET),
    tokenTotalSupply: u64(TOKEN_TOTAL_SUPPLY_OFFSET),
    complete: complete.value,
    isMayhemMode: isMayhemMode.value,
    quoteMint,
  });
};
