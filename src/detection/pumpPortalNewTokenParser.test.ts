import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { parsePumpPortalNewToken } from './pumpPortalNewTokenParser.js';

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../tests/fixtures',
);

const samples = JSON.parse(
  readFileSync(path.join(FIXTURES_DIR, 'pumpportal-newtoken-samples.json'), 'utf-8'),
) as readonly unknown[];

const CONFIRMATION = 0;
const PUMP_CREATES = [1, 2, 3, 4];
const BONK_CREATE = 5;

const validCreate = {
  txType: 'create',
  pool: 'pump',
  mint: '3dNTei6DqmoA97JkFqkTtbKDbLFwvpwUFJY8U9X4pump',
  traderPublicKey: '3VF7CW2JqRU79yq3WCHdGY67BA6x3UtBxzrTPE1cdTqk',
};

describe('parsePumpPortalNewToken', () => {
  test('maps a real Pump.fun create to its mint, creator and Mayhem flag', () => {
    expect(parsePumpPortalNewToken(samples[1])).toEqual({
      mint: '3dNTei6DqmoA97JkFqkTtbKDbLFwvpwUFJY8U9X4pump',
      creatorWallet: '3VF7CW2JqRU79yq3WCHdGY67BA6x3UtBxzrTPE1cdTqk',
      isMayhemMode: false,
    });
    expect(parsePumpPortalNewToken(samples[2])).toMatchObject({ isMayhemMode: true });
  });

  test('a create without a usable Mayhem flag is still a launch, with the flag left out', () => {
    expect(parsePumpPortalNewToken(validCreate)).toEqual({
      mint: validCreate.mint,
      creatorWallet: validCreate.traderPublicKey,
    });
    expect(parsePumpPortalNewToken({ ...validCreate, is_mayhem_mode: 'yes' })).toEqual({
      mint: validCreate.mint,
      creatorWallet: validCreate.traderPublicKey,
    });
  });

  test.each(PUMP_CREATES)('accepts the real Pump.fun create at index %i', (index) => {
    expect(parsePumpPortalNewToken(samples[index])).not.toBeNull();
  });

  test('rejects a non-Pump.fun (bonk) launch', () => {
    expect(parsePumpPortalNewToken(samples[BONK_CREATE])).toBeNull();
  });

  test('rejects the subscription confirmation frame', () => {
    expect(parsePumpPortalNewToken(samples[CONFIRMATION])).toBeNull();
  });

  test('rejects a frame missing its mint', () => {
    const { mint: _omitted, ...withoutMint } = validCreate;

    expect(parsePumpPortalNewToken(withoutMint)).toBeNull();
  });

  test('rejects a mint that is not a Solana address', () => {
    expect(parsePumpPortalNewToken({ ...validCreate, mint: 'x' })).toBeNull();
  });

  test('rejects a creator that is not a Solana address', () => {
    expect(
      parsePumpPortalNewToken({ ...validCreate, traderPublicKey: 'not-an-address' }),
    ).toBeNull();
  });

  test('rejects values that are not objects', () => {
    expect(parsePumpPortalNewToken(null)).toBeNull();
    expect(parsePumpPortalNewToken(42)).toBeNull();
  });
});
