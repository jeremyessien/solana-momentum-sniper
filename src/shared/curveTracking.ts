import type { BondingCurveState } from './bondingCurveState.js';

export type CurveSnapshotObserved = {
  readonly mint: string;
  readonly curveAddress: string;
  readonly slot: bigint;
  readonly observedAt: Date;
  readonly source: 'notification' | 'initial_read' | 'backfill';
  readonly state: BondingCurveState;
};

export type CurveTrackingEndReason =
  | 'window_elapsed'
  | 'migrated'
  | 'subscribe_failed'
  | 'at_capacity'
  | 'stopped';

export type CurveTrackingEnded = {
  readonly mint: string;
  readonly curveAddress: string;
  readonly reason: CurveTrackingEndReason;
  readonly endedAt: Date;
  readonly snapshots: number;
  readonly decodeFailures: number;
};
