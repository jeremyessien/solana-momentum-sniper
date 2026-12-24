import type { PeriodCounts } from '../infrastructure/store/curveStore.js';
import { heliusCredits, projectedFreeTierShare } from './watchdog.js';

const DAY_MS = 24 * 60 * 60_000;

export const msUntilNextUtcMidnight = (now: Date): number => DAY_MS - (now.getTime() % DAY_MS);

export type SummaryInput = {
  readonly from: Date;
  readonly to: Date;
  readonly counts: PeriodCounts;
  readonly snapshots: {
    readonly written: number;
    readonly dropped: number;
    readonly refused: number;
  };
  readonly heliusBytes: number;
  readonly heliusCalls: number;
  readonly mayhemSkipped: number;
};

const number = (n: number): string => n.toLocaleString('en-US');
const minutes = (ms: number): string => `${Math.round(ms / 60_000)} min`;

export const formatDailySummary = (input: SummaryInput): string => {
  const { counts, snapshots } = input;
  const periodMs = input.to.getTime() - input.from.getTime();
  const launches = Object.values(counts.launchesByClass).reduce((sum, n) => sum + n, 0);
  const classes = Object.entries(counts.launchesByClass)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, n]) => `${name} ${number(n)}`)
    .join(', ');
  const gaps =
    counts.gaps.length === 0
      ? 'none'
      : counts.gaps.map((g) => `${g.feed} ${g.count}× (${minutes(g.downMs)})`).join(', ');
  const credits = heliusCredits(input.heliusBytes, input.heliusCalls);
  const share = periodMs > 0 ? projectedFreeTierShare(credits / periodMs) : 0;
  return [
    `📊 Daily summary, ${input.from.toISOString().slice(0, 16)} to ${input.to.toISOString().slice(0, 16)} UTC`,
    `Launches: ${number(launches)}${launches > 0 ? ` (${classes})` : ''}`,
    `Mayhem launches skipped: ${number(input.mayhemSkipped)}`,
    `Migrated: ${number(counts.migratedWhileTracked)} of our launches within the tracking window, ${number(counts.migrationsReported)} reported by PumpPortal in all`,
    `Snapshots: ${number(snapshots.written)} written, ${number(snapshots.dropped)} dropped, ${number(snapshots.refused)} refused`,
    `Feed gaps: ${gaps}`,
    `Helius: ${(input.heliusBytes / 1_000_000).toFixed(1)} MB streamed and ${number(input.heliusCalls)} ${input.heliusCalls === 1 ? 'call' : 'calls'}, ${number(Math.round(credits))} credits, about ${Math.round(share * 100)}% of the free credits if every day were like this`,
  ].join('\n');
};
