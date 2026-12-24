import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { routePumpPortalFrame } from './routePumpPortalFrame.js';

type FeedSample = {
  readonly kind: 'confirmation' | 'pumpCreate' | 'nonPumpCreate' | 'pumpMigration';
  readonly frame: {
    readonly txType?: string;
    readonly mint?: string;
    readonly signature?: string;
    readonly traderPublicKey?: string;
    readonly is_mayhem_mode?: boolean;
  };
  readonly reference: { readonly curveComplete?: boolean | null };
};

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../tests/fixtures',
);

const readFixture = <T>(name: string): T =>
  JSON.parse(readFileSync(path.join(FIXTURES_DIR, name), 'utf-8')) as T;

const feedSamples = readFixture<readonly FeedSample[]>('pumpportal-feed-samples.json');

const samplesOf = (kind: FeedSample['kind']) => feedSamples.filter((s) => s.kind === kind);
const confirmations = samplesOf('confirmation');
const creates = samplesOf('pumpCreate');
const nonPumpCreates = samplesOf('nonPumpCreate');
const migrations = samplesOf('pumpMigration');

const receivedAt = new Date('2026-12-21T00:00:00Z');
const options = { receivedAt, createInternalId: () => 'fixed-id' };
const route = (frame: unknown) => routePumpPortalFrame(JSON.stringify(frame), options);

const validMigration = migrations[0]?.frame ?? {};

describe('routePumpPortalFrame on real frames from one shared socket', () => {
  test('the captured fixture holds both confirmations, creates and migrations', () => {
    expect(confirmations).toHaveLength(2);
    expect(creates.length).toBeGreaterThan(0);
    expect(nonPumpCreates.length).toBeGreaterThan(0);
    expect(migrations.length).toBeGreaterThan(0);
  });

  test.each(
    confirmations.map((sample) => [sample.frame]),
  )('ignores subscription confirmation %j', (frame) => {
    expect(route(frame)).toEqual({ kind: 'ignored' });
  });

  test.each(
    creates.map((sample) => [sample.frame.mint, sample.frame]),
  )('routes create %s as a launch carrying only chain-independent facts', (mint, frame) => {
    expect(route(frame)).toEqual({
      kind: 'launch',
      launch: {
        internalId: 'fixed-id',
        mint,
        creatorWallet: frame.traderPublicKey,
        detectedAt: receivedAt,
        isMayhemMode: frame.is_mayhem_mode,
      },
    });
  });

  test.each(
    migrations.map((sample) => [sample.frame.mint, sample]),
  )('routes migration %s, which the chain confirms complete', (mint, sample) => {
    const routed = route(sample.frame);

    expect(sample.reference.curveComplete).toBe(true);
    expect(routed).toEqual({
      kind: 'migration',
      migration: { mint, signature: sample.frame.signature, reportedAt: receivedAt },
    });
  });

  test.each(
    nonPumpCreates.map((sample) => [sample.frame.mint, sample.frame]),
  )('ignores real non-Pump.fun launch %s', (_mint, frame) => {
    expect(route(frame)).toEqual({ kind: 'ignored' });
  });
});

describe('routePumpPortalFrame rejects what it cannot trust', () => {
  test('malformed JSON', () => {
    expect(routePumpPortalFrame('{ not json', options)).toEqual({ kind: 'ignored' });
  });

  test('a migration into a pool other than PumpSwap', () => {
    expect(route({ ...validMigration, pool: 'raydium' })).toEqual({ kind: 'ignored' });
  });

  test('a migration without a signature', () => {
    const { signature: _omitted, ...withoutSignature } = validMigration;

    expect(route(withoutSignature)).toEqual({ kind: 'ignored' });
  });

  test('a migration with an empty mint', () => {
    expect(route({ ...validMigration, mint: '' })).toEqual({ kind: 'ignored' });
  });

  test('a migration whose mint is not a Solana address', () => {
    expect(route({ ...validMigration, mint: 'x' })).toEqual({ kind: 'ignored' });
  });

  test('a migration whose signature is not a transaction signature', () => {
    expect(route({ ...validMigration, signature: 'not-a-signature' })).toEqual({
      kind: 'ignored',
    });
  });

  test('the valid migration used by these negative cases is itself accepted', () => {
    expect(route(validMigration).kind).toBe('migration');
  });

  test('an unknown txType', () => {
    expect(route({ ...validMigration, txType: 'buy' })).toEqual({ kind: 'ignored' });
  });

  test('JSON that is not an object', () => {
    expect(routePumpPortalFrame('42', options)).toEqual({ kind: 'ignored' });
    expect(routePumpPortalFrame('null', options)).toEqual({ kind: 'ignored' });
  });
});
