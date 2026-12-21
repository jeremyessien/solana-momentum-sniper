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

const PUMP_PROGRAM = address('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const OUTPUT = 'tests/fixtures/pumpportal-feed-samples.json';
const CAPTURE_TIMEOUT_MS = 45 * 60_000;

const WANTED = { confirmation: 2, pumpCreate: 2, nonPumpCreate: 1, pumpMigration: 2 } as const;
type SampleKind = keyof typeof WANTED;

type Frame = {
  readonly txType?: unknown;
  readonly pool?: unknown;
  readonly mint?: unknown;
  readonly message?: unknown;
};

type Sample = {
  readonly kind: SampleKind;
  readonly receivedAt: string;
  readonly frame: unknown;
  readonly reference: Record<string, string | boolean | null>;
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

const curveReferenceOf = async (mint: string): Promise<Record<string, string | boolean | null>> => {
  const curve = await curveAddressOf(mint);
  const info = await rpc
    .getAccountInfo(curve, { encoding: 'base64', commitment: 'confirmed' })
    .send();
  if (info.value === null) return { derivedCurveAddress: curve, curveComplete: null };
  const decoded = decodeBondingCurve(new Uint8Array(Buffer.from(info.value.data[0], 'base64')));
  return {
    derivedCurveAddress: curve,
    curveComplete: decoded.kind === 'ok' ? decoded.value.complete : null,
    curveQuoteMint: decoded.kind === 'ok' ? decoded.value.quoteMint : null,
  };
};

const KNOWN_CONFIRMATIONS = new Set([
  'Successfully subscribed to token creation events.',
  "Subscribed to 'migration' events.",
]);
const capturedConfirmations = new Set<string>();

const kindOf = (frame: Frame): SampleKind | undefined => {
  if (frame.txType === undefined) {
    const message = typeof frame.message === 'string' ? frame.message : undefined;
    if (message === undefined || !KNOWN_CONFIRMATIONS.has(message)) return undefined;
    if (capturedConfirmations.has(message)) return undefined;
    capturedConfirmations.add(message);
    return 'confirmation';
  }
  if (frame.txType === 'create') return frame.pool === 'pump' ? 'pumpCreate' : 'nonPumpCreate';
  if (frame.txType === 'migrate' && frame.pool === 'pump-amm') return 'pumpMigration';
  return undefined;
};

const samples: Sample[] = [];
const claimed: Record<SampleKind, number> = {
  confirmation: 0,
  pumpCreate: 0,
  nonPumpCreate: 0,
  pumpMigration: 0,
};
const saved = { ...claimed };
const unexpected: string[] = [];

const progress = (): string =>
  (Object.keys(WANTED) as SampleKind[]).map((k) => `${k}=${saved[k]}/${WANTED[k]}`).join(' ');

const complete = (): boolean =>
  (Object.keys(WANTED) as SampleKind[]).every((k) => saved[k] >= WANTED[k]);

const INITIAL_RECONNECT_DELAY_MS = 2_000;
const MAX_RECONNECT_DELAY_MS = 60_000;
const STABLE_CONNECTION_MS = 30_000;
let reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
const OPEN_TIMEOUT_MS = 15_000;
const IDLE_TIMEOUT_MS = 120_000;
let socket: WebSocket | undefined;
let finished = false;

const fail = (reason: string): never => {
  console.error(`capture failed (${reason}); ${OUTPUT} left unchanged. ${progress()}`);
  if (unexpected.length > 0) console.error('unexpected frames seen:', unexpected.slice(0, 5));
  process.exit(1);
};

const succeed = (): void => {
  finished = true;
  socket?.close();
  const temp = `${OUTPUT}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(samples, null, 2)}\n`);
    renameSync(temp, OUTPUT);
  } catch (err) {
    fail(`write failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  console.log(`wrote ${samples.length} samples to ${OUTPUT}: ${progress()}`);
  process.exit(0);
};

const connect = (): void => {
  const ws = new WebSocket('wss://pumpportal.fun/api/data');
  socket = ws;
  let dropped = false;
  let lastActivityAt = Date.now();
  let openedAt: number | undefined;
  const openTimer = setTimeout(() => onDrop('did not open in time'), OPEN_TIMEOUT_MS);
  const idleTimer = setInterval(() => {
    if (Date.now() - lastActivityAt >= IDLE_TIMEOUT_MS) onDrop('silent for too long');
  }, 5_000);
  const onDrop = (reason: string): void => {
    if (dropped || finished) return;
    dropped = true;
    clearTimeout(openTimer);
    clearInterval(idleTimer);
    ws.close();
    if (openedAt !== undefined && Date.now() - openedAt >= STABLE_CONNECTION_MS) {
      reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
    }
    console.warn(`socket ${reason}; reconnecting in ${reconnectDelayMs} ms. ${progress()}`);
    setTimeout(connect, reconnectDelayMs);
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
  };
  ws.addEventListener('close', () => onDrop('closed'));
  ws.addEventListener('error', () => onDrop('error'));
  ws.addEventListener('open', () => {
    clearTimeout(openTimer);
    openedAt = Date.now();
    lastActivityAt = openedAt;
    ws.send(JSON.stringify({ method: 'subscribeNewToken' }));
    ws.send(JSON.stringify({ method: 'subscribeMigration' }));
    console.log('subscribed to newToken + migration on one socket');
  });
  ws.addEventListener('message', async (event) => {
    lastActivityAt = Date.now();
    const receivedAt = new Date().toISOString();
    const raw = String(event.data);
    try {
      const frame = JSON.parse(raw) as Frame;
      const kind = kindOf(frame);
      if (kind === undefined) {
        unexpected.push(raw.slice(0, 160));
        return;
      }
      if (claimed[kind] >= WANTED[kind]) return;
      claimed[kind] += 1;
      try {
        const needsReference = kind === 'pumpCreate' || kind === 'pumpMigration';
        const reference =
          needsReference && typeof frame.mint === 'string'
            ? await curveReferenceOf(frame.mint)
            : {};
        if (needsReference && reference['curveComplete'] == null) {
          throw new Error(`curve for ${String(frame.mint)} not readable yet; sample skipped`);
        }
        samples.push({ kind, receivedAt, frame, reference });
        saved[kind] += 1;
        console.log(`captured ${kind}: ${progress()}`);
      } catch (err) {
        claimed[kind] -= 1;
        throw err;
      }
      if (complete()) succeed();
    } catch (err) {
      console.error('frame handling failed:', err instanceof Error ? err.message : err);
    }
  });
};

setTimeout(() => fail('timeout'), CAPTURE_TIMEOUT_MS);
connect();
