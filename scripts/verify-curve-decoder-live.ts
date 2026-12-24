import {
  type Address,
  address,
  createSolanaRpc,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Signature,
} from '@solana/kit';
import { decodeBondingCurve } from '../src/curveTracker/decodeBondingCurve.js';
import { loadConfig } from '../src/infrastructure/config/configLoader.js';
import {
  classifyBondingCurve,
  DEFAULT_ADDRESS,
  WRAPPED_SOL_MINT,
} from '../src/shared/bondingCurveState.js';

const PUMP_PROGRAM = address('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const SAMPLE_SIZE = 12;
const TIMEOUT_MS = 900_000;
const VISIBILITY_POLL_MS = 3_000;
const VISIBILITY_ATTEMPTS = 5;
const MAX_NOT_VISIBLE = 3;
const SIGNATURE_PAGE_LIMIT = 1_000;
const MAX_SIGNATURE_PAGES = 10;
const LAUNCH_RESERVE_GAP = 279_900_000_000_000n;
const ONE_BILLION_TOKENS_RAW = 1_000_000_000_000_000n;

type CreateFrame = {
  readonly txType?: unknown;
  readonly pool?: unknown;
  readonly mint?: unknown;
  readonly signature?: unknown;
  readonly bondingCurveKey?: unknown;
  readonly vTokensInBondingCurve?: unknown;
  readonly vSolInBondingCurve?: unknown;
};

type Verdict = {
  readonly mint: string;
  readonly ok: boolean;
  readonly matchesLaunchFrame?: boolean | null;
  readonly notVisible?: true;
  readonly detail: Record<string, unknown>;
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const curveAddressOf = async (mint: string): Promise<Address> => {
  const [pda] = await getProgramDerivedAddress({
    programAddress: PUMP_PROGRAM,
    seeds: [new TextEncoder().encode('bonding-curve'), addressEncoder.encode(address(mint))],
  });
  return pda;
};

const readAccount = async (curve: Address) => {
  let info = await rpc
    .getAccountInfo(curve, { encoding: 'base64', commitment: 'confirmed' })
    .send();
  for (let attempt = 1; info.value === null && attempt < VISIBILITY_ATTEMPTS; attempt += 1) {
    await sleep(VISIBILITY_POLL_MS);
    info = await rpc.getAccountInfo(curve, { encoding: 'base64', commitment: 'confirmed' }).send();
  }
  return info;
};

const mintSupplyOf = async (mint: string): Promise<bigint> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const supply = await rpc.getTokenSupply(address(mint), { commitment: 'confirmed' }).send();
      return BigInt(supply.value.amount);
    } catch (err) {
      if (attempt >= VISIBILITY_ATTEMPTS) throw err;
      await sleep(VISIBILITY_POLL_MS);
    }
  }
};

const toRaw = (value: unknown, decimals: number): bigint | undefined =>
  typeof value === 'number' && Number.isFinite(value)
    ? BigInt(Math.round(value * 10 ** decimals))
    : undefined;

const absDiff = (a: bigint, b: bigint): bigint => (a > b ? a - b : b - a);

const successfulCurveTransactionsUpTo = async (
  curve: Address,
  readSlot: bigint,
): Promise<{ transactions: { signature: string; slot: string }[]; complete: boolean }> => {
  const transactions: { signature: string; slot: string }[] = [];
  let before: Signature | undefined;
  for (let page = 0; page < MAX_SIGNATURE_PAGES; page += 1) {
    const entries = await rpc
      .getSignaturesForAddress(curve, {
        commitment: 'confirmed',
        limit: SIGNATURE_PAGE_LIMIT,
        ...(before === undefined ? {} : { before }),
      })
      .send();
    for (const entry of entries) {
      if (entry.slot <= readSlot && entry.err === null) {
        transactions.push({ signature: entry.signature, slot: entry.slot.toString() });
      }
    }
    const last = entries.at(-1);
    if (last === undefined || entries.length < SIGNATURE_PAGE_LIMIT) {
      return { transactions, complete: true };
    }
    before = last.signature;
  }
  return { transactions, complete: false };
};

const MAX_TRANSACTIONS_INSPECTED = 60;
const SOL_QUOTE_MINTS = new Set([DEFAULT_ADDRESS, WRAPPED_SOL_MINT]);

type CurveBalanceEffect =
  | { kind: 'creation' }
  | { kind: 'moved'; change: bigint }
  | { kind: 'unchanged' };

const curveBalanceEffectOf = async (
  signature: string,
  curve: Address,
): Promise<CurveBalanceEffect> => {
  const tx = await rpc
    .getTransaction(signature as Signature, {
      commitment: 'confirmed',
      encoding: 'json',
      maxSupportedTransactionVersion: 1,
    })
    .send();
  if (tx === null || tx.meta === null) throw new Error(`transaction ${signature} not found`);
  const keys = [
    ...tx.transaction.message.accountKeys,
    ...(tx.meta.loadedAddresses?.writable ?? []),
    ...(tx.meta.loadedAddresses?.readonly ?? []),
  ];
  const index = keys.indexOf(curve);
  const pre = tx.meta.preBalances[index];
  const post = tx.meta.postBalances[index];
  if (index < 0 || pre === undefined || post === undefined) {
    throw new Error(`curve balance not found in transaction ${signature}`);
  }
  if (BigInt(pre) === 0n) return { kind: 'creation' };
  const change = BigInt(post) - BigInt(pre);
  return change === 0n ? { kind: 'unchanged' } : { kind: 'moved', change };
};

const verifyLaunch = async (frame: CreateFrame, mint: string): Promise<Verdict> => {
  const curve = await curveAddressOf(mint);
  const info = await readAccount(curve);
  if (info.value === null) {
    return {
      mint,
      ok: false,
      notVisible: true,
      detail: { error: 'curve account not visible yet' },
    };
  }
  const readSlot = info.context.slot;
  const decoded = decodeBondingCurve(new Uint8Array(Buffer.from(info.value.data[0], 'base64')));
  if (decoded.kind === 'err') return { mint, ok: false, detail: { decodeError: decoded.error } };

  const state = decoded.value;
  const curveClass = classifyBondingCurve(state);
  let supply: bigint;
  try {
    supply = await mintSupplyOf(mint);
  } catch {
    return { mint, ok: false, notVisible: true, detail: { error: 'mint supply not visible yet' } };
  }
  const reserveGapHolds =
    state.virtualTokenReserves - state.realTokenReserves === LAUNCH_RESERVE_GAP;
  const classAgreesWithSupply = (curveClass === 'mayhem') === supply > ONE_BILLION_TOKENS_RAW;

  const frameTokens = toRaw(frame.vTokensInBondingCurve, 6);
  const frameLamports = toRaw(frame.vSolInBondingCurve, 9);
  const comparable = SOL_QUOTE_MINTS.has(state.quoteMint);
  const matchesLaunchFrame =
    comparable && frameTokens !== undefined && frameLamports !== undefined
      ? absDiff(state.virtualTokenReserves, frameTokens) <= 1n &&
        absDiff(state.virtualQuoteReserves, frameLamports) <= 1n
      : null;

  const history =
    matchesLaunchFrame === false
      ? await successfulCurveTransactionsUpTo(curve, readSlot)
      : undefined;
  const createSignature = typeof frame.signature === 'string' ? frame.signature : undefined;
  const laterTransactions =
    history === undefined || createSignature === undefined
      ? undefined
      : history.transactions.filter((tx) => tx.signature !== createSignature);
  const balanceMovingTrades: { signature: string; slot: string; lamportChange: string }[] = [];
  let transactionLookupErrors = 0;
  let creationTransactionsSkipped = 0;
  const oldestFirst = [...(laterTransactions ?? [])].reverse();
  const inspected = oldestFirst.slice(0, MAX_TRANSACTIONS_INSPECTED);
  for (const tx of inspected) {
    let effect: CurveBalanceEffect;
    try {
      effect = await curveBalanceEffectOf(tx.signature, curve);
    } catch {
      transactionLookupErrors += 1;
      continue;
    }
    if (effect.kind === 'creation') creationTransactionsSkipped += 1;
    if (effect.kind === 'moved') {
      balanceMovingTrades.push({ ...tx, lamportChange: effect.change.toString() });
      break;
    }
  }
  const searchedEverything =
    history?.complete === true &&
    inspected.length === oldestFirst.length &&
    transactionLookupErrors === 0;
  const tradedBeforeRead =
    laterTransactions === undefined
      ? null
      : balanceMovingTrades.length > 0
        ? true
        : searchedEverything
          ? false
          : null;
  const mismatchExplained = matchesLaunchFrame !== false || tradedBeforeRead === true;
  const launchFrameUsable = !comparable || matchesLaunchFrame !== null;

  return {
    mint,
    ok: reserveGapHolds && classAgreesWithSupply && launchFrameUsable && mismatchExplained,
    matchesLaunchFrame,
    detail: {
      class: curveClass,
      readSlot: readSlot.toString(),
      createSignature: createSignature ?? null,
      derivedCurveMatchesPumpPortal: curve === frame.bondingCurveKey,
      decoded: {
        virtualTokenReserves: state.virtualTokenReserves.toString(),
        virtualQuoteReserves: state.virtualQuoteReserves.toString(),
        realTokenReserves: state.realTokenReserves.toString(),
        quoteMint: state.quoteMint,
      },
      launchFrame: comparable
        ? { virtualTokens: String(frameTokens), virtualLamports: String(frameLamports) }
        : 'not comparable: quote is not SOL',
      mintSupplyRaw: supply.toString(),
      reserveGapHolds,
      classAgreesWithSupply,
      tradedBeforeRead,
      balanceMovingTradesUpToRead: balanceMovingTrades,
      laterTransactionsUpToRead: laterTransactions?.length ?? null,
      transactionLookupErrors,
      creationTransactionsSkipped,
      launchFrameUsable,
      pumpPortalCurveKey: frame.bondingCurveKey ?? null,
      historyComplete: history?.complete ?? null,
    },
  };
};

const verdicts: Verdict[] = [];
let started = 0;
let allStarted = false;
let reported = false;
let socket: WebSocket | undefined;

const report = (reason: string): void => {
  if (reported) return;
  reported = true;
  socket?.close();
  const exactMatches = verdicts.filter((v) => v.matchesLaunchFrame === true).length;
  const notVisible = verdicts.filter((v) => v.notVisible === true).length;
  const failures = verdicts.filter((v) => !v.ok && v.notVisible !== true).length;
  const passed =
    reason === 'complete' && failures === 0 && exactMatches > 0 && notVisible <= MAX_NOT_VISIBLE;
  console.log(
    JSON.stringify(
      { reason, passed, sampleSize: verdicts.length, exactMatches, failures, notVisible, verdicts },
      null,
      2,
    ),
  );
  process.exit(passed ? 0 : 1);
};

const RECONNECT_DELAY_MS = 5_000;

const onFrame = async (raw: string): Promise<void> => {
  let frame: CreateFrame;
  try {
    frame = JSON.parse(raw) as CreateFrame;
  } catch {
    return;
  }
  if (frame.txType !== 'create' || frame.pool !== 'pump' || typeof frame.mint !== 'string') return;
  if (started >= SAMPLE_SIZE) return;
  started += 1;
  if (started === SAMPLE_SIZE) {
    allStarted = true;
    socket?.close();
  }
  const mint = frame.mint;
  try {
    verdicts.push(await verifyLaunch(frame, mint));
  } catch (err) {
    verdicts.push({
      mint,
      ok: false,
      detail: { error: err instanceof Error ? err.message : String(err) },
    });
  }
  if (verdicts.length === SAMPLE_SIZE) report('complete');
};

const connect = (): void => {
  const ws = new WebSocket('wss://pumpportal.fun/api/data');
  socket = ws;
  let dropped = false;
  const onDrop = (reason: string): void => {
    if (dropped || allStarted || reported) return;
    dropped = true;
    ws.close();
    console.error(`socket ${reason}; reconnecting in ${RECONNECT_DELAY_MS} ms`);
    setTimeout(connect, RECONNECT_DELAY_MS);
  };
  ws.addEventListener('error', () => onDrop('error'));
  ws.addEventListener('close', () => onDrop('closed'));
  ws.addEventListener('open', () => ws.send(JSON.stringify({ method: 'subscribeNewToken' })));
  ws.addEventListener('message', (event) => {
    void onFrame(String(event.data));
  });
};

setTimeout(() => report('timeout'), TIMEOUT_MS);
connect();
