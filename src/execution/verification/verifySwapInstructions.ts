import { address, getAddressEncoder, getProgramDerivedAddress, isAddress } from '@solana/kit';
import { err, ok, type Result } from '../../shared/result.js';
import {
  ASSOCIATED_TOKEN_PROGRAM,
  COMPUTE_BUDGET_PROGRAM,
  JUPITER_EVENT_AUTHORITY,
  JUPITER_SWAP_PROGRAM,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  WRAPPED_SOL_MINT,
} from '../../shared/solanaPrograms.js';
import type {
  SwapBuild,
  SwapInstruction,
  SwapInstructionAccount,
  SwapOrder,
} from '../../shared/swapOrder.js';

// Every instruction must be one of the few shapes listed in this file; anything else is refused,
// including shapes that are harmless but new.
//
// The signer and writable flags on an instruction's accounts are not a boundary. Once the wallet
// signs a transaction, every instruction in it that names the wallet sees it as a signer. So the
// checks go by which programs run and which accounts each one is handed.

// Each new token account costs the wallet its rent (754,475 lamports on 29 Dec 2026), which neither
// the order's floor nor the fee limit bounds. Four covers a route through two other tokens when the
// wallet holds neither end yet.
export const MAX_NEW_TOKEN_ACCOUNTS = 4;
// The new token accounts, one transfer and one recount. A longer list is refused unread.
export const MAX_SETUP_INSTRUCTIONS = MAX_NEW_TOKEN_ACCOUNTS + 2;
// The size of a version-0 transaction, the kind the reply is asked for. Each account an instruction
// names and each byte of its data takes at least one byte of it, so anything larger could not be
// sent and is refused before it is copied.
export const MAX_TRANSACTION_BYTES = 1232;
// Each lookup table a transaction reads takes its 32-byte address and two counts.
export const MAX_LOOKUP_TABLES = Math.floor(MAX_TRANSACTION_BYTES / 34);
const WHOLE_BPS = 10_000;
const MAX_TOKEN_AMOUNT = (1n << 64n) - 1n;

// The swap program has two instructions the aggregator answers with. Both carry the same figures:
// in_amount u64, quoted_out_amount u64, slippage u16, platform fee u16, positive slippage u16, then
// the route. The names and account order are the ones in the program's published interface.
//
// route_v2 moves the tokens straight between the wallet's accounts and the exchanges.
const ROUTE_V2_TAG = [0xbb, 0x64, 0xfa, 0xcc, 0x31, 0xc4, 0xaf, 0x14] as const;
// shared_accounts_route_v2 passes them through token accounts the swap program itself owns. Its
// data starts with one extra byte, the number of the program-owned authority it uses.
const SHARED_ACCOUNTS_ROUTE_V2_TAG = [0xd1, 0x98, 0x53, 0x93, 0x7c, 0xfe, 0xd8, 0xe9] as const;
const TAG_BYTES = 8;
const FIGURES_BYTES = 8 + 8 + 2 + 2 + 2;
const ROUTE_LENGTH_BYTES = 4;

const SET_COMPUTE_UNIT_PRICE = 3;
const SYSTEM_TRANSFER = 2;
const TOKEN_CLOSE_ACCOUNT = 9;
const TOKEN_SYNC_NATIVE = 17;
const CREATE_IDEMPOTENT = 1;

export type InstructionViolation = { readonly where: string; readonly reason: string };

declare const verified: unique symbol;

// Only verifySwapInstructions makes one of these. Code that assembles or signs takes a VerifiedSwap,
// so it cannot be handed instructions that skipped the checks.
export type VerifiedSwap = {
  readonly [verified]: true;
  readonly order: SwapOrder;
  readonly wallet: string;
  // In the order they go into the transaction, as copies taken before they were checked. The
  // compute unit limit is not among them: it is set from a simulation.
  readonly instructions: readonly SwapInstruction[];
  // Micro-lamports per compute unit; zero when the reply set none.
  readonly computeUnitPrice: bigint;
  readonly quotedOutputAmount: bigint;
  // The least the swap instruction's own figures let the swap pay out: its quote less its slippage,
  // rounded down, so it is never above what the chain enforces whichever way the program rounds.
  readonly enforcedMinimumOutput: bigint;
  // The wallet's token accounts named in the checked positions. A route can hand others to the
  // exchanges, and the wallet's own SOL with them, so this is not the list of what may change.
  readonly walletTokenAccounts: readonly { readonly mint: string; readonly address: string }[];
  // How many token accounts the setup may create; each costs rent the first time.
  readonly newTokenAccountsAtMost: number;
  // Addresses, and no more of them than fit in a transaction. Nothing else about them is checked:
  // the tables themselves are read from the chain when the transaction is assembled.
  readonly lookupTableAddresses: readonly string[];
};

export type VerifySwapInput = {
  readonly order: SwapOrder;
  readonly build: SwapBuild;
  readonly wallet: string;
  // Micro-lamports per compute unit.
  readonly maxComputeUnitPrice: bigint;
};

const addressEncoder = getAddressEncoder();

export const deriveTokenAccount = async (owner: string, mint: string): Promise<string> => {
  const [derived] = await getProgramDerivedAddress({
    programAddress: address(ASSOCIATED_TOKEN_PROGRAM),
    seeds: [
      addressEncoder.encode(address(owner)),
      addressEncoder.encode(address(TOKEN_PROGRAM)),
      addressEncoder.encode(address(mint)),
    ],
  });
  return derived;
};

// Only the swap program can sign for this address, so tokens held under it leave only by the
// program's own rules.
const deriveSwapProgramAuthority = async (id: number): Promise<string> => {
  const [derived] = await getProgramDerivedAddress({
    programAddress: address(JUPITER_SWAP_PROGRAM),
    seeds: ['authority', new Uint8Array([id])],
  });
  return derived;
};

const startsWith = (data: Uint8Array, tag: readonly number[]): boolean =>
  data.length >= tag.length && tag.every((byte, index) => data[index] === byte);

const view = (data: Uint8Array): DataView =>
  new DataView(data.buffer, data.byteOffset, data.byteLength);

const isSingleByte = (data: Uint8Array, value: number): boolean =>
  data.length === 1 && data[0] === value;

const one = (where: string, reason: string): Result<never, readonly InstructionViolation[]> =>
  err([{ where, reason }]);

// What the checks work on: the order, the limits and the parts of the reply that are checked or
// handed on, all copied. Nothing in it is shared with the caller.
type Snapshot = {
  readonly order: SwapOrder;
  readonly wallet: string;
  readonly maxComputeUnitPrice: bigint;
  readonly build: Pick<
    SwapBuild,
    | 'computeBudgetInstructions'
    | 'setupInstructions'
    | 'swapInstruction'
    | 'cleanupInstruction'
    | 'quotedOutputAmount'
    | 'lookupTableAddresses'
  > & { readonly carriesOtherInstructions: boolean; readonly carriesTip: boolean };
};

const isAddressText = (value: unknown): value is string =>
  typeof value === 'string' && isAddress(value);

// A length that can be counted up to: anything else an object gives as its length is not trusted.
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

// Returns a copy of the instruction, or why it cannot be one. Each of its parts is read once. The
// size is judged before anything is copied, so an oversized instruction costs nothing, and the copy
// is made entry by entry up to the lengths that were judged, so it is within the limit whatever the
// object would say if asked again. What is kept is text checked to be an address, flags, and bytes
// in a buffer made here.
const copyOf = (instruction: SwapInstruction | null | undefined): SwapInstruction | string => {
  if (instruction === undefined || instruction === null) return 'is missing';
  const { programId, accounts, data } = instruction;
  const accountCount: unknown = accounts?.length;
  const dataLength: unknown = data?.length;
  if (!isCount(accountCount) || !isCount(dataLength)) return 'is not in the form of an instruction';
  if (accountCount + dataLength > MAX_TRANSACTION_BYTES) return 'too large to fit in a transaction';
  // Refusals name the program, so it has to be something short enough to name.
  if (!isAddressText(programId)) return 'its program is not a Solana address';
  const accountsCopy: SwapInstructionAccount[] = [];
  for (let index = 0; index < accountCount; index += 1) {
    const { pubkey, isSigner, isWritable } = accounts[index] ?? {};
    if (!isAddressText(pubkey)) return 'names an account that is not a Solana address';
    accountsCopy.push({ pubkey, isSigner: isSigner === true, isWritable: isWritable === true });
  }
  const dataCopy = new Uint8Array(dataLength);
  for (let index = 0; index < dataLength; index += 1) dataCopy[index] = data[index] ?? 0;
  return { programId, accounts: accountsCopy, data: dataCopy };
};

// A list longer than `most` is refused on its length alone, without reading what is in it.
const copyEach = (
  name: string,
  list: readonly SwapInstruction[],
  most: number,
  tooMany: string,
): Result<SwapInstruction[], readonly InstructionViolation[]> => {
  const count: unknown = list?.length;
  if (!isCount(count)) return one(name, 'is not a list');
  if (count > most) return one(name, tooMany);
  const copies: SwapInstruction[] = [];
  for (let index = 0; index < count; index += 1) {
    const copy = copyOf(list[index]);
    if (typeof copy === 'string') return one(`${name}[${index}]`, copy);
    copies.push(copy);
  }
  return ok(copies);
};

// Runs from start to end without waiting, so the caller cannot change anything part-way. The
// checks that follow are given only what this returns: plain values and copies it made itself, all
// within the limits above. So they cannot read the caller's objects, and neither can whatever is
// handed the result.
const takeSnapshot = (
  input: VerifySwapInput,
): Result<Snapshot, readonly InstructionViolation[]> => {
  const { wallet, maxComputeUnitPrice } = input;
  // Field by field, so nothing else the caller put on the order comes along.
  const {
    id,
    inputMint,
    outputMint,
    inputAmount,
    minimumOutputAmount,
    maximumOutputAmount,
    maxSlippageBps,
  } = input.order;
  const order: SwapOrder = {
    id,
    inputMint,
    outputMint,
    inputAmount,
    minimumOutputAmount,
    maximumOutputAmount,
    maxSlippageBps,
  };
  if (typeof id !== 'string') return one('order.id', 'not text');
  for (const [name, value] of [
    ['wallet', wallet],
    ['order.inputMint', order.inputMint],
    ['order.outputMint', order.outputMint],
  ] as const) {
    if (!isAddressText(value)) return one(name, 'not a Solana address');
  }
  // The order file already rules these out. They are checked again here because the result is what
  // gets signed for, whoever built the order.
  if (order.inputMint === order.outputMint) return one('order', 'sells and buys the same token');
  const amounts: readonly unknown[] = [
    order.inputAmount,
    order.minimumOutputAmount,
    order.maximumOutputAmount,
  ];
  if (amounts.some((amount) => typeof amount !== 'bigint' || amount > MAX_TOKEN_AMOUNT)) {
    return one('order', 'its amounts are not token amounts');
  }
  if (order.inputAmount <= 0n || order.minimumOutputAmount <= 0n) {
    return one('order', 'its amounts are not above zero');
  }
  if (order.maximumOutputAmount < order.minimumOutputAmount) {
    return one('order', 'its ceiling is below its floor');
  }
  if (
    !Number.isInteger(order.maxSlippageBps) ||
    order.maxSlippageBps < 0 ||
    order.maxSlippageBps > WHOLE_BPS
  ) {
    return one('order.maxSlippageBps', 'not a whole number of hundredths of a percent');
  }
  if (typeof maxComputeUnitPrice !== 'bigint') return one('fee limit', 'not a whole number');

  // Each part of the reply is read from the caller once, here.
  const {
    computeBudgetInstructions,
    setupInstructions,
    swapInstruction,
    cleanupInstruction,
    otherInstructions,
    tipInstruction,
    lookupTableAddresses,
    quotedOutputAmount,
  } = input.build;

  // Anything too long to be a swap is refused on its length, so a reply cannot buy itself time or
  // memory here. Each length is asked for once and the copy goes no further than that answer.
  if (typeof quotedOutputAmount !== 'bigint') return one('quote', 'not a token amount');
  const tableCount: unknown = lookupTableAddresses?.length;
  const otherCount: unknown = otherInstructions?.length;
  if (!isCount(tableCount)) return one('lookup tables', 'is not a list');
  if (!isCount(otherCount)) return one('other', 'is not a list');
  if (tableCount > MAX_LOOKUP_TABLES) {
    return one('lookup tables', `more than ${MAX_LOOKUP_TABLES} lookup tables`);
  }
  const fees = copyEach('fee', computeBudgetInstructions, 1, 'more than one fee instruction');
  if (fees.kind === 'err') return fees;
  const setup = copyEach(
    'setup',
    setupInstructions,
    MAX_SETUP_INSTRUCTIONS,
    `more than ${MAX_SETUP_INSTRUCTIONS} setup instructions`,
  );
  if (setup.kind === 'err') return setup;
  const swap = copyOf(swapInstruction);
  if (typeof swap === 'string') return one('swap', swap);
  const cleanup = cleanupInstruction === null ? null : copyOf(cleanupInstruction);
  if (typeof cleanup === 'string') return one('cleanup', cleanup);
  const tables: string[] = [];
  for (let index = 0; index < tableCount; index += 1) {
    const table = lookupTableAddresses[index];
    if (!isAddressText(table)) {
      return one('lookup tables', 'names a table that is not a Solana address');
    }
    tables.push(table);
  }

  return ok({
    order,
    wallet,
    maxComputeUnitPrice,
    build: {
      computeBudgetInstructions: fees.value,
      setupInstructions: setup.value,
      swapInstruction: swap,
      cleanupInstruction: cleanup,
      quotedOutputAmount,
      lookupTableAddresses: tables,
      carriesOtherInstructions: otherCount > 0,
      carriesTip: tipInstruction !== null,
    },
  });
};

const checkSnapshot = async (
  snapshot: Snapshot,
): Promise<Result<VerifiedSwap, readonly InstructionViolation[]>> => {
  const { order, wallet, maxComputeUnitPrice, build } = snapshot;

  const violations: InstructionViolation[] = [];
  const refuse = (where: string, reason: string): void => {
    violations.push({ where, reason });
  };

  const inputAccount = await deriveTokenAccount(wallet, order.inputMint);
  const outputAccount = await deriveTokenAccount(wallet, order.outputMint);
  const wrappedSolAccount = await deriveTokenAccount(wallet, WRAPPED_SOL_MINT);
  const named = new Map<string, string>([
    [order.inputMint, inputAccount],
    [order.outputMint, outputAccount],
  ]);
  const sellsSol = order.inputMint === WRAPPED_SOL_MINT;

  const pubkeyAt = (instruction: SwapInstruction, index: number): string | undefined =>
    instruction.accounts[index]?.pubkey;

  const checkSigners = (where: string, instruction: SwapInstruction): void => {
    if (instruction.accounts.some((account) => account.isSigner && account.pubkey !== wallet)) {
      refuse(where, 'asks for a signature from an account that is not the wallet');
    }
  };

  let computeUnitPrice = 0n;
  const checkComputeBudget = (where: string, instruction: SwapInstruction): void => {
    const { data } = instruction;
    if (instruction.programId !== COMPUTE_BUDGET_PROGRAM) {
      refuse(where, `program ${instruction.programId} is not allowed among the fee instructions`);
    } else if (instruction.accounts.length !== 0) {
      refuse(where, 'a fee instruction must not name any account');
    } else if (data.length !== 9 || data[0] !== SET_COMPUTE_UNIT_PRICE) {
      refuse(where, 'only setting the compute unit price is allowed here');
    } else {
      computeUnitPrice = view(data).getBigUint64(1, true);
      if (computeUnitPrice > maxComputeUnitPrice) {
        refuse(
          where,
          `compute unit price ${computeUnitPrice} is above the limit ${maxComputeUnitPrice}`,
        );
      }
    }
  };

  let created = 0;
  const checkCreateTokenAccount = async (
    where: string,
    instruction: SwapInstruction,
  ): Promise<void> => {
    const mint = pubkeyAt(instruction, 3);
    const account = pubkeyAt(instruction, 1);
    if (
      !isSingleByte(instruction.data, CREATE_IDEMPOTENT) ||
      instruction.accounts.length !== 6 ||
      mint === undefined
    ) {
      refuse(where, 'not a create-if-missing token account instruction');
    } else if (pubkeyAt(instruction, 0) !== wallet || pubkeyAt(instruction, 2) !== wallet) {
      refuse(where, 'creates a token account the wallet does not both pay for and own');
    } else if (
      pubkeyAt(instruction, 4) !== SYSTEM_PROGRAM ||
      pubkeyAt(instruction, 5) !== TOKEN_PROGRAM
    ) {
      refuse(where, 'creates a token account under a program that is not the token program');
    } else if (account !== (await deriveTokenAccount(wallet, mint))) {
      refuse(where, "creates an account that is not the wallet's own token account for that token");
    } else {
      named.set(mint, account);
      created += 1;
      if (created > MAX_NEW_TOKEN_ACCOUNTS) {
        refuse(where, `creates more than ${MAX_NEW_TOKEN_ACCOUNTS} token accounts`);
      }
    }
  };

  let wraps = 0;
  const checkWrapTransfer = (where: string, instruction: SwapInstruction): void => {
    const { data } = instruction;
    if (data.length !== 12 || view(data).getUint32(0, true) !== SYSTEM_TRANSFER) {
      refuse(where, 'the only system instruction allowed is a plain transfer');
    } else if (!sellsSol) {
      refuse(where, 'moves SOL although the order does not sell SOL');
    } else if (
      instruction.accounts.length !== 2 ||
      pubkeyAt(instruction, 0) !== wallet ||
      pubkeyAt(instruction, 1) !== wrappedSolAccount
    ) {
      refuse(where, "moves SOL somewhere other than the wallet's own wrapped-SOL account");
    } else if (view(data).getBigUint64(4, true) !== order.inputAmount) {
      refuse(where, 'moves a different amount of SOL than the order sells');
    } else {
      wraps += 1;
      if (wraps > 1) refuse(where, 'moves SOL more than once');
    }
  };

  let syncs = 0;
  const checkSyncWrappedSol = (where: string, instruction: SwapInstruction): void => {
    if (!isSingleByte(instruction.data, TOKEN_SYNC_NATIVE)) {
      refuse(where, 'the only token instruction allowed in setup is syncing wrapped SOL');
    } else if (!sellsSol) {
      refuse(where, 'syncs wrapped SOL although the order does not sell SOL');
    } else if (
      instruction.accounts.length !== 1 ||
      pubkeyAt(instruction, 0) !== wrappedSolAccount
    ) {
      refuse(where, "syncs an account that is not the wallet's own wrapped-SOL account");
    } else {
      syncs += 1;
      if (syncs > 1) refuse(where, 'syncs wrapped SOL more than once');
    }
  };

  const checkCleanup = (where: string, instruction: SwapInstruction): void => {
    if (instruction.programId !== TOKEN_PROGRAM) {
      refuse(where, `program ${instruction.programId} is not allowed in cleanup`);
    } else if (!isSingleByte(instruction.data, TOKEN_CLOSE_ACCOUNT)) {
      refuse(where, 'the only cleanup allowed is closing the wrapped-SOL account');
    } else if (
      instruction.accounts.length !== 3 ||
      pubkeyAt(instruction, 0) !== wrappedSolAccount ||
      pubkeyAt(instruction, 1) !== wallet ||
      pubkeyAt(instruction, 2) !== wallet
    ) {
      refuse(where, "closes something other than the wallet's wrapped-SOL account into the wallet");
    } else {
      // Accepted on any order: a route through SOL ends this way too. It turns whatever wrapped SOL
      // the wallet holds into plain SOL in the same wallet.
      named.set(WRAPPED_SOL_MINT, wrappedSolAccount);
    }
  };

  type ExpectedAccount = readonly [index: number, pubkey: string, reason: string];
  const notTheWallet = 'is not authorised by the wallet';
  const notFromWallet = "does not sell from the wallet's own token account";
  const notToWallet = "does not pay into the wallet's own token account";
  const wrongSellToken = 'names a different token to sell than the order';
  const wrongBuyToken = 'names a different token to buy than the order';
  const wrongTokenProgram = 'uses a token program that is not allowed';
  const wrongEventAuthority = 'has an unexpected account where the event authority belongs';
  const wrongProgram = 'has an unexpected account where the swap program belongs';

  const directRouteAccounts = (): readonly ExpectedAccount[] => [
    [0, wallet, notTheWallet],
    [1, inputAccount, notFromWallet],
    [2, outputAccount, notToWallet],
    [3, order.inputMint, wrongSellToken],
    [4, order.outputMint, wrongBuyToken],
    [5, TOKEN_PROGRAM, wrongTokenProgram],
    [6, TOKEN_PROGRAM, wrongTokenProgram],
    // An account here would receive the output instead of the wallet's token account. The swap
    // program's own address in this position means "none".
    [7, JUPITER_SWAP_PROGRAM, 'sends the output to another account'],
    [8, JUPITER_EVENT_AUTHORITY, wrongEventAuthority],
    [9, JUPITER_SWAP_PROGRAM, wrongProgram],
  ];

  const sharedRouteAccounts = async (authorityId: number): Promise<readonly ExpectedAccount[]> => {
    const authority = await deriveSwapProgramAuthority(authorityId);
    const notProgramOwned = 'passes the tokens through an account the swap program does not own';
    return [
      [0, authority, notProgramOwned],
      [1, wallet, notTheWallet],
      [2, inputAccount, notFromWallet],
      [3, await deriveTokenAccount(authority, order.inputMint), notProgramOwned],
      [4, await deriveTokenAccount(authority, order.outputMint), notProgramOwned],
      [5, outputAccount, notToWallet],
      [6, order.inputMint, wrongSellToken],
      [7, order.outputMint, wrongBuyToken],
      [8, TOKEN_PROGRAM, wrongTokenProgram],
      [9, TOKEN_PROGRAM, wrongTokenProgram],
      [10, JUPITER_EVENT_AUTHORITY, wrongEventAuthority],
      [11, JUPITER_SWAP_PROGRAM, wrongProgram],
    ];
  };

  let enforcedMinimumOutput = 0n;
  const checkSwap = async (where: string, instruction: SwapInstruction): Promise<void> => {
    const { data } = instruction;
    if (instruction.programId !== JUPITER_SWAP_PROGRAM) {
      refuse(where, `program ${instruction.programId} is not the swap program`);
      return;
    }
    const shared = startsWith(data, SHARED_ACCOUNTS_ROUTE_V2_TAG);
    const figuresAt = TAG_BYTES + (shared ? 1 : 0);
    if (
      !(shared || startsWith(data, ROUTE_V2_TAG)) ||
      data.length < figuresAt + FIGURES_BYTES + ROUTE_LENGTH_BYTES
    ) {
      refuse(where, 'not the expected kind of swap instruction');
      return;
    }
    const expected = shared
      ? await sharedRouteAccounts(view(data).getUint8(TAG_BYTES))
      : directRouteAccounts();
    if (instruction.accounts.length < expected.length) {
      refuse(where, 'not the expected kind of swap instruction');
      return;
    }

    const fields = view(data);
    const inAmount = fields.getBigUint64(figuresAt, true);
    const quoted = fields.getBigUint64(figuresAt + 8, true);
    const slippageBps = fields.getUint16(figuresAt + 16, true);
    const platformFeeBps = fields.getUint16(figuresAt + 18, true);
    const positiveSlippageBps = fields.getUint16(figuresAt + 20, true);

    if (inAmount !== order.inputAmount) refuse(where, 'sells a different amount than the order');
    if (quoted !== build.quotedOutputAmount) {
      refuse(where, 'carries a different quote than the reply states');
    }
    if (quoted > order.maximumOutputAmount) {
      refuse(where, `quotes ${quoted}, above the order's ceiling of ${order.maximumOutputAmount}`);
    }
    if (slippageBps > order.maxSlippageBps) {
      refuse(where, `allows ${slippageBps} bps of slippage, more than the order's limit`);
    }
    if (platformFeeBps !== 0 || positiveSlippageBps !== 0) {
      refuse(where, 'takes a platform fee');
    }
    enforcedMinimumOutput =
      (quoted * BigInt(WHOLE_BPS - Math.min(slippageBps, WHOLE_BPS))) / BigInt(WHOLE_BPS);
    if (enforcedMinimumOutput < order.minimumOutputAmount) {
      refuse(
        where,
        `could pay out as little as ${enforcedMinimumOutput}, below the order's floor of ${order.minimumOutputAmount}`,
      );
    }
    for (const [index, pubkey, reason] of expected) {
      if (pubkeyAt(instruction, index) !== pubkey) refuse(where, reason);
    }
  };

  for (const [index, instruction] of build.computeBudgetInstructions.entries()) {
    checkComputeBudget(`fee[${index}]`, instruction);
  }

  for (const [index, instruction] of build.setupInstructions.entries()) {
    const where = `setup[${index}]`;
    checkSigners(where, instruction);
    if (instruction.programId === ASSOCIATED_TOKEN_PROGRAM) {
      await checkCreateTokenAccount(where, instruction);
    } else if (instruction.programId === SYSTEM_PROGRAM) {
      checkWrapTransfer(where, instruction);
    } else if (instruction.programId === TOKEN_PROGRAM) {
      checkSyncWrappedSol(where, instruction);
    } else {
      refuse(where, `program ${instruction.programId} is not allowed in setup`);
    }
  }

  checkSigners('swap', build.swapInstruction);
  await checkSwap('swap', build.swapInstruction);

  if (build.cleanupInstruction !== null) {
    checkSigners('cleanup', build.cleanupInstruction);
    checkCleanup('cleanup', build.cleanupInstruction);
  }
  if (build.carriesOtherInstructions) refuse('other', 'the reply carries extra instructions');
  if (build.carriesTip) refuse('tip', 'the reply carries a tip instruction');

  if (violations.length > 0) return err(violations);

  const value: Omit<VerifiedSwap, typeof verified> = {
    order,
    wallet,
    instructions: [
      ...build.computeBudgetInstructions,
      ...build.setupInstructions,
      build.swapInstruction,
      ...(build.cleanupInstruction === null ? [] : [build.cleanupInstruction]),
    ],
    computeUnitPrice,
    quotedOutputAmount: build.quotedOutputAmount,
    enforcedMinimumOutput,
    walletTokenAccounts: [...named].map(([mint, account]) => ({ mint, address: account })),
    newTokenAccountsAtMost: created,
    lookupTableAddresses: build.lookupTableAddresses,
  };
  return ok(value as VerifiedSwap);
};

export const verifySwapInstructions = async (
  input: VerifySwapInput,
): Promise<Result<VerifiedSwap, readonly InstructionViolation[]>> => {
  const taken = takeSnapshot(input);
  return taken.kind === 'err' ? taken : checkSnapshot(taken.value);
};
