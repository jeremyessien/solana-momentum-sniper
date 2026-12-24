import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { LaunchConstants } from '../shared/launchConstants.js';
import {
  checkLaunchConstants,
  decodePumpGlobal,
  PUMP_GLOBAL_ADDRESS,
  VALIDATED_LAUNCH_CONSTANTS,
} from './decodePumpGlobal.js';

const fixture = JSON.parse(
  readFileSync(
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../tests/fixtures/pump-global-account.json',
    ),
    'utf-8',
  ),
) as { readonly address: string; readonly dataBase64: string };

const realGlobal = (): Uint8Array => new Uint8Array(Buffer.from(fixture.dataBase64, 'base64'));

const withByte = (data: Uint8Array, offset: number, value: number): Uint8Array => {
  const copy = data.slice();
  copy[offset] = value;
  return copy;
};

const withU64 = (data: Uint8Array, offset: number, value: bigint): Uint8Array => {
  const copy = data.slice();
  new DataView(copy.buffer).setBigUint64(offset, value, true);
  return copy;
};

describe('decodePumpGlobal on the real mainnet Global account', () => {
  test('the fixture is the Global account and is the full 1104-byte layout', () => {
    expect(fixture.address).toBe(PUMP_GLOBAL_ADDRESS);
    expect(realGlobal().length).toBe(1104);
  });

  test('decodes to exactly the validated launch constants', () => {
    const result = decodePumpGlobal(realGlobal());

    expect(result).toEqual({ kind: 'ok', value: VALIDATED_LAUNCH_CONSTANTS });
  });

  test('passes the startup check', () => {
    const decoded = decodePumpGlobal(realGlobal());
    if (decoded.kind === 'err') throw new Error('decode failed');

    expect(checkLaunchConstants(decoded.value).kind).toBe('ok');
  });

  test('reads only the leading 105 bytes it needs', () => {
    expect(decodePumpGlobal(realGlobal().subarray(0, 105))).toEqual({
      kind: 'ok',
      value: VALIDATED_LAUNCH_CONSTANTS,
    });
  });
});

describe('decodePumpGlobal refuses bad input', () => {
  test('an account shorter than the last field it reads', () => {
    expect(decodePumpGlobal(realGlobal().subarray(0, 104))).toEqual({
      kind: 'err',
      error: { kind: 'too_short', length: 104 },
    });
  });

  test.each([
    0, 1, 2, 3, 4, 5, 6, 7,
  ])('a different account type (discriminator byte %i)', (index) => {
    const data = realGlobal();
    expect(decodePumpGlobal(withByte(data, index, (data[index] ?? 0) ^ 0xff))).toEqual({
      kind: 'err',
      error: { kind: 'wrong_discriminator' },
    });
  });

  test.each([0, 2])('an initialized byte of %i', (value) => {
    expect(decodePumpGlobal(withByte(realGlobal(), 8, value))).toEqual({
      kind: 'err',
      error: { kind: 'not_initialized', value },
    });
  });

  test('zero initial real token reserves, which would make progress divide by zero', () => {
    expect(decodePumpGlobal(withU64(realGlobal(), 89, 0n))).toEqual({
      kind: 'err',
      error: { kind: 'zero_initial_real_token_reserves' },
    });
  });

  test('each constant is read from its own offset', () => {
    const shifted = withU64(
      withU64(withU64(withU64(realGlobal(), 73, 1n), 81, 2n), 89, 3n),
      97,
      4n,
    );

    expect(decodePumpGlobal(shifted)).toEqual({
      kind: 'ok',
      value: {
        initialVirtualTokenReserves: 1n,
        initialVirtualSolReserves: 2n,
        initialRealTokenReserves: 3n,
        tokenTotalSupply: 4n,
      },
    });
  });
});

describe('checkLaunchConstants', () => {
  test('lists every constant that changed, with both values', () => {
    const changed: LaunchConstants = {
      ...VALIDATED_LAUNCH_CONSTANTS,
      initialRealTokenReserves: 800_000_000_000_000n,
      tokenTotalSupply: 2_000_000_000_000_000n,
    };

    expect(checkLaunchConstants(changed)).toEqual({
      kind: 'err',
      error: {
        kind: 'launch_constants_changed',
        fields: [
          {
            field: 'initialRealTokenReserves',
            expected: 793_100_000_000_000n,
            actual: 800_000_000_000_000n,
          },
          {
            field: 'tokenTotalSupply',
            expected: 1_000_000_000_000_000n,
            actual: 2_000_000_000_000_000n,
          },
        ],
      },
    });
  });

  test.each([
    'initialVirtualTokenReserves',
    'initialVirtualSolReserves',
    'initialRealTokenReserves',
    'tokenTotalSupply',
  ] as const)('a change in %s alone is refused and named', (field) => {
    const changed = {
      ...VALIDATED_LAUNCH_CONSTANTS,
      [field]: VALIDATED_LAUNCH_CONSTANTS[field] + 1n,
    };

    expect(checkLaunchConstants(changed)).toEqual({
      kind: 'err',
      error: {
        kind: 'launch_constants_changed',
        fields: [
          {
            field,
            expected: VALIDATED_LAUNCH_CONSTANTS[field],
            actual: VALIDATED_LAUNCH_CONSTANTS[field] + 1n,
          },
        ],
      },
    });
  });
});
