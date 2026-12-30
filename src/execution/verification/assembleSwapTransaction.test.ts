import { getAddressDecoder, getCompiledTransactionMessageDecoder } from '@solana/kit';
import { describe, expect, test } from 'vitest';
import { COMPUTE_BUDGET_PROGRAM } from '../../shared/solanaPrograms.js';
import {
  type AssembleSwapInput,
  assembleSwapTransaction,
  MAX_COMPUTE_UNIT_LIMIT,
} from './assembleSwapTransaction.js';
import {
  assemblyInputOf,
  exchangeOf,
  loadSimulation,
  RECORDED,
  type RecordedName,
  readAddressesOf,
  STRANGER,
  simulationOf,
} from './simulationFixture.testkit.js';
import type { VerifiedSwap } from './verifySwapInstructions.js';

const inputFor = (name: RecordedName): Promise<AssembleSwapInput> =>
  assemblyInputOf(loadSimulation(name));

const assembled = (input: AssembleSwapInput) => {
  const result = assembleSwapTransaction(input);
  if (result.kind === 'err') throw new Error(result.error);
  return result.value;
};

const refusal = (input: AssembleSwapInput): string => {
  const result = assembleSwapTransaction(input);
  return result.kind === 'err' ? result.error : 'assembled';
};

// A swap the checker would not have made, for the cases its checks rule out.
const altered = (swap: VerifiedSwap, fields: Partial<VerifiedSwap>): VerifiedSwap =>
  ({ ...swap, ...fields }) as VerifiedSwap;

describe('assembleSwapTransaction on recorded swaps', () => {
  // The recordings were made with this code, so this holds it to bytes mainnet has already run.
  test.each(RECORDED)('%s: the bytes are still the ones mainnet ran', async (name) => {
    const recorded = loadSimulation(name);
    const simulated = exchangeOf(recorded, 'simulateTransaction').request.params[0];
    expect(assembled(await inputFor(name)).wireTransaction).toBe(simulated);
  });

  test.each(RECORDED)('%s: the fee is the one the node charged', async (name) => {
    const { fee, preBalances, postBalances } = simulationOf(loadSimulation(name));
    expect(assembled(await inputFor(name)).fee).toBe(BigInt(fee ?? -1));
    // A failed transaction still pays its fee, and nothing else moves the payer's balance then.
    if (name === 'sol-usdc-frozen') {
      expect((preBalances?.[0] ?? 0) - (postBalances?.[0] ?? 0)).toBe(fee);
    }
  });

  test.each(RECORDED)('%s: the accounts are numbered as the node numbers them', async (name) => {
    const recorded = loadSimulation(name);
    const { loadedAddresses, preBalances } = simulationOf(recorded);
    const result = assembled(await inputFor(name));
    expect(result.loadedWritable).toEqual(loadedAddresses?.writable);
    expect(result.loadedReadonly).toEqual(loadedAddresses?.readonly);
    expect(result.accountKeys).toHaveLength(preBalances?.length ?? -1);
    expect(result.accountKeys.slice(-result.loadedReadonly.length)).toEqual(result.loadedReadonly);
    expect(result.accountKeys[0]).toBe(recorded.wallet);
    expect(new Set(result.accountKeys).size).toBe(result.accountKeys.length);
  });

  test.each(
    RECORDED,
  )('%s: what it can change is the wallet and every account an instruction marks writable', async (name) => {
    const input = await inputFor(name);
    const marked = new Set([input.swap.wallet]);
    for (const instruction of input.swap.instructions) {
      for (const account of instruction.accounts) {
        if (account.isWritable) marked.add(account.pubkey);
      }
    }
    const { writableAccounts } = assembled(input);
    expect(new Set(writableAccounts)).toEqual(marked);
    expect(writableAccounts).toHaveLength(marked.size);
    expect(writableAccounts).toEqual(readAddressesOf(loadSimulation(name)));
  });
});

describe('assembleSwapTransaction', () => {
  test('the wallet pays, the blockhash is the one given, and the unit limit comes first', async () => {
    const input = { ...(await inputFor('usdc-btc')), computeUnitLimit: 0x0102_0304 % 1_400_000 };
    const result = assembled(input);
    const message = getCompiledTransactionMessageDecoder().decode(result.messageBytes);
    if (message.version !== 0) throw new Error(`a version-${message.version} message`);
    expect(message.staticAccounts[0]).toBe(input.swap.wallet);
    expect(message.header.numSignerAccounts).toBe(1);
    expect(message.lifetimeToken).toBe(input.blockhash);

    const [first, ...rest] = message.instructions;
    expect(result.accountKeys[first?.programAddressIndex ?? -1]).toBe(COMPUTE_BUDGET_PROGRAM);
    const expected = new Uint8Array(5);
    expected[0] = 2;
    new DataView(expected.buffer).setUint32(1, input.computeUnitLimit, true);
    expect(new Uint8Array(first?.data ?? [])).toEqual(expected);
    expect(first?.accountIndices ?? []).toEqual([]);

    // Then the checked instructions, each with its own program, accounts and data, in order.
    expect(rest).toHaveLength(input.swap.instructions.length);
    for (const [index, instruction] of input.swap.instructions.entries()) {
      const compiled = rest[index];
      expect(result.accountKeys[compiled?.programAddressIndex ?? -1]).toBe(instruction.programId);
      expect((compiled?.accountIndices ?? []).map((at) => result.accountKeys[at])).toEqual(
        instruction.accounts.map((account) => account.pubkey),
      );
      expect(new Uint8Array(compiled?.data ?? [])).toEqual(instruction.data);
    }
  });

  test('the transaction is the message behind one empty signature', async () => {
    const result = assembled(await inputFor('usdc-sol'));
    const wire = new Uint8Array(Buffer.from(result.wireTransaction, 'base64'));
    expect(wire[0]).toBe(1);
    expect(wire.subarray(1, 65)).toEqual(new Uint8Array(64));
    expect(wire.subarray(65)).toEqual(result.messageBytes);
    expect(wire.length).toBeLessThanOrEqual(1232);
  });

  test('the fee is the signature and the bid on every unit asked for, rounded up', async () => {
    const input = await inputFor('usdc-sol');
    const feeAt = (computeUnitPrice: bigint, computeUnitLimit: number): bigint =>
      assembled({ ...input, swap: altered(input.swap, { computeUnitPrice }), computeUnitLimit })
        .fee;
    expect(feeAt(0n, 1_400_000)).toBe(5_000n);
    // 4,737 x 1.4 is 6,631.8, and a part of a lamport is charged as a whole one.
    expect(feeAt(4_737n, 1_400_000)).toBe(11_632n);
    expect(feeAt(1n, 1)).toBe(5_001n);
    expect(feeAt(1_000_000n, 3)).toBe(5_003n);
    expect(feeAt(200_000n, 1_400_000)).toBe(285_000n);
  });

  test('the same input gives the same bytes, and another limit gives other bytes', async () => {
    const input = await inputFor('btc-eth');
    const once = assembled(input);
    expect(assembled(input).wireTransaction).toBe(once.wireTransaction);
    const tighter = assembled({ ...input, computeUnitLimit: 250_000 });
    expect(tighter.wireTransaction).not.toBe(once.wireTransaction);
    expect(tighter.writableAccounts).toEqual(once.writableAccounts);
  });

  test.each([1, MAX_COMPUTE_UNIT_LIMIT])('a unit limit of %d is accepted', async (limit) => {
    expect(refusal({ ...(await inputFor('usdc-sol')), computeUnitLimit: limit })).toBe('assembled');
  });

  test.each([
    0,
    -1,
    MAX_COMPUTE_UNIT_LIMIT + 1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ])('a unit limit of %d is refused', async (limit) => {
    expect(refusal({ ...(await inputFor('usdc-sol')), computeUnitLimit: limit })).toBe(
      'the compute unit limit must be between 1 and 1400000',
    );
  });

  test('a lookup table that was not read is refused', async () => {
    const input = await inputFor('usdc-sol');
    const [missing] = input.swap.lookupTableAddresses;
    const lookupTables = new Map(input.lookupTables);
    lookupTables.delete(missing ?? '');
    expect(refusal({ ...input, lookupTables })).toBe(`lookup table ${missing} was not read`);
  });

  test('a swap that does not fit in a transaction is refused', async () => {
    const input = await inputFor('btc-eth');
    const empty = new Map(input.swap.lookupTableAddresses.map((table) => [table, []]));
    expect(refusal({ ...input, lookupTables: empty })).toMatch(
      /^the transaction is \d{4} bytes, more than the 1232 a transaction may be$/,
    );
  });

  test('a transaction of exactly 1232 bytes is assembled, and one byte more is refused', async () => {
    const input = await inputFor('usdc-sol');
    const padded = (extra: number): AssembleSwapInput => {
      const instructions = input.swap.instructions.map((instruction, index, all) =>
        index === all.length - 1
          ? { ...instruction, data: new Uint8Array(instruction.data.length + extra) }
          : instruction,
      );
      return { ...input, swap: altered(input.swap, { instructions }) };
    };
    const sizeOf = (extra: number): number =>
      Buffer.from(assembled(padded(extra)).wireTransaction, 'base64').length;
    // The length of an instruction's data takes a second byte once it passes 127, so the last
    // steps are found by trying, and there are never more than a few.
    let extra = 1232 - sizeOf(0) - 2;
    for (let tries = 0; tries < 4 && refusal(padded(extra + 1)) === 'assembled'; tries += 1) {
      extra += 1;
    }
    expect(sizeOf(extra)).toBe(1232);
    expect(refusal(padded(extra + 1))).toBe(
      'the transaction is 1233 bytes, more than the 1232 a transaction may be',
    );
  });

  test('a blockhash that is not one is refused', async () => {
    const input = await inputFor('usdc-sol');
    expect(refusal({ ...input, blockhash: 'not-a-blockhash' })).toMatch(
      /^the transaction could not be put together: /,
    );
  });

  test('a swap that needs a second signature is refused', async () => {
    const input = await inputFor('usdc-sol');
    const [first, ...others] = input.swap.instructions;
    if (first === undefined) throw new Error('the recording has no instructions');
    const signedByStranger = {
      ...first,
      accounts: [...first.accounts, { pubkey: STRANGER, isSigner: true, isWritable: false }],
    };
    const swap = altered(input.swap, { instructions: [signedByStranger, ...others] });
    expect(refusal({ ...input, swap })).toBe(
      'the transaction needs a signature from an account that is not the wallet',
    );
  });

  test('a swap that names more than 64 accounts is refused, so one read always covers them', async () => {
    // The node reads at most 100 accounts in one request.
    const input = await inputFor('usdc-sol');
    const [first, ...others] = input.swap.instructions;
    const table = input.swap.lookupTableAddresses[0];
    if (first === undefined || table === undefined) throw new Error('the recording is unusable');
    const decoder = getAddressDecoder();
    const many = Array.from({ length: 70 }, (_unused, index) =>
      decoder.decode(new Uint8Array(32).fill(9).fill(index, 0, 1)),
    );
    const extra = many.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true }));
    const swap = altered(input.swap, {
      lookupTableAddresses: [table],
      instructions: [{ ...first, accounts: [...first.accounts, ...extra] }, ...others],
    });
    expect(refusal({ ...input, swap, lookupTables: new Map([[table, many]]) })).toMatch(
      /^the transaction could not be put together: .*maximum allowed is 64/,
    );
  });

  test('an account marked writable is counted among what can change, and a read-only one is not', async () => {
    const input = await inputFor('usdc-sol');
    const marked = (isWritable: boolean) => {
      const [first, ...others] = input.swap.instructions;
      if (first === undefined) throw new Error('the recording has no instructions');
      const extra = { pubkey: STRANGER, isSigner: false, isWritable };
      return altered(input.swap, {
        instructions: [{ ...first, accounts: [...first.accounts, extra] }, ...others],
      });
    };
    expect(assembled({ ...input, swap: marked(true) }).writableAccounts).toContain(STRANGER);
    const readOnly = assembled({ ...input, swap: marked(false) });
    expect(readOnly.writableAccounts).not.toContain(STRANGER);
    expect(readOnly.accountKeys).toContain(STRANGER);
  });
});
