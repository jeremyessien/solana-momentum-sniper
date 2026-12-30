import type { ChainAccount } from '../../infrastructure/solana/swapSimulationRpc.js';
import { err, ok, type Result } from '../../shared/result.js';
import { SYSTEM_PROGRAM, TOKEN_PROGRAM, WRAPPED_SOL_MINT } from '../../shared/solanaPrograms.js';
import {
  decodeTokenAccount,
  TOKEN_ACCOUNT_BYTES,
  TOKEN_ACCOUNT_READY,
  type TokenAccountState,
} from './chainAccounts.js';
import type { VerifiedSwap } from './verifySwapInstructions.js';

export type BalanceViolation = { readonly where: string; readonly reason: string };

export type AccountChange = {
  readonly before: ChainAccount | null;
  readonly after: ChainAccount | null;
};

export type WalletChanges = {
  readonly swap: VerifiedSwap;
  // What the network charges for the transaction, in lamports.
  readonly fee: bigint;
  // The fewest lamports a token account must hold to stay open, as the node gives it.
  readonly tokenAccountRent: bigint;
  readonly wallet: AccountChange;
  // One for each of swap.walletTokenAccounts, in the same order.
  readonly tokenAccounts: readonly AccountChange[];
};

export type ObservedSwap = {
  readonly inputSpent: bigint;
  readonly outputReceived: bigint;
  // Lamports that went into token accounts of the wallet's that the swap made.
  readonly rentPaid: bigint;
};

// A closed account is reported with no lamports, and one never made is reported as nothing.
const exists = (account: ChainAccount | null): account is ChainAccount =>
  account !== null && account.lamports > 0n;

// Lamports sent to an address ahead of time do not make an account there. The instruction that
// creates a token account tops them up and makes one all the same, so such an address counts as
// not made yet.
const isMade = (account: ChainAccount | null): account is ChainAccount =>
  exists(account) && !(account.owner === SYSTEM_PROGRAM && account.space === 0);

// The account read as a token account of the wallet's with nothing attached to it, or why it is
// not one.
const plainTokenAccount = (
  account: ChainAccount,
  mint: string,
  wallet: string,
): TokenAccountState | string => {
  if (account.owner !== TOKEN_PROGRAM) return 'is not held under the token program';
  if (account.space !== TOKEN_ACCOUNT_BYTES) return 'is not the size of a token account';
  const state = decodeTokenAccount(account.data);
  if (state === undefined) return 'could not be read';
  if (state.mint !== mint) return 'holds a different token';
  if (state.owner !== wallet) return 'is not owned by the wallet';
  if (state.delegate !== null) return 'lets another account spend from it';
  if (state.closeAuthority !== null) return 'lets another account close it';
  if (state.state !== TOKEN_ACCOUNT_READY) return 'is frozen or not set up';
  return state;
};

// Compares what the wallet holds before and after a simulated swap with what the order allows.
//
// SOL is counted across the wallet and its token accounts together. Rent paid into a new token
// account of the wallet's, and wrapped SOL turned back into SOL, move lamports between accounts the
// wallet owns and leave that total alone. Lamports that leave the total went to someone else.
//
// The total alone would let a swap park the wallet's SOL in one of its token accounts, where it
// comes back only when that account is closed. So no token account may end up holding more
// lamports than it did, a new one no more than the rent the node asks for, and no more new ones
// than the setup was seen to create.
export const compareWalletBalances = (
  changes: WalletChanges,
): Result<ObservedSwap, readonly BalanceViolation[]> => {
  const { swap, fee, tokenAccountRent } = changes;
  const { order, wallet } = swap;
  const violations: BalanceViolation[] = [];
  const refuse = (where: string, reason: string): void => {
    violations.push({ where, reason });
  };

  for (const [when, account] of [
    ['before', changes.wallet.before],
    ['after', changes.wallet.after],
  ] as const) {
    if (!exists(account)) {
      refuse('wallet', `does not exist ${when} the swap`);
    } else if (account.owner !== SYSTEM_PROGRAM || account.space !== 0) {
      refuse('wallet', `is not a plain account ${when} the swap`);
    }
  }
  let solBefore = changes.wallet.before?.lamports ?? 0n;
  let solAfter = changes.wallet.after?.lamports ?? 0n;

  // Each end of the order is either SOL or a token the swap names an account for.
  const named = (mint: string): boolean =>
    mint === WRAPPED_SOL_MINT || swap.walletTokenAccounts.some((account) => account.mint === mint);
  if (!named(order.inputMint) || !named(order.outputMint)) {
    refuse('order', "the swap names no account of the wallet's for a token it trades");
  }

  let inputSpent = 0n;
  let outputReceived = 0n;
  let rentPaid = 0n;
  let accountsMade = 0;
  for (const [index, { mint, address }] of swap.walletTokenAccounts.entries()) {
    const where = `token account ${address}`;
    const change = changes.tokenAccounts[index];
    if (change === undefined) {
      refuse(where, 'was not read');
      continue;
    }
    const { before, after } = change;
    // Counted whatever the checks below say, so the SOL line shows only SOL that went missing.
    const lamportsBefore = before?.lamports ?? 0n;
    solBefore += lamportsBefore;
    solAfter += after?.lamports ?? 0n;
    const madeBefore = isMade(before);
    let amountBefore = 0n;
    if (madeBefore) {
      const state = plainTokenAccount(before, mint, wallet);
      if (typeof state === 'string') {
        refuse(where, `${state} before the swap`);
        continue;
      }
      amountBefore = state.amount;
    }
    let amountAfter = 0n;
    if (exists(after)) {
      const state = plainTokenAccount(after, mint, wallet);
      if (typeof state === 'string') {
        refuse(where, `${state} after the swap`);
        continue;
      }
      amountAfter = state.amount;
      const rent = lamportsBefore > tokenAccountRent ? lamportsBefore : tokenAccountRent;
      const mostLamports = madeBefore ? lamportsBefore : rent;
      if (after.lamports > mostLamports) {
        refuse(
          where,
          `holds ${after.lamports} lamports after the swap, more than the ${mostLamports} it may`,
        );
      }
      if (!madeBefore) {
        rentPaid += after.lamports - lamportsBefore;
        accountsMade += 1;
      }
    } else if (madeBefore && mint !== WRAPPED_SOL_MINT) {
      // Only the wrapped-SOL account may be closed, and its lamports are counted below.
      refuse(where, 'is closed by the swap');
      continue;
    }

    // Wrapped SOL is lamports in an account the wallet owns, so it is judged as SOL.
    if (mint === WRAPPED_SOL_MINT) continue;
    if (mint === order.inputMint) {
      inputSpent = amountBefore - amountAfter;
      if (inputSpent > order.inputAmount) {
        refuse(where, `falls by ${inputSpent}, more than the ${order.inputAmount} the order sells`);
      }
    } else if (mint === order.outputMint) {
      outputReceived = amountAfter - amountBefore;
      if (outputReceived < swap.enforcedMinimumOutput) {
        refuse(
          where,
          `rises by ${outputReceived}, less than the floor of ${swap.enforcedMinimumOutput}`,
        );
      }
    } else if (amountAfter < amountBefore) {
      refuse(
        where,
        `falls by ${amountBefore - amountAfter} although the order does not sell that token`,
      );
    }
  }

  if (accountsMade > swap.newTokenAccountsAtMost) {
    refuse(
      'token accounts',
      `the swap makes ${accountsMade}, more than the ${swap.newTokenAccountsAtMost} its setup creates`,
    );
  }

  const sellsSol = order.inputMint === WRAPPED_SOL_MINT;
  const buysSol = order.outputMint === WRAPPED_SOL_MINT;
  const solChange = solAfter - solBefore;
  const leastSolChange =
    (buysSol ? swap.enforcedMinimumOutput : 0n) - (sellsSol ? order.inputAmount : 0n) - fee;
  if (solChange < leastSolChange) {
    refuse('SOL', `changes by ${solChange}, when the least this order allows is ${leastSolChange}`);
  }
  if (sellsSol) inputSpent = -solChange - fee;
  if (buysSol) outputReceived = solChange + fee;

  if (violations.length > 0) return err(violations);
  return ok({ inputSpent, outputReceived, rentPaid });
};
