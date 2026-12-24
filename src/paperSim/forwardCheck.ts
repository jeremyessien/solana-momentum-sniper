import { createHash } from 'node:crypto';
import { err, ok, type Result } from '../shared/result.js';
import type { TimeInterval } from './coinHistory.js';
import type { CurveFees } from './curveQuote.js';
import { formatSol, type TradeSummary } from './report.js';
import type { RuleFamily } from './rules.js';

export const MIN_JUDGED_TRADES = 100;
export const FORWARD_MIN_DAYS = 3;
export const DAY_MS = 86_400_000;

export type CostCheck = { readonly clears: boolean; readonly failures: readonly string[] };

// The bar is the same on the judging part and on the forward period, and was fixed before either
// was seen. Graduated and gap trades count as lost, as in the headline figures.
export const checkClearsCosts = (
  byLatency: ReadonlyMap<number, TradeSummary>,
  headlineLatencyMs: number,
  slowLatencyMs: number,
): CostCheck => {
  const failures: string[] = [];
  const headline = byLatency.get(headlineLatencyMs);
  const slow = byLatency.get(slowLatencyMs);
  if (headline === undefined || slow === undefined) {
    return { clears: false, failures: ['no result at the headline or slow latency'] };
  }
  if (headline.trades < MIN_JUDGED_TRADES) {
    failures.push(`${headline.trades} trades, fewer than ${MIN_JUDGED_TRADES}`);
  }
  if (headline.totalPnl <= 0n) {
    failures.push(`${formatSol(headline.totalPnl)} SOL at ${headlineLatencyMs} ms`);
  }
  if (slow.totalPnl <= 0n) {
    failures.push(`${formatSol(slow.totalPnl)} SOL at ${slowLatencyMs} ms`);
  }
  const withoutBestFive = headline.totalPnl - headline.bestFiveTotalPnl;
  if (withoutBestFive <= 0n) {
    failures.push(`${formatSol(withoutBestFive)} SOL without its five best trades`);
  }
  return { clears: failures.length === 0, failures };
};

export type ForwardPeriod =
  | { readonly kind: 'ready'; readonly endMs: number; readonly days: number }
  | { readonly kind: 'not_ready'; readonly days: number; readonly tradesSoFar: readonly number[] };

// Whole days from the cutoff: at least FORWARD_MIN_DAYS, then a day more at a time until every
// candidate has enough trades. Whether a rule trades a coin doesn't depend on how the trade ends,
// so results can't choose where the period stops, and a later run finds the same end.
export const findForwardPeriod = (
  cutoffMs: number,
  tradeTimesByCandidate: readonly (readonly number[])[],
  readyUntilMs: number,
): ForwardPeriod => {
  for (let days = FORWARD_MIN_DAYS; ; days += 1) {
    const endMs = cutoffMs + days * DAY_MS;
    const counts = tradeTimesByCandidate.map(
      (times) => times.filter((t) => t > cutoffMs && t <= endMs).length,
    );
    if (endMs > readyUntilMs) return { kind: 'not_ready', days, tradesSoFar: counts };
    if (counts.every((n) => n >= MIN_JUDGED_TRADES)) return { kind: 'ready', endMs, days };
  }
};

// Time in (fromMs, toMs] not covered by any hole. Holes can overlap, so they are merged first.
export const recordedMs = (
  fromMs: number,
  toMs: number,
  holes: readonly TimeInterval[],
): number => {
  const clipped = holes
    .map((h) => ({ fromMs: Math.max(h.fromMs, fromMs), toMs: Math.min(h.toMs, toMs) }))
    .filter((h) => h.toMs > h.fromMs)
    .sort((a, b) => a.fromMs - b.fromMs);
  let covered = 0;
  let reachedMs = fromMs;
  for (const hole of clipped) {
    const start = Math.max(hole.fromMs, reachedMs);
    if (hole.toMs > start) covered += hole.toMs - start;
    reachedMs = Math.max(reachedMs, hole.toMs);
  }
  return Math.max(0, toMs - fromMs - covered);
};

export const fingerprintSources = (
  files: readonly { readonly name: string; readonly content: string }[],
): string => {
  const hash = createHash('sha256');
  for (const file of [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    hash.update(`${file.name}\0${file.content}\0`);
  }
  return hash.digest('hex');
};

export type FrozenSetting = {
  readonly family: RuleFamily;
  readonly label: string;
  readonly clearedCosts: boolean;
};

export type FrozenJudgement = {
  readonly frozenAtMs: number;
  readonly cutoffMs: number;
  readonly judgedCoins: number;
  readonly codeFingerprint: string;
  readonly sizeLamports: bigint;
  readonly txFeeLamports: bigint;
  readonly fees: CurveFees;
  readonly latenciesMs: readonly number[];
  readonly headlineLatencyMs: number;
  readonly slowLatencyMs: number;
  readonly settings: readonly FrozenSetting[];
  readonly judged: readonly string[];
};

const FORMAT_VERSION = 1;

export const serializeJudgement = (frozen: FrozenJudgement): string =>
  `${JSON.stringify(
    {
      version: FORMAT_VERSION,
      ...frozen,
      sizeLamports: frozen.sizeLamports.toString(),
      txFeeLamports: frozen.txFeeLamports.toString(),
      fees: {
        protocolBps: frozen.fees.protocolBps.toString(),
        creatorBps: frozen.fees.creatorBps.toString(),
      },
    },
    null,
    2,
  )}\n`;

const FAMILIES: readonly string[] = ['blind', 'progress', 'speed'];

// Named fields, all unchecked, so each is read by name and checked before use.
type Fields<K extends string> = Partial<Record<K, unknown>>;

const isRecord = <K extends string>(value: unknown): value is Fields<K> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const lamports = (value: unknown): bigint | undefined =>
  typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value) ? BigInt(value) : undefined;

export const parseJudgement = (text: string): Result<FrozenJudgement, string> => {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return err(`not JSON: ${(error as Error).message}`);
  }
  if (
    !isRecord<
      | 'version'
      | 'frozenAtMs'
      | 'cutoffMs'
      | 'judgedCoins'
      | 'codeFingerprint'
      | 'sizeLamports'
      | 'txFeeLamports'
      | 'fees'
      | 'latenciesMs'
      | 'headlineLatencyMs'
      | 'slowLatencyMs'
      | 'settings'
      | 'judged'
    >(raw)
  ) {
    return err('not an object');
  }
  if (raw.version !== FORMAT_VERSION) return err(`version ${String(raw.version)} is not 1`);
  const { frozenAtMs, cutoffMs, codeFingerprint, latenciesMs, headlineLatencyMs, slowLatencyMs } =
    raw;
  if (!isTime(frozenAtMs) || !isTime(cutoffMs)) return err('frozenAtMs or cutoffMs is not a time');
  const { judgedCoins } = raw;
  if (!isTime(judgedCoins) || judgedCoins === 0) return err('judgedCoins is not a count of coins');
  if (typeof codeFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(codeFingerprint)) {
    return err('codeFingerprint is not a SHA-256');
  }
  const sizeLamports = lamports(raw.sizeLamports);
  const txFeeLamports = lamports(raw.txFeeLamports);
  const fees: Fields<'protocolBps' | 'creatorBps'> = isRecord(raw.fees) ? raw.fees : {};
  const protocolBps = lamports(fees.protocolBps);
  const creatorBps = lamports(fees.creatorBps);
  if (
    sizeLamports === undefined ||
    sizeLamports === 0n ||
    txFeeLamports === undefined ||
    protocolBps === undefined ||
    creatorBps === undefined
  ) {
    return err('a size, fee or rate is not a whole number of lamports or basis points');
  }
  if (!Array.isArray(latenciesMs) || latenciesMs.length === 0 || !latenciesMs.every(isTime)) {
    return err('latenciesMs is not a list of times');
  }
  if (
    !isTime(headlineLatencyMs) ||
    !isTime(slowLatencyMs) ||
    !latenciesMs.includes(headlineLatencyMs) ||
    !latenciesMs.includes(slowLatencyMs)
  ) {
    return err('the headline or slow latency is not one of latenciesMs');
  }
  if (!Array.isArray(raw.settings) || raw.settings.length === 0) return err('no settings');
  const settings: FrozenSetting[] = [];
  for (const s of raw.settings) {
    if (
      !isRecord<'family' | 'label' | 'clearedCosts'>(s) ||
      typeof s.family !== 'string' ||
      !FAMILIES.includes(s.family) ||
      typeof s.label !== 'string' ||
      typeof s.clearedCosts !== 'boolean'
    ) {
      return err('a setting is not { family, label, clearedCosts }');
    }
    settings.push({ family: s.family as RuleFamily, label: s.label, clearedCosts: s.clearedCosts });
  }
  if (!Array.isArray(raw.judged) || !raw.judged.every((line) => typeof line === 'string')) {
    return err('judged is not a list of lines');
  }
  return ok({
    frozenAtMs,
    cutoffMs,
    judgedCoins,
    codeFingerprint,
    sizeLamports,
    txFeeLamports,
    fees: { protocolBps, creatorBps },
    latenciesMs: latenciesMs as number[],
    headlineLatencyMs,
    slowLatencyMs,
    settings,
    judged: raw.judged as string[],
  });
};
