import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  createJupiterBuildClient,
  MAX_REPLY_BYTES,
  type SwapBuildRequest,
  slippageFloor,
} from './jupiterBuildClient.js';

// Real replies captured on 29 Dec 2026 for an address made up for the capture. The lookup-table
// contents are cut to two entries each; nothing here reads them.
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const fixture = (name: string): string => readFileSync(join(FIXTURES, `${name}.json`), 'utf8');

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WSOL = 'So11111111111111111111111111111111111111112';
const CBBTC = 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij';
const TAKER = '2SGBHU73wogxaVfXdvWQ3KSBFwGNiFann5kfZsMh5v9K';
const REQUEST: SwapBuildRequest = {
  inputMint: USDC,
  outputMint: WSOL,
  inputAmount: 10_000_000n,
  slippageBps: 50,
  taker: TAKER,
};

const replying = (body: string, status = 200, baseUrl = 'https://example.test') => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(body, { status });
  }) as typeof fetch;
  return { client: createJupiterBuildClient({ fetchImpl, baseUrl }), calls };
};

type Reply = Record<string, unknown>;
const real = (): Reply => JSON.parse(fixture('build-usdc-sol')) as Reply;
const withFields = (fields: Reply): string => JSON.stringify({ ...real(), ...fields });
const withSwapFields = (fields: Reply): string => {
  const { swapInstruction, ...rest } = real();
  return JSON.stringify({ ...rest, swapInstruction: { ...(swapInstruction as Reply), ...fields } });
};
const withoutSwapInstruction = (): string => {
  const { swapInstruction: _dropped, ...rest } = real();
  return JSON.stringify(rest);
};

const never = new AbortController().signal;

describe('fetchSwapBuild', () => {
  test('asks the v2 build endpoint for exactly the order, in the reply format it can read', async () => {
    const { client, calls } = replying(fixture('build-usdc-sol'));
    await client.fetchSwapBuild(REQUEST, never);
    expect(calls.map((call) => call.url)).toEqual([
      `https://example.test/swap/v2/build?inputMint=${USDC}&outputMint=${WSOL}&amount=10000000&slippageBps=50&taker=${TAKER}&transactionVersion=0`,
    ]);
  });

  test('does not follow a redirect to another host', async () => {
    const listen = (server: Server): Promise<number> =>
      new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
      });
    let reachedElsewhere = 0;
    const elsewhere = createServer((_request, response) => {
      reachedElsewhere += 1;
      response.end(fixture('build-usdc-sol'));
    });
    const elsewherePort = await listen(elsewhere);
    let asked = 0;
    const service = createServer((request, response) => {
      asked += 1;
      response.writeHead(307, { location: `http://127.0.0.1:${elsewherePort}${request.url}` });
      response.end();
    });
    const servicePort = await listen(service);
    try {
      const client = createJupiterBuildClient({ baseUrl: `http://127.0.0.1:${servicePort}` });
      const result = await client.fetchSwapBuild(REQUEST, never);
      if (result.kind !== 'err' || result.error.kind !== 'network_error') {
        throw new Error(JSON.stringify(result));
      }
      expect(result.error.message).toContain('redirect');
      expect([asked, reachedElsewhere]).toEqual([1, 0]);
    } finally {
      service.close();
      elsewhere.close();
    }
  });

  test('a base address with a trailing slash still makes a clean path', async () => {
    const { client, calls } = replying(fixture('build-usdc-sol'), 200, 'https://example.test//');
    await client.fetchSwapBuild(REQUEST, never);
    expect(calls[0]?.url.startsWith('https://example.test/swap/v2/build?')).toBe(true);
  });

  test('reads the quote and every instruction group from a real reply', async () => {
    const { client } = replying(fixture('build-usdc-sol'));
    const result = await client.fetchSwapBuild(REQUEST, never);
    if (result.kind !== 'ok') throw new Error(JSON.stringify(result.error));
    const build = result.value;
    expect(build.inputMint).toBe(USDC);
    expect(build.outputMint).toBe(WSOL);
    expect(build.inputAmount).toBe(10_000_000n);
    expect(build.quotedOutputAmount).toBe(167_237_896n);
    expect(build.worstCaseOutputAmount).toBe(166_401_707n);
    expect(build.slippageBps).toBe(50);
    expect(build.priceImpactFraction).toBe(0);
    expect(build.routeLabels).toEqual(['Dynamic Swap']);
    expect(build.computeBudgetInstructions.map((i) => i.programId)).toEqual([
      'ComputeBudget111111111111111111111111111111',
    ]);
    expect(build.setupInstructions.map((i) => i.programId)).toEqual([
      'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
    ]);
    expect(build.swapInstruction.programId).toBe('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4');
    expect(build.swapInstruction.accounts).toHaveLength(76);
    expect(build.swapInstruction.accounts.slice(0, 3)).toEqual([
      { pubkey: TAKER, isSigner: true, isWritable: false },
      { pubkey: '9WMcA6XMrznSPr6paBfHkncRDS5hydAgKyAyWwG82o2U', isSigner: false, isWritable: true },
      { pubkey: '4bTpzMfmEscjDDCL9UqyZJqDTBK3psg32AeCVwdh6zSm', isSigner: false, isWritable: true },
    ]);
    // CloseAccount on the wrapped-SOL account is a single byte, 9.
    expect(build.cleanupInstruction?.data).toEqual(new Uint8Array([9]));
    expect(build.otherInstructions).toEqual([]);
    expect(build.tipInstruction).toBeNull();
    expect(build.lookupTableAddresses).toEqual([
      '8VEUUsfEjx8NfmzBPxjeaP2r62rxbTNnWNYxvV95vweg',
      '7fDwnf8svE3mfxsNf3cT5gAEtrcLrtmouS4LCSzz1Xe9',
      'BgpLosReJrSFjeDsY4nb6ahpX6dobZKUDq7UyQ5Y8kjp',
      'EwxmeEu88nHbhxBvzc576YFSch9Hsw4LWeyfSmbh2q4J',
    ]);
  });

  test('price impact is kept as the fraction the service sends, and no cleanup is read as none', async () => {
    const { client } = replying(fixture('build-usdc-btc'));
    const result = await client.fetchSwapBuild(
      { ...REQUEST, outputMint: CBBTC, inputAmount: 11_000_000n },
      never,
    );
    if (result.kind !== 'ok') throw new Error(JSON.stringify(result.error));
    // The reply says "0.0001145592539141820043194004": about 0.011% of the trade.
    expect(result.value.priceImpactFraction).toBeCloseTo(0.000114559, 9);
    expect(result.value.cleanupInstruction).toBeNull();
  });

  test('extra instructions and a tip in a reply are passed on, not dropped', async () => {
    const { setupInstructions } = real();
    const extra = (setupInstructions as unknown[])[0];
    const { client } = replying(withFields({ otherInstructions: [extra], tipInstruction: extra }));
    const result = await client.fetchSwapBuild(REQUEST, never);
    if (result.kind !== 'ok') throw new Error(JSON.stringify(result.error));
    expect(result.value.otherInstructions).toHaveLength(1);
    expect(result.value.tipInstruction?.programId).toBe(
      'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
    );
  });

  test.each([
    ['another input token', { inputMint: WSOL }, 'inputMint'],
    ['another output token', { outputMint: USDC }, 'outputMint'],
    ['another amount', { inAmount: '10000001' }, 'inAmount'],
    ['an exact-out swap', { swapMode: 'ExactOut' }, 'swapMode'],
    ['looser slippage', { slippageBps: 500 }, 'slippageBps'],
    [
      'a floor one unit below what the slippage allows',
      { otherAmountThreshold: '166401706' },
      'otherAmountThreshold',
    ],
    ['a floor above the quote', { otherAmountThreshold: '167237897' }, 'otherAmountThreshold'],
    ['the newer reply format', { transactionVersion: 1 }, 'transactionVersion'],
  ])('a reply for %s is refused as a mismatch', async (_name, fields, field) => {
    const { client } = replying(withFields(fields));
    expect(await client.fetchSwapBuild(REQUEST, never)).toEqual({
      kind: 'err',
      error: { kind: 'mismatch', field },
    });
  });

  test('the slippage floor is rounded up, as the service rounds its own', () => {
    // 167,237,896 less 0.5% is 166,401,706.52.
    expect(slippageFloor(167_237_896n, 50)).toBe(166_401_707n);
    // 16,807 less 0.01% is 16,805.32; the service answered 16,806 for this one on 29 Dec 2026.
    expect(slippageFloor(16_807n, 1)).toBe(16_806n);
    expect(slippageFloor(10_000n, 50)).toBe(9_950n);
  });

  test.each([
    ['exactly the slippage floor', '166401707'],
    ['exactly the quote', '167237896'],
  ])('a reply whose floor is %s is accepted', async (_name, otherAmountThreshold) => {
    const { client } = replying(withFields({ otherAmountThreshold }));
    const result = await client.fetchSwapBuild(REQUEST, never);
    expect(result.kind === 'ok' && result.value.worstCaseOutputAmount).toBe(
      BigInt(otherAmountThreshold),
    );
  });

  test.each([
    ['not JSON', 'oops', 'the reply is not JSON'],
    ['a missing swap instruction', withoutSwapInstruction(), 'swapInstruction: '],
    [
      'an amount that is not a whole number',
      withFields({ outAmount: '1.5' }),
      'outAmount: not a whole number',
    ],
    [
      'an amount beyond 64 bits',
      withFields({ outAmount: '18446744073709551616' }),
      'outAmount: larger than a token amount can be',
    ],
    [
      'instruction data that is not base64',
      withSwapFields({ data: 'not*base64' }),
      'swapInstruction.data: not base64',
    ],
    [
      'a program id that is not an address',
      withSwapFields({ programId: 'nope' }),
      'swapInstruction.programId: not a Solana address',
    ],
    ['an empty route', withFields({ routePlan: [] }), 'routePlan: '],
    [
      'an empty price impact',
      withFields({ priceImpactPct: '' }),
      'priceImpactPct: not a decimal number',
    ],
    [
      'a price impact that is not a number',
      withFields({ priceImpactPct: 'NaN' }),
      'priceImpactPct: not a decimal number',
    ],
    [
      'no reply format stated',
      withFields({ transactionVersion: undefined }),
      'transactionVersion: ',
    ],
  ])('%s is an invalid reply', async (_name, body, message) => {
    const { client } = replying(body);
    const result = await client.fetchSwapBuild(REQUEST, never);
    if (result.kind !== 'err' || result.error.kind !== 'invalid_response') {
      throw new Error(JSON.stringify(result));
    }
    expect(result.error.message.startsWith(message)).toBe(true);
  });

  test('a reply as long as the limit is read, and one byte longer is not', async () => {
    expect(MAX_REPLY_BYTES).toBe(256 * 1024);
    const reply = fixture('build-usdc-sol');
    const atLimit = reply + ' '.repeat(MAX_REPLY_BYTES - Buffer.byteLength(reply));
    expect(
      (await replying(atLimit).client.fetchSwapBuild(REQUEST, new AbortController().signal)).kind,
    ).toBe('ok');
    const over = await replying(`${atLimit} `).client.fetchSwapBuild(
      REQUEST,
      new AbortController().signal,
    );
    expect(over).toEqual({
      kind: 'err',
      error: { kind: 'invalid_response', message: 'the reply is longer than 262144 bytes' },
    });
  });

  // Stands in for a body with no end. It fails once it has been read well past the limit, so a
  // client that stopped stopping fails its test at once and does not fill the memory.
  const endless = (onCancel: () => void = () => {}) => {
    let sent = 0;
    return new ReadableStream<Uint8Array>({
      pull: (controller) => {
        sent += 64 * 1024;
        if (sent > 2 * MAX_REPLY_BYTES) controller.error(new Error('read far past the limit'));
        else controller.enqueue(new Uint8Array(64 * 1024).fill(0x20));
      },
      cancel: onCancel,
    });
  };

  test('a reply that never ends is dropped at the limit, not read to its end', async () => {
    let cancelled = false;
    const body = endless(() => {
      cancelled = true;
    });
    const client = createJupiterBuildClient({
      fetchImpl: (async () => new Response(body)) as typeof fetch,
    });
    const result = await client.fetchSwapBuild(REQUEST, new AbortController().signal);
    expect(result).toEqual({
      kind: 'err',
      error: { kind: 'invalid_response', message: 'the reply is longer than 262144 bytes' },
    });
    expect(cancelled).toBe(true);
  });

  test('an error status with an endless body is still reported by its status', async () => {
    const client = createJupiterBuildClient({
      fetchImpl: (async () => new Response(endless(), { status: 500 })) as typeof fetch,
    });
    expect(await client.fetchSwapBuild(REQUEST, new AbortController().signal)).toEqual({
      kind: 'err',
      error: { kind: 'http_error', status: 500, body: '' },
    });
  });

  test('a reply with no body at all is not JSON', async () => {
    const client = createJupiterBuildClient({
      fetchImpl: (async () => new Response(null)) as typeof fetch,
    });
    expect(await client.fetchSwapBuild(REQUEST, new AbortController().signal)).toEqual({
      kind: 'err',
      error: { kind: 'invalid_response', message: 'the reply is not JSON' },
    });
  });

  test('a reply that arrives a byte at a time reads the same, split characters and broken ones included', async () => {
    const label = 'Dynamic Sw\u00e4p \u20ac\u{1f600}';
    const reply = {
      ...real(),
      routePlan: [{ swapInfo: { label } }, { swapInfo: { label: 'BROKEN' } }],
    };
    const bytes = Buffer.from(JSON.stringify(reply));
    // One byte that is not valid on its own, in place of the K.
    bytes[bytes.indexOf('BROKEN') + 3] = 0xff;
    const dripping = new ReadableStream<Uint8Array>({
      start: (controller) => {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    const client = createJupiterBuildClient({
      fetchImpl: (async () => new Response(dripping)) as typeof fetch,
    });
    const result = await client.fetchSwapBuild(REQUEST, new AbortController().signal);
    expect(result.kind === 'ok' && result.value.routeLabels).toEqual([label, 'BRO\uFFFDEN']);
  });

  test('a reply that starts with a byte-order mark is read as before', async () => {
    const result = await replying(`\uFEFF${fixture('build-usdc-sol')}`).client.fetchSwapBuild(
      REQUEST,
      new AbortController().signal,
    );
    expect(result.kind).toBe('ok');
  });

  test('429 is reported as rate limiting, other failures with their status and a short body', async () => {
    expect(await replying('', 429).client.fetchSwapBuild(REQUEST, never)).toEqual({
      kind: 'err',
      error: { kind: 'rate_limited' },
    });
    const long = 'x'.repeat(500);
    const result = await replying(long, 400).client.fetchSwapBuild(REQUEST, never);
    expect(result).toEqual({
      kind: 'err',
      error: { kind: 'http_error', status: 400, body: 'x'.repeat(200) },
    });
  });

  const hanging = (async (_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    })) as typeof fetch;

  test('a reply that never comes is a timeout', async () => {
    const client = createJupiterBuildClient({ fetchImpl: hanging, timeoutMs: 20 });
    expect(await client.fetchSwapBuild(REQUEST, never)).toEqual({
      kind: 'err',
      error: { kind: 'timeout' },
    });
  });

  test('being stopped from outside is not reported as a timeout', async () => {
    const client = createJupiterBuildClient({ fetchImpl: hanging, timeoutMs: 5_000 });
    const controller = new AbortController();
    const pending = client.fetchSwapBuild(REQUEST, controller.signal);
    controller.abort();
    expect(await pending).toEqual({ kind: 'err', error: { kind: 'stopped' } });
  });

  test.each([
    ['null', null],
    ['left out', undefined],
  ])('lookup tables given as %s read as none', async (_name, tables) => {
    const { client } = replying(withFields({ addressesByLookupTableAddress: tables }));
    const result = await client.fetchSwapBuild(REQUEST, never);
    expect(result.kind === 'ok' && result.value.lookupTableAddresses).toEqual([]);
  });

  test('a connection failure keeps the reason the system gave', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed', {
        cause: new Error('connect ECONNREFUSED 127.0.0.1:9'),
      });
    }) as typeof fetch;
    const client = createJupiterBuildClient({ fetchImpl });
    expect(await client.fetchSwapBuild(REQUEST, never)).toEqual({
      kind: 'err',
      error: { kind: 'network_error', message: 'fetch failed: connect ECONNREFUSED 127.0.0.1:9' },
    });
  });
});

describe('pacing', () => {
  const paced = (minIntervalMs: number) => {
    const state = { nowMs: 1_000, sleeps: [] as number[], fetches: 0 };
    const fetchImpl = (async () => {
      state.fetches += 1;
      return new Response(fixture('build-usdc-sol'));
    }) as typeof fetch;
    const client = createJupiterBuildClient({
      fetchImpl,
      pacing: {
        minIntervalMs,
        clock: {
          monotonicMs: () => state.nowMs,
          sleep: async (ms, options) => {
            options?.signal?.throwIfAborted();
            state.sleeps.push(ms);
            state.nowMs += ms;
          },
        },
      },
    });
    return { client, state };
  };

  test('the first request goes at once and the next waits out the rest of the interval', async () => {
    const { client, state } = paced(2_100);
    await client.fetchSwapBuild(REQUEST, never);
    expect(state.sleeps).toEqual([]);
    state.nowMs += 600;
    await client.fetchSwapBuild(REQUEST, never);
    expect(state.sleeps).toEqual([1_500]);
    // The interval runs from when the last request went out, not from the first one.
    state.nowMs += 100;
    await client.fetchSwapBuild(REQUEST, never);
    expect(state.sleeps).toEqual([1_500, 2_000]);
    state.nowMs += 2_100;
    await client.fetchSwapBuild(REQUEST, never);
    expect(state.sleeps).toEqual([1_500, 2_000]);
    expect(state.fetches).toBe(4);
  });

  test('being stopped while waiting sends nothing', async () => {
    const { client, state } = paced(2_100);
    await client.fetchSwapBuild(REQUEST, never);
    const controller = new AbortController();
    controller.abort();
    expect(await client.fetchSwapBuild(REQUEST, controller.signal)).toEqual({
      kind: 'err',
      error: { kind: 'stopped' },
    });
    expect(state.fetches).toBe(1);
  });
});
