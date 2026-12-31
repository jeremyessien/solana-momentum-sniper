import { isAbsolute, resolve } from 'node:path';
import { isAddress } from '@solana/kit';
import { z } from 'zod';
import { JUPITER_API_BASE_URL } from '../shared/externalApis.js';
import { err, ok, type Result } from '../shared/result.js';

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost']);

// A token amount fits a signed 64-bit database column.
const MAX_STORABLE_AMOUNT = (1n << 63n) - 1n;

// The address as a URL when it is https, or http on this machine. Otherwise what is wrong with it,
// in words that never repeat the address.
const parseWebAddress = (value: string): URL | string => {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (url === undefined) return 'not a web address';
  const local = url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !local) {
    return 'must be https (http is accepted for this machine only)';
  }
  return url;
};

const required = (name: string) =>
  z.string({ error: `${name} is required` }).min(1, `${name} is required`);

// Digits only: Number() alone would also take "0x10" and "1e2".
const wholeNumber = (min: number, max: number, fallback: number) =>
  z
    .string()
    .regex(/^[0-9]+$/, 'must be a whole number')
    .transform(Number)
    .pipe(z.number().int().min(min).max(max))
    .default(fallback);

// The executor reads only its own variables. It never sees the observer's keys or tokens, so it is
// started without the observer's env file.
const ConfigSchema = z.object({
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  // Which orders were filled is remembered per file, so the path must mean the same file from any
  // folder and on every run.
  EXECUTOR_DATABASE_PATH: required('EXECUTOR_DATABASE_PATH')
    .refine(
      // An empty value is already reported as missing.
      (path) => path === '' || isAbsolute(path),
      'must be an absolute path to a file',
    )
    // The database library drops spaces at the ends of a file name, so the file would be locked
    // under one name and opened under another.
    .refine((path) => path === path.trim(), 'must not start or end with a space')
    // "/x/orders.db/", "/x//orders.db" or "/x/./orders.db" would be checked under one spelling and
    // opened under another.
    .refine(
      (path) => !isAbsolute(path) || path === resolve(path),
      'must be written plainly, with no trailing or doubled slash and no "." or ".." parts',
    ),
  // The tokens orders may name, each with the most one order may sell of it, in the token's
  // smallest unit: "<mint>=<amount>,<mint>=<amount>". It is a backstop the sender of an order cannot
  // raise, so it has no default.
  EXECUTOR_MAX_SELL_AMOUNTS: required('EXECUTOR_MAX_SELL_AMOUNTS').transform((raw, ctx) => {
    const limits = new Map<string, bigint>();
    const problems: string[] = [];
    for (const part of raw.split(',').map((piece) => piece.trim())) {
      if (part === '') continue;
      const [mint = '', amount = '', ...rest] = part.split('=').map((piece) => piece.trim());
      if (rest.length > 0 || !isAddress(mint)) {
        problems.push(`"${part}" is not <token address>=<amount>`);
      } else if (!/^[1-9][0-9]*$/.test(amount) || BigInt(amount) > MAX_STORABLE_AMOUNT) {
        problems.push(`the amount for ${mint} must be a whole number above zero`);
      } else if (limits.has(mint)) {
        problems.push(`${mint} is listed twice`);
      } else {
        limits.set(mint, BigInt(amount));
      }
    }
    if (problems.length === 0 && limits.size < 2) problems.push('needs at least two tokens');
    for (const message of problems) ctx.addIssue({ code: 'custom', message });
    return problems.length > 0 ? z.NEVER : limits;
  }),
  EXECUTOR_MAX_PRICE_IMPACT_BPS: wholeNumber(1, 1_000, 100),
  // The most a reply may bid for priority, in micro-lamports per compute unit. A swap is allowed up
  // to 1.4 million units, so the default caps the priority fee at 0.00028 SOL.
  EXECUTOR_MAX_COMPUTE_UNIT_PRICE: wholeNumber(1, 2_000_000, 200_000),
  // Orders, and later the instructions to sign, come from this host.
  // Only the bare address: a path, query or sign-in would end up inside every request.
  JUPITER_API_BASE_URL: z
    .string()
    .default(JUPITER_API_BASE_URL)
    .transform((value, ctx) => {
      const url = parseWebAddress(value);
      const bare =
        typeof url !== 'string' &&
        url.username === '' &&
        url.password === '' &&
        url.pathname === '/' &&
        url.search === '' &&
        url.hash === '';
      if (typeof url === 'string' || !bare) {
        const message =
          typeof url === 'string'
            ? url
            : 'must be the address alone, with no path, query or sign-in';
        ctx.addIssue({ code: 'custom', message });
        return z.NEVER;
      }
      return url.origin;
    }),
  // The wallet whose swaps are simulated before a fill is recorded: its public address, which is
  // all a simulation needs. Given together with the node below, or not at all.
  EXECUTOR_WALLET_ADDRESS: z
    .string()
    .optional()
    .refine((value) => value === undefined || isAddress(value), 'must be a Solana address'),
  // The node that simulates. The address may carry a provider's key in its path or query, so no
  // message here repeats it.
  EXECUTOR_RPC_URL: z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined) return undefined;
      const url = parseWebAddress(value);
      // fetch refuses an address with a sign-in in it, so every request would fail.
      const signedIn = typeof url !== 'string' && (url.username !== '' || url.password !== '');
      if (typeof url === 'string' || signedIn) {
        const message =
          typeof url === 'string'
            ? url
            : 'must not carry a user name or password; a key goes in the path or the query';
        ctx.addIssue({ code: 'custom', message });
        return z.NEVER;
      }
      return url.href;
    }),
});

const KNOWN_SETTINGS = new Set(Object.keys(ConfigSchema.shape));

// Problems that are about which settings are present, not about any one value. They are worked out
// from the names alone, so they are reported whatever else is wrong.
const presenceIssues = (env: NodeJS.ProcessEnv): string[] => {
  const issues: string[] = [];
  // A misspelt name would otherwise be passed over, and a run meant to simulate would quietly fill
  // from quotes alone.
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && name.startsWith('EXECUTOR_') && !KNOWN_SETTINGS.has(name)) {
      issues.push(`${name}: is not a setting the executor has`);
    }
  }
  // A wallet with no node could not be simulated, and a node with no wallet has nothing to
  // simulate. Either one alone is a mistake, not a request to fill without simulating.
  const given = (name: string): boolean => env[name] !== undefined;
  const wallet = given('EXECUTOR_WALLET_ADDRESS');
  const node = given('EXECUTOR_RPC_URL');
  if (wallet && !node) {
    issues.push('EXECUTOR_RPC_URL: is required when EXECUTOR_WALLET_ADDRESS is set');
  }
  if (node && !wallet) {
    issues.push('EXECUTOR_WALLET_ADDRESS: is required when EXECUTOR_RPC_URL is set');
  }
  return issues;
};

export type SimulationSettings = { readonly wallet: string; readonly rpcUrl: string };

type ParsedSettings = z.infer<typeof ConfigSchema>;

// The wallet and the node are held as one thing, so one without the other cannot be written down.
// Undefined when orders are filled from quotes alone.
export type ExecutorConfig = Omit<
  ParsedSettings,
  'EXECUTOR_WALLET_ADDRESS' | 'EXECUTOR_RPC_URL'
> & {
  readonly simulation: SimulationSettings | undefined;
};

export const maxPriceImpactFraction = (config: ExecutorConfig): number =>
  config.EXECUTOR_MAX_PRICE_IMPACT_BPS / 10_000;

export const loadExecutorConfig = (
  env: NodeJS.ProcessEnv = process.env,
): Result<ExecutorConfig, { readonly issues: readonly string[] }> => {
  const result = ConfigSchema.safeParse(env);
  const issues = [
    ...(result.success
      ? []
      : result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`)),
    ...presenceIssues(env),
  ];
  if (!result.success || issues.length > 0) return err({ issues });
  const { EXECUTOR_WALLET_ADDRESS: wallet, EXECUTOR_RPC_URL: rpcUrl, ...rest } = result.data;
  // One without the other was refused above, so this is both or neither.
  const simulation = wallet !== undefined && rpcUrl !== undefined ? { wallet, rpcUrl } : undefined;
  return ok({ ...rest, simulation });
};
