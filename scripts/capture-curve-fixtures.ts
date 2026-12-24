import { renameSync, writeFileSync } from 'node:fs';
import {
  type Address,
  address,
  createSolanaRpc,
  getAddressEncoder,
  getProgramDerivedAddress,
} from '@solana/kit';
import { decodeBondingCurve } from '../src/curveTracker/decodeBondingCurve.js';
import { loadConfig } from '../src/infrastructure/config/configLoader.js';
import type { BondingCurveClass, BondingCurveState } from '../src/shared/bondingCurveState.js';
import {
  classifyBondingCurve,
  DEFAULT_ADDRESS,
  WRAPPED_SOL_MINT,
} from '../src/shared/bondingCurveState.js';

const PUMP_PROGRAM = address('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const OUTPUT = 'tests/fixtures/bonding-curve-accounts.json';
const MIGRATED_MAYHEM_MINT = 'HpMd6pXimu8ZrxpesKPke1C7TZ84HhVcdgoJYJmaqB9n';
const MIGRATED_NON_SOL_MINT = '61Z4WpkM3Avf1txxkoMrR9qgxTXQ1MHuQtQWbCzXCUTX';
const MIGRATED_NON_SOL_QUOTE_MINT = '3seAnfxPK9FVoPv5Ar3HG42SbqgoXWUe5VKDK9nnpump';
const CAPTURE_TIMEOUT_MS = 15 * 60_000;

const LIVE_CLASSES = [
  'standard_untraded',
  'standard_traded',
  'mayhem_live',
  'non_sol_quote_live',
] as const;
type LiveClass = (typeof LIVE_CLASSES)[number];

type PumpPortalCreate = {
  readonly mint?: unknown;
  readonly pool?: unknown;
  readonly txType?: unknown;
  readonly vTokensInBondingCurve?: unknown;
  readonly vSolInBondingCurve?: unknown;
};

type Reference = Record<string, string | null>;

type Fixture = {
  readonly name: string;
  readonly mint: string;
  readonly curveAddress: string;
  readonly slot: string;
  readonly capturedAt: string;
  readonly dataBase64: string;
  readonly reference: Reference;
};

type CurveRead = {
  readonly curve: Address;
  readonly slot: bigint;
  readonly data: string;
  readonly state: BondingCurveState;
};

const configResult = loadConfig();
if (configResult.kind === 'err') {
  console.error('config load failed:', configResult.error.issues);
  process.exit(1);
}
const rpc = createSolanaRpc(
  `https://mainnet.helius-rpc.com/?api-key=${configResult.value.HELIUS_API_KEY}`,
);
const addressEncoder = getAddressEncoder();

const curveAddressOf = async (mint: string): Promise<Address> => {
  const [pda] = await getProgramDerivedAddress({
    programAddress: PUMP_PROGRAM,
    seeds: [new TextEncoder().encode('bonding-curve'), addressEncoder.encode(address(mint))],
  });
  return pda;
};

const readCurve = async (mint: string): Promise<CurveRead> => {
  const curve = await curveAddressOf(mint);
  const info = await rpc
    .getAccountInfo(curve, { encoding: 'base64', commitment: 'confirmed' })
    .send();
  if (info.value === null) throw new Error(`curve account missing for ${mint}`);
  const data = info.value.data[0];
  const decoded = decodeBondingCurve(new Uint8Array(Buffer.from(data, 'base64')));
  if (decoded.kind === 'err') {
    throw new Error(`decode failed for ${mint}: ${JSON.stringify(decoded.error)}`);
  }
  return { curve, slot: info.context.slot, data, state: decoded.value };
};

const mintSupplyOf = async (mint: string): Promise<string> =>
  (await rpc.getTokenSupply(address(mint), { commitment: 'confirmed' }).send()).value.amount;

const quoteMintFactsOf = async (account: string): Promise<Reference> => {
  const info = await rpc
    .getAccountInfo(address(account), { encoding: 'jsonParsed', commitment: 'confirmed' })
    .send();
  const data = info.value?.data;
  const parsedType =
    data !== undefined && !Array.isArray(data) && typeof data === 'object' && 'parsed' in data
      ? (data.parsed as { type?: unknown }).type
      : undefined;
  return {
    quoteMintOwner: info.value?.owner ?? null,
    quoteMintAccountType: typeof parsedType === 'string' ? parsedType : null,
  };
};

const toRaw = (value: unknown, decimals: number): bigint | undefined =>
  typeof value === 'number' && Number.isFinite(value)
    ? BigInt(Math.round(value * 10 ** decimals))
    : undefined;

const SOL_QUOTE_MINTS = new Set([DEFAULT_ADDRESS, WRAPPED_SOL_MINT]);

const withinOne = (a: bigint, b: bigint): boolean => a - b <= 1n && b - a <= 1n;

const liveClassOf = (curveClass: BondingCurveClass, untraded: boolean): LiveClass | undefined => {
  if (curveClass === 'non_sol_quote') return 'non_sol_quote_live';
  if (curveClass === 'mayhem') return untraded ? 'mayhem_live' : undefined;
  return untraded ? 'standard_untraded' : 'standard_traded';
};

const fixtureOf = async (
  name: string,
  mint: string,
  read: CurveRead,
  reference: Reference,
): Promise<Fixture> => {
  const quoteMintFacts = SOL_QUOTE_MINTS.has(read.state.quoteMint)
    ? {}
    : await quoteMintFactsOf(read.state.quoteMint);
  return {
    name,
    mint,
    curveAddress: read.curve,
    slot: read.slot.toString(),
    capturedAt: new Date().toISOString(),
    dataBase64: read.data,
    reference: { ...reference, ...quoteMintFacts, mintSupplyRaw: await mintSupplyOf(mint) },
  };
};

const captureMigratedFixtures = async (): Promise<Fixture[]> => [
  await fixtureOf(
    'mayhem_migrated',
    MIGRATED_MAYHEM_MINT,
    await readCurve(MIGRATED_MAYHEM_MINT),
    {},
  ),
  await fixtureOf(
    'non_sol_quote_migrated',
    MIGRATED_NON_SOL_MINT,
    await readCurve(MIGRATED_NON_SOL_MINT),
    { expectedQuoteMint: MIGRATED_NON_SOL_QUOTE_MINT },
  ),
];

const captureLiveFixtures = (): Promise<Fixture[]> =>
  new Promise((resolve, reject) => {
    const claimed = new Set<LiveClass>();
    const captured = new Map<LiveClass, Fixture>();
    const ws = new WebSocket('wss://pumpportal.fun/api/data');
    let settled = false;

    const settle = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.close();
      outcome();
    };
    const missing = (): LiveClass[] => LIVE_CLASSES.filter((name) => !captured.has(name));
    const fail = (reason: string): void =>
      settle(() => reject(new Error(`${reason}; missing: ${missing().join(', ')}`)));

    const timer = setTimeout(() => fail('timeout'), CAPTURE_TIMEOUT_MS);
    ws.addEventListener('open', () => ws.send(JSON.stringify({ method: 'subscribeNewToken' })));
    ws.addEventListener('error', () => fail('pumpportal socket error'));
    ws.addEventListener('close', () => fail('pumpportal socket closed'));
    ws.addEventListener('message', async (event) => {
      try {
        const frame = JSON.parse(String(event.data)) as PumpPortalCreate;
        if (frame.txType !== 'create' || frame.pool !== 'pump') return;
        if (typeof frame.mint !== 'string') return;
        const mint = frame.mint;
        const frameTokens = toRaw(frame.vTokensInBondingCurve, 6);
        const frameLamports = toRaw(frame.vSolInBondingCurve, 9);
        if (frameTokens === undefined || frameLamports === undefined) return;
        const read = await readCurve(mint);
        const curveClass = classifyBondingCurve(read.state);
        const solQuoted = SOL_QUOTE_MINTS.has(read.state.quoteMint);
        const untraded =
          solQuoted &&
          withinOne(read.state.virtualTokenReserves, frameTokens) &&
          withinOne(read.state.virtualQuoteReserves, frameLamports);
        const slotName = liveClassOf(curveClass, untraded);
        if (slotName === undefined || claimed.has(slotName) || settled) return;
        claimed.add(slotName);

        const keepPumpPortalReference = untraded;
        const reference: Reference = keepPumpPortalReference
          ? {
              pumpPortalVTokensRaw: String(frameTokens),
              pumpPortalVSolLamports: String(frameLamports),
            }
          : {};
        try {
          captured.set(slotName, await fixtureOf(slotName, mint, read, reference));
        } catch (err) {
          claimed.delete(slotName);
          throw err;
        }
        console.log(`captured ${slotName}: ${mint}`);
        if (missing().length === 0) settle(() => resolve([...captured.values()]));
      } catch (err) {
        console.error('capture attempt failed:', err instanceof Error ? err.message : err);
      }
    });
  });

const writeAtomically = (path: string, content: string): void => {
  const temp = `${path}.tmp`;
  writeFileSync(temp, content);
  renameSync(temp, path);
};

try {
  const migrated = await captureMigratedFixtures();
  const live = await captureLiveFixtures();
  const fixtures = [...live, ...migrated];
  writeAtomically(OUTPUT, `${JSON.stringify(fixtures, null, 2)}\n`);
  console.log(
    `wrote ${fixtures.length} fixtures to ${OUTPUT}: ${fixtures.map((f) => f.name).join(', ')}`,
  );
  process.exit(0);
} catch (err) {
  console.error(
    'capture failed; fixture file left unchanged:',
    err instanceof Error ? err.message : err,
  );
  process.exit(1);
}
