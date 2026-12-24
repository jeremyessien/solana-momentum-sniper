import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getBase58Encoder } from '@solana/kit';
import { describe, expect, test } from 'vitest';
import { PUMP_FUN_PROGRAM_ID } from '../shared/launchpadPrograms.js';
import {
  BLOCKS_AHEAD,
  BLOCKS_BEHIND,
  blockOf,
  creationBlockSubscription,
  watchedBlocks,
} from './creationBlocks.js';
import { type CURVE_SLICE, decodeCurveAccount } from './curveAccount.js';

type Memcmp = { readonly memcmp: { readonly offset: number; readonly bytes: string } };
type Config = {
  readonly encoding: string;
  readonly commitment: string;
  readonly dataSlice: typeof CURVE_SLICE;
  readonly filters: readonly Memcmp[];
};

const configOf = (block: bigint): Config => creationBlockSubscription(block)[1] as Config;
const base58 = getBase58Encoder();

// What a memcmp filter does on the server: compare the given bytes at the offset.
const matches = (data: Uint8Array, filters: readonly Memcmp[]): boolean =>
  filters.every(({ memcmp }) => {
    const bytes = base58.encode(memcmp.bytes);
    return bytes.every((byte, index) => data[memcmp.offset + index] === byte);
  });

const fixtures = JSON.parse(
  readFileSync(
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../tests/fixtures/bonding-curve-accounts.json',
    ),
    'utf-8',
  ),
) as readonly { readonly name: string; readonly dataBase64: string }[];

describe('blocks', () => {
  test('a block is 256 slots', () => {
    expect(blockOf(0n)).toBe(0n);
    expect(blockOf(255n)).toBe(0n);
    expect(blockOf(256n)).toBe(1n);
    expect(blockOf(485_416_057n)).toBe(1_896_156n);
  });

  test('the watched blocks run from BLOCKS_BEHIND behind the current one to BLOCKS_AHEAD ahead', () => {
    const blocks = watchedBlocks(485_416_057n);
    expect(blocks).toHaveLength(Number(BLOCKS_BEHIND + BLOCKS_AHEAD + 1n));
    expect(blocks[0]).toBe(1_896_156n - BLOCKS_BEHIND);
    expect(blocks.at(-1)).toBe(1_896_156n + BLOCKS_AHEAD);
    expect(watchedBlocks(300n)).toEqual([0n, 1n, 2n, 3n]);
  });
});

describe('creationBlockSubscription', () => {
  test('asks the Pump program for a zstd slice ending at the creation slot', () => {
    const [program, config] = creationBlockSubscription(5n) as [string, Config];
    expect(program).toBe(PUMP_FUN_PROGRAM_ID);
    expect(config.encoding).toBe('base64+zstd');
    expect(config.commitment).toBe('confirmed');
    expect(config.dataSlice).toEqual({ offset: 8, length: 166 });
    expect(config.filters).toHaveLength(4);
  });

  test('matches standard curves created in its block and nothing else', () => {
    for (const { name, dataBase64 } of fixtures) {
      const data = new Uint8Array(Buffer.from(dataBase64, 'base64'));
      const account = decodeCurveAccount(data);
      if (account.kind === 'err') throw new Error(name);
      const block = blockOf(account.value.creationSlot);
      const standard = name.startsWith('standard');
      expect(matches(data, configOf(block).filters)).toBe(standard);
      expect(matches(data, configOf(block + 1n).filters)).toBe(false);
      expect(matches(data, configOf(block - 1n).filters)).toBe(false);
    }
  });

  test('every slot of a block matches it, and the slots either side do not', () => {
    const block = 1_896_156n;
    const curve = new Uint8Array(206);
    const base = new Uint8Array(Buffer.from(fixtures[2]?.dataBase64 ?? '', 'base64'));
    curve.set(base);
    const view = new DataView(curve.buffer);
    const { filters } = configOf(block);
    for (const slot of [block * 256n, block * 256n + 255n]) {
      view.setBigUint64(166, slot, true);
      expect(matches(curve, filters)).toBe(true);
    }
    for (const slot of [block * 256n - 1n, block * 256n + 256n]) {
      view.setBigUint64(166, slot, true);
      expect(matches(curve, filters)).toBe(false);
    }
  });
});
