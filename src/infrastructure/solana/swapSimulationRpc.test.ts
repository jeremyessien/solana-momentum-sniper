import { describe, expect, test } from 'vitest';
import {
  type ChainReadError,
  createSwapSimulationRpc,
  MAX_REPLY_BYTES,
  type SwapSimulationRpc,
} from './swapSimulationRpc.js';

const NODE = 'https://node.example.test/?api-key=SECRET-KEY';
const WALLET = '2SGBHU73wogxaVfXdvWQ3KSBFwGNiFann5kfZsMh5v9K';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const BLOCKHASH = 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N';
const never = new AbortController().signal;

type Sent = { readonly url: string; readonly init: RequestInit };

const answering = (body: string, status = 200) => {
  const sent: Sent[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), init: init ?? {} });
    return new Response(body, { status });
  }) as typeof fetch;
  return { rpc: createSwapSimulationRpc({ url: NODE, fetchImpl }), sent };
};

const result = (value: unknown, slot: number | string = 500): string =>
  `{"jsonrpc":"2.0","id":1,"result":{"context":{"apiVersion":"4.5.2","slot":${slot}},"value":${
    typeof value === 'string' ? value : JSON.stringify(value)
  }}}`;

const account = (fields: Record<string, unknown> = {}) => ({
  lamports: 2_039_280,
  owner: TOKEN_PROGRAM,
  data: ['AQID', 'base64'],
  executable: false,
  space: 165,
  ...fields,
});

const simulation = (fields: Record<string, unknown> = {}) => ({
  err: null,
  logs: ['Program log: one', 'Program log: two'],
  accounts: [account(), null],
  unitsConsumed: 163_291,
  fee: 7_095,
  preBalances: [10, 20, 30],
  postBalances: [9, 21, 30],
  preTokenBalances: [
    { accountIndex: 1, mint: WALLET, owner: TOKEN_PROGRAM, uiTokenAmount: { amount: '5' } },
  ],
  postTokenBalances: [
    { accountIndex: 2, mint: WALLET, owner: WALLET, uiTokenAmount: { amount: '0' } },
  ],
  loadedAddresses: { writable: [WALLET], readonly: [TOKEN_PROGRAM] },
  ...fields,
});

const REQUEST = {
  wireTransaction: 'AQID',
  minContextSlot: 499n,
  accounts: [WALLET, TOKEN_PROGRAM],
};

const errorOf = async (
  call: Promise<{ kind: 'ok' } | { kind: 'err'; error: ChainReadError }>,
): Promise<ChainReadError | 'ok'> => {
  const reply = await call;
  return reply.kind === 'err' ? reply.error : 'ok';
};

const answerOf = async <T>(
  call: Promise<{ kind: 'ok'; value: T } | { kind: 'err'; error: ChainReadError }>,
): Promise<T> => {
  const reply = await call;
  if (reply.kind === 'err') throw new Error(JSON.stringify(reply.error));
  return reply.value;
};

describe('what is sent', () => {
  test('every call is one JSON-RPC post that will not follow a redirect', async () => {
    const { rpc, sent } = answering(result({ blockhash: BLOCKHASH, lastValidBlockHeight: 1 }));
    const controller = new AbortController();
    await rpc.latestBlockhash(controller.signal);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(NODE);
    expect(sent[0]?.init.method).toBe('POST');
    expect(sent[0]?.init.redirect).toBe('error');
    expect(sent[0]?.init.headers).toEqual({ 'content-type': 'application/json' });
    expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'getLatestBlockhash',
      params: [{ commitment: 'confirmed' }],
    });
    expect(sent[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  test('a read asks for whole accounts unless told otherwise', async () => {
    const { rpc, sent } = answering(result([null, null]));
    await rpc.readAccounts([WALLET, TOKEN_PROGRAM], {}, never);
    await rpc.readAccounts(
      [WALLET, TOKEN_PROGRAM],
      { firstBytes: 165, minContextSlot: 77n },
      never,
    );
    await rpc.readAccounts([WALLET, TOKEN_PROGRAM], { firstBytes: 0 }, never);
    expect(sent.map(({ init }) => JSON.parse(String(init.body)))).toEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'getMultipleAccounts',
        params: [[WALLET, TOKEN_PROGRAM], { commitment: 'confirmed', encoding: 'base64' }],
      },
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'getMultipleAccounts',
        params: [
          [WALLET, TOKEN_PROGRAM],
          {
            commitment: 'confirmed',
            encoding: 'base64',
            dataSlice: { offset: 0, length: 165 },
            minContextSlot: 77,
          },
        ],
      },
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'getMultipleAccounts',
        params: [
          [WALLET, TOKEN_PROGRAM],
          { commitment: 'confirmed', encoding: 'base64', dataSlice: { offset: 0, length: 0 } },
        ],
      },
    ]);
  });

  test('a simulation is unsigned, keeps its own blockhash, and names the accounts to report', async () => {
    const { rpc, sent } = answering(result(simulation()));
    await rpc.simulate(REQUEST, never);
    expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'simulateTransaction',
      params: [
        'AQID',
        {
          encoding: 'base64',
          sigVerify: false,
          replaceRecentBlockhash: false,
          commitment: 'confirmed',
          minContextSlot: 499,
          innerInstructions: false,
          accounts: { encoding: 'base64', addresses: [WALLET, TOKEN_PROGRAM] },
        },
      ],
    });
  });
});

describe('what is read', () => {
  test('a blockhash and the last block it is good for', async () => {
    const { rpc } = answering(result({ blockhash: BLOCKHASH, lastValidBlockHeight: 465_000_111 }));
    expect(await answerOf(rpc.latestBlockhash(never))).toEqual({
      blockhash: BLOCKHASH,
      lastValidBlockHeight: 465_000_111n,
    });
  });

  test('accounts, with a missing one left as nothing', async () => {
    const { rpc } = answering(
      result([
        account(),
        null,
        account({ owner: SYSTEM_PROGRAM, lamports: 0, data: ['', 'base64'], space: 0 }),
      ]),
    );
    expect(await answerOf(rpc.readAccounts([WALLET, WALLET, WALLET], {}, never))).toEqual({
      slot: 500n,
      accounts: [
        { lamports: 2_039_280n, owner: TOKEN_PROGRAM, space: 165, data: new Uint8Array([1, 2, 3]) },
        null,
        { lamports: 0n, owner: SYSTEM_PROGRAM, space: 0, data: new Uint8Array(0) },
      ],
    });
  });

  test('a balance too large for a JS number is read exactly', async () => {
    // Past 9,007,199 SOL, a count of lamports is more than a number holds exactly.
    const text = result(
      `[${JSON.stringify(account()).replace('2039280', '9007199254740993')}]`,
      '9007199254740995',
    );
    const { rpc } = answering(text);
    const read = await answerOf(rpc.readAccounts([WALLET], {}, never));
    expect(read.accounts[0]?.lamports).toBe(9_007_199_254_740_993n);
    expect(read.slot).toBe(9_007_199_254_740_995n);
  });

  test('a simulation that goes through', async () => {
    const { rpc } = answering(result(simulation()));
    expect(await answerOf(rpc.simulate(REQUEST, never))).toEqual({
      slot: 500n,
      error: null,
      blockhashNotFound: false,
      logs: ['Program log: one', 'Program log: two'],
      unitsConsumed: 163_291n,
      fee: 7_095n,
      accounts: [
        { lamports: 2_039_280n, owner: TOKEN_PROGRAM, space: 165, data: new Uint8Array([1, 2, 3]) },
        null,
      ],
      balances: { before: [10n, 20n, 30n], after: [9n, 21n, 30n] },
      tokenBalances: {
        before: [{ accountIndex: 1, mint: WALLET, owner: TOKEN_PROGRAM, amount: 5n }],
        after: [{ accountIndex: 2, mint: WALLET, owner: WALLET, amount: 0n }],
      },
      loadedAddresses: { writable: [WALLET], readonly: [TOKEN_PROGRAM] },
    });
  });

  test('the rent for an account of a given size', async () => {
    const { rpc, sent } = answering('{"jsonrpc":"2.0","result":754475,"id":1}');
    expect(await answerOf(rpc.rentExemptMinimum(165, never))).toBe(754_475n);
    expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'getMinimumBalanceForRentExemption',
      params: [165, { commitment: 'confirmed' }],
    });
    for (const bad of ['-1', '1.5', '"754475"', 'null', '{"value":1}']) {
      const refused = answering(`{"jsonrpc":"2.0","result":${bad},"id":1}`);
      expect(await errorOf(refused.rpc.rentExemptMinimum(165, never))).toMatchObject({
        kind: 'invalid_response',
      });
    }
  });

  test.each([
    [
      'an error object',
      { InstructionError: [6, { Custom: 17 }] },
      '{"InstructionError":[6,{"Custom":17}]}',
    ],
    ['an error name', 'BlockhashNotFound', '"BlockhashNotFound"'],
    ['a zero', 0, '0'],
    ['false', false, 'false'],
    ['an empty text', '', '""'],
  ])('%s from the chain is a failure, as text', async (_name, err, text) => {
    const { rpc } = answering(result(simulation({ err })));
    expect((await answerOf(rpc.simulate(REQUEST, never))).error).toBe(text);
  });

  test('a reply that leaves out whether it failed is not read as a success', async () => {
    const { err: _dropped, ...rest } = simulation();
    const { rpc } = answering(result(rest));
    expect(await errorOf(rpc.simulate(REQUEST, never))).toMatchObject({ kind: 'invalid_response' });
  });

  test('an error holding a number too large for JSON is still text, and a long one is cut', async () => {
    const big = answering(
      result('{"err":{"Custom":18446744073709551615},"logs":null,"accounts":null}'),
    );
    expect((await answerOf(big.rpc.simulate(REQUEST, never))).error).toBe(
      '{"Custom":"18446744073709551615"}',
    );
    const long = answering(result(simulation({ err: 'x'.repeat(900) })));
    expect((await answerOf(long.rpc.simulate(REQUEST, never))).error).toHaveLength(200);
  });

  test('an unknown blockhash is told apart from every other error', async () => {
    const flagged = async (error: unknown): Promise<boolean> => {
      const { rpc } = answering(result(simulation({ err: error })));
      return (await answerOf(rpc.simulate(REQUEST, never))).blockhashNotFound;
    };
    expect(await flagged('BlockhashNotFound')).toBe(true);
    for (const other of [
      'BlockhashNotFound ',
      'blockhashnotfound',
      'AccountNotFound',
      ['BlockhashNotFound'],
      { BlockhashNotFound: {} },
      { InstructionError: [0, 'BlockhashNotFound'] },
      '',
      0,
      false,
    ]) {
      expect(await flagged(other)).toBe(false);
    }
    // Whatever the address is: the error is read before anything is taken out of its text.
    const rpc = createSwapSimulationRpc({
      url: 'https://blockhashnotfound.test/',
      fetchImpl: (async () =>
        new Response(result(simulation({ err: 'BlockhashNotFound' })))) as typeof fetch,
    });
    const reply = await answerOf(rpc.simulate(REQUEST, never));
    expect(reply).toMatchObject({ blockhashNotFound: true, error: '"[removed]"' });
  });

  test("the address is taken out of a simulation's error and its log lines as well", async () => {
    const { rpc } = answering(
      result(
        simulation({
          err: { upstream: `no reply from ${NODE}` },
          logs: [
            'upstream node.example.test said SECRET-KEY is unknown',
            'Program log: fine',
            'retry at https://other.test/?api-key=ANOTHER-ONE',
            `upstream ${NODE} gave up`,
          ],
        }),
      ),
    );
    const reply = await answerOf(rpc.simulate(REQUEST, never));
    expect(reply.error).toBe('{"upstream":"no reply from [address]"}');
    expect(reply.logs).toEqual([
      'upstream [host] said [removed] is unknown',
      'Program log: fine',
      'retry at https://other.test/?api-key=REDACTED',
      'upstream [address] gave up',
    ]);
    const other = answering(
      result(simulation({ err: 'see https://other.test/?api-key=ANOTHER-ONE' })),
    );
    expect((await answerOf(other.rpc.simulate(REQUEST, never))).error).toBe(
      '"see https://other.test/?api-key=REDACTED"',
    );
  });

  test("a label put into a key that is not the address's own does not leave the rest of it", async () => {
    const rpc = createSwapSimulationRpc({
      url: 'http://rpc:8899/',
      fetchImpl: (async () => {
        throw new Error('redirected to https://other.test/?api-key=abc-rpc-OTHERSECRETTAIL');
      }) as typeof fetch,
    });
    expect(await errorOf(rpc.latestBlockhash(never))).toEqual({
      kind: 'network_error',
      message: 'redirected to https://other.test/?api-key=REDACTED',
    });
  });

  test.each([
    [
      'a part of the address',
      'https://node.example.test/?x-api-key=0a1b2c3d-1111-2222-3333-444455556666',
      'redirected to https://other.test/?x-api-key=ANOTHER-ONE',
      'redirected to https://other.test/?[removed]=REDACTED',
    ],
    [
      'the host',
      'http://api:8899/',
      'redirected to https://other.test/?api-key=ANOTHER-ONE',
      'redirected to https://other.test/?[host]-key=REDACTED',
    ],
  ])('another key is still taken out when its name is %s', async (_name, url, thrown, message) => {
    const rpc = createSwapSimulationRpc({
      url,
      fetchImpl: (async () => {
        throw new Error(thrown);
      }) as typeof fetch,
    });
    expect(await errorOf(rpc.latestBlockhash(never))).toEqual({ kind: 'network_error', message });
  });

  test('a long log line is cleaned to its end and not cut', async () => {
    const { rpc } = answering(
      result(
        simulation({ logs: [`Program log: ${'x'.repeat(1500)} SECRET-KEY at node.example.test`] }),
      ),
    );
    expect((await answerOf(rpc.simulate(REQUEST, never))).logs).toEqual([
      `Program log: ${'x'.repeat(1500)} [removed] at [host]`,
    ]);
  });

  test.each([
    ['a value that cannot be written out', Object.create(null), 'the request failed'],
    ['an error whose message is not text', Object.assign(new Error('x'), { message: 42 }), '42'],
    [
      'an error whose message cannot be written out',
      Object.assign(new Error('x'), { message: Object.create(null) }),
      'the request failed',
    ],
  ])('a request that fails with %s still comes back as an error', async (_name, thrown, message) => {
    const rpc = createSwapSimulationRpc({
      url: NODE,
      fetchImpl: (async () => {
        throw thrown;
      }) as typeof fetch,
    });
    expect(await errorOf(rpc.latestBlockhash(never))).toEqual({ kind: 'network_error', message });
  });

  test('whatever a failed simulation leaves out is reported as left out', async () => {
    const { rpc } = answering(result({ err: 'AccountNotFound', logs: null, accounts: null }));
    expect(await answerOf(rpc.simulate(REQUEST, never))).toEqual({
      slot: 500n,
      error: '"AccountNotFound"',
      blockhashNotFound: false,
      logs: [],
      unitsConsumed: undefined,
      fee: undefined,
      accounts: undefined,
      balances: undefined,
      tokenBalances: undefined,
      loadedAddresses: undefined,
    });
  });

  test.each([
    ['preBalances', 'balances'],
    ['postBalances', 'balances'],
    ['preTokenBalances', 'tokenBalances'],
    ['postTokenBalances', 'tokenBalances'],
  ] as const)('without %s there is no before and after to give', async (field, part) => {
    const { rpc } = answering(result(simulation({ [field]: null })));
    expect((await answerOf(rpc.simulate(REQUEST, never)))[part]).toBeUndefined();
  });
});

describe('replies that are not understood', () => {
  const invalid = (message: string): ChainReadError => ({ kind: 'invalid_response', message });

  test.each([
    ['text that is not JSON', 'not json', 'the reply is not JSON'],
    [
      'JSON with neither a result nor an error',
      '{"jsonrpc":"2.0","id":1}',
      ': Invalid input: expected object, received undefined',
    ],
    ['a list', '[]', ': Invalid input: expected object, received array'],
  ])('%s', async (_name, body, message) => {
    const { rpc } = answering(body);
    expect(await errorOf(rpc.readAccounts([WALLET], {}, never))).toEqual(invalid(message));
  });

  test('a reply longer than the limit is not parsed, and one at the limit is', async () => {
    const padded = (length: number): string => {
      const reply = result([null]);
      return reply + ' '.repeat(length - reply.length);
    };
    const over = answering(padded(MAX_REPLY_BYTES + 1));
    expect(await errorOf(over.rpc.readAccounts([WALLET], {}, never))).toEqual(
      invalid('the reply is longer than 524288 bytes'),
    );
    const at = answering(padded(MAX_REPLY_BYTES));
    expect(await errorOf(at.rpc.readAccounts([WALLET], {}, never))).toBe('ok');
  });

  test('more or fewer accounts than were asked for', async () => {
    const { rpc } = answering(result([null, null]));
    expect(await errorOf(rpc.readAccounts([WALLET], {}, never))).toEqual(
      invalid('asked for 1 accounts and was answered with 2'),
    );
    expect(await errorOf(rpc.readAccounts([WALLET, WALLET, WALLET], {}, never))).toEqual(
      invalid('asked for 3 accounts and was answered with 2'),
    );
    const simulated = answering(result(simulation({ accounts: [null] })));
    expect(await errorOf(simulated.rpc.simulate(REQUEST, never))).toEqual(
      invalid('asked for 2 accounts back and was answered with 1'),
    );
  });

  test.each([
    ['a balance below zero', { lamports: -1 }],
    ['a balance that is not whole', { lamports: 1.5 }],
    ['a balance given as text', { lamports: '5' }],
    ['an owner that is not an address', { owner: 'nobody' }],
    ['data that is not base64', { data: ['***', 'base64'] }],
    ['data in another encoding', { data: ['AQID', 'base58'] }],
    ['a size that is not whole', { space: 1.5 }],
    ['no size', { space: undefined }],
  ])('an account with %s', async (_name, fields) => {
    const { rpc } = answering(result([account(fields)]));
    expect(await errorOf(rpc.readAccounts([WALLET], {}, never))).toMatchObject({
      kind: 'invalid_response',
    });
    const simulated = answering(result(simulation({ accounts: [account(fields), null] })));
    expect(await errorOf(simulated.rpc.simulate(REQUEST, never))).toMatchObject({
      kind: 'invalid_response',
    });
  });

  test.each([
    ['a blockhash that is not one', { blockhash: 'nope', lastValidBlockHeight: 1 }],
    ['no block height', { blockhash: BLOCKHASH }],
    ['a block height below zero', { blockhash: BLOCKHASH, lastValidBlockHeight: -5 }],
  ])('%s', async (_name, value) => {
    const { rpc } = answering(result(value));
    expect(await errorOf(rpc.latestBlockhash(never))).toMatchObject({ kind: 'invalid_response' });
  });

  // One entry of a token-balance list with nothing wrong in it, so each case below is turned down
  // for the one thing it changes.
  const tokenEntry = {
    accountIndex: 0,
    mint: WALLET,
    owner: WALLET,
    uiTokenAmount: { amount: '1' },
  };
  const { owner: _owner, ...ownerless } = tokenEntry;
  const { accountIndex: _accountIndex, ...unnumbered } = tokenEntry;
  const { mint: _mint, ...tokenless } = tokenEntry;

  test('a token balance with every field is read', async () => {
    const { rpc } = answering(
      result(simulation({ preTokenBalances: [tokenEntry], postTokenBalances: [tokenEntry] })),
    );
    const entry = { accountIndex: 0, mint: WALLET, owner: WALLET, amount: 1n };
    expect((await answerOf(rpc.simulate(REQUEST, never))).tokenBalances).toEqual({
      before: [entry],
      after: [entry],
    });
  });

  test.each([
    ['a balance list holding a fraction', { preBalances: [1, 2.5] }],
    ['a balance list holding a negative', { postBalances: [1, -2] }],
    [
      'a token amount that is not a whole number',
      { preTokenBalances: [{ ...tokenEntry, uiTokenAmount: { amount: '1.5' } }] },
    ],
    [
      'a token amount below zero',
      { postTokenBalances: [{ ...tokenEntry, uiTokenAmount: { amount: '-1' } }] },
    ],
    ['a token balance with no account number', { postTokenBalances: [unnumbered] }],
    [
      'a token balance whose account number is a fraction',
      { preTokenBalances: [{ ...tokenEntry, accountIndex: 0.5 }] },
    ],
    ['a token balance that does not say whose it is', { postTokenBalances: [ownerless] }],
    ['a token balance that does not say which token', { preTokenBalances: [tokenless] }],
    [
      'a token balance whose token is not an address',
      { preTokenBalances: [{ ...tokenEntry, mint: `mint ${NODE}` }] },
    ],
    [
      'a token balance whose owner is not an address',
      { postTokenBalances: [{ ...tokenEntry, owner: 'owner SECRET-KEY' }] },
    ],
    [
      'a loaded account that is not an address',
      { loadedAddresses: { writable: [WALLET, 'SECRET-KEY'], readonly: [] } },
    ],
    [
      'a loaded read-only account that is not an address',
      { loadedAddresses: { writable: [], readonly: ['SECRET-KEY'] } },
    ],
    ['a fee that is not a whole number', { fee: 0.5 }],
    ['units that are not a whole number', { unitsConsumed: 1.5 }],
    ['logs that are not text', { logs: [1] }],
    ['loaded addresses that are not lists', { loadedAddresses: { writable: 'x', readonly: [] } }],
  ])('a simulation with %s', async (_name, fields) => {
    const { rpc } = answering(result(simulation(fields)));
    const error = await errorOf(rpc.simulate(REQUEST, never));
    expect(error).toMatchObject({ kind: 'invalid_response' });
    // What the node sent is not quoted back.
    expect(JSON.stringify(error)).not.toMatch(/SECRET-KEY|node\.example\.test/);
  });
});

describe('when the node cannot or will not answer', () => {
  const each = (rpc: SwapSimulationRpc, signal: AbortSignal = never) => [
    rpc.latestBlockhash(signal),
    rpc.rentExemptMinimum(165, signal),
    rpc.readAccounts([WALLET], {}, signal),
    rpc.simulate(REQUEST, signal),
  ];

  test('an error from the node is passed on with its code', async () => {
    const { rpc } = answering(
      '{"jsonrpc":"2.0","error":{"code":-32016,"message":"Minimum context slot has not been reached","data":{"contextSlot":5}},"id":1}',
    );
    for (const call of each(rpc)) {
      expect(await errorOf(call)).toEqual({
        kind: 'rpc_error',
        code: -32016,
        message: 'Minimum context slot has not been reached',
      });
    }
  });

  test('a long error from the node is cut short', async () => {
    const { rpc } = answering(JSON.stringify({ error: { code: 1, message: 'y'.repeat(999) } }));
    const error = await errorOf(rpc.latestBlockhash(never));
    expect(error).toMatchObject({ kind: 'rpc_error', code: 1 });
    expect(error !== 'ok' && error.kind === 'rpc_error' && error.message.length).toBe(200);
  });

  test('being told to slow down, by status or in the reply', async () => {
    const byStatus = answering('slow down', 429);
    const inReply = answering(
      '{"jsonrpc":"2.0","error":{"code": 429,"message":"Too many requests for a specific RPC call"}, "id": 1 }',
    );
    for (const call of [...each(byStatus.rpc), ...each(inReply.rpc)]) {
      expect(await errorOf(call)).toEqual({ kind: 'rate_limited' });
    }
  });

  test.each([500, 503, 404, 300, 301])('status %d', async (status) => {
    const { rpc } = answering(result([null]), status);
    expect(await errorOf(rpc.readAccounts([WALLET], {}, never))).toEqual({
      kind: 'http_error',
      status,
    });
  });

  test('a status of 299 is still an answer', async () => {
    const { rpc } = answering(result([null]), 299);
    expect(await errorOf(rpc.readAccounts([WALLET], {}, never))).toBe('ok');
  });

  test('a failure to connect names neither the address, its host nor its key', async () => {
    const failing = (message: string, cause?: Error) =>
      createSwapSimulationRpc({
        url: NODE,
        fetchImpl: (async () => {
          throw new Error(message, cause === undefined ? {} : { cause });
        }) as typeof fetch,
      });
    expect(await errorOf(failing(`request to ${NODE} failed`).latestBlockhash(never))).toEqual({
      kind: 'network_error',
      message: 'request to [address] failed',
    });
    expect(
      await errorOf(
        failing('fetch failed', new Error('connect ECONNREFUSED 127.0.0.1:1')).latestBlockhash(
          never,
        ),
      ),
    ).toEqual({ kind: 'network_error', message: 'fetch failed: connect ECONNREFUSED 127.0.0.1:1' });
    const elsewhere = await errorOf(
      failing('redirected to https://other.test/?api-key=SECRET-KEY&x=1').latestBlockhash(never),
    );
    expect(elsewhere).toEqual({
      kind: 'network_error',
      message: 'redirected to https://other.test/?api-key=REDACTED&x=1',
    });
    // Some providers put the secret in the host name, and Node names the host when it cannot
    // find or reach it.
    expect(
      await errorOf(
        failing(
          'fetch failed',
          new Error('getaddrinfo ENOTFOUND node.example.test'),
        ).latestBlockhash(never),
      ),
    ).toEqual({
      kind: 'network_error',
      message: 'fetch failed: getaddrinfo ENOTFOUND [host]',
    });
    // A key that is not the one in the address, as a redirect to another provider would show.
    expect(
      await errorOf(
        failing('redirected to https://other.test/?api-key=ANOTHER-ONE').latestBlockhash(never),
      ),
    ).toEqual({
      kind: 'network_error',
      message: 'redirected to https://other.test/?api-key=REDACTED',
    });
    // A key lying across the 200th character is taken out whole, not cut in half and left.
    const across = await errorOf(failing(`${'z'.repeat(195)} SECRET-KEY`).latestBlockhash(never));
    expect(across).toEqual({ kind: 'network_error', message: `${'z'.repeat(195)} [rem` });
    const long = await errorOf(failing('z'.repeat(999)).latestBlockhash(never));
    expect(long !== 'ok' && long.kind === 'network_error' && long.message.length).toBe(200);
  });

  test('no part of the address that could hold a key is left in an error', async () => {
    const url =
      'https://user:PASSWORD-SECRET@Node.Example.Test:443/v2/PATH-SECRET-KEY?token=QUERY%2FSECRET';
    // Node writes an address its own way, so an error can hold it in a form other than the one
    // given: the host in lower case here, and the usual port left off.
    const { href } = new URL(url);
    expect(href).not.toBe(url);
    const messageOf = async (thrown: string): Promise<string> => {
      const rpc = createSwapSimulationRpc({
        url,
        fetchImpl: (async () => {
          throw new Error(thrown);
        }) as typeof fetch,
      });
      const error = await errorOf(rpc.latestBlockhash(never));
      return error !== 'ok' && error.kind === 'network_error' ? error.message : 'no message';
    };
    expect(await messageOf(`request to ${url} failed`)).toBe('request to [address] failed');
    expect(await messageOf(`request to ${href} failed`)).toBe('request to [address] failed');
    expect(await messageOf('no route to node.example.test')).toBe('no route to [host]');
    expect(await messageOf('nothing at /v2/PATH-SECRET-KEY')).toBe('nothing at /v2/[removed]');
    expect(await messageOf('user:PASSWORD-SECRET@node.example.test refused')).toBe(
      'user:[removed]@[host] refused',
    );
    // A value in the query, as it is written in the address and as it reads once decoded.
    expect(await messageOf('token QUERY%2FSECRET or QUERY/SECRET unknown')).toBe(
      'token [removed] or [removed] unknown',
    );
    // A part too short to be a key is left, so the text stays readable.
    expect(await messageOf('the /v2 path of user')).toBe('the /v2 path of user');
  });

  test('fetch itself refuses an address with a password in it, and the error does not repeat it', async () => {
    const rpc = createSwapSimulationRpc({
      url: 'https://user:PASSWORD-SECRET@node.example.test/v2/PATH-SECRET-KEY',
    });
    const error = await errorOf(rpc.latestBlockhash(never));
    expect(error).toMatchObject({ kind: 'network_error' });
    const text = JSON.stringify(error);
    expect(text).toContain('[address]');
    for (const part of ['PASSWORD-SECRET', 'PATH-SECRET-KEY', 'node.example.test']) {
      expect(text).not.toContain(part);
    }
  });

  test("the node's own error text is cleaned the same way", async () => {
    const { rpc } = answering(
      JSON.stringify({
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: 'no account for api-key=SECRET-KEY at node.example.test',
        },
        id: 1,
      }),
    );
    expect(await errorOf(rpc.latestBlockhash(never))).toEqual({
      kind: 'rpc_error',
      code: -32000,
      message: 'no account for api-key=REDACTED at [host]',
    });
  });

  test('an address that is not one still gives an error, with the address left out', async () => {
    const rpc = createSwapSimulationRpc({ url: 'not an address?api-key=SECRET-KEY' });
    const error = await errorOf(rpc.latestBlockhash(never));
    expect(error).toMatchObject({ kind: 'network_error' });
    expect(JSON.stringify(error)).not.toContain('SECRET-KEY');
    expect(JSON.stringify(error)).not.toContain('not an address');
    // No address at all leaves nothing to take out, and the text is passed on as it is.
    const unset = createSwapSimulationRpc({
      url: '',
      fetchImpl: (async () => {
        throw new Error('nothing to call');
      }) as typeof fetch,
    });
    expect(await errorOf(unset.latestBlockhash(never))).toEqual({
      kind: 'network_error',
      message: 'nothing to call',
    });
  });

  // A node that never answers, and gives up when its request is cancelled.
  const hanging = (timeoutMs?: number) =>
    createSwapSimulationRpc({
      url: NODE,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      fetchImpl: ((_url: string | URL | Request, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) reject(signal.reason);
          signal?.addEventListener('abort', () => reject(signal.reason));
        })) as typeof fetch,
    });

  test('a node that does not answer in time', async () => {
    for (const call of each(hanging(20))) {
      expect(await errorOf(call)).toEqual({ kind: 'timeout' });
    }
  });

  test('a caller that stops, before or during a request', async () => {
    const before = new AbortController();
    before.abort();
    for (const call of each(hanging(), before.signal)) {
      expect(await errorOf(call)).toEqual({ kind: 'stopped' });
    }
    const during = new AbortController();
    const calls = each(hanging(), during.signal);
    during.abort();
    for (const call of calls) {
      expect(await errorOf(call)).toEqual({ kind: 'stopped' });
    }
  });

  test('a body that breaks off partway is a network error, not a crash', async () => {
    const rpc = createSwapSimulationRpc({
      url: NODE,
      fetchImpl: (async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"jsonrpc"'));
              controller.error(new Error('socket closed'));
            },
          }),
        )) as typeof fetch,
    });
    expect(await errorOf(rpc.latestBlockhash(never))).toEqual({
      kind: 'network_error',
      message: 'socket closed',
    });
  });
});
