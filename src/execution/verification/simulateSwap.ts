import type {
  ChainAccount,
  ChainReadError,
  SwapSimulationRpc,
  TokenBalance,
} from '../../infrastructure/solana/swapSimulationRpc.js';
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from '../../shared/solanaPrograms.js';
import { type AssembledSwap, assembleSwapTransaction } from './assembleSwapTransaction.js';
import { decodeLookupTable, decodeTokenAccount, TOKEN_ACCOUNT_BYTES } from './chainAccounts.js';
import { compareWalletBalances } from './compareWalletBalances.js';
import type { VerifiedSwap } from './verifySwapInstructions.js';

const MAX_LOG_CHARS = 200;
// A program writes its own log lines, so only plain printable characters are passed on.
const UNPRINTABLE = /[^\x20-\x7e]/g;

export type SimulationViolation = { readonly where: string; readonly reason: string };

declare const simulated: unique symbol;

// Only simulateSwap makes one of these. Code that signs takes a SimulatedSwap, so it cannot be
// handed a transaction whose effect on the wallet was not compared with the order.
export type SimulatedSwap = {
  readonly [simulated]: true;
  readonly swap: VerifiedSwap;
  // The message that was simulated, byte for byte. This and nothing else is what may be signed.
  readonly messageBytes: Uint8Array;
  readonly blockhash: string;
  readonly lastValidBlockHeight: bigint;
  readonly computeUnitLimit: number;
  readonly unitsConsumed: bigint;
  // Lamports the network charges for the transaction.
  readonly fee: bigint;
  readonly simulatedAtSlot: bigint;
  // What the simulation moved, in each token's smallest unit.
  readonly inputSpent: bigint;
  readonly outputReceived: bigint;
  // Lamports that went into token accounts the swap made for the wallet.
  readonly rentPaid: bigint;
};

// 'refused' means this transaction must not be signed: it would fail, or it would move something
// the order does not allow. 'failed' means it could not be judged this time, and says nothing
// about the swap.
export type SimulateSwapOutcome =
  | { readonly kind: 'accepted'; readonly simulated: SimulatedSwap }
  | { readonly kind: 'refused'; readonly violations: readonly SimulationViolation[] }
  | { readonly kind: 'failed'; readonly reason: string };

export type SimulateSwapDeps = {
  readonly rpc: SwapSimulationRpc;
};

const refused = (where: string, reason: string): SimulateSwapOutcome => ({
  kind: 'refused',
  violations: [{ where, reason }],
});

const failed = (reason: string): SimulateSwapOutcome => ({ kind: 'failed', reason });

const describeChainError = (error: ChainReadError): string => {
  switch (error.kind) {
    case 'timeout':
      return 'the node did not answer in time';
    case 'stopped':
      return 'stopped before the node answered';
    case 'network_error':
      return `the node could not be reached: ${error.message}`;
    case 'rate_limited':
      return 'the node is rate limiting';
    case 'http_error':
      return `the node answered ${error.status}`;
    case 'rpc_error':
      return `the node refused the request (${error.code}: ${error.message})`;
    case 'invalid_response':
      return `the node's reply was not understood (${error.message})`;
  }
};

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item, index) => item === b[index]);

const lamportsOf = (account: ChainAccount | null): bigint => account?.lamports ?? 0n;

const MOVED = "the wallet's balances changed while the swap was being checked";
const DISAGREES = 'the node gave two different accounts of what the swap leaves in the wallet';

// The node lists, for one side of the simulation, the lamports of every account and the balance of
// every token account. True when those lists say the same about each account as the state given.
const reportsMatch = (
  lamports: readonly bigint[],
  tokenBalances: readonly TokenBalance[],
  assembled: AssembledSwap,
  states: readonly { readonly address: string; readonly account: ChainAccount | null }[],
): boolean =>
  states.every(({ address, account }) => {
    const index = assembled.accountKeys.indexOf(address);
    if (lamports[index] !== lamportsOf(account)) return false;
    const reported = tokenBalances.find((entry) => entry.accountIndex === index);
    const isTokenAccount = account !== null && account.owner === TOKEN_PROGRAM;
    const state = isTokenAccount ? decodeTokenAccount(account.data) : undefined;
    if (state === undefined) return reported === undefined;
    return (
      reported !== undefined &&
      reported.amount === state.amount &&
      reported.owner === state.owner &&
      reported.mint === state.mint
    );
  });

// Assembles the checked swap, simulates it unsigned, and compares everything of the wallet's that
// it could change with the order. Nothing is signed or sent.
export const simulateSwap = async (
  deps: SimulateSwapDeps,
  swap: VerifiedSwap,
  options: { readonly computeUnitLimit: number },
  signal: AbortSignal,
): Promise<SimulateSwapOutcome> => {
  const { rpc } = deps;
  const { wallet } = swap;

  // The lookup tables are read here. What the aggregator said they hold is never used.
  const lookupTables = new Map<string, readonly string[]>();
  let tablesReadAtSlot: bigint | undefined;
  if (swap.lookupTableAddresses.length > 0) {
    const tables = await rpc.readAccounts(swap.lookupTableAddresses, {}, signal);
    if (tables.kind === 'err') return failed(describeChainError(tables.error));
    tablesReadAtSlot = tables.value.slot;
    for (const [index, table] of swap.lookupTableAddresses.entries()) {
      const held = decodeLookupTable(tables.value.accounts[index] ?? null, tables.value.slot);
      if (held.kind === 'err') return refused(`lookup table ${table}`, held.error);
      lookupTables.set(table, held.value);
    }
  }

  const latest = await rpc.latestBlockhash(signal);
  if (latest.kind === 'err') return failed(describeChainError(latest.error));
  const { blockhash, lastValidBlockHeight } = latest.value;

  const assembly = assembleSwapTransaction({
    swap,
    blockhash,
    lastValidBlockHeight,
    computeUnitLimit: options.computeUnitLimit,
    lookupTables,
  });
  if (assembly.kind === 'err') return refused('transaction', assembly.error);
  const assembled = assembly.value;
  const { writableAccounts } = assembled;

  // The start of every account the transaction can change is enough to tell whose it is. Assembly
  // refuses a transaction naming more than 64 accounts, and one read covers 100.
  const read = await rpc.readAccounts(
    writableAccounts,
    {
      firstBytes: TOKEN_ACCOUNT_BYTES,
      ...(tablesReadAtSlot === undefined ? {} : { minContextSlot: tablesReadAtSlot }),
    },
    signal,
  );
  if (read.kind === 'err') return failed(describeChainError(read.error));
  const readBefore = new Map<string, ChainAccount | null>(
    writableAccounts.map((address, index) => [address, read.value.accounts[index] ?? null]),
  );

  // The only token accounts of the wallet's the transaction may be able to change are the ones the
  // instruction checks named. Any other is refused whether or not this simulation touches it,
  // because an account that cannot be written cannot be drained when the real one lands either.
  const named = new Set(swap.walletTokenAccounts.map((account) => account.address));
  for (const address of writableAccounts) {
    const account = readBefore.get(address);
    if (address === wallet || named.has(address) || account == null) continue;
    if (account.owner !== TOKEN_PROGRAM && account.owner !== TOKEN_2022_PROGRAM) continue;
    const state = decodeTokenAccount(account.data);
    if (state === undefined) continue;
    if (state.owner === wallet || state.delegate === wallet || state.closeAuthority === wallet) {
      return refused(
        `account ${address}`,
        'is a token account the wallet owns or may spend from, and the order does not use it',
      );
    }
  }
  for (const address of named) {
    if (!readBefore.has(address)) {
      return refused(
        `token account ${address}`,
        'is named by the swap but cannot be changed by it',
      );
    }
  }

  const comparedAddresses = [wallet, ...named];
  const simulation = await rpc.simulate(
    {
      wireTransaction: assembled.wireTransaction,
      // Never an older state than the one just read.
      minContextSlot: read.value.slot,
      accounts: comparedAddresses,
    },
    signal,
  );
  if (simulation.kind === 'err') return failed(describeChainError(simulation.error));
  const reply = simulation.value;
  // The blockhash came from the node, not from the aggregator. A node that does not know it is
  // behind the one that gave it or on another fork, or the blockhash has expired, and none of
  // those says anything about the swap.
  if (reply.blockhashNotFound) {
    return failed('the node that simulated does not know the blockhash');
  }
  if (reply.error !== null) {
    const lastLog = reply.logs.at(-1)?.slice(0, MAX_LOG_CHARS).replace(UNPRINTABLE, '?');
    return refused(
      'simulation',
      `the swap would fail: ${reply.error}${lastLog === undefined ? '' : ` (${lastLog})`}`,
    );
  }
  const { accounts, balances, tokenBalances, loadedAddresses, unitsConsumed, fee } = reply;
  if (
    accounts === undefined ||
    balances === undefined ||
    tokenBalances === undefined ||
    loadedAddresses === undefined ||
    unitsConsumed === undefined ||
    fee === undefined
  ) {
    return failed('the node did not report what the accounts held before and after the swap');
  }
  if (reply.slot < read.value.slot) {
    return failed('the node simulated against an older state than the one that was read');
  }
  // The SOL rule rests on the fee, so the node's figure has to be the one worked out here.
  if (fee !== assembled.fee) {
    return failed('the node charges another fee for the transaction than the one worked out here');
  }
  if (
    !sameList(loadedAddresses.writable, assembled.loadedWritable) ||
    !sameList(loadedAddresses.readonly, assembled.loadedReadonly)
  ) {
    return failed('the node loaded other accounts from the lookup tables than the ones read here');
  }
  if (
    balances.before.length !== assembled.accountKeys.length ||
    balances.after.length !== assembled.accountKeys.length
  ) {
    return failed('the node reported balances for a different number of accounts');
  }
  const compared = comparedAddresses.map((address, index) => ({
    address,
    before: readBefore.get(address) ?? null,
    after: accounts[index] ?? null,
  }));
  // What the node says each account held just before it ran the transaction must be what was read
  // beforehand, so the comparison is between two states of one chain and nothing that arrived in
  // between can hide a loss.
  const stateBefore = compared.map(({ address, before }) => ({ address, account: before }));
  if (!reportsMatch(balances.before, tokenBalances.before, assembled, stateBefore)) {
    return failed(MOVED);
  }
  // The accounts it sent back must be the ones its own lists describe after the transaction.
  const stateAfter = compared.map(({ address, after }) => ({ address, account: after }));
  if (!reportsMatch(balances.after, tokenBalances.after, assembled, stateAfter)) {
    return failed(DISAGREES);
  }

  // A token account of the wallet's that appeared after the read, or that the transaction makes
  // somewhere unexpected, is in the node's own lists even though the read could not show it.
  const writable = new Set(writableAccounts);
  for (const entry of [...tokenBalances.before, ...tokenBalances.after]) {
    const address = assembled.accountKeys[entry.accountIndex];
    if (address === undefined)
      return failed(
        'the node reported a token balance for an account the transaction does not name',
      );
    if (entry.owner === wallet && writable.has(address) && !named.has(address)) {
      return refused(
        `account ${address}`,
        'is a token account the wallet owns, and the order does not use it',
      );
    }
  }

  // The price of a new token account is asked of the node, not assumed. It is asked last because
  // only the comparison needs it.
  const rent = await rpc.rentExemptMinimum(TOKEN_ACCOUNT_BYTES, signal);
  if (rent.kind === 'err') return failed(describeChainError(rent.error));
  const judged = compareWalletBalances({
    swap,
    fee: assembled.fee,
    tokenAccountRent: rent.value,
    wallet: { before: readBefore.get(wallet) ?? null, after: accounts[0] ?? null },
    tokenAccounts: compared.slice(1),
  });
  if (judged.kind === 'err') return { kind: 'refused', violations: judged.error };

  const value: Omit<SimulatedSwap, typeof simulated> = {
    swap,
    messageBytes: assembled.messageBytes,
    blockhash,
    lastValidBlockHeight,
    computeUnitLimit: options.computeUnitLimit,
    unitsConsumed,
    fee: assembled.fee,
    simulatedAtSlot: reply.slot,
    inputSpent: judged.value.inputSpent,
    outputReceived: judged.value.outputReceived,
    rentPaid: judged.value.rentPaid,
  };
  return { kind: 'accepted', simulated: value as SimulatedSwap };
};
