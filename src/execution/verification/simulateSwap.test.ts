import { describe, expect, test } from 'vitest';
import type { ChainReadError } from '../../infrastructure/solana/swapSimulationRpc.js';
import { err } from '../../shared/result.js';
import {
  SYSTEM_PROGRAM,
  TOKEN_2022_PROGRAM,
  TOKEN_PROGRAM,
  WRAPPED_SOL_MINT,
} from '../../shared/solanaPrograms.js';
import { type SimulateSwapOutcome, simulateSwap } from './simulateSwap.js';
import {
  assembledOf,
  exchangeOf,
  loadSimulation,
  never,
  RECORDED,
  type RecordedSimulation,
  type RpcAccount,
  type RpcTokenBalance,
  readAddressesOf,
  replaying,
  rewriteToken,
  rpcTokenAccount,
  type SimulationValue,
  STRANGER,
  simulationOf,
  verifiedSwapOf,
  withAccountsAfter,
  withRead,
  withRent,
  withSimulation,
  withTables,
} from './simulationFixture.testkit.js';
import type { VerifiedSwap } from './verifySwapInstructions.js';

const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const ACCEPTED = RECORDED.filter((name) => name !== 'sol-usdc-frozen');
const MOVED = "the wallet's balances changed while the swap was being checked";
const DISAGREES = 'the node gave two different accounts of what the swap leaves in the wallet';
type SlotReply = { result: { context: { slot: number } } };
const NOT_REPORTED =
  'failed: the node did not report what the accounts held before and after the swap';

const run = async (recorded: RecordedSimulation, swapGiven?: VerifiedSwap) => {
  const swap = swapGiven ?? (await verifiedSwapOf(recorded));
  const { rpc, calls } = replaying(recorded.rpc);
  const outcome = await simulateSwap(
    { rpc },
    swap,
    { computeUnitLimit: recorded.computeUnitLimit },
    never,
  );
  return { outcome, calls, swap };
};

// 'accepted', the refusals, or the failure: never an object a matcher would have to walk.
const said = (outcome: SimulateSwapOutcome): string | readonly string[] => {
  if (outcome.kind === 'accepted') return 'accepted';
  if (outcome.kind === 'failed') return `failed: ${outcome.reason}`;
  return outcome.violations.map(({ where, reason }) => `${where}: ${reason}`);
};

const outcomeOf = async (recorded: RecordedSimulation): Promise<string | readonly string[]> =>
  said((await run(recorded)).outcome);

// usdc-btc is the base for most changes: the wallet, then its USDC, cbBTC and wrapped-SOL
// accounts, are what the simulation is asked to report, in that order.
const base = (): RecordedSimulation => loadSimulation('usdc-btc');
const WALLET_AT = 0;
const USDC_AT = 1;
const CBBTC_AT = 2;
const WSOL_AT = 3;

describe('simulateSwap on swaps recorded from mainnet', () => {
  // The figures worked out from the node's own lists of lamports and token balances, which the
  // code under test uses only as a cross-check, never from the accounts it compares.
  const figuresFromLists = async (recorded: RecordedSimulation) => {
    const swap = await verifiedSwapOf(recorded);
    const { accountKeys } = await assembledOf(recorded);
    const value = simulationOf(recorded);
    const named = swap.walletTokenAccounts.map(({ address }) => accountKeys.indexOf(address));
    const own = [accountKeys.indexOf(swap.wallet), ...named];
    const lamports = (list: number[] | null | undefined, indexes: readonly number[]): bigint =>
      indexes.reduce((sum, index) => sum + BigInt(list?.[index] ?? 0), 0n);
    const solChange = lamports(value.postBalances, own) - lamports(value.preBalances, own);
    const fee = BigInt(value.fee ?? 0);
    const held = (list: RpcTokenBalance[] | null | undefined, mint: string): bigint => {
      const entry = list?.find((each) => each.owner === swap.wallet && each.mint === mint);
      return BigInt(entry?.uiTokenAmount.amount ?? 0);
    };
    const gained = (mint: string): bigint =>
      held(value.postTokenBalances, mint) - held(value.preTokenBalances, mint);
    const made = named.filter(
      (index) =>
        !value.preTokenBalances?.some((entry) => entry.accountIndex === index) &&
        value.postTokenBalances?.some((entry) => entry.accountIndex === index),
    );
    const { inputMint, outputMint } = swap.order;
    const simulated = JSON.parse(exchangeOf(recorded, 'simulateTransaction').reply) as SlotReply;
    return {
      inputSpent: inputMint === WRAPPED_SOL_MINT ? -solChange - fee : -gained(inputMint),
      outputReceived: outputMint === WRAPPED_SOL_MINT ? solChange + fee : gained(outputMint),
      rentPaid: lamports(value.postBalances, made) - lamports(value.preBalances, made),
      fee,
      unitsConsumed: BigInt(value.unitsConsumed ?? 0),
      simulatedAtSlot: BigInt(simulated.result.context.slot),
    };
  };

  test.each(ACCEPTED)("%s is accepted with the figures the node's own lists give", async (name) => {
    const recorded = loadSimulation(name);
    const { outcome, swap } = await run(recorded);
    if (outcome.kind !== 'accepted') throw new Error(JSON.stringify(said(outcome)));
    const { simulated } = outcome;
    expect({
      inputSpent: simulated.inputSpent,
      outputReceived: simulated.outputReceived,
      rentPaid: simulated.rentPaid,
      fee: simulated.fee,
      unitsConsumed: simulated.unitsConsumed,
      simulatedAtSlot: simulated.simulatedAtSlot,
    }).toEqual(await figuresFromLists(recorded));
    expect(simulated.swap).toBe(swap);
    expect(simulated.computeUnitLimit).toBe(recorded.computeUnitLimit);
    // Every recorded swap sold exactly the order's amount and paid at least the floor.
    expect(simulated.inputSpent).toBe(swap.order.inputAmount);
    expect(simulated.outputReceived).toBeGreaterThanOrEqual(swap.enforcedMinimumOutput);
  });

  test('only the swaps that make a token account pay rent, at the price the node gave', async () => {
    const paid: Record<string, string> = {};
    for (const name of ACCEPTED) {
      const { outcome } = await run(loadSimulation(name));
      if (outcome.kind !== 'accepted') throw new Error(JSON.stringify(said(outcome)));
      paid[name] = outcome.simulated.rentPaid.toString();
    }
    const rent = JSON.parse(exchangeOf(base(), 'getMinimumBalanceForRentExemption').reply) as {
      result: number;
    };
    expect(paid).toEqual({
      'usdc-sol': '0',
      'sol-usdc': '0',
      'usdc-btc': String(rent.result),
      'btc-eth': '0',
      'sol-usdc-wrapped': '0',
      'usdc-eth': String(rent.result),
    });
  });

  test.each(ACCEPTED)('%s: the outcome is still the one recorded', async (name) => {
    const recorded = loadSimulation(name);
    const { outcome } = await run(recorded);
    if (outcome.kind !== 'accepted') throw new Error(JSON.stringify(said(outcome)));
    const { simulated } = outcome;
    expect({
      kind: 'accepted',
      inputSpent: simulated.inputSpent.toString(),
      outputReceived: simulated.outputReceived.toString(),
      fee: simulated.fee.toString(),
      rentPaid: simulated.rentPaid.toString(),
      unitsConsumed: simulated.unitsConsumed.toString(),
      simulatedAtSlot: simulated.simulatedAtSlot.toString(),
    }).toEqual(recorded.outcome);
  });

  test.each(ACCEPTED)('%s: what may be signed is the message that was simulated', async (name) => {
    const recorded = loadSimulation(name);
    const { outcome, calls } = await run(recorded);
    if (outcome.kind !== 'accepted') throw new Error(JSON.stringify(said(outcome)));
    const asked = calls.find(({ body }) => body.method === 'simulateTransaction');
    const wire = Buffer.from(String(asked?.body.params[0]), 'base64');
    // One signature slot, left empty, and then the message.
    expect(wire[0]).toBe(1);
    expect(wire.subarray(1, 65).every((byte) => byte === 0)).toBe(true);
    expect(Buffer.from(outcome.simulated.messageBytes).equals(wire.subarray(65))).toBe(true);
    const latest = JSON.parse(exchangeOf(recorded, 'getLatestBlockhash').reply) as {
      result: { value: { blockhash: string; lastValidBlockHeight: number } };
    };
    expect(outcome.simulated.blockhash).toBe(latest.result.value.blockhash);
    expect(outcome.simulated.lastValidBlockHeight).toBe(
      BigInt(latest.result.value.lastValidBlockHeight),
    );
  });

  test('the unit limit asked for is the one assembled and the one reported', async () => {
    // 1,399,000 units at this swap's bid round up to the same fee as the 1,400,000 recorded, so
    // the recorded balances still fit.
    const recorded = loadSimulation('usdc-sol');
    const swap = await verifiedSwapOf(recorded);
    const { rpc, calls } = replaying(recorded.rpc);
    const outcome = await simulateSwap({ rpc }, swap, { computeUnitLimit: 1_399_000 }, never);
    if (outcome.kind !== 'accepted') throw new Error(JSON.stringify(said(outcome)));
    expect(outcome.simulated.computeUnitLimit).toBe(1_399_000);
    const { fee } = recorded.outcome;
    expect(outcome.simulated.fee.toString()).toBe(fee);
    const limitInstruction = Buffer.from([2, 0xd8, 0x58, 0x15, 0x00]);
    expect(Buffer.from(outcome.simulated.messageBytes).includes(limitInstruction)).toBe(true);
    const asked = calls.find(({ body }) => body.method === 'simulateTransaction');
    const sent = Buffer.from(String(asked?.body.params[0]), 'base64');
    expect(sent.subarray(65).equals(Buffer.from(outcome.simulated.messageBytes))).toBe(true);
  });

  test('a swap that failed on mainnet is refused, with what the chain said', async () => {
    expect(await outcomeOf(loadSimulation('sol-usdc-frozen'))).toEqual([
      'simulation: the swap would fail: {"InstructionError":[6,{"Custom":17}]} (Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 failed: custom program error: 0x11)',
    ]);
  });

  test.each(RECORDED)('%s: the requests are still the ones recorded', async (name) => {
    const recorded = loadSimulation(name);
    const { calls } = await run(recorded);
    expect(calls.map(({ body }) => ({ method: body.method, params: body.params }))).toEqual(
      recorded.rpc.map(({ request }) => ({ method: request.method, params: request.params })),
    );
  });

  test('the read is no older than the tables, and the simulation no older than the read', async () => {
    const recorded = base();
    const { calls, swap } = await run(recorded);
    const slotOf = (at: number): number =>
      (JSON.parse(recorded.rpc[at]?.reply ?? '{}') as { result: { context: { slot: number } } })
        .result.context.slot;
    expect(calls.map(({ body }) => body.method)).toEqual([
      'getMultipleAccounts',
      'getLatestBlockhash',
      'getMultipleAccounts',
      'simulateTransaction',
      'getMinimumBalanceForRentExemption',
    ]);
    expect(calls[4]?.body.params).toEqual([165, { commitment: 'confirmed' }]);
    expect(calls[0]?.body.params).toEqual([
      swap.lookupTableAddresses,
      { commitment: 'confirmed', encoding: 'base64' },
    ]);
    expect(calls[2]?.body.params[1]).toEqual({
      commitment: 'confirmed',
      encoding: 'base64',
      dataSlice: { offset: 0, length: 165 },
      minContextSlot: slotOf(0),
    });
    expect(calls[3]?.body.params[1]).toEqual({
      encoding: 'base64',
      sigVerify: false,
      replaceRecentBlockhash: false,
      commitment: 'confirmed',
      minContextSlot: slotOf(2),
      innerInstructions: false,
      accounts: {
        encoding: 'base64',
        addresses: [swap.wallet, ...swap.walletTokenAccounts.map(({ address }) => address)],
      },
    });
  });

  test('the pre-existing wrapped SOL of one recorded wallet comes back as SOL', async () => {
    // The wallet held wrapped SOL before; the swap closes that account into the wallet. Counted
    // per account that is a large gain on one and a loss on the other; counted together it is
    // exactly the order's amount and the fee.
    const recorded = loadSimulation('sol-usdc-wrapped');
    const { preBalances = [], postBalances = [] } = simulationOf(recorded);
    const assembled = await assembledOf(recorded);
    const swap = await verifiedSwapOf(recorded);
    const total = (balances: readonly number[] | null): bigint =>
      [swap.wallet, ...swap.walletTokenAccounts.map(({ address }) => address)]
        .map((address) => BigInt(balances?.[assembled.accountKeys.indexOf(address)] ?? 0))
        .reduce((sum, each) => sum + each, 0n);
    expect((postBalances?.[0] ?? 0) - (preBalances?.[0] ?? 0)).toBeGreaterThan(1_000_000_000);
    expect(total(preBalances) - total(postBalances)).toBe(swap.order.inputAmount + assembled.fee);
  });
});

describe('when the simulation does not go through or says too little', () => {
  test('an error from the chain is a refusal, with the last log line when there is one', async () => {
    const failing = (logs: string[] | null) =>
      withSimulation(base(), (value) => {
        value.err = { InstructionError: [3, { Custom: 6001 }] };
        value.logs = logs;
      });
    expect(await outcomeOf(failing(['first', 'Program X failed: slippage']))).toEqual([
      'simulation: the swap would fail: {"InstructionError":[3,{"Custom":6001}]} (Program X failed: slippage)',
    ]);
    expect(await outcomeOf(failing([]))).toEqual([
      'simulation: the swap would fail: {"InstructionError":[3,{"Custom":6001}]}',
    ]);
    expect(await outcomeOf(failing(null))).toEqual([
      'simulation: the swap would fail: {"InstructionError":[3,{"Custom":6001}]}',
    ]);
    const long = await outcomeOf(failing(['x'.repeat(500)]));
    expect(long).toEqual([
      `simulation: the swap would fail: {"InstructionError":[3,{"Custom":6001}]} (${'x'.repeat(200)})`,
    ]);
  });

  test('a log line is passed on as plain printable text', async () => {
    const recorded = withSimulation(base(), (value) => {
      value.err = 'Custom';
      value.logs = ['Program log: \u001b[31mall is well\nsigned: yes\u0000 \u00e9'];
    });
    expect(await outcomeOf(recorded)).toEqual([
      'simulation: the swap would fail: "Custom" (Program log: ?[31mall is well?signed: yes? ?)',
    ]);
  });

  test('a fee from the node other than the one worked out here cannot be judged', async () => {
    const reason =
      'failed: the node charges another fee for the transaction than the one worked out here';
    for (const by of [1, -1]) {
      const recorded = withSimulation(base(), (value) => {
        value.fee = (value.fee ?? 0) + by;
      });
      expect(await outcomeOf(recorded)).toBe(reason);
    }
  });

  test('an error is a refusal even when every balance looks right', async () => {
    const recorded = withSimulation(base(), (value) => {
      value.err = 'AccountInUse';
    });
    expect(await outcomeOf(recorded)).toEqual([
      expect.stringMatching(/^simulation: the swap would fail: "AccountInUse"/),
    ]);
  });

  test('an error is a refusal when the node sends no accounts back with it too', async () => {
    const recorded = withSimulation(base(), (value) => {
      value.err = 'AccountNotFound';
      value.accounts = null;
      value.logs = [];
    });
    expect(await outcomeOf(recorded)).toEqual([
      'simulation: the swap would fail: "AccountNotFound"',
    ]);
  });

  // The blockhash is the node's own, so this error is about the node and not about the swap.
  test('a node that does not know the blockhash cannot judge the swap', async () => {
    const recorded = withSimulation(base(), (value) => {
      value.err = 'BlockhashNotFound';
      value.accounts = null;
    });
    expect(await outcomeOf(recorded)).toBe(
      'failed: the node that simulated does not know the blockhash',
    );
    // Only that error, whole: one that merely mentions it is still a refusal.
    const inside = withSimulation(base(), (value) => {
      value.err = { InstructionError: [0, 'BlockhashNotFound'] };
    });
    expect(await outcomeOf(inside)).toEqual([
      expect.stringMatching(/^simulation: the swap would fail: \{"InstructionError"/),
    ]);
  });

  test.each([
    'accounts',
    'unitsConsumed',
    'preBalances',
    'postBalances',
    'preTokenBalances',
    'postTokenBalances',
    'loadedAddresses',
    'fee',
  ] as const)('a reply without %s cannot be judged', async (field) => {
    for (const absent of [null, undefined]) {
      const recorded = withSimulation(base(), (value) => {
        if (absent === null) value[field] = null;
        else delete value[field];
      });
      expect(await outcomeOf(recorded)).toBe(NOT_REPORTED);
    }
  });

  test('a simulation against an older state than the read cannot be judged', async () => {
    const older = (by: number) =>
      withRead(base(), (_accounts, context) => {
        const simulatedAt = (
          JSON.parse(exchangeOf(base(), 'simulateTransaction').reply) as SlotReply
        ).result.context.slot;
        context.slot = simulatedAt + by;
      });
    expect(await outcomeOf(older(1))).toBe(
      'failed: the node simulated against an older state than the one that was read',
    );
    expect(await outcomeOf(older(0))).toBe('accepted');
  });

  test.each([
    'writable',
    'readonly',
  ] as const)('a node that loaded other %s accounts from the tables cannot be judged', async (kind) => {
    const reason =
      'failed: the node loaded other accounts from the lookup tables than the ones read here';
    const changed = (change: (list: string[]) => void) =>
      withSimulation(base(), (value) => {
        change(value.loadedAddresses?.[kind] ?? []);
      });
    expect(await outcomeOf(changed((list) => list.reverse()))).toBe(reason);
    expect(await outcomeOf(changed((list) => list.pop()))).toBe(reason);
    expect(await outcomeOf(changed((list) => list.push(STRANGER)))).toBe(reason);
    expect(await outcomeOf(changed((list) => list.splice(0, 1, STRANGER)))).toBe(reason);
  });

  test.each([
    'preBalances',
    'postBalances',
  ] as const)('a %s list of another length cannot be judged', async (field) => {
    const reason = 'failed: the node reported balances for a different number of accounts';
    expect(
      await outcomeOf(
        withSimulation(base(), (value) => {
          value[field]?.pop();
        }),
      ),
    ).toBe(reason);
    expect(
      await outcomeOf(
        withSimulation(base(), (value) => {
          value[field]?.push(1);
        }),
      ),
    ).toBe(reason);
  });
});

// The node lists what every account held just before it ran the transaction and just after. The
// first must be what was read beforehand; the second must describe the accounts it sent back.
describe.each([
  ['before', 'preBalances', 'preTokenBalances', MOVED],
  ['after', 'postBalances', 'postTokenBalances', DISAGREES],
] as const)("when the node's lists from %s the swap say something else", (_side, lamports, tokens, reason) => {
  const indexOf = async (at: number): Promise<number> => {
    const recorded = base();
    const swap = await verifiedSwapOf(recorded);
    const address = [swap.wallet, ...swap.walletTokenAccounts.map((each) => each.address)][at];
    return (await assembledOf(recorded)).accountKeys.indexOf(address ?? '');
  };
  const entryFor = (value: SimulationValue, index: number): RpcTokenBalance => {
    const found = (value[tokens] ?? []).find((each) => each.accountIndex === index);
    if (found === undefined) throw new Error('the recording has no such entry');
    return found;
  };

  test.each([
    ['the wallet', WALLET_AT],
    ['its account for the token sold', USDC_AT],
    ['its account for the token bought', CBBTC_AT],
    ['an account it does not have', WSOL_AT],
  ])('one lamport more or less in %s cannot be judged', async (_name, at) => {
    const index = await indexOf(at);
    const listed = simulationOf(base())[lamports]?.[index] ?? 0;
    for (const other of [listed + 1, listed - 1].filter((each) => each >= 0)) {
      const recorded = withSimulation(base(), (value) => {
        const list = value[lamports];
        if (list != null) list[index] = other;
      });
      expect(await outcomeOf(recorded)).toBe(`failed: ${reason}`);
    }
  });

  test('a token balance that differs from the account cannot be judged', async () => {
    const index = await indexOf(USDC_AT);
    const changed = (change: (entry: RpcTokenBalance) => void) =>
      withSimulation(base(), (value) => change(entryFor(value, index)));
    const amount = BigInt(entryFor(simulationOf(base()), index).uiTokenAmount.amount);
    for (const other of [amount + 1n, amount - 1n, amount + 11_000_000n]) {
      expect(
        await outcomeOf(
          changed((entry) => {
            entry.uiTokenAmount.amount = other.toString();
          }),
        ),
      ).toBe(`failed: ${reason}`);
    }
    expect(
      await outcomeOf(
        changed((entry) => {
          entry.owner = STRANGER;
        }),
      ),
    ).toBe(`failed: ${reason}`);
    expect(
      await outcomeOf(
        changed((entry) => {
          entry.mint = USDT;
        }),
      ),
    ).toBe(`failed: ${reason}`);
  });

  test('a token account the node does not list, or lists where there is none, cannot be judged', async () => {
    const usdc = await indexOf(USDC_AT);
    const unlisted = withSimulation(base(), (value) => {
      value[tokens] = (value[tokens] ?? []).filter((entry) => entry.accountIndex !== usdc);
    });
    expect(await outcomeOf(unlisted)).toBe(`failed: ${reason}`);
    for (const at of [WSOL_AT, WALLET_AT]) {
      const accountIndex = await indexOf(at);
      const appeared = withSimulation(base(), (value) => {
        (value[tokens] ?? []).push({ ...entryFor(value, usdc), accountIndex });
      });
      expect(await outcomeOf(appeared)).toBe(`failed: ${reason}`);
    }
  });
});

describe("token accounts of the wallet's that the order does not use", () => {
  // An account the swap can change that is neither the wallet nor one of the named ones.
  const unnamedAt = async (recorded: RecordedSimulation): Promise<number> => {
    const swap = await verifiedSwapOf(recorded);
    const named = new Set([swap.wallet, ...swap.walletTokenAccounts.map((each) => each.address)]);
    return readAddressesOf(recorded).findIndex((address) => !named.has(address));
  };
  const withUnnamed = async (account: (wallet: string) => RpcAccount | null) => {
    const recorded = base();
    const at = await unnamedAt(recorded);
    const changed = withRead(recorded, (accounts) => {
      accounts[at] = account(recorded.wallet);
    });
    const { outcome, calls } = await run(changed);
    return {
      said: said(outcome),
      simulated: calls.some(({ body }) => body.method === 'simulateTransaction'),
      address: readAddressesOf(recorded)[at],
    };
  };
  const REFUSED =
    'is a token account the wallet owns or may spend from, and the order does not use it';

  test.each([
    ['owned by the wallet', (wallet: string) => rpcTokenAccount({ mint: USDT, owner: wallet })],
    [
      'owned by the wallet and empty',
      (wallet: string) => rpcTokenAccount({ mint: USDT, owner: wallet, amount: 0n }),
    ],
    [
      'that the wallet may spend from',
      (wallet: string) => rpcTokenAccount({ mint: USDT, owner: STRANGER, delegate: wallet }),
    ],
    [
      'that the wallet may close',
      (wallet: string) => rpcTokenAccount({ mint: USDT, owner: STRANGER, closeAuthority: wallet }),
    ],
    [
      'owned by the wallet under the newer token program',
      (wallet: string) => ({
        ...rpcTokenAccount({ mint: USDT, owner: wallet }),
        owner: TOKEN_2022_PROGRAM,
        space: 182,
      }),
    ],
  ])('a writable token account %s is refused before anything is simulated', async (_name, account) => {
    const result = await withUnnamed(account);
    expect(result.said).toEqual([`account ${result.address}: ${REFUSED}`]);
    expect(result.simulated).toBe(false);
  });

  test.each([
    ['a token account of somebody else', () => rpcTokenAccount({ mint: USDT, owner: STRANGER })],
    [
      'the same bytes under a program that is not a token program',
      (wallet: string) => ({ ...rpcTokenAccount({ mint: USDT, owner: wallet }), owner: STRANGER }),
    ],
    [
      'token-program data too short to be an account',
      (wallet: string) => {
        const account = rpcTokenAccount({ mint: USDT, owner: wallet });
        const short = Buffer.from(account.data[0], 'base64').subarray(0, 82).toString('base64');
        return { ...account, space: 82, data: [short, 'base64'] as [string, 'base64'] };
      },
    ],
    ['an account that does not exist', () => null],
  ])("%s is not the wallet's, and the swap goes on", async (_name, account) => {
    const result = await withUnnamed(account);
    expect(result.said).toBe('accepted');
    expect(result.simulated).toBe(true);
  });

  // Every account the swap can change other than the wallet and the named ones, with whether it
  // is written into the message or loaded from a lookup table.
  const everyUnnamed = async (recorded: RecordedSimulation) => {
    const swap = await verifiedSwapOf(recorded);
    const assembled = await assembledOf(recorded);
    const named = new Set([swap.wallet, ...swap.walletTokenAccounts.map((each) => each.address)]);
    return readAddressesOf(recorded).flatMap((address, at) =>
      named.has(address)
        ? []
        : [
            {
              address,
              at,
              accountIndex: assembled.accountKeys.indexOf(address),
              loaded: assembled.loadedWritable.includes(address),
            },
          ],
    );
  };

  test('the read is searched at every place such an account can sit, lookup tables included', async () => {
    const recorded = base();
    const places = await everyUnnamed(recorded);
    expect(places.filter(({ loaded }) => loaded).length).toBeGreaterThanOrEqual(2);
    expect(places.filter(({ loaded }) => !loaded).length).toBeGreaterThanOrEqual(2);
    for (const { address, at } of places) {
      const changed = withRead(recorded, (accounts) => {
        accounts[at] = rpcTokenAccount({ mint: USDT, owner: STRANGER, delegate: recorded.wallet });
      });
      expect(await outcomeOf(changed)).toEqual([`account ${address}: ${REFUSED}`]);
    }
  });

  test.each([
    ['an account that does not exist', () => null],
    [
      'token-program data too short to be an account',
      (wallet: string) => {
        const account = rpcTokenAccount({ mint: USDT, owner: wallet });
        const short = Buffer.from(account.data[0], 'base64').subarray(0, 82).toString('base64');
        return { ...account, space: 82, data: [short, 'base64'] as [string, 'base64'] };
      },
    ],
    [
      'an account of a program that is not a token program',
      (wallet: string) => ({ ...rpcTokenAccount({ mint: USDT, owner: wallet }), owner: STRANGER }),
    ],
  ])('%s earlier in the list does not end the search of the read', async (_name, earlier) => {
    const recorded = base();
    const places = await everyUnnamed(recorded);
    const first = places[0];
    const last = places.at(-1);
    if (first === undefined || last === undefined || first.at >= last.at) {
      throw new Error('the recording is unusable');
    }
    const changed = withRead(recorded, (accounts) => {
      accounts[first.at] = earlier(recorded.wallet);
      accounts[last.at] = rpcTokenAccount({ mint: USDT, owner: recorded.wallet });
    });
    expect(await outcomeOf(changed)).toEqual([`account ${last.address}: ${REFUSED}`]);
  });

  test("the node's lists are searched at every such place too, for an empty account as well", async () => {
    const recorded = base();
    for (const [number, { address, accountIndex }] of (await everyUnnamed(recorded)).entries()) {
      const amount = number % 2 === 0 ? '0' : '5';
      for (const field of ['preTokenBalances', 'postTokenBalances'] as const) {
        const changed = withSimulation(recorded, (value) => {
          (value[field] ?? []).push({
            accountIndex,
            mint: USDT,
            owner: recorded.wallet,
            uiTokenAmount: { amount },
          });
        });
        expect(await outcomeOf(changed)).toEqual([
          `account ${address}: is a token account the wallet owns, and the order does not use it`,
        ]);
      }
    }
  });

  const listing = async (
    field: 'preTokenBalances' | 'postTokenBalances',
    place: 'writable' | 'readonly' | 'nowhere',
    owner: (wallet: string) => string,
  ) => {
    const recorded = base();
    const assembled = await assembledOf(recorded);
    const address =
      place === 'writable'
        ? readAddressesOf(recorded)[await unnamedAt(recorded)]
        : assembled.loadedReadonly[0];
    const accountIndex = place === 'nowhere' ? 999 : assembled.accountKeys.indexOf(address ?? '');
    const changed = withSimulation(recorded, (value) => {
      (value[field] ?? []).push({
        accountIndex,
        mint: USDT,
        owner: owner(recorded.wallet),
        uiTokenAmount: { amount: '5' },
      });
    });
    return { said: await outcomeOf(changed), address };
  };

  test.each([
    'preTokenBalances',
    'postTokenBalances',
  ] as const)("a token account of the wallet's that only the node's %s list shows is refused", async (field) => {
    const result = await listing(field, 'writable', (wallet) => wallet);
    expect(result.said).toEqual([
      `account ${result.address}: is a token account the wallet owns, and the order does not use it`,
    ]);
  });

  test("a listed account of somebody else's, or one the swap cannot change, is no reason to refuse", async () => {
    expect((await listing('postTokenBalances', 'writable', () => STRANGER)).said).toBe('accepted');
    expect((await listing('postTokenBalances', 'readonly', (wallet) => wallet)).said).toBe(
      'accepted',
    );
    expect((await listing('preTokenBalances', 'readonly', (wallet) => wallet)).said).toBe(
      'accepted',
    );
  });

  test('a token balance for an account the transaction does not name cannot be judged', async () => {
    const reason =
      'failed: the node reported a token balance for an account the transaction does not name';
    expect((await listing('postTokenBalances', 'nowhere', () => STRANGER)).said).toBe(reason);
    expect((await listing('preTokenBalances', 'nowhere', (wallet) => wallet)).said).toBe(reason);
  });
});

describe('what the simulation leaves in the wallet', () => {
  const leaving = async (change: (accounts: (RpcAccount | null)[]) => void) =>
    outcomeOf(await withAccountsAfter(base(), change));
  const amountAt = (accounts: (RpcAccount | null)[], at: number): bigint =>
    Buffer.from(accounts[at]?.data[0] ?? '', 'base64').readBigUInt64LE(64);

  test('a lamport moved from the wallet into one of its own token accounts is refused', async () => {
    const swap = await verifiedSwapOf(base());
    const moved = (at: number) =>
      leaving((accounts) => {
        const wallet = accounts[WALLET_AT];
        const account = accounts[at];
        if (wallet == null || account == null) throw new Error('the recording is unusable');
        wallet.lamports -= 1;
        account.lamports += 1;
      });
    const reasonFor = (at: number, held: number): string =>
      `token account ${swap.walletTokenAccounts[at - 1]?.address}: holds ${held + 1} lamports after the swap, more than the ${held} it may`;
    const after = simulationOf(base()).accounts ?? [];
    // One it already had, and the one the swap makes.
    expect(await moved(USDC_AT)).toEqual([reasonFor(USDC_AT, after[USDC_AT]?.lamports ?? 0)]);
    expect(await moved(CBBTC_AT)).toEqual([reasonFor(CBBTC_AT, after[CBBTC_AT]?.lamports ?? 0)]);
  });

  test('a new token account is held to the rent the node gives, whatever it is', async () => {
    const swap = await verifiedSwapOf(base());
    const held = simulationOf(base()).accounts?.[CBBTC_AT]?.lamports ?? 0;
    expect(await outcomeOf(withRent(base(), held))).toBe('accepted');
    expect(await outcomeOf(withRent(base(), held + 1_000_000))).toBe('accepted');
    expect(await outcomeOf(withRent(base(), held - 1))).toEqual([
      `token account ${swap.walletTokenAccounts[CBBTC_AT - 1]?.address}: holds ${held} lamports after the swap, more than the ${held - 1} it may`,
    ]);
  });

  test('one unit more of the token sold leaving is refused', async () => {
    expect(
      await leaving((accounts) => {
        rewriteToken(accounts[USDC_AT], { amount: amountAt(accounts, USDC_AT) - 1n });
      }),
    ).toEqual([
      expect.stringMatching(/falls by 11000001, more than the 11000000 the order sells$/),
    ]);
  });

  test('the token bought arriving under the floor is refused', async () => {
    const swap = await verifiedSwapOf(base());
    const floor = swap.enforcedMinimumOutput;
    const address = swap.walletTokenAccounts[CBBTC_AT - 1]?.address;
    expect(
      await leaving((accounts) => rewriteToken(accounts[CBBTC_AT], { amount: floor - 1n })),
    ).toEqual([
      `token account ${address}: rises by ${floor - 1n}, less than the floor of ${floor}`,
    ]);
    expect(await leaving((accounts) => rewriteToken(accounts[CBBTC_AT], { amount: floor }))).toBe(
      'accepted',
    );
  });

  test('a lamport missing from the wallet is refused', async () => {
    const fee = BigInt(simulationOf(base()).fee ?? 0);
    expect(
      await leaving((accounts) => {
        const wallet = accounts[WALLET_AT];
        if (wallet != null) wallet.lamports -= 1;
      }),
    ).toEqual([`SOL: changes by ${-fee - 1n}, when the least this order allows is ${-fee}`]);
  });

  test.each([
    ['a delegate', { delegate: STRANGER }, 'lets another account spend from it after the swap'],
    [
      'a close authority',
      { closeAuthority: STRANGER },
      'lets another account close it after the swap',
    ],
    ['another owner', { owner: STRANGER }, 'is not owned by the wallet after the swap'],
    ['a frozen state', { state: 2 }, 'is frozen or not set up after the swap'],
  ])('the token bought landing in an account with %s is refused', async (_name, fields, reason) => {
    expect(await leaving((accounts) => rewriteToken(accounts[CBBTC_AT], fields))).toEqual([
      expect.stringMatching(new RegExp(`: ${reason}$`)),
    ]);
  });

  // Not a token account any more, so the node lists no token balance for it. That is a state to
  // refuse, and not a disagreement between the node's lists and the account it sent back.
  test('the token bought landing in an account under another program is refused', async () => {
    expect(
      await leaving((accounts) => {
        const account = accounts[CBBTC_AT];
        if (account != null) account.owner = STRANGER;
      }),
    ).toEqual([expect.stringMatching(/: is not held under the token program after the swap$/)]);
  });

  test("each account is compared with its own state, not its neighbour's", async () => {
    expect(
      await leaving((accounts) => {
        [accounts[USDC_AT], accounts[CBBTC_AT]] = [
          accounts[CBBTC_AT] ?? null,
          accounts[USDC_AT] ?? null,
        ];
      }),
    ).toEqual([
      expect.stringMatching(/holds a different token after the swap$/),
      expect.stringMatching(/holds a different token after the swap$/),
    ]);
  });

  test('a wallet handed to a program, or gone, is refused', async () => {
    expect(
      await leaving((accounts) => {
        const wallet = accounts[WALLET_AT];
        if (wallet != null) wallet.owner = TOKEN_PROGRAM;
      }),
    ).toEqual(['wallet: is not a plain account after the swap']);
    expect(
      await leaving((accounts) => {
        accounts[WALLET_AT] = null;
      }),
    ).toEqual(['wallet: does not exist after the swap', expect.stringMatching(/^SOL: /)]);
  });

  test('an account that already let someone else spend from it is refused', async () => {
    const swap = await verifiedSwapOf(base());
    const sold = readAddressesOf(base()).indexOf(swap.walletTokenAccounts[0]?.address ?? '');
    const recorded = withRead(base(), (accounts) => {
      rewriteToken(accounts[sold], { delegate: STRANGER });
    });
    expect(await outcomeOf(recorded)).toEqual([
      `token account ${swap.walletTokenAccounts[0]?.address}: lets another account spend from it before the swap`,
    ]);
  });
});

describe('lookup tables', () => {
  test.each([
    [
      'is missing',
      (tables: (RpcAccount | null)[]) => {
        tables[0] = null;
      },
      'does not exist',
    ],
    [
      'belongs to another program',
      (tables: (RpcAccount | null)[]) => {
        if (tables[0] != null) tables[0].owner = SYSTEM_PROGRAM;
      },
      'is not a lookup table',
    ],
    [
      'is being closed',
      (tables: (RpcAccount | null)[]) => {
        const table = tables[0];
        if (table == null) return;
        const data = Buffer.from(table.data[0], 'base64');
        data.writeBigUInt64LE(5n, 4);
        table.data = [data.toString('base64'), 'base64'];
      },
      'is being closed',
    ],
  ])('a table that %s is a refusal, and nothing more is asked of the node', async (_name, change, reason) => {
    const recorded = withTables(base(), change);
    const { outcome, calls, swap } = await run(recorded);
    expect(said(outcome)).toEqual([`lookup table ${swap.lookupTableAddresses[0]}: ${reason}`]);
    expect(calls).toHaveLength(1);
  });

  test('the second table is checked as well as the first', async () => {
    const recorded = withTables(base(), (tables) => {
      tables[1] = null;
    });
    const { outcome, swap } = await run(recorded);
    expect(said(outcome)).toEqual([`lookup table ${swap.lookupTableAddresses[1]}: does not exist`]);
  });

  test('addresses added to a table in the slot it was read at are not used', async () => {
    // With its last addresses not loadable yet the swap no longer fits in one transaction.
    const recorded = withTables(base(), (tables, context) => {
      for (const table of tables) {
        if (table == null) continue;
        const data = Buffer.from(table.data[0], 'base64');
        data.writeBigUInt64LE(BigInt(context.slot), 12);
        data.writeUInt8(0, 20);
        table.data = [data.toString('base64'), 'base64'];
      }
    });
    expect(await outcomeOf(recorded)).toEqual([
      expect.stringMatching(/^transaction: the transaction is \d+ bytes, more than the 1232/),
    ]);
  });

  test('a swap with no tables asks for none', async () => {
    const recorded = base();
    const swap = { ...(await verifiedSwapOf(recorded)), lookupTableAddresses: [] } as VerifiedSwap;
    const { rpc, calls } = replaying(recorded.rpc.slice(1));
    const outcome = await simulateSwap({ rpc }, swap, { computeUnitLimit: 1_400_000 }, never);
    expect(calls.map(({ body }) => body.method)).toEqual(['getLatestBlockhash']);
    expect(said(outcome)).toEqual([
      expect.stringMatching(/^transaction: the transaction is \d+ bytes, more than the 1232/),
    ]);
  });
});

describe('limits and failures', () => {
  test('a unit limit out of range is refused before the node is asked to simulate', async () => {
    const recorded = base();
    const swap = await verifiedSwapOf(recorded);
    const { rpc, calls } = replaying(recorded.rpc);
    const outcome = await simulateSwap({ rpc }, swap, { computeUnitLimit: 0 }, never);
    expect(said(outcome)).toEqual([
      'transaction: the compute unit limit must be between 1 and 1400000',
    ]);
    expect(calls.map(({ body }) => body.method)).not.toContain('simulateTransaction');
  });

  test('a named account the swap cannot change is refused', async () => {
    const recorded = base();
    const checked = await verifiedSwapOf(recorded);
    const swap = {
      ...checked,
      walletTokenAccounts: [...checked.walletTokenAccounts, { mint: USDT, address: STRANGER }],
    } as VerifiedSwap;
    const { outcome, calls } = await run(recorded, swap);
    expect(said(outcome)).toEqual([
      `token account ${STRANGER}: is named by the swap but cannot be changed by it`,
    ]);
    expect(calls).toHaveLength(3);
  });

  const ERRORS: readonly (readonly [ChainReadError, string])[] = [
    [{ kind: 'timeout' }, 'the node did not answer in time'],
    [{ kind: 'stopped' }, 'stopped before the node answered'],
    [{ kind: 'network_error', message: 'refused' }, 'the node could not be reached: refused'],
    [{ kind: 'rate_limited' }, 'the node is rate limiting'],
    [{ kind: 'http_error', status: 503 }, 'the node answered 503'],
    [
      { kind: 'rpc_error', code: -32016, message: 'Minimum context slot has not been reached' },
      'the node refused the request (-32016: Minimum context slot has not been reached)',
    ],
    [
      { kind: 'invalid_response', message: 'value: bad' },
      "the node's reply was not understood (value: bad)",
    ],
  ];

  test.each(ERRORS)('a node that fails with %o cannot be judged', async (error, reason) => {
    const recorded = base();
    const swap = await verifiedSwapOf(recorded);
    for (const failingAt of [0, 1, 2, 3, 4]) {
      const { rpc } = replaying(recorded.rpc);
      let call = 0;
      const failing = <A extends unknown[], R>(real: (...args: A) => Promise<R>) =>
        (async (...args: A) => {
          call += 1;
          return call - 1 === failingAt ? err(error) : real(...args);
        }) as (...args: A) => Promise<R>;
      const outcome = await simulateSwap(
        {
          rpc: {
            latestBlockhash: failing(rpc.latestBlockhash),
            rentExemptMinimum: failing(rpc.rentExemptMinimum),
            readAccounts: failing(rpc.readAccounts),
            simulate: failing(rpc.simulate),
          },
        },
        swap,
        { computeUnitLimit: recorded.computeUnitLimit },
        never,
      );
      expect(said(outcome)).toBe(`failed: ${reason}`);
      expect(call).toBe(failingAt + 1);
    }
  });

  test("the caller's stop signal reaches every request", async () => {
    const recorded = base();
    const swap = await verifiedSwapOf(recorded);
    const { rpc } = replaying(recorded.rpc);
    const controller = new AbortController();
    const seen: AbortSignal[] = [];
    await simulateSwap(
      {
        rpc: {
          latestBlockhash: (signal) => {
            seen.push(signal);
            return rpc.latestBlockhash(signal);
          },
          rentExemptMinimum: (dataBytes, signal) => {
            seen.push(signal);
            return rpc.rentExemptMinimum(dataBytes, signal);
          },
          readAccounts: (addresses, options, signal) => {
            seen.push(signal);
            return rpc.readAccounts(addresses, options, signal);
          },
          simulate: (request, signal) => {
            seen.push(signal);
            return rpc.simulate(request, signal);
          },
        },
      },
      swap,
      { computeUnitLimit: recorded.computeUnitLimit },
      controller.signal,
    );
    expect(seen).toHaveLength(5);
    expect(seen.every((signal) => signal === controller.signal)).toBe(true);
  });
});
