import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  type BondingCurveState,
  classifyBondingCurve,
  DEFAULT_ADDRESS,
  WRAPPED_SOL_MINT,
} from '../shared/bondingCurveState.js';
import { decodeBondingCurve } from './decodeBondingCurve.js';

type Fixture = {
  readonly name: string;
  readonly dataBase64: string;
  readonly reference: Record<string, string | undefined>;
};

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../tests/fixtures',
);

const fixtures = JSON.parse(
  readFileSync(path.join(FIXTURES_DIR, 'bonding-curve-accounts.json'), 'utf-8'),
) as readonly Fixture[];

const fixture = (name: string): Fixture => {
  const found = fixtures.find((f) => f.name === name);
  if (found === undefined) throw new Error(`missing fixture ${name}`);
  return found;
};

const bytesOf = (name: string): Uint8Array =>
  new Uint8Array(Buffer.from(fixture(name).dataBase64, 'base64'));

const decodeOk = (data: Uint8Array): BondingCurveState => {
  const result = decodeBondingCurve(data);
  if (result.kind === 'err') throw new Error(`decode failed: ${JSON.stringify(result.error)}`);
  return result.value;
};

const referenceOf = (name: string, key: string): bigint => {
  const value = fixture(name).reference[key];
  if (value === undefined) throw new Error(`fixture ${name} has no reference ${key}`);
  return BigInt(value);
};

const absDiff = (a: bigint, b: bigint): bigint => (a > b ? a - b : b - a);

const LAUNCH_RESERVE_GAP = 279_900_000_000_000n;
const ONE_BILLION_TOKENS_RAW = 1_000_000_000_000_000n;
const SPL_TOKEN_PROGRAMS = [
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
];
const LIVE_FIXTURES = ['standard_untraded', 'standard_traded', 'mayhem_live', 'non_sol_quote_live'];
const MIGRATED_FIXTURES = ['mayhem_migrated', 'non_sol_quote_migrated'];

const legacyAccount = (length: number): Uint8Array => {
  const data = new Uint8Array(length);
  data.set(bytesOf('standard_untraded').subarray(0, Math.min(length, 206)));
  return data;
};

describe('decodeBondingCurve on real mainnet accounts', () => {
  test('untraded standard curve matches PumpPortal launch reserves within one raw unit', () => {
    const state = decodeOk(bytesOf('standard_untraded'));
    const expectedTokens = referenceOf('standard_untraded', 'pumpPortalVTokensRaw');
    const expectedLamports = referenceOf('standard_untraded', 'pumpPortalVSolLamports');

    expect(absDiff(state.virtualTokenReserves, expectedTokens)).toBeLessThanOrEqual(1n);
    expect(absDiff(state.virtualQuoteReserves, expectedLamports)).toBeLessThanOrEqual(1n);
  });

  test('untraded mayhem curve matches PumpPortal launch reserves within one raw unit', () => {
    const state = decodeOk(bytesOf('mayhem_live'));

    expect(
      absDiff(state.virtualTokenReserves, referenceOf('mayhem_live', 'pumpPortalVTokensRaw')),
    ).toBeLessThanOrEqual(1n);
    expect(
      absDiff(state.virtualQuoteReserves, referenceOf('mayhem_live', 'pumpPortalVSolLamports')),
    ).toBeLessThanOrEqual(1n);
  });

  test.each(LIVE_FIXTURES)('%s keeps the 279.9M virtual-minus-real reserve gap', (name) => {
    const state = decodeOk(bytesOf(name));

    expect(state.virtualTokenReserves - state.realTokenReserves).toBe(LAUNCH_RESERVE_GAP);
    expect(state.tokenTotalSupply).toBe(ONE_BILLION_TOKENS_RAW);
    expect(state.complete).toBe(false);
  });

  test.each([
    ...LIVE_FIXTURES,
    ...MIGRATED_FIXTURES,
  ])('%s mayhem flag agrees with on-chain mint supply exceeding one billion', (name) => {
    const state = decodeOk(bytesOf(name));
    const supplyAboveOneBillion = referenceOf(name, 'mintSupplyRaw') > ONE_BILLION_TOKENS_RAW;

    expect(state.isMayhemMode).toBe(supplyAboveOneBillion);
  });

  test.each(MIGRATED_FIXTURES)('%s is complete with every reserve zeroed', (name) => {
    const state = decodeOk(bytesOf(name));

    expect(state.complete).toBe(true);
    expect(state.virtualTokenReserves).toBe(0n);
    expect(state.virtualQuoteReserves).toBe(0n);
    expect(state.realTokenReserves).toBe(0n);
    expect(state.realQuoteReserves).toBe(0n);
  });

  test('non-SOL curve exposes its quote mint', () => {
    const state = decodeOk(bytesOf('non_sol_quote_migrated'));

    expect(state.quoteMint).toBe(fixture('non_sol_quote_migrated').reference['expectedQuoteMint']);
  });

  test.each([
    'non_sol_quote_live',
    'non_sol_quote_migrated',
  ])('%s quote mint is an account of type mint owned by an SPL token program', (name) => {
    const { quoteMint } = decodeOk(bytesOf(name));

    expect(quoteMint).not.toBe(DEFAULT_ADDRESS);
    expect(quoteMint).not.toBe(WRAPPED_SOL_MINT);
    expect(SPL_TOKEN_PROGRAMS).toContain(fixture(name).reference['quoteMintOwner']);
    expect(fixture(name).reference['quoteMintAccountType']).toBe('mint');
  });

  test('SOL-quoted curves carry a SOL quote mint', () => {
    for (const name of ['standard_untraded', 'standard_traded', 'mayhem_live', 'mayhem_migrated']) {
      expect([DEFAULT_ADDRESS, WRAPPED_SOL_MINT]).toContain(decodeOk(bytesOf(name)).quoteMint);
    }
  });
});

describe('classifyBondingCurve', () => {
  test('classifies each real fixture', () => {
    expect(classifyBondingCurve(decodeOk(bytesOf('standard_untraded')))).toBe('standard');
    expect(classifyBondingCurve(decodeOk(bytesOf('standard_traded')))).toBe('standard');
    expect(classifyBondingCurve(decodeOk(bytesOf('mayhem_live')))).toBe('mayhem');
    expect(classifyBondingCurve(decodeOk(bytesOf('mayhem_migrated')))).toBe('mayhem');
    expect(classifyBondingCurve(decodeOk(bytesOf('non_sol_quote_migrated')))).toBe('non_sol_quote');
    expect(classifyBondingCurve(decodeOk(bytesOf('non_sol_quote_live')))).toBe('non_sol_quote');
  });

  test('treats wrapped SOL as SOL', () => {
    const state = { ...decodeOk(bytesOf('standard_traded')), quoteMint: WRAPPED_SOL_MINT };

    expect(classifyBondingCurve(state)).toBe('standard');
  });

  test('mayhem takes precedence over a non-SOL quote', () => {
    const state = {
      ...decodeOk(bytesOf('non_sol_quote_migrated')),
      isMayhemMode: true,
    };

    expect(classifyBondingCurve(state)).toBe('mayhem');
  });
});

describe('decodeBondingCurve rejects malformed input', () => {
  test('wrong discriminator', () => {
    const data = bytesOf('standard_traded');
    data[0] = 0;

    expect(decodeBondingCurve(data)).toEqual({
      kind: 'err',
      error: { kind: 'wrong_discriminator' },
    });
  });

  test('too short to hold the complete flag', () => {
    expect(decodeBondingCurve(legacyAccount(48))).toEqual({
      kind: 'err',
      error: { kind: 'too_short', length: 48 },
    });
  });

  test('complete byte that is neither 0 nor 1', () => {
    const data = bytesOf('standard_traded');
    data[48] = 2;

    expect(decodeBondingCurve(data)).toEqual({
      kind: 'err',
      error: { kind: 'invalid_bool', offset: 48, value: 2 },
    });
  });

  test('mayhem byte that is neither 0 nor 1', () => {
    const data = bytesOf('standard_traded');
    data[81] = 7;

    expect(decodeBondingCurve(data)).toEqual({
      kind: 'err',
      error: { kind: 'invalid_bool', offset: 81, value: 7 },
    });
  });

  test('quote mint cut off part way', () => {
    expect(decodeBondingCurve(legacyAccount(100))).toEqual({
      kind: 'err',
      error: { kind: 'truncated_quote_mint', length: 100 },
    });
  });
});

describe('decodeBondingCurve on older, shorter layouts', () => {
  test.each([49, 81, 83])('%i-byte account defaults missing trailing fields', (length) => {
    const state = decodeOk(legacyAccount(length));

    expect(state.isMayhemMode).toBe(false);
    expect(state.quoteMint).toBe(DEFAULT_ADDRESS);
    expect(state.virtualTokenReserves - state.realTokenReserves).toBe(LAUNCH_RESERVE_GAP);
  });

  test('reads the full u64 range without precision loss', () => {
    const data = bytesOf('standard_traded');
    data.fill(0xff, 8, 16);

    expect(decodeOk(data).virtualTokenReserves).toBe(18_446_744_073_709_551_615n);
  });

  test('decodes from a view that does not start at the buffer origin', () => {
    const original = bytesOf('standard_traded');
    const padded = new Uint8Array(original.length + 13);
    padded.set(original, 13);

    expect(decodeOk(padded.subarray(13))).toEqual(decodeOk(original));
  });
});
