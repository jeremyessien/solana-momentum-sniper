import { describe, expect, test } from 'vitest';
import type { ChainAccount } from '../../infrastructure/solana/swapSimulationRpc.js';
import { ADDRESS_LOOKUP_TABLE_PROGRAM, TOKEN_PROGRAM } from '../../shared/solanaPrograms.js';
import { decodeLookupTable, decodeTokenAccount } from './chainAccounts.js';
import {
  loadSimulation,
  never,
  RECORDED,
  readAddressesOf,
  replaying,
  STRANGER,
  simulationOf,
  tokenData,
} from './simulationFixture.testkit.js';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WALLET = '2SGBHU73wogxaVfXdvWQ3KSBFwGNiFann5kfZsMh5v9K';

describe('decodeTokenAccount', () => {
  // Pool accounts move between the read and the simulation, so the wallet's own accounts are the
  // ones the two can be held against each other for.
  test.each(
    RECORDED,
  )("reads the wallet's token accounts as the node reports them for %s", async (name) => {
    const recorded = loadSimulation(name);
    const reported = simulationOf(recorded).preTokenBalances ?? [];
    const reads = recorded.rpc.filter((each) => each.request.method === 'getMultipleAccounts');
    const { rpc } = replaying(reads.slice(-1));
    const read = await rpc.readAccounts(readAddressesOf(recorded), { firstBytes: 165 }, never);
    if (read.kind === 'err') throw new Error(read.error.kind);
    const owned = read.value.accounts
      .filter((account) => account !== null && account.owner === TOKEN_PROGRAM)
      .map((account) => decodeTokenAccount(account?.data ?? new Uint8Array(0)))
      .filter((state) => state?.owner === recorded.wallet);
    expect(owned.length).toBeGreaterThanOrEqual(1);
    for (const state of owned) {
      expect(
        reported.some(
          (entry) =>
            entry.mint === state?.mint &&
            entry.owner === state.owner &&
            entry.uiTokenAmount.amount === state.amount.toString(),
        ),
      ).toBe(true);
    }
  });

  test('reads every field from its place', () => {
    const data = tokenData({
      mint: USDC,
      owner: WALLET,
      amount: 0xfedc_ba98_7654_3210n,
      delegate: STRANGER,
      state: 2,
      closeAuthority: TOKEN_PROGRAM,
    });
    expect(decodeTokenAccount(data)).toEqual({
      mint: USDC,
      owner: WALLET,
      amount: 0xfedc_ba98_7654_3210n,
      delegate: STRANGER,
      state: 2,
      closeAuthority: TOKEN_PROGRAM,
    });
  });

  test('an account with nobody else attached reads as such', () => {
    const state = decodeTokenAccount(tokenData({ mint: USDC, owner: WALLET, amount: 7n }));
    expect(state).toEqual({
      mint: USDC,
      owner: WALLET,
      amount: 7n,
      delegate: null,
      state: 1,
      closeAuthority: null,
    });
  });

  test('a marker it does not know counts as somebody, never as nobody', () => {
    const data = tokenData({ mint: USDC, owner: WALLET });
    new DataView(data.buffer).setUint32(72, 2, true);
    new DataView(data.buffer).setUint32(129, 0x0100, true);
    const state = decodeTokenAccount(data);
    expect(state?.delegate).not.toBeNull();
    expect(state?.closeAuthority).not.toBeNull();
  });

  test('reads from a view that starts partway into a larger buffer', () => {
    const backing = new Uint8Array(400);
    backing.set(tokenData({ mint: USDC, owner: WALLET, amount: 9n, delegate: STRANGER }), 100);
    const state = decodeTokenAccount(backing.subarray(100, 265));
    expect(state).toMatchObject({ mint: USDC, owner: WALLET, amount: 9n, delegate: STRANGER });
  });

  test('longer data, as a Token-2022 account has, is read from its first 165 bytes', () => {
    const data = new Uint8Array(300);
    data.set(tokenData({ mint: USDC, owner: WALLET, amount: 3n }));
    expect(decodeTokenAccount(data)?.owner).toBe(WALLET);
  });

  test('data shorter than a token account is not one', () => {
    expect(decodeTokenAccount(tokenData({ owner: WALLET }).subarray(0, 164))).toBeUndefined();
    expect(decodeTokenAccount(new Uint8Array(0))).toBeUndefined();
  });
});

const NEVER = 0xffff_ffff_ffff_ffffn;

const table = (
  addresses: readonly string[],
  fields: { kind?: number; deactivation?: bigint; lastExtended?: bigint; start?: number } = {},
  extraBytes = 0,
): ChainAccount => {
  const entries = addresses.map((address) => tokenData({ mint: address }).subarray(0, 32));
  const data = new Uint8Array(56 + 32 * entries.length + extraBytes);
  const view = new DataView(data.buffer);
  view.setUint32(0, fields.kind ?? 1, true);
  view.setBigUint64(4, fields.deactivation ?? NEVER, true);
  view.setBigUint64(12, fields.lastExtended ?? 100n, true);
  view.setUint8(20, fields.start ?? 0);
  entries.forEach((entry, index) => {
    data.set(entry, 56 + 32 * index);
  });
  return { lamports: 1_000_000n, owner: ADDRESS_LOOKUP_TABLE_PROGRAM, space: data.length, data };
};

const refusal = (account: ChainAccount | null, slot = 200n): string => {
  const decoded = decodeLookupTable(account, slot);
  return decoded.kind === 'err' ? decoded.error : 'accepted';
};

describe('decodeLookupTable', () => {
  const THREE = [USDC, WALLET, STRANGER];

  test('gives the addresses in the table, in its own order', () => {
    expect(decodeLookupTable(table(THREE), 200n)).toEqual({ kind: 'ok', value: THREE });
    expect(decodeLookupTable(table([]), 200n)).toEqual({ kind: 'ok', value: [] });
  });

  test('a table of 256 addresses is whole, and one more is not a table', () => {
    const full = decodeLookupTable(table(Array.from({ length: 256 }, () => USDC)), 200n);
    expect(full.kind === 'ok' && full.value.length).toBe(256);
    expect(refusal(table(Array.from({ length: 257 }, () => USDC)))).toBe(
      'is not in the form of a lookup table',
    );
  });

  test('addresses added in the slot it was read at cannot be loaded yet', () => {
    const extended = table(THREE, { lastExtended: 200n, start: 2 });
    expect(decodeLookupTable(extended, 200n)).toEqual({ kind: 'ok', value: [USDC, WALLET] });
    expect(decodeLookupTable(extended, 199n)).toEqual({ kind: 'ok', value: [USDC, WALLET] });
    expect(decodeLookupTable(extended, 201n)).toEqual({ kind: 'ok', value: THREE });
  });

  test('a start index past the end of the table gives no more than the table holds', () => {
    const extended = table(THREE, { lastExtended: 200n, start: 9 });
    expect(decodeLookupTable(extended, 200n)).toEqual({ kind: 'ok', value: THREE });
  });

  test.each([
    ['a table that is not there', null, 'does not exist'],
    ['a closed table', { ...table(THREE), lamports: 0n }, 'does not exist'],
    [
      'an account of another program',
      { ...table(THREE), owner: TOKEN_PROGRAM },
      'is not a lookup table',
    ],
    ['a table read only in part', { ...table(THREE), space: 56 + 32 * 4 }, 'was not read whole'],
    ['a table that is being closed', table(THREE, { deactivation: 150n }), 'is being closed'],
    ['a table closing at slot zero', table(THREE, { deactivation: 0n }), 'is being closed'],
    [
      'another kind of account of that program',
      table(THREE, { kind: 0 }),
      'is not in the form of a lookup table',
    ],
    [
      'a kind this code does not know',
      table(THREE, { kind: 2 }),
      'is not in the form of a lookup table',
    ],
    [
      'a length that is not whole addresses',
      table(THREE, {}, 5),
      'is not in the form of a lookup table',
    ],
  ])('%s is refused', (_name, account, reason) => {
    expect(refusal(account)).toBe(reason);
  });

  test('data too short to hold the header is refused', () => {
    const short = new Uint8Array(24);
    expect(
      refusal({ lamports: 1n, owner: ADDRESS_LOOKUP_TABLE_PROGRAM, space: 24, data: short }),
    ).toBe('is not in the form of a lookup table');
  });
});
