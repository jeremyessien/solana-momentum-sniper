// Shared by the tests of the simulation step. Not part of the build.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddressDecoder, getAddressEncoder } from '@solana/kit';
import { createJupiterBuildClient } from '../../infrastructure/jupiter/jupiterBuildClient.js';
import {
  type ChainAccount,
  createSwapSimulationRpc,
} from '../../infrastructure/solana/swapSimulationRpc.js';
import { TOKEN_PROGRAM } from '../../shared/solanaPrograms.js';
import type { SwapOrder } from '../../shared/swapOrder.js';
import {
  type AssembledSwap,
  type AssembleSwapInput,
  assembleSwapTransaction,
} from './assembleSwapTransaction.js';
import { decodeLookupTable, TOKEN_ACCOUNT_BYTES } from './chainAccounts.js';
import { type VerifiedSwap, verifySwapInstructions } from './verifySwapInstructions.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

export const RPC_URL = 'https://node.example.test/?api-key=SECRET-KEY';
export const STRANGER = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';

// Recorded on mainnet on 29 Dec 2026 by scripts/capture-swap-simulation-fixture.ts. Each wallet is
// a funded address this project does not control; a simulation needs no signature.
//
// 'usdc-eth' was recorded whole. The five accepted ones before it were recorded when the code made
// four requests. The fifth, the node's price for a token account's rent, does not depend on the
// swap: it was recorded once later the same day (rentRecordedAt in each file) and added to them.
export const RECORDED = [
  'usdc-sol',
  'sol-usdc',
  'usdc-btc',
  'btc-eth',
  'sol-usdc-wrapped',
  'usdc-eth',
  'sol-usdc-frozen',
] as const;
export type RecordedName = (typeof RECORDED)[number];

export type Json = Record<string, unknown>;
export type Exchange = { readonly request: RpcRequest; readonly reply: string };

export type RecordedSimulation = {
  readonly wallet: string;
  readonly order: SwapOrder;
  readonly maxComputeUnitPrice: bigint;
  readonly computeUnitLimit: number;
  readonly outcome: Json;
  readonly build: Json;
  readonly rpc: Exchange[];
};

export const loadSimulation = (name: RecordedName): RecordedSimulation => {
  const raw = JSON.parse(readFileSync(join(FIXTURES, `simulation-${name}.json`), 'utf8')) as {
    wallet: string;
    order: {
      id: string;
      inputMint: string;
      outputMint: string;
      inputAmount: string;
      minimumOutputAmount: string;
      maximumOutputAmount: string;
      maxSlippageBps: number;
    };
    maxComputeUnitPrice: string;
    computeUnitLimit: number;
    outcome: Json;
    build: Json;
    rpc: Exchange[];
  };
  const { order } = raw;
  return {
    wallet: raw.wallet,
    order: {
      id: order.id,
      inputMint: order.inputMint,
      outputMint: order.outputMint,
      inputAmount: BigInt(order.inputAmount),
      minimumOutputAmount: BigInt(order.minimumOutputAmount),
      maximumOutputAmount: BigInt(order.maximumOutputAmount),
      maxSlippageBps: order.maxSlippageBps,
    },
    maxComputeUnitPrice: BigInt(raw.maxComputeUnitPrice),
    computeUnitLimit: raw.computeUnitLimit,
    outcome: raw.outcome,
    build: raw.build,
    rpc: raw.rpc,
  };
};

export const never: AbortSignal = new AbortController().signal;

// The recorded quote, through the real client and the real instruction checks.
export const verifiedSwapOf = async (recorded: RecordedSimulation): Promise<VerifiedSwap> => {
  const { order, wallet } = recorded;
  const fetchImpl = (async () => new Response(JSON.stringify(recorded.build))) as typeof fetch;
  const built = await createJupiterBuildClient({ fetchImpl }).fetchSwapBuild(
    {
      inputMint: order.inputMint,
      outputMint: order.outputMint,
      inputAmount: order.inputAmount,
      slippageBps: order.maxSlippageBps,
      taker: wallet,
    },
    never,
  );
  if (built.kind === 'err') throw new Error(`the recorded quote is unusable: ${built.error.kind}`);
  const checked = await verifySwapInstructions({
    order,
    build: built.value,
    wallet,
    maxComputeUnitPrice: recorded.maxComputeUnitPrice,
  });
  if (checked.kind === 'err') throw new Error('the recorded instructions were refused');
  return checked.value;
};

export type RpcRequest = { readonly method: string; readonly params: unknown[] };
export type Call = {
  readonly url: string;
  readonly init: RequestInit;
  readonly body: RpcRequest;
};

// A fetch that gives the recorded replies in the order they were recorded.
export const replayingFetch = (exchanges: readonly Exchange[]) => {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const exchange = exchanges[calls.length];
    const body = JSON.parse(String(init?.body)) as RpcRequest;
    calls.push({ url: String(url), init: init ?? {}, body });
    if (exchange === undefined || exchange.request.method !== body.method) {
      throw new Error(`no recorded reply for call ${calls.length}, ${body.method}`);
    }
    return new Response(exchange.reply);
  }) as typeof fetch;
  return { fetchImpl, calls };
};

// A node that gives the recorded replies in the order they were recorded.
export const replaying = (exchanges: readonly Exchange[]) => {
  const { fetchImpl, calls } = replayingFetch(exchanges);
  return { rpc: createSwapSimulationRpc({ url: RPC_URL, fetchImpl }), calls };
};

// What the recording holds for one swap: the checked instructions, and the blockhash and lookup
// tables the node gave when it was recorded.
export const assemblyInputOf = async (recorded: RecordedSimulation): Promise<AssembleSwapInput> => {
  const swap = await verifiedSwapOf(recorded);
  const { rpc } = replaying(recorded.rpc);
  const tables = await rpc.readAccounts(swap.lookupTableAddresses, {}, never);
  const latest = await rpc.latestBlockhash(never);
  if (tables.kind === 'err' || latest.kind === 'err') throw new Error('the recording is unusable');
  const lookupTables = new Map<string, readonly string[]>();
  for (const [index, table] of swap.lookupTableAddresses.entries()) {
    const held = decodeLookupTable(tables.value.accounts[index] ?? null, tables.value.slot);
    if (held.kind === 'err') throw new Error(held.error);
    lookupTables.set(table, held.value);
  }
  return {
    swap,
    blockhash: latest.value.blockhash,
    lastValidBlockHeight: latest.value.lastValidBlockHeight,
    computeUnitLimit: recorded.computeUnitLimit,
    lookupTables,
  };
};

export const assembledOf = async (recorded: RecordedSimulation): Promise<AssembledSwap> => {
  const result = assembleSwapTransaction(await assemblyInputOf(recorded));
  if (result.kind === 'err') throw new Error(result.error);
  return result.value;
};

export type RpcAccount = {
  lamports: number;
  owner: string;
  space: number;
  data: [string, 'base64'];
};
export type RpcTokenBalance = {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string };
};
export type SimulationValue = {
  err: unknown;
  logs: string[] | null;
  accounts: (RpcAccount | null)[] | null;
  unitsConsumed?: number | null;
  fee?: number | null;
  preBalances?: number[] | null;
  postBalances?: number[] | null;
  preTokenBalances?: RpcTokenBalance[] | null;
  postTokenBalances?: RpcTokenBalance[] | null;
  loadedAddresses?: { writable: string[]; readonly: string[] } | null;
};
type Reply<T> = { result: { context: { slot: number }; value: T } };

const edited = <T>(exchange: Exchange, change: (reply: Reply<T>) => void): Exchange => {
  const reply = JSON.parse(exchange.reply) as Reply<T>;
  change(reply);
  return { request: exchange.request, reply: JSON.stringify(reply) };
};

const withReply = <T>(
  recorded: RecordedSimulation,
  pick: (methods: readonly string[]) => number,
  change: (reply: Reply<T>) => void,
): RecordedSimulation => {
  const at = pick(recorded.rpc.map((exchange) => exchange.request.method));
  return {
    ...recorded,
    rpc: recorded.rpc.map((exchange, index) =>
      index === at ? edited(exchange, change) : exchange,
    ),
  };
};

// The recording with its simulation reply changed.
export const withSimulation = (
  recorded: RecordedSimulation,
  change: (value: SimulationValue, context: { slot: number }) => void,
): RecordedSimulation =>
  withReply<SimulationValue>(
    recorded,
    (methods) => methods.indexOf('simulateTransaction'),
    (reply) => change(reply.result.value, reply.result.context),
  );

// The recording with the read taken before the simulation changed.
export const withRead = (
  recorded: RecordedSimulation,
  change: (accounts: (RpcAccount | null)[], context: { slot: number }) => void,
): RecordedSimulation =>
  withReply<(RpcAccount | null)[]>(
    recorded,
    (methods) => methods.lastIndexOf('getMultipleAccounts'),
    (reply) => change(reply.result.value, reply.result.context),
  );

// The recording with the read of the lookup tables changed.
export const withTables = (
  recorded: RecordedSimulation,
  change: (accounts: (RpcAccount | null)[], context: { slot: number }) => void,
): RecordedSimulation =>
  withReply<(RpcAccount | null)[]>(
    recorded,
    (methods) => methods.indexOf('getMultipleAccounts'),
    (reply) => change(reply.result.value, reply.result.context),
  );

// The recording with the accounts the simulation sends back changed, and the node's own lists of
// lamports and token balances after the swap brought in line with them. The bytes are read here
// directly, not through the decoder under test.
export const withAccountsAfter = async (
  recorded: RecordedSimulation,
  change: (accounts: (RpcAccount | null)[]) => void,
): Promise<RecordedSimulation> => {
  const { accountKeys } = await assembledOf(recorded);
  const request = recorded.rpc.find((each) => each.request.method === 'simulateTransaction');
  const options = request?.request.params[1] as { accounts: { addresses: string[] } };
  const decoder = getAddressDecoder();
  return withSimulation(recorded, (value) => {
    const accounts = value.accounts ?? [];
    change(accounts);
    for (const [at, address] of options.accounts.addresses.entries()) {
      const accountIndex = accountKeys.indexOf(address);
      const account = accounts[at] ?? null;
      if (value.postBalances != null) value.postBalances[accountIndex] = account?.lamports ?? 0;
      const listed = value.postTokenBalances ?? [];
      const was = listed.find((entry) => entry.accountIndex === accountIndex);
      const others = listed.filter((entry) => entry.accountIndex !== accountIndex);
      const data = Buffer.from(account?.data[0] ?? '', 'base64');
      const isToken = account?.owner === TOKEN_PROGRAM && data.length >= TOKEN_ACCOUNT_BYTES;
      value.postTokenBalances = isToken
        ? [
            ...others,
            {
              ...was,
              accountIndex,
              mint: decoder.decode(data.subarray(0, 32)),
              owner: decoder.decode(data.subarray(32, 64)),
              uiTokenAmount: { ...was?.uiTokenAmount, amount: data.readBigUInt64LE(64).toString() },
            },
          ]
        : others;
    }
  });
};

// The recording with another price for a token account's rent than the node gave.
export const withRent = (recorded: RecordedSimulation, lamports: number): RecordedSimulation => ({
  ...recorded,
  rpc: recorded.rpc.map((exchange) =>
    exchange.request.method === 'getMinimumBalanceForRentExemption'
      ? {
          request: exchange.request,
          reply: JSON.stringify({ jsonrpc: '2.0', result: lamports, id: 1 }),
        }
      : exchange,
  ),
});

// The recorded request and reply for one method. Each is asked once, except the reads.
export const exchangeOf = (recorded: RecordedSimulation, method: string): Exchange => {
  const exchange = recorded.rpc.find((each) => each.request.method === method);
  if (exchange === undefined) throw new Error(`the recording has no ${method}`);
  return exchange;
};

export const simulationOf = (recorded: RecordedSimulation): SimulationValue => {
  const exchange = recorded.rpc.find((each) => each.request.method === 'simulateTransaction');
  return (JSON.parse(exchange?.reply ?? '{}') as Reply<SimulationValue>).result.value;
};

// The addresses the read before the simulation asked for: every account the swap can change.
export const readAddressesOf = (recorded: RecordedSimulation): string[] => {
  const reads = recorded.rpc.filter((each) => each.request.method === 'getMultipleAccounts');
  return reads.at(-1)?.request.params[0] as string[];
};

const addressEncoder = getAddressEncoder();

export type TokenFields = {
  readonly mint?: string;
  readonly owner?: string;
  readonly amount?: bigint;
  readonly delegate?: string | null;
  readonly state?: number;
  readonly closeAuthority?: string | null;
};

// Token account bytes with some fields rewritten; from nothing, an empty account in use.
export const tokenData = (fields: TokenFields, from?: Uint8Array): Uint8Array => {
  const data = new Uint8Array(TOKEN_ACCOUNT_BYTES);
  if (from === undefined) data[108] = 1;
  else data.set(from.subarray(0, TOKEN_ACCOUNT_BYTES));
  const view = new DataView(data.buffer);
  const put = (offset: number, address: string): void => {
    data.set(addressEncoder.encode(address as Parameters<typeof addressEncoder.encode>[0]), offset);
  };
  const putOptional = (offset: number, address: string | null): void => {
    view.setUint32(offset, address === null ? 0 : 1, true);
    if (address === null) data.fill(0, offset + 4, offset + 36);
    else put(offset + 4, address);
  };
  if (fields.mint !== undefined) put(0, fields.mint);
  if (fields.owner !== undefined) put(32, fields.owner);
  if (fields.amount !== undefined) view.setBigUint64(64, fields.amount, true);
  if (fields.delegate !== undefined) putOptional(72, fields.delegate);
  if (fields.state !== undefined) data[108] = fields.state;
  if (fields.closeAuthority !== undefined) putOptional(129, fields.closeAuthority);
  return data;
};

export const tokenAccount = (fields: TokenFields, lamports = 2_039_280n): ChainAccount => ({
  lamports,
  owner: TOKEN_PROGRAM,
  space: TOKEN_ACCOUNT_BYTES,
  data: tokenData(fields),
});

// Rewrites fields of a token account in a recorded reply, in place.
export const rewriteToken = (account: RpcAccount | null | undefined, fields: TokenFields): void => {
  if (account == null) throw new Error('there is no account here to rewrite');
  const data = tokenData(fields, new Uint8Array(Buffer.from(account.data[0], 'base64')));
  account.data = [Buffer.from(data).toString('base64'), 'base64'];
};

export const rpcTokenAccount = (fields: TokenFields, lamports = 2_039_280): RpcAccount => ({
  lamports,
  owner: TOKEN_PROGRAM,
  space: TOKEN_ACCOUNT_BYTES,
  data: [Buffer.from(tokenData(fields)).toString('base64'), 'base64'],
});
