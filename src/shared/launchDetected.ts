// `late` means the curve was first seen after its creation slot, after a start or a reconnect.
export type LaunchDetection = 'created' | 'late';

export type LaunchDetected = {
  readonly internalId: string;
  readonly curveAddress: string;
  readonly creatorWallet: string;
  readonly creationSlot: bigint;
  readonly detectedAt: Date;
  readonly detection: LaunchDetection;
};
