export type LaunchDetected = {
  readonly internalId: string;
  readonly mint: string;
  readonly creatorWallet: string;
  readonly detectedAt: Date;
  readonly isMayhemMode?: boolean;
};
