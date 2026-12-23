import { describe, expect, test } from 'vitest';
import { loadConfig } from './configLoader.js';

describe('loadConfig', () => {
  const validEnv = {
    HELIUS_API_KEY: 'test-helius-key',
    TELEGRAM_BOT_TOKEN: '123:abc',
    TELEGRAM_USER_ID_WHITELIST: '12345',
  };

  test('parses a valid environment into ok(config)', () => {
    const result = loadConfig({
      ...validEnv,
      LOG_LEVEL: 'debug',
      DATABASE_PATH: '/tmp/test.db',
    });

    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.value.LOG_LEVEL).toBe('debug');
      expect(result.value.DATABASE_PATH).toBe('/tmp/test.db');
      expect(result.value.HELIUS_API_KEY).toBe('test-helius-key');
      expect(result.value.TELEGRAM_BOT_TOKEN).toBe('123:abc');
      expect(result.value.TELEGRAM_USER_ID_WHITELIST).toEqual([12345]);
    }
  });

  test('applies defaults when LOG_LEVEL and DATABASE_PATH are omitted', () => {
    const result = loadConfig(validEnv);

    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.value.LOG_LEVEL).toBe('info');
      expect(result.value.DATABASE_PATH).toBe('./data/moonscout.db');
    }
  });

  test('errors when HELIUS_API_KEY is missing', () => {
    const result = loadConfig({
      TELEGRAM_BOT_TOKEN: '123:abc',
      TELEGRAM_USER_ID_WHITELIST: '12345',
    });

    expect(result.kind).toBe('err');
    if (result.kind === 'err') {
      expect(result.error.kind).toBe('invalid');
      expect(result.error.issues.some((i) => i.includes('HELIUS_API_KEY'))).toBe(true);
    }
  });

  test('errors on invalid LOG_LEVEL', () => {
    const result = loadConfig({ ...validEnv, LOG_LEVEL: 'verbose' });

    expect(result.kind).toBe('err');
    if (result.kind === 'err') {
      expect(result.error.issues.some((i) => i.includes('LOG_LEVEL'))).toBe(true);
    }
  });

  test('parses comma-separated TELEGRAM_USER_ID_WHITELIST into number array', () => {
    const result = loadConfig({
      ...validEnv,
      TELEGRAM_USER_ID_WHITELIST: '111, 222, 333',
    });

    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.value.TELEGRAM_USER_ID_WHITELIST).toEqual([111, 222, 333]);
    }
  });

  test('errors on non-numeric TELEGRAM_USER_ID_WHITELIST entry', () => {
    const result = loadConfig({
      ...validEnv,
      TELEGRAM_USER_ID_WHITELIST: '111,abc,333',
    });

    expect(result.kind).toBe('err');
  });

  test('a bad whitelist entry is reported by position, never echoed', () => {
    const pasted = '123456:AAH-not-an-id';
    const result = loadConfig({ ...validEnv, TELEGRAM_USER_ID_WHITELIST: `111, ${pasted}` });

    expect(result).toEqual({
      kind: 'err',
      error: {
        kind: 'invalid',
        issues: ['TELEGRAM_USER_ID_WHITELIST: entry 2 is not a positive whole number'],
      },
    });
  });

  test.each([
    ['exponent form', '1e3'],
    ['hex form', '0x10'],
    ['a decimal', '12.0'],
    ['a sign', '+12'],
    ['zero', '0'],
    ['a leading zero, likely a typo', '007'],
    ['one past the largest exact integer', '9007199254740992'],
    ['a number too large to hold exactly', '12345678901234567890'],
  ])('whitelist rejects %s instead of turning it into some other user ID', (_, id) => {
    expect(loadConfig({ ...validEnv, TELEGRAM_USER_ID_WHITELIST: id }).kind).toBe('err');
  });

  test('a whitelist of only commas is refused, not read as nobody', () => {
    expect(loadConfig({ ...validEnv, TELEGRAM_USER_ID_WHITELIST: ' , ,' })).toEqual({
      kind: 'err',
      error: {
        kind: 'invalid',
        issues: ['TELEGRAM_USER_ID_WHITELIST: must contain at least one user ID'],
      },
    });
  });

  test('stray commas are ignored', () => {
    const result = loadConfig({ ...validEnv, TELEGRAM_USER_ID_WHITELIST: ',111,,222,' });

    expect(result.kind === 'ok' && result.value.TELEGRAM_USER_ID_WHITELIST).toEqual([111, 222]);
  });

  test('the reported position counts blank slots, matching what is in .env', () => {
    const result = loadConfig({ ...validEnv, TELEGRAM_USER_ID_WHITELIST: '111,,abc' });

    expect(result.kind === 'err' && result.error.issues).toEqual([
      'TELEGRAM_USER_ID_WHITELIST: entry 3 is not a positive whole number',
    ]);
  });

  test('whitelist keeps the largest exactly representable ID', () => {
    const result = loadConfig({ ...validEnv, TELEGRAM_USER_ID_WHITELIST: '9007199254740991' });

    expect(result.kind === 'ok' && result.value.TELEGRAM_USER_ID_WHITELIST).toEqual([
      9007199254740991,
    ]);
  });

  test('NODE_ENV defaults to development; accepts production; rejects unknown values', () => {
    const dev = loadConfig(validEnv);
    expect(dev.kind).toBe('ok');
    if (dev.kind === 'ok') {
      expect(dev.value.NODE_ENV).toBe('development');
    }

    const prod = loadConfig({ ...validEnv, NODE_ENV: 'production' });
    expect(prod.kind).toBe('ok');
    if (prod.kind === 'ok') {
      expect(prod.value.NODE_ENV).toBe('production');
    }

    const invalid = loadConfig({ ...validEnv, NODE_ENV: 'staging' });
    expect(invalid.kind).toBe('err');
  });
});
