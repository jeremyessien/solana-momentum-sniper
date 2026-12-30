import { isAddress, isBlockhash } from '@solana/kit';
import { z } from 'zod';
import { err, ok, type Result } from '../../shared/result.js';
import { describeFetchFailure, readBodyUpTo } from '../http/boundedReply.js';
import { createAddressRedactor } from '../http/redactAddress.js';
import { redactApiKey } from './heliusEndpoints.js';

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_ERROR_CHARS = 200;
// The largest honest reply is a read of 36 full lookup tables, about 400 KB as base64. The largest
// replies recorded on 29 Dec 2026 were 54 KB for a read of five tables and 20 KB for anything else.
export const MAX_REPLY_BYTES = 512 * 1024;
// Blocks most of the network has voted on. A simulation and the reads beside it all use it.
const COMMITMENT = 'confirmed';

export type ChainAccount = {
  readonly lamports: bigint;
  // The program the account belongs to.
  readonly owner: string;
  // How long its data is on chain. `data` holds only the first bytes when a read asked for fewer.
  readonly space: number;
  readonly data: Uint8Array;
};

export type TokenBalance = {
  // The account's number in the transaction.
  readonly accountIndex: number;
  readonly mint: string;
  readonly owner: string;
  readonly amount: bigint;
};

export type SimulationReply = {
  readonly slot: bigint;
  // null when the transaction would go through; otherwise the node's error, as text.
  readonly error: string | null;
  // The error is that the node does not know the transaction's blockhash, which is about the node
  // and not about what the transaction does.
  readonly blockhashNotFound: boolean;
  readonly logs: readonly string[];
  readonly unitsConsumed: bigint | undefined;
  // Lamports the node charges for the transaction.
  readonly fee: bigint | undefined;
  // What each account asked for would hold afterwards, in the order asked. A closed account comes
  // back with no lamports, and one the transaction does not name comes back null.
  readonly accounts: readonly (ChainAccount | null)[] | undefined;
  // Lamports of every account in the transaction, in the order the chain numbers them.
  readonly balances:
    | { readonly before: readonly bigint[]; readonly after: readonly bigint[] }
    | undefined;
  readonly tokenBalances:
    | { readonly before: readonly TokenBalance[]; readonly after: readonly TokenBalance[] }
    | undefined;
  // The accounts the node took from the lookup tables.
  readonly loadedAddresses:
    | { readonly writable: readonly string[]; readonly readonly: readonly string[] }
    | undefined;
};

export type ChainReadError =
  | { readonly kind: 'timeout' }
  // The caller's own signal fired.
  | { readonly kind: 'stopped' }
  | { readonly kind: 'network_error'; readonly message: string }
  | { readonly kind: 'rate_limited' }
  | { readonly kind: 'http_error'; readonly status: number }
  // The node answered, and its answer was an error.
  | { readonly kind: 'rpc_error'; readonly code: number; readonly message: string }
  | { readonly kind: 'invalid_response'; readonly message: string };

export type AccountsRead = {
  readonly slot: bigint;
  readonly accounts: readonly (ChainAccount | null)[];
};

export type SwapSimulationRpc = {
  readonly latestBlockhash: (
    signal: AbortSignal,
  ) => Promise<
    Result<{ readonly blockhash: string; readonly lastValidBlockHeight: bigint }, ChainReadError>
  >;
  // The fewest lamports an account with that much data must hold to stay open.
  readonly rentExemptMinimum: (
    dataBytes: number,
    signal: AbortSignal,
  ) => Promise<Result<bigint, ChainReadError>>;
  // `firstBytes` asks for only the start of each account's data. `minContextSlot` refuses an
  // answer from a node that has not reached that slot yet.
  readonly readAccounts: (
    addresses: readonly string[],
    options: { readonly firstBytes?: number; readonly minContextSlot?: bigint },
    signal: AbortSignal,
  ) => Promise<Result<AccountsRead, ChainReadError>>;
  // Runs the transaction against current state without sending it. Signatures are not checked, so
  // none is needed, and the blockhash in the transaction is used as it is.
  readonly simulate: (
    request: {
      readonly wireTransaction: string;
      readonly minContextSlot: bigint;
      readonly accounts: readonly string[];
    },
    signal: AbortSignal,
  ) => Promise<Result<SimulationReply, ChainReadError>>;
};

export type SwapSimulationRpcConfig = {
  readonly url: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
};

// A whole number, as a JSON number where that is exact or as the bigint parseExact made of it.
const wholeNumber = z
  .union([
    z.number().refine((value) => Number.isSafeInteger(value) && value >= 0, 'not a whole number'),
    z.bigint().nonnegative(),
  ])
  .transform((value) => BigInt(value));
const addressText = z.string().refine((value) => isAddress(value), 'not a Solana address');
const base64Text = z
  .string()
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/, 'not base64');

const accountSchema = z
  .looseObject({
    lamports: wholeNumber,
    owner: addressText,
    data: z.tuple([base64Text, z.literal('base64')]),
    space: z.number().int().nonnegative(),
  })
  .nullable();

const contextSchema = z.looseObject({ slot: wholeNumber });

const blockhashSchema = z.looseObject({
  value: z.looseObject({
    blockhash: z.string().refine((value) => isBlockhash(value), 'not a blockhash'),
    lastValidBlockHeight: wholeNumber,
  }),
});

const accountsSchema = z.looseObject({ context: contextSchema, value: z.array(accountSchema) });

const tokenBalanceSchema = z.looseObject({
  accountIndex: z.number().int().nonnegative(),
  mint: addressText,
  owner: addressText,
  uiTokenAmount: z.looseObject({
    amount: z.string().regex(/^(0|[1-9][0-9]*)$/, 'not a whole number'),
  }),
});

const simulationSchema = z.looseObject({
  context: contextSchema,
  value: z.looseObject({
    err: z.unknown(),
    logs: z.array(z.string()).nullish(),
    accounts: z.array(accountSchema).nullish(),
    unitsConsumed: wholeNumber.nullish(),
    fee: wholeNumber.nullish(),
    preBalances: z.array(wholeNumber).nullish(),
    postBalances: z.array(wholeNumber).nullish(),
    preTokenBalances: z.array(tokenBalanceSchema).nullish(),
    postTokenBalances: z.array(tokenBalanceSchema).nullish(),
    loadedAddresses: z
      .looseObject({ writable: z.array(addressText), readonly: z.array(addressText) })
      .nullish(),
  }),
});

// An error reply carries no result at all.
const envelopeSchema = z.looseObject({
  result: z.unknown().optional(),
  error: z.looseObject({ code: z.number(), message: z.string() }).nullish(),
});

type ExactReviver = (
  key: string,
  value: unknown,
  context?: { readonly source?: string },
) => unknown;

// JSON.parse rounds a whole number past 2^53. A balance above nine million SOL is past it, so such
// numbers are rebuilt from their own digits as bigint.
const parseExact = (text: string): unknown => {
  const exact: ExactReviver = (_key, value, context) =>
    typeof value === 'number' &&
    !Number.isSafeInteger(value) &&
    context?.source !== undefined &&
    /^-?[0-9]+$/.test(context.source)
      ? BigInt(context.source)
      : value;
  return (JSON.parse as (text: string, reviver: ExactReviver) => unknown)(text, exact);
};

const toAccount = (parsed: z.infer<typeof accountSchema>): ChainAccount | null =>
  parsed === null
    ? null
    : {
        lamports: parsed.lamports,
        owner: parsed.owner,
        space: parsed.space,
        data: new Uint8Array(Buffer.from(parsed.data[0], 'base64')),
      };

const toTokenBalance = (parsed: z.infer<typeof tokenBalanceSchema>): TokenBalance => ({
  accountIndex: parsed.accountIndex,
  mint: parsed.mint,
  owner: parsed.owner,
  amount: BigInt(parsed.uiTokenAmount.amount),
});

const firstIssue = (error: z.ZodError): string => {
  const issue = error.issues[0];
  return issue === undefined ? '' : `${issue.path.join('.')}: ${issue.message}`;
};

export const createSwapSimulationRpc = (config: SwapSimulationRpcConfig): SwapSimulationRpc => {
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = config.fetchImpl ?? fetch;
  // The address can carry the provider's key. Free text passed on from fetch or from the node goes
  // through this first: what fetch threw, the node's error message, and a simulation's error and
  // log lines. Everything else the node sends is a number, an address or base64, and is checked to
  // be one.
  // Takes out the address, then any "api-key=" value whoever's it is, then the address's pieces.
  const cleaned = createAddressRedactor(config.url, redactApiKey);
  // Cut after it is cleaned, so a key lying across the cut is not left half in.
  const asErrorText = (text: string): string => cleaned(text).slice(0, MAX_ERROR_CHARS);

  const call = async <T>(
    method: string,
    params: readonly unknown[],
    schema: z.ZodType<T>,
    parentSignal: AbortSignal,
  ): Promise<Result<T, ChainReadError>> => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([parentSignal, timeout]);
    let status: number;
    let body: string | undefined;
    try {
      // A redirect would send the transaction, and the provider's key, to another host.
      const response = await fetchImpl(config.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal,
        redirect: 'error',
      });
      status = response.status;
      body = await readBodyUpTo(response, MAX_REPLY_BYTES);
    } catch (e) {
      if (parentSignal.aborted) return err({ kind: 'stopped' });
      if (timeout.aborted) return err({ kind: 'timeout' });
      return err({ kind: 'network_error', message: asErrorText(describeFetchFailure(e)) });
    }
    if (status === 429) return err({ kind: 'rate_limited' });
    if (status < 200 || status >= 300) return err({ kind: 'http_error', status });
    if (body === undefined) {
      return err({
        kind: 'invalid_response',
        message: `the reply is longer than ${MAX_REPLY_BYTES} bytes`,
      });
    }
    let json: unknown;
    try {
      json = parseExact(body);
    } catch {
      return err({ kind: 'invalid_response', message: 'the reply is not JSON' });
    }
    const envelope = envelopeSchema.safeParse(json);
    if (!envelope.success) {
      return err({ kind: 'invalid_response', message: firstIssue(envelope.error) });
    }
    const failure = envelope.data.error;
    if (failure != null) {
      // The public endpoint reports its rate limit this way as well as by status.
      if (failure.code === 429) return err({ kind: 'rate_limited' });
      return err({
        kind: 'rpc_error',
        code: failure.code,
        message: asErrorText(failure.message),
      });
    }
    const result = schema.safeParse(envelope.data.result);
    if (!result.success) {
      return err({ kind: 'invalid_response', message: firstIssue(result.error) });
    }
    return ok(result.data);
  };

  return {
    latestBlockhash: async (signal) => {
      const reply = await call(
        'getLatestBlockhash',
        [{ commitment: COMMITMENT }],
        blockhashSchema,
        signal,
      );
      if (reply.kind === 'err') return reply;
      const { blockhash, lastValidBlockHeight } = reply.value.value;
      return ok({ blockhash, lastValidBlockHeight });
    },

    rentExemptMinimum: (dataBytes, signal) =>
      call(
        'getMinimumBalanceForRentExemption',
        [dataBytes, { commitment: COMMITMENT }],
        wholeNumber,
        signal,
      ),

    readAccounts: async (addresses, options, signal) => {
      const reply = await call(
        'getMultipleAccounts',
        [
          addresses,
          {
            commitment: COMMITMENT,
            encoding: 'base64',
            ...(options.firstBytes === undefined
              ? {}
              : { dataSlice: { offset: 0, length: options.firstBytes } }),
            ...(options.minContextSlot === undefined
              ? {}
              : { minContextSlot: Number(options.minContextSlot) }),
          },
        ],
        accountsSchema,
        signal,
      );
      if (reply.kind === 'err') return reply;
      const { context, value } = reply.value;
      if (value.length !== addresses.length) {
        return err({
          kind: 'invalid_response',
          message: `asked for ${addresses.length} accounts and was answered with ${value.length}`,
        });
      }
      return ok({ slot: context.slot, accounts: value.map(toAccount) });
    },

    simulate: async (request, signal) => {
      const reply = await call(
        'simulateTransaction',
        [
          request.wireTransaction,
          {
            encoding: 'base64',
            sigVerify: false,
            replaceRecentBlockhash: false,
            commitment: COMMITMENT,
            minContextSlot: Number(request.minContextSlot),
            innerInstructions: false,
            accounts: { encoding: 'base64', addresses: request.accounts },
          },
        ],
        simulationSchema,
        signal,
      );
      if (reply.kind === 'err') return reply;
      const { context, value } = reply.value;
      if (value.accounts != null && value.accounts.length !== request.accounts.length) {
        return err({
          kind: 'invalid_response',
          message: `asked for ${request.accounts.length} accounts back and was answered with ${value.accounts.length}`,
        });
      }
      // Only an explicit null means it went through. The schema has already turned down a reply
      // that leaves the field out.
      const error =
        value.err === null
          ? null
          : asErrorText(
              JSON.stringify(value.err, (_key, item: unknown) =>
                typeof item === 'bigint' ? item.toString() : item,
              ),
            );
      const { preBalances, postBalances, preTokenBalances, postTokenBalances } = value;
      return ok({
        slot: context.slot,
        error,
        blockhashNotFound: value.err === 'BlockhashNotFound',
        logs: (value.logs ?? []).map(cleaned),
        unitsConsumed: value.unitsConsumed ?? undefined,
        fee: value.fee ?? undefined,
        accounts: value.accounts == null ? undefined : value.accounts.map(toAccount),
        balances:
          preBalances == null || postBalances == null
            ? undefined
            : { before: preBalances, after: postBalances },
        tokenBalances:
          preTokenBalances == null || postTokenBalances == null
            ? undefined
            : {
                before: preTokenBalances.map(toTokenBalance),
                after: postTokenBalances.map(toTokenBalance),
              },
        loadedAddresses:
          value.loadedAddresses == null
            ? undefined
            : {
                writable: value.loadedAddresses.writable,
                readonly: value.loadedAddresses.readonly,
              },
      });
    },
  };
};
