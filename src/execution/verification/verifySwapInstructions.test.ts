import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { createJupiterBuildClient } from '../../infrastructure/jupiter/jupiterBuildClient.js';
import {
  ASSOCIATED_TOKEN_PROGRAM,
  COMPUTE_BUDGET_PROGRAM,
  JUPITER_SWAP_PROGRAM,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  WRAPPED_SOL_MINT,
} from '../../shared/solanaPrograms.js';
import type { SwapBuild, SwapInstruction, SwapOrder } from '../../shared/swapOrder.js';
import {
  deriveTokenAccount,
  type InstructionViolation,
  MAX_LOOKUP_TABLES,
  MAX_NEW_TOKEN_ACCOUNTS,
  MAX_SETUP_INSTRUCTIONS,
  MAX_TRANSACTION_BYTES,
  type VerifySwapInput,
  verifySwapInstructions,
} from './verifySwapInstructions.js';

// The fixtures are real replies captured on 29 Dec 2026 for WALLET, an address made up for the
// capture. Every refusal below starts from one of them and changes one thing.
const FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../infrastructure/jupiter/fixtures',
);
const WALLET = '2SGBHU73wogxaVfXdvWQ3KSBFwGNiFann5kfZsMh5v9K';
const STRANGER = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const CBBTC = 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij';
const WETH = '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs';
const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const MAX_PRICE = 200_000n;

const order = (
  inputMint: string,
  outputMint: string,
  inputAmount: bigint,
  minimumOutputAmount: bigint,
): SwapOrder => ({
  id: 't:1',
  inputMint,
  outputMint,
  inputAmount,
  minimumOutputAmount,
  maximumOutputAmount: minimumOutputAmount * 2n,
  maxSlippageBps: 50,
});

const ORDERS = {
  'usdc-sol': order(USDC, WRAPPED_SOL_MINT, 10_000_000n, 166_000_000n),
  'sol-usdc': order(WRAPPED_SOL_MINT, USDC, 180_000_000n, 10_700_000n),
  'usdc-btc': order(USDC, CBBTC, 11_000_000n, 22_500n),
  'eth-usdc': order(WETH, USDC, 700_000n, 10_800_000n),
  // These two came back as the swap instruction that goes through program-owned accounts.
  'shared-usdc-sol': order(USDC, WRAPPED_SOL_MINT, 100_000_000n, 1_660_000_000n),
  'shared-btc-usdc': order(CBBTC, USDC, 205_339n, 99_000_000n),
} as const;
type Name = keyof typeof ORDERS;

const load = async (name: Name): Promise<SwapBuild> => {
  const body = readFileSync(join(FIXTURES, `build-${name}.json`), 'utf8');
  const client = createJupiterBuildClient({
    fetchImpl: (async () => new Response(body)) as typeof fetch,
  });
  const o = ORDERS[name];
  const built = await client.fetchSwapBuild(
    {
      inputMint: o.inputMint,
      outputMint: o.outputMint,
      inputAmount: o.inputAmount,
      slippageBps: o.maxSlippageBps,
      taker: WALLET,
    },
    new AbortController().signal,
  );
  if (built.kind !== 'ok') throw new Error(JSON.stringify(built.error));
  return built.value;
};

const verify = (name: Name, build: SwapBuild, over: Partial<SwapOrder> = {}, wallet = WALLET) =>
  verifySwapInstructions({
    order: { ...ORDERS[name], ...over },
    build,
    wallet,
    maxComputeUnitPrice: MAX_PRICE,
  });

const refusals = async (
  name: Name,
  change: (build: SwapBuild) => SwapBuild | Promise<SwapBuild>,
  over: Partial<SwapOrder> = {},
): Promise<readonly InstructionViolation[]> => {
  const result = await verify(name, await change(await load(name)), over);
  return result.kind === 'err' ? result.error : [];
};

const account = (pubkey: string, isSigner = false, isWritable = false) => ({
  pubkey,
  isSigner,
  isWritable,
});
const instruction = (programId: string, data: number[], ...pubkeys: string[]): SwapInstruction => ({
  programId,
  accounts: pubkeys.map((pubkey) => account(pubkey)),
  data: new Uint8Array(data),
});
const u64 = (value: bigint): number[] => {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return [...bytes];
};
const withSetup = (build: SwapBuild, extra: SwapInstruction): SwapBuild => ({
  ...build,
  setupInstructions: [...build.setupInstructions, extra],
});
const withSwapAccount = (build: SwapBuild, index: number, pubkey: string): SwapBuild => ({
  ...build,
  swapInstruction: {
    ...build.swapInstruction,
    accounts: build.swapInstruction.accounts.map((a, i) => (i === index ? { ...a, pubkey } : a)),
  },
});
const withSwapData = (build: SwapBuild, edit: (fields: DataView) => void): SwapBuild => {
  const data = new Uint8Array(build.swapInstruction.data);
  edit(new DataView(data.buffer));
  return { ...build, swapInstruction: { ...build.swapInstruction, data } };
};
// A list that says how long it is and fails the test if anything in it is looked at.
const unreadable = <T>(length: number): T[] =>
  new Proxy(new Array<T>(length), {
    get: (target, key) => {
      if (key === 'length') return target.length;
      throw new Error(`the list was read at ${String(key)}`);
    },
  });
// Bytes that say how many they are and fail the test if any of them is looked at.
const unreadableBytes = (length: number): Uint8Array =>
  new Proxy(new Uint8Array(0), {
    get: (_target, key) => {
      if (key === 'length') return length;
      throw new Error(`the bytes were read at ${String(key)}`);
    },
  });
const SEALED_REPLY = new Proxy({} as SwapBuild, {
  get: (_target, key) => {
    throw new Error(`the reply was read at ${String(key)}`);
  },
});
const createFor = async (owner: string, mint: string, payer = owner): Promise<SwapInstruction> =>
  instruction(
    ASSOCIATED_TOKEN_PROGRAM,
    [1],
    payer,
    await deriveTokenAccount(owner, mint),
    owner,
    mint,
    SYSTEM_PROGRAM,
    TOKEN_PROGRAM,
  );

describe('real replies are accepted', () => {
  test.each(Object.keys(ORDERS) as Name[])('%s', async (name) => {
    const build = await load(name);
    const result = await verify(name, build);
    if (result.kind !== 'ok') throw new Error(JSON.stringify(result.error));
    const swap = result.value;
    expect(swap.instructions).toEqual([
      ...build.computeBudgetInstructions,
      ...build.setupInstructions,
      build.swapInstruction,
      ...(build.cleanupInstruction === null ? [] : [build.cleanupInstruction]),
    ]);
    // The reply states its floor one unit above the rounded-down figure; the lower one is kept.
    expect(swap.enforcedMinimumOutput).toBe((build.quotedOutputAmount * 9_950n) / 10_000n);
    expect(swap.enforcedMinimumOutput).toBe(build.worstCaseOutputAmount - 1n);
    expect(swap.quotedOutputAmount).toBe(build.quotedOutputAmount);
    expect(swap.wallet).toBe(WALLET);
    expect(swap.lookupTableAddresses).toEqual(build.lookupTableAddresses);
  });

  test('the lookup tables named in a reply are handed on', async () => {
    const build = await load('eth-usdc');
    expect(build.lookupTableAddresses.length).toBeGreaterThan(0);
    const result = await verify('eth-usdc', build);
    expect(result.kind === 'ok' && result.value.lookupTableAddresses).toEqual(
      build.lookupTableAddresses,
    );
  });

  test('what is handed on is a copy: changing the reply afterwards changes nothing checked', async () => {
    const build = await load('usdc-sol');
    const before = structuredClone(build.swapInstruction);
    const result = await verify('usdc-sol', build);
    if (result.kind !== 'ok') throw new Error(JSON.stringify(result.error));
    new DataView(build.swapInstruction.data.buffer).setBigUint64(8, 999_999_999_999n, true);
    (build.swapInstruction.accounts[2] as { pubkey: string }).pubkey = STRANGER;
    expect(result.value.instructions).toContainEqual(before);
    expect(result.value.instructions).not.toContain(build.swapInstruction);
  });

  test('a reply changed while it is being checked is judged as it was when handed in', async () => {
    const build = await load('usdc-sol');
    const before = structuredClone(build.swapInstruction);
    const pending = verify('usdc-sol', build);
    // The check is waiting on its first address derivation at this point.
    (build.swapInstruction.accounts[2] as { pubkey: string }).pubkey = STRANGER;
    new DataView(build.swapInstruction.data.buffer).setBigUint64(8, 999_999_999_999n, true);
    const result = await pending;
    if (result.kind !== 'ok') throw new Error(JSON.stringify(result.error));
    expect(result.value.instructions).toContainEqual(before);
  });

  test('an order changed while the reply is being checked is judged as it was when handed in', async () => {
    const mine = { ...ORDERS['usdc-sol'] } as { -readonly [K in keyof SwapOrder]: SwapOrder[K] };
    const build = await load('usdc-sol');
    const pending = verifySwapInstructions({
      order: mine,
      build,
      wallet: WALLET,
      maxComputeUnitPrice: MAX_PRICE,
    });
    mine.inputAmount = 1n;
    mine.minimumOutputAmount = 10n ** 18n;
    const result = await pending;
    if (result.kind !== 'ok') throw new Error(JSON.stringify(result.error));
    expect(result.value.order).toEqual(ORDERS['usdc-sol']);
  });

  test('instruction bytes that sit part-way into a larger buffer are read at their own place', async () => {
    const shifted = (ix: SwapInstruction): SwapInstruction => {
      const larger = new Uint8Array(ix.data.length + 7).fill(0xee);
      larger.set(ix.data, 5);
      return { ...ix, data: larger.subarray(5, 5 + ix.data.length) };
    };
    const build = await load('sol-usdc');
    const result = await verify('sol-usdc', {
      ...build,
      computeBudgetInstructions: build.computeBudgetInstructions.map(shifted),
      setupInstructions: build.setupInstructions.map(shifted),
      swapInstruction: shifted(build.swapInstruction),
      cleanupInstruction:
        build.cleanupInstruction === null ? null : shifted(build.cleanupInstruction),
    });
    if (result.kind !== 'ok') throw new Error(JSON.stringify(result.error));
    expect(result.value.computeUnitPrice).toBe(1_226n);
    expect(result.value.enforcedMinimumOutput).toBe((build.quotedOutputAmount * 9_950n) / 10_000n);
  });

  test('the fee, the new token accounts and the wallet accounts named are reported', async () => {
    const sellSol = await verify('sol-usdc', await load('sol-usdc'));
    if (sellSol.kind !== 'ok') throw new Error(JSON.stringify(sellSol.error));
    expect(sellSol.value.computeUnitPrice).toBe(1_226n);
    expect(sellSol.value.newTokenAccountsAtMost).toBe(3);
    expect(sellSol.value.walletTokenAccounts).toEqual([
      { mint: WRAPPED_SOL_MINT, address: await deriveTokenAccount(WALLET, WRAPPED_SOL_MINT) },
      { mint: USDC, address: await deriveTokenAccount(WALLET, USDC) },
      { mint: USDT, address: await deriveTokenAccount(WALLET, USDT) },
    ]);
  });

  test('a token account address is the one the chain derives for that wallet and token', async () => {
    // Known pair, checked against the setup instruction in a real reply.
    expect(await deriveTokenAccount(WALLET, WRAPPED_SOL_MINT)).toBe(
      (await load('usdc-sol')).setupInstructions[0]?.accounts[1]?.pubkey,
    );
  });
});

describe('setup instructions', () => {
  test('the limits are four new token accounts and six setup instructions', () => {
    expect([MAX_NEW_TOKEN_ACCOUNTS, MAX_SETUP_INSTRUCTIONS]).toEqual([4, 6]);
  });

  test.each([
    [
      'a token transfer',
      [3, ...u64(5n)],
      'the only token instruction allowed in setup is syncing wrapped SOL',
    ],
    [
      'a spending approval',
      [4, ...u64(5n)],
      'the only token instruction allowed in setup is syncing wrapped SOL',
    ],
    [
      'a change of owner',
      [6, 2, 0],
      'the only token instruction allowed in setup is syncing wrapped SOL',
    ],
  ])('%s is refused', async (_name, data, reason) => {
    const found = await refusals('sol-usdc', async (b) =>
      withSetup(
        b,
        instruction(TOKEN_PROGRAM, data, await deriveTokenAccount(WALLET, USDC), STRANGER, WALLET),
      ),
    );
    expect(found).toEqual([{ where: 'setup[5]', reason }]);
  });

  test('an unknown program is refused', async () => {
    const found = await refusals('usdc-sol', (b) =>
      withSetup(b, instruction(STRANGER, [1], WALLET)),
    );
    expect(found).toEqual([
      { where: 'setup[1]', reason: `program ${STRANGER} is not allowed in setup` },
    ]);
  });

  test('creating a token account owned by someone else is refused', async () => {
    const found = await refusals('usdc-sol', async (b) =>
      withSetup(b, await createFor(STRANGER, USDT, WALLET)),
    );
    expect(found).toEqual([
      {
        where: 'setup[1]',
        reason: 'creates a token account the wallet does not both pay for and own',
      },
    ]);
  });

  test('creating a token account that someone else pays for is refused', async () => {
    const found = await refusals('usdc-sol', async (b) =>
      withSetup(b, await createFor(WALLET, USDT, STRANGER)),
    );
    expect(found).toEqual([
      {
        where: 'setup[1]',
        reason: 'creates a token account the wallet does not both pay for and own',
      },
    ]);
  });

  test('creating an account at an address that is not derived from the wallet is refused', async () => {
    const found = await refusals('usdc-sol', async (b) => {
      const create = await createFor(WALLET, USDT);
      return withSetup(b, {
        ...create,
        accounts: create.accounts.map((a, i) => (i === 1 ? account(STRANGER) : a)),
      });
    });
    expect(found).toEqual([
      {
        where: 'setup[1]',
        reason: "creates an account that is not the wallet's own token account for that token",
      },
    ]);
  });

  test('creating under another token program is refused', async () => {
    const found = await refusals('usdc-sol', async (b) => {
      const create = await createFor(WALLET, USDT);
      return withSetup(b, {
        ...create,
        accounts: create.accounts.map((a, i) => (i === 5 ? account(TOKEN_2022) : a)),
      });
    });
    expect(found).toEqual([
      {
        where: 'setup[1]',
        reason: 'creates a token account under a program that is not the token program',
      },
    ]);
  });

  test('a plain create, which fails when the account exists, is refused', async () => {
    const found = await refusals('usdc-sol', async (b) =>
      withSetup(b, { ...(await createFor(WALLET, USDT)), data: new Uint8Array([0]) }),
    );
    expect(found).toEqual([
      { where: 'setup[1]', reason: 'not a create-if-missing token account instruction' },
    ]);
  });

  test.each([
    [
      'with a byte after its tag',
      (c: SwapInstruction): SwapInstruction => ({ ...c, data: new Uint8Array([1, 0]) }),
      'not a create-if-missing token account instruction',
    ],
    [
      'with a seventh account',
      (c: SwapInstruction): SwapInstruction => ({
        ...c,
        accounts: [...c.accounts, account(WALLET)],
      }),
      'not a create-if-missing token account instruction',
    ],
    [
      'without its last account',
      (c: SwapInstruction): SwapInstruction => ({ ...c, accounts: c.accounts.slice(0, 5) }),
      'not a create-if-missing token account instruction',
    ],
    [
      'with something else where the system program belongs',
      (c: SwapInstruction): SwapInstruction => ({
        ...c,
        accounts: c.accounts.map((a, i) => (i === 4 ? account(STRANGER) : a)),
      }),
      'creates a token account under a program that is not the token program',
    ],
  ])('a create %s is refused', async (_name, change, reason) => {
    const found = await refusals('usdc-sol', async (b) =>
      withSetup(b, change(await createFor(WALLET, USDT))),
    );
    expect(found).toEqual([{ where: 'setup[1]', reason }]);
  });

  test(`more than ${MAX_SETUP_INSTRUCTIONS} setup instructions are refused without being read`, async () => {
    const one = await createFor(WALLET, USDT);
    const build = await load('usdc-sol');
    const atLimit = await refusals('usdc-sol', () => ({
      ...build,
      setupInstructions: Array.from({ length: MAX_SETUP_INSTRUCTIONS }, () => one),
    }));
    expect(atLimit.map((v) => v.reason)).toEqual(
      Array.from({ length: MAX_SETUP_INSTRUCTIONS - MAX_NEW_TOKEN_ACCOUNTS }, () => {
        return `creates more than ${MAX_NEW_TOKEN_ACCOUNTS} token accounts`;
      }),
    );
    const tooMany = [
      { where: 'setup', reason: `more than ${MAX_SETUP_INSTRUCTIONS} setup instructions` },
    ];
    const oneOver = await refusals('usdc-sol', () => ({
      ...build,
      setupInstructions: Array.from({ length: MAX_SETUP_INSTRUCTIONS + 1 }, () => one),
    }));
    expect(oneOver).toEqual(tooMany);
    const long = await refusals('usdc-sol', () => ({
      ...build,
      setupInstructions: unreadable<SwapInstruction>(20_000),
    }));
    expect(long).toEqual(tooMany);
  });

  test.each([
    [[2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
    [[2, 0, 0, 0]],
    [[2]],
    [[]],
  ])('when selling SOL, a transfer cut short to %j is refused', async (data) => {
    const wrapped = await deriveTokenAccount(WALLET, WRAPPED_SOL_MINT);
    const found = await refusals('sol-usdc', (b) => ({
      ...b,
      setupInstructions: b.setupInstructions.map((ix) =>
        ix.programId === SYSTEM_PROGRAM ? instruction(SYSTEM_PROGRAM, data, WALLET, wrapped) : ix,
      ),
    }));
    expect(found).toEqual([
      { where: 'setup[1]', reason: 'the only system instruction allowed is a plain transfer' },
    ]);
  });

  test(`more than ${MAX_NEW_TOKEN_ACCOUNTS} new token accounts are refused`, async () => {
    const extra = await Promise.all(
      [USDT, CBBTC, WETH, USDC].map((mint) => createFor(WALLET, mint)),
    );
    const atLimit = await verify('usdc-sol', {
      ...(await load('usdc-sol')),
      setupInstructions: [...(await load('usdc-sol')).setupInstructions, ...extra.slice(0, 3)],
    });
    expect(atLimit.kind).toBe('ok');
    const found = await refusals('usdc-sol', (b) => ({
      ...b,
      setupInstructions: [...b.setupInstructions, ...extra],
    }));
    expect(found).toEqual([
      { where: 'setup[4]', reason: `creates more than ${MAX_NEW_TOKEN_ACCOUNTS} token accounts` },
    ]);
  });

  const transfer = async (lamports: bigint, to?: string, tag = 2): Promise<SwapInstruction> =>
    instruction(
      SYSTEM_PROGRAM,
      [tag, 0, 0, 0, ...u64(lamports)],
      WALLET,
      to ?? (await deriveTokenAccount(WALLET, WRAPPED_SOL_MINT)),
    );

  test('moving SOL when the order does not sell SOL is refused', async () => {
    const found = await refusals('usdc-sol', async (b) => withSetup(b, await transfer(1n)));
    expect(found).toEqual([
      { where: 'setup[1]', reason: 'moves SOL although the order does not sell SOL' },
    ]);
  });

  test.each([
    [
      'to a stranger',
      180_000_000n,
      STRANGER,
      "moves SOL somewhere other than the wallet's own wrapped-SOL account",
    ],
    [
      'in a larger amount',
      180_000_001n,
      undefined,
      'moves a different amount of SOL than the order sells',
    ],
    [
      'in a smaller amount',
      179_999_999n,
      undefined,
      'moves a different amount of SOL than the order sells',
    ],
    [
      'in an amount that matches only in its low four bytes',
      180_000_000n + 2n ** 32n,
      undefined,
      'moves a different amount of SOL than the order sells',
    ],
  ])('when selling SOL, moving it %s is refused', async (_name, lamports, to, reason) => {
    const found = await refusals('sol-usdc', async (b) => ({
      ...b,
      setupInstructions: await Promise.all(
        b.setupInstructions.map(async (ix) =>
          ix.programId === SYSTEM_PROGRAM ? await transfer(lamports, to) : ix,
        ),
      ),
    }));
    expect(found).toEqual([{ where: 'setup[1]', reason }]);
  });

  test('when selling SOL, a transfer out of an account that is not the wallet is refused', async () => {
    const found = await refusals('sol-usdc', async (b) => ({
      ...b,
      setupInstructions: await Promise.all(
        b.setupInstructions.map(async (ix) =>
          ix.programId === SYSTEM_PROGRAM
            ? instruction(
                SYSTEM_PROGRAM,
                [2, 0, 0, 0, ...u64(180_000_000n)],
                STRANGER,
                await deriveTokenAccount(WALLET, WRAPPED_SOL_MINT),
              )
            : ix,
        ),
      ),
    }));
    expect(found).toEqual([
      {
        where: 'setup[1]',
        reason: "moves SOL somewhere other than the wallet's own wrapped-SOL account",
      },
    ]);
  });

  test("when selling SOL, moving it into the wallet's account for the other token is refused", async () => {
    const usdcAccount = await deriveTokenAccount(WALLET, USDC);
    const found = await refusals('sol-usdc', async (b) => ({
      ...b,
      setupInstructions: await Promise.all(
        b.setupInstructions.map(async (ix) =>
          ix.programId === SYSTEM_PROGRAM ? await transfer(180_000_000n, usdcAccount) : ix,
        ),
      ),
    }));
    expect(found).toEqual([
      {
        where: 'setup[1]',
        reason: "moves SOL somewhere other than the wallet's own wrapped-SOL account",
      },
    ]);
  });

  test.each([
    [
      'a byte after the amount',
      (t: SwapInstruction): SwapInstruction => ({ ...t, data: new Uint8Array([...t.data, 0]) }),
      'the only system instruction allowed is a plain transfer',
    ],
    [
      'a tag that is a transfer only in its lowest byte',
      (t: SwapInstruction): SwapInstruction => ({
        ...t,
        data: new Uint8Array([2, 1, 0, 0, ...t.data.slice(4)]),
      }),
      'the only system instruction allowed is a plain transfer',
    ],
    [
      'a third account',
      (t: SwapInstruction): SwapInstruction => ({
        ...t,
        accounts: [...t.accounts, account(STRANGER)],
      }),
      "moves SOL somewhere other than the wallet's own wrapped-SOL account",
    ],
  ])('when selling SOL, a transfer with %s is refused', async (_name, change, reason) => {
    const found = await refusals('sol-usdc', async (b) => ({
      ...b,
      setupInstructions: await Promise.all(
        b.setupInstructions.map(async (ix) =>
          ix.programId === SYSTEM_PROGRAM ? change(await transfer(180_000_000n)) : ix,
        ),
      ),
    }));
    expect(found).toEqual([{ where: 'setup[1]', reason }]);
  });

  test('moving the SOL twice is refused', async () => {
    const found = await refusals('sol-usdc', async (b) =>
      withSetup(b, await transfer(180_000_000n)),
    );
    expect(found).toEqual([{ where: 'setup[5]', reason: 'moves SOL more than once' }]);
  });

  test.each([
    ['creating an account', 0],
    ['handing the wallet to another program', 1],
    ['a transfer with a seed', 11],
  ])('a system instruction for %s is refused', async (_name, tag) => {
    const found = await refusals('sol-usdc', async (b) =>
      withSetup(b, await transfer(180_000_000n, undefined, tag)),
    );
    expect(found).toEqual([
      { where: 'setup[5]', reason: 'the only system instruction allowed is a plain transfer' },
    ]);
  });

  test('syncing an account that is not the wallet wrapped-SOL account is refused', async () => {
    const found = await refusals('sol-usdc', (b) =>
      withSetup(b, instruction(TOKEN_PROGRAM, [17], STRANGER)),
    );
    expect(found).toEqual([
      {
        where: 'setup[5]',
        reason: "syncs an account that is not the wallet's own wrapped-SOL account",
      },
    ]);
  });

  test.each([
    [
      'with a second account',
      async (): Promise<SwapInstruction> =>
        instruction(
          TOKEN_PROGRAM,
          [17],
          await deriveTokenAccount(WALLET, WRAPPED_SOL_MINT),
          STRANGER,
        ),
      "syncs an account that is not the wallet's own wrapped-SOL account",
    ],
    [
      'with a byte after its tag',
      async (): Promise<SwapInstruction> =>
        instruction(TOKEN_PROGRAM, [17, 0], await deriveTokenAccount(WALLET, WRAPPED_SOL_MINT)),
      'the only token instruction allowed in setup is syncing wrapped SOL',
    ],
    [
      'a second time',
      async (): Promise<SwapInstruction> =>
        instruction(TOKEN_PROGRAM, [17], await deriveTokenAccount(WALLET, WRAPPED_SOL_MINT)),
      'syncs wrapped SOL more than once',
    ],
  ])('when selling SOL, syncing %s is refused', async (_name, make, reason) => {
    const found = await refusals('sol-usdc', async (b) => withSetup(b, await make()));
    expect(found).toEqual([{ where: 'setup[5]', reason }]);
  });

  test('syncing wrapped SOL when the order does not sell SOL is refused', async () => {
    const found = await refusals('usdc-sol', async (b) =>
      withSetup(
        b,
        instruction(TOKEN_PROGRAM, [17], await deriveTokenAccount(WALLET, WRAPPED_SOL_MINT)),
      ),
    );
    expect(found).toEqual([
      { where: 'setup[1]', reason: 'syncs wrapped SOL although the order does not sell SOL' },
    ]);
  });

  test('creating a token account for something that is not an address is refused', async () => {
    const found = await refusals('usdc-sol', async (b) => {
      const create = await createFor(WALLET, USDT);
      return withSetup(b, {
        ...create,
        accounts: create.accounts.map((a, i) => (i === 3 ? account('not-a-token') : a)),
      });
    });
    expect(found).toEqual([
      { where: 'setup[1]', reason: 'names an account that is not a Solana address' },
    ]);
  });

  test('an instruction that needs a second signature is refused', async () => {
    const found = await refusals('usdc-sol', async (b) => {
      const create = await createFor(WALLET, USDT);
      return withSetup(b, {
        ...create,
        accounts: [...create.accounts.slice(0, 5), account(TOKEN_PROGRAM, true)],
      });
    });
    expect(found).toEqual([
      { where: 'setup[1]', reason: 'asks for a signature from an account that is not the wallet' },
    ]);
  });
});

describe('cleanup, extra and tip instructions', () => {
  const close = async (target?: string, destination = WALLET, authority = WALLET, data = [9]) =>
    instruction(
      TOKEN_PROGRAM,
      data,
      target ?? (await deriveTokenAccount(WALLET, WRAPPED_SOL_MINT)),
      destination,
      authority,
    );
  const closes = "closes something other than the wallet's wrapped-SOL account into the wallet";

  test.each([
    ['closing into a stranger', () => close(undefined, STRANGER), closes],
    ['closing the USDC account', async () => close(await deriveTokenAccount(WALLET, USDC)), closes],
    ['closing on a stranger authority', () => close(undefined, WALLET, STRANGER), closes],
    [
      'a token transfer',
      () => close(undefined, WALLET, WALLET, [3, ...u64(1n)]),
      'the only cleanup allowed is closing the wrapped-SOL account',
    ],
    [
      'another program',
      async () => ({ ...(await close()), programId: STRANGER }),
      `program ${STRANGER} is not allowed in cleanup`,
    ],
  ])('%s is refused', async (_name, make, reason) => {
    const found = await refusals('usdc-sol', async (b) => ({
      ...b,
      cleanupInstruction: await make(),
    }));
    expect(found).toEqual([{ where: 'cleanup', reason }]);
  });

  test.each([
    [
      'a byte after its tag',
      () => close(undefined, WALLET, WALLET, [9, 0]),
      'the only cleanup allowed is closing the wrapped-SOL account',
    ],
    [
      'a fourth account',
      async () => {
        const c = await close();
        return { ...c, accounts: [...c.accounts, account(STRANGER)] };
      },
      closes,
    ],
    [
      'a signature asked of the account being closed',
      async () => {
        const c = await close();
        return {
          ...c,
          accounts: c.accounts.map((a, i) => (i === 0 ? { ...a, isSigner: true } : a)),
        };
      },
      'asks for a signature from an account that is not the wallet',
    ],
  ])('a close with %s is refused', async (_name, make, reason) => {
    const found = await refusals('usdc-sol', async (b) => ({
      ...b,
      cleanupInstruction: await make(),
    }));
    expect(found).toEqual([{ where: 'cleanup', reason }]);
  });

  test('closing the wrapped-SOL account is accepted on an order with no SOL in it, and reported', async () => {
    const result = await verify('usdc-btc', {
      ...(await load('usdc-btc')),
      cleanupInstruction: await close(),
    });
    if (result.kind !== 'ok') throw new Error(JSON.stringify(result.error));
    expect(result.value.walletTokenAccounts).toContainEqual({
      mint: WRAPPED_SOL_MINT,
      address: await deriveTokenAccount(WALLET, WRAPPED_SOL_MINT),
    });
  });

  test('extra instructions and a tip are refused', async () => {
    const extra = instruction(
      TOKEN_PROGRAM,
      [17],
      await deriveTokenAccount(WALLET, WRAPPED_SOL_MINT),
    );
    expect(await refusals('usdc-sol', (b) => ({ ...b, otherInstructions: [extra] }))).toEqual([
      { where: 'other', reason: 'the reply carries extra instructions' },
    ]);
    expect(await refusals('usdc-sol', (b) => ({ ...b, tipInstruction: extra }))).toEqual([
      { where: 'tip', reason: 'the reply carries a tip instruction' },
    ]);
  });
});

describe('fee instructions', () => {
  const price = (microLamports: bigint, tag = 3): SwapInstruction =>
    instruction(COMPUTE_BUDGET_PROGRAM, [tag, ...u64(microLamports)]);

  test('a price at the limit is accepted and one above it is refused', async () => {
    const build = await load('usdc-sol');
    const atLimit = await verify('usdc-sol', {
      ...build,
      computeBudgetInstructions: [price(MAX_PRICE)],
    });
    expect(atLimit.kind === 'ok' && atLimit.value.computeUnitPrice).toBe(MAX_PRICE);
    const found = await refusals('usdc-sol', (b) => ({
      ...b,
      computeBudgetInstructions: [price(MAX_PRICE + 1n)],
    }));
    expect(found).toEqual([
      { where: 'fee[0]', reason: 'compute unit price 200001 is above the limit 200000' },
    ]);
  });

  test.each([
    2n ** 32n,
    2n ** 63n,
    2n ** 64n - 1n,
  ])('a price of %d is read whole and refused', async (microLamports) => {
    const found = await refusals('usdc-sol', (b) => ({
      ...b,
      computeBudgetInstructions: [price(microLamports)],
    }));
    expect(found).toEqual([
      {
        where: 'fee[0]',
        reason: `compute unit price ${microLamports} is above the limit 200000`,
      },
    ]);
  });

  test('a price with a byte after it is refused', async () => {
    const found = await refusals('usdc-sol', (b) => ({
      ...b,
      computeBudgetInstructions: [{ ...price(5n), data: new Uint8Array([3, ...u64(5n), 0]) }],
    }));
    expect(found).toEqual([
      { where: 'fee[0]', reason: 'only setting the compute unit price is allowed here' },
    ]);
  });

  test('no fee instruction at all is accepted as a price of zero', async () => {
    const result = await verify('usdc-sol', {
      ...(await load('usdc-sol')),
      computeBudgetInstructions: [],
    });
    expect(result.kind === 'ok' && result.value.computeUnitPrice).toBe(0n);
  });

  test.each([
    [
      'setting the unit limit',
      (): SwapInstruction => instruction(COMPUTE_BUDGET_PROGRAM, [2, 64, 13, 3, 0]),
      'only setting the compute unit price is allowed here',
    ],
    [
      'another tag with the same length',
      () => price(5n, 4),
      'only setting the compute unit price is allowed here',
    ],
    [
      'naming an account',
      (): SwapInstruction => ({ ...price(5n), accounts: [account(WALLET)] }),
      'a fee instruction must not name any account',
    ],
    [
      'another program',
      (): SwapInstruction => ({ ...price(5n), programId: STRANGER }),
      `program ${STRANGER} is not allowed among the fee instructions`,
    ],
  ])('%s is refused', async (_name, make, reason) => {
    const found = await refusals('usdc-sol', (b) => ({
      ...b,
      computeBudgetInstructions: [make()],
    }));
    expect(found).toEqual([{ where: 'fee[0]', reason }]);
  });

  test('two fee instructions are refused', async () => {
    const found = await refusals('usdc-sol', (b) => ({
      ...b,
      computeBudgetInstructions: [price(5n), price(6n)],
    }));
    expect(found).toEqual([{ where: 'fee', reason: 'more than one fee instruction' }]);
  });

  test('a long list of fee instructions is refused without being read', async () => {
    const found = await refusals('usdc-sol', (b) => ({
      ...b,
      computeBudgetInstructions: unreadable<SwapInstruction>(20_000),
    }));
    expect(found).toEqual([{ where: 'fee', reason: 'more than one fee instruction' }]);
  });

  test.each([
    [[3, 0, 0, 0, 0, 0, 0, 0]],
    [[3]],
    [[]],
  ])('a price cut short to %j is refused', async (data) => {
    const found = await refusals('usdc-sol', (b) => ({
      ...b,
      computeBudgetInstructions: [instruction(COMPUTE_BUDGET_PROGRAM, data)],
    }));
    expect(found).toEqual([
      { where: 'fee[0]', reason: 'only setting the compute unit price is allowed here' },
    ]);
  });
});

describe('the swap instruction', () => {
  test('another program is refused', async () => {
    const found = await refusals('usdc-sol', (b) => ({
      ...b,
      swapInstruction: { ...b.swapInstruction, programId: STRANGER },
    }));
    expect(found).toEqual([
      { where: 'swap', reason: `program ${STRANGER} is not the swap program` },
    ]);
  });

  test.each([
    [
      'another instruction of the swap program',
      (b: SwapBuild) => withSwapData(b, (f) => f.setUint8(0, 0xe5)),
    ],
    [
      'data cut short',
      (b: SwapBuild) => ({
        ...b,
        swapInstruction: { ...b.swapInstruction, data: b.swapInstruction.data.slice(0, 33) },
      }),
    ],
    [
      'too few accounts',
      (b: SwapBuild) => ({
        ...b,
        swapInstruction: { ...b.swapInstruction, accounts: b.swapInstruction.accounts.slice(0, 9) },
      }),
    ],
  ])('%s is refused', async (_name, change) => {
    expect(await refusals('usdc-sol', change)).toEqual([
      { where: 'swap', reason: 'not the expected kind of swap instruction' },
    ]);
  });

  test.each([
    ['one more', 10_000_001n],
    ['one less', 9_999_999n],
    ['the same only in its low four bytes', 10_000_000n + 2n ** 32n],
    ['the same only below its top bit', 10_000_000n + 2n ** 63n],
  ])('selling %s than the order is refused', async (_name, amount) => {
    const found = await refusals('usdc-sol', (b) =>
      withSwapData(b, (f) => f.setBigUint64(8, amount, true)),
    );
    expect(found).toEqual([{ where: 'swap', reason: 'sells a different amount than the order' }]);
  });

  test.each([
    ['one more', 1n],
    ['one less', -1n],
    ['more by a figure that leaves its low four bytes alone', 2n ** 32n],
  ])('a quote inside the instruction that is %s than the stated one is refused', async (_name, by) => {
    const found = await refusals(
      'usdc-sol',
      (b) => withSwapData(b, (f) => f.setBigUint64(16, f.getBigUint64(16, true) + by, true)),
      { minimumOutputAmount: 1n, maximumOutputAmount: 10n ** 18n },
    );
    expect(found).toEqual([
      { where: 'swap', reason: 'carries a different quote than the reply states' },
    ]);
  });

  test("the ceiling is held against the instruction's own quote, not the stated one", async () => {
    const build = await load('usdc-sol');
    const inside = build.quotedOutputAmount + 2n ** 32n;
    const found = await refusals('usdc-sol', (b) =>
      withSwapData(b, (f) => f.setBigUint64(16, inside, true)),
    );
    expect(found).toEqual([
      { where: 'swap', reason: 'carries a different quote than the reply states' },
      { where: 'swap', reason: `quotes ${inside}, above the order's ceiling of 332000000` },
    ]);
  });

  test('a quote at the ceiling is accepted and one above it is refused', async () => {
    const build = await load('usdc-sol');
    const quote = build.quotedOutputAmount;
    expect((await verify('usdc-sol', build, { maximumOutputAmount: quote })).kind).toBe('ok');
    expect(await refusals('usdc-sol', (b) => b, { maximumOutputAmount: quote - 1n })).toEqual([
      {
        where: 'swap',
        reason: `quotes ${quote}, above the order's ceiling of ${quote - 1n}`,
      },
    ]);
  });

  test('a swap naming only its fixed accounts is still that swap; one fewer is not', async () => {
    const cut = (b: SwapBuild, count: number): SwapBuild => ({
      ...b,
      swapInstruction: {
        ...b.swapInstruction,
        accounts: b.swapInstruction.accounts.slice(0, count),
      },
    });
    const unknown = [{ where: 'swap', reason: 'not the expected kind of swap instruction' }];
    expect((await verify('usdc-sol', cut(await load('usdc-sol'), 10))).kind).toBe('ok');
    expect(await refusals('usdc-sol', (b) => cut(b, 9))).toEqual(unknown);
    expect((await verify('shared-usdc-sol', cut(await load('shared-usdc-sol'), 12))).kind).toBe(
      'ok',
    );
    expect(await refusals('shared-usdc-sol', (b) => cut(b, 11))).toEqual(unknown);
  });

  test('slippage limits of nothing and of everything are both orders', async () => {
    expect(
      (await verify('usdc-sol', await load('usdc-sol'), { maxSlippageBps: 10_000 })).kind,
    ).toBe('ok');
    expect(await refusals('usdc-sol', (b) => b, { maxSlippageBps: 0 })).toEqual([
      { where: 'swap', reason: "allows 50 bps of slippage, more than the order's limit" },
    ]);
    const exact = withSwapData(await load('usdc-sol'), (f) => f.setUint16(24, 0, true));
    const result = await verify('usdc-sol', exact, { maxSlippageBps: 0 });
    expect(result.kind === 'ok' && result.value.enforcedMinimumOutput).toBe(
      exact.quotedOutputAmount,
    );
  });

  test('looser slippage inside the instruction than the order allows is refused', async () => {
    const found = await refusals(
      'usdc-sol',
      (b) => withSwapData(b, (f) => f.setUint16(24, 51, true)),
      {
        minimumOutputAmount: 1n,
      },
    );
    expect(found).toEqual([
      { where: 'swap', reason: "allows 51 bps of slippage, more than the order's limit" },
    ]);
  });

  test('slippage is read as two bytes: 306 is not taken for 50', async () => {
    const found = await refusals(
      'usdc-sol',
      (b) => withSwapData(b, (f) => f.setUint16(24, 306, true)),
      { minimumOutputAmount: 1n },
    );
    expect(found).toEqual([
      { where: 'swap', reason: "allows 306 bps of slippage, more than the order's limit" },
    ]);
  });

  test('slippage beyond the whole amount is refused, with a floor of nothing', async () => {
    const found = await refusals('usdc-sol', (b) =>
      withSwapData(b, (f) => f.setUint16(24, 65_535, true)),
    );
    expect(found).toEqual([
      { where: 'swap', reason: "allows 65535 bps of slippage, more than the order's limit" },
      {
        where: 'swap',
        reason: "could pay out as little as 0, below the order's floor of 166000000",
      },
    ]);
  });

  test.each([
    ['a platform fee', 26, 1],
    ['a platform fee set only in its high byte', 26, 256],
    ['a fee on a better price', 28, 1],
    ['a fee on a better price set only in its high byte', 28, 256],
  ])('%s is refused', async (_name, offset, bps) => {
    const found = await refusals('usdc-sol', (b) =>
      withSwapData(b, (f) => f.setUint16(offset, bps, true)),
    );
    expect(found).toEqual([{ where: 'swap', reason: 'takes a platform fee' }]);
  });

  test("the floor is worked out from the instruction's own figures, to the unit", async () => {
    const build = await load('usdc-sol');
    const enforced = (build.quotedOutputAmount * 9_950n) / 10_000n;
    expect((await verify('usdc-sol', build, { minimumOutputAmount: enforced })).kind).toBe('ok');
    const result = await verify('usdc-sol', build, { minimumOutputAmount: enforced + 1n });
    expect(result).toEqual({
      kind: 'err',
      error: [
        {
          where: 'swap',
          reason: `could pay out as little as ${enforced}, below the order's floor of ${enforced + 1n}`,
        },
      ],
    });
  });

  test.each([
    [1, "does not sell from the wallet's own token account"],
    [2, "does not pay into the wallet's own token account"],
    [3, 'names a different token to sell than the order'],
    [4, 'names a different token to buy than the order'],
    [5, 'uses a token program that is not allowed'],
    [6, 'uses a token program that is not allowed'],
    [7, 'sends the output to another account'],
    [8, 'has an unexpected account where the event authority belongs'],
    [9, 'has an unexpected account where the swap program belongs'],
  ])('a stranger at account position %i is refused', async (index, reason) => {
    const found = await refusals('usdc-sol', (b) => withSwapAccount(b, index, STRANGER));
    expect(found).toEqual([{ where: 'swap', reason }]);
  });

  test("the wallet's own account for the other token is no better than a stranger's", async () => {
    const inputAccount = await deriveTokenAccount(WALLET, USDC);
    const outputAccount = await deriveTokenAccount(WALLET, WRAPPED_SOL_MINT);
    expect(await refusals('usdc-sol', (b) => withSwapAccount(b, 1, outputAccount))).toEqual([
      { where: 'swap', reason: "does not sell from the wallet's own token account" },
    ]);
    expect(await refusals('usdc-sol', (b) => withSwapAccount(b, 2, inputAccount))).toEqual([
      { where: 'swap', reason: "does not pay into the wallet's own token account" },
    ]);
    expect(await refusals('usdc-sol', (b) => withSwapAccount(b, 7, outputAccount))).toEqual([
      { where: 'swap', reason: 'sends the output to another account' },
    ]);
  });

  test.each([5, 6])('the newer token program at account position %i is refused', async (index) => {
    const found = await refusals('usdc-sol', (b) => withSwapAccount(b, index, TOKEN_2022));
    expect(found).toEqual([{ where: 'swap', reason: 'uses a token program that is not allowed' }]);
  });

  test('a stranger as the authority is refused, and so is the signature it would need', async () => {
    const found = await refusals('usdc-sol', (b) => withSwapAccount(b, 0, STRANGER));
    expect(found).toEqual([
      { where: 'swap', reason: 'asks for a signature from an account that is not the wallet' },
      { where: 'swap', reason: 'is not authorised by the wallet' },
    ]);
  });

  test('an order for other tokens than the reply was built for is refused', async () => {
    const found = await refusals('usdc-sol', (b) => b, { outputMint: CBBTC });
    expect(found.map((v) => v.reason)).toEqual([
      "does not pay into the wallet's own token account",
      'names a different token to buy than the order',
    ]);
  });

  test('a reply built for another wallet is refused', async () => {
    const result = await verify('usdc-sol', await load('usdc-sol'), {}, STRANGER);
    expect(result.kind === 'err' && result.error.map((v) => v.where)).toContain('swap');
    expect(result.kind === 'err' && result.error.map((v) => v.reason)).toContain(
      'is not authorised by the wallet',
    );
  });

  test('a second signer anywhere in the swap accounts is refused', async () => {
    const found = await refusals('usdc-sol', (b) => ({
      ...b,
      swapInstruction: {
        ...b.swapInstruction,
        accounts: b.swapInstruction.accounts.map((a, i) =>
          i === 20 ? { ...a, isSigner: true } : a,
        ),
      },
    }));
    expect(found).toEqual([
      { where: 'swap', reason: 'asks for a signature from an account that is not the wallet' },
    ]);
  });
});

describe('the swap instruction that goes through program-owned accounts', () => {
  const passesThrough = 'passes the tokens through an account the swap program does not own';

  test.each([
    [0, [passesThrough]],
    [
      1,
      [
        'asks for a signature from an account that is not the wallet',
        'is not authorised by the wallet',
      ],
    ],
    [2, ["does not sell from the wallet's own token account"]],
    [3, [passesThrough]],
    [4, [passesThrough]],
    [5, ["does not pay into the wallet's own token account"]],
    [6, ['names a different token to sell than the order']],
    [7, ['names a different token to buy than the order']],
    [8, ['uses a token program that is not allowed']],
    [9, ['uses a token program that is not allowed']],
    [10, ['has an unexpected account where the event authority belongs']],
    [11, ['has an unexpected account where the swap program belongs']],
  ])('a stranger at account position %i is refused', async (index, reasons) => {
    const found = await refusals('shared-usdc-sol', (b) => withSwapAccount(b, index, STRANGER));
    expect(found).toEqual(reasons.map((reason) => ({ where: 'swap', reason })));
  });

  test("the wallet's own account for the other token is no better than a stranger's", async () => {
    const inputAccount = await deriveTokenAccount(WALLET, USDC);
    const outputAccount = await deriveTokenAccount(WALLET, WRAPPED_SOL_MINT);
    expect(await refusals('shared-usdc-sol', (b) => withSwapAccount(b, 2, outputAccount))).toEqual([
      { where: 'swap', reason: "does not sell from the wallet's own token account" },
    ]);
    expect(await refusals('shared-usdc-sol', (b) => withSwapAccount(b, 5, inputAccount))).toEqual([
      { where: 'swap', reason: "does not pay into the wallet's own token account" },
    ]);
  });

  test.each([8, 9])('the newer token program at account position %i is refused', async (index) => {
    const found = await refusals('shared-usdc-sol', (b) => withSwapAccount(b, index, TOKEN_2022));
    expect(found).toEqual([{ where: 'swap', reason: 'uses a token program that is not allowed' }]);
  });

  test('another authority number means other program accounts, so the real ones are refused', async () => {
    const found = await refusals('shared-usdc-sol', (b) =>
      withSwapData(b, (f) => f.setUint8(8, f.getUint8(8) + 1)),
    );
    expect(found).toEqual([0, 3, 4].map(() => ({ where: 'swap', reason: passesThrough })));
  });

  test.each([
    [
      'a different amount',
      (f: DataView) => f.setBigUint64(9, 100_000_001n, true),
      'sells a different amount than the order',
    ],
    [
      'a different quote',
      (f: DataView) => f.setBigUint64(17, 1_673_891_798n, true),
      'carries a different quote than the reply states',
    ],
    [
      'an amount that matches only in its low four bytes',
      (f: DataView) => f.setBigUint64(9, 100_000_000n + 2n ** 32n, true),
      'sells a different amount than the order',
    ],
    [
      'a quote one unit lower',
      (f: DataView) => f.setBigUint64(17, 1_673_891_796n, true),
      'carries a different quote than the reply states',
    ],
    ['a platform fee', (f: DataView) => f.setUint16(27, 1, true), 'takes a platform fee'],
    [
      'a platform fee set only in its high byte',
      (f: DataView) => f.setUint16(27, 256, true),
      'takes a platform fee',
    ],
    ['a fee on a better price', (f: DataView) => f.setUint16(29, 1, true), 'takes a platform fee'],
    [
      'a fee on a better price set only in its high byte',
      (f: DataView) => f.setUint16(29, 256, true),
      'takes a platform fee',
    ],
  ])('%s inside the instruction is refused', async (_name, edit, reason) => {
    const found = await refusals('shared-usdc-sol', (b) => withSwapData(b, edit));
    expect(found).toEqual([{ where: 'swap', reason }]);
  });

  test('looser slippage inside the instruction than the order allows is refused', async () => {
    const found = await refusals(
      'shared-usdc-sol',
      (b) => withSwapData(b, (f) => f.setUint16(25, 51, true)),
      {
        minimumOutputAmount: 1n,
      },
    );
    expect(found).toEqual([
      { where: 'swap', reason: "allows 51 bps of slippage, more than the order's limit" },
    ]);
  });

  test('the floor is read from this shape at its own offsets, to the unit', async () => {
    const build = await load('shared-usdc-sol');
    const enforced = (1_673_891_797n * 9_950n) / 10_000n;
    expect((await verify('shared-usdc-sol', build, { minimumOutputAmount: enforced })).kind).toBe(
      'ok',
    );
    const found = await refusals('shared-usdc-sol', (b) => b, {
      minimumOutputAmount: enforced + 1n,
    });
    expect(found).toEqual([
      {
        where: 'swap',
        reason: `could pay out as little as ${enforced}, below the order's floor of ${enforced + 1n}`,
      },
    ]);
  });

  test.each([
    [
      'data one byte too short for this shape',
      (b: SwapBuild) => ({
        ...b,
        swapInstruction: { ...b.swapInstruction, data: b.swapInstruction.data.slice(0, 34) },
      }),
    ],
    [
      'one account too few for this shape',
      (b: SwapBuild) => ({
        ...b,
        swapInstruction: {
          ...b.swapInstruction,
          accounts: b.swapInstruction.accounts.slice(0, 11),
        },
      }),
    ],
  ])('%s is refused', async (_name, change) => {
    expect(await refusals('shared-usdc-sol', change)).toEqual([
      { where: 'swap', reason: 'not the expected kind of swap instruction' },
    ]);
  });

  test('the wallet is named once only, as the authority', async () => {
    // In this shape the exchanges are handed the program's accounts, not the wallet's.
    const build = await load('shared-usdc-sol');
    expect(build.swapInstruction.accounts.filter((a) => a.pubkey === WALLET)).toHaveLength(1);
  });
});

test('a wallet or token that is not an address is refused before anything is derived', async () => {
  const build = SEALED_REPLY;
  expect(await verify('usdc-sol', build, {}, 'nope')).toEqual({
    kind: 'err',
    error: [{ where: 'wallet', reason: 'not a Solana address' }],
  });
  expect(await verify('usdc-sol', build, { inputMint: 'USDC' })).toEqual({
    kind: 'err',
    error: [{ where: 'order.inputMint', reason: 'not a Solana address' }],
  });
  expect(await verify('usdc-sol', build, { outputMint: 'nope' })).toEqual({
    kind: 'err',
    error: [{ where: 'order.outputMint', reason: 'not a Solana address' }],
  });
  // An object that reads like the right address is still not a plain string.
  const posing = new String(WRAPPED_SOL_MINT) as unknown as string;
  expect(await verify('usdc-sol', build, { outputMint: posing })).toEqual({
    kind: 'err',
    error: [{ where: 'order.outputMint', reason: 'not a Solana address' }],
  });
});

test.each([
  ['the same token on both sides', { outputMint: USDC }, 'order', 'sells and buys the same token'],
  ['nothing to sell', { inputAmount: 0n }, 'order', 'its amounts are not above zero'],
  ['a floor of nothing', { minimumOutputAmount: 0n }, 'order', 'its amounts are not above zero'],
  ['less than nothing to sell', { inputAmount: -1n }, 'order', 'its amounts are not above zero'],
  [
    'a floor below nothing',
    { minimumOutputAmount: -1n },
    'order',
    'its amounts are not above zero',
  ],
  [
    'a ceiling below its floor',
    { maximumOutputAmount: 165_999_999n },
    'order',
    'its ceiling is below its floor',
  ],
  [
    'more to sell than a token amount can be',
    { inputAmount: 2n ** 64n },
    'order',
    'its amounts are not token amounts',
  ],
  [
    'a floor larger than a token amount can be',
    { minimumOutputAmount: 10n ** 300n, maximumOutputAmount: 10n ** 301n },
    'order',
    'its amounts are not token amounts',
  ],
  [
    'a ceiling larger than a token amount can be',
    { maximumOutputAmount: 2n ** 64n },
    'order',
    'its amounts are not token amounts',
  ],
  [
    'an amount that is a number, not a whole token amount',
    { inputAmount: 10_000_000 as unknown as bigint },
    'order',
    'its amounts are not token amounts',
  ],
  [
    'a floor that is a number, not a whole token amount',
    { minimumOutputAmount: 166_000_000 as unknown as bigint },
    'order',
    'its amounts are not token amounts',
  ],
  [
    'a floor that is not a number at all',
    { minimumOutputAmount: Number.NaN as unknown as bigint },
    'order',
    'its amounts are not token amounts',
  ],
  [
    'a ceiling that is a number, not a whole token amount',
    { maximumOutputAmount: 332_000_000 as unknown as bigint },
    'order',
    'its amounts are not token amounts',
  ],
  [
    'an id that is not text',
    { id: { toString: () => 't:1' } as unknown as string },
    'order.id',
    'not text',
  ],
  [
    'a slippage limit that is not a number',
    { maxSlippageBps: Number.NaN },
    'order.maxSlippageBps',
    'not a whole number of hundredths of a percent',
  ],
  [
    'a slippage limit with a fraction',
    { maxSlippageBps: 50.5 },
    'order.maxSlippageBps',
    'not a whole number of hundredths of a percent',
  ],
  [
    'a slippage limit above the whole amount',
    { maxSlippageBps: 10_001 },
    'order.maxSlippageBps',
    'not a whole number of hundredths of a percent',
  ],
  [
    'a slippage limit below zero',
    { maxSlippageBps: -1 },
    'order.maxSlippageBps',
    'not a whole number of hundredths of a percent',
  ],
])('an order with %s is refused before the reply is looked at', async (_name, over, where, reason) => {
  expect(await verify('usdc-sol', SEALED_REPLY, over)).toEqual({
    kind: 'err',
    error: [{ where, reason }],
  });
});

test('only the fields of an order are kept, whatever else was put on it', async () => {
  const withMore = { ...ORDERS['usdc-sol'], extra: { anything: [1, 2, 3] } };
  const result = await verifySwapInstructions({
    order: withMore,
    build: await load('usdc-sol'),
    wallet: WALLET,
    maxComputeUnitPrice: MAX_PRICE,
  });
  expect(result.kind === 'ok' && result.value.order).toStrictEqual(ORDERS['usdc-sol']);
});

test('a stated quote that is a number, not a whole token amount, is refused', async () => {
  const build = await load('usdc-sol');
  const result = await verify('usdc-sol', {
    ...build,
    quotedOutputAmount: Number(build.quotedOutputAmount) as unknown as bigint,
  });
  expect(result).toEqual({
    kind: 'err',
    error: [{ where: 'quote', reason: 'not a token amount' }],
  });
});

test('the largest token amount there is makes an order', async () => {
  const result = await verify('usdc-sol', await load('usdc-sol'), {
    maximumOutputAmount: 2n ** 64n - 1n,
  });
  expect(result.kind).toBe('ok');
});

test('a fee limit that is not a whole number is refused before the reply is looked at', async () => {
  const result = await verifySwapInstructions({
    order: ORDERS['usdc-sol'],
    build: SEALED_REPLY,
    wallet: WALLET,
    maxComputeUnitPrice: 200_000 as unknown as bigint,
  });
  expect(result).toEqual({
    kind: 'err',
    error: [{ where: 'fee limit', reason: 'not a whole number' }],
  });
});

test('a ceiling equal to the floor is an order, and the quote is then held to it', async () => {
  const found = await refusals('usdc-sol', (b) => b, {
    minimumOutputAmount: 166_000_000n,
    maximumOutputAmount: 166_000_000n,
  });
  expect(found).toEqual([
    { where: 'swap', reason: "quotes 167237896, above the order's ceiling of 166000000" },
  ]);
});

describe('a reply too large to be a transaction', () => {
  test('the limits are the size of a version-0 transaction and the tables that fit in one', () => {
    expect([MAX_TRANSACTION_BYTES, MAX_LOOKUP_TABLES]).toEqual([1232, 36]);
  });

  const padded = (ix: SwapInstruction, total: number): SwapInstruction => ({
    ...ix,
    accounts: [
      ...ix.accounts,
      ...Array.from({ length: total - ix.accounts.length - ix.data.length }, () =>
        account(STRANGER),
      ),
    ],
  });
  const tooLarge = 'too large to fit in a transaction';

  test('a swap instruction that just fits is read, and one byte more is not', async () => {
    const build = await load('usdc-sol');
    const fits = {
      ...build,
      swapInstruction: padded(build.swapInstruction, MAX_TRANSACTION_BYTES),
    };
    expect((await verify('usdc-sol', fits)).kind).toBe('ok');
    const over = {
      ...build,
      swapInstruction: padded(build.swapInstruction, MAX_TRANSACTION_BYTES + 1),
    };
    expect(await verify('usdc-sol', over)).toEqual({
      kind: 'err',
      error: [{ where: 'swap', reason: tooLarge }],
    });
  });

  test.each([
    ['accounts', { accounts: unreadable<SwapInstruction['accounts'][number]>(2_000_000) }],
    ['data', { data: unreadableBytes(8 * 1024 * 1024) }],
  ])('a swap instruction with far too many %s is refused without being copied', async (_n, over) => {
    const found = await refusals('usdc-sol', (b) => ({
      ...b,
      swapInstruction: { ...b.swapInstruction, ...over },
    }));
    expect(found).toEqual([{ where: 'swap', reason: tooLarge }]);
  });

  const oversized: readonly (readonly [string, (ix: SwapInstruction) => SwapInstruction])[] = [
    ['data', (ix) => ({ ...ix, data: unreadableBytes(MAX_TRANSACTION_BYTES + 1) })],
    [
      'accounts',
      (ix) => ({ ...ix, accounts: unreadable<SwapInstruction['accounts'][number]>(2_000_000) }),
    ],
  ];
  test.each(
    oversized,
  )('the same holds for the fee and cleanup instructions, by their %s', async (_name, huge) => {
    const build = await load('sol-usdc');
    const [fee] = build.computeBudgetInstructions;
    if (fee === undefined || build.cleanupInstruction === null) throw new Error('fixture changed');
    expect(await verify('sol-usdc', { ...build, computeBudgetInstructions: [huge(fee)] })).toEqual({
      kind: 'err',
      error: [{ where: 'fee[0]', reason: tooLarge }],
    });
    expect(
      await verify('sol-usdc', { ...build, cleanupInstruction: huge(build.cleanupInstruction) }),
    ).toEqual({ kind: 'err', error: [{ where: 'cleanup', reason: tooLarge }] });
  });

  test.each(
    oversized,
  )('and for a setup instruction in any of the six places, by its %s', async (_name, huge) => {
    const build = withSetup(await load('sol-usdc'), await createFor(WALLET, USDT));
    expect(build.setupInstructions).toHaveLength(MAX_SETUP_INSTRUCTIONS);
    for (const place of build.setupInstructions.keys()) {
      const changed = {
        ...build,
        setupInstructions: build.setupInstructions.map((ix, i) => (i === place ? huge(ix) : ix)),
      };
      expect(await verify('sol-usdc', changed)).toEqual({
        kind: 'err',
        error: [{ where: `setup[${place}]`, reason: tooLarge }],
      });
    }
  });

  test('a program that is not an address is refused without being quoted back', async () => {
    const megabyte = 'x'.repeat(1024 * 1024);
    const named = (ix: SwapInstruction, programId: string): SwapInstruction => ({
      ...ix,
      programId,
    });
    const reason = 'its program is not a Solana address';
    const build = await load('sol-usdc');
    const [fee] = build.computeBudgetInstructions;
    if (fee === undefined || build.cleanupInstruction === null) throw new Error('fixture changed');
    const cleanup = build.cleanupInstruction;
    const cases: readonly (readonly [string, SwapBuild])[] = [
      ['fee[0]', { ...build, computeBudgetInstructions: [named(fee, megabyte)] }],
      [
        'setup[3]',
        {
          ...build,
          setupInstructions: build.setupInstructions.map((ix, i) =>
            i === 3 ? named(ix, megabyte) : ix,
          ),
        },
      ],
      ['swap', { ...build, swapInstruction: named(build.swapInstruction, 'nope') }],
      ['cleanup', { ...build, cleanupInstruction: named(cleanup, megabyte) }],
    ];
    for (const [where, changed] of cases) {
      expect(await verify('sol-usdc', changed)).toEqual({
        kind: 'err',
        error: [{ where, reason }],
      });
    }
  });

  test('an account that is not an address is refused, wherever in the route it sits', async () => {
    const notAnAddress = [
      { where: 'swap', reason: 'names an account that is not a Solana address' },
    ];
    for (const pubkey of ['nope', 'x'.repeat(1024 * 1024)]) {
      expect(await refusals('usdc-sol', (b) => withSwapAccount(b, 40, pubkey))).toEqual(
        notAnAddress,
      );
    }
    const gapped = await refusals('usdc-sol', (b) => {
      const accounts = [...b.swapInstruction.accounts];
      delete accounts[40];
      return { ...b, swapInstruction: { ...b.swapInstruction, accounts } };
    });
    expect(gapped).toEqual(notAnAddress);
  });

  test('a list with nothing in one of its places is refused, not read past', async () => {
    const build = await load('usdc-sol');
    expect(
      await verify('usdc-sol', { ...build, setupInstructions: new Array<SwapInstruction>(3) }),
    ).toEqual({ kind: 'err', error: [{ where: 'setup[0]', reason: 'is missing' }] });
    const tables = [...build.lookupTableAddresses];
    delete tables[1];
    for (const lookupTableAddresses of [tables, [...build.lookupTableAddresses, 'nope']]) {
      expect(await verify('usdc-sol', { ...build, lookupTableAddresses })).toEqual({
        kind: 'err',
        error: [{ where: 'lookup tables', reason: 'names a table that is not a Solana address' }],
      });
    }
  });

  test('account flags that are not true are handed on as false', async () => {
    const build = await load('usdc-sol');
    const accounts = build.swapInstruction.accounts.map((a, i) =>
      i === 40
        ? { ...a, isSigner: 'no' as unknown as boolean, isWritable: 1 as unknown as boolean }
        : a,
    );
    const result = await verify('usdc-sol', {
      ...build,
      swapInstruction: { ...build.swapInstruction, accounts },
    });
    if (result.kind !== 'ok') throw new Error(JSON.stringify(result.error));
    const swap = result.value.instructions.find((ix) => ix.programId === JUPITER_SWAP_PROGRAM);
    expect(swap?.accounts[40]).toEqual({
      pubkey: build.swapInstruction.accounts[40]?.pubkey,
      isSigner: false,
      isWritable: false,
    });
  });

  test(`${MAX_LOOKUP_TABLES} lookup tables are handed on and one more is refused unread`, async () => {
    const build = await load('usdc-sol');
    const full = Array.from({ length: MAX_LOOKUP_TABLES }, () => STRANGER);
    const result = await verify('usdc-sol', { ...build, lookupTableAddresses: full });
    expect(result.kind === 'ok' && result.value.lookupTableAddresses).toEqual(full);
    const over = { ...build, lookupTableAddresses: unreadable<string>(MAX_LOOKUP_TABLES + 1) };
    expect(await verify('usdc-sol', over)).toEqual({
      kind: 'err',
      error: [{ where: 'lookup tables', reason: `more than ${MAX_LOOKUP_TABLES} lookup tables` }],
    });
  });
});

describe('objects that answer differently each time they are asked', () => {
  const counting = <T extends object>(target: T, reads: Record<string, number>): T =>
    new Proxy(target, {
      get: (inner, key) => {
        if (typeof key === 'string') reads[key] = (reads[key] ?? 0) + 1;
        return Reflect.get(inner, key);
      },
    });
  // Reports its true length the first time and a longer one ever after.
  const growing = <T extends object>(target: T, trueLength: number): T => {
    let asked = 0;
    return new Proxy(target, {
      get: (inner, key) => {
        if (key === 'length') {
          asked += 1;
          return asked === 1 ? trueLength : trueLength + 5_000;
        }
        if (key === Symbol.iterator) throw new Error('the list was walked instead of counted');
        return Reflect.get(inner, key);
      },
    });
  };

  // Reads like the real thing except for what it says its length is.
  const sized = <T extends object>(real: T, length: unknown): T =>
    new Proxy(real, {
      get: (inner, key) => (key === 'length' ? length : Reflect.get(inner, key)),
    });
  const shared = new ArrayBuffer(9);
  Object.assign(shared, { [Symbol.toPrimitive]: () => 0 });

  test.each([
    ['text', '79'],
    ['a fraction', 79.5],
    ['below nothing', -1],
    ['not a number', Number.NaN],
    ['an object that reads as nothing', { valueOf: (): number => 0 }],
    ['a buffer that reads as nothing', shared],
    ['missing', undefined],
  ])('a length that is %s is not counted to', async (_name, length) => {
    const build = await load('sol-usdc');
    const { accounts, data } = build.swapInstruction;
    // Only the refusals are compared: an object with a length like these is not one to hand a
    // matcher, which walks whatever it is given if the check ever lets one through.
    const found = async (changed: SwapBuild) => {
      const result = await verify('sol-usdc', changed);
      return result.kind === 'err' ? result.error : 'accepted';
    };
    for (const part of [
      { accounts: sized([...accounts], length) },
      { data: sized(new Uint8Array(data), length) },
    ]) {
      expect(
        await found({ ...build, swapInstruction: { ...build.swapInstruction, ...part } }),
      ).toEqual([{ where: 'swap', reason: 'is not in the form of an instruction' }]);
    }
    const lists = [
      ['fee', { computeBudgetInstructions: sized([...build.computeBudgetInstructions], length) }],
      ['setup', { setupInstructions: sized([...build.setupInstructions], length) }],
      ['other', { otherInstructions: sized([...build.otherInstructions], length) }],
      ['lookup tables', { lookupTableAddresses: sized([...build.lookupTableAddresses], length) }],
    ] as const;
    for (const [where, part] of lists) {
      expect(await found({ ...build, ...part })).toEqual([{ where, reason: 'is not a list' }]);
    }
  });

  test('an instruction with a part missing, or missing altogether, is refused', async () => {
    const build = await load('sol-usdc');
    const refused = (where: string, reason: string) => ({
      kind: 'err',
      error: [{ where, reason }],
    });
    const bare = { programId: JUPITER_SWAP_PROGRAM } as unknown as SwapInstruction;
    expect(await verify('sol-usdc', { ...build, swapInstruction: bare })).toEqual(
      refused('swap', 'is not in the form of an instruction'),
    );
    const gone = [undefined, null] as unknown as SwapInstruction[];
    for (const nothing of gone) {
      expect(await verify('sol-usdc', { ...build, swapInstruction: nothing })).toEqual(
        refused('swap', 'is missing'),
      );
      expect(
        await verify('sol-usdc', {
          ...build,
          setupInstructions: build.setupInstructions.map((ix, i) => (i === 1 ? nothing : ix)),
        }),
      ).toEqual(refused('setup[1]', 'is missing'));
    }
    expect(
      await verify('sol-usdc', {
        ...build,
        cleanupInstruction: undefined as unknown as SwapInstruction,
      }),
    ).toEqual(refused('cleanup', 'is missing'));
    const noTip = await verify('sol-usdc', {
      ...build,
      tipInstruction: undefined as unknown as null,
    });
    expect(noTip).toEqual(refused('tip', 'the reply carries a tip instruction'));
  });

  test('each part of the reply, and of an instruction, is read from the caller once', async () => {
    const build = await load('sol-usdc');
    const replyReads: Record<string, number> = {};
    const swapReads: Record<string, number> = {};
    const listReads: Record<string, Record<string, number>> = {};
    const counted = <T extends object>(name: string, list: T): T => {
      const reads: Record<string, number> = {};
      listReads[name] = reads;
      return counting(list, reads);
    };
    const { accounts, data } = build.swapInstruction;
    const result = await verify(
      'sol-usdc',
      counting(
        {
          ...build,
          computeBudgetInstructions: counted('fee', [...build.computeBudgetInstructions]),
          setupInstructions: counted('setup', [...build.setupInstructions]),
          otherInstructions: counted('other', [...build.otherInstructions]),
          lookupTableAddresses: counted('tables', [...build.lookupTableAddresses]),
          swapInstruction: counting(
            {
              ...build.swapInstruction,
              accounts: counted('accounts', [...accounts]),
              data: counted('data', new Uint8Array(data)),
            },
            swapReads,
          ),
        },
        replyReads,
      ),
    );
    expect(result.kind).toBe('ok');
    const lengthsAsked = Object.entries(listReads).map(([name, { length }]) => [name, length]);
    expect(Object.fromEntries(lengthsAsked)).toEqual({
      fee: 1,
      setup: 1,
      other: 1,
      tables: 1,
      accounts: 1,
      data: 1,
    });
    expect(replyReads).toEqual({
      computeBudgetInstructions: 1,
      setupInstructions: 1,
      swapInstruction: 1,
      cleanupInstruction: 1,
      otherInstructions: 1,
      tipInstruction: 1,
      lookupTableAddresses: 1,
      quotedOutputAmount: 1,
    });
    expect(swapReads).toEqual({ programId: 1, accounts: 1, data: 1 });
  });

  test('a list that grows after it was counted is copied only as far as it was counted', async () => {
    const build = await load('sol-usdc');
    const expected = await verify('sol-usdc', build);
    expect(expected.kind).toBe('ok');
    const { accounts, data } = build.swapInstruction;
    const grown: SwapBuild = {
      ...build,
      computeBudgetInstructions: growing(
        [...build.computeBudgetInstructions],
        build.computeBudgetInstructions.length,
      ),
      setupInstructions: growing([...build.setupInstructions], build.setupInstructions.length),
      lookupTableAddresses: growing(
        [...build.lookupTableAddresses],
        build.lookupTableAddresses.length,
      ),
      swapInstruction: {
        ...build.swapInstruction,
        accounts: growing([...accounts], accounts.length),
        data: growing(new Uint8Array(data), data.length),
      },
    };
    expect(await verify('sol-usdc', grown)).toEqual(expected);
  });
});

describe('what is judged is what was handed in', () => {
  type Loose<T> = T extends Uint8Array | bigint | string | number | boolean | null
    ? T
    : { -readonly [K in keyof T]: Loose<T[K]> };
  const hand = async (name: Name): Promise<Loose<VerifySwapInput>> => ({
    order: { ...ORDERS[name] },
    build: (await load(name)) as Loose<SwapBuild>,
    wallet: WALLET,
    maxComputeUnitPrice: MAX_PRICE,
  });
  const payStranger = (): Loose<SwapInstruction> =>
    instruction(
      SYSTEM_PROGRAM,
      [2, 0, 0, 0, ...u64(1n)],
      WALLET,
      STRANGER,
    ) as Loose<SwapInstruction>;

  // Changes every object the caller still holds, in place first and then by replacing it.
  const spoil = (input: Loose<VerifySwapInput>): void => {
    const { build, order } = input;
    for (const ix of [
      ...build.computeBudgetInstructions,
      ...build.setupInstructions,
      build.swapInstruction,
      ...(build.cleanupInstruction === null ? [] : [build.cleanupInstruction]),
    ]) {
      ix.data.fill(0xff);
      for (const named of ix.accounts) {
        named.pubkey = STRANGER;
        named.isSigner = true;
      }
      ix.accounts.push(account(STRANGER, true, true));
      ix.programId = STRANGER;
    }
    build.computeBudgetInstructions.push(payStranger());
    build.setupInstructions.length = 0;
    build.otherInstructions.push(payStranger());
    build.lookupTableAddresses.length = 0;
    build.lookupTableAddresses.push(STRANGER);
    build.tipInstruction = payStranger();
    build.swapInstruction = payStranger();
    build.cleanupInstruction = build.cleanupInstruction === null ? payStranger() : null;
    build.quotedOutputAmount = 1n;
    order.inputAmount = 1n;
    order.minimumOutputAmount = 10n ** 18n;
    order.maximumOutputAmount = 1n;
    order.inputMint = STRANGER;
    order.maxSlippageBps = 9_999;
    input.order = { ...order, outputMint: STRANGER };
    input.build = { ...build, setupInstructions: [], lookupTableAddresses: [] };
    input.wallet = STRANGER;
    input.maxComputeUnitPrice = 0n;
  };

  test.each(
    Object.keys(ORDERS) as Name[],
  )('%s: spoiling everything during the check or after it changes nothing', async (name) => {
    const expected = await verifySwapInstructions(await hand(name));
    expect(expected.kind).toBe('ok');

    const during = await hand(name);
    const pending = verifySwapInstructions(during);
    spoil(during);
    expect(await pending).toEqual(expected);

    const after = await hand(name);
    const done = await verifySwapInstructions(after);
    spoil(after);
    expect(done).toEqual(expected);
  });

  test.each([
    [
      'extra instructions taken out again',
      (input: Loose<VerifySwapInput>) => input.build.otherInstructions.push(payStranger()),
      (input: Loose<VerifySwapInput>) => {
        input.build.otherInstructions.length = 0;
      },
      ['other'],
    ],
    [
      'a tip taken out again',
      (input: Loose<VerifySwapInput>) => {
        input.build.tipInstruction = payStranger();
      },
      (input: Loose<VerifySwapInput>) => {
        input.build.tipInstruction = null;
      },
      ['tip'],
    ],
    [
      'the fee limit raised',
      (input: Loose<VerifySwapInput>) => {
        input.maxComputeUnitPrice = 1n;
      },
      (input: Loose<VerifySwapInput>) => {
        input.maxComputeUnitPrice = 10n ** 18n;
      },
      ['fee[0]'],
    ],
    [
      'the stated quote put right',
      (input: Loose<VerifySwapInput>) => {
        input.build.quotedOutputAmount += 1n;
      },
      (input: Loose<VerifySwapInput>) => {
        input.build.quotedOutputAmount -= 1n;
      },
      ['swap'],
    ],
    [
      'the wallet put right',
      (input: Loose<VerifySwapInput>) => {
        input.wallet = STRANGER;
      },
      (input: Loose<VerifySwapInput>) => {
        input.wallet = WALLET;
      },
      ['setup[0]', 'swap', 'cleanup'],
    ],
  ])('a reply refused as handed in stays refused with %s during the check', async (_name, breakIt, mendIt, where) => {
    const untouched = await hand('usdc-sol');
    breakIt(untouched);
    const expected = await verifySwapInstructions(untouched);
    if (expected.kind !== 'err') throw new Error('the broken reply was accepted');
    expect([...new Set(expected.error.map((v) => v.where))]).toEqual(where);

    const input = await hand('usdc-sol');
    breakIt(input);
    const pending = verifySwapInstructions(input);
    mendIt(input);
    expect(await pending).toEqual(expected);
  });
});

test('every problem is reported, not only the first', async () => {
  const found = await refusals('usdc-sol', (b) => ({
    ...withSwapAccount(b, 2, STRANGER),
    tipInstruction: instruction(SYSTEM_PROGRAM, [2, 0, 0, 0, ...u64(1n)], WALLET, STRANGER),
    setupInstructions: [instruction(JUPITER_SWAP_PROGRAM, [1], WALLET)],
  }));
  expect(found.map((v) => v.where)).toEqual(['setup[0]', 'swap', 'tip']);
});
