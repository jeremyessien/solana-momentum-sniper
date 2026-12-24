// Runs the observer against mainnet on a scratch database and checks it against a second,
// independent source: the create logs of every Pump launch, whatever transaction version made it.
//
//   RUN_MINUTES=60 pnpm verify:chain-detection-live /path/to/new-scratch.db
//
// Halfway through, the Helius socket is closed to test the reconnect.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync } from 'node:fs';
import { getBase58Decoder } from '@solana/kit';
import { decodeCurveAccount } from '../src/curveTracker/curveAccount.js';
import { curveAddressOf } from '../src/curveTracker/curveAddress.js';
import { createSystemClock } from '../src/infrastructure/clock/clock.js';
import { loadConfig } from '../src/infrastructure/config/configLoader.js';
import { createLogger } from '../src/infrastructure/logger/logger.js';
import {
  createFetchAccounts,
  createFetchSlot,
} from '../src/infrastructure/solana/fetchAccounts.js';
import { heliusEndpoints, redactApiKey } from '../src/infrastructure/solana/heliusEndpoints.js';
import {
  type ConnectRpcSocket,
  connectWebSocket,
  type RpcSocket,
} from '../src/infrastructure/solana/programSubscriptionConnection.js';
import { openDatabase } from '../src/infrastructure/store/openDatabase.js';
import { runObserver } from '../src/observer/runObserver.js';
import { heliusCredits, projectedFreeTierShare } from '../src/observer/watchdog.js';
import { classifyBondingCurve } from '../src/shared/bondingCurveState.js';

// Signs every Pump mint, so every create mentions it, also through a lookup table.
const PUMP_MINT_AUTHORITY = 'TSLvdd1pWpHVjahSpsvCXUbgwsL3JAcvokwaKt1eokM';
const eventDiscriminator = (name: string): string =>
  createHash('sha256').update(`event:${name}`).digest().subarray(0, 8).toString('hex');
const CREATE_EVENTS = new Set([
  eventDiscriminator('CreateEvent'),
  eventDiscriminator('CreateV2Event'),
]);
const EDGE_MS = 2 * 60_000;
const VERSION_SAMPLE = 20;

const fail = (reason: string): never => {
  console.error(`verify did not run: ${reason}`);
  process.exit(1);
};
const runMinutes = Number(process.env['RUN_MINUTES'] ?? 60);
if (!Number.isInteger(runMinutes) || runMinutes < 10) fail('RUN_MINUTES must be at least 10');
const dbPath = process.argv[2] ?? fail('give a path for a new scratch database');
if (existsSync(dbPath)) fail(`${dbPath} exists; give a new path`);
const config = loadConfig();
if (config.kind === 'err') fail(`config did not load: ${config.error.issues.join('; ')}`);
const endpoints = heliusEndpoints(config.kind === 'ok' ? config.value.HELIUS_API_KEY : '');
const clock = createSystemClock();
const runMs = runMinutes * 60_000;
const json = (value: unknown): string =>
  JSON.stringify(value, (_, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));

const logLines: string[] = [];
const logger = createLogger(
  { level: 'info', isDevelopment: false },
  {
    write: (line: string) => {
      const safe = redactApiKey(line);
      logLines.push(safe);
      appendFileSync(`${dbPath}.log`, safe);
    },
  },
);

// The reference: every create, from its logs.
type Created = { mint: string; slot: bigint; signature: string; atMs: number };
const created = new Map<string, Created>();
const unreadEvents: string[] = [];
const referenceGaps: number[] = [];
const base58 = getBase58Decoder();
const startMs = Date.now();

const readCreates = (logs: readonly string[], slot: bigint, signature: string): void => {
  for (const line of logs) {
    if (!line.startsWith('Program data: ')) continue;
    const data = Buffer.from(line.slice('Program data: '.length), 'base64');
    if (!CREATE_EVENTS.has(data.subarray(0, 8).toString('hex'))) continue;
    try {
      let at = 8;
      for (let i = 0; i < 3; i += 1) at += 4 + data.readUInt32LE(at);
      const mint = base58.decode(data.subarray(at, at + 32));
      const curve = base58.decode(data.subarray(at + 32, at + 64));
      created.set(curve, { mint, slot, signature, atMs: Date.now() - startMs });
    } catch {
      unreadEvents.push(signature);
    }
  }
};

let referenceSocket: WebSocket | undefined;
let referenceOpen = true;
const openReference = (): void => {
  const ws = new WebSocket(endpoints.ws);
  referenceSocket = ws;
  ws.addEventListener('open', () =>
    ws.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'logsSubscribe',
        params: [{ mentions: [PUMP_MINT_AUTHORITY] }, { commitment: 'confirmed' }],
      }),
    ),
  );
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)) as {
      method?: string;
      params?: {
        result: {
          context: { slot: number };
          value: { signature: string; err: unknown; logs: string[] };
        };
      };
    };
    if (message.method !== 'logsNotification' || message.params === undefined) return;
    const { context, value } = message.params.result;
    if (value.err === null) readCreates(value.logs, BigInt(context.slot), value.signature);
  });
  ws.addEventListener('close', () => {
    if (!referenceOpen) return;
    referenceGaps.push(Date.now() - startMs);
    setTimeout(openReference, 1_000);
  });
};
openReference();

// The observer, with a handle on its socket so the run can cut it.
let observerSocket: RpcSocket | undefined;
const connectRpc: ConnectRpcSocket = (url) => {
  observerSocket = connectWebSocket(url);
  return observerSocket;
};
const controller = new AbortController();
const notified: string[] = [];
const db = openDatabase({ path: dbPath, logger });
let ids = 0;
const observer = runObserver({
  clock,
  logger,
  db,
  rpcWsUrl: endpoints.ws,
  fetchAccounts: createFetchAccounts(endpoints.http),
  fetchSlot: createFetchSlot(endpoints.http),
  createInternalId: () => `verify-${++ids}`,
  notify: (text) => notified.push(text),
  signal: controller.signal,
  connectRpc,
});

const dropAtMs = Math.floor(runMs / 2);
setTimeout(() => observerSocket?.close(), dropAtMs);
console.error(
  `running for ${runMinutes} min; the Helius socket is cut at ${dropAtMs / 60_000} min`,
);
await new Promise((resolve) => setTimeout(resolve, runMs));
const endMs = Date.now() - startMs;
controller.abort();
const outcome = await observer;
referenceOpen = false;
referenceSocket?.close();

// Classify every created curve from its account as it is now.
const readAccounts = createFetchAccounts(endpoints.http);
type LaunchRow = {
  curve_address: string;
  detection: string;
  creation_slot: bigint;
  detected_at_ms: bigint;
};
const launches = new Map(
  (
    db
      .prepare(
        "SELECT curve_address, detection, creation_slot, detected_at_ms FROM launches WHERE detection <> 'pumpportal'",
      )
      .all() as LaunchRow[]
  ).map((row) => [row.curve_address, row]),
);
// Every recorded curve is classified too, so late launches from before the run are checked.
const curves = [...new Set([...created.keys(), ...launches.keys()])];
const classOf = new Map<string, { kind: string; creationSlot?: bigint }>();
for (let i = 0; i < curves.length; i += 100) {
  const batch = curves.slice(i, i + 100);
  const accounts = await readAccounts(batch);
  for (const curve of batch) {
    const data = accounts.get(curve)?.dataBase64;
    if (data === null || data === undefined) {
      classOf.set(curve, { kind: 'missing' });
      continue;
    }
    const decoded = decodeCurveAccount(new Uint8Array(Buffer.from(data, 'base64')));
    classOf.set(
      curve,
      decoded.kind === 'err'
        ? { kind: `undecodable:${decoded.error.kind}` }
        : {
            kind: classifyBondingCurve(decoded.value.state),
            creationSlot: decoded.value.creationSlot,
          },
    );
  }
}
let pdaMismatches = 0;
for (const [curve, { mint }] of created)
  if ((await curveAddressOf(mint)) !== curve) pdaMismatches += 1;

const snapshotsBySource = Object.fromEntries(
  (
    db.prepare('SELECT source, count(*) AS n FROM curve_snapshots GROUP BY 1').all() as {
      source: string;
      n: bigint;
    }[]
  ).map((r) => [r.source, Number(r.n)]),
);
const gaps = db.prepare('SELECT dropped_at_ms, restored_at_ms FROM feed_gaps').all() as {
  dropped_at_ms: bigint;
  restored_at_ms: bigint | null;
}[];

const byClass: Record<string, number> = {};
// Only the curves in the create logs: recorded late launches are classified too, but separately.
for (const curve of created.keys()) {
  const kind = classOf.get(curve)?.kind ?? 'missing';
  byClass[kind] = (byClass[kind] ?? 0) + 1;
}
const gap = gaps[0];
const gapFrom = gap === undefined ? undefined : Number(gap.dropped_at_ms) - startMs;
const gapTo =
  gap?.restored_at_ms === null || gap === undefined
    ? undefined
    : Number(gap.restored_at_ms) - startMs;
const inGap = (atMs: number): boolean =>
  gapFrom !== undefined && gapTo !== undefined && atMs >= gapFrom - 5_000 && atMs <= gapTo + 5_000;
const judged = [...created].filter(
  ([curve, c]) =>
    classOf.get(curve)?.kind === 'standard' && c.atMs >= EDGE_MS && c.atMs <= endMs - EDGE_MS,
);
const steady = judged.filter(([, c]) => !inGap(c.atMs));
const duringGap = judged.filter(([, c]) => inGap(c.atMs));
const detectionOf = (curve: string): string => launches.get(curve)?.detection ?? 'missed';
const tally = (rows: typeof judged): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const [curve] of rows) out[detectionOf(curve)] = (out[detectionOf(curve)] ?? 0) + 1;
  return out;
};
const slotAgrees = steady.filter(
  ([curve, c]) => launches.get(curve)?.creation_slot === c.slot,
).length;
const notStandard = [...launches.keys()].filter((curve) => classOf.get(curve)?.kind !== 'standard');
// About 90 creates a minute, so a quiet minute means the reference socket stalled.
const quietReferenceMinutes: number[] = [];
for (let minute = 0; minute < Math.floor(endMs / 60_000); minute += 1) {
  const from = minute * 60_000;
  if (![...created.values()].some((c) => c.atMs >= from && c.atMs < from + 60_000)) {
    quietReferenceMinutes.push(minute);
  }
}
// Late launches can predate the run, so only launches found at creation must be in the logs.
const notCreated = [...launches.values()].filter(
  (row) =>
    row.detection === 'created' &&
    !created.has(row.curve_address) &&
    Number(row.detected_at_ms) - startMs >= EDGE_MS,
);

// A sample of transaction versions, to show version-1 creates are among those found.
const versions: Record<string, { found: number; missed: number }> = {};
for (const [curve, c] of steady.slice(0, VERSION_SAMPLE)) {
  const res = await fetch(endpoints.http, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getTransaction',
      params: [
        c.signature,
        { encoding: 'json', maxSupportedTransactionVersion: 1, commitment: 'confirmed' },
      ],
    }),
  });
  const version = String(
    ((await res.json()) as { result?: { version?: unknown } }).result?.version ?? 'unknown',
  );
  const entry = versions[version] ?? { found: 0, missed: 0 };
  if (launches.has(curve)) entry.found += 1;
  else entry.missed += 1;
  versions[version] = entry;
}

const stats = logLines.filter((line) => line.includes('"msg":"observer stats"')).at(-1);
const lastStats =
  stats === undefined
    ? undefined
    : (JSON.parse(stats) as { heliusBytes: number; heliusCalls: number; blocks: unknown });
const share =
  lastStats === undefined
    ? undefined
    : projectedFreeTierShare(heliusCredits(lastStats.heliusBytes, lastStats.heliusCalls) / endMs);

const coverage = steady.length === 0 ? 0 : (tally(steady)['created'] ?? 0) / steady.length;
const checks = {
  'standard creates outside the gap found at creation (≥ 99%)': coverage >= 0.99,
  'creation slot equals the create log slot for every one of them':
    slotAgrees === (tally(steady)['created'] ?? 0) + (tally(steady)['late'] ?? 0),
  'no Mayhem or non-SOL curve recorded': notStandard.length === 0,
  'every launch found at creation is in the create logs': notCreated.length === 0,
  'every create event read, and its curve is the PDA of its mint':
    unreadEvents.length === 0 && pdaMismatches === 0,
  'the cut was recorded as one gap and closed': gaps.length === 1 && gap?.restored_at_ms !== null,
  'tracked curves were read back after the cut': (snapshotsBySource['backfill'] ?? 0) > 0,
  'the reference stayed connected and saw creates every minute':
    referenceGaps.length === 0 && quietReferenceMinutes.length === 0,
  'Helius cost projects under 70% of the free credits': share !== undefined && share < 0.7,
};
console.log(
  json({
    outcome,
    minutes: endMs / 60_000,
    createsSeenInLogs: created.size,
    createsByClass: byClass,
    standardJudged: { outsideGap: steady.length, duringGap: duringGap.length },
    outsideGap: tally(steady),
    duringGap: tally(duringGap),
    missedOutsideGap: steady.filter(([curve]) => !launches.has(curve)).map(([curve]) => curve),
    creationSlotAgrees: slotAgrees,
    recordedNotStandard: notStandard,
    quietReferenceMinutes,
    recordedNotInLogs: notCreated.map((row) => row.curve_address),
    snapshotsBySource,
    gapMs: gapFrom === undefined || gapTo === undefined ? null : gapTo - gapFrom,
    transactionVersions: versions,
    helius:
      lastStats === undefined
        ? null
        : {
            bytes: lastStats.heliusBytes,
            calls: lastStats.heliusCalls,
            blocks: lastStats.blocks,
            mbPerMinute: lastStats.heliusBytes / 1e6 / (endMs / 60_000),
            freeCreditShare: share,
          },
    alarms: notified,
    checks,
  }),
);
db.close();
process.exit(Object.values(checks).every(Boolean) ? 0 : 1);
