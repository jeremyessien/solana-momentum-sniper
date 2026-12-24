import { describe, expect, test } from 'vitest';
import { formatDailySummary, msUntilNextUtcMidnight } from './dailySummary.js';

describe('msUntilNextUtcMidnight', () => {
  test.each([
    ['2026-12-24T00:00:00.000Z', 24 * 60 * 60_000],
    ['2026-12-24T23:59:59.000Z', 1_000],
    ['2026-12-24T12:00:00.000Z', 12 * 60 * 60_000],
  ])('from %s', (now, expected) => {
    expect(msUntilNextUtcMidnight(new Date(now))).toBe(expected);
  });
});

describe('formatDailySummary', () => {
  test('a day with launches, migrations, a gap and the credit projection', () => {
    expect(
      formatDailySummary({
        from: new Date('2026-12-24T00:00:00Z'),
        to: new Date('2026-12-25T00:00:00Z'),
        counts: {
          launchesByClass: { standard: 6_000, mayhem: 17_000, non_sol_quote: 900, unknown: 12 },
          migratedWhileTracked: 210,
          migrationsReported: 260,
          gaps: [{ feed: 'helius', count: 3, downMs: 95_000 }],
        },
        snapshots: { written: 1_750_000, dropped: 0, refused: 2 },
        heliusBytes: 389_000 * 60 * 24,
        heliusCalls: 13_500,
        mayhemSkipped: 17_500,
      }),
    ).toBe(
      [
        '📊 Daily summary, 2026-12-24T00:00 to 2026-12-25T00:00 UTC',
        'Launches: 23,912 (mayhem 17,000, non_sol_quote 900, standard 6,000, unknown 12)',
        'Mayhem launches skipped: 17,500',
        'Migrated: 210 of our launches within the tracking window, 260 reported by PumpPortal in all',
        'Snapshots: 1,750,000 written, 0 dropped, 2 refused',
        'Feed gaps: helius 3× (2 min)',
        'Helius: 560.2 MB streamed and 13,500 calls, 24,703 credits, about 74% of the free credits if every day were like this',
      ].join('\n'),
    );
  });

  test('a quiet partial day', () => {
    const text = formatDailySummary({
      from: new Date('2026-12-24T18:00:00Z'),
      to: new Date('2026-12-25T00:00:00Z'),
      counts: { launchesByClass: {}, migratedWhileTracked: 0, migrationsReported: 0, gaps: [] },
      snapshots: { written: 0, dropped: 0, refused: 0 },
      heliusBytes: 0,
      heliusCalls: 0,
      mayhemSkipped: 0,
    });

    expect(text).toContain('Launches: 0\n');
    expect(text).toContain('Feed gaps: none');
    expect(text).toContain('about 0% of the free credits');
  });
});
