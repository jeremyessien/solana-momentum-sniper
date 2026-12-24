import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { getBase58Decoder } from '@solana/kit';
import { loadConfig } from '../src/infrastructure/config/configLoader.js';
import { heliusEndpoints, redactApiKey } from '../src/infrastructure/solana/heliusEndpoints.js';

// Usage: pnpm capture:curve-trade-fixtures <curve address>...
// Saves recent single-trade Pump.fun transactions on those curves, with the program's own
// TradeEvent, so the quote tests can replay real trades.

const OUTPUT = 'tests/fixtures/pumpfun-curve-trades.json';
const SIGNATURES_PER_PAGE = 200;
const MAX_PAGES_PER_CURVE = 5;
const MAX_TRADES_PER_CURVE = 30;
const TRADE_EVENT_DISCRIMINATOR = [189, 219, 127, 211, 78, 230, 97, 238];
const PROGRAM_DATA_PREFIX = 'Program data: ';

function fail(reason: string): never {
  console.error(`capture failed (${reason}); ${OUTPUT} left unchanged`);
  process.exit(1);
}

const curves = process.argv.slice(2);
if (curves.length === 0) fail('pass at least one curve address');

const config = loadConfig();
if (config.kind === 'err') fail(`config did not load: ${config.error.issues.join('; ')}`);
const url = heliusEndpoints(config.value.HELIUS_API_KEY).http;

// Plain JSON-RPC: some trades are version 1 transactions, which the kit client's types don't cover.
// Each request costs Helius credits. A graduated coin can take many pages to reach its curve trades, and
// on busy curves most transactions touching the curve are other bots' probes, not trades (24 Dec 2026:
// 1,500 requests kept 10 trades), so the cap ends the capture and keeps what it has.
const MAX_REQUESTS = 1_500;
const REQUEST_TIMEOUT_MS = 15_000;
let requests = 0;

class RequestCapReached extends Error {}

const rpc = async (method: string, params: unknown[]): Promise<unknown> => {
  requests += 1;
  if (requests > MAX_REQUESTS) throw new RequestCapReached();
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch((error: unknown) =>
    fail(`${method}: ${redactApiKey(error instanceof Error ? error.message : String(error))}`),
  );
  const body = (await response
    .json()
    .catch((error: unknown) =>
      fail(`${method}: HTTP ${response.status}, body unreadable (${redactApiKey(String(error))})`),
    )) as { result?: unknown; error?: { message?: string } };
  if (body.error !== undefined) fail(`${method}: ${redactApiKey(body.error.message ?? '')}`);
  return body.result;
};

const base58 = getBase58Decoder();

type TradeEvent = {
  readonly solAmount: bigint;
  readonly tokenAmount: bigint;
  readonly isBuy: boolean;
  readonly user: string;
  readonly virtualSolReserves: bigint;
  readonly virtualTokenReserves: bigint;
  readonly realSolReserves: bigint;
  readonly realTokenReserves: bigint;
  readonly feeBasisPoints: bigint;
  readonly fee: bigint;
  readonly creatorFeeBasisPoints: bigint;
  readonly creatorFee: bigint;
};

// Field order from the Pump.fun IDL's TradeEvent; later fields are not needed here.
const decodeTradeEvent = (bytes: Buffer): TradeEvent | null => {
  if (!TRADE_EVENT_DISCRIMINATOR.every((byte, i) => bytes[i] === byte)) return null;
  let offset = 8;
  const pubkey = (): string => {
    const value = base58.decode(bytes.subarray(offset, offset + 32));
    offset += 32;
    return value;
  };
  const u64 = (): bigint => {
    const value = bytes.readBigUInt64LE(offset);
    offset += 8;
    return value;
  };
  try {
    pubkey();
    const solAmount = u64();
    const tokenAmount = u64();
    const isBuy = bytes[offset++] === 1;
    const user = pubkey();
    offset += 8;
    const virtualSolReserves = u64();
    const virtualTokenReserves = u64();
    const realSolReserves = u64();
    const realTokenReserves = u64();
    pubkey();
    const feeBasisPoints = u64();
    const fee = u64();
    pubkey();
    const creatorFeeBasisPoints = u64();
    const creatorFee = u64();
    return {
      solAmount,
      tokenAmount,
      isBuy,
      user,
      virtualSolReserves,
      virtualTokenReserves,
      realSolReserves,
      realTokenReserves,
      feeBasisPoints,
      fee,
      creatorFeeBasisPoints,
      creatorFee,
    };
  } catch {
    return null;
  }
};

type RpcTransaction = {
  readonly slot: number;
  readonly transaction: { readonly message: { readonly accountKeys: readonly string[] } };
  readonly meta: {
    readonly err: unknown;
    readonly fee: number;
    readonly preBalances: readonly number[];
    readonly postBalances: readonly number[];
    readonly logMessages?: readonly string[];
    readonly loadedAddresses?: {
      readonly writable: readonly string[];
      readonly readonly: readonly string[];
    };
  } | null;
};

const trades: Record<string, unknown>[] = [];
let capReached = false;
for (const curve of curves) {
  if (capReached) break;
  // A graduated coin's newest transactions are on PumpSwap, so page back to its curve trades.
  let kept = 0;
  try {
    let before: string | undefined;
    for (let page = 0; page < MAX_PAGES_PER_CURVE && kept < MAX_TRADES_PER_CURVE; page += 1) {
      const signatures = (await rpc('getSignaturesForAddress', [
        curve,
        {
          limit: SIGNATURES_PER_PAGE,
          commitment: 'confirmed',
          ...(before !== undefined && { before }),
        },
      ])) as readonly { signature: string; err: unknown }[];
      if (signatures.length === 0) break;
      before = signatures.at(-1)?.signature;
      console.error(`${curve}: page ${page + 1}, kept ${kept} so far, ${requests} requests in all`);
      for (const { signature, err } of signatures) {
        if (err !== null || kept >= MAX_TRADES_PER_CURVE) continue;
        const tx = (await rpc('getTransaction', [
          signature,
          { encoding: 'json', maxSupportedTransactionVersion: 1, commitment: 'confirmed' },
        ])) as RpcTransaction | null;
        if (tx?.meta === null || tx?.meta === undefined || tx.meta.err !== null) continue;
        const logs = tx.meta.logMessages ?? [];
        const events = logs
          .filter((line) => line.startsWith(PROGRAM_DATA_PREFIX))
          .map((line) =>
            decodeTradeEvent(Buffer.from(line.slice(PROGRAM_DATA_PREFIX.length), 'base64')),
          )
          .filter((event): event is TradeEvent => event !== null);
        const instructions = logs
          .map((line) => /^Program log: Instruction: ((?:Buy|Sell)\w*)$/.exec(line)?.[1])
          .filter((name): name is string => name !== undefined);
        if (events.length !== 1 || instructions.length !== 1) continue;
        const event = events[0] as TradeEvent;
        const keys = [
          ...tx.transaction.message.accountKeys,
          ...(tx.meta.loadedAddresses?.writable ?? []),
          ...(tx.meta.loadedAddresses?.readonly ?? []),
        ];
        const userIndex = keys.indexOf(event.user);
        // What the trader paid, when the trader also paid the network fee and nothing else moved their SOL.
        let buyerPaid: string | null = null;
        if (event.isBuy && userIndex === 0) {
          const paid =
            BigInt(tx.meta.preBalances[0] ?? 0) -
            BigInt(tx.meta.postBalances[0] ?? 0) -
            BigInt(tx.meta.fee);
          if (paid === event.solAmount + event.fee + event.creatorFee) buyerPaid = paid.toString();
        }
        trades.push({
          signature,
          slot: tx.slot,
          curve,
          instruction: instructions[0],
          isBuy: event.isBuy,
          solAmount: event.solAmount.toString(),
          tokenAmount: event.tokenAmount.toString(),
          after: {
            virtualTokenReserves: event.virtualTokenReserves.toString(),
            virtualQuoteReserves: event.virtualSolReserves.toString(),
            realTokenReserves: event.realTokenReserves.toString(),
            realQuoteReserves: event.realSolReserves.toString(),
          },
          feeBasisPoints: event.feeBasisPoints.toString(),
          fee: event.fee.toString(),
          creatorFeeBasisPoints: event.creatorFeeBasisPoints.toString(),
          creatorFee: event.creatorFee.toString(),
          buyerPaid,
        });
        kept += 1;
      }
    }
  } catch (error) {
    if (!(error instanceof RequestCapReached)) throw error;
    capReached = true;
  }
  console.log(`${curve}: kept ${kept} single-trade transactions`);
}
if (capReached) console.log(`stopped at the ${MAX_REQUESTS}-request cap; keeping what was found`);
if (trades.length === 0) fail('no single-trade transactions found');

const fixture = { capturedAt: new Date().toISOString(), trades };
const temp = `${OUTPUT}.${randomUUID()}.tmp`;
try {
  writeFileSync(temp, `${JSON.stringify(fixture, null, 2)}\n`);
  renameSync(temp, OUTPUT);
} catch (error) {
  try {
    rmSync(temp, { force: true });
  } catch {}
  fail(`write failed: ${error instanceof Error ? error.message : String(error)}`);
}
console.log(`wrote ${trades.length} trades to ${OUTPUT} using ${requests} requests`);
