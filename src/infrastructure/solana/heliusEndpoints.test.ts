import { describe, expect, test } from 'vitest';
import { heliusEndpoints, redactApiKey } from './heliusEndpoints.js';

describe('heliusEndpoints', () => {
  test('builds the mainnet HTTP and WebSocket URLs from one key', () => {
    expect(heliusEndpoints('k1')).toEqual({
      http: 'https://mainnet.helius-rpc.com/?api-key=k1',
      ws: 'wss://mainnet.helius-rpc.com/?api-key=k1',
    });
  });
});

describe('redactApiKey', () => {
  test.each([
    [
      'a bare URL',
      'GET https://x/?api-key=abc-123 failed',
      'GET https://x/?api-key=REDACTED failed',
    ],
    ['a key followed by more params', '?api-key=abc&x=1', '?api-key=REDACTED&x=1'],
    ['a quoted URL', '"wss://x/?api-key=abc"', '"wss://x/?api-key=REDACTED"'],
    ['two URLs', 'api-key=a then api-key=b', 'api-key=REDACTED then api-key=REDACTED'],
    ['upper case', 'API-KEY=abc', 'API-KEY=REDACTED'],
    [
      'a percent-encoded URL',
      'u=https%3A%2F%2Fx%2F%3Fapi-key%3Dabc',
      'u=https%3A%2F%2Fx%2F%3Fapi-key%3DREDACTED',
    ],
  ])('hides the key in %s', (_, input, expected) => {
    expect(redactApiKey(input)).toBe(expected);
  });

  test('leaves text without a key alone', () => {
    expect(redactApiKey('fetch failed')).toBe('fetch failed');
  });
});
