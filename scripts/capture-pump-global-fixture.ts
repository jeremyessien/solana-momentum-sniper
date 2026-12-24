import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { address, createSolanaRpc } from '@solana/kit';
import {
  checkLaunchConstants,
  decodePumpGlobal,
  PUMP_GLOBAL_ADDRESS,
} from '../src/curveTracker/decodePumpGlobal.js';
import { loadConfig } from '../src/infrastructure/config/configLoader.js';

const OUTPUT = 'tests/fixtures/pump-global-account.json';
const PUMP_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const IDL_SOURCE = 'pump-fun/pump-public-docs idl/pump.json @ e244b35 (2026-11-27)';

function fail(reason: string): never {
  console.error(`capture failed (${reason}); ${OUTPUT} left unchanged`);
  process.exit(1);
}

const config = loadConfig();
if (config.kind === 'err') fail(`config did not load: ${config.error.issues.join('; ')}`);
const rpc = createSolanaRpc(
  `https://mainnet.helius-rpc.com/?api-key=${config.value.HELIUS_API_KEY}`,
);

const redact = (text: string): string => text.replace(/api-key=[^&\s"']+/g, 'api-key=REDACTED');
const info = await rpc
  .getAccountInfo(address(PUMP_GLOBAL_ADDRESS), { encoding: 'base64', commitment: 'confirmed' })
  .send()
  .catch((error: unknown) =>
    fail(`rpc: ${redact(error instanceof Error ? error.message : String(error))}`),
  );
if (info.value === null) fail('Global account not found');
if (info.value.owner !== PUMP_PROGRAM) fail(`unexpected owner ${info.value.owner}`);

const dataBase64 = info.value.data[0];
const decoded = decodePumpGlobal(new Uint8Array(Buffer.from(dataBase64, 'base64')));
if (decoded.kind === 'err') fail(`decode: ${JSON.stringify(decoded.error)}`);
const checked = checkLaunchConstants(decoded.value);
if (checked.kind === 'err') {
  fail(
    `launch constants changed: ${JSON.stringify(checked.error.fields, (_, v) =>
      typeof v === 'bigint' ? v.toString() : v,
    )}`,
  );
}

const fixture = {
  address: PUMP_GLOBAL_ADDRESS,
  owner: info.value.owner,
  slot: info.context.slot.toString(),
  capturedAt: new Date().toISOString(),
  layoutSource: IDL_SOURCE,
  dataBase64,
};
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
console.log(`wrote ${OUTPUT} at slot ${fixture.slot}`);
