import { isAddress } from '@solana/kit';
import { z } from 'zod';
import { JUPITER_API_BASE_URL } from '../../shared/externalApis.js';
import { err, ok, type Result } from '../../shared/result.js';
import type { SwapBuild, SwapInstruction } from '../../shared/swapOrder.js';
import type { Clock } from '../clock/clock.js';

const DEFAULT_TIMEOUT_MS = 10_000;
// The reply format this client reads. The service's default moves to "1" on 1 February 2027, so it
// is always asked for by name.
const TRANSACTION_VERSION = 0;
const MAX_ERROR_BODY_CHARS = 200;
// Real replies ran from 16 to 58 KB on 29 Dec 2026, most of it lookup-table contents. A body past
// this is not a quote and is dropped unparsed. The limit bounds the cost of a hostile reply, it
// does not remove it: one made to fail every field took about half a second and 450 MiB to turn
// down at this size, and 1.9 s at four times the size.
export const MAX_REPLY_BYTES = 256 * 1024;
const U64_MAX = (1n << 64n) - 1n;

const addressSchema = z.string().refine((value) => isAddress(value), 'not a Solana address');
const amountSchema = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/, 'not a whole number')
  .transform((value) => BigInt(value))
  .refine((value) => value <= U64_MAX, 'larger than a token amount can be');
const base64Schema = z
  .string()
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/, 'not base64');

const instructionSchema = z.looseObject({
  programId: addressSchema,
  accounts: z.array(
    z.looseObject({ pubkey: addressSchema, isSigner: z.boolean(), isWritable: z.boolean() }),
  ),
  data: base64Schema,
});

const buildSchema = z.looseObject({
  inputMint: z.string(),
  outputMint: z.string(),
  inAmount: amountSchema,
  outAmount: amountSchema,
  otherAmountThreshold: amountSchema,
  swapMode: z.string(),
  slippageBps: z.number().int(),
  priceImpactPct: z.string().regex(/^-?[0-9]+(\.[0-9]+)?$/, 'not a decimal number'),
  routePlan: z.array(z.looseObject({ swapInfo: z.looseObject({ label: z.string() }) })).min(1),
  computeBudgetInstructions: z.array(instructionSchema),
  setupInstructions: z.array(instructionSchema),
  swapInstruction: instructionSchema,
  cleanupInstruction: instructionSchema.nullish(),
  otherInstructions: z.array(instructionSchema),
  tipInstruction: instructionSchema.nullish(),
  // The service documents this field as nullable.
  addressesByLookupTableAddress: z.record(addressSchema, z.array(z.string())).nullish(),
  transactionVersion: z.number(),
});

// The body as text, or undefined once it has run past the limit; the rest is then left unread.
const readBody = async (response: Response, limit: number): Promise<string | undefined> => {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      void reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
};

export type SwapBuildRequest = {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inputAmount: bigint;
  readonly slippageBps: number;
  readonly taker: string;
};

// 'mismatch' is an answer to a different question than the one asked (another token, another
// amount, a looser price floor, another reply format). It is never usable, whatever the cause.
export type SwapBuildError =
  | { readonly kind: 'timeout' }
  // The caller's own signal fired, before the request went out or while it was in flight.
  | { readonly kind: 'stopped' }
  | { readonly kind: 'network_error'; readonly message: string }
  | { readonly kind: 'rate_limited' }
  | { readonly kind: 'http_error'; readonly status: number; readonly body: string }
  | { readonly kind: 'invalid_response'; readonly message: string }
  | { readonly kind: 'mismatch'; readonly field: string };

export type JupiterBuildClient = {
  readonly fetchSwapBuild: (
    request: SwapBuildRequest,
    signal: AbortSignal,
  ) => Promise<Result<SwapBuild, SwapBuildError>>;
};

export type JupiterBuildClientConfig = {
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  // The service limits requests per second. With pacing set, a request waits until minIntervalMs
  // has passed since the one before it.
  readonly pacing?: {
    readonly minIntervalMs: number;
    readonly clock: Pick<Clock, 'monotonicMs' | 'sleep'>;
  };
};

type ParsedInstruction = z.infer<typeof instructionSchema>;

const toInstruction = (parsed: ParsedInstruction): SwapInstruction => ({
  programId: parsed.programId,
  accounts: parsed.accounts.map((account) => ({
    pubkey: account.pubkey,
    isSigner: account.isSigner,
    isWritable: account.isWritable,
  })),
  data: new Uint8Array(Buffer.from(parsed.data, 'base64')),
});

// The lowest output the requested slippage allows. A reply whose floor is below this would let the
// swap settle at a worse price than the order accepts. Rounded up, as the service rounds its own
// floor, so a floor even a fraction of a unit looser is refused.
export const slippageFloor = (quotedOutputAmount: bigint, slippageBps: number): bigint =>
  (quotedOutputAmount * BigInt(10_000 - slippageBps) + 9_999n) / 10_000n;

const findMismatch = (
  request: SwapBuildRequest,
  reply: z.infer<typeof buildSchema>,
): string | undefined => {
  if (reply.inputMint !== request.inputMint) return 'inputMint';
  if (reply.outputMint !== request.outputMint) return 'outputMint';
  if (reply.inAmount !== request.inputAmount) return 'inAmount';
  if (reply.swapMode !== 'ExactIn') return 'swapMode';
  if (reply.slippageBps !== request.slippageBps) return 'slippageBps';
  if (reply.otherAmountThreshold > reply.outAmount) return 'otherAmountThreshold';
  if (reply.otherAmountThreshold < slippageFloor(reply.outAmount, request.slippageBps)) {
    return 'otherAmountThreshold';
  }
  if (reply.transactionVersion !== TRANSACTION_VERSION) return 'transactionVersion';
  return undefined;
};

// Node reports a failed fetch as "fetch failed" and keeps the reason (refused, not found) in cause.
const describeFetchFailure = (e: unknown): string => {
  if (!(e instanceof Error)) return String(e);
  const cause: unknown = e.cause;
  return cause instanceof Error ? `${e.message}: ${cause.message}` : e.message;
};

export const createJupiterBuildClient = (
  config: JupiterBuildClientConfig = {},
): JupiterBuildClient => {
  const baseUrl = (config.baseUrl ?? JUPITER_API_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = config.fetchImpl ?? fetch;
  const { pacing } = config;
  let lastRequestAtMs: number | undefined;

  const fetchSwapBuild = async (
    request: SwapBuildRequest,
    parentSignal: AbortSignal,
  ): Promise<Result<SwapBuild, SwapBuildError>> => {
    const query = new URLSearchParams({
      inputMint: request.inputMint,
      outputMint: request.outputMint,
      amount: request.inputAmount.toString(),
      slippageBps: request.slippageBps.toString(),
      taker: request.taker,
      transactionVersion: String(TRANSACTION_VERSION),
    });

    if (pacing !== undefined) {
      if (lastRequestAtMs !== undefined) {
        const waitMs = lastRequestAtMs + pacing.minIntervalMs - pacing.clock.monotonicMs();
        if (waitMs > 0) {
          try {
            await pacing.clock.sleep(waitMs, { signal: parentSignal });
          } catch {
            return err({ kind: 'stopped' });
          }
        }
      }
      lastRequestAtMs = pacing.clock.monotonicMs();
    }

    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([parentSignal, timeout]);

    let status: number;
    let body: string | undefined;
    try {
      // A redirect would send the order, and later the instructions to sign, to another host.
      const response = await fetchImpl(`${baseUrl}/swap/v2/build?${query.toString()}`, {
        signal,
        redirect: 'error',
      });
      status = response.status;
      body = await readBody(response, MAX_REPLY_BYTES);
    } catch (e) {
      if (parentSignal.aborted) return err({ kind: 'stopped' });
      if (timeout.aborted) return err({ kind: 'timeout' });
      return err({ kind: 'network_error', message: describeFetchFailure(e) });
    }

    if (status === 429) return err({ kind: 'rate_limited' });
    if (status < 200 || status >= 300) {
      return err({
        kind: 'http_error',
        status,
        body: (body ?? '').slice(0, MAX_ERROR_BODY_CHARS),
      });
    }
    if (body === undefined) {
      return err({
        kind: 'invalid_response',
        message: `the reply is longer than ${MAX_REPLY_BYTES} bytes`,
      });
    }

    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      return err({ kind: 'invalid_response', message: 'the reply is not JSON' });
    }
    const parsed = buildSchema.safeParse(json);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue === undefined ? '' : `${issue.path.join('.')}: ${issue.message}`;
      return err({ kind: 'invalid_response', message: where });
    }
    const reply = parsed.data;
    const mismatch = findMismatch(request, reply);
    if (mismatch !== undefined) return err({ kind: 'mismatch', field: mismatch });

    return ok({
      inputMint: reply.inputMint,
      outputMint: reply.outputMint,
      inputAmount: reply.inAmount,
      quotedOutputAmount: reply.outAmount,
      worstCaseOutputAmount: reply.otherAmountThreshold,
      slippageBps: reply.slippageBps,
      // Despite the field's name this is a fraction: "0.001" is 0.1%.
      priceImpactFraction: Number(reply.priceImpactPct),
      routeLabels: reply.routePlan.map((step) => step.swapInfo.label),
      computeBudgetInstructions: reply.computeBudgetInstructions.map(toInstruction),
      setupInstructions: reply.setupInstructions.map(toInstruction),
      swapInstruction: toInstruction(reply.swapInstruction),
      cleanupInstruction:
        reply.cleanupInstruction == null ? null : toInstruction(reply.cleanupInstruction),
      otherInstructions: reply.otherInstructions.map(toInstruction),
      tipInstruction: reply.tipInstruction == null ? null : toInstruction(reply.tipInstruction),
      lookupTableAddresses: Object.keys(reply.addressesByLookupTableAddress ?? {}),
    });
  };

  return { fetchSwapBuild };
};
