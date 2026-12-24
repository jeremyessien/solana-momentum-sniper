import type { BondingCurveState } from './bondingCurveState.js';

export type CurveSnapshotObserved = {
  readonly curveAddress: string;
  readonly slot: bigint;
  readonly observedAt: Date;
  readonly source: 'notification' | 'backfill';
  readonly state: BondingCurveState;
};

export type CurveTrackingEndReason = 'window_elapsed' | 'migrated' | 'stopped';

export type CurveTrackingEnded = {
  readonly curveAddress: string;
  readonly reason: CurveTrackingEndReason;
  readonly endedAt: Date;
  readonly snapshots: number;
  readonly decodeFailures: number;
};
