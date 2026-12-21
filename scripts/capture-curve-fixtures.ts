import { writeFileSync } from 'node:fs';
import {
  type Address,
  address,
  createSolanaRpc,
  getAddressEncoder,
  getProgramDerivedAddress,
} from '@solana/kit';
import { loadConfig } from '../src/infrastructure/config/configLoader.js';

const PUMP_PROGRAM = address('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const OUTPUT = 'tests/fixtures/bonding-curve-accounts.json';
const MIGRATED_MAYHEM_MINT = 'HpMd6pXimu8ZrxpesKPke1C7TZ84HhVcdgoJYJmaqB9n';
const MIGRATED_NON_SOL_MINT = '61Z4WpkM3Avf1txxkoMrR9qgxTXQ1MHuQtQWbCzXCUTX';
const CAPTURE_TIMEOUT_MS = 180_000;

type PumpPortalCreate = {
  readonly mint: string;
  readonly pool: string;
  readonly txType: string;
  readonly vTokensInBondingCurve: number;
  readonly vSolInBondingCurve: number;
};

type Fixture = {
  readonly name: string;
  readonly mint: string;
  readonly curveAddress: string;
  readonly slot: string;
  readonly capturedAt: string;
  readonly dataBase64: string;
  readonly reference: Record<string, string | null>;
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

const mintSupplyOf = async (mint: string): Promise<string> => {
  const supply = await rpc.getTokenSupply(address(mint)).send();
  return supply.value.amount;
};

type CurveRead = { curve: Address; slot: bigint; data: string };

const readCurve = async (mint: string): Promise<CurveRead> => {
  const curve = await curveAddressOf(mint);
  const info = await rpc
    .getAccountInfo(curve, { encoding: 'base64', commitment: 'confirmed' })
    .send();
  if (info.value === null) throw new Error(`curve account missing for ${mint}`);
  return { curve, slot: info.context.slot, data: info.value.data[0] };
};

const toRaw = (value: number, decimals: number): string =>
  BigInt(Math.round(value * 10 ** decimals)).toString();

const decodeFlags = (base64: string): { mayhem: boolean; vTok: bigint } => {
  const bytes = Buffer.from(base64, 'base64');
  return { mayhem: bytes[81] === 1, vTok: bytes.readBigUInt64LE(8) };
};

const fixtureFor = async (
  name: string,
  mint: string,
  reference: Record<string, string | null>,
  preRead?: CurveRead,
): Promise<Fixture> => {
  const { curve, slot, data } = preRead ?? (await readCurve(mint));
  return {
    name,
    mint,
    curveAddress: curve,
    slot: slot.toString(),
    capturedAt: new Date().toISOString(),
    dataBase64: data,
    reference: { ...reference, mintSupplyRaw: await mintSupplyOf(mint) },
  };
};

const captureLiveFixtures = (): Promise<Fixture[]> =>
  new Promise((resolve, reject) => {
    const wanted = new Map<string, Fixture>();
    const ws = new WebSocket('wss://pumpportal.fun/api/data');
    const finish = (): void => {
      ws.close();
      resolve([...wanted.values()]);
    };
    const timer = setTimeout(finish, CAPTURE_TIMEOUT_MS);
    ws.addEventListener('open', () => ws.send(JSON.stringify({ method: 'subscribeNewToken' })));
    ws.addEventListener('error', () => reject(new Error('pumpportal socket error')));
    ws.addEventListener('message', async (event) => {
      const frame = JSON.parse(String(event.data)) as Partial<PumpPortalCreate>;
      if (frame.txType !== 'create' || frame.pool !== 'pump' || frame.mint === undefined) return;
      try {
        const { mint, vTokensInBondingCurve = 0, vSolInBondingCurve = 0 } = frame;
        const read = await readCurve(mint);
        const { mayhem, vTok } = decodeFlags(read.data);
        const frameVTokRaw = toRaw(vTokensInBondingCurve, 6);
        const untraded = BigInt(frameVTokRaw) - vTok <= 1n && vTok - BigInt(frameVTokRaw) <= 1n;
        const reference = {
          pumpPortalVTokensRaw: frameVTokRaw,
          pumpPortalVSolLamports: toRaw(vSolInBondingCurve, 9),
        };
        const slotName = mayhem
          ? 'mayhem_live'
          : untraded
            ? 'standard_untraded'
            : 'standard_traded';
        if (!wanted.has(slotName)) {
          wanted.set(slotName, await fixtureFor(slotName, mint, untraded ? reference : {}, read));
          console.log(`captured ${slotName}: ${mint}`);
        }
        if (wanted.size === 3) {
          clearTimeout(timer);
          finish();
        }
      } catch (err) {
        console.error('capture attempt failed:', err instanceof Error ? err.message : err);
      }
    });
  });

const main = async (): Promise<void> => {
  const live = await captureLiveFixtures();
  const migrated = [
    await fixtureFor('mayhem_migrated', MIGRATED_MAYHEM_MINT, {}),
    await fixtureFor('non_sol_quote_migrated', MIGRATED_NON_SOL_MINT, {
      expectedQuoteMint: '3seAnfxPK9FVoPv5Ar3HG42SbqgoXWUe5VKDK9nnpump',
    }),
  ];
  const fixtures = [...live, ...migrated];
  writeFileSync(OUTPUT, `${JSON.stringify(fixtures, null, 2)}\n`);
  console.log(
    `wrote ${fixtures.length} fixtures to ${OUTPUT}: ${fixtures.map((f) => f.name).join(', ')}`,
  );
  process.exit(0);
};

await main();
