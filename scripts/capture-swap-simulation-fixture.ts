// Records one swap simulation from mainnet for the tests: the aggregator's reply, and every reply
// the node gave while the swap was assembled, simulated and compared.
//
//   tsx scripts/capture-swap-simulation-fixture.ts <name> <wallet> <sell mint> <buy mint> <amount>
//       [compute unit limit]
//
// The wallet is any address that holds what the order sells. A simulation is not signed, so no key
// is needed and nothing here can move that wallet's funds. SOLANA_RPC_URL names the node; the
// public mainnet one is used without it.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_COMPUTE_UNIT_LIMIT } from '../src/execution/verification/assembleSwapTransaction.js';
import { simulateSwap } from '../src/execution/verification/simulateSwap.js';
import { verifySwapInstructions } from '../src/execution/verification/verifySwapInstructions.js';
import { createAddressRedactor } from '../src/infrastructure/http/redactAddress.js';
import { createJupiterBuildClient } from '../src/infrastructure/jupiter/jupiterBuildClient.js';
import { redactApiKey } from '../src/infrastructure/solana/heliusEndpoints.js';
import { createSwapSimulationRpc } from '../src/infrastructure/solana/swapSimulationRpc.js';
import type { SwapOrder } from '../src/shared/swapOrder.js';

const PUBLIC_RPC = 'https://api.mainnet-beta.solana.com';
const OUTPUT = join(
  dirname(fileURLToPath(import.meta.url)),
  '../src/execution/verification/fixtures',
);
const SLIPPAGE_BPS = 50;
const MAX_COMPUTE_UNIT_PRICE = 200_000n;
// The public node counts requests per ten seconds.
const NODE_PACE_MS = 1_100;

const [name, wallet, inputMint, outputMint, amount, limit] = process.argv.slice(2);
if (
  name === undefined ||
  wallet === undefined ||
  inputMint === undefined ||
  outputMint === undefined ||
  amount === undefined
) {
  throw new Error('usage: <name> <wallet> <sell mint> <buy mint> <amount> [compute unit limit]');
}
const computeUnitLimit = limit === undefined ? MAX_COMPUTE_UNIT_LIMIT : Number(limit);
const { SOLANA_RPC_URL: rpcUrl = PUBLIC_RPC } = process.env;
const never = new AbortController().signal;

let buildText = '';
const keepingBuild: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  buildText = await response.text();
  return new Response(buildText, { status: response.status });
};
const built = await createJupiterBuildClient({ fetchImpl: keepingBuild }).fetchSwapBuild(
  { inputMint, outputMint, inputAmount: BigInt(amount), slippageBps: SLIPPAGE_BPS, taker: wallet },
  never,
);
if (built.kind === 'err') throw new Error(`no quote: ${JSON.stringify(built.error)}`);

// A range one percent either side of the quote, as a sender with its own price source would give.
const quoted = built.value.quotedOutputAmount;
const order: SwapOrder = {
  id: `fixture:${name}`,
  inputMint,
  outputMint,
  inputAmount: BigInt(amount),
  minimumOutputAmount: (quoted * 99n) / 100n,
  maximumOutputAmount: (quoted * 101n) / 100n + 1n,
  maxSlippageBps: SLIPPAGE_BPS,
};
const checked = await verifySwapInstructions({
  order,
  build: built.value,
  wallet,
  maxComputeUnitPrice: MAX_COMPUTE_UNIT_PRICE,
});
if (checked.kind === 'err') {
  throw new Error(`the instructions were refused: ${JSON.stringify(checked.error)}`);
}

const exchanges: { request: unknown; reply: string }[] = [];
const recording: typeof fetch = async (input, init) => {
  await new Promise((resolve) => setTimeout(resolve, NODE_PACE_MS));
  const response = await fetch(input, init);
  const reply = await response.text();
  exchanges.push({ request: JSON.parse(String(init?.body)) as unknown, reply });
  return new Response(reply, { status: response.status });
};
const outcome = await simulateSwap(
  { rpc: createSwapSimulationRpc({ url: rpcUrl, fetchImpl: recording }) },
  checked.value,
  { computeUnitLimit },
  never,
);
if (outcome.kind === 'failed') {
  throw new Error(`could not be judged, nothing recorded: ${redactApiKey(outcome.reason)}`);
}

// Nothing reads what the aggregator says the lookup tables hold, so it is cut short.
const build = JSON.parse(buildText) as { addressesByLookupTableAddress?: Record<string, string[]> };
for (const [table, held] of Object.entries(build.addressesByLookupTableAddress ?? {})) {
  (build.addressesByLookupTableAddress ?? {})[table] = held.slice(0, 2);
}
const summary =
  outcome.kind === 'accepted'
    ? {
        kind: outcome.kind,
        inputSpent: outcome.simulated.inputSpent.toString(),
        outputReceived: outcome.simulated.outputReceived.toString(),
        fee: outcome.simulated.fee.toString(),
        rentPaid: outcome.simulated.rentPaid.toString(),
        unitsConsumed: outcome.simulated.unitsConsumed.toString(),
        simulatedAtSlot: outcome.simulated.simulatedAtSlot.toString(),
      }
    : outcome;
const fixture = {
  recordedAt: new Date().toISOString(),
  wallet,
  order: {
    id: order.id,
    inputMint,
    outputMint,
    inputAmount: order.inputAmount.toString(),
    minimumOutputAmount: order.minimumOutputAmount.toString(),
    maximumOutputAmount: order.maximumOutputAmount.toString(),
    maxSlippageBps: order.maxSlippageBps,
  },
  maxComputeUnitPrice: MAX_COMPUTE_UNIT_PRICE.toString(),
  computeUnitLimit,
  outcome: summary,
  build,
  rpc: exchanges,
};
const fixtureText = `${JSON.stringify(fixture, null, 1)}\n`;
// Replies are kept as the node sent them, and the file goes into a public repository. So when the
// node is a private one, a recording in which the cleaner finds anything to take out is not
// written. That errs on the safe side: a host that is a short common word (rpc, api) matches text
// that every reply holds, and nothing can be recorded from such a node.
if (
  rpcUrl !== PUBLIC_RPC &&
  createAddressRedactor(rpcUrl, redactApiKey)(fixtureText) !== fixtureText
) {
  throw new Error(
    "nothing recorded: the recording holds text that matches part of the node's address",
  );
}
mkdirSync(OUTPUT, { recursive: true });
const path = join(OUTPUT, `simulation-${name}.json`);
writeFileSync(path, fixtureText);
process.stdout.write(
  `${JSON.stringify({ path, route: built.value.routeLabels, outcome: summary }, null, 1)}\n`,
);
