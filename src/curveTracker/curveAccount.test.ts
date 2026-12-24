import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { getAddressDecoder } from '@solana/kit';
import { describe, expect, test } from 'vitest';
import {
  CURVE_SLICE,
  type CurveAccount,
  decodeCurveAccount,
  decodeCurveSlice,
  decodeZstdCurveSlice,
} from './curveAccount.js';
import { decodeBondingCurve } from './decodeBondingCurve.js';

type Fixture = { readonly name: string; readonly slot: number; readonly dataBase64: string };

const fixtures = JSON.parse(
  readFileSync(
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../tests/fixtures/bonding-curve-accounts.json',
    ),
    'utf-8',
  ),
) as readonly Fixture[];

const bytesOf = (name: string): Uint8Array => {
  const found = fixtures.find((f) => f.name === name);
  if (found === undefined) throw new Error(`missing fixture ${name}`);
  return new Uint8Array(Buffer.from(found.dataBase64, 'base64'));
};

const decoded = (result: ReturnType<typeof decodeCurveAccount>): CurveAccount => {
  if (result.kind === 'err') throw new Error(JSON.stringify(result.error));
  return result.value;
};

describe('decodeCurveAccount', () => {
  test('reads the creation slot of a curve nobody has traded yet', () => {
    // Captured in its creation slot, so the two agree.
    const untraded = fixtures.find((f) => f.name === 'standard_untraded');
    const account = decoded(decodeCurveAccount(bytesOf('standard_untraded')));
    expect(account.creationSlot).toBe(BigInt(untraded?.slot ?? -1));
  });

  test('reads the same state as the curve decoder, plus the creator', () => {
    for (const { name } of fixtures) {
      const data = bytesOf(name);
      const account = decoded(decodeCurveAccount(data));
      const state = decodeBondingCurve(data);
      expect(state.kind === 'ok' && account.state).toEqual(state.kind === 'ok' && state.value);
      expect(account.creator).toBe(getAddressDecoder().decode(data.subarray(49, 81)));
    }
  });

  test('refuses an account too short to hold the creation slot', () => {
    expect(decodeCurveAccount(bytesOf('standard_traded').subarray(0, 173))).toEqual({
      kind: 'err',
      error: { kind: 'no_creation_slot', length: 173 },
    });
  });

  test('passes on the curve decoder errors', () => {
    const data = bytesOf('standard_traded').slice();
    data[0] = 0;
    expect(decodeCurveAccount(data)).toEqual({
      kind: 'err',
      error: { kind: 'wrong_discriminator' },
    });
  });
});

describe('decodeCurveSlice', () => {
  test('a subscription slice decodes to the same account as the whole thing', () => {
    for (const { name } of fixtures) {
      const data = bytesOf(name);
      const slice = data.subarray(CURVE_SLICE.offset, CURVE_SLICE.offset + CURVE_SLICE.length);
      expect(decodeCurveSlice(slice)).toEqual(decodeCurveAccount(data));
    }
  });

  test('a slice of any other length is refused rather than decoded out of line', () => {
    const data = bytesOf('standard_traded');
    expect(decodeCurveSlice(data)).toEqual({
      kind: 'err',
      error: { kind: 'wrong_slice_length', length: data.length },
    });
  });

  test('a compressed frame that inflates past 4 KB is refused', () => {
    expect(
      decodeZstdCurveSlice(zstdCompressSync(Buffer.alloc(100_000)).toString('base64')),
    ).toEqual({
      kind: 'err',
      error: { kind: 'not_zstd' },
    });
  });

  test('zstd-compressed slices decode the same, and anything else is refused', () => {
    const data = bytesOf('standard_traded');
    const slice = data.subarray(CURVE_SLICE.offset, CURVE_SLICE.offset + CURVE_SLICE.length);
    expect(decodeZstdCurveSlice(zstdCompressSync(slice).toString('base64'))).toEqual(
      decodeCurveAccount(data),
    );
    expect(decodeZstdCurveSlice(Buffer.from(slice).toString('base64'))).toEqual({
      kind: 'err',
      error: { kind: 'not_zstd' },
    });
  });
});
