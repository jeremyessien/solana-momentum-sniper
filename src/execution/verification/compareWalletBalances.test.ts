import { beforeAll, describe, expect, test } from 'vitest';
import type { ChainAccount } from '../../infrastructure/solana/swapSimulationRpc.js';
import {
  SYSTEM_PROGRAM,
  TOKEN_2022_PROGRAM,
  WRAPPED_SOL_MINT,
} from '../../shared/solanaPrograms.js';
import {
  type AccountChange,
  compareWalletBalances,
  type WalletChanges,
} from './compareWalletBalances.js';
import {
  loadSimulation,
  STRANGER,
  type TokenFields,
  tokenAccount,
  verifiedSwapOf,
} from './simulationFixture.testkit.js';
import type { VerifiedSwap } from './verifySwapInstructions.js';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const CBBTC = 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij';
const WETH = '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs';
const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const FEE = 7_000n;
const RENT = 754_475n;
const OLD_RENT = 2_039_280n;
const START = 1_000_000_000n;

const system = (lamports: bigint): ChainAccount => ({
  lamports,
  owner: SYSTEM_PROGRAM,
  space: 0,
  data: new Uint8Array(0),
});
// How the node reports an account the transaction closed.
const CLOSED = system(0n);

// Real checked swaps from the recordings: a token for a token, SOL sold, SOL bought, and a route
// through other tokens.
let tokens: VerifiedSwap;
let sellsSol: VerifiedSwap;
let buysSol: VerifiedSwap;
let viaOthers: VerifiedSwap;
beforeAll(async () => {
  tokens = await verifiedSwapOf(loadSimulation('usdc-btc'));
  sellsSol = await verifiedSwapOf(loadSimulation('sol-usdc'));
  buysSol = await verifiedSwapOf(loadSimulation('usdc-sol'));
  viaOthers = await verifiedSwapOf(loadSimulation('sol-usdc-wrapped'));
});

// A token account of the swap's own wallet, for the token given.
const held =
  (swap: VerifiedSwap, mint: string) =>
  (amount: bigint, fields: TokenFields = {}, lamports = OLD_RENT): ChainAccount =>
    tokenAccount({ mint, owner: swap.wallet, amount, ...fields }, lamports);

const changesOf = (
  swap: VerifiedSwap,
  wallet: AccountChange,
  byMint: Readonly<Record<string, AccountChange>>,
): WalletChanges => ({
  swap,
  fee: FEE,
  tokenAccountRent: RENT,
  wallet,
  tokenAccounts: swap.walletTokenAccounts.map(
    ({ mint }) => byMint[mint] ?? { before: null, after: null },
  ),
});

const judged = (changes: WalletChanges): unknown => {
  const result = compareWalletBalances(changes);
  return result.kind === 'ok' ? result.value : result.error.map(({ reason }) => reason);
};

const wheres = (changes: WalletChanges): readonly string[] => {
  const result = compareWalletBalances(changes);
  return result.kind === 'ok' ? [] : result.error.map(({ where }) => where);
};

describe('a token sold for a token', () => {
  // Exactly what the order allows: the whole amount sold, the floor received into a new account
  // the wallet pays rent for, and the fee.
  const exact = (
    edit: {
      wallet?: Partial<AccountChange>;
      usdc?: Partial<AccountChange>;
      btc?: Partial<AccountChange>;
      wsol?: Partial<AccountChange>;
    } = {},
  ): WalletChanges => {
    const usdc = held(tokens, USDC);
    const btc = held(tokens, CBBTC);
    return changesOf(
      tokens,
      { before: system(START), after: system(START - FEE - RENT), ...edit.wallet },
      {
        [USDC]: { before: usdc(50_000_000n), after: usdc(39_000_000n), ...edit.usdc },
        [CBBTC]: {
          before: null,
          after: btc(tokens.enforcedMinimumOutput, {}, RENT),
          ...edit.btc,
        },
        [WRAPPED_SOL_MINT]: { before: null, after: CLOSED, ...edit.wsol },
      },
    );
  };

  test('the recorded swap names the accounts this suite expects', () => {
    expect(tokens.order.inputAmount).toBe(11_000_000n);
    expect(tokens.walletTokenAccounts.map(({ mint }) => mint)).toEqual([
      USDC,
      CBBTC,
      WRAPPED_SOL_MINT,
    ]);
  });

  test('exactly what the order allows is accepted, and reported', () => {
    expect(judged(exact())).toEqual({
      inputSpent: 11_000_000n,
      outputReceived: tokens.enforcedMinimumOutput,
      rentPaid: RENT,
    });
  });

  test('selling less than the order, or receiving more than the floor, is accepted', () => {
    const usdc = held(tokens, USDC);
    const btc = held(tokens, CBBTC);
    expect(
      judged(
        exact({
          usdc: { after: usdc(39_000_001n) },
          btc: { after: btc(tokens.enforcedMinimumOutput + 5n, {}, RENT) },
        }),
      ),
    ).toEqual({
      inputSpent: 10_999_999n,
      outputReceived: tokens.enforcedMinimumOutput + 5n,
      rentPaid: RENT,
    });
  });

  test('one unit more than the order sells is refused', () => {
    const changes = exact({ usdc: { after: held(tokens, USDC)(38_999_999n) } });
    expect(judged(changes)).toEqual(['falls by 11000001, more than the 11000000 the order sells']);
    expect(wheres(changes)).toEqual([`token account ${tokens.walletTokenAccounts[0]?.address}`]);
  });

  test('one unit under the floor is refused', () => {
    const floor = tokens.enforcedMinimumOutput;
    const changes = exact({ btc: { after: held(tokens, CBBTC)(floor - 1n, {}, RENT) } });
    expect(judged(changes)).toEqual([`rises by ${floor - 1n}, less than the floor of ${floor}`]);
  });

  test('the floor is counted from what the account already held', () => {
    const btc = held(tokens, CBBTC);
    const floor = tokens.enforcedMinimumOutput;
    const holding = (after: bigint) =>
      exact({
        wallet: { after: system(START - FEE) },
        btc: { before: btc(1_000n), after: btc(after) },
      });
    expect(judged(holding(1_000n + floor))).toEqual({
      inputSpent: 11_000_000n,
      outputReceived: floor,
      rentPaid: 0n,
    });
    expect(judged(holding(floor + 999n))).toEqual([
      `rises by ${floor - 1n}, less than the floor of ${floor}`,
    ]);
  });

  test('one lamport beyond the fee is refused', () => {
    const changes = exact({ wallet: { after: system(START - FEE - RENT - 1n) } });
    expect(judged(changes)).toEqual([
      'changes by -7001, when the least this order allows is -7000',
    ]);
    expect(wheres(changes)).toEqual(['SOL']);
  });

  test('rent that does not end up in an account of the wallet is refused', () => {
    // The wallet pays for an account, and the account it gets is not there afterwards.
    expect(judged(exact({ btc: { after: null } }))).toEqual([
      `rises by 0, less than the floor of ${tokens.enforcedMinimumOutput}`,
      `changes by ${-FEE - RENT}, when the least this order allows is -7000`,
    ]);
  });

  test('wrapped SOL the wallet already held may come back as plain SOL, and not go missing', () => {
    const wsol = held(tokens, WRAPPED_SOL_MINT);
    const wrapped = 3_000_000_000n;
    const unwrapping = (walletAfter: bigint) =>
      exact({
        wallet: { after: system(walletAfter) },
        wsol: { before: wsol(wrapped - OLD_RENT, {}, wrapped), after: CLOSED },
      });
    expect(judged(unwrapping(START - FEE - RENT + wrapped))).toEqual({
      inputSpent: 11_000_000n,
      outputReceived: tokens.enforcedMinimumOutput,
      rentPaid: RENT,
    });
    expect(judged(unwrapping(START - FEE - RENT + wrapped - 1n))).toEqual([
      'changes by -7001, when the least this order allows is -7000',
    ]);
    expect(judged(unwrapping(START - FEE - RENT))).toEqual([
      `changes by ${-FEE - wrapped}, when the least this order allows is -7000`,
    ]);
  });

  test("wrapped SOL left in its account still counts as the wallet's", () => {
    const wsol = held(tokens, WRAPPED_SOL_MINT);
    const staying = (after: bigint) =>
      exact({ wsol: { before: wsol(0n, {}, 5_000_000n), after: wsol(0n, {}, after) } });
    expect(judged(staying(5_000_000n))).toEqual({
      inputSpent: 11_000_000n,
      outputReceived: tokens.enforcedMinimumOutput,
      rentPaid: RENT,
    });
    expect(judged(staying(4_999_999n))).toEqual([
      'changes by -7001, when the least this order allows is -7000',
    ]);
  });

  // The total across the wallet's accounts would not notice SOL moved from the wallet into one of
  // its own token accounts, where it stays until that account is closed.
  test('SOL moved into a token account the wallet already had is refused', () => {
    const usdc = held(tokens, USDC);
    const parked = (lamports: bigint) =>
      exact({
        wallet: { after: system(START - FEE - RENT - lamports) },
        usdc: { after: usdc(39_000_000n, {}, OLD_RENT + lamports) },
      });
    expect(judged(parked(0n))).toMatchObject({ inputSpent: 11_000_000n });
    expect(judged(parked(1n))).toEqual([
      'holds 2039281 lamports after the swap, more than the 2039280 it may',
    ]);
    expect(wheres(parked(1n))).toEqual([`token account ${tokens.walletTokenAccounts[0]?.address}`]);
    expect(judged(parked(900_000_000n))).toEqual([
      'holds 902039280 lamports after the swap, more than the 2039280 it may',
    ]);
  });

  test('an account made when rent was lower is held to what it had, not topped up to the new rent', () => {
    const usdc = held(tokens, USDC);
    const toppedUp = (lamports: bigint) => ({
      ...exact({
        wallet: { after: system(START - FEE - OLD_RENT - lamports) },
        usdc: {
          before: usdc(50_000_000n, {}, RENT),
          after: usdc(39_000_000n, {}, RENT + lamports),
        },
        btc: { after: held(tokens, CBBTC)(tokens.enforcedMinimumOutput, {}, OLD_RENT) },
      }),
      tokenAccountRent: OLD_RENT,
    });
    expect(judged(toppedUp(0n))).toMatchObject({ rentPaid: OLD_RENT });
    expect(judged(toppedUp(1n))).toEqual([
      'holds 754476 lamports after the swap, more than the 754475 it may',
    ]);
  });

  test('no more token accounts may be made than the setup was seen to create', () => {
    expect(tokens.newTokenAccountsAtMost).toBe(2);
    const allowing = (changes: WalletChanges, most: number): WalletChanges => ({
      ...changes,
      swap: { ...tokens, newTokenAccountsAtMost: most } as VerifiedSwap,
    });
    // The bought token's account, and an empty wrapped-SOL account left open beside it.
    const two = exact({
      wallet: { after: system(START - FEE - RENT - RENT) },
      wsol: { after: held(tokens, WRAPPED_SOL_MINT)(0n, {}, RENT) },
    });
    expect(judged(two)).toMatchObject({ rentPaid: 2n * RENT });
    expect(judged(allowing(two, 1))).toEqual([
      'the swap makes 2, more than the 1 its setup creates',
    ]);
    expect(wheres(allowing(two, 1))).toEqual(['token accounts']);
    expect(judged(allowing(exact(), 1))).toMatchObject({ rentPaid: RENT });
    expect(judged(allowing(exact(), 0))).toEqual([
      'the swap makes 1, more than the 0 its setup creates',
    ]);
    // An address that was sent lamports ahead of time is still one the swap makes an account at.
    const sentAhead = exact({
      wallet: { after: system(START - FEE - RENT + 900n) },
      btc: {
        before: system(900n),
        after: held(tokens, CBBTC)(tokens.enforcedMinimumOutput, {}, RENT),
      },
    });
    expect(judged(allowing(sentAhead, 1))).toMatchObject({ rentPaid: RENT - 900n });
    expect(judged(allowing(sentAhead, 0))).toEqual([
      'the swap makes 1, more than the 0 its setup creates',
    ]);
    // An account that was there already is not one the swap makes.
    const there = exact({
      wallet: { after: system(START - FEE) },
      btc: {
        before: held(tokens, CBBTC)(0n),
        after: held(tokens, CBBTC)(tokens.enforcedMinimumOutput),
      },
    });
    expect(judged(allowing(there, 0))).toMatchObject({ rentPaid: 0n });
  });

  test('an address held by another program is not one that is yet to be made', () => {
    const elsewhere = { lamports: 900n, owner: STRANGER, space: 0, data: new Uint8Array(0) };
    const changes = exact({
      wallet: { after: system(START - FEE - RENT + 900n) },
      btc: { before: elsewhere },
    });
    expect(judged(changes)).toEqual(['is not held under the token program before the swap']);
  });

  test('a new token account may hold its rent and not a lamport more', () => {
    const btc = held(tokens, CBBTC);
    const made = (lamports: bigint) =>
      exact({
        wallet: { after: system(START - FEE - lamports) },
        btc: { after: btc(tokens.enforcedMinimumOutput, {}, lamports) },
      });
    expect(judged(made(RENT))).toMatchObject({ rentPaid: RENT });
    expect(judged(made(RENT + 1n))).toEqual([
      'holds 754476 lamports after the swap, more than the 754475 it may',
    ]);
    // The figure is the node's: with rent at the older price the same account is within it.
    expect(judged({ ...made(OLD_RENT), tokenAccountRent: OLD_RENT })).toMatchObject({
      rentPaid: OLD_RENT,
    });
    expect(judged({ ...made(OLD_RENT + 1n), tokenAccountRent: OLD_RENT })).toEqual([
      'holds 2039281 lamports after the swap, more than the 2039280 it may',
    ]);
  });

  test('lamports sent ahead to the address of a new account do not stop the swap', () => {
    // Anyone can send lamports to the address a wallet's token account will have. The instruction
    // that makes the account tops them up to the rent and carries on.
    const btc = held(tokens, CBBTC);
    const floor = tokens.enforcedMinimumOutput;
    const sentAhead = (already: bigint, after: bigint) =>
      exact({
        wallet: { after: system(START - FEE - (after - already)) },
        btc: { before: system(already), after: btc(floor, {}, after) },
      });
    expect(judged(sentAhead(900n, RENT))).toEqual({
      inputSpent: 11_000_000n,
      outputReceived: floor,
      rentPaid: RENT - 900n,
    });
    expect(judged(sentAhead(RENT + 500n, RENT + 500n))).toEqual({
      inputSpent: 11_000_000n,
      outputReceived: floor,
      rentPaid: 0n,
    });
    expect(judged(sentAhead(900n, RENT + 1n))).toEqual([
      'holds 754476 lamports after the swap, more than the 754475 it may',
    ]);
    expect(judged(sentAhead(RENT + 500n, RENT + 501n))).toEqual([
      'holds 754976 lamports after the swap, more than the 754975 it may',
    ]);
    // Still only lamports at an address afterwards: nothing was made there.
    expect(judged(exact({ btc: { before: system(900n), after: system(900n) } }))).toContain(
      'is not held under the token program after the swap',
    );
  });

  test('SOL wrapped into the wallet on an order that trades no SOL is refused', () => {
    const wsol = held(tokens, WRAPPED_SOL_MINT);
    const fresh = exact({
      wallet: { after: system(START - FEE - RENT - RENT - 40n) },
      wsol: { after: wsol(40n, {}, RENT + 40n) },
    });
    expect(judged(fresh)).toEqual([
      'holds 754515 lamports after the swap, more than the 754475 it may',
    ]);
    const existing = exact({
      wallet: { after: system(START - FEE - RENT - 1n) },
      wsol: { before: wsol(0n, {}, 5_000_000n), after: wsol(1n, {}, 5_000_001n) },
    });
    expect(judged(existing)).toEqual([
      'holds 5000001 lamports after the swap, more than the 5000000 it may',
    ]);
  });

  const attached: readonly (readonly [string, TokenFields, string])[] = [
    ['a delegate', { delegate: STRANGER }, 'lets another account spend from it'],
    [
      'the wallet as its own delegate',
      { delegate: 'WALLET' },
      'lets another account spend from it',
    ],
    ['a close authority', { closeAuthority: STRANGER }, 'lets another account close it'],
    ['another owner', { owner: STRANGER }, 'is not owned by the wallet'],
    ['another token', { mint: WETH }, 'holds a different token'],
    ['a frozen state', { state: 2 }, 'is frozen or not set up'],
    ['a state that is not set up', { state: 0 }, 'is frozen or not set up'],
  ];

  test.each(
    attached,
  )('the bought token ending in an account with %s is refused', (_name, fields, reason) => {
    const owner = fields.delegate === 'WALLET' ? { delegate: tokens.wallet } : fields;
    const after = held(tokens, CBBTC)(tokens.enforcedMinimumOutput, owner, RENT);
    expect(judged(exact({ btc: { after } }))).toContain(`${reason} after the swap`);
  });

  test.each(
    attached,
  )('the sold token leaving an account with %s is refused', (_name, fields, reason) => {
    const owner = fields.delegate === 'WALLET' ? { delegate: tokens.wallet } : fields;
    const after = held(tokens, USDC)(39_000_000n, owner);
    expect(judged(exact({ usdc: { after } }))).toContain(`${reason} after the swap`);
  });

  test.each(
    attached,
  )('an account that had %s before the swap is refused', (_name, fields, reason) => {
    const owner = fields.delegate === 'WALLET' ? { delegate: tokens.wallet } : fields;
    const before = held(tokens, USDC)(50_000_000n, owner);
    expect(judged(exact({ usdc: { before } }))).toContain(`${reason} before the swap`);
  });

  test('an account that is not under the token program, or not its size, is refused', () => {
    const btc = held(tokens, CBBTC)(tokens.enforcedMinimumOutput, {}, RENT);
    expect(judged(exact({ btc: { after: { ...btc, owner: TOKEN_2022_PROGRAM } } }))).toContain(
      'is not held under the token program after the swap',
    );
    expect(judged(exact({ btc: { after: { ...btc, space: 166 } } }))).toContain(
      'is not the size of a token account after the swap',
    );
    expect(
      judged(exact({ btc: { after: { ...btc, data: btc.data.subarray(0, 164) } } })),
    ).toContain('could not be read after the swap');
    const usdc = held(tokens, USDC)(50_000_000n);
    expect(judged(exact({ usdc: { before: { ...usdc, owner: SYSTEM_PROGRAM } } }))).toContain(
      'is not held under the token program before the swap',
    );
  });

  test('closing a token account the wallet had is refused, even an empty one', () => {
    const usdc = held(tokens, USDC);
    for (const after of [CLOSED, null]) {
      expect(judged(exact({ usdc: { before: usdc(11_000_000n), after } }))).toContain(
        'is closed by the swap',
      );
      const emptied = exact({
        wallet: { after: system(START - FEE - RENT + OLD_RENT) },
        usdc: { before: usdc(0n), after },
      });
      expect(judged(emptied)).toContain('is closed by the swap');
    }
  });

  test.each([
    ['is gone afterwards', { after: null }, 'does not exist after the swap'],
    ['is emptied', { after: system(0n) }, 'does not exist after the swap'],
    ['was not there before', { before: null }, 'does not exist before the swap'],
    [
      'is handed to a program',
      { after: { ...system(START - FEE - RENT), owner: STRANGER } },
      'is not a plain account after the swap',
    ],
    [
      'is given data',
      { after: { ...system(START - FEE - RENT), space: 1 } },
      'is not a plain account after the swap',
    ],
    [
      'belonged to a program before',
      { before: { ...system(START), owner: STRANGER } },
      'is not a plain account before the swap',
    ],
    [
      'held data before',
      { before: { ...system(START), space: 80 } },
      'is not a plain account before the swap',
    ],
  ] as const)('a wallet that %s is refused', (_name, wallet, reason) => {
    const changes = exact({ wallet });
    expect(judged(changes)).toContain(reason);
    expect(wheres(changes)).toContain('wallet');
  });

  test('an account that was not read is refused', () => {
    const changes = exact();
    const short = { ...changes, tokenAccounts: changes.tokenAccounts.slice(0, 2) };
    expect(judged(short)).toEqual(['was not read']);
    expect(wheres(short)).toEqual([`token account ${tokens.walletTokenAccounts[2]?.address}`]);
  });

  test('every difference is reported, not only the first', () => {
    const changes = exact({
      wallet: { after: system(START - FEE - RENT - 9n) },
      usdc: { after: held(tokens, USDC)(0n) },
      btc: { after: held(tokens, CBBTC)(1n, {}, RENT) },
    });
    expect(judged(changes)).toEqual([
      'falls by 50000000, more than the 11000000 the order sells',
      `rises by 1, less than the floor of ${tokens.enforcedMinimumOutput}`,
      'changes by -7009, when the least this order allows is -7000',
    ]);
  });

  test('a swap that names no account for the token it buys is refused', () => {
    const nameless = {
      ...tokens,
      walletTokenAccounts: tokens.walletTokenAccounts.filter(({ mint }) => mint !== CBBTC),
    } as VerifiedSwap;
    const usdc = held(tokens, USDC);
    const changes = changesOf(
      nameless,
      { before: system(START), after: system(START - FEE) },
      { [USDC]: { before: usdc(50_000_000n), after: usdc(39_000_000n) } },
    );
    expect(judged(changes)).toEqual([
      "the swap names no account of the wallet's for a token it trades",
    ]);
    const sold = {
      ...tokens,
      walletTokenAccounts: tokens.walletTokenAccounts.filter(({ mint }) => mint !== USDC),
    } as VerifiedSwap;
    expect(
      judged(
        changesOf(
          sold,
          { before: system(START), after: system(START - FEE - RENT) },
          {
            [CBBTC]: {
              before: null,
              after: held(tokens, CBBTC)(tokens.enforcedMinimumOutput, {}, RENT),
            },
          },
        ),
      ),
    ).toEqual(["the swap names no account of the wallet's for a token it trades"]);
  });
});

describe('SOL sold for a token', () => {
  const exact = (
    edit: {
      wallet?: Partial<AccountChange>;
      usdc?: Partial<AccountChange>;
      wsol?: Partial<AccountChange>;
    } = {},
  ): WalletChanges => {
    const usdc = held(sellsSol, USDC);
    const sold = sellsSol.order.inputAmount;
    return changesOf(
      sellsSol,
      { before: system(START), after: system(START - sold - FEE), ...edit.wallet },
      {
        [WRAPPED_SOL_MINT]: { before: null, after: CLOSED, ...edit.wsol },
        [USDC]: {
          before: usdc(5n),
          after: usdc(5n + sellsSol.enforcedMinimumOutput),
          ...edit.usdc,
        },
      },
    );
  };

  test('the order amount and the fee leaving the wallet is accepted', () => {
    expect(sellsSol.order.inputAmount).toBe(100_000_000n);
    expect(judged(exact())).toEqual({
      inputSpent: 100_000_000n,
      outputReceived: sellsSol.enforcedMinimumOutput,
      rentPaid: 0n,
    });
  });

  test('one lamport more is refused', () => {
    expect(judged(exact({ wallet: { after: system(START - 100_000_000n - FEE - 1n) } }))).toEqual([
      'changes by -100007001, when the least this order allows is -100007000',
    ]);
  });

  test('an empty wrapped-SOL account left open is rent, and SOL left wrapped in it is refused', () => {
    const wsol = held(sellsSol, WRAPPED_SOL_MINT);
    const left = exact({
      wallet: { after: system(START - 100_000_000n - FEE - RENT) },
      wsol: { after: wsol(0n, {}, RENT) },
    });
    expect(judged(left)).toEqual({
      inputSpent: 100_000_000n,
      outputReceived: sellsSol.enforcedMinimumOutput,
      rentPaid: RENT,
    });
    const partly = exact({
      wallet: { after: system(START - 100_000_000n - FEE - RENT) },
      wsol: { after: wsol(40n, {}, RENT + 40n) },
    });
    expect(judged(partly)).toEqual([
      'holds 754515 lamports after the swap, more than the 754475 it may',
    ]);
  });

  test('wrapped SOL the wallet already held may be what is sold, and none of it is rent', () => {
    const wsol = held(sellsSol, WRAPPED_SOL_MINT);
    const fromWrapped = exact({
      wallet: { after: system(START - FEE) },
      wsol: {
        before: wsol(100_000_000n, {}, OLD_RENT + 100_000_000n),
        after: wsol(0n, {}, OLD_RENT),
      },
    });
    expect(judged(fromWrapped)).toEqual({
      inputSpent: 100_000_000n,
      outputReceived: sellsSol.enforcedMinimumOutput,
      rentPaid: 0n,
    });
    // One lamport more out of it than the order sells.
    const overdrawn = exact({
      wallet: { after: system(START - FEE) },
      wsol: {
        before: wsol(100_000_001n, {}, OLD_RENT + 100_000_001n),
        after: wsol(0n, {}, OLD_RENT),
      },
    });
    expect(judged(overdrawn)).toEqual([
      'changes by -100007001, when the least this order allows is -100007000',
    ]);
  });

  test('a wrapped-SOL account left open must still be plain', () => {
    const after = held(sellsSol, WRAPPED_SOL_MINT)(0n, { delegate: STRANGER }, RENT);
    expect(
      judged(
        exact({ wallet: { after: system(START - 100_000_000n - FEE - RENT) }, wsol: { after } }),
      ),
    ).toContain('lets another account spend from it after the swap');
  });

  test('the token bought must still reach the floor', () => {
    const floor = sellsSol.enforcedMinimumOutput;
    expect(judged(exact({ usdc: { after: held(sellsSol, USDC)(4n + floor) } }))).toEqual([
      `rises by ${floor - 1n}, less than the floor of ${floor}`,
    ]);
  });
});

describe('a token sold for SOL', () => {
  const exact = (
    edit: { wallet?: Partial<AccountChange>; wsol?: Partial<AccountChange> } = {},
  ): WalletChanges => {
    const usdc = held(buysSol, USDC);
    return changesOf(
      buysSol,
      {
        before: system(START),
        after: system(START + buysSol.enforcedMinimumOutput - FEE),
        ...edit.wallet,
      },
      {
        [USDC]: { before: usdc(11_000_000n), after: usdc(0n) },
        [WRAPPED_SOL_MINT]: { before: null, after: CLOSED, ...edit.wsol },
      },
    );
  };

  test('the floor arriving as SOL, less the fee, is accepted', () => {
    expect(buysSol.order.inputAmount).toBe(11_000_000n);
    expect(judged(exact())).toEqual({
      inputSpent: 11_000_000n,
      outputReceived: buysSol.enforcedMinimumOutput,
      rentPaid: 0n,
    });
  });

  test('one lamport under the floor is refused', () => {
    const floor = buysSol.enforcedMinimumOutput;
    expect(judged(exact({ wallet: { after: system(START + floor - FEE - 1n) } }))).toEqual([
      `changes by ${floor - FEE - 1n}, when the least this order allows is ${floor - FEE}`,
    ]);
  });

  test('SOL that arrives wrapped and stays wrapped is refused', () => {
    // The swap is expected to unwrap what it buys. Left wrapped, the SOL is not in the wallet.
    const floor = buysSol.enforcedMinimumOutput;
    const wsol = held(buysSol, WRAPPED_SOL_MINT);
    const wrapped = exact({
      wallet: { after: system(START - FEE - RENT) },
      wsol: { after: wsol(floor, {}, RENT + floor) },
    });
    expect(judged(wrapped)).toEqual([
      `holds ${RENT + floor} lamports after the swap, more than the ${RENT} it may`,
    ]);
  });
});

describe('a route through other tokens', () => {
  test('a token on the way may rise or stay, and may not fall', () => {
    expect(viaOthers.order.inputMint).toBe(WRAPPED_SOL_MINT);
    expect(viaOthers.walletTokenAccounts.map(({ mint }) => mint)).toEqual([
      WRAPPED_SOL_MINT,
      USDC,
      USDT,
    ]);
    const usdc = held(viaOthers, USDC);
    const usdt = held(viaOthers, USDT);
    const through = (after: bigint) =>
      changesOf(
        viaOthers,
        { before: system(START), after: system(START - viaOthers.order.inputAmount - FEE) },
        {
          [WRAPPED_SOL_MINT]: { before: null, after: CLOSED },
          [USDC]: { before: usdc(0n), after: usdc(viaOthers.enforcedMinimumOutput) },
          [USDT]: { before: usdt(100n), after: usdt(after) },
        },
      );
    const accepted = {
      inputSpent: viaOthers.order.inputAmount,
      outputReceived: viaOthers.enforcedMinimumOutput,
      rentPaid: 0n,
    };
    expect(judged(through(100n))).toEqual(accepted);
    expect(judged(through(101n))).toEqual(accepted);
    expect(judged(through(99n))).toEqual([
      'falls by 1 although the order does not sell that token',
    ]);
    expect(judged(through(0n))).toEqual([
      'falls by 100 although the order does not sell that token',
    ]);
    expect(wheres(through(99n))).toEqual([
      `token account ${viaOthers.walletTokenAccounts[2]?.address}`,
    ]);
  });
});
