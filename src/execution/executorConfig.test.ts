import { describe, expect, test } from 'vitest';
import { loadExecutorConfig, maxPriceImpactFraction } from './executorConfig.js';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WSOL = 'So11111111111111111111111111111111111111112';
const LIMITS = `${USDC}=15000000, ${WSOL}=300000000`;
const env = (over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  EXECUTOR_DATABASE_PATH: '/tmp/orders.db',
  EXECUTOR_MAX_SELL_AMOUNTS: LIMITS,
  ...over,
});
const issuesOf = (e: NodeJS.ProcessEnv): readonly string[] => {
  const loaded = loadExecutorConfig(e);
  return loaded.kind === 'err' ? loaded.error.issues : [];
};

describe('loadExecutorConfig', () => {
  test('loads from the two required settings alone, with no key or token of the observer', () => {
    const loaded = loadExecutorConfig(env());
    if (loaded.kind !== 'ok') throw new Error(loaded.error.issues.join('; '));
    expect(loaded.value.EXECUTOR_MAX_SELL_AMOUNTS).toEqual(
      new Map([
        [USDC, 15_000_000n],
        [WSOL, 300_000_000n],
      ]),
    );
    expect(loaded.value.EXECUTOR_MAX_PRICE_IMPACT_BPS).toBe(100);
    expect(maxPriceImpactFraction(loaded.value)).toBe(0.01);
    expect(loaded.value.EXECUTOR_MAX_COMPUTE_UNIT_PRICE).toBe(200_000);
    expect(loaded.value.JUPITER_API_BASE_URL).toBe('https://api.jup.ag');
    expect(loaded.value.LOG_LEVEL).toBe('info');
  });

  test.each([1, 2_000_000])('a priority fee limit of %i is accepted', (limit) => {
    const loaded = loadExecutorConfig(env({ EXECUTOR_MAX_COMPUTE_UNIT_PRICE: String(limit) }));
    expect(loaded.kind === 'ok' && loaded.value.EXECUTOR_MAX_COMPUTE_UNIT_PRICE).toBe(limit);
  });

  test('the price impact limit is given in hundredths of a percent', () => {
    const loaded = loadExecutorConfig(env({ EXECUTOR_MAX_PRICE_IMPACT_BPS: '25' }));
    expect(loaded.kind === 'ok' && maxPriceImpactFraction(loaded.value)).toBe(0.0025);
  });

  test.each([
    ['the smallest', '1'],
    ['the largest, 10%', '1000'],
  ])('accepts %s price impact limit', (_name, value) => {
    const loaded = loadExecutorConfig(env({ EXECUTOR_MAX_PRICE_IMPACT_BPS: value }));
    expect(loaded.kind === 'ok' && loaded.value.EXECUTOR_MAX_PRICE_IMPACT_BPS).toBe(Number(value));
  });

  test('keeps a selling limit too large for a JavaScript number exactly', () => {
    const loaded = loadExecutorConfig(
      env({ EXECUTOR_MAX_SELL_AMOUNTS: `${USDC}=9223372036854775807,${WSOL}=1` }),
    );
    expect(loaded.kind === 'ok' && loaded.value.EXECUTOR_MAX_SELL_AMOUNTS.get(USDC)).toBe(
      9_223_372_036_854_775_807n,
    );
  });

  test.each([
    ['https with a trailing slash', 'https://example.test/', 'https://example.test'],
    ['https with a port', 'https://example.test:8443', 'https://example.test:8443'],
    ['http on this machine', 'http://127.0.0.1:8791', 'http://127.0.0.1:8791'],
    ['http on localhost', 'http://localhost:8791/', 'http://localhost:8791'],
  ])('accepts a quote service address over %s', (_name, given, kept) => {
    const loaded = loadExecutorConfig(env({ JUPITER_API_BASE_URL: given }));
    expect(loaded.kind === 'ok' && loaded.value.JUPITER_API_BASE_URL).toBe(kept);
  });

  const BARE = 'JUPITER_API_BASE_URL: must be the address alone, with no path, query or sign-in';
  const HTTPS = 'JUPITER_API_BASE_URL: must be https (http is accepted for this machine only)';
  const WHOLE = 'must be a whole number';

  test.each([
    [
      'no database path',
      { EXECUTOR_DATABASE_PATH: undefined },
      'EXECUTOR_DATABASE_PATH: EXECUTOR_DATABASE_PATH is required',
    ],
    [
      'an empty database path',
      { EXECUTOR_DATABASE_PATH: '' },
      'EXECUTOR_DATABASE_PATH: EXECUTOR_DATABASE_PATH is required',
    ],
    [
      'a relative database path',
      { EXECUTOR_DATABASE_PATH: 'orders.db' },
      'EXECUTOR_DATABASE_PATH: must be an absolute path to a file',
    ],
    [
      'a database path ending in a space',
      { EXECUTOR_DATABASE_PATH: '/tmp/orders.db ' },
      'EXECUTOR_DATABASE_PATH: must not start or end with a space',
    ],
    [
      'a database path ending in a slash',
      { EXECUTOR_DATABASE_PATH: '/tmp/orders.db/' },
      'EXECUTOR_DATABASE_PATH: must be written plainly, with no trailing or doubled slash and no "." or ".." parts',
    ],
    [
      'a database path with a doubled slash',
      { EXECUTOR_DATABASE_PATH: '/tmp//orders.db' },
      'EXECUTOR_DATABASE_PATH: must be written plainly, with no trailing or doubled slash and no "." or ".." parts',
    ],
    [
      'a database path with a dot part',
      { EXECUTOR_DATABASE_PATH: '/tmp/./orders.db' },
      'EXECUTOR_DATABASE_PATH: must be written plainly, with no trailing or doubled slash and no "." or ".." parts',
    ],
    [
      'a database kept only in memory',
      { EXECUTOR_DATABASE_PATH: ':memory:' },
      'EXECUTOR_DATABASE_PATH: must be an absolute path to a file',
    ],
    [
      'no selling limits',
      { EXECUTOR_MAX_SELL_AMOUNTS: undefined },
      'EXECUTOR_MAX_SELL_AMOUNTS: EXECUTOR_MAX_SELL_AMOUNTS is required',
    ],
    [
      'one token',
      { EXECUTOR_MAX_SELL_AMOUNTS: `${USDC}=15000000` },
      'EXECUTOR_MAX_SELL_AMOUNTS: needs at least two tokens',
    ],
    [
      'the same token twice',
      { EXECUTOR_MAX_SELL_AMOUNTS: `${LIMITS},${USDC}=99000000` },
      `EXECUTOR_MAX_SELL_AMOUNTS: ${USDC} is listed twice`,
    ],
    [
      'a token that is not an address',
      { EXECUTOR_MAX_SELL_AMOUNTS: `${LIMITS},SOL=5` },
      'EXECUTOR_MAX_SELL_AMOUNTS: "SOL=5" is not <token address>=<amount>',
    ],
    [
      'a token with no limit',
      { EXECUTOR_MAX_SELL_AMOUNTS: `${USDC}=15000000,${WSOL}` },
      `EXECUTOR_MAX_SELL_AMOUNTS: the amount for ${WSOL} must be a whole number above zero`,
    ],
    [
      'a second equals sign',
      { EXECUTOR_MAX_SELL_AMOUNTS: `${USDC}=15000000,${WSOL}=3=4` },
      `EXECUTOR_MAX_SELL_AMOUNTS: "${WSOL}=3=4" is not <token address>=<amount>`,
    ],
    ...['0', '-5', '1.5', '0x10', '1e9', '015', '9223372036854775808'].map(
      (amount): [string, Record<string, string>, string] => [
        `a selling limit of ${amount}`,
        { EXECUTOR_MAX_SELL_AMOUNTS: `${USDC}=${amount},${WSOL}=300000000` },
        `EXECUTOR_MAX_SELL_AMOUNTS: the amount for ${USDC} must be a whole number above zero`,
      ],
    ),
    [
      'a price impact limit of zero',
      { EXECUTOR_MAX_PRICE_IMPACT_BPS: '0' },
      'EXECUTOR_MAX_PRICE_IMPACT_BPS: ',
    ],
    [
      'a price impact limit above 10%',
      { EXECUTOR_MAX_PRICE_IMPACT_BPS: '1001' },
      'EXECUTOR_MAX_PRICE_IMPACT_BPS: ',
    ],
    ...['0x10', '1e2', '12.5', '-3', ' 50', ''].map(
      (value): [string, Record<string, string>, string] => [
        `a price impact limit written as "${value}"`,
        { EXECUTOR_MAX_PRICE_IMPACT_BPS: value },
        `EXECUTOR_MAX_PRICE_IMPACT_BPS: ${WHOLE}`,
      ],
    ),
    [
      'a priority fee limit of zero',
      { EXECUTOR_MAX_COMPUTE_UNIT_PRICE: '0' },
      'EXECUTOR_MAX_COMPUTE_UNIT_PRICE: ',
    ],
    [
      'a priority fee limit above two million',
      { EXECUTOR_MAX_COMPUTE_UNIT_PRICE: '2000001' },
      'EXECUTOR_MAX_COMPUTE_UNIT_PRICE: ',
    ],
    [
      'a priority fee limit that is not a whole number',
      { EXECUTOR_MAX_COMPUTE_UNIT_PRICE: '1e5' },
      'EXECUTOR_MAX_COMPUTE_UNIT_PRICE: must be a whole number',
    ],
    [
      'a quote service address that is not a URL',
      { JUPITER_API_BASE_URL: 'api.jup.ag' },
      'JUPITER_API_BASE_URL: not a web address',
    ],
    ['a quote service over plain http', { JUPITER_API_BASE_URL: 'http://example.test' }, HTTPS],
    ['a quote service over another scheme', { JUPITER_API_BASE_URL: 'ftp://example.test' }, HTTPS],
    [
      'plain http to a host that only starts with localhost',
      { JUPITER_API_BASE_URL: 'http://localhost.example.test' },
      HTTPS,
    ],
    ['a quote service address with a path', { JUPITER_API_BASE_URL: 'https://x.test/v2' }, BARE],
    ['a quote service address with a query', { JUPITER_API_BASE_URL: 'https://x.test/?a=1' }, BARE],
    [
      'a quote service address with a fragment',
      { JUPITER_API_BASE_URL: 'https://x.test/#a' },
      BARE,
    ],
    [
      'a quote service address with a user name',
      { JUPITER_API_BASE_URL: 'https://u@x.test' },
      BARE,
    ],
    [
      'a quote service address with a password',
      { JUPITER_API_BASE_URL: 'https://:p@x.test' },
      BARE,
    ],
    [
      'a quote service address with a sign-in',
      { JUPITER_API_BASE_URL: 'https://user:hunter2@x.test' },
      BARE,
    ],
  ])('refuses %s', (_name, over, issue) => {
    const issues = issuesOf(env(over));
    expect(issues).toHaveLength(1);
    expect(issues[0]?.startsWith(issue)).toBe(true);
  });

  test('every bad selling limit is named, and a sign-in is never repeated back', () => {
    expect(
      issuesOf(
        env({
          EXECUTOR_MAX_SELL_AMOUNTS: `${USDC}=0,SOL=5`,
          JUPITER_API_BASE_URL: 'https://user:hunter2@x.test',
        }),
      ),
    ).toEqual([
      `EXECUTOR_MAX_SELL_AMOUNTS: the amount for ${USDC} must be a whole number above zero`,
      'EXECUTOR_MAX_SELL_AMOUNTS: "SOL=5" is not <token address>=<amount>',
      'JUPITER_API_BASE_URL: must be the address alone, with no path, query or sign-in',
    ]);
  });

  const WALLET = 'AC5RDfQFmDS1deWZos921JfqscXdByf8BKHs5ACWjtW2';
  const NODE = 'https://node.example.test/v2/SECRET-KEY?api-key=OTHER-SECRET';
  const settingsOf = (over: Record<string, string | undefined>) => {
    const loaded = loadExecutorConfig(env(over));
    if (loaded.kind !== 'ok') throw new Error(loaded.error.issues.join('; '));
    return loaded.value.simulation;
  };

  test('with no wallet and no node, orders are filled from quotes alone', () => {
    expect(settingsOf({})).toBeUndefined();
  });

  test('a wallet and a node given together turn the simulation on', () => {
    expect(settingsOf({ EXECUTOR_WALLET_ADDRESS: WALLET, EXECUTOR_RPC_URL: NODE })).toEqual({
      wallet: WALLET,
      rpcUrl: NODE,
    });
  });

  test.each([
    ['a bare https address', 'https://node.example.test', 'https://node.example.test/'],
    [
      'a port and a path',
      'https://node.example.test:8899/rpc',
      'https://node.example.test:8899/rpc',
    ],
    ['http on this machine', 'http://127.0.0.1:8899', 'http://127.0.0.1:8899/'],
    ['http on localhost', 'http://localhost:8899/', 'http://localhost:8899/'],
  ])('accepts a node at %s', (_name, given, kept) => {
    const settings = settingsOf({ EXECUTOR_WALLET_ADDRESS: WALLET, EXECUTOR_RPC_URL: given });
    expect(settings?.rpcUrl).toBe(kept);
  });

  test.each([
    [
      'a wallet with no node',
      { EXECUTOR_WALLET_ADDRESS: WALLET },
      'EXECUTOR_RPC_URL: is required when EXECUTOR_WALLET_ADDRESS is set',
    ],
    [
      'a node with no wallet',
      { EXECUTOR_RPC_URL: NODE },
      'EXECUTOR_WALLET_ADDRESS: is required when EXECUTOR_RPC_URL is set',
    ],
    [
      'an empty wallet',
      { EXECUTOR_WALLET_ADDRESS: '', EXECUTOR_RPC_URL: NODE },
      'EXECUTOR_WALLET_ADDRESS: must be a Solana address',
    ],
    [
      'a wallet that is not an address',
      { EXECUTOR_WALLET_ADDRESS: 'my-wallet', EXECUTOR_RPC_URL: NODE },
      'EXECUTOR_WALLET_ADDRESS: must be a Solana address',
    ],
    [
      'a wallet with a space after it',
      { EXECUTOR_WALLET_ADDRESS: `${WALLET} `, EXECUTOR_RPC_URL: NODE },
      'EXECUTOR_WALLET_ADDRESS: must be a Solana address',
    ],
    [
      'an empty node address',
      { EXECUTOR_WALLET_ADDRESS: WALLET, EXECUTOR_RPC_URL: '' },
      'EXECUTOR_RPC_URL: not a web address',
    ],
    [
      'a node address that is not one',
      { EXECUTOR_WALLET_ADDRESS: WALLET, EXECUTOR_RPC_URL: 'node.example.test/SECRET-KEY' },
      'EXECUTOR_RPC_URL: not a web address',
    ],
    [
      'a node over plain http',
      { EXECUTOR_WALLET_ADDRESS: WALLET, EXECUTOR_RPC_URL: 'http://node.example.test/SECRET-KEY' },
      'EXECUTOR_RPC_URL: must be https (http is accepted for this machine only)',
    ],
    [
      'a node over a websocket',
      { EXECUTOR_WALLET_ADDRESS: WALLET, EXECUTOR_RPC_URL: 'wss://node.example.test/SECRET-KEY' },
      'EXECUTOR_RPC_URL: must be https (http is accepted for this machine only)',
    ],
    [
      'a node address with a user name',
      { EXECUTOR_WALLET_ADDRESS: WALLET, EXECUTOR_RPC_URL: 'https://SECRET-KEY@node.example.test' },
      'EXECUTOR_RPC_URL: must not carry a user name or password; a key goes in the path or the query',
    ],
    [
      'a node address with a password',
      {
        EXECUTOR_WALLET_ADDRESS: WALLET,
        EXECUTOR_RPC_URL: 'https://:SECRET-KEY@node.example.test',
      },
      'EXECUTOR_RPC_URL: must not carry a user name or password; a key goes in the path or the query',
    ],
  ])('refuses %s, and never repeats the node address back', (_name, over, issue) => {
    const issues = issuesOf(env(over));
    expect(issues).toEqual([issue]);
    expect(issues.join(' ')).not.toMatch(/SECRET|node\.example/);
  });

  test('a bad wallet with no node is told about both', () => {
    expect(issuesOf(env({ EXECUTOR_WALLET_ADDRESS: 'my-wallet' }))).toEqual([
      'EXECUTOR_WALLET_ADDRESS: must be a Solana address',
      'EXECUTOR_RPC_URL: is required when EXECUTOR_WALLET_ADDRESS is set',
    ]);
  });

  // Each of these stops the rest of the settings from being read, and the missing half of the
  // pair is still named.
  const OTHER_PROBLEMS: [string, Record<string, string | undefined>, string][] = [
    ['a log level that does not exist', { LOG_LEVEL: 'loud' }, 'LOG_LEVEL'],
    ['no database path', { EXECUTOR_DATABASE_PATH: undefined }, 'EXECUTOR_DATABASE_PATH'],
    ['a quote service with a path', { JUPITER_API_BASE_URL: 'https://a.test/x' }, 'JUPITER_API'],
    ['a sell list that is not one', { EXECUTOR_MAX_SELL_AMOUNTS: 'lots' }, 'EXECUTOR_MAX_SELL'],
  ];

  test.each(OTHER_PROBLEMS)('a wallet with no node is told so beside %s', (_name, over, other) => {
    const issues = issuesOf(env({ EXECUTOR_WALLET_ADDRESS: WALLET, ...over }));
    expect(issues).toHaveLength(2);
    expect(issues[0]?.startsWith(other)).toBe(true);
    expect(issues[1]).toBe('EXECUTOR_RPC_URL: is required when EXECUTOR_WALLET_ADDRESS is set');
  });

  test.each(OTHER_PROBLEMS)('a node with no wallet is told so beside %s', (_name, over, other) => {
    const issues = issuesOf(env({ EXECUTOR_RPC_URL: NODE, ...over }));
    expect(issues).toHaveLength(2);
    expect(issues[0]?.startsWith(other)).toBe(true);
    expect(issues[1]).toBe('EXECUTOR_WALLET_ADDRESS: is required when EXECUTOR_RPC_URL is set');
    expect(issues.join(' ')).not.toMatch(/SECRET|node\.example/);
  });

  test('a node that is not a web address, with no wallet, is told about both', () => {
    expect(issuesOf(env({ EXECUTOR_RPC_URL: 'SECRET-not-an-address' }))).toEqual([
      'EXECUTOR_RPC_URL: not a web address',
      'EXECUTOR_WALLET_ADDRESS: is required when EXECUTOR_RPC_URL is set',
    ]);
  });
});

describe('a setting the executor does not have', () => {
  test('a misspelt name is refused by name, and its value is not repeated', () => {
    const issues = issuesOf(
      env({
        EXECUTOR_WALLET_ADRESS: 'SECRET-LOOKING-VALUE',
        EXECUTOR_RPC_URI: 'https://node.example.test',
      }),
    );
    expect(issues).toEqual([
      'EXECUTOR_WALLET_ADRESS: is not a setting the executor has',
      'EXECUTOR_RPC_URI: is not a setting the executor has',
    ]);
  });

  test('it is reported beside whatever else is wrong', () => {
    expect(issuesOf(env({ EXECUTOR_DRY_RUN: '1', LOG_LEVEL: 'loud' }))).toEqual([
      expect.stringMatching(/^LOG_LEVEL: /),
      'EXECUTOR_DRY_RUN: is not a setting the executor has',
    ]);
  });

  test('a name with no value is not a setting that was given', () => {
    expect(loadExecutorConfig(env({ EXECUTOR_OLD_THING: undefined })).kind).toBe('ok');
  });

  test("names that are not the executor's are none of its business", () => {
    const loaded = loadExecutorConfig(
      env({ PATH: '/usr/bin', HOME: '/home/x', executor_lowercase: '1', MY_EXECUTOR_THING: '1' }),
    );
    expect(loaded.kind).toBe('ok');
  });

  test('every setting the executor has is accepted by name', () => {
    const loaded = loadExecutorConfig(
      env({
        EXECUTOR_MAX_PRICE_IMPACT_BPS: '50',
        EXECUTOR_MAX_COMPUTE_UNIT_PRICE: '1000',
        EXECUTOR_WALLET_ADDRESS: 'AC5RDfQFmDS1deWZos921JfqscXdByf8BKHs5ACWjtW2',
        EXECUTOR_RPC_URL: 'https://node.example.test',
      }),
    );
    expect(loaded.kind).toBe('ok');
  });
});
