import { zstdDecompressSync } from 'node:zlib';
import { getAddressDecoder } from '@solana/kit';
import type { BondingCurveDecodeError, BondingCurveState } from '../shared/bondingCurveState.js';
import { err, ok, type Result } from '../shared/result.js';
import { BONDING_CURVE_DISCRIMINATOR, decodeBondingCurve } from './decodeBondingCurve.js';

const CREATOR_OFFSET = 49;
const CREATION_SLOT_OFFSET = 166;
const CREATION_SLOT_END = CREATION_SLOT_OFFSET + 8;

// Everything the observer reads sits between the discriminator and the creation slot.
export const CURVE_SLICE = {
  offset: BONDING_CURVE_DISCRIMINATOR.length,
  length: CREATION_SLOT_END - BONDING_CURVE_DISCRIMINATOR.length,
} as const;

export type CurveAccount = {
  readonly state: BondingCurveState;
  readonly creator: string;
  readonly creationSlot: bigint;
};

export type CurveAccountError =
  | BondingCurveDecodeError
  | { readonly kind: 'no_creation_slot'; readonly length: number }
  | { readonly kind: 'wrong_slice_length'; readonly length: number }
  | { readonly kind: 'not_zstd' };

const addressDecoder = getAddressDecoder();

export const decodeCurveAccount = (data: Uint8Array): Result<CurveAccount, CurveAccountError> => {
  const decoded = decodeBondingCurve(data);
  if (decoded.kind === 'err') return decoded;
  if (data.length < CREATION_SLOT_END)
    return err({ kind: 'no_creation_slot', length: data.length });
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return ok({
    state: decoded.value,
    creator: addressDecoder.decode(data.subarray(CREATOR_OFFSET, CREATOR_OFFSET + 32)),
    creationSlot: view.getBigUint64(CREATION_SLOT_OFFSET, true),
  });
};

// A slice of any other length would decode out of line, if Helius ever ignored the dataSlice.
export const decodeCurveSlice = (slice: Uint8Array): Result<CurveAccount, CurveAccountError> => {
  if (slice.length !== CURVE_SLICE.length) {
    return err({ kind: 'wrong_slice_length', length: slice.length });
  }
  const data = new Uint8Array(CURVE_SLICE.offset + slice.length);
  data.set(BONDING_CURVE_DISCRIMINATOR, 0);
  data.set(slice, CURVE_SLICE.offset);
  return decodeCurveAccount(data);
};

export const decodeZstdCurveSlice = (
  dataBase64: string,
): Result<CurveAccount, CurveAccountError> => {
  let slice: Uint8Array;
  try {
    slice = zstdDecompressSync(Buffer.from(dataBase64, 'base64'), { maxOutputLength: 4_096 });
  } catch {
    return err({ kind: 'not_zstd' });
  }
  return decodeCurveSlice(slice);
};
