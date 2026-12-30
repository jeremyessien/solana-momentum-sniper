import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  blockhash as toBlockhash,
} from '@solana/kit';
import { err, ok, type Result } from '../../shared/result.js';
import { COMPUTE_BUDGET_PROGRAM } from '../../shared/solanaPrograms.js';
import type { SwapInstruction, SwapInstructionAccount } from '../../shared/swapOrder.js';
import { MAX_TRANSACTION_BYTES, type VerifiedSwap } from './verifySwapInstructions.js';

// The most compute units the chain lets one transaction ask for.
export const MAX_COMPUTE_UNIT_LIMIT = 1_400_000;
const SET_COMPUTE_UNIT_LIMIT = 2;
const LAMPORTS_PER_SIGNATURE = 5_000n;
const MICRO_LAMPORTS = 1_000_000n;

export type AssembledSwap = {
  // The transaction in the form a node takes, base64, with its one signature left empty.
  readonly wireTransaction: string;
  // The part of it that gets signed.
  readonly messageBytes: Uint8Array;
  // Every account the transaction names, in the order the chain numbers them: the ones written
  // into the message, then the writable ones loaded from lookup tables, then the read-only ones.
  readonly accountKeys: readonly string[];
  // The accounts the transaction is able to change. Nothing outside this list can change.
  readonly writableAccounts: readonly string[];
  readonly loadedWritable: readonly string[];
  readonly loadedReadonly: readonly string[];
  // What the network charges for it: the signature, and the priority bid on every unit asked for.
  readonly fee: bigint;
};

export type AssembleSwapInput = {
  readonly swap: VerifiedSwap;
  readonly blockhash: string;
  readonly lastValidBlockHeight: bigint;
  readonly computeUnitLimit: number;
  // What each lookup table holds, read from the chain. The aggregator's own listing is not used.
  readonly lookupTables: ReadonlyMap<string, readonly string[]>;
};

const roleOf = (account: SwapInstructionAccount): AccountRole => {
  if (account.isSigner) {
    return account.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER;
  }
  return account.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY;
};

const toKitInstruction = (instruction: SwapInstruction) => ({
  programAddress: address(instruction.programId),
  accounts: instruction.accounts.map((account) => ({
    address: address(account.pubkey),
    role: roleOf(account),
  })),
  data: instruction.data,
});

const setComputeUnitLimit = (units: number): SwapInstruction => {
  const data = new Uint8Array(5);
  data[0] = SET_COMPUTE_UNIT_LIMIT;
  new DataView(data.buffer).setUint32(1, units, true);
  return { programId: COMPUTE_BUDGET_PROGRAM, accounts: [], data };
};

// Puts the checked instructions into one version-0 transaction with the wallet paying. The list of
// accounts it can change is read back from the finished message, not from the instructions, so it
// is the list the chain will work from.
export const assembleSwapTransaction = (
  input: AssembleSwapInput,
): Result<AssembledSwap, string> => {
  const { swap, computeUnitLimit, lookupTables } = input;
  if (
    !Number.isInteger(computeUnitLimit) ||
    computeUnitLimit < 1 ||
    computeUnitLimit > MAX_COMPUTE_UNIT_LIMIT
  ) {
    return err(`the compute unit limit must be between 1 and ${MAX_COMPUTE_UNIT_LIMIT}`);
  }

  const tables: Record<string, string[]> = {};
  for (const table of swap.lookupTableAddresses) {
    const held = lookupTables.get(table);
    if (held === undefined) return err(`lookup table ${table} was not read`);
    tables[table] = [...held];
  }

  let messageBytes: Uint8Array;
  let wireTransaction: string;
  try {
    const instructions = [setComputeUnitLimit(computeUnitLimit), ...swap.instructions].map(
      toKitInstruction,
    );
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(address(swap.wallet), m),
      (m) =>
        setTransactionMessageLifetimeUsingBlockhash(
          {
            blockhash: toBlockhash(input.blockhash),
            lastValidBlockHeight: input.lastValidBlockHeight,
          },
          m,
        ),
      (m) => appendTransactionMessageInstructions(instructions, m),
      (m) =>
        compressTransactionMessageUsingAddressLookupTables(
          m,
          tables as Parameters<typeof compressTransactionMessageUsingAddressLookupTables>[1],
        ),
    );
    const transaction = compileTransaction(message);
    messageBytes = new Uint8Array(transaction.messageBytes);
    wireTransaction = getBase64EncodedWireTransaction(transaction);
  } catch (e) {
    return err(
      `the transaction could not be put together: ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  const wireBytes = Buffer.from(wireTransaction, 'base64').byteLength;
  if (wireBytes > MAX_TRANSACTION_BYTES) {
    return err(
      `the transaction is ${wireBytes} bytes, more than the ${MAX_TRANSACTION_BYTES} a transaction may be`,
    );
  }

  // Read back from the bytes themselves. The payer always comes first, so with one signer the
  // accounts written into the message are the wallet, the other writable ones, then the read-only.
  const compiled = getCompiledTransactionMessageDecoder().decode(messageBytes);
  const { header, staticAccounts } = compiled;
  if (header.numSignerAccounts !== 1) {
    return err('the transaction needs a signature from an account that is not the wallet');
  }
  const writableStatic = staticAccounts.slice(
    0,
    staticAccounts.length - header.numReadonlyNonSignerAccounts,
  );
  const lookups = 'addressTableLookups' in compiled ? (compiled.addressTableLookups ?? []) : [];
  const loadedWritable: string[] = [];
  const loadedReadonly: string[] = [];
  for (const lookup of lookups) {
    const held = tables[lookup.lookupTableAddress] ?? [];
    for (const [indexes, into] of [
      [lookup.writableIndexes, loadedWritable],
      [lookup.readonlyIndexes, loadedReadonly],
    ] as const) {
      for (const index of indexes) {
        const loaded = held[index];
        if (loaded === undefined)
          return err('the transaction loads an address its table does not hold');
        into.push(loaded);
      }
    }
  }

  const priorityFee =
    (swap.computeUnitPrice * BigInt(computeUnitLimit) + MICRO_LAMPORTS - 1n) / MICRO_LAMPORTS;
  return ok({
    wireTransaction,
    messageBytes,
    accountKeys: [...staticAccounts, ...loadedWritable, ...loadedReadonly],
    writableAccounts: [...writableStatic, ...loadedWritable],
    loadedWritable,
    loadedReadonly,
    fee: LAMPORTS_PER_SIGNATURE + priorityFee,
  });
};
