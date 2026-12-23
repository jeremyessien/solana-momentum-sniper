import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { BondingCurveState } from '../shared/bondingCurveState.js';
import type { LaunchConstants } from '../shared/launchConstants.js';
import {
  checkQuoteInvariant,
  checkReserveInvariant,
  curveProgressBps,
  MAYHEM_VAULT_SUPPLY,
} from './curveProgress.js';
import { classifyBondingCurve, decodeBondingCurve } from './decodeBondingCurve.js';
import { decodePumpGlobal } from './decodePumpGlobal.js';

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../tests/fixtures',
);
const readJson = <T>(name: string): T =>
  JSON.parse(readFileSync(path.join(FIXTURES_DIR, name), 'utf-8')) as T;

const curveFixtures = readJson<readonly { name: string; dataBase64: string }[]>(
  'bonding-curve-accounts.json',
);
const globalFixture = readJson<{ dataBase64: string }>('pump-global-account.json');
const aboveLaunchFixture = readJson<{ dataBase64: string }>('mayhem-above-launch-curve.json');

const decodedOrThrow = <T>(result: { kind: 'ok'; value: T } | { kind: 'err'; error: unknown }) => {
  if (result.kind === 'err') throw new Error(`decode failed: ${JSON.stringify(result.error)}`);
  return result.value;
};

const constants: LaunchConstants = decodedOrThrow(
  decodePumpGlobal(new Uint8Array(Buffer.from(globalFixture.dataBase64, 'base64'))),
);
const curve = (name: string): BondingCurveState => {
  const found = curveFixtures.find((f) => f.name === name);
  if (found === undefined) throw new Error(`missing fixture ${name}`);
  return decodedOrThrow(
    decodeBondingCurve(new Uint8Array(Buffer.from(found.dataBase64, 'base64'))),
  );
};

const LIVE = ['standard_untraded', 'standard_traded', 'mayhem_live', 'non_sol_quote_live'];
const MIGRATED = ['mayhem_migrated', 'non_sol_quote_migrated'];
const INITIAL_REAL = 793_100_000_000_000n;

const progressOf = (realTokenReserves: bigint, isMayhemMode = false): unknown =>
  curveProgressBps({ realTokenReserves, isMayhemMode }, { initialRealTokenReserves: INITIAL_REAL });

describe('curveProgressBps', () => {
  test.each([
    ['untouched curve', INITIAL_REAL, 0],
    ['half sold', INITIAL_REAL / 2n, 5000],
    ['sold out', 0n, 10000],
    ['one raw unit sold rounds down to 0', INITIAL_REAL - 1n, 0],
    ['one raw unit left rounds down to 9999', 1n, 9999],
    ['69% sold', INITIAL_REAL - (INITIAL_REAL * 69n) / 100n, 6900],
  ])('%s', (_, realTokenReserves, expected) => {
    expect(progressOf(realTokenReserves)).toEqual({ kind: 'ok', value: expected });
  });

  test.each([
    ['above the launch amount', INITIAL_REAL + 1n, false],
    ['below zero', -1n, false],
    ['below zero on a Mayhem coin', -1n, true],
  ])('refuses real reserves %s instead of returning an out-of-range number', (_, real, mayhem) => {
    expect(progressOf(real, mayhem)).toEqual({
      kind: 'err',
      error: {
        kind: 'real_reserves_out_of_range',
        realTokenReserves: real,
        initialRealTokenReserves: INITIAL_REAL,
      },
    });
  });

  test.each([
    ['one raw unit sold in rounds down to -1', INITIAL_REAL + 1n, -1],
    ['an eighth more than launch is -1250', INITIAL_REAL + INITIAL_REAL / 8n, -1250],
    [
      'the 1,188.3M seen on mainnet coin FnxCiNm4 is -4984, floored from -4983.19',
      1_188_316_926_586_921n,
      -4984,
    ],
  ])('a Mayhem coin can fall below zero: %s', (_, real, expected) => {
    expect(progressOf(real, true)).toEqual({ kind: 'ok', value: expected });
  });

  test('a result too large for a safe number is refused rather than rounded', () => {
    expect(
      curveProgressBps(
        { realTokenReserves: MAYHEM_VAULT_SUPPLY, isMayhemMode: true },
        { initialRealTokenReserves: 1n },
      ),
    ).toMatchObject({ kind: 'err', error: { kind: 'real_reserves_out_of_range' } });
  });

  test('refuses zero launch reserves instead of dividing by zero', () => {
    expect(
      curveProgressBps(
        { realTokenReserves: 0n, isMayhemMode: false },
        { initialRealTokenReserves: 0n },
      ),
    ).toEqual({
      kind: 'err',
      error: { kind: 'zero_initial_real_token_reserves' },
    });
  });

  test.each(LIVE)('%s gives a whole number of basis points within range', (name) => {
    const result = curveProgressBps(curve(name), constants);
    if (result.kind === 'err') throw new Error('progress failed');

    expect(Number.isInteger(result.value)).toBe(true);
    expect(result.value).toBeGreaterThanOrEqual(curve(name).isMayhemMode ? -12_609 : 0);
    expect(result.value).toBeLessThan(10000);
  });

  test('a real Mayhem curve sold into above launch gives its exact negative progress', () => {
    const state = decodedOrThrow(
      decodeBondingCurve(new Uint8Array(Buffer.from(aboveLaunchFixture.dataBase64, 'base64'))),
    );

    expect(state.isMayhemMode).toBe(true);
    expect(state.realTokenReserves).toBe(1_188_316_926_586_921n);
    expect(curveProgressBps(state, constants)).toEqual({ kind: 'ok', value: -4984 });
    expect(checkReserveInvariant(state, constants)).toEqual({ kind: 'holds' });
  });

  test('a Mayhem curve can hold at most the launch amount plus the whole vault', () => {
    const ceiling = INITIAL_REAL + MAYHEM_VAULT_SUPPLY;

    expect(progressOf(ceiling, true)).toEqual({ kind: 'ok', value: -12_609 });
    expect(progressOf(ceiling + 1n, true)).toMatchObject({
      kind: 'err',
      error: { kind: 'real_reserves_out_of_range' },
    });
  });

  test.each(MIGRATED)('%s is fully sold', (name) => {
    expect(curveProgressBps(curve(name), constants)).toEqual({ kind: 'ok', value: 10000 });
  });
});

describe('checkReserveInvariant on real accounts and the real Global constants', () => {
  test('the fixtures cover every curve class', () => {
    expect(new Set(LIVE.map((name) => classifyBondingCurve(curve(name))))).toEqual(
      new Set(['standard', 'mayhem', 'non_sol_quote']),
    );
  });

  test.each(LIVE)('%s holds the 279.9M launch gap', (name) => {
    expect(checkReserveInvariant(curve(name), constants)).toEqual({ kind: 'holds' });
  });

  test.each(MIGRATED)('%s is recognised as migrated', (name) => {
    expect(checkReserveInvariant(curve(name), constants)).toEqual({ kind: 'migrated' });
  });
});

describe('checkReserveInvariant edge cases', () => {
  const base = {
    virtualTokenReserves: 279_900_000_000_000n,
    virtualQuoteReserves: 115_005_359_056n,
    realTokenReserves: 0n,
    realQuoteReserves: 85_005_359_056n,
    complete: true,
  };

  test('a completed curve awaiting migration still holds the gap', () => {
    expect(checkReserveInvariant(base, constants)).toEqual({ kind: 'holds' });
  });

  test('zeroed reserves on a curve that is not complete are a violation, not a migration', () => {
    const zeroed = {
      virtualTokenReserves: 0n,
      virtualQuoteReserves: 0n,
      realTokenReserves: 0n,
      realQuoteReserves: 0n,
      complete: false,
    };

    expect(checkReserveInvariant(zeroed, constants)).toEqual({
      kind: 'violated',
      expectedGap: 279_900_000_000_000n,
      observedGap: 0n,
    });
  });

  test.each([
    'virtualTokenReserves',
    'virtualQuoteReserves',
    'realTokenReserves',
    'realQuoteReserves',
  ] as const)('a complete curve with every reserve zeroed except %s is not migrated', (kept) => {
    const almost = {
      virtualTokenReserves: 0n,
      virtualQuoteReserves: 0n,
      realTokenReserves: 0n,
      realQuoteReserves: 0n,
      complete: true,
      [kept]: 1n,
    };

    expect(checkReserveInvariant(almost, constants).kind).toBe('violated');
  });

  test('a gap off by one raw unit is a violation and reports what was seen', () => {
    const off = { ...base, complete: false, virtualTokenReserves: 279_900_000_000_001n };

    expect(checkReserveInvariant(off, constants)).toEqual({
      kind: 'violated',
      expectedGap: 279_900_000_000_000n,
      observedGap: 279_900_000_000_001n,
    });
  });
});

describe('checkQuoteInvariant', () => {
  test.each([
    'standard_untraded',
    'standard_traded',
  ])('%s keeps exactly the launch SOL gap between virtual and real quote', (name) => {
    expect(checkQuoteInvariant(curve(name), constants)).toEqual({ kind: 'holds' });
  });

  test.each(['mayhem_live', 'non_sol_quote_live', ...MIGRATED])('%s is not checked', (name) => {
    expect(checkQuoteInvariant(curve(name), constants)).toEqual({ kind: 'not_applicable' });
  });

  test('a standard curve one lamport off is a violation and reports what was seen', () => {
    const state = curve('standard_traded');
    const off = { ...state, virtualQuoteReserves: state.virtualQuoteReserves + 1n };

    expect(checkQuoteInvariant(off, constants)).toEqual({
      kind: 'violated',
      expectedGap: 30_000_000_000n,
      observedGap: 30_000_000_001n,
    });
  });

  test('a standard curve quoted in wrapped SOL is checked like one quoted in native SOL', () => {
    const state = curve('standard_traded');
    const wrapped = { ...state, quoteMint: 'So11111111111111111111111111111111111111112' };

    expect(checkQuoteInvariant(wrapped, constants)).toEqual({ kind: 'holds' });
  });
});
